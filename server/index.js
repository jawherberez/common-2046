#!/usr/bin/env node
/**
 * COMMON / 2046 — minimal signaling backend.
 *
 * Scope is deliberately tiny (AXOPEN rule: "Débranchez le serveur !"):
 *   1. serve static files (the whole application is client-side)
 *   2. keep in-memory room presence + relay opaque SDP/ICE blobs between peers
 *   3. expose real server health counters for the P2P LAB
 *
 * It never stores archives, never touches a database, never relays file bytes.
 * Kill it and every established data channel keeps working (see docs/ARCHITECTURE.md).
 *
 * Zero dependencies: static HTTP + RFC6455 WebSocket are implemented below.
 */
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const PUBLIC_DIR = resolve(__dirname, '..', 'public');
const VERSION = '4.0.0';

const argv = process.argv.slice(2);
const args = new Set(argv);
const portArg = argv.find((arg) => arg.startsWith('--port='));
const envPort = Number(process.env.PORT);
const PORT = portArg ? Number(portArg.split('=')[1]) : envPort > 0 ? envPort : 2046;
// Loopback by default (no firewall prompt). `npm run start:lan` binds all interfaces
// so phones/tablets on the same Wi-Fi can join the mesh.
const HOST = process.env.HOST || (args.has('--lan') ? '0.0.0.0' : '127.0.0.1');
const MAX_FRAME = 128 * 1024;
const MAX_PEERS_PER_ROOM = 32;
const MAX_ROOMS = 256;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX = 80;
const PING_INTERVAL_MS = 25_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8'
};

const startedAt = Date.now();
const stats = { upgrades: 0, rejected: 0, framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0, signals: 0 };
const rooms = new Map(); // roomId -> Map(peerId -> client)

/* ------------------------------------------------------------------ static */

function lanAddresses() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const normalized = decoded.replace(/\\/g, '/');
  if (normalized.includes('\0')) return null;
  const rel = normalized === '/' ? '/index.html' : normalized;
  const full = resolve(join(PUBLIC_DIR, rel));
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + sep)) return null;
  return full;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function peerCount() {
  let n = 0;
  for (const peers of rooms.values()) n += peers.size;
  return n;
}

async function handleApi(req, res, url) {
  if (url.pathname === '/api/health') {
    const roomList = [...rooms.entries()].map(([id, peers]) => ({ id, peers: peers.size }));
    return sendJson(res, 200, {
      ok: true,
      service: 'common-2046-signaling',
      version: VERSION,
      signaling: true,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      roomCount: roomList.length,
      peerCount: peerCount(),
      rooms: roomList,
      stats: { ...stats },
      at: Date.now()
    });
  }
  if (url.pathname === '/api/config') {
    const proto = req.socket.encrypted ? 'https' : 'http';
    const host = req.headers.host || `localhost:${PORT}`;
    return sendJson(res, 200, {
      origin: `${proto}://${host}`,
      secureContext: proto === 'https',
      lanOrigins: lanAddresses().map((ip) => `http://${ip}:${PORT}`),
      port: PORT,
      version: VERSION,
      limits: { maxFrame: MAX_FRAME, maxPeersPerRoom: MAX_PEERS_PER_ROOM }
    });
  }
  return sendJson(res, 404, { ok: false, error: 'unknown endpoint' });
}

