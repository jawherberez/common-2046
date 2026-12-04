/**
 * App shell: routing, chrome, live data wiring and the P2P LAB test runner.
 * Every test result comes from an actual observation in this browser.
 */
import { el, clear, toast, banner, openModal } from './dom.js';
import { renderArchives, renderTransfers } from './views.js';
import { renderSalon, phraseFor } from './salon.js';
import { renderNetwork, renderSecurity, renderLab, renderSettings, LAB_TESTS } from './lab.js';
import { renderImpact } from './impact.js';
import { openHandshakeModal } from './qr.js';
import { openRoomSheet } from './join.js';
import { formatBytes, formatRate, shortId, sleep, clamp } from '../core/util.js';
import { hashBytes } from '../core/chunking.js';
import { REPLICA_TARGET } from '../core/replication.js';
import { ECO_MODES, MODE_IDS } from '../core/eco.js';
import { readInviteFromHash } from '../net/invite.js';
import { deviceName } from '../net/mesh.js';

const ROUTES = {
  salon: renderSalon,
  archives: renderArchives,
  network: renderNetwork,
  transfers: renderTransfers,
  security: renderSecurity,
  lab: renderLab,
  impact: renderImpact,
  settings: renderSettings
};

export class App {
  constructor(mesh) {
    this.mesh = mesh;
    this.testResults = new Map();
    this.cleanups = [];
    this.currentRoute = '';
    this.renderTimer = null;
    this.labTimer = null;
    this.serverTimer = null;
    this.installEvent = null;
    this.topologyView = null;
    this.fragmentBuffer = new Map();
    this.state = {
      identity: {
        id: mesh.identity.id,
        label: mesh.identityLabel || mesh.identity.label,
        fingerprint: mesh.identity.fingerprint
      },
      archives: [],
      transfers: [],
      stats: {},
      peers: [],
      topology: { nodes: [], edges: [], observed: [] },
      signaling: 'offline',
      mode: mesh.mode,
      profile: mesh.profile,
      room: mesh.room,
      admission: { mode: 'open', requests: [] },
      blocked: [],
      events: [],
      storeMode: mesh.store.mode,
      server: { ok: false, latencyMs: null, uptimeSec: 0, peerCount: 0, roomCount: 0 },
      storage: {},
      ice: { stun: '', turn: null }
    };
  }

  /* ------------------------------------------------------------------ boot */

