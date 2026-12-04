/**
 * TransferEngine — chunked, hashed, multi-source transfers and the replication loop.
 *
 * Real behaviour:
 *  - files are split into chunks, each chunk hashed (SHA-256) and stored in IndexedDB
 *  - downloads are pulled from several holders in parallel, resumable at chunk granularity
 *  - every received chunk is verified against the signed manifest before storage
 *  - replicas are confirmed by explicit acks and repaired when they disappear
 *  - backpressure comes from PeerLink's bufferedAmount checks
 */
import { FRAME_CHUNK } from './frame.js';
import { buildChunkIndex, hashBytes, verifyChunk, ThroughputMeter, DEFAULT_MAX_FILE_BYTES } from '../core/chunking.js';
import { validateSignedArchive } from '../core/protocol.js';
import { replicaHealth, planReplication, REPLICA_TARGET } from '../core/replication.js';
import { resolveRecords } from '../core/conflict.js';
import { signValue } from '../core/crypto.js';
import { bytesToHex, clamp } from '../core/util.js';
const SAFE_PREVIEW_MIME = /^(text\/plain|text\/markdown|image\/(png|jpeg|webp|gif)|application\/pdf|video\/(mp4|webm)|audio\/(mpeg|ogg|wav))$/;
const INLINE_BLOCKED = /svg|html|xml|javascript|ecmascript/i;

export class TransferEngine {
  constructor(mesh) {
    this.mesh = mesh;
    this.transfers = new Map();
    this.cooldowns = new Map();
    this.pendingPushes = new Map();
    this.maxFileBytes = DEFAULT_MAX_FILE_BYTES;
    this.lastActivity = Date.now();
    this.counters = { published: 0, pulledChunks: 0, servedChunks: 0, rejectedChunks: 0, repaired: 0, announced: 0 };
  }

  get store() {
    return this.mesh.store;
  }

  get profile() {
    return this.mesh.profile;
  }

  emit(type, payload) {
    this.mesh.emit(type, payload);
  }

  setProfile(profile) {
    this.profileRef = profile;
  }

  /* --------------------------------------------------------------- publish */

  async publishFile(file, meta = {}) {
    const buffer = await file.arrayBuffer();
    return this.publishBuffer(buffer, { ...meta, title: meta.title || file.name });
  }

