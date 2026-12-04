/**
 * MeshManager — the distributed core that runs in the browser.
 *
 * Responsibilities:
 *  - WebRTC link lifecycle (outbound, inbound, QR-only handshake)
 *  - message gate (structure, dedup, rate limit, signature) + bounded forwarding
 *  - heartbeat, peer failure detection, neighbour pruning, reconnection
 *  - room admission, block list
 *  - P2P LAB measurements (real stats only)
 */
import { createEnvelope, signEnvelope, MessageGuard, LIMITS } from '../core/protocol.js';
import { ForwardCache, decideRoute, decrementTtl } from '../core/routing.js';
import { meshSummary, selectNeighbors, scorePeer } from '../core/mesh.js';
import { PeerLink, buildIceConfig } from './peer.js';
import { SignalingClient } from './signaling.js';
import { TrackerSignaling, DEFAULT_TRACKERS } from './tracker.js';
import { encodeInvite, decodeInvite, fragmentInvite, buildInviteLink } from './invite.js';
import { profileFor, DEFAULT_MODE } from '../core/eco.js';
import { TransferEngine } from './transfer.js';
import { ThroughputMeter } from '../core/chunking.js';
import { randomId, normalizeRoomCode, shortId } from '../core/util.js';

/** Nom lisible quand la personne n’a pas choisi de nom : « Appareil K7M2 ». */
export const deviceName = (id) => `Appareil ${String(id || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase()}`;

const REQUIRED_SIGNATURE = new Set(['hello', 'archive-announce', 'replica-ack', 'chunk-req', 'admission']);

export class MeshManager {
  constructor({ identity, store }) {
    this.identity = identity;
    this.store = store;
    this.mode = DEFAULT_MODE;
    this.profile = profileFor(DEFAULT_MODE);
    this.room = '';
    this.peers = new Map();
    this.pending = new Map();
    this.invites = new Map();
    this.archives = new Map();
    this.ackCache = new Map();
    this.publicKeys = new Map();
    this.blocked = new Set();
    this.reports = [];
    this.admission = { mode: 'open', allow: [] };
    this.admissionRequests = new Set();
    this.roomPeers = new Set();
    // Arrivées : 'existing' (déjà là quand on entre) ou 'newcomer' (arrivé après nous).
    // Sert uniquement à choisir la phrase : « X a rejoint » ou « Bienvenue, vous êtes avec X ».
    this.arrivals = new Map();
    this.greeted = new Set();
    this.labels = new Map();
    this.observedLinks = new Map();
    this.guard = new MessageGuard({ selfId: identity.id });
    this.forward = new ForwardCache();
    this.rates = { in: new ThroughputMeter(), out: new ThroughputMeter() };
    this.counters = {
      messagesIn: 0,
      messagesOut: 0,
      rejected: 0,
      forwarded: 0,
      duplicates: 0,
      rateLimited: 0,
      badSignatures: 0,
      relayedSignals: 0,
      peersSeen: 0,
      peerFailures: 0
    };
    this.events = [];
    this.listeners = new Map();
    this.timers = {};
    this.iceConfig = buildIceConfig({});
    this.signaling = null;
    // Mise en relation : 'server' (notre /ws), 'tracker' (trackers WebTorrent publics,
    // hébergement statique) ou 'auto' (on sonde /api/health une fois).
    this.rendezvous = 'auto';
    this.rendezvousResolved = null;
    this.trackerUrls = DEFAULT_TRACKERS;
    this.started = false;
    this.identityLabel = identity.label || 'Anonyme';
    this.transfer = new TransferEngine(this);
  }

  /* --------------------------------------------------------------- events */

  on(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
    return () => this.listeners.get(type)?.delete(handler);
  }

  emit(type, payload) {
    for (const handler of this.listeners.get(type) || []) {
      try {
        handler(payload);
      } catch (error) {
        console.error('[mesh] listener error', type, error);
      }
    }
  }

  note(kind, detail = {}) {
    const entry = { at: Date.now(), kind, ...detail };
    this.events.push(entry);
    if (this.events.length > 200) this.events.shift();
    this.emit('event', entry);
    return entry;
  }

  /* ----------------------------------------------------------------- boot */

  async init() {
    await this.store.open();
    this.mode = await this.store.get('mode', DEFAULT_MODE);
    this.profile = profileFor(this.mode);
    this.identityLabel = await this.store.get('label', this.identity.label || 'Anonyme');
    this.admission = await this.store.get('admission', { mode: 'open', allow: [] });
    this.blocked = new Set(await this.store.get('blocked', []));
    this.reports = await this.store.get('reports', []);
    this.iceConfig = buildIceConfig(await this.store.get('ice', { stun: '', turn: null }));
    for (const record of await this.store.listArchives()) {
      this.archives.set(record.id, record);
      const acks = await this.store.listAcks(record.id);
      this.ackCache.set(record.id, new Map(acks.map((ack) => [ack.peer, ack])));
    }
    this.started = true;
    this.startTimers();
    this.emit('ready', this.snapshot());
    return this;
  }

  startTimers() {
    this.stopTimers();
    this.timers.heartbeat = setInterval(() => this.heartbeatTick(), this.profile.heartbeatMs);
    this.timers.replication = setInterval(() => this.transfer.tick(), Math.max(1500, this.profile.replicationDelayMs));
    this.timers.stats = setInterval(() => this.refreshStats(), 3000);
    this.timers.gossip = setInterval(() => this.gossipTick(), this.profile.gossipMs);
  }

