/**
 * Bounded multi-hop forwarding. TTL + per-message path + seen cache => no infinite loops.
 */
export const DEFAULT_FANOUT = 3;

export class ForwardCache {
  constructor({ ttlMs = 60_000, capacity = 2048 } = {}) {
    this.ttlMs = ttlMs;
    this.capacity = capacity;
    this.entries = new Map();
  }

  /** True if this node already processed this message id. */
  remember(id, now = Date.now()) {
    this.prune(now);
    if (this.entries.has(id)) return true;
    this.entries.set(id, now);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value);
    return false;
  }

  prune(now = Date.now()) {
    for (const [id, ts] of this.entries) {
      if (now - ts > this.ttlMs) this.entries.delete(id);
      else break;
    }
  }

  get size() {
    return this.entries.size;
  }
}

export function pickFanout(neighbors, { exclude = [], fanout = DEFAULT_FANOUT } = {}) {
  const excluded = new Set(exclude);
  return neighbors
    .filter((n) => n && n.id && !excluded.has(n.id) && n.connected !== false)
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
    .slice(0, Math.max(1, fanout))
    .map((n) => n.id);
}

/**
 * @returns {{action:'deliver'|'forward'|'deliver+forward'|'drop', targets:string[], reason:string}}
 */
export function decideRoute({
  envelope,
  selfId,
  neighbors = [],
  cache,
  fanout = DEFAULT_FANOUT,
  now = Date.now()
}) {
  if (!envelope) return { action: 'drop', targets: [], reason: 'no-envelope' };
  if (cache?.remember(envelope.id, now)) {
    return { action: 'drop', targets: [], reason: 'loop-or-duplicate' };
  }
  const direct = neighbors.find((n) => n.id === envelope.to);
  if (envelope.to === selfId) {
    return { action: 'deliver', targets: [], reason: 'local' };
  }
  if (envelope.to !== '*') {
    if (direct && direct.connected !== false) {
      return { action: 'forward', targets: [direct.id], reason: 'direct-neighbor' };
    }
    if (envelope.ttl <= 0) return { action: 'drop', targets: [], reason: 'ttl-exhausted' };
    const targets = pickFanout(neighbors, { exclude: [envelope.from], fanout });
    return targets.length
      ? { action: 'forward', targets, reason: 'multi-hop' }
      : { action: 'drop', targets: [], reason: 'no-route' };
  }
  // Broadcast / gossip: deliver here and relay once, bounded.
  const targets = pickFanout(neighbors, { exclude: [envelope.from], fanout });
  return { action: 'deliver+forward', targets, reason: 'broadcast' };
}

export function decrementTtl(envelope, by = 1) {
  return { ...envelope, ttl: Math.max(0, (Number(envelope.ttl) || 0) - by) };
}

export function withPath(envelope, peerId) {
  const path = Array.isArray(envelope.path) ? envelope.path : [];
  return path.includes(peerId) ? envelope : { ...envelope, path: [...path, peerId] };
}

export function canRelay(envelope, peerId) {
  return !(Array.isArray(envelope.path) && envelope.path.includes(peerId));
}
