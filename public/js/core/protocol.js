/**
 * Wire protocol: envelopes, payload schemas, validation, dedup and rate limits.
 *
 * Every control message is an envelope:
 *   { v, id, from, to, type, ts, ttl, payload, pub?, sig? }
 * `sig` is ECDSA/P-256 over the canonical JSON of the envelope without pub/sig.
 * All inbound messages pass through MessageGuard before touching application state.
 */
import { PROTOCOL_VERSION, canonicalJson, isPlainObject, utf8, normalizeRoomCode } from './util.js';
import { sha256Hex, signValue, verifyValue } from './crypto.js';

export const MESSAGE_TYPES = Object.freeze([
  'hello',
  'ping',
  'pong',
  'archive-announce',
  'archive-request',
  'replica-ack',
  'replica-push',
  'chunk-req',
  'chunk-res',
  'chunk-nack',
  'signal',
  'signal-relay',
  'block',
  'report',
  'admission',
  'mesh-state',
  'lab-probe',
  'lab-fail'
]);

export const LIMITS = Object.freeze({
  messageBytes: 96 * 1024,
  chunkBytes: 256 * 1024,
  maxTtl: 5,
  clockSkewMs: 5 * 60 * 1000,
  maxChunkCount: 4096,
  maxIndicesPerRequest: 256,
  maxHashList: 4096,
  rate: { capacity: 60, refillPerSecond: 12 },
  dedupWindowMs: 5 * 60 * 1000,
  dedupCapacity: 4096
});

const HEX64 = /^[0-9a-f]{64}$/;

