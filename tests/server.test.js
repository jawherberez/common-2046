/**
 * Integration tests for the minimal signaling backend.
 * Boots the real server on an ephemeral port and drives it with the
 * WHATWG WebSocket client built into Node.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = new URL('..', import.meta.url);
let server;
let port;

const health = (p = port) => fetch(`http://127.0.0.1:${p}/api/health`).then((r) => r.json());

function waitEvent(target, name, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for "${name}"`)), timeout);
    target.addEventListener(
      name,
      (event) => {
        clearTimeout(timer);
        resolve(event);
      },
      { once: true }
    );
  });
}

function settle(promise) {
  return promise.then(() => true).catch(() => false);
}

function connect(room, peer) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?room=${room}&peer=${peer}`);
  const messages = [];
  socket.addEventListener('message', (event) => {
    try {
      messages.push(JSON.parse(event.data));
    } catch {
      /* ignore malformed frames from the server (there should be none) */
    }
  });
  return { socket, messages, opened: waitEvent(socket, 'open') };
}

async function waitFor(messages, predicate, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = messages.find(predicate);
    if (found) return found;
    await delay(50);
  }
  return null;
}

test.before(async () => {
  port = 2100 + Math.floor(Math.random() * 400);
  server = spawn(process.execPath, ['server/index.js', `--port=${port}`], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '' }
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const body = await health();
      if (body.ok) return;
    } catch {
      /* not up yet */
    }
    await delay(100);
  }
  throw new Error('server did not become ready');
});

test.after(() => {
  server?.kill();
});

test('health endpoint reports real counters', async () => {
  const body = await health();
  assert.equal(body.ok, true);
  assert.equal(body.signaling, true);
  assert.ok(typeof body.uptimeSec === 'number');
  assert.ok(Array.isArray(body.rooms));
});

test('serves the app shell and refuses path traversal', async () => {
  const index = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, /COMMON/);
  assert.match(index.headers.get('content-type'), /text\/html/);

  const css = await fetch(`http://127.0.0.1:${port}/css/app.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const sw = await fetch(`http://127.0.0.1:${port}/sw.js`);
  assert.equal(sw.headers.get('cache-control'), 'no-store');

  const traversal = await fetch(`http://127.0.0.1:${port}/..%2Fpackage.json`);
  assert.ok([400, 404].includes(traversal.status), `unexpected ${traversal.status}`);
});

test('websocket rooms: presence, relay and disconnect notices', async () => {
  const a = connect('TEST01', 'peerAAAA11');
  const b = connect('TEST01', 'peerBBBB22');
  try {
    await a.opened;
    a.socket.send(JSON.stringify({ t: 'hello' }));
    const welcomeA = await waitFor(a.messages, (m) => m.t === 'welcome');
    assert.ok(welcomeA, 'peer A got a welcome');
    assert.ok(!welcomeA.peers.includes('peerAAAA11'), 'welcome never lists ourselves');

    await b.opened;
    b.socket.send(JSON.stringify({ t: 'hello' }));
    const welcomeB = await waitFor(b.messages, (m) => m.t === 'welcome');
    assert.ok(welcomeB.peers.includes('peerAAAA11'), 'B sees A in the room');
    const joinNotice = await waitFor(a.messages, (m) => m.t === 'peer-join' && m.peer === 'peerBBBB22');
    assert.ok(joinNotice, 'A was notified of B joining');

    a.socket.send(JSON.stringify({ t: 'signal', to: 'peerBBBB22', data: { sdp: { type: 'offer', sdp: 'v=0' } } }));
    const relayed = await waitFor(b.messages, (m) => m.t === 'signal' && m.from === 'peerAAAA11');
    assert.ok(relayed, 'SDP relayed to B');
    assert.equal(relayed.data.sdp.type, 'offer');

    a.socket.send(JSON.stringify({ t: 'signal', to: 'ghost-peer', data: {} }));
    assert.ok(await waitFor(a.messages, (m) => m.t === 'peer-unreachable'));

    a.socket.close();
    const leave = await waitFor(b.messages, (m) => m.t === 'peer-leave' && m.peer === 'peerAAAA11');
    assert.ok(leave, 'B was notified of A leaving');
  } finally {
    a.socket.close();
    b.socket.close();
  }
});

test('server rejects malformed rooms and oversized frames', async () => {
  const bad = connect('no', 'peerXXXX99');
  const refused = await settle(bad.opened);
  assert.equal(refused, false, 'invalid room is refused');

  const good = connect('TEST02', 'peerCCCC33');
  await good.opened;
  good.socket.send(JSON.stringify({ t: 'x', pad: 'z'.repeat(200_000) }));
  const closed = await settle(waitEvent(good.socket, 'close', 3000));
  assert.equal(closed, true, 'oversized frame closes the socket');
});

test('presence is in-memory only: rooms disappear with their last peer', async () => {
  const c = connect('TEST03', 'peerDDDD44');
  await c.opened;
  c.socket.send(JSON.stringify({ t: 'hello' }));
  assert.ok(await waitFor(c.messages, (m) => m.t === 'welcome'));
  const body = await health();
  assert.ok(body.peerCount >= 1);
  assert.ok(body.rooms.some((room) => room.id === 'TEST03'));
  c.socket.close();
  await delay(400);
  const after = await health();
  assert.ok(!after.rooms.some((room) => room.id === 'TEST03'), 'room disappears after the last peer leaves');
});