  stopTimers() {
    for (const timer of Object.values(this.timers)) clearInterval(timer);
    this.timers = {};
  }

  /* ------------------------------------------------------------- settings */

  async setMode(mode) {
    this.mode = profileFor(mode).id;
    this.profile = profileFor(this.mode);
    await this.store.set('mode', this.mode);
    for (const link of this.peers.values()) link.setProfile(this.profile);
    this.startTimers();
    this.pruneDegree();
    this.transfer.setProfile(this.profile);
    this.emit('mode', this.mode);
    return this.mode;
  }

  async setLabel(label) {
    this.identityLabel = String(label || '').slice(0, 32) || 'Anonyme';
    await this.store.set('label', this.identityLabel);
    await this.broadcast('hello', { label: this.identityLabel });
    this.emit('identity', { label: this.identityLabel });
  }

  async setIce(settings) {
    this.iceConfig = buildIceConfig(settings);
    await this.store.set('ice', settings);
    return this.iceConfig;
  }

  /* ----------------------------------------------------------- signaling */

  async joinRoom(code) {
    const room = normalizeRoomCode(code);
    if (!room) throw new Error('Code de salon invalide : 4 à 12 caractères A-Z / 0-9.');
    const changed = room !== this.room;
    this.room = room;
    this.roomPeers = new Set();
    if (changed) {
      this.arrivals.clear();
      this.greeted.clear();
    }
    await this.store.set('room', room);
    this.signaling?.close();
    const mode = await this.resolveRendezvous();
    if (mode === 'tracker') {
      this.signaling = new TrackerSignaling({
        room,
        mesh: this,
        urls: this.trackerUrls,
        waitIce: waitIceComplete,
        onStatus: (status, detail) => this.emit('signaling', { status, ...detail })
      });
    } else {
      this.signaling = new SignalingClient({
        room,
        peerId: this.identity.id,
        onStatus: (status, detail) => this.emit('signaling', { status, ...detail }),
        onMessage: (msg) => this.handleRelayedSignal(msg.from, msg.data),
        onPeers: (peers, meta) => this.handlePresence(peers, meta)
      });
    }
    this.signaling.connect();
    // L’acceptation est automatique : dès qu’un pair est annoncé dans le salon,
    // maybeConnect() ouvre le canal sans aucune action de l’utilisateur.
    this.note('room-joined', { room, by: 'user' });
    this.emit('room', { room });
    return room;
  }

