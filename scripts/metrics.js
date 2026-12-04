#!/usr/bin/env node
/**
 * Counts the real size of the codebase and writes public/impact.json.
 * Zero dependencies, deterministic, no network. Runs automatically before `npm start`
 * so the "Impact" screen never shows stale numbers.
 */
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

const AREAS = [
  { key: 'backend', label: 'Serveur de signalisation + statique', paths: ['server'], ext: ['.js'], role: 'infra' },
  { key: 'core', label: 'Logique distribuée (pure, testée)', paths: ['public/js/core'], ext: ['.js'], role: 'p2p' },
  { key: 'net', label: 'WebRTC, IndexedDB, transferts', paths: ['public/js/net'], ext: ['.js'], role: 'p2p' },
  { key: 'ui', label: 'Interface, vues, topologie, LAB', paths: ['public/js/ui', 'public/js/main.js'], ext: ['.js'], role: 'ui' },
  { key: 'presentation', label: 'HTML + feuille de style', paths: ['public/index.html', 'public/css'], ext: ['.html', '.css'], role: 'ui' },
  { key: 'offline', label: 'Service Worker + manifeste', paths: ['public/sw.js', 'public/manifest.webmanifest'], ext: ['.js', '.webmanifest'], role: 'ui' },
  { key: 'tests', label: 'Tests unitaires + E2E', paths: ['tests'], ext: ['.js'], role: 'qa' }
];

async function walk(path, ext, acc) {
  let info;
  try {
    info = await stat(path);
  } catch {
    return acc;
  }
  if (info.isDirectory()) {
    for (const entry of await readdir(path)) {
      await walk(join(path, entry), ext, acc);
    }
    return acc;
  }
  if (!ext.includes(path.slice(path.lastIndexOf('.')))) return acc;
  const text = await readFile(path, 'utf8');
  const lines = text.split('\n');
  const blank = lines.filter((line) => line.trim() === '').length;
  const comments = lines.filter((line) => /^\s*(\/\/|\/\*|\*)/.test(line)).length;
  acc.files += 1;
  acc.lines += lines.length;
  acc.code += lines.length - blank - comments;
  acc.bytes += Buffer.byteLength(text);
  return acc;
}

const areas = [];
for (const area of AREAS) {
  const acc = { files: 0, lines: 0, code: 0, bytes: 0 };
  for (const path of area.paths) await walk(join(ROOT, path), area.ext, acc);
  areas.push({ key: area.key, label: area.label, role: area.role, ...acc });
}

const vendor = { files: 0, lines: 0, code: 0, bytes: 0 };
await walk(join(ROOT, 'public/vendor'), ['.js'], vendor);

const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
const total = areas.reduce(
  (acc, area) => ({ files: acc.files + area.files, lines: acc.lines + area.lines, code: acc.code + area.code }),
  { files: 0, lines: 0, code: 0 }
);
const backend = areas.find((area) => area.key === 'backend');
const p2p = areas.filter((area) => area.role === 'p2p').reduce((acc, area) => acc + area.code, 0);

const payload = {
  generatedAt: new Date().toISOString(),
  version: pkg.version,
  areas,
  vendor,
  total,
  dependencies: Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length,
  share: {
    backend: total.code ? Math.round((backend.code / total.code) * 100) : 0,
    p2p: total.code ? Math.round((p2p / total.code) * 100) : 0
  },
  note:
    'Lignes de code effectives (hors blancs et commentaires), comptées localement par scripts/metrics.js. ' +
    'Aucune estimation : le fichier est régénéré à chaque npm start.'
};

await writeFile(join(ROOT, 'public', 'impact.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
console.log(
  `metrics: backend ${backend.code} lignes (${payload.share.backend} %) · P2P ${p2p} lignes (${payload.share.p2p} %) · ` +
    `total ${total.code} lignes · ${payload.dependencies} dépendance(s)`
);