async function handleStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end('Method Not Allowed');
    return;
  }
  const full = safePath(url.pathname);
  if (!full) {
    res.writeHead(400).end('Bad Request');
    return;
  }
  let file = full;
  let info;
  try {
    info = await stat(file);
    if (info.isDirectory()) {
      file = join(file, 'index.html');
      info = await stat(file);
    }
  } catch {
    // SPA-ish fallback for app routes, 404 for asset-looking paths.
    if (extname(url.pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    file = join(PUBLIC_DIR, 'index.html');
    try {
      info = await stat(file);
    } catch {
      res.writeHead(500).end('Missing index.html');
      return;
    }
  }
  let body;
  try {
    body = await readFile(file);
  } catch {
    res.writeHead(404).end('Not Found');
    return;
  }
  const ext = extname(file).toLowerCase();
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': body.length,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    // The signaling server is intentionally stateless: no-store keeps demos honest.
    'cache-control': file.endsWith('sw.js') ? 'no-store' : 'no-cache'
  };
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal' });
      else res.end();
    });
    return;
  }
  handleStatic(req, res, url).catch(() => {
    if (!res.headersSent) res.writeHead(500).end('Internal Server Error');
  });
});

/* --------------------------------------------------------------- websocket */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const wsAccept = (key) => createHash('sha1').update(key + WS_GUID).digest('base64');

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

function makeClient(socket, peerId, roomId) {
  const client = {
    socket,
    peerId,
    roomId,
    alive: true,
    closed: false,
    rate: { windowStart: Date.now(), count: 0 },
    send(opcode, payload) {
      if (client.closed) return;
      const frame = encodeFrame(opcode, payload);
      stats.framesOut += 1;
      stats.bytesOut += frame.length;
      try {
        socket.write(frame);
      } catch {
        client.close();
      }
    },
    sendJson(obj) {
      const buf = Buffer.from(JSON.stringify(obj), 'utf8');
      if (buf.length > MAX_FRAME) return;
      client.send(0x1, buf);
    },
    close(code = 1000, reason = '') {
      if (client.closed) return;
      client.closed = true;
      const body = Buffer.alloc(2 + Buffer.byteLength(reason));
      body.writeUInt16BE(code, 0);
      body.write(reason, 2, 'utf8');
      try {
        socket.write(encodeFrame(0x8, body));
        socket.end();
      } catch {
        /* already gone */
      }
      setTimeout(() => socket.destroy(), 250).unref?.();
      removeClient(client);
    }
  };
  return client;
}

function removeClient(client) {
  const peers = rooms.get(client.roomId);
  if (!peers || peers.get(client.peerId) !== client) return;
  peers.delete(client.peerId);
  for (const other of peers.values()) other.sendJson({ t: 'peer-leave', peer: client.peerId, at: Date.now() });
  if (peers.size === 0) rooms.delete(client.roomId);
}

function broadcast(roomId, obj, exceptPeerId) {
  const peers = rooms.get(roomId);
  if (!peers) return;
  for (const peer of peers.values()) {
    if (peer.peerId === exceptPeerId) continue;
    peer.sendJson(obj);
  }
}

function onMessage(client, text) {
  stats.framesIn += 1;
  if (Buffer.byteLength(text) > MAX_FRAME) {
    client.sendJson({ t: 'error', code: 'frame-too-large' });
    client.close(1009, 'too large');
    return;
  }
  const now = Date.now();
  if (now - client.rate.windowStart > RATE_WINDOW_MS) {
    client.rate.windowStart = now;
    client.rate.count = 0;
  }
  client.rate.count += 1;
  if (client.rate.count > RATE_MAX) {
    client.sendJson({ t: 'error', code: 'rate-limited' });
    client.close(1008, 'rate');
    return;
  }

  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    client.sendJson({ t: 'error', code: 'bad-json' });
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
    client.sendJson({ t: 'error', code: 'bad-message' });
    return;
  }

  switch (msg.t) {
    case 'ping':
      client.sendJson({ t: 'pong', at: now });
      break;
    case 'hello': {
      client.sendJson({
        t: 'welcome',
        peer: client.peerId,
        room: client.roomId,
        peers: [...(rooms.get(client.roomId)?.keys() || [])].filter((p) => p !== client.peerId),
        at: now
      });
      broadcast(client.roomId, { t: 'peer-join', peer: client.peerId, at: now }, client.peerId);
      break;
    }
    case 'signal': {
      // Opaque SDP/ICE forwarding. No storage, no inspection beyond routing.
      const target = rooms.get(client.roomId)?.get(String(msg.to || ''));
      if (!target) {
        client.sendJson({ t: 'peer-unreachable', to: msg.to, at: now });
        return;
      }
      stats.signals += 1;
      target.sendJson({ t: 'signal', from: client.peerId, data: msg.data, at: now });
      break;
    }
    default:
      client.sendJson({ t: 'error', code: 'unsupported-type' });
  }
}

