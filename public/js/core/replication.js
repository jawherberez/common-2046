/**
 * Replication policy. Targets REPLICA_TARGET confirmed replicas on distinct peers
 * whenever enough peers are connected; health is computed from real acknowledgements
 * (per-chunk list + hash verification), never from assumptions.
 */
export const REPLICA_TARGET = 3;

export function normalizeAck(ack) {
  if (!ack) return null;
  const chunks = Array.isArray(ack.chunks) ? ack.chunks : [];
  return {
    peer: String(ack.peer || ''),
    chunks,
    hashOk: ack.hashOk === true,
    at: Number(ack.at) || 0,
    bytes: Number(ack.bytes) || 0
  };
}

/**
 * @param {object} input
 * @param {number} input.chunkCount
 * @param {Array} input.acks       raw replica-ack entries for this archive
 * @param {boolean} input.localComplete  do *we* hold every verified chunk
 * @param {number} [input.peerCount]
 * @param {number} [input.target]
 */
export function replicaHealth({ chunkCount, acks = [], localComplete = false, peerCount = 0, target = REPLICA_TARGET }) {
  const byPeer = new Map();
  for (const raw of acks) {
    const ack = normalizeAck(raw);
    if (!ack?.peer) continue;
    const current = byPeer.get(ack.peer);
    if (!current || ack.at >= current.at) byPeer.set(ack.peer, ack);
  }
  let completePeers = 0;
  let partialPeers = 0;
  const holders = [];
  for (const [peer, ack] of byPeer) {
    const complete = ack.hashOk && ack.chunks.length >= chunkCount && chunkCount > 0;
    if (complete) {
      completePeers += 1;
      holders.push(peer);
    } else if (ack.chunks.length > 0) partialPeers += 1;
  }
  const confirmed = completePeers + (localComplete ? 1 : 0);
  const ratio = target > 0 ? Math.min(1, confirmed / target) : 0;
  const state = confirmed >= target ? 'healthy' : confirmed >= 2 ? 'degraded' : confirmed >= 1 ? 'fragile' : 'critical';
  return {
    confirmed,
    target,
    completePeers,
    partialPeers,
    holders,
    localComplete: Boolean(localComplete),
    ratio,
    state,
    reachablePeers: peerCount,
    satisfied: confirmed >= target,
    // Honest: is the shortfall caused by a lack of peers rather than a fault?
    limitedByPeers: confirmed < target && peerCount + (localComplete ? 1 : 0) <= target
  };
}

/**
 * Decide which peers should receive which chunks.
 * Candidates are peers that do not yet hold a complete verified copy.
 */
export function planReplication({
  chunkCount,
  acks = [],
  peers = [],
  localComplete = false,
  target = REPLICA_TARGET,
  maxPushes = 2
}) {
  const health = replicaHealth({ chunkCount, acks, localComplete, peerCount: peers.length, target });
  if (health.satisfied || chunkCount === 0) {
    return { health, pushes: [], satisfied: true };
  }
  const ackByPeer = new Map(acks.map((a) => [a.peer, normalizeAck(a)]));
  const candidates = peers
    .filter((p) => p && p.connected !== false && p.id)
    .map((p) => {
      const ack = ackByPeer.get(p.id);
      const have = new Set((ack?.chunks || []).filter((i) => Number.isInteger(i) && i >= 0 && i < chunkCount));
      const complete = have.size >= chunkCount && ack?.hashOk;
      const missing = [];
      for (let i = 0; i < chunkCount; i += 1) if (!have.has(i)) missing.push(i);
      return {
        peer: p.id,
        score: Number(p.score) || 0,
        complete,
        missing,
        /*
         * Prefer peers that already hold part of the archive (cheaper top-up) and
         * then the best connected peers. Peers with nothing get full pushes last.
         */
        priority: (have.size > 0 && !complete ? 1000 : 0) + (Number(p.score) || 0)
      };
    })
    .filter((c) => !c.complete)
    .sort((a, b) => b.priority - a.priority);

  const needed = Math.max(0, target - health.confirmed);
  const pushes = candidates.slice(0, Math.max(needed, maxPushes)).map((c) => ({ peer: c.peer, missing: c.missing }));
  return { health, pushes, satisfied: false, needed };
}

export function replicationLabel(state) {
  switch (state) {
    case 'healthy':
      return 'Réplication nominale';
    case 'degraded':
      return 'Réplication dégradée';
    case 'fragile':
      return 'Réplication fragile';
    case 'critical':
      return 'Aucun replica confirmé';
    default:
      return 'Inconnu';
  }
}

/** Target replica count never drops below 2, even in eco mode: durability is not a luxury. */
export function targetForMode(mode) {
  return mode === 'eco' ? 3 : REPLICA_TARGET;
}
