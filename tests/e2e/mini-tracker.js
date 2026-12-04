/**
 * Tracker WebTorrent minimal, pour les tests uniquement (jamais servi, jamais déployé).
 *
 * Reproduit le protocole WebSocket des trackers publics (bittorrent-tracker) :
 *   - announce avec `offers` : le tracker transmet chaque offre à un autre pair de
 *     l'essaim (même info_hash), avec `offer_id` et `peer_id` de l'émetteur ;
 *   - announce avec `answer` + `to_peer_id` : le tracker transmet la réponse au pair visé.
 * Permet de vérifier en E2E le mode « site statique » sans dépendre d'Internet.
 * WebSocket écrit à la main (texte seulement), zéro dépendance.
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(text) {
  const payload = Buffer.from(text);
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function makeClient(socket, onText, onClose) {
  let buffer = Buffer.alloc(0);
  const client = {
    send(obj) {
      if (!socket.destroyed) socket.write(encodeFrame(JSON.stringify(obj)));
    }
  };
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + len) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      const data = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + len));
      if (mask) for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + maskLen + len);
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(Buffer.from([0x8a, 0]));
        continue;
      }
      if (opcode === 0x1) onText(data.toString('utf8'));
    }
  });
  socket.on('close', onClose);
  socket.on('error', () => socket.destroy());
  return client;
}

export function startMiniTracker(port) {
  const swarms = new Map(); // info_hash -> Map(peer_id -> client)
  const stats = { announces: 0, offersForwarded: 0, answersForwarded: 0 };
  const server = createServer((req, res) => {
    res.writeHead(426).end();
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const memberships = new Set();
    let selfId = null;
    const client = makeClient(
      socket,
      (text) => {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (msg.action !== 'announce' || typeof msg.info_hash !== 'string' || msg.info_hash.length !== 20) return;
        if (typeof msg.peer_id !== 'string' || msg.peer_id.length !== 20) return;
        stats.announces += 1;
        selfId = msg.peer_id;
        if (!swarms.has(msg.info_hash)) swarms.set(msg.info_hash, new Map());
        const swarm = swarms.get(msg.info_hash);
        swarm.set(msg.peer_id, client);
        memberships.add(msg.info_hash);
        if (msg.answer && msg.to_peer_id) {
          swarm.get(msg.to_peer_id)?.send({ action: 'announce', answer: msg.answer, offer_id: msg.offer_id, peer_id: msg.peer_id, info_hash: msg.info_hash });
          stats.answersForwarded += 1;
          return;
        }
        client.send({ action: 'announce', interval: 120, info_hash: msg.info_hash, complete: 0, incomplete: swarm.size });
        const others = [...swarm.entries()].filter(([id]) => id !== msg.peer_id).map(([, c]) => c);
        // Comme bittorrent-tracker : une offre par pair distinct, au plus.
        (msg.offers || []).forEach((offer, index) => {
          const target = others[index];
          if (!target) return;
          target.send({ action: 'announce', offer: offer.offer, offer_id: offer.offer_id, peer_id: msg.peer_id, info_hash: msg.info_hash });
          stats.offersForwarded += 1;
        });
      },
      () => {
        for (const hash of memberships) swarms.get(hash)?.delete(selfId);
      }
    );
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ url: `ws://127.0.0.1:${port}`, stats, close: () => server.close() }));
  });
}
