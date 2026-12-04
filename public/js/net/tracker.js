/**
 * Rendez-vous sans serveur à nous : trackers WebTorrent publics.
 *
 * Quand l'application est servie en statique (Cloudflare Pages, GitHub Pages…), il
 * n'existe aucun serveur de signalisation COMMON. Pour qu'un code à 6 chiffres suffise
 * à se trouver, on utilise le protocole WebSocket des trackers WebTorrent : chaque
 * salon devient un « essaim » identifié par une empreinte du code ; le tracker ne fait
 * que transmettre des offres et réponses SDP (quelques centaines d'octets) entre les
 * navigateurs de l'essaim. Aucun octet d'archive n'y passe : la connexion obtenue est
 * un DataChannel WebRTC direct, ensuite le tracker n'est plus utile.
 *
 * Expose la même surface que SignalingClient (status, connect, kill, revive, close,
 * signal) pour que MeshManager ne fasse pas de différence.
 *
 * Écrit à la main : zéro dépendance (règle du projet).
 */

export const DEFAULT_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.webtorrent.dev',
  'wss://tracker.files.fm:7073/announce'
];

const OFFER_TTL_MS = 50_000;
const REANNOUNCE_MS = 25_000;
const ANSWER_GUARD_MS = 15_000;
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomString(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('');
}

async function sha1Hex(text) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Empreinte de 20 caractères ASCII : longueur exigée par les trackers pour info_hash. */
export async function swarmIdFor(room) {
  return (await sha1Hex(`common-2046/salon/${room}`)).slice(0, 20);
}

export class TrackerSignaling {
  constructor({ room, mesh, urls = DEFAULT_TRACKERS, onStatus, waitIce }) {
    this.room = room;
    this.mesh = mesh;
    this.urls = urls;
    this.onStatus = onStatus || (() => {});
    this.waitIce = waitIce;
    this.kind = 'tracker';
    this.peerId = randomString(20);
    this.infoHash = '';
    this.sockets = new Map(); // url -> { ws, offers: Map, attempts, timer, announceTimer }
    this.byTrackerPeer = new Map(); // tracker peer_id -> PeerLink
    this.answering = new Map(); // tracker peer_id -> timestamp
    this.status = 'offline';
    this.killed = false;
    this.connectedAt = null;
    this.messagesIn = 0;
    this.messagesOut = 0;
    this.lastError = null;
  }