  async start() {
    this.bindChrome();
    this.bindEvents();
    this.bindRouting();
    await this.refresh();
    this.render();
    this.startServerPolling();
    this.startLabTicker();
    this.registerServiceWorker();
    this.handleInviteHash();
    window.addEventListener('online', () => {
      this.updateBanner();
      this.mesh.signaling?.connect();
      this.scheduleRender(100);
    });
    window.addEventListener('offline', () => {
      this.updateBanner();
      this.scheduleRender(100);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.mesh.signaling?.connect();
    });
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      this.installEvent = event;
    });
    return this;
  }

  bindChrome() {
    const navToggle = document.getElementById('nav-toggle');
    const nav = document.getElementById('nav');
    navToggle?.addEventListener('click', () => {
      const open = nav.classList.toggle('is-open');
      navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    nav?.addEventListener('click', (event) => {
      if (event.target.tagName === 'A') {
        nav.classList.remove('is-open');
        navToggle?.setAttribute('aria-expanded', 'false');
      }
    });
    document.getElementById('btn-invite')?.addEventListener('click', () => this.openInvite());
    document.getElementById('chip-mode')?.addEventListener('click', () => {
      const next = MODE_IDS[(MODE_IDS.indexOf(this.state.mode) + 1) % MODE_IDS.length];
      this.setMode(next);
    });
    document.getElementById('chip-signaling')?.addEventListener('click', () => this.navigate('#/network'));
  }

  bindEvents() {
    const mesh = this.mesh;
    for (const type of ['peers', 'archives', 'admission', 'mode', 'room', 'presence', 'topology']) {
      mesh.on(type, () => this.scheduleRender(350));
    }
    mesh.on('signaling', () => {
      this.updateChrome();
      this.updateBanner();
      this.scheduleRender(400);
    });
    mesh.on('stats', () => this.updateChrome());
    mesh.on('event', (entry) => {
      this.state.events.push(entry);
      // Confirmation pour celui qui arrive (« Bienvenue… ») ET avis pour ceux qui
      // sont déjà là (« X a rejoint le salon »). Même phrase que dans le fil.
      if (['room-joined', 'peer-joined', 'invite-joined', 'peer-left-room', 'signaling-killed'].includes(entry.kind)) {
        const text = phraseFor(entry, (id) => this.mesh.labels?.get(id) || deviceName(id));
        if (text) toast(text, entry.kind === 'signaling-killed' ? 'warn' : 'info');
      }
      if (['salon', 'lab', 'security'].includes(this.currentRoute)) this.scheduleRender(900);
    });
    mesh.on('security', (event) => {
      this.scheduleRender(300);
      if (event.kind === 'chunk-rejected') toast(`Chunk rejeté (${event.reason}) par ${shortId(event.peer || '')}`, 'warn');
    });
    mesh.on('traffic', ({ peer }) => this.topologyView?.pulse(peer));
    mesh.on('transfer', () => {
      if (this.currentRoute === 'transfers' || this.currentRoute === 'lab') this.scheduleRender(600);
    });
    mesh.on('replication', () => {
      if (this.currentRoute === 'lab') this.scheduleRender(800);
    });
    mesh.on('served', ({ peer }) => this.topologyView?.pulse(peer));
  }

  bindRouting() {
    window.addEventListener('hashchange', () => {
      this.render();
      this.handleInviteHash();
    });
  }

  registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* HTTPS/localhost only: offline mode unavailable, everything else still works */
    });
  }

  handleInviteHash() {
    // Lien de salon « #/salon?code=XXXX » : on entre directement, sans clic.
    const query = location.hash.split('?')[1] || '';
    const code = new URLSearchParams(query).get('code');
    if (code) {
      history.replaceState(null, '', location.pathname + '#/salon');
      this.mesh
        .joinRoom(code)
        .then(() => this.refresh())
        .then(() => this.render())
        .catch((error) => toast(error.message, 'error'));
      return;
    }
    const invite = readInviteFromHash();
    if (invite?.encoded) {
      // Le modal pré-remplit la réponse et l’envoie sans autre clic.
      openHandshakeModal(this, 'join');
      history.replaceState(null, '', location.pathname + '#/salon');
    }
  }

  /* --------------------------------------------------------------- refresh */

  async refresh() {
    const mesh = this.mesh;
    this.state.archives = await mesh.transfer.archiveViews();
    this.state.transfers = mesh.transfer.transferViews();
    this.state.stats = mesh.stats();
    this.state.peers = mesh.peerList();
    this.state.topology = mesh.topology();
    this.state.events = mesh.events.slice(-60);
    this.state.identity.label = mesh.identityLabel || this.state.identity.label;
    this.state.admission = { mode: mesh.admission.mode, requests: [...mesh.admissionRequests] };
    this.state.blocked = [...mesh.blocked];
    this.state.mode = mesh.mode;
    this.state.profile = mesh.profile;
    this.state.room = mesh.room;
    this.state.signaling = mesh.signaling?.status || 'offline';
    this.state.storeMode = mesh.store.mode;
    try {
      this.state.storage = await mesh.store.usage();
      this.state.ice = await mesh.store.get('ice', { stun: '', turn: null });
    } catch {
      /* diagnostics best effort */
    }
    this.updateChrome();
    this.updateBanner();
    return this.state;
  }

  async refreshArchives() {
    this.state.archives = await this.mesh.transfer.archiveViews();
    return this.state.archives;
  }

  scheduleRender(delay = 300) {
    clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(async () => {
      const tag = document.activeElement?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      await this.refresh().catch(() => {});
      if (typing) {
        this.updateChrome();
        return;
      }
      this.render();
    }, delay);
  }

  startLabTicker() {
    clearInterval(this.labTimer);
    this.labTimer = setInterval(async () => {
      if (!['lab', 'transfers', 'network'].includes(this.currentRoute)) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      await this.refresh().catch(() => {});
      this.render();
    }, 5000);
  }

  startServerPolling = async () => {
    const poll = async () => {
      const started = performance.now();
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        const response = await fetch('/api/health', { signal: controller.signal, cache: 'no-store' });
        clearTimeout(timeout);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        this.state.server = {
          ok: true,
          latencyMs: Math.round(performance.now() - started),
          uptimeSec: data.uptimeSec,
          peerCount: data.peerCount,
          roomCount: data.roomCount,
          stats: data.stats || {},
          at: Date.now()
        };
      } catch (error) {
        this.state.server = { ok: false, latencyMs: null, uptimeSec: 0, peerCount: 0, roomCount: 0, error: String(error?.message || error) };
      }
      this.updateBanner();
    };
    clearInterval(this.serverTimer);
    await poll();
    this.serverTimer = setInterval(poll, 5000);
  };

  /* ----------------------------------------------------------------- chrome */

  updateChrome() {
    const stats = this.state.stats || {};
    const mode = ECO_MODES[this.state.mode] || { label: this.state.mode };
    const modeLabel = document.getElementById('mode-label');
    if (modeLabel) modeLabel.textContent = mode.label;
    const modeChip = document.getElementById('chip-mode');
    if (modeChip) {
      modeChip.classList.toggle('is-eco', this.state.mode === 'eco');
      modeChip.classList.toggle('is-performance', this.state.mode === 'performance');
      modeChip.title = `${mode.summary || ''} — cliquer pour changer`;
    }
    const signalingLabel = document.getElementById('signaling-label');
    const signalingChip = document.getElementById('chip-signaling');
    const signaling = this.state.signaling || 'offline';
    const signalingText = { online: 'en ligne', connecting: 'connexion…', retrying: 'reconnexion…', offline: 'hors ligne', killed: 'serveur coupé', closed: 'hors ligne' }[signaling] || signaling;
    if (signalingLabel) signalingLabel.textContent = signalingText;
    if (signalingChip) {
      signalingChip.classList.toggle('is-online', signaling === 'online');
      signalingChip.classList.toggle('is-offline', signaling === 'offline' || signaling === 'closed');
      signalingChip.classList.toggle('is-connecting', signaling === 'connecting' || signaling === 'retrying');
      signalingChip.classList.toggle('is-killed', signaling === 'killed');
      signalingChip.title = this.state.server.ok
        ? `Serveur joignable (${this.state.server.latencyMs} ms, ${this.state.server.peerCount} pairs, ${this.state.server.roomCount} salons)`
        : 'Serveur injoignable';
    }
    const peerCount = stats.degree ?? (this.state.peers || []).filter((p) => p.state === 'open').length;
    const peerNode = document.getElementById('peer-count');
    if (peerNode) peerNode.textContent = String(peerCount);
    const plural = document.getElementById('peer-plural');
    if (plural) plural.textContent = peerCount > 1 ? 's' : '';
    const footerRoom = document.getElementById('footer-room');
    if (footerRoom) footerRoom.textContent = this.state.room ? `Salon ${this.state.room}.` : 'Aucun salon actif.';
    const footerStore = document.getElementById('footer-store');
    if (footerStore) footerStore.textContent = this.state.storeMode === 'memory' ? 'mémoire volatile' : 'IndexedDB';
    const nav = document.getElementById('nav');
    if (nav) {
      for (const link of nav.querySelectorAll('a')) {
        if (link.dataset.view === this.currentRoute) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
    }
  }

  updateBanner() {
    const signaling = this.mesh.signaling;
    if (signaling?.status === 'killed') {
      banner('Signalisation coupée volontairement. Les canaux P2P établis continuent de fonctionner — les archives circulent toujours.', {
        kind: 'warn',
        action: {
          label: 'Rétablir',
          onClick: () => {
            this.mesh.reviveSignaling();
            toast('Reconnexion à la signalisation…');
          }
        }
      });
      return;
    }
    if (!navigator.onLine) {
      banner('Hors ligne : les archives locales restent consultables. Les opérations en attente repartiront à la reconnexion.', { kind: 'warn' });
      return;
    }
    if (!this.localhostNoticeShown && ['localhost', '127.0.0.1'].includes(location.hostname)) {
      this.localhostNoticeShown = true;
      banner('Contexte local : 127.0.0.1 ne désigne que cet appareil. Pour un téléphone ou une tablette, lancez « npm run start:lan » puis ouvrez l’URL LAN affichée par le serveur.', {
        kind: 'info',
        action: { label: 'Inviter', onClick: () => this.openInvite() }
      });
      return;
    }
    banner('');
  }

  /* ------------------------------------------------------------------ route */

  route() {
    const hash = location.hash.replace(/^#\/?/, '');
    const name = hash.split('?')[0] || 'salon';
    return ROUTES[name] ? name : 'salon';
  }

  render() {
    const route = this.route();
    if (route !== this.currentRoute) {
      for (const cleanup of this.cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          /* noop */
        }
      }
      this.currentRoute = route;
      document.getElementById('nav')?.classList.remove('is-open');
      document.getElementById('nav-toggle')?.setAttribute('aria-expanded', 'false');
    }
    const main = document.getElementById('main');
    if (!main) return;
    clear(main);
    const view = ROUTES[route] || renderArchives;
    try {
      main.append(view(this));
    } catch (error) {
      console.error('[app] render failed', error);
      main.append(el('div', { class: 'panel' }, [el('h2', { text: 'Erreur d’affichage' }), el('p', { text: String(error?.message || error) })]));
    }
    this.updateChrome();
    if (route === 'transfers') this.fillPending();
  }

  async fillPending() {
    const target = document.getElementById('pending-list');
    if (!target) return;
    const pending = await this.mesh.store.listPending();
    clear(target);
    if (!pending.length) {
      target.append(el('p', { class: 'panel__hint', text: 'Aucune opération en attente.' }));
      return;
    }
    const list = el('div', {});
    for (const op of pending) {
      list.append(
        el('div', { class: 'transfer__meta' }, [
          el('span', { text: op.type }),
          el('span', { class: 'mono', text: shortId(op.archiveId || '', 8, 6) }),
          el('span', { text: new Date(op.queuedAt).toLocaleTimeString('fr-FR') })
        ])
      );
    }
    target.append(list);
  }

  onViewCleanup(fn) {
    this.cleanups.push(fn);
  }

  navigate(hash) {
    if (location.hash === hash) this.render();
    else location.hash = hash;
  }

  /* --------------------------------------------------------------- actions */

  /** Bouton « Inviter » : deux choix, Créer ou Rejoindre. */
  openInvite(mode) {
    openRoomSheet(this, mode);
  }

  /** Démonstration jury : poignée de main QR sans aucun serveur (offre/réponse). */
  openHandshake(tab) {
    openHandshakeModal(this, tab);
  }

  toast(message, kind = 'info') {
    return toast(message, kind);
  }

  async setMode(mode) {
    await this.mesh.setMode(mode);
    await this.refresh();
    this.render();
  }

  /* ------------------------------------------------------------ LAB runner */

  mark(id, status, detail) {
    this.testResults.set(id, { status, detail, at: Date.now() });
    const label = LAB_TESTS.find((t) => t.id === id)?.title || id;
    console.info(`[lab] ${label} → ${status}: ${detail}`);
    return { ok: status === 'pass', status, detail };
  }

  async runTest(id) {
    const mesh = this.mesh;
    await this.refresh();
    try {
      switch (id) {
        case 'datachannel': {
          const links = mesh.openLinks();
          if (!links.length) {
            return this.mark(id, 'fail', 'Aucun canal ouvert. Ouvrez un second navigateur (ou profil privé) et connectez-le par QR ou par salon.');
          }
          const probe = await mesh.probeLatency();
          const measured = probe.filter((p) => p.rttMs !== null);
          if (!measured.length) return this.mark(id, 'fail', 'Aucun pong reçu : le canal est ouvert mais ne répond pas.');
          return this.mark(id, 'pass', `RTT mesuré sur ${measured.length} canal(aux) : ${measured.map((p) => `${shortId(p.peer)} ${p.rttMs} ms`).join(' · ')}`);
        }
        case 'signaling-kill': {
          const before = mesh.openLinks().length;
          if (!before) return this.mark(id, 'fail', 'Aucun pair connecté : impossible de prouver la survie du canal sans serveur.');
          if (mesh.signaling?.status !== 'online') return this.mark(id, 'fail', 'La signalisation n’était pas active (rejoignez un salon d’abord).');
          mesh.killSignaling();
          await sleep(600);
          const after = mesh.openLinks().length;
          const probe = await mesh.probeLatency();
          const flowing = probe.filter((p) => p.rttMs !== null);
          const down = mesh.signaling?.status === 'killed';
          this.state.signaling = 'killed';
          this.updateBanner();
          this.updateChrome();
          if (!down) return this.mark(id, 'fail', 'Le WebSocket répond encore : le test n’a rien coupé.');
          if (after < before) return this.mark(id, 'fail', `Connexions perdues : ${before} → ${after}.`);
          if (!flowing.length) return this.mark(id, 'fail', `Signalisation coupée, ${after} canal(aux) ouvert(s), mais aucun échange reçu.`);
          return this.mark(
            id,
            'pass',
            `WebSocket coupé. ${after} canal(aux) toujours ouvert(s), ${flowing.length} pong(s) reçu(s) sans serveur (RTT ${flowing[0].rttMs} ms).`
          );
        }
        case 'peer-fail': {
          const link = mesh.openLinks()[0];
          if (!link) return this.mark(id, 'fail', 'Aucun pair à faire tomber.');
          const view = (this.state.archives || []).find((a) => a.health.holders.includes(link.id));
          const archiveId = view?.record.id;
          const beforeConfirmed = view?.health.confirmed ?? null;
          const result = await mesh.failPeer(link.id);
          await sleep(1400);
          await this.refresh();
          const stillOpen = Boolean(mesh.peers.get(link.id)?.isOpen);
          const ackDropped = archiveId ? !(mesh.ackCache.get(archiveId)?.has(link.id)) : null;
          const health = archiveId ? await mesh.transfer.healthFor(archiveId) : null;
          if (stillOpen) return this.mark(id, 'fail', 'Le lien est toujours ouvert après la fermeture demandée.');
          const parts = [
            `pair ${shortId(link.id)} fermé (${result.before} → ${result.after} lien(s))`,
            ackDropped === null ? 'aucune archive partagée avec ce pair' : `accusé de replica retiré : ${ackDropped ? 'oui' : 'non'}`,
            health ? `replicas ${beforeConfirmed} → ${health.confirmed}/${health.target}` : null
          ].filter(Boolean);
          return this.mark(id, 'pass', parts.join(' · '));
        }
        case 'corruption': {
          const view = (this.state.archives || []).find((a) => a.health.holders.length) || (this.state.archives || [])[0];
          if (!view) return this.mark(id, 'fail', 'Aucune archive à tester.');
          if (!mesh.openLinks().length) return this.mark(id, 'fail', 'Aucun pair connecté pour recevoir le chunk corrompu.');
          const result = await mesh.transfer.injectCorruptChunk(view.record.id);
          if (result.timeout) return this.mark(id, 'fail', `Aucune réponse du pair ${shortId(result.peer)} (timeout 4 s).`);
          if (result.rejected) {
            return this.mark(id, 'pass', `Le pair ${shortId(result.peer)} a rejeté le chunk 0 corrompu (nack reçu, contenu non stocké).`);
          }
          return this.mark(id, 'fail', 'Le chunk corrompu n’a pas été rejeté.');
        }
        case 'resume': {
          const view = (this.state.archives || []).find(
            (a) => a.localComplete && a.record.chunkCount > 1 && a.health.holders.some((h) => mesh.peers.get(h)?.isOpen)
          );
          if (!view) {
            return this.mark(
              id,
              'fail',
              'Prérequis : une archive complète localement et au moins un pair qui la détient. Publiez une archive depuis un second navigateur.'
            );
          }
          const index = view.record.chunkCount - 1;
          await mesh.store.deleteChunk(view.record.id, index);
          const before = (await mesh.store.chunkIndices(view.record.id)).length;
          mesh.note('lab-resume-start', { archiveId: view.record.id, index });
          await mesh.transfer.pullArchive(view.record.id, { reason: 'lab-resume' });
          const deadline = Date.now() + 9000;
          let after = before;
          while (Date.now() < deadline) {
            after = (await mesh.store.chunkIndices(view.record.id)).length;
            if (after >= view.record.chunkCount) break;
            await sleep(250);
          }
          if (after >= view.record.chunkCount) {
            return this.mark(id, 'pass', `Chunk ${index} supprimé puis récupéré : ${before} → ${after}/${view.record.chunkCount} chunks, hachage revérifié.`);
          }
          return this.mark(id, 'fail', `Chunk manquant non récupéré (${after}/${view.record.chunkCount}) — le pair détenteur ne répond pas ?`);
        }
        case 'replication': {
          const views = await mesh.transfer.archiveViews();
          if (!views.length) return this.mark(id, 'fail', 'Aucune archive publiée.');
          const healthy = views.filter((v) => v.health.confirmed >= REPLICA_TARGET);
          const best = views.reduce((max, v) => Math.max(max, v.health.confirmed), 0);
          if (!healthy.length) {
            return this.mark(
              id,
              'fail',
              `Meilleure couverture : ${best}/${REPLICA_TARGET} replicas (${mesh.openLinks().length} pair(s) connecté(s)). Il faut au moins 2 autres pairs pour ce test.`
            );
          }
          return this.mark(
            id,
            'pass',
            `${healthy.length}/${views.length} archive(s) à ${REPLICA_TARGET} replicas confirmés : ${healthy.map((v) => `${v.record.title} (${v.health.confirmed})`).join(', ')}`
          );
        }
        case 'offline': {
          const testId = 'f'.repeat(64);
          const buffer = crypto.getRandomValues(new Uint8Array(2048)).buffer;
          const hash = await hashBytes(buffer);
          await mesh.store.putChunk(testId, 0, buffer, hash);
          const back = await mesh.store.getChunk(testId, 0);
          const roundTrip = Boolean(back) && (await hashBytes(back.bytes)) === hash;
          await mesh.store.deleteChunk(testId, 0);
          const sw = 'serviceWorker' in navigator;
          const controlled = Boolean(navigator.serviceWorker?.controller);
          const cacheNames = await caches.keys().catch(() => []);
          if (!roundTrip) return this.mark(id, 'fail', `Lecture IndexedDB incohérente (mode ${mesh.store.mode}).`);
          return this.mark(
            id,
            'pass',
            `Chunk 2 Ko écrit/relu et re-haché (${mesh.store.mode}) · Service Worker ${sw ? 'présent' : 'absent'} · page ${controlled ? 'contrôlée' : 'non contrôlée (rechargement requis)'} · ${cacheNames.length} cache(s) shell`
          );
        }
        case 'latency': {
          const probe = await mesh.probeLatency();
          if (!probe.length) return this.mark(id, 'fail', 'Aucun pair à sonder.');
          const measured = probe.filter((p) => p.rttMs !== null);
          if (!measured.length) return this.mark(id, 'fail', 'Aucun pong : latence non mesurable.');
          const avg = measured.reduce((sum, p) => sum + p.rttMs, 0) / measured.length;
          return this.mark(
            id,
            'pass',
            `RTT moyen ${Math.round(avg)} ms · ${measured.map((p) => `${shortId(p.peer)} ${p.rttMs} ms${p.relayed ? ' (relais)' : ''}`).join(' · ')}`
          );
        }
        default:
          return this.mark(id, 'fail', 'Test inconnu');
      }
    } catch (error) {
      return this.mark(id, 'fail', `Erreur : ${error?.message || error}`);
    }
  }

  /* --------------------------------------------------------------- helpers */

  pendingFor(archiveId) {
    return (this.state.transfers || []).find((t) => t.archiveId === archiveId);
  }

  formatRate(value) {
    return formatRate(value);
  }

  formatBytes(value) {
    return formatBytes(value);
  }
}
