/**
 * Adaptive mesh: bounded peer degree with latency/quality/availability scoring.
 * No full mesh: each node keeps at most `maxDegree` direct neighbours.
 */
import { clamp, hashCode } from './util.js';

export const DEFAULT_MAX_DEGREE = 4;
export const HARD_MAX_DEGREE = 8;

export function scorePeer({ rttMs = 4000, quality = 0.5, lastSeenMs = 0, relayed = false, availability = 1 } = {}) {
  const rtt = Number.isFinite(rttMs) ? Math.max(0, rttMs) : 4000;
  const latency = 1 / (1 + rtt / 120);
  const q = clamp(Number.isFinite(quality) ? quality : 0.5, 0, 1);
  const availabilityScore = clamp(availability, 0, 1) * Math.exp(-Math.max(0, lastSeenMs) / 30_000);
  let score = latency * 0.45 + q * 0.25 + availabilityScore * 0.3;
  if (relayed) score *= 0.85; // a direct path is preferable at equal quality
  return clamp(score, 0, 1);
}

function bucketOf(peerId) {
  return hashCode(peerId) % 8;
}

/**
 * Keep the best peers while spreading across buckets, so losing one neighbour
 * cannot isolate the node.
 */
export function selectNeighbors(candidates, maxDegree = DEFAULT_MAX_DEGREE) {
  const limit = clamp(maxDegree, 1, HARD_MAX_DEGREE);
  const sorted = [...candidates]
    .filter((c) => c && c.id && c.connected !== false)
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
  const kept = [];
  const usedBuckets = new Set();
  for (const candidate of sorted) {
    if (kept.length >= limit) break;
    const bucket = bucketOf(candidate.id);
    if (usedBuckets.has(bucket) && sorted.length > limit) continue;
    usedBuckets.add(bucket);
    kept.push(candidate);
  }
  for (const candidate of sorted) {
    if (kept.length >= limit) break;
    if (!kept.includes(candidate)) kept.push(candidate);
  }
  const dropped = sorted.filter((c) => !kept.includes(c));
  return { kept, dropped, limit };
}

/** Should we accept an inbound connection given our current degree? */
export function shouldAcceptIncoming(current, candidate, maxDegree = DEFAULT_MAX_DEGREE) {
  if (current.length < maxDegree) return { accept: true, evict: null };
  const worst = [...current].sort((a, b) => (a.score || 0) - (b.score || 0))[0];
  if (!worst) return { accept: false, evict: null };
  if ((candidate.score || 0) > (worst.score || 0) + 0.12) return { accept: true, evict: worst.id };
  return { accept: false, evict: null };
}

/** Degree saturation: 0 = alone, 1 = at the configured limit. */
export function saturation(degree, maxDegree) {
  return maxDegree > 0 ? clamp(degree / maxDegree, 0, 1) : 0;
}

/** Mesh resilience estimate: connected components + degree spread. */
export function meshSummary(peers, maxDegree = DEFAULT_MAX_DEGREE) {
  const connected = peers.filter((p) => p.connected);
  const avgRtt = connected.length
    ? connected.reduce((sum, p) => sum + (Number.isFinite(p.rttMs) ? p.rttMs : 0), 0) / connected.length
    : 0;
  const relayed = connected.filter((p) => p.relayed).length;
  return {
    degree: connected.length,
    maxDegree,
    saturation: saturation(connected.length, maxDegree),
    avgRtt,
    relayed,
    direct: connected.length - relayed,
    healthy: connected.length >= 1
  };
}