  async publishBuffer(input, meta = {}) {
    const buffer =
      input instanceof ArrayBuffer
        ? input
        : input?.buffer instanceof ArrayBuffer && input.byteOffset === 0 && input.byteLength === input.buffer.byteLength
          ? input.buffer
          : new Uint8Array(input).slice().buffer;
    if (buffer.byteLength === 0) throw new Error('Fichier vide');
    if (buffer.byteLength > this.maxFileBytes) {
      throw new Error(`Fichier trop volumineux (limite locale : ${Math.round(this.maxFileBytes / 1048576)} Mo)`);
    }
    const chunkSize = this.profile.chunkSize;
    const index = await buildChunkIndex(buffer, chunkSize);
    const identity = this.mesh.identity;
    const now = Date.now();
    const record = {
      id: index.sha256,
      title: String(meta.title || 'Sans titre').slice(0, 120),
      artist: String(meta.artist || 'Anonyme').slice(0, 80),
      year: Number.isFinite(meta.year) ? clamp(Math.round(meta.year), 1900, 2200) : new Date().getFullYear(),
      description: String(meta.description || '').slice(0, 2000),
      mime: String(meta.mime || 'application/octet-stream').slice(0, 120),
      size: buffer.byteLength,
      chunkSize,
      chunkCount: index.chunkCount,
      sha256: index.sha256,
      hashList: index.hashList,
      author: identity.id,
      authorPub: { x: identity.publicJwk.x, y: identity.publicJwk.y },
      version: 0,
      createdAt: now,
      updatedAt: now,
      provenance: 'local'
    };
    const { sig: _ignored, ...rest } = record;
    record.sig = await signValue(identity, rest);

    for (let i = 0; i < index.chunkCount; i += 1) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, buffer.byteLength);
      await this.store.putChunk(record.id, i, buffer.slice(start, end), index.hashList[i]);
    }
    await this.store.putArchive(record);
    this.mesh.archives.set(record.id, record);
    this.transfers.set(record.id, {
      record,
      total: record.chunkCount,
      have: new Set(Array.from({ length: record.chunkCount }, (_, i) => i)),
      sources: new Set(),
      inFlight: 0,
      bytes: record.size,
      startedAt: now,
      meter: new ThroughputMeter(),
      status: 'complete',
      role: 'holder'
    });
    this.counters.published += 1;
    await this.mesh.broadcast('archive-announce', { record }, { ttl: 2 });
    await this.broadcastAck(record.id);
    this.emit('archives', this.archiveViews());
    this.emit('transfer', this.transferViews());
    return record;
  }

  async broadcastAck(archiveId) {
    const record = this.mesh.archives.get(archiveId);
    if (!record) return;
    const indices = await this.store.chunkIndices(archiveId);
    const complete = indices.length >= record.chunkCount;
    await this.mesh.broadcast(
      'replica-ack',
      { archiveId, chunks: indices, hashOk: complete, complete },
      { ttl: 1 }
    );
  }

  /* -------------------------------------------------------------- incoming */

  async onAnnounce(peerId, record) {
    this.counters.announced += 1;
    const valid = await validateSignedArchive(record);
    if (!valid.ok) {
      this.mesh.counters.rejected += 1;
      this.mesh.note('archive-rejected', { peer: peerId, reason: valid.reason });
      this.emit('security', { kind: 'archive-rejected', peer: peerId, reason: valid.reason, at: Date.now() });
      return;
    }
    const local = this.mesh.archives.get(record.id);
    const { winner, conflict } = resolveRecords(local, record);
    if (conflict) this.mesh.note('record-conflict-resolved', { archiveId: record.id, winner: winner.author });
    if (winner !== local) {
      this.mesh.archives.set(record.id, winner);
      await this.store.putArchive(winner);
    }
    const entry = this.transferEntry(winner);
    entry.sources.add(peerId);
    const pendingPush = this.pendingPushes.get(winner.id);
    if (pendingPush) {
      this.pendingPushes.delete(winner.id);
      await this.onPushOffer(pendingPush.peer, { archiveId: winner.id, chunks: pendingPush.chunks });
    }
    this.emit('archives', await this.archiveViews());
    this.emit('transfer', this.transferViews());
  }

  async onAck(peerId, payload) {
    const record = this.mesh.archives.get(payload.archiveId);
    if (!record) return;
    const ack = {
      peer: peerId,
      chunks: payload.chunks || [],
      hashOk: payload.hashOk === true,
      at: Date.now()
    };
    if (!this.mesh.ackCache.has(record.id)) this.mesh.ackCache.set(record.id, new Map());
    this.mesh.ackCache.get(record.id).set(peerId, ack);
    await this.store.setAck(record.id, peerId, ack);
    this.emit('replication', { archiveId: record.id });
  }

  async onPushOffer(peerId, payload) {
    const record = this.mesh.archives.get(payload.archiveId);
    if (!record) {
      // We do not even know the manifest yet: ask for it, then retry on announce.
      this.pendingPushes.set(payload.archiveId, { peer: peerId, chunks: payload.chunks || [] });
      const link = this.mesh.peers.get(peerId);
      if (link?.isOpen) this.mesh.send(link, 'archive-request', { archiveId: payload.archiveId }).catch(() => {});
      return;
    }
    const have = new Set(await this.store.chunkIndices(record.id));
    const missing = (payload.chunks || []).filter((i) => !have.has(i) && i < record.chunkCount);
    if (!missing.length) {
      await this.requestChunks(peerId, record.id, [], have);
      return;
    }
    this.requestChunks(peerId, record.id, missing, have);
  }

  async onNack(peerId, payload) {
    this.resolveNackWaiter(peerId, payload);
    const entry = this.transfers.get(payload.archiveId);
    if (entry) entry.inFlight = Math.max(0, entry.inFlight - (payload.indices?.length || 0));
    this.mesh.note('chunk-nack', { peer: peerId, archiveId: payload.archiveId, count: payload.indices?.length || 0 });
    this.emit('transfer', this.transferViews());
  }

  async onArchiveRequest(peerId, archiveId) {
    const record = this.mesh.archives.get(archiveId);
    if (!record) return;
    const link = this.mesh.peers.get(peerId);
    if (link?.isOpen) await this.mesh.send(link, 'archive-announce', { record });
  }

  async serve(link, payload, fromPeer) {
    if (!link?.isOpen) return;
    const record = this.mesh.archives.get(payload.archiveId);
    if (!record) {
      await this.mesh.send(link, 'chunk-nack', { archiveId: payload.archiveId, indices: payload.indices || [] });
      return;
    }
    const nack = [];
    let sent = 0;
    for (const index of payload.indices || []) {
      if (!Number.isInteger(index) || index < 0 || index >= record.chunkCount) {
        nack.push(index);
        continue;
      }
      const chunk = await this.store.getChunk(record.id, index);
      if (!chunk?.bytes) {
        nack.push(index);
        continue;
      }
      const bytes = new Uint8Array(chunk.bytes);
      const ok = link.sendBinary(
        FRAME_CHUNK,
        { archiveId: record.id, index, hash: chunk.hash, size: bytes.byteLength },
        bytes
      );
      if (!ok) {
        nack.push(index);
        continue;
      }
      sent += 1;
      this.counters.servedChunks += 1;
      this.mesh.rates.out.add(bytes.byteLength);
      if (sent % 8 === 0) await link.drain();
    }
    if (nack.length) await this.mesh.send(link, 'chunk-nack', { archiveId: record.id, indices: nack });
    this.emit('served', { peer: fromPeer, archiveId: record.id, count: sent });
  }

  async receiveFrame(link, frame) {
    if (frame.type !== FRAME_CHUNK) {
      this.mesh.counters.rejected += 1;
      this.mesh.note('invalid-frame-type', { type: frame.type, peer: link.id });
      return;
    }
    const { archiveId, index, hash, size } = frame.header || {};
    const record = this.mesh.archives.get(archiveId);
    if (!record || !Number.isInteger(index) || index < 0 || index >= record.chunkCount) {
      this.rejectChunk(link, archiveId, index, 'unknown-archive-or-index');
      return;
    }
    if (!frame.body || frame.body.byteLength === 0 || frame.body.byteLength > record.chunkSize || frame.body.byteLength !== size) {
      this.rejectChunk(link, archiveId, index, 'size-mismatch');
      return;
    }
    const expected = record.hashList[index];
    if (hash !== expected) {
      this.rejectChunk(link, archiveId, index, 'hash-mismatch');
      return;
    }
    const verified = await verifyChunk(frame.body, expected);
    if (!verified) {
      this.rejectChunk(link, archiveId, index, 'content-hash-mismatch');
      return;
    }
    await this.store.putChunk(archiveId, index, frame.body.slice().buffer, expected);
    this.counters.pulledChunks += 1;
    const entry = this.transferEntry(record);
    entry.have.add(index);
    entry.sources.add(link.id);
    entry.meter.add(frame.body.byteLength);
    entry.bytes = (entry.bytes || 0) + frame.body.byteLength;
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    entry.inFlightIndices?.delete(index);
    entry.status = entry.have.size >= record.chunkCount ? 'verifying' : 'active';
    this.lastActivity = Date.now();
    this.emit('transfer', this.transferViews());

    if (entry.have.size >= record.chunkCount) {
      await this.finalize(record);
    } else {
      this.requestNext(record.id);
    }
  }

  rejectChunk(link, archiveId, index, reason) {
    this.counters.rejectedChunks += 1;
    this.mesh.counters.rejected += 1;
    this.mesh.note('chunk-rejected', { peer: link?.id, archiveId, index, reason });
    this.emit('security', { kind: 'chunk-rejected', peer: link?.id, archiveId, index, reason, at: Date.now() });
    if (link?.isOpen) this.mesh.send(link, 'chunk-nack', { archiveId, indices: [index] }).catch(() => {});
  }

  async finalize(record) {
    const chunks = await this.store.allChunks(record.id);
    const total = chunks.reduce((sum, c) => sum + c.bytes.byteLength, 0);
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(new Uint8Array(chunk.bytes), offset);
      offset += chunk.bytes.byteLength;
    }
    const digest = await hashBytes(combined);
    const entry = this.transferEntry(record);
    if (digest !== record.sha256) {
      entry.status = 'corrupt';
      this.mesh.note('archive-corrupt', { archiveId: record.id, expected: record.sha256, got: digest });
      this.emit('security', { kind: 'archive-corrupt', archiveId: record.id, at: Date.now() });
      return;
    }
    entry.status = 'complete';
    entry.completedAt = Date.now();
    this.emit('transfer', this.transferViews());
    this.emit('archives', await this.archiveViews());
    await this.broadcastAck(record.id);
  }

  /* ---------------------------------------------------------------- pulling */

  transferEntry(record) {
    let entry = this.transfers.get(record.id);
    if (!entry) {
      entry = {
        record,
        total: record.chunkCount,
        have: new Set(),
        sources: new Set(),
        inFlight: 0,
        bytes: 0,
        startedAt: Date.now(),
        meter: new ThroughputMeter(),
        status: 'idle',
        role: 'viewer'
      };
      this.transfers.set(record.id, entry);
    }
    return entry;
  }

  requestChunks(peerId, archiveId, indices, have) {
    const link = this.mesh.peers.get(peerId);
    if (!link?.isOpen || !indices.length) return false;
    const entry = this.transferEntry(this.mesh.archives.get(archiveId));
    entry.sources.add(peerId);
    entry.inFlight += indices.length;
    entry.inFlightIndices = entry.inFlightIndices || new Set();
    for (const index of indices) entry.inFlightIndices.add(index);
    entry.status = 'active';
    this.mesh.send(link, 'chunk-req', { archiveId, indices }).catch(() => {});
    this.emit('transfer', this.transferViews());
    return true;
  }

  /** Distribute missing chunks across every known holder, honouring the mode's concurrency. */
  async requestNext(archiveId) {
    const record = this.mesh.archives.get(archiveId);
    if (!record) return;
    const entry = this.transferEntry(record);
    const have = new Set(await this.store.chunkIndices(archiveId));
    for (const index of have) entry.have.add(index);
    const missing = [];
    for (let i = 0; i < record.chunkCount; i += 1) if (!have.has(i)) missing.push(i);
    if (!missing.length) {
      if (entry.status !== 'complete') await this.finalize(record);
      return;
    }
    const holders = this.holders(archiveId).filter((peer) => this.mesh.peers.get(peer)?.isOpen);
    if (!holders.length) {
      entry.status = 'waiting-source';
      this.emit('transfer', this.transferViews());
      return;
    }
    const concurrency = Math.max(1, this.profile.maxTransfers);
    const activeSources = holders.slice(0, concurrency);
    const batchSize = 16;
    let cursor = 0;
    for (const peer of activeSources) {
      const slice = missing.slice(cursor, cursor + batchSize);
      cursor += batchSize;
      if (!slice.length) break;
      // Skip indices already in flight from another peer.
      const indices = slice.filter((index) => !this.inFlightSet(entry).has(index));
      if (indices.length) this.requestChunks(peer, archiveId, indices, have);
    }
    entry.status = 'active';
  }

  inFlightSet(entry) {
    if (!entry.inFlightIndices) entry.inFlightIndices = new Set();
    return entry.inFlightIndices;
  }

  holders(archiveId) {
    const acks = this.mesh.ackCache.get(archiveId);
    if (!acks) return [];
    const record = this.mesh.archives.get(archiveId);
    if (!record) return [];
    return [...acks.values()]
      .filter((ack) => ack.hashOk && ack.chunks.length >= record.chunkCount)
      .map((ack) => ack.peer);
  }

  async pullArchive(archiveId, { reason = 'manual' } = {}) {
    const record = this.mesh.archives.get(archiveId);
    if (!record) throw new Error('Archive inconnue');
    const entry = this.transferEntry(record);
    entry.startedAt = entry.startedAt || Date.now();
    entry.status = 'active';
    this.mesh.note('pull-start', { archiveId, reason });
    await this.requestNext(archiveId);
    if (!this.holders(archiveId).length) {
      await this.store.queuePending({ type: 'pull', archiveId, reason });
      this.mesh.note('pull-queued', { archiveId, reason });
    }
    this.emit('transfer', this.transferViews());
    return entry;
  }

  async assemble(archiveId) {
    const record = this.mesh.archives.get(archiveId);
    if (!record) throw new Error('Archive inconnue');
    const chunks = await this.store.allChunks(archiveId);
    if (chunks.length < record.chunkCount) return null;
    const total = chunks.reduce((sum, c) => sum + c.bytes.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < record.chunkCount; i += 1) {
      const chunk = chunks.find((c) => c.index === i);
      if (!chunk) return null;
      out.set(new Uint8Array(chunk.bytes), offset);
      offset += chunk.bytes.byteLength;
    }
    return new Blob([out], { type: this.safeMime(record.mime) });
  }

  safeMime(mime) {
    const value = String(mime || '');
    if (INLINE_BLOCKED.test(value)) return 'application/octet-stream';
    if (SAFE_PREVIEW_MIME.test(value)) return value;
    return 'application/octet-stream';
  }

  canPreview(mime) {
    const value = String(mime || '');
    if (INLINE_BLOCKED.test(value)) return false;
    return SAFE_PREVIEW_MIME.test(value) || value.startsWith('video/') || value.startsWith('audio/');
  }

  /* --------------------------------------------------------------- repair */

  async tick() {
    const peers = this.mesh.openLinks();
    for (const [archiveId, record] of this.mesh.archives) {
      const localIndices = await this.store.chunkIndices(archiveId);
      const localComplete = localIndices.length >= record.chunkCount;
      const acks = [...(this.mesh.ackCache.get(archiveId)?.values() || [])];
      const health = replicaHealth({
        chunkCount: record.chunkCount,
        acks,
        localComplete,
        peerCount: peers.length,
        target: REPLICA_TARGET
      });
      if (!localComplete) {
        const entry = this.transferEntry(record);
        if (entry.status !== 'active' || entry.inFlight <= 0) {
          await this.requestNext(archiveId);
        }
        continue;
      }
      // Re-announce our holdings so peers that just (re)connected learn about them.
      // Without this, a reconnected peer would never see us as a replica.
      const ackKey = `ack:${archiveId}`;
      const lastAck = this.cooldowns.get(ackKey) || 0;
      const missingAck = peers.some((link) => !this.mesh.ackCache.get(archiveId)?.has(link.id));
      if (missingAck && Date.now() - lastAck > 5000) {
        this.cooldowns.set(ackKey, Date.now());
        await this.broadcastAck(archiveId);
      }
      if (health.satisfied) continue;
      const plan = planReplication({
        chunkCount: record.chunkCount,
        acks,
        peers: peers.map((link) => ({
          id: link.id,
          score: link.quality || 0.5,
          connected: true
        })),
        localComplete,
        target: REPLICA_TARGET
      });
      for (const push of plan.pushes) {
        const key = `${archiveId}:${push.peer}`;
        const last = this.cooldowns.get(key) || 0;
        if (Date.now() - last < 6000) continue;
        this.cooldowns.set(key, Date.now());
        const link = this.mesh.peers.get(push.peer);
        if (!link?.isOpen) continue;
        await this.mesh.send(link, 'replica-push', { archiveId, chunks: push.missing.slice(0, 256) });
        this.counters.repaired += 1;
      }
      this.emit('replication', { archiveId, health });
    }
    this.emit('stats', this.mesh.stats());
  }

  async onPeerUp(link) {
    await this.flushPending();
    // A new neighbour must learn both the manifests and which archives we hold.
    for (const [archiveId, record] of this.mesh.archives) {
      if (link?.isOpen) await this.mesh.send(link, 'archive-announce', { record }, { ttl: 1 });
      const indices = await this.store.chunkIndices(archiveId);
      if (indices.length >= record.chunkCount) await this.broadcastAck(archiveId);
    }
  }

  async onPeerDown(peerId) {
    for (const entry of this.transfers.values()) {
      entry.sources.delete(peerId);
      if (entry.status === 'active' && !entry.sources.size) entry.status = 'waiting-source';
    }
    for (const [archiveId, acks] of this.mesh.ackCache) {
      if (acks.delete(peerId)) {
        await this.store.removeAck(archiveId, peerId);
        this.mesh.note('replica-unavailable', { archiveId, peer: peerId });
        this.emit('replication', { archiveId, peer: peerId, event: 'replica-lost' });
      }
    }
    this.emit('replication', {});
    this.emit('transfer', this.transferViews());
  }

  async flushPending() {
    if (!this.mesh.openLinks().length) return 0;
    const pending = await this.store.listPending();
    let flushed = 0;
    for (const op of pending) {
      try {
        if (op.type === 'announce') {
          const record = this.mesh.archives.get(op.archiveId);
          if (record) {
            await this.mesh.broadcast('archive-announce', { record }, { ttl: 2 });
            await this.broadcastAck(op.archiveId);
          }
        }
        if (op.type === 'pull') {
          await this.requestNext(op.archiveId);
        }        await this.store.clearPending(op.id);
        flushed += 1;
      } catch {
        /* keep it queued */
      }
    }
    if (flushed) this.mesh.note('pending-flushed', { count: flushed });
    return flushed;
  }

  isPeerBusy(peerId) {
    for (const entry of this.transfers.values()) {
      if (entry.status === 'active' && entry.sources.has(peerId)) return true;
    }
    return false;
  }

  async deleteArchive(archiveId) {
    await this.store.deleteArchive(archiveId);
    this.mesh.archives.delete(archiveId);
    this.transfers.delete(archiveId);
    this.mesh.ackCache.delete(archiveId);
    this.emit('archives', await this.archiveViews());
    this.emit('transfer', this.transferViews());
  }

  async healthFor(archiveId) {
    const record = this.mesh.archives.get(archiveId);
    if (!record) return null;
    const localIndices = await this.store.chunkIndices(archiveId);
    const acks = [...(this.mesh.ackCache.get(archiveId)?.values() || [])];
    return replicaHealth({
      chunkCount: record.chunkCount,
      acks,
      localComplete: localIndices.length >= record.chunkCount,
      peerCount: this.mesh.openLinks().length,
      target: REPLICA_TARGET
    });
  }

  async archiveViews() {
    const views = [];
    for (const record of this.mesh.archives.values()) {
      const localIndices = await this.store.chunkIndices(record.id);
      const acks = [...(this.mesh.ackCache.get(record.id)?.values() || [])];
      const health = replicaHealth({
        chunkCount: record.chunkCount,
        acks,
        localComplete: localIndices.length >= record.chunkCount,
        peerCount: this.mesh.openLinks().length,
        target: REPLICA_TARGET
      });
      views.push({
        record,
        localChunks: localIndices.length,
        localComplete: localIndices.length >= record.chunkCount,
        health,
        previewable: this.canPreview(record.mime),
        sigShort: String(record.sig || '').slice(0, 12)
      });
    }
    return views.sort((a, b) => b.record.createdAt - a.record.createdAt);
  }

  transferViews() {
    return [...this.transfers.values()].map((entry) => ({
      archiveId: entry.record.id,
      title: entry.record.title,
      total: entry.total,
      have: entry.have.size,
      bytes: entry.bytes,
      totalBytes: entry.record.size,
      rate: entry.meter.rate(),
      moved: entry.meter.total,
      status: entry.status,
      sources: [...entry.sources],
      inFlight: entry.inFlight,
      startedAt: entry.startedAt,
      completedAt: entry.completedAt || null
    }));
  }

  /** LAB: corrupt-chunk rejection, executed for real against a connected holder. */
  async injectCorruptChunk(archiveId) {
    const record = this.mesh.archives.get(archiveId);
    if (!record) throw new Error('Archive inconnue');
    const holders = this.holders(archiveId).filter((peer) => this.mesh.peers.get(peer)?.isOpen);
    const peer = holders[0] || this.mesh.openLinks()[0]?.id;
    if (!peer) throw new Error('Aucun pair connecté pour le test');
    const link = this.mesh.peers.get(peer);
    const index = 0;
    const bogus = new Uint8Array(record.chunkSize);
    crypto.getRandomValues(bogus.subarray(0, Math.min(256, bogus.length)));
    const header = { archiveId: record.id, index, hash: record.hashList[0], size: bogus.byteLength };
    const nack = new Promise((resolve) => {
      this.__nackWaiters = this.__nackWaiters || [];
      this.__nackWaiters.push({ peer, archiveId: record.id, index, resolve });
      setTimeout(() => resolve({ timeout: true }), 4000);
    });
    link.sendBinary(FRAME_CHUNK, header, bogus);
    const result = await nack;
    return { peer, index, ...result };
  }

  resolveNackWaiter(peerId, payload) {
    const waiters = this.__nackWaiters || [];
    this.__nackWaiters = waiters.filter((waiter) => {
      const matches =
        waiter.peer === peerId &&
        waiter.archiveId === payload.archiveId &&
        (payload.indices || []).includes(waiter.index);
      if (matches) waiter.resolve({ rejected: true, reason: 'chunk-nack', indices: payload.indices });
      return !matches;
    });
  }
}