  /** Notre serveur répond-il ? Sinon (site statique) : trackers publics. */
  async resolveRendezvous() {
    if (this.rendezvous !== 'auto') return this.rendezvous;
    if (this.rendezvousResolved) return this.rendezvousResolved;
    let mode = 'tracker';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const response = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
      clearTimeout(timer);
      const data = response.ok ? await response.json() : null;
      if (data && /common-2046/.test(String(data.service || ''))) mode = 'server';
    } catch {
      mode = 'tracker';
    }
    this.rendezvousResolved = mode;
    return mode;
  }

  /** Force le mode de mise en relation (tests, réglages). urls : trackers à utiliser. */
  setRendezvous(mode, urls) {
    this.rendezvous = ['server', 'tracker'].includes(mode) ? mode : 'auto';
    this.rendezvousResolved = null;
    if (Array.isArray(urls) && urls.length) this.trackerUrls = urls;
  }

  /** Enregistre une RTCPeerConnection négociée ailleurs (tracker) comme lien du maillage. */
  createLink({ id, pc, dc = null, direction }) {
    const link = new PeerLink({ id, pc, dc, direction, profile: this.profile, handlers: this.linkHandlers() });
    if (!dc) pc.ondatachannel = (event) => link.attach(event.channel, 'in');
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) link.close(`pc-${pc.connectionState}`);
    };
    this.peers.set(id, link);
    this.emit('peers', this.peerList());
    return link;
  }

  leaveRoom() {
    this.signaling?.close();
    this.signaling = null;
    this.room = '';
    this.roomPeers.clear();
    this.emit('room', { room: '' });
  }

  handlePresence(peers, meta = {}) {
    for (const peer of peers) {
      if (!peer || peer === this.identity.id) continue;
      this.roomPeers.add(peer);
      this.counters.peersSeen += 1;
      if (meta.type === 'peer-leave') {
        this.roomPeers.delete(peer);
        this.arrivals.delete(peer);
        const wasGreeted = this.greeted.delete(peer);
        if (wasGreeted) this.note('peer-left-room', { peer, label: this.labels.get(peer) || null });
        continue;
      }
      if (!this.arrivals.has(peer)) this.arrivals.set(peer, meta.type === 'peer-join' ? 'newcomer' : 'existing');
      this.maybeConnect(peer);
    }
    this.emit('presence', { peers: [...this.roomPeers] });
  }

  handleRelayedSignal(from, data) {
    if (!from) return;
    this.handleSignal(from, data, 'server-signaling');
  }

  maybeConnect(peerId) {
    if (!peerId || peerId === this.identity.id || this.blocked.has(peerId)) return;
    const attempt = () => {
      if (this.blocked.has(peerId) || this.peers.get(peerId)?.isOpen || this.pending.has(peerId)) return;
      if (this.openLinks().some((link) => link.id === peerId)) return;
      if (this.openLinks().length >= this.profile.maxDegree + 1) return;
      this.connectTo(peerId).catch((error) =>
        this.note('connect-failed', { peer: peerId, error: String(error?.message || error) })
      );
    };
    if (this.invites.size) {
      // Une invitation QR est en cours : le nouveau venu arrive peut-être par elle.
      // On lui laisse le temps d’aboutir, puis les gardes ci-dessus tranchent.
      setTimeout(attempt, 4000);
      return;
    }
    if (this.identity.id <= peerId) {
      // Deterministic initiator: the lexicographically smaller peer id sends the offer,
      // which prevents offer glare when both sides see each other in the room at once.
      attempt();
    } else {
      // Fallback: if the other side never offers (tab throttled, ICE failure), we try too.
      setTimeout(attempt, 2500);
    }
  }

  async connectTo(peerId) {
    if (typeof RTCPeerConnection === 'undefined') throw new Error('WebRTC indisponible');
    if (this.peers.get(peerId)?.isOpen || this.pending.has(peerId)) return null;
    const pc = new RTCPeerConnection(this.iceConfig);
    const channel = pc.createDataChannel('c2046', { ordered: true });
    const link = new PeerLink({
      id: peerId,
      pc,
      dc: channel,
      direction: 'out',
      profile: this.profile,
      handlers: this.linkHandlers()
    });
    this.peers.set(peerId, link);
    const pending = { pc, link, candidates: [], createdAt: Date.now() };
    this.pending.set(peerId, pending);
    pc.onicecandidate = (event) => {
      if (event.candidate) this.sendSignal(peerId, { candidate: event.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) link.close(`pc-${pc.connectionState}`);
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceComplete(pc);
    this.sendSignal(peerId, { sdp: { type: 'offer', sdp: pc.localDescription?.sdp || '' } });
    this.emit('peers', this.peerList());
    return link;
  }

  async acceptOffer(from, sdp) {
    // Glare guard: drop our own half-open outbound offer to the same peer.
    const stale = this.pending.get(from);
    // Glare = deux offres croisées pendant la négociation. Un canal déjà ouvert
    // n’est jamais une négociation en cours : le fermer ici faisait tomber tout le
    // maillage en cascade (constaté en E2E pendant une réplication).
    if (stale && !stale.incoming && !stale.link?.isOpen) {
      try {
        stale.link?.close('glare');
      } catch {
        /* noop */
      }
      this.pending.delete(from);
    }
    const pc = new RTCPeerConnection(this.iceConfig);
    const link = new PeerLink({
      id: `in-${randomId(6)}`,
      pc,
      dc: null,
      direction: 'in',
      profile: this.profile,
      handlers: this.linkHandlers()
    });
    pc.ondatachannel = (event) => link.attach(event.channel, 'in');
    pc.onicecandidate = (event) => {
      if (event.candidate) this.sendSignal(from, { candidate: event.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) link.close(`pc-${pc.connectionState}`);
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: String(sdp.sdp || '') });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitIceComplete(pc);
    const pending = { pc, link, candidates: [], createdAt: Date.now(), incoming: true };
    this.pending.set(from, pending);
    this.peers.set(link.id, link);
    this.sendSignal(from, { sdp: { type: 'answer', sdp: pc.localDescription?.sdp || '' } });
    for (const candidate of pending.candidates) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        /* stale candidate */
      }
    }
    pending.candidates = [];
    return link;
  }

  async handleSignal(from, data, via = 'unknown') {
    if (!from || !data) return;
    if (data.sdp?.type === 'offer') {
      await this.acceptOffer(from, data.sdp);
      return;
    }
    if (data.sdp?.type === 'answer') {
      const pending = this.pending.get(from);
      if (pending?.pc && pending.pc.signalingState !== 'stable') {
        try {
          await pending.pc.setRemoteDescription({ type: 'answer', sdp: String(data.sdp.sdp || '') });
        } catch (error) {
          this.note('answer-failed', { peer: from, error: String(error?.message || error) });
        }
        return;
      }
      await this.completeRelayedInvite(from, data);
      return;
    }
    if (data.candidate) {
      const pending = this.pending.get(from);
      if (!pending?.pc) return;
      if (pending.pc.remoteDescription) {
        try {
          await pending.pc.addIceCandidate(data.candidate);
        } catch {
          /* ignore late candidates */
        }
      } else {
        pending.candidates.push(data.candidate);
      }
    }
  }

  /**
   * Invitation répondue automatiquement : l’invité a renvoyé sa réponse par le
   * serveur de signalisation, l’hôte n’a donc ni QR à scanner ni texte à coller.
   * Sans serveur, on retombe sur le QR de réponse (comportement historique).
   */
  async completeRelayedInvite(from, data) {
    if (!from || !data?.sdp?.sdp) return false;
    // Uniquement l’invitation désignée : une réponse SDP sans inviteId (réponse
    // tardive d’une négociation de salon) ne doit jamais détourner un QR en attente.
    const candidate = data.inviteId ? this.invites.get(data.inviteId) : null;
    if (!candidate?.pc || candidate.pc.signalingState !== 'have-local-offer') return false;
    try {
      await candidate.pc.setRemoteDescription({ type: 'answer', sdp: String(data.sdp.sdp) });
    } catch (error) {
      this.note('answer-failed', { peer: from, error: String(error?.message || error) });
      return false;
    }
    const link = candidate.link;
    const existing = this.peers.get(from);
    if (existing && existing !== link && existing.isOpen) {
      // Déjà connectés (même salon) : on garde le canal existant, l’invitation
      // n’est qu’un doublon. Aucun lien orphelin ne doit rester dans la carte.
      try {
        link?.close('already-connected');
      } catch {
        /* noop */
      }
      for (const [id, invite] of this.invites) if (invite === candidate) this.invites.delete(id);
      this.note('invite-completed', { peer: from, room: this.room, alreadyOpen: true });
      this.emit('peers', this.peerList());
      return true;
    }
    if (link) {
      if (this.peers.get(link.id) === link) this.peers.delete(link.id);
      link.id = from;
      this.peers.set(from, link);
      this.roomPeers.add(from);
    }
    this.arrivals.set(from, 'newcomer');
    for (const [id, invite] of this.invites) if (invite === candidate) this.invites.delete(id);
    this.note('invite-completed', { peer: from, room: this.room });
    this.emit('peers', this.peerList());
    return true;
  }

  sendSignal(peerId, data) {
    const normalized = data.sdp
      ? { sdp: { type: data.sdp.type, sdp: String(data.sdp.sdp || '') } }
      : { candidate: data.candidate };
    const viaServer = this.signaling?.status === 'online' && this.signaling.signal(peerId, normalized);
    if (viaServer) return true;
    this.relaySignal(peerId, normalized);
    return false;
  }

  /** Decentralised signaling: SDP travels through existing DataChannels, multi-hop. */
  async relaySignal(peerId, data) {
    this.counters.relayedSignals += 1;
    const envelope = await signEnvelope(
      createEnvelope({
        from: this.identity.id,
        type: 'signal',
        payload: data,
        to: peerId,
        ttl: LIMITS.maxTtl
      }),
      this.identity
    );
    const direct = this.peers.get(peerId);
    if (direct?.isOpen) {
      direct.sendJson(envelope);
      return;
    }
    const targets = selectNeighbors(this.neighborList(), this.profile.fanout).kept;
    for (const target of targets) this.peers.get(target.id)?.sendJson(envelope);
  }

  /* ------------------------------------------------------------ QR invites */

  async createInvite() {
    const pc = new RTCPeerConnection(this.iceConfig);
    const channel = pc.createDataChannel('c2046', { ordered: true });
    const inviteId = randomId(10);
    const link = new PeerLink({
      id: `inv-${inviteId}`,
      pc,
      dc: channel,
      direction: 'out',
      profile: this.profile,
      handlers: this.linkHandlers()
    });
    this.peers.set(link.id, link);
    this.invites.set(inviteId, { pc, link, createdAt: Date.now(), room: this.room });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceComplete(pc, 3500);
    const payload = {
      v: 1,
      kind: 'offer',
      inviteId,
      room: this.room,
      peer: this.identity.id,
      label: this.identityLabel,
      pub: { x: this.identity.publicJwk.x, y: this.identity.publicJwk.y },
      sdp: { type: 'offer', sdp: pc.localDescription?.sdp || '' },
      at: Date.now()
    };
    const encoded = await encodeInvite(payload);
    const fragments = fragmentInvite(encoded);
    return {
      inviteId,
      encoded,
      fragments,
      room: this.room,
      url: buildInviteLink(encoded, this.room),
      candidates: countCandidates(pc.localDescription?.sdp || '')
    };
  }

  /** Answer an invite without any server: returns the encoded answer to hand back. */
  async acceptInvite(encoded, { autoJoin = false } = {}) {
    const payload = typeof encoded === 'string' ? await decodeInvite(encoded) : encoded;
    if (payload?.kind !== 'offer' || !payload.sdp?.sdp) throw new Error('Invitation invalide');
    if (payload.peer && payload.peer === this.identity.id) throw new Error('C’est votre propre invitation : ouvrez-la sur un autre appareil.');
    if (payload.peer && this.peers.get(payload.peer)?.isOpen) {
      // Déjà connectés (même salon) : rien à négocier, pas de second canal.
      this.note('invite-joined', { room: this.room, peer: payload.peer, relayed: true, alreadyOpen: true });
      return { inviteId: payload.inviteId, encoded: '', fragments: [], room: this.room, relayed: true, alreadyOpen: true, url: '' };
    }
    const pc = new RTCPeerConnection(this.iceConfig);
    const link = new PeerLink({
      // Clé = identité de l’hôte dès le départ : les gardes de maybeConnect() voient
      // ce canal et n’ouvrent pas une seconde connexion vers la même personne.
      id: payload.peer || `inv-${payload.inviteId || randomId(8)}`,
      pc,
      dc: null,
      direction: 'in',
      profile: this.profile,
      handlers: this.linkHandlers()
    });
    pc.ondatachannel = (event) => link.attach(event.channel, 'in');
    this.peers.set(link.id, link);
    if (payload.peer) this.pending.set(payload.peer, { pc, link, candidates: [], createdAt: Date.now(), incoming: true });
    await pc.setRemoteDescription({ type: 'offer', sdp: String(payload.sdp.sdp) });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitIceComplete(pc, 3500);
    if (payload.peer) {
      this.publicKeys.set(payload.peer, payload.pub);
      this.roomPeers.add(payload.peer);
      this.arrivals.set(payload.peer, 'existing');
    }
    const inviteRoom = normalizeRoomCode(payload.room || '');
    if (autoJoin && inviteRoom && (this.room !== inviteRoom || !this.signaling)) {
      // Automatisation : on entre dans le salon de l’hôte pour que la réponse lui
      // parvienne seule. Si le serveur est injoignable, le QR de réponse prend le relais.
      await this.joinRoom(inviteRoom).catch(() => {});
      if (payload.peer) this.arrivals.set(payload.peer, 'existing');
      await this.waitSignalingOnline(4000);
    } else if (inviteRoom) {
      this.room = inviteRoom;
      await this.store.set('room', this.room);
      this.emit('room', { room: this.room });
    }
    const answerPayload = {
      v: 1,
      kind: 'answer',
      inviteId: payload.inviteId,
      room: this.room,
      peer: this.identity.id,
      label: this.identityLabel,
      pub: { x: this.identity.publicJwk.x, y: this.identity.publicJwk.y },
      sdp: { type: 'answer', sdp: pc.localDescription?.sdp || '' },
      at: Date.now()
    };
    const encodedAnswer = await encodeInvite(answerPayload);
    // Automatisation : si le serveur de signalisation est joignable, la réponse
    // part directement chez l’hôte. Le QR de réponse reste le plan B hors ligne.
    const relayed =
      payload.peer && this.signaling?.status === 'online'
        ? this.signaling.signal(payload.peer, {
            sdp: { type: 'answer', sdp: String(answerPayload.sdp.sdp) },
            inviteId: payload.inviteId
          })
        : false;
    this.note('invite-joined', { room: this.room, peer: payload.peer || null, relayed });
    return {
      inviteId: payload.inviteId,
      encoded: encodedAnswer,
      fragments: fragmentInvite(encodedAnswer),
      room: this.room,
      relayed,
      url: buildInviteLink(encodedAnswer, this.room)
    };
  }

  /** Attend que la signalisation soit en ligne (au plus `ms`). Renvoie true si c’est le cas. */
  async waitSignalingOnline(ms = 4000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.signaling?.status === 'online') return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return this.signaling?.status === 'online';
  }

  async completeInvite(encoded) {
    const payload = typeof encoded === 'string' ? await decodeInvite(encoded) : encoded;
    if (payload?.kind !== 'answer') throw new Error('Réponse d’invitation invalide');
    const invite = this.invites.get(payload.inviteId);
    if (!invite) throw new Error('Invitation expirée ou inconnue');
    await invite.pc.setRemoteDescription({ type: 'answer', sdp: String(payload.sdp.sdp) });
    if (payload.peer) {
      this.publicKeys.set(payload.peer, payload.pub);
      this.roomPeers.add(payload.peer);
      this.arrivals.set(payload.peer, 'newcomer');
      const link = invite.link;
      if (link) {
        this.peers.delete(link.id);
        link.id = payload.peer;
        this.peers.set(payload.peer, link);
      }
    }
    this.invites.delete(payload.inviteId);
    this.note('invite-completed', { peer: payload.peer || null, room: this.room, manual: true });
    this.emit('peers', this.peerList());
    return { ok: true, peer: payload.peer || null };
  }

  /* --------------------------------------------------------- link plumbing */

  linkHandlers() {
    return {
      onState: (link) => {
        if (link.isOpen) this.onLinkOpen(link);
        this.emit('peers', this.peerList());
      },
      onReceive: (link, bytes) => {
        this.rates.in.add(bytes);
        link.lastSeen = Date.now();
      },
      onSend: (link, bytes) => this.rates.out.add(bytes),
      onMessage: (link, envelope) => {
        this.counters.messagesIn += 1;
        this.handleEnvelope(link, envelope);
      },
      onBinary: (link, frame) => this.transfer.receiveFrame(link, frame),
      onInvalid: (link, reason) => {
        this.counters.rejected += 1;
        this.note('invalid-frame', { peer: link?.id, reason });
      },
      onClose: (link, reason) => this.onLinkClose(link, reason)
    };
  }

  onLinkOpen(link) {
    // La négociation est terminée : l’entrée « pending » ne doit plus servir de
    // garde, sinon une offre tardive est prise pour un glare sur un canal sain.
    for (const [id, entry] of this.pending) if (entry.link === link) this.pending.delete(id);
    if (!link.helloSent) {
      link.helloSent = true;
      // Addressed to '*' and sent over this one link: the remote may not know our id yet.
      this.send(link, 'hello', { label: this.identityLabel }, { to: '*' }).catch(() => {});
    }
    if (!link.joinedNoted) {
      link.joinedNoted = true;
      // direction 'in' = quelqu’un nous a rejoint ; 'out' = nous l’avons rejoint.
      this.note('peer-open', { peer: link.id, direction: link.direction || 'out' });
    }
    this.transfer.onPeerUp(link);
    this.emit('peers', this.peerList());
  }

  onLinkClose(link, reason) {
    const known = this.peers.get(link.id);
    if (known === link) this.peers.delete(link.id);
    this.pending.delete(link.id);
    this.counters.peerFailures += 1;
    this.note('peer-down', { peer: link.id, reason });
    this.transfer.onPeerDown(link.id);
    this.emit('peers', this.peerList());
    this.emit('stats', this.stats());
  }

  openLinks() {
    return [...this.peers.values()].filter((link) => link.isOpen);
  }

  neighborList() {
    const now = Date.now();
    return this.openLinks().map((link) => ({
      id: link.id,
      connected: true,
      score: scorePeer({
        rttMs: link.rttMs,
        quality: link.quality,
        lastSeenMs: now - link.lastSeen,
        relayed: link.relayed
      })
    }));
  }

  async send(link, type, payload, { ttl = 0, to } = {}) {
    const envelope = await signEnvelope(
      createEnvelope({ from: this.identity.id, type, payload, to: to || link.id, ttl }),
      this.identity
    );
    this.counters.messagesOut += 1;
    return link.sendJson(envelope);
  }

  async broadcast(type, payload, { ttl = 0, except = null } = {}) {
    const envelope = await signEnvelope(
      createEnvelope({ from: this.identity.id, type, payload, to: '*', ttl }),
      this.identity
    );
    let sent = 0;
    for (const link of this.openLinks()) {
      if (link.id === except) continue;
      if (link.sendJson(envelope)) sent += 1;
    }
    this.counters.messagesOut += sent;
    return sent;
  }

  forwardEnvelope(envelope, excludeIds = [], targets = null) {
    const excluded = new Set(excludeIds);
    const next = decrementTtl(envelope);
    if (next.ttl <= 0) return 0;
    const destinations = targets || selectNeighbors(this.neighborList(), this.profile.fanout).kept.map((n) => n.id);
    let sent = 0;
    for (const id of destinations) {
      if (excluded.has(id)) continue;
      const link = this.peers.get(id);
      if (link?.isOpen && link.sendJson(next)) sent += 1;
    }
    if (sent) this.counters.forwarded += 1;
    return sent;
  }

  async handleEnvelope(link, envelope) {
    const gate = this.guard.check(envelope);
    if (!gate.ok) {
      this.counters.rejected += 1;
      if (gate.reason === 'duplicate') this.counters.duplicates += 1;
      if (gate.reason === 'rate-limited') this.counters.rateLimited += 1;
      this.note('rejected', { reason: gate.reason, type: envelope?.type, peer: link?.id });
      return;
    }
    if (gate.relayOnly) {
      this.forwardEnvelope(envelope, [link?.id]);
      return;
    }
    const route = decideRoute({
      envelope,
      selfId: this.identity.id,
      neighbors: this.neighborList(),
      cache: this.forward,
      fanout: this.profile.fanout
    });
    if (route.action === 'drop') {
      this.note('dropped', { reason: route.reason, peer: link?.id });
      return;
    }
    if (route.action === 'forward') {
      this.forwardEnvelope(envelope, [link?.id], route.targets);
      return;
    }
    const verified = await this.guard.verify(envelope, { required: REQUIRED_SIGNATURE.has(envelope.type) });
    if (!verified.ok) {
      this.counters.badSignatures += 1;
      this.note('rejected', { reason: verified.reason, type: envelope.type, peer: envelope.from });
      return;
    }
    if (this.blocked.has(envelope.from)) {
      link?.close('blocked-peer');
      return;
    }
    if (envelope.pub?.x) this.publicKeys.set(envelope.from, envelope.pub);
    if (link && envelope.from !== link.id) this.adoptLink(link, envelope.from);

    switch (envelope.type) {
      case 'hello':
        this.onHello(link, envelope);
        break;
      case 'ping':
        if (link?.isOpen) this.send(link, 'pong', { echo: envelope.payload.sentAt, at: Date.now() }).catch(() => {});
        break;
      case 'pong': {
        const sentAt = Number(envelope.payload?.echo);
        if (link && Number.isFinite(sentAt)) {
          link.rttMs = Math.max(0, Date.now() - sentAt);
          link.lastSeen = Date.now();
        }
        break;
      }
      case 'signal':
        await this.handleSignal(envelope.from, envelope.payload, 'mesh-relay');
        break;
      case 'archive-announce':
        await this.transfer.onAnnounce(envelope.from, envelope.payload.record);
        break;
      case 'archive-request':
        await this.transfer.onArchiveRequest(envelope.from, envelope.payload.archiveId);
        break;
      case 'replica-ack':
        await this.transfer.onAck(envelope.from, envelope.payload);
        break;
      case 'replica-push':
        await this.transfer.onPushOffer(envelope.from, envelope.payload);
        break;
      case 'chunk-req':
        await this.transfer.serve(link, envelope.payload, envelope.from);
        break;
      case 'chunk-nack':
        this.transfer.onNack(envelope.from, envelope.payload);
        break;
      case 'admission':
        this.onAdmission(envelope.from, envelope.payload);
        break;
      case 'report':
        this.reports.push({ at: Date.now(), peer: envelope.from, about: envelope.payload.peer, reason: envelope.payload.reason });
        this.store.set('reports', this.reports.slice(-100));
        break;
      case 'mesh-state':
        this.onMeshState(envelope.from, envelope.payload);
        break;
      default:
        break;
    }
    if (route.action === 'deliver+forward') this.forwardEnvelope(envelope, [link?.id], route.targets);
    this.emit('traffic', { direction: 'in', type: envelope.type, peer: envelope.from, at: Date.now() });
  }

  adoptLink(link, peerId) {
    if (!peerId || peerId === link.id) {
      if (!this.peers.has(peerId || link.id)) this.peers.set(peerId || link.id, link);
      return;
    }
    if (this.peers.get(link.id) === link) this.peers.delete(link.id);
    const existing = this.peers.get(peerId);
    if (existing && existing !== link) existing.close('duplicate-identity');
    link.id = peerId;
    this.peers.set(peerId, link);
    if (link.arrival && !this.arrivals.has(peerId)) this.arrivals.set(peerId, link.arrival);
    if (this.room) this.roomPeers.add(peerId);
    this.emit('peers', this.peerList());
    this.emit('presence', { peers: [...this.roomPeers] });
  }

  onHello(link, envelope) {
    if (link) {
      const raw = String(envelope.payload?.label || '').slice(0, 32);
      // A default label is not informative: fall back to the short peer id.
      link.label = raw && raw !== 'Anonyme' ? raw : deviceName(envelope.from);
      link.lastSeen = Date.now();
      this.labels.set(envelope.from, link.label);
      if (!this.greeted.has(envelope.from)) {
        this.greeted.add(envelope.from);
        // Un seul message par personne et par salon, même si le canal se renégocie.
        this.note('peer-joined', {
          peer: envelope.from,
          label: link.label,
          newcomer: this.arrivals.get(envelope.from) === 'newcomer',
          room: this.room
        });
      }
      if (!link.helloSent) {
        link.helloSent = true;
        this.send(link, 'hello', { label: this.identityLabel }, { to: '*' }).catch(() => {});
      }
      if (this.admission.mode === 'approve' && !this.admission.allow.includes(envelope.from)) {
        this.admissionRequests.add(envelope.from);
        this.send(link, 'admission', { peer: envelope.from, decision: 'deny', room: this.room }).catch(() => {});
        this.emit('admission', { requests: [...this.admissionRequests] });
        return;
      }
    }
    this.emit('peers', this.peerList());
  }

  onAdmission(peerId, payload) {
    if (payload.decision === 'grant') {
      this.admissionRequests.delete(peerId);
      this.note('admission-granted', { peer: peerId });
    } else {
      this.note('admission-denied', { peer: peerId });
      this.admissionRequests.delete(peerId);
      this.peers.get(peerId)?.close('admission-denied');
    }
    this.emit('admission', { requests: [...this.admissionRequests] });
  }

  onMeshState(from, payload) {
    const peers = Array.isArray(payload.peers) ? payload.peers.slice(0, 32) : [];
    this.observedLinks.set(from, { peers: peers.map((p) => String(p?.id || p)).filter(Boolean), at: Date.now() });
    this.emit('topology', this.topology());
  }

  async approveAdmission(peerId) {
    if (!this.admission.allow.includes(peerId)) this.admission.allow.push(peerId);
    await this.store.set('admission', this.admission);
    this.admissionRequests.delete(peerId);
    const link = this.peers.get(peerId);
    if (link) await this.send(link, 'admission', { peer: peerId, decision: 'grant', room: this.room });
    this.emit('admission', { requests: [...this.admissionRequests], mode: this.admission.mode });
  }

  async setAdmissionMode(mode) {
    this.admission = { ...this.admission, mode: mode === 'approve' ? 'approve' : 'open' };
    await this.store.set('admission', this.admission);
    this.emit('admission', { requests: [...this.admissionRequests], mode: this.admission.mode });
  }

  async blockPeer(peerId) {
    this.blocked.add(peerId);
    await this.store.set('blocked', [...this.blocked]);
    this.peers.get(peerId)?.close('blocked');
    this.emit('blocked', [...this.blocked]);
  }

  async unblockPeer(peerId) {
    this.blocked.delete(peerId);
    await this.store.set('blocked', [...this.blocked]);
    this.emit('blocked', [...this.blocked]);
  }

  async reportPeer(peerId, reason = '') {
    this.reports.push({ at: Date.now(), about: peerId, reason: String(reason).slice(0, 200), by: this.identity.id });
    await this.store.set('reports', this.reports.slice(-100));
    this.note('peer-reported', { peer: peerId });
    this.emit('reports', this.reports.slice(-20));
  }

  /* ------------------------------------------------------------- liveness */

  heartbeatTick() {
    const now = Date.now();
    for (const link of this.openLinks()) {
      if (now - link.lastSeen > this.profile.heartbeatMs * 3) {
        this.note('peer-timeout', { peer: link.id, silentMs: now - link.lastSeen });
        link.close('timeout');
        continue;
      }
      this.send(link, 'ping', { sentAt: now }).catch(() => {});
    }
    this.pruneDegree();
    if (this.openLinks().length < this.profile.minDegree && this.signaling?.status === 'online') {
      for (const peer of this.roomPeers) if (!this.peers.get(peer)?.isOpen) this.maybeConnect(peer);
    }
  }

  async refreshStats() {
    for (const link of this.openLinks()) await link.collectStats();
    this.emit('stats', this.stats());
  }

  gossipTick() {
    if (!this.openLinks().length) return;
    const payload = {
      peers: this.openLinks().map((link) => ({ id: link.id, rttMs: Number.isFinite(link.rttMs) ? link.rttMs : null }))
    };
    this.broadcast('mesh-state', payload, { ttl: 1 }).catch(() => {});
  }

  pruneDegree() {
    const open = this.openLinks();
    if (open.length <= this.profile.maxDegree) return;
    const candidates = open.map((link) => ({
      id: link.id,
      connected: true,
      score: scorePeer({ rttMs: link.rttMs, quality: link.quality, lastSeenMs: Date.now() - link.lastSeen, relayed: link.relayed })
    }));
    const { dropped } = selectNeighbors(candidates, this.profile.maxDegree);
    for (const peer of dropped) {
      if (this.transfer.isPeerBusy(peer.id)) continue;
      this.note('pruned-neighbor', { peer: peer.id, degree: open.length, limit: this.profile.maxDegree });
      this.peers.get(peer.id)?.close('degree-pruned');
    }
  }

  topology() {
    const nodes = [{ id: this.identity.id, self: true, label: this.identityLabel }];
    const edges = [];
    for (const link of this.peers.values()) {
      nodes.push({ id: link.id, self: false, label: link.label || shortId(link.id), open: link.isOpen });
      if (link.isOpen) {
        edges.push({
          from: this.identity.id,
          to: link.id,
          rttMs: Number.isFinite(link.rttMs) ? link.rttMs : null,
          relayed: link.relayed,
          quality: link.quality
        });
      }
    }
    const observed = [];
    for (const [from, entry] of this.observedLinks) {
      for (const to of entry.peers) {
        if (to === this.identity.id) continue;
        observed.push({ from, to, observed: true });
      }
    }
    return { nodes, edges, observed };
  }

  peerList() {
    const now = Date.now();
    return [...this.peers.values()].map((link) => ({
      ...link.describe(),
      label: link.label || shortId(link.id),
      silentMs: now - link.lastSeen,
      score: scorePeer({
        rttMs: link.rttMs,
        quality: link.quality,
        lastSeenMs: now - link.lastSeen,
        relayed: link.relayed
      }),
      blocked: this.blocked.has(link.id)
    }));
  }

  stats() {
    const peers = this.peerList();
    const open = peers.filter((p) => p.state === 'open');
    return {
      at: Date.now(),
      degree: open.length,
      maxDegree: this.profile.maxDegree,
      summary: meshSummary(peers.map((p) => ({ ...p, connected: p.state === 'open' })), this.profile.maxDegree),
      relayed: open.filter((p) => p.relayed).length,
      direct: open.filter((p) => !p.relayed).length,
      avgRtt: open.length ? open.reduce((sum, p) => sum + (p.rttMs || 0), 0) / open.length : 0,
      rateIn: this.rates.in.rate(),
      rateOut: this.rates.out.rate(),
      bytesIn: this.rates.in.total,
      bytesOut: this.rates.out.total,
      counters: { ...this.counters },
      guard: { ...this.guard.stats },
      signaling: this.signaling?.status || 'offline',
      mode: this.mode
    };
  }

  snapshot() {
    return {
      selfId: this.identity.id,
      label: this.identityLabel,
      room: this.room,
      mode: this.mode,
      profile: this.profile,
      peers: this.peerList(),
      signaling: this.signaling?.status || 'offline',
      admission: { ...this.admission, requests: [...this.admissionRequests] },
      blocked: [...this.blocked],
      archives: [...this.archives.values()],
      stats: this.stats(),
      store: this.store.mode,
      events: this.events.slice(-40)
    };
  }

  /* ------------------------------------------------------------- LAB hooks */

  /** Kill the signaling socket on purpose ("débranchez le serveur"). */
  killSignaling() {
    if (!this.signaling) return { killed: false, openLinks: this.openLinks().length };
    this.signaling.kill('lab-kill');
    this.emit('signaling', { status: 'killed', reason: 'lab' });
    this.note('signaling-killed', { openLinks: this.openLinks().length });
    return { killed: true, openLinks: this.openLinks().length, at: Date.now() };
  }

  reviveSignaling() {
    if (this.signaling) this.signaling.revive();
    else if (this.room) this.joinRoom(this.room).catch(() => {});
    this.emit('signaling', { status: 'connecting', reason: 'lab-revive' });
  }

  async failPeer(peerId) {
    const link = this.peers.get(peerId);
    if (!link) throw new Error('Pair inconnu');
    const before = this.openLinks().length;
    link.close('lab-peer-failure');
    this.note('peer-failure-simulated', { peer: peerId, before });
    return { peer: peerId, before, after: this.openLinks().length };
  }

  /** Real RTT probe: sends signed ping envelopes and reads the measured values. */
  async probeLatency() {
    const links = this.openLinks();
    if (!links.length) return [];
    await Promise.all(links.map((link) => this.send(link, 'ping', { sentAt: Date.now() })));
    await new Promise((resolve) => setTimeout(resolve, 700));
    return links.map((link) => ({
      peer: link.id,
      rttMs: Number.isFinite(link.rttMs) ? Math.round(link.rttMs) : null,
      relayed: link.relayed
    }));
  }

  async destroy() {
    this.stopTimers();
    this.signaling?.close();
    for (const link of [...this.peers.values()]) link.close('destroy');
    this.peers.clear();
  }
}

export function waitIceComplete(pc, timeoutMs = 4000) {
  if (!pc || pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    pc.addEventListener('icegatheringstatechange', check);
    setTimeout(finish, timeoutMs);
  });
}

export function countCandidates(sdp) {
  return (String(sdp).match(/^a=candidate:/gm) || []).length;
}
