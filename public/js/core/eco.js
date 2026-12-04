/**
 * Green P2P modes. They tune *measurable* resources: direct connection count,
 * transfer concurrency, chunk size, buffer threshold, heartbeat frequency.
 *
 * Deliberately absent: any "energy saved" or "CO2 avoided" number. We cannot
 * measure joule-level consumption in a browser, so we never display one.
 */
export const ECO_MODES = Object.freeze({
  eco: {
    id: 'eco',
    label: 'Eco',
    summary: 'Contribution minimale : peu de voisins, transferts séquentiels, petits buffers.',
    maxDegree: 2,
    minDegree: 1,
    maxTransfers: 1,
    chunkSize: 32 * 1024,
    bufferHigh: 256 * 1024,
    bufferLow: 64 * 1024,
    fanout: 2,
    heartbeatMs: 15_000,
    probeMs: 12_000,
    gossipMs: 10_000,
    replicationDelayMs: 6000,
    allowTurn: false
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    summary: 'Réplication à 3 replicas et mesh borné à 4 voisins. Réglage par défaut.',
    maxDegree: 4,
    minDegree: 2,
    maxTransfers: 2,
    chunkSize: 64 * 1024,
    bufferHigh: 1024 * 1024,
    bufferLow: 256 * 1024,
    fanout: 3,
    heartbeatMs: 8000,
    probeMs: 6000,
    gossipMs: 5000,
    replicationDelayMs: 3000,
    allowTurn: true
  },
  performance: {
    id: 'performance',
    label: 'Performance',
    summary: 'Jusqu’à 6 voisins et 3 transferts simultanés. Plus de bande passante utilisée.',
    maxDegree: 6,
    minDegree: 3,
    maxTransfers: 3,
    chunkSize: 128 * 1024,
    bufferHigh: 4 * 1024 * 1024,
    bufferLow: 1024 * 1024,
    fanout: 4,
    heartbeatMs: 4000,
    probeMs: 3000,
    gossipMs: 2500,
    replicationDelayMs: 1500,
    allowTurn: true
  }
});

export const DEFAULT_MODE = 'balanced';
export const MODE_IDS = Object.keys(ECO_MODES);

export function profileFor(mode) {
  return ECO_MODES[mode] || ECO_MODES[DEFAULT_MODE];
}

export function nextMode(mode) {
  const index = MODE_IDS.indexOf(mode);
  return MODE_IDS[(index + 1) % MODE_IDS.length];
}

export const HONEST_NOTE =
  'Les modes agissent sur des ressources réellement mesurables ici : nombre de connexions directes, ' +
  'parallélisme de transfert, taille des chunks, buffers et fréquence des heartbeat. ' +
  'Aucun chiffre d’économie d’énergie ou de CO₂ n’est simulé.';