  setStatus(status, detail = {}) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus(status, { ...detail, via: 'tracker', at: Date.now() });
  }

  refreshStatus() {
    if (this.killed) return this.setStatus('killed');
    const open = [...this.sockets.values()].some((s) => s.ws?.readyState === WebSocket.OPEN);
    if (open) {
      if (!this.connectedAt) this.connectedAt = Date.now();
      this.setStatus('online');
    } else {
      this.connectedAt = null;
      this.setStatus([...this.sockets.values()].some((s) => s.ws) ? 'connecting' : 'offline');
    }
  }

  async connect() {
    if (this.killed) return;
    if (!this.infoHash) this.infoHash = await swarmIdFor(this.room);
    for (const url of this.urls) this.open(url);
    this.refreshStatus();
  }

  open(url) {
    if (this.killed) return;
    let entry = this.sockets.get(url);
    if (!entry) {
      entry = { url, ws: null, offers: new Map(), attempts: 0, timer: null, announceTimer: null };
      this.sockets.set(url, entry);
    }
    if (entry.ws && entry.ws.readyState <= WebSocket.OPEN) return;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      this.lastError = String(error?.message || error);
      this.retry(entry);
      return;
    }
    entry.ws = ws;
    ws.onopen = () => {
      entry.attempts = 0;
      this.refreshStatus();
      this.announce(entry, 'started');
      clearInterval(entry.announceTimer);
      entry.announceTimer = setInterval(() => this.announce(entry), REANNOUNCE_MS);
    };
    ws.onmessage = (event) => {
      this.messagesIn += 1;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.handle(entry, msg).catch((error) => {
        this.lastError = String(error?.message || error);
      });
    };
    ws.onerror = () => {
      this.lastError = `tracker injoignable : ${url}`;
    };
    ws.onclose = () => {
      entry.ws = null;
      clearInterval(entry.announceTimer);
      this.dropOffers(entry);
      this.refreshStatus();
      this.retry(entry);
    };
  }

  retry(entry) {
    if (this.killed) return;
    clearTimeout(entry.timer);
    entry.attempts += 1;
    const delay = Math.min(30_000, 1500 * 2 ** Math.min(entry.attempts, 4));
    entry.timer = setTimeout(() => this.open(entry.url), delay);
  }

  send(entry, obj) {
    if (entry.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      entry.ws.send(JSON.stringify(obj));
      this.messagesOut += 1;
      return true;
    } catch {
      return false;
    }
  }

  dropOffers(entry, { olderThan = 0 } = {}) {
    const now = Date.now();
    for (const [id, offer] of entry.offers) {
      if (olderThan && now - offer.createdAt < olderThan) continue;
      try {
        offer.pc.close();
      } catch {
        /* noop */
      }
      entry.offers.delete(id);
    }
  }

  /** Nombre d'offres utile : autant que de voisins manquants, entre 1 et 3. */
  offerCount() {
    const open = this.mesh.openLinks().length;
    const missing = Math.max(1, (this.mesh.profile?.maxDegree || 4) - open);
    return Math.min(3, missing);
  }

  async makeOffer() {
    const pc = new RTCPeerConnection(this.mesh.iceConfig);
    const dc = pc.createDataChannel('c2046', { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    await this.waitIce(pc, 3000);
    return { id: randomString(20), pc, dc, sdp: pc.localDescription?.sdp || '', createdAt: Date.now() };
  }

  async announce(entry, event) {
    if (this.killed || entry.ws?.readyState !== WebSocket.OPEN) return;
    this.dropOffers(entry, { olderThan: OFFER_TTL_MS });
    const wanted = this.offerCount() - entry.offers.size;
    const offers = [];
    for (let i = 0; i < wanted; i += 1) {
      try {
        const offer = await this.makeOffer();
        entry.offers.set(offer.id, offer);
        offers.push(offer);
      } catch (error) {
        this.lastError = String(error?.message || error);
      }
    }
    const message = {
      action: 'announce',
      info_hash: this.infoHash,
      peer_id: this.peerId,
      numwant: offers.length,
      uploaded: 0,
      downloaded: 0,
      left: 0,
      offers: offers.map((o) => ({ offer_id: o.id, offer: { type: 'offer', sdp: o.sdp } }))
    };
    if (event) message.event = event;
    this.send(entry, message);
  }

  /**
   * Une seule connexion par paire : quand deux offres se croisent, on garde celle dont
   * l'émetteur a le plus petit peer_id. Les deux côtés font le même choix.
   */
  keepOffererIs(offererPeerId, otherPeerId) {
    return offererPeerId < otherPeerId;
  }

  async handle(entry, msg) {
    if (!msg || msg.info_hash !== this.infoHash) return;
    if (msg.peer_id === this.peerId) return;
    if (msg.offer && msg.offer_id && msg.peer_id) await this.onOffer(entry, msg);
    else if (msg.answer && msg.offer_id && msg.peer_id) await this.onAnswer(entry, msg);
  }

  async onOffer(entry, msg) {
    const from = String(msg.peer_id);
    const existing = this.byTrackerPeer.get(from);
    if (existing && !existing.closed) {
      if (existing.isOpen) return;
      // Offres croisées : on ne garde que la connexion dont l'offreur a le plus petit id.
      if (!this.keepOffererIs(from, this.peerId)) return;
      existing.close('glare');
    }
    const guard = this.answering.get(from);
    if (guard && Date.now() - guard < ANSWER_GUARD_MS) return;
    if (this.mesh.openLinks().length >= (this.mesh.profile?.maxDegree || 4) + 1) return;
    this.answering.set(from, Date.now());
    const pc = new RTCPeerConnection(this.mesh.iceConfig);
    const link = this.mesh.createLink({ id: `trk-${from.slice(0, 8)}-${randomString(4)}`, pc, direction: 'in' });
    link.arrival = 'newcomer'; // c'est lui qui vient d'annoncer : il arrive.
    this.byTrackerPeer.set(from, link);
    await pc.setRemoteDescription({ type: 'offer', sdp: String(msg.offer.sdp || '') });
    await pc.setLocalDescription(await pc.createAnswer());
    await this.waitIce(pc, 3000);
    this.send(entry, {
      action: 'announce',
      info_hash: this.infoHash,
      peer_id: this.peerId,
      to_peer_id: from,
      offer_id: msg.offer_id,
      answer: { type: 'answer', sdp: pc.localDescription?.sdp || '' }
    });
  }

  async onAnswer(entry, msg) {
    const offer = entry.offers.get(msg.offer_id);
    if (!offer) return;
    entry.offers.delete(msg.offer_id);
    const from = String(msg.peer_id);
    const existing = this.byTrackerPeer.get(from);
    if (existing && !existing.closed) {
      if (existing.isOpen || !this.keepOffererIs(this.peerId, from)) {
        offer.pc.close();
        return;
      }
      existing.close('glare');
    }
    const link = this.mesh.createLink({
      id: `trk-${from.slice(0, 8)}-${randomString(4)}`,
      pc: offer.pc,
      dc: offer.dc,
      direction: 'out'
    });
    link.arrival = 'existing'; // il a répondu à notre annonce : il était déjà là.
    this.byTrackerPeer.set(from, link);
    await offer.pc.setRemoteDescription({ type: 'answer', sdp: String(msg.answer.sdp || '') });
  }

  /** Pas de relais ciblé via un tracker : le maillage relaie lui-même ses signaux. */
  signal() {
    return false;
  }

  stopAll() {
    for (const entry of this.sockets.values()) {
      clearTimeout(entry.timer);
      clearInterval(entry.announceTimer);
      this.dropOffers(entry);
      try {
        entry.ws?.close(1000, 'bye');
      } catch {
        /* noop */
      }
      entry.ws = null;
    }
  }

  kill() {
    this.killed = true;
    this.stopAll();
    this.setStatus('killed');
  }

  revive() {
    this.killed = false;
    this.connect();
  }

  close() {
    this.killed = true;
    this.stopAll();
    this.sockets.clear();
    this.setStatus('closed');
  }
}