server.on('upgrade', (req, socket) => {
  stats.upgrades += 1;
  socket.on('error', () => socket.destroy());
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  const roomId = String(url.searchParams.get('room') || '').toUpperCase();
  const peerId = String(url.searchParams.get('peer') || '');
  const validPeer = /^[A-Za-z0-9_-]{6,40}$/.test(peerId);
  const validRoom = /^[A-Z0-9]{4,12}$/.test(roomId);
  if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket' || !validPeer || !validRoom) {
    stats.rejected += 1;
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  let peers = rooms.get(roomId);
  if (!peers) {
    if (rooms.size >= MAX_ROOMS) {
      stats.rejected += 1;
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    peers = new Map();
    rooms.set(roomId, peers);
  }
  if (peers.size >= MAX_PEERS_PER_ROOM) {
    stats.rejected += 1;
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const existing = peers.get(peerId);
  if (existing) existing.close(4001, 'duplicate-peer');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`
  );
  socket.setNoDelay(true);
  const client = makeClient(socket, peerId, roomId);
  peers.set(peerId, client);

  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentOpcode = 0;

  const handleFrame = (opcode, payload, fin) => {
    if (opcode === 0x9) {
      client.send(0xa, payload);
      return;
    }
    if (opcode === 0xa) {
      client.alive = true;
      return;
    }
    if (opcode === 0x8) {
      client.close(1000, 'bye');
      return;
    }
    if (opcode === 0x0) {
      fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(fragments);
        fragments = [];
        stats.bytesIn += full.length;
        if (fragmentOpcode === 0x1) onMessage(client, full.toString('utf8'));
      }
      return;
    }
    if (opcode === 0x1) {
      if (!fin) {
        fragmentOpcode = 0x1;
        fragments = [payload];
        return;
      }
      stats.bytesIn += payload.length;
      onMessage(client, payload.toString('utf8'));
    }
  };

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let len = second & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) {
          client.close(1009, 'too large');
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME) {
        client.close(1009, 'too large');
        return;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + len) return;
      let payload = buffer.subarray(offset, offset + len);
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      }
      buffer = buffer.subarray(offset + len);
      handleFrame(opcode, payload, fin);
      if (client.closed) return;
    }
  });

  socket.on('close', () => {
    client.closed = true;
    removeClient(client);
  });
  socket.on('end', () => {
    client.closed = true;
    removeClient(client);
  });
});

const sweeper = setInterval(() => {
  for (const peers of rooms.values()) {
    for (const client of peers.values()) {
      if (!client.alive) {
        client.close(4000, 'timeout');
        continue;
      }
      client.alive = false;
      client.send(0x9, Buffer.alloc(0));
    }
  }
}, PING_INTERVAL_MS);
sweeper.unref?.();

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  const lan = lanAddresses();
  console.log('');
  console.log('  COMMON / 2046 — Ultimate P2P Edition v' + VERSION);
  console.log('  ─────────────────────────────────────────────');
  console.log(`  App + signaling : http://${shown}:${PORT}`);
  if (HOST === '0.0.0.0' && lan.length) {
    for (const ip of lan) console.log(`  LAN (tel/tablette) : http://${ip}:${PORT}`);
  } else {
    console.log('  LAN access      : npm run start:lan  (bind 0.0.0.0)');
  }
  console.log('  Scope           : static files + in-memory signaling only.');
  console.log('  No database. No archive storage. Kill it and the mesh survives.');
  console.log('');
});
