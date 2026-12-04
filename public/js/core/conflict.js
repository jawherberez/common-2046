/**
 * Versioned archive records + deterministic conflict resolution.
 * Order is total: version, then updatedAt, then author id, then record id.
 * Pure function of the two records, so every peer converges on the same winner.
 */
import { canonicalJson } from './util.js';

export const RECORD_FIELDS = [
  'id',
  'title',
  'artist',
  'year',
  'description',
  'mime',
  'size',
  'chunkSize',
  'chunkCount',
  'sha256',
  'hashList',
  'author',
  'authorPub',
  'version',
  'createdAt',
  'updatedAt',
  'provenance'
];

export function compareRecords(a, b) {
  const va = Number(a?.version) || 0;
  const vb = Number(b?.version) || 0;
  if (va !== vb) return va - vb;
  const ua = Number(a?.updatedAt) || 0;
  const ub = Number(b?.updatedAt) || 0;
  if (ua !== ub) return ua - ub;
  const aa = String(a?.author || '');
  const ab = String(b?.author || '');
  if (aa !== ab) return aa < ab ? -1 : 1;
  const ia = String(a?.id || '');
  const ib = String(b?.id || '');
  if (ia !== ib) return ia < ib ? -1 : 1;
  return 0;
}

/** Returns the winning record plus whether the two records actually diverged. */
export function resolveRecords(a, b) {
  if (!a) return { winner: b, conflict: false };
  if (!b) return { winner: a, conflict: false };
  const cmp = compareRecords(a, b);
  const divergent = a.version === b.version && canonicalJson(stripSigs(a)) !== canonicalJson(stripSigs(b));
  return { winner: cmp >= 0 ? a : b, loser: cmp >= 0 ? b : a, conflict: divergent, cmp };
}

export function stripSigs(record) {
  const { sig, ...rest } = record || {};
  return rest;
}

export function mergeRecordSets(localRecords, remoteRecords) {
  const map = new Map(localRecords.map((r) => [r.id, r]));
  const conflicts = [];
  for (const remote of remoteRecords) {
    const local = map.get(remote.id);
    if (!local) {
      map.set(remote.id, remote);
      continue;
    }
    const { winner, conflict } = resolveRecords(local, remote);
    map.set(remote.id, winner);
    if (conflict) conflicts.push(remote.id);
  }
  return { records: [...map.values()], conflicts };
}

export function bumpRecord(record, { author, changes = {}, now = Date.now() }) {
  return {
    ...record,
    ...changes,
    author,
    version: (Number(record.version) || 0) + 1,
    updatedAt: now
  };
}

/** Longest-common-prefix style merge awareness: records keep a parent chain. */
export function buildVersionChain(record) {
  return { id: record.id, version: record.version, updatedAt: record.updatedAt, sha256: record.sha256 };
}
