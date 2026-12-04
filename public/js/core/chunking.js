/**
 * Chunking + integrity. Content addressing: an archive id IS the SHA-256 of the file.
 */
import { bytesToHex, formatBytes } from './util.js';
import { sha256 } from './crypto.js';

export const DEFAULT_CHUNK_SIZE = 64 * 1024;
export const MIN_CHUNK_SIZE = 1024;
export const MAX_CHUNK_SIZE = 256 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 48 * 1024 * 1024;

export function planChunkCount(size, chunkSize = DEFAULT_CHUNK_SIZE) {
  if (!(size > 0)) return 0;
  return Math.ceil(size / chunkSize);
}

export function chunkSlice(buffer, index, chunkSize, totalSize) {
  const start = index * chunkSize;
  const end = Math.min(start + chunkSize, totalSize);
  return new Uint8Array(buffer, start, end - start);
}

export async function hashBytes(bytes) {
  return bytesToHex(await sha256(bytes));
}

/** Hash every chunk + whole payload. Deterministic, order preserving. */
export async function buildChunkIndex(buffer, chunkSize = DEFAULT_CHUNK_SIZE) {
  const hashList = [];
  const count = planChunkCount(buffer.byteLength, chunkSize);
  for (let i = 0; i < count; i += 1) {
    hashList.push(await hashBytes(chunkSlice(buffer, i, chunkSize, buffer.byteLength)));
  }
  return { sha256: await hashBytes(new Uint8Array(buffer)), chunkCount: count, chunkSize, hashList };
}

export async function verifyChunk(bytes, expectedHex) {
  if (typeof expectedHex !== 'string' || !expectedHex) return false;
  return (await hashBytes(bytes)) === expectedHex;
}

/** Rebuild a file from chunks, verifying each one. Returns {ok, buffer, badIndices}. */
export async function reassemble(chunks, hashList, chunkSize) {
  const total = chunks.reduce((sum, c) => sum + (c ? c.byteLength : 0), 0);
  const out = new Uint8Array(total);
  let offset = 0;
  const badIndices = [];
  for (let i = 0; i < hashList.length; i += 1) {
    const chunk = chunks[i];
    if (!chunk) {
      badIndices.push(i);
      continue;
    }
    if (!(await verifyChunk(chunk, hashList[i]))) {
      badIndices.push(i);
      continue;
    }
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (badIndices.length) return { ok: false, badIndices, buffer: null };
  return { ok: true, badIndices: [], buffer: out };
}

export function missingIndices(total, have, limit = total) {
  const out = [];
  for (let i = 0; i < total && out.length < limit; i += 1) {
    if (!have.has(i)) out.push(i);
  }
  return out;
}

/** Real measurement: bytes observed over a sliding window. No estimates. */
export class ThroughputMeter {
  constructor(windowMs = 4000) {
    this.windowMs = windowMs;
    this.samples = [];
    this.totalBytes = 0;
    this.startedAt = Date.now();
  }

  add(bytes, ts = Date.now()) {
    const n = Number(bytes) || 0;
    if (n <= 0) return;
    this.totalBytes += n;
    this.samples.push([ts, n]);
    this.prune(ts);
  }

  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < this.samples.length && this.samples[i][0] < cutoff) i += 1;
    if (i) this.samples.splice(0, i);
  }

  /** Bytes per second across the observed window (0 when idle). */
  rate(now = Date.now()) {
    this.prune(now);
    if (!this.samples.length) return 0;
    const first = this.samples[0][0];
    const span = Math.max(500, now - first);
    const bytes = this.samples.reduce((sum, [, n]) => sum + n, 0);
    return (bytes / span) * 1000;
  }

  get total() {
    return this.totalBytes;
  }

  describe(now = Date.now()) {
    return `${formatBytes(this.rate(now))}/s · ${formatBytes(this.totalBytes)} cumulés`;
  }
}