export function createEnvelope({ from, type, payload = {}, to = '*', ttl = 0, ts = Date.now(), id }) {
  if (!MESSAGE_TYPES.includes(type)) throw new Error(`type de message inconnu: ${type}`);
  return {
    v: PROTOCOL_VERSION,
    id: id || `${from}-${ts.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    from,
    to,
    type,
    ts,
    ttl,
    payload
  };
}

export function envelopeContent(envelope) {
  const { v, id, from, to, type, ts, ttl, payload } = envelope;
  return { v, id, from, to, type, ts, ttl, payload };
}

export function signedPayloadScope(envelope) {
  return { ...envelopeContent(envelope), room: envelope.room || '' };
}

export async function signEnvelope(envelope, identity) {
  const content = signedPayloadScope(envelope);
  const sig = await signValue(identity, content);
  return { ...envelope, pub: { x: identity.publicJwk.x, y: identity.publicJwk.y }, sig };
}

export async function verifyEnvelope(envelope) {
  if (!envelope?.pub || !envelope?.sig) return false;
  return verifyValue(envelope.pub, signedPayloadScope(envelope), envelope.sig);
}

/* --------------------------------------------------------------- validation */

const isInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export function validateArchiveRecord(record) {
  if (!isPlainObject(record)) return { ok: false, reason: 'record-not-object' };
  const requiredStrings = ['id', 'title', 'artist', 'mime', 'author'];
  for (const field of requiredStrings) {
    if (typeof record[field] !== 'string' || record[field].length > 512) {
      return { ok: false, reason: `record.${field}` };
    }
  }
  if (!HEX64.test(record.id)) return { ok: false, reason: 'record.id-not-sha256' };
  if (!HEX64.test(String(record.sha256))) return { ok: false, reason: 'record.sha256' };
  if (!isInt(record.version, 0, 1e9)) return { ok: false, reason: 'record.version' };
  if (!isInt(record.size, 0, 2 ** 31)) return { ok: false, reason: 'record.size' };
  if (!isInt(record.chunkSize, 1024, LIMITS.chunkBytes)) return { ok: false, reason: 'record.chunkSize' };
  if (!isInt(record.chunkCount, 1, LIMITS.maxChunkCount)) return { ok: false, reason: 'record.chunkCount' };
  if (!Array.isArray(record.hashList) || record.hashList.length !== record.chunkCount) {
    return { ok: false, reason: 'record.hashList' };
  }
  if (!record.hashList.every((h) => typeof h === 'string' && HEX64.test(h))) {
    return { ok: false, reason: 'record.hashList-entry' };
  }
  if (typeof record.description === 'string' && record.description.length > 4000) {
    return { ok: false, reason: 'record.description' };
  }
  if (record.year !== undefined && !isInt(record.year, 1900, 2200)) return { ok: false, reason: 'record.year' };
  return { ok: true };
}

export async function archiveRecordSignature(record) {
  const { sig, ...rest } = record;
  return sha256Hex(canonicalJson(rest));
}

export async function validateSignedArchive(record) {
  const shape = validateArchiveRecord(record);
  if (!shape.ok) return shape;
  if (!record.authorPub?.x || !record.authorPub?.y) return { ok: false, reason: 'record.no-pub' };
  const { sig, ...rest } = record;
  const ok = await verifyValue(record.authorPub, rest, sig);
  return ok ? { ok: true } : { ok: false, reason: 'record.bad-signature' };
}

const payloadRules = {
  hello: (p) => (isPlainObject(p) && (p.label === undefined || typeof p.label === 'string') ? null : 'hello'),
  ping: (p) => (isPlainObject(p) && Number.isFinite(p.sentAt) ? null : 'ping'),
  pong: (p) => (isPlainObject(p) && Number.isFinite(p.echo) ? null : 'pong'),
  'archive-announce': (p) => (isPlainObject(p) && isPlainObject(p.record) ? null : 'archive'),
  'archive-request': (p) => (isPlainObject(p) && HEX64.test(String(p.archiveId)) ? null : 'archive-request'),
  'replica-ack': (p) =>
    isPlainObject(p) &&
    HEX64.test(String(p.archiveId)) &&
    Array.isArray(p.chunks) &&
    p.chunks.length <= LIMITS.maxChunkCount &&
    p.chunks.every((i) => isInt(i, 0, LIMITS.maxChunkCount)) &&
    typeof p.hashOk === 'boolean'
      ? null
      : 'replica-ack',
  'replica-push': (p) =>
    isPlainObject(p) && HEX64.test(String(p.archiveId)) && Array.isArray(p.chunks) && p.chunks.length <= LIMITS.maxIndicesPerRequest
      ? null
      : 'replica-push',
  'chunk-req': (p) =>
    isPlainObject(p) &&
    HEX64.test(String(p.archiveId)) &&
    Array.isArray(p.indices) &&
    p.indices.length <= LIMITS.maxIndicesPerRequest &&
    p.indices.every((i) => isInt(i, 0, LIMITS.maxChunkCount))
      ? null
      : 'chunk-req',
  'chunk-res': (p) =>
    isPlainObject(p) &&
    HEX64.test(String(p.archiveId)) &&
    isInt(p.index, 0, LIMITS.maxChunkCount) &&
    isInt(p.size, 0, LIMITS.chunkBytes)
      ? null
      : 'chunk-res',
  'chunk-nack': (p) =>
    isPlainObject(p) && HEX64.test(String(p.archiveId)) && Array.isArray(p.indices) && p.indices.length <= LIMITS.maxIndicesPerRequest
      ? null
      : 'chunk-nack',
  signal: (p) => (isPlainObject(p) && (p.sdp || p.candidate) ? null : 'signal'),
  'signal-relay': (p) =>
    isPlainObject(p) && typeof p.target === 'string' && p.target.length <= 40 && isPlainObject(p.data) ? null : 'signal-relay',
  admission: (p) =>
    isPlainObject(p) && typeof p.peer === 'string' && ['grant', 'deny'].includes(p.decision) ? null : 'admission',
  block: (p) => (isPlainObject(p) && typeof p.peer === 'string' ? null : 'block'),
  report: (p) => (isPlainObject(p) && typeof p.peer === 'string' ? null : 'report'),
  'mesh-state': (p) => (isPlainObject(p) && Array.isArray(p.peers) ? null : 'mesh-state'),
  'lab-probe': (p) => (isPlainObject(p) ? null : 'lab-probe'),
  'lab-fail': (p) => (isPlainObject(p) && typeof p.mode === 'string' ? null : 'lab-fail')
};

export function validatePayload(type, payload) {
  const rule = payloadRules[type];
  if (!rule) return { ok: false, reason: 'unknown-type' };
  const problem = rule(payload);
  return problem ? { ok: false, reason: problem } : { ok: true };
}

export function validateStructure(envelope, now = Date.now()) {
  if (!isPlainObject(envelope)) return { ok: false, reason: 'not-object', fatal: true };
  if (envelope.v !== PROTOCOL_VERSION) return { ok: false, reason: 'protocol-version', fatal: true };
  if (typeof envelope.id !== 'string' || envelope.id.length < 4 || envelope.id.length > 96) {
    return { ok: false, reason: 'envelope.id', fatal: true };
  }
  if (typeof envelope.from !== 'string' || envelope.from.length < 4 || envelope.from.length > 40) {
    return { ok: false, reason: 'envelope.from', fatal: true };
  }
  if (typeof envelope.type !== 'string' || !MESSAGE_TYPES.includes(envelope.type)) {
    return { ok: false, reason: 'envelope.type', fatal: true };
  }
  if (typeof envelope.to !== 'string' || envelope.to.length > 40) {
    return { ok: false, reason: 'envelope.to', fatal: true };
  }
  if (!isInt(envelope.ts, 0, 8.64e15)) return { ok: false, reason: 'envelope.ts', fatal: true };
  if (Math.abs(now - envelope.ts) > LIMITS.clockSkewMs) return { ok: false, reason: 'envelope.skew', fatal: false };
  if (!isInt(envelope.ttl, 0, LIMITS.maxTtl)) return { ok: false, reason: 'envelope.ttl', fatal: true };
  if (utf8(JSON.stringify(envelope)).length > LIMITS.messageBytes) {
    return { ok: false, reason: 'envelope.too-large', fatal: true };
  }
  const payloadCheck = validatePayload(envelope.type, envelope.payload);
  if (!payloadCheck.ok) return { ok: false, reason: payloadCheck.reason, fatal: false };
  return { ok: true };
}

/* ------------------------------------------------------------------ guards */

export class DedupCache {
  constructor({ windowMs = LIMITS.dedupWindowMs, capacity = LIMITS.dedupCapacity } = {}) {
    this.windowMs = windowMs;
    this.capacity = capacity;
    this.map = new Map();
  }

  seen(key, now = Date.now()) {
    this.prune(now);
    if (this.map.has(key)) return true;
    this.map.set(key, now);
    if (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return false;
  }

  prune(now = Date.now()) {
    for (const [key, ts] of this.map) {
      if (now - ts > this.windowMs) this.map.delete(key);
      else break;
    }
  }

  get size() {
    return this.map.size;
  }
}

export class RateLimiter {
  constructor({ capacity = LIMITS.rate.capacity, refillPerSecond = LIMITS.rate.refillPerSecond } = {}) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.buckets = new Map();
  }

  /** Returns {allowed, retryAfterMs, tokens}. */
  take(key, cost = 1, now = Date.now()) {
    const bucket = this.buckets.get(key) || { tokens: this.capacity, last: now };
    const elapsed = Math.max(0, now - bucket.last) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerSecond);
    bucket.last = now;
    if (bucket.tokens < cost) {
      this.buckets.set(key, bucket);
      const need = cost - bucket.tokens;
      return { allowed: false, retryAfterMs: Math.ceil((need / this.refillPerSecond) * 1000), tokens: bucket.tokens };
    }
    bucket.tokens -= cost;
    this.buckets.set(key, bucket);
    return { allowed: true, retryAfterMs: 0, tokens: bucket.tokens };
  }

  reset(key) {
    if (key) this.buckets.delete(key);
    else this.buckets.clear();
  }
}

export class MessageGuard {
  constructor({ selfId, now = () => Date.now() } = {}) {
    this.selfId = selfId;
    this.now = now;
    this.dedup = new DedupCache();
    this.limiter = new RateLimiter();
    this.stats = { accepted: 0, rejected: 0, duplicates: 0, rateLimited: 0, badSignature: 0, reasons: {} };
  }

  reject(reason) {
    this.stats.rejected += 1;
    this.stats.reasons[reason] = (this.stats.reasons[reason] || 0) + 1;
    return { ok: false, reason };
  }

  /** Synchronous gate: structure, freshness, dedup, rate limit. */
  check(envelope) {
    const structural = validateStructure(envelope, this.now());
    if (!structural.ok) return this.reject(structural.reason);
    if (envelope.from === this.selfId) return this.reject('self-origin');
    if (envelope.to !== '*' && envelope.to !== this.selfId) {
      // Not for us: allowed, the mesh layer may forward it.
      return { ok: true, relayOnly: true };
    }
    const rate = this.limiter.take(envelope.from);
    if (!rate.allowed) {
      this.stats.rateLimited += 1;
      return this.reject('rate-limited');
    }
    if (this.dedup.seen(`${envelope.from}:${envelope.id}`, this.now())) {
      this.stats.duplicates += 1;
      return this.reject('duplicate');
    }
    this.stats.accepted += 1;
    return { ok: true };
  }

  /** Asynchronous authenticity check. */
  async verify(envelope, { required = false } = {}) {
    if (!envelope.sig || !envelope.pub) {
      return required ? this.reject('signature-required') : { ok: true };
    }
    const valid = await verifyEnvelope(envelope);
    if (!valid) {
      this.stats.badSignature += 1;
      return this.reject('bad-signature');
    }
    return { ok: true };
  }
}

export function roomFromInvite(value) {
  return normalizeRoomCode(value);
}
