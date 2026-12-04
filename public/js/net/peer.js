/**
 * One direct WebRTC link. Owns the RTCPeerConnection, the DataChannel,
 * an outbound queue with real backpressure, and getStats() readings.
 */
import { decodeFrame, encodeFrame } from './frame.js';
import { clamp } from '../core/util.js';

export class PeerLink {
  constructor({ id, pc, dc, direction, profile, handlers = {} }) {
    this.id = id;
    this.pc = pc;
    this.dc = dc;
    this.direction = direction; // 'out' | 'in'
    this.profile = profile;
    this.handlers = handlers;
    this.rttMs = Number.NaN;
    this.quality = 0.5;
    this.relayed = false;
    this.localCandidate = '';
    this.remoteCandidate = '';
    this.connectedAt = null;
    this.lastSeen = Date.now();
    this.bytesSent = 0;
    this.bytesReceived = 0;
    this.framesSent = 0;
    this.framesReceived = 0;
    this.outbox = [];
    this.sending = false;
    this.closed = false;
    this.drainWaiters = [];
    this.state = 'new';
    if (dc) this.attach(dc, direction);
  }

  attach(dc, direction) {
    this.dc = dc;
    this.direction = direction;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = this.profile.bufferLow;
    dc.onopen = () => {
      this.state = 'open';
      this.connectedAt = Date.now();
      this.lastSeen = Date.now();
      this.handlers.onState?.(this);
      this.flush();
    };
    dc.onclose = () => this.handleClose('channel-closed');
    dc.onerror = () => this.handleClose('channel-error');
    dc.onbufferedamountlow = () => this.resolveDrains();
    dc.onmessage = (event) => {
      this.lastSeen = Date.now();
      this.framesReceived += 1;
      const data = event.data;
      if (typeof data === 'string') {
        this.bytesReceived += data.length;
        let envelope;
        try {
          envelope = JSON.parse(data);
        } catch {
          this.handlers.onInvalid?.(this, 'bad-json');
          return;
        }
        this.handlers.onReceive?.(this, data.length);
        this.handlers.onMessage?.(this, envelope);
      } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        const buffer = data instanceof ArrayBuffer ? data : data.buffer;
        this.bytesReceived += buffer.byteLength;
        this.handlers.onReceive?.(this, buffer.byteLength);
        const frame = decodeFrame(buffer);
        if (!frame) {
          this.handlers.onInvalid?.(this, 'bad-frame');
          return;
        }
        this.handlers.onBinary?.(this, frame);
      }
    };
  }

  get isOpen() {
    return this.dc?.readyState === 'open' && !this.closed;
  }

  setProfile(profile) {
    this.profile = profile;
    if (this.dc) this.dc.bufferedAmountLowThreshold = profile.bufferLow;
  }

  enqueue(item) {
    if (!this.isOpen) return false;
    this.outbox.push(item);
    this.flush();
    return true;
  }

  sendJson(obj) {
    const text = JSON.stringify(obj);
    if (text.length > 262_144) return false;
    return this.enqueue(text);
  }

  sendBinary(type, header, body) {
    if (!this.isOpen) return false;
    return this.enqueue(encodeFrame(type, header, body));
  }

  flush() {
    if (this.sending || !this.isOpen) return;
    this.sending = true;
    const run = () => {
      try {
        while (this.outbox.length) {
          if (this.dc.bufferedAmount > this.profile.bufferHigh) {
            // Real backpressure: stop writing until the channel drains.
            this.sending = false;
            this.drainThenFlush();
            return;
          }
          const item = this.outbox.shift();
          this.dc.send(item);
          const size = typeof item === 'string' ? item.length : item.byteLength;
          this.bytesSent += size;
          this.framesSent += 1;
          this.handlers.onSend?.(this, size);
        }
        this.sending = false;
        this.resolveDrains();
      } catch (error) {
        this.sending = false;
        this.handleClose(`send-error:${error?.message || error}`);
      }
    };
    // Yield first so a big outbox never blocks the UI thread.
    setTimeout(run, 0);
  }

  drainThenFlush() {
    if (!this.isOpen) return;
    const check = () => {
      if (!this.isOpen) return;
      if (this.dc.bufferedAmount <= this.profile.bufferLow) this.flush();
      else setTimeout(check, 40);
    };
    setTimeout(check, 40);
  }

  drain() {
    if (!this.isOpen || this.dc.bufferedAmount <= this.profile.bufferLow) return Promise.resolve();
    return new Promise((resolve) => {
      this.drainWaiters.push(resolve);
      setTimeout(() => this.resolveDrains(), 1200);
    });
  }

  resolveDrains() {
    if (this.dc && this.dc.bufferedAmount > this.profile.bufferHigh) return;
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async collectStats() {
    if (!this.pc) return null;
    try {
      const report = await this.pc.getStats();
      let pair = null;
      let local = null;
      let remote = null;
      const candidates = new Map();
      report.forEach((entry) => {
        if (entry.type === 'local-candidate' || entry.type === 'remote-candidate') candidates.set(entry.id, entry);
      });
      report.forEach((entry) => {
        if (entry.type === 'candidate-pair' && (entry.selected || entry.nominated) && entry.state === 'succeeded') {
          if (!pair || (entry.selected && !pair.selected)) pair = entry;
        }
      });
      if (pair) {
        local = candidates.get(pair.localCandidateId) || null;
        remote = candidates.get(pair.remoteCandidateId) || null;
        if (Number.isFinite(pair.currentRoundTripTime)) {
          this.rttMs = Math.round(pair.currentRoundTripTime * 1000);
        }
      }
      this.localCandidate = local?.candidateType || '';
      this.remoteCandidate = remote?.candidateType || '';
      this.relayed = this.localCandidate === 'relay' || this.remoteCandidate === 'relay';
      const pairRtt = pair && Number.isFinite(pair.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : this.rttMs;
      const bitrate = Number(pair?.availableOutgoingBitrate) || 0;
      const latencyScore = 1 / (1 + (Number.isFinite(pairRtt) ? pairRtt : 400) / 150);
      const bandwidthScore = bitrate ? clamp(bitrate / 2_000_000, 0, 1) : 0.35;
      this.quality = clamp(latencyScore * 0.65 + bandwidthScore * 0.35, 0, 1);
      return {
        rttMs: Number.isFinite(pairRtt) ? Math.round(pairRtt) : null,
        relayed: this.relayed,
        localCandidate: this.localCandidate,
        remoteCandidate: this.remoteCandidate,
        availableOutgoingBitrate: bitrate || null,
        bytesSent: this.bytesSent,
        bytesReceived: this.bytesReceived,
        quality: this.quality
      };
    } catch {
      return null;
    }
  }

  handleClose(reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    this.state = 'closed';
    this.outbox.length = 0;
    this.resolveDrains();
    try {
      this.dc?.close();
    } catch {
      /* noop */
    }
    try {
      this.pc?.close();
    } catch {
      /* noop */
    }
    this.handlers.onClose?.(this, reason);
  }

  close(reason = 'local-close') {
    this.handleClose(reason);
  }

  describe() {
    return {
      id: this.id,
      state: this.state,
      direction: this.direction,
      rttMs: Number.isFinite(this.rttMs) ? Math.round(this.rttMs) : null,
      quality: this.quality,
      relayed: this.relayed,
      localCandidate: this.localCandidate,
      remoteCandidate: this.remoteCandidate,
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
      connectedAt: this.connectedAt,
      lastSeen: this.lastSeen,
      bufferedAmount: this.dc?.bufferedAmount || 0
    };
  }
}

/** ICE configuration: empty by default (host candidates suffice on LAN/localhost). */
/** STUN publics : ne voient que des adresses IP, jamais le contenu des échanges. */
export const DEFAULT_STUN = 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302';

export function buildIceConfig({ stun = '', turn = '' } = {}) {
  const iceServers = [];
  // Sans STUN, deux appareils sur deux réseaux différents (4G / Wi‑Fi) ne se trouvent
  // pas. En local (localhost, réseau du labo de test) on s'en passe : inutile et lent.
  const host = globalThis.location?.hostname || '';
  const local = !host || host === 'localhost' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  if (!stun && !local) stun = DEFAULT_STUN;
  if (stun && stun !== 'none') iceServers.push({ urls: stun.split(',').map((s) => s.trim()).filter(Boolean) });
  if (turn?.urls) iceServers.push({ urls: turn.urls, username: turn.username, credential: turn.credential });
  return { iceServers, iceCandidatePoolSize: 0, bundlePolicy: 'max-bundle' };
}
