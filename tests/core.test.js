/**
 * Unit tests for the distributed core (browser modules, no DOM required).
 * Run: npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { canonicalJson, b64urlToBytes, bytesToB64url, formatBytes, formatRate, normalizeRoomCode, randomRoomCode, shortId } from '../public/js/core/util.js';
import { createIdentity, derivePeerId, sha256Hex, signValue, verifyValue } from '../public/js/core/crypto.js';
import {
  createEnvelope,
  signEnvelope,
  verifyEnvelope,
  validateStructure,
  validatePayload,
  validateSignedArchive,
  DedupCache,
  RateLimiter,
  MessageGuard,
  LIMITS
} from '../public/js/core/protocol.js';
import { buildChunkIndex, chunkSlice, verifyChunk, reassemble, planChunkCount, missingIndices, ThroughputMeter } from '../public/js/core/chunking.js';
import { resolveRecords, mergeRecordSets, bumpRecord, compareRecords } from '../public/js/core/conflict.js';
import { replicaHealth, planReplication, REPLICA_TARGET } from '../public/js/core/replication.js';
import { decideRoute, ForwardCache, decrementTtl, pickFanout, canRelay, withPath } from '../public/js/core/routing.js';
import { scorePeer, selectNeighbors, shouldAcceptIncoming, meshSummary } from '../public/js/core/mesh.js';
import { profileFor, ECO_MODES, MODE_IDS, nextMode } from '../public/js/core/eco.js';
import { encodeFrame, decodeFrame, FRAME_CHUNK } from '../public/js/net/frame.js';
import { encodeInvite, decodeInvite, fragmentInvite, joinFragments, parseFragment } from '../public/js/net/invite.js';

/* ------------------------------------------------------------------ util */

test('canonical JSON is stable regardless of key order', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.equal(canonicalJson({ a: 1 }), canonicalJson({ a: 1 }));
  assert.throws(() => canonicalJson({ a: NaN }));
});

test('base64url round-trips binary data', () => {
  const bytes = new Uint8Array([0, 1, 250, 255, 128, 42]);
  assert.deepEqual([...b64urlToBytes(bytesToB64url(bytes))], [...bytes]);
});

test('human formats and room codes', () => {
  assert.equal(formatBytes(1024), '1 Ko');
  assert.equal(formatRate(2048), '2 Ko/s');
  assert.equal(normalizeRoomCode('mus-ee1'), 'MUSEE1');
  assert.equal(normalizeRoomCode('ab'), '');
  assert.match(randomRoomCode(6), /^[A-Z0-9]{6}$/);
  assert.equal(shortId('abcdefghijklmnop', 4, 3), 'abcd…nop');
});

/* ---------------------------------------------------------------- crypto */

test('local identity is an ECDSA P-256 keypair with a stable peer id', async () => {
  const identity = await createIdentity('Test');
  assert.match(identity.id, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(identity.publicJwk.crv, 'P-256');
  assert.equal(await derivePeerId(identity.publicJwk), identity.id);
  assert.match(identity.fingerprint, /^[0-9A-F]{32}$/);
});

test('signatures verify and detect tampering', async () => {
  const identity = await createIdentity();
  const value = { a: 1, b: 'archive' };
  const sig = await signValue(identity, value);
  assert.equal(await verifyValue(identity.publicJwk, value, sig), true);
  assert.equal(await verifyValue(identity.publicJwk, { a: 2, b: 'archive' }, sig), false);
  assert.equal(await verifyValue(identity.publicJwk, value, 'AAAA'), false);
  const other = await createIdentity();
  assert.equal(await verifyValue(other.publicJwk, value, sig), false);
});

test('sha256 is stable', async () => {
  assert.equal(
    await sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

/* -------------------------------------------------------------- protocol */

test('signed envelope verifies and rejects modified payload', async () => {
  const identity = await createIdentity();
  const envelope = await signEnvelope(
    createEnvelope({ from: identity.id, type: 'ping', payload: { sentAt: 123 } }),
    identity
  );
  assert.equal(await verifyEnvelope(envelope), true);
  const tampered = { ...envelope, payload: { sentAt: 999 } };
  assert.equal(await verifyEnvelope(tampered), false);
});

test('structure validation enforces types, TTL bounds and size', () => {
  const base = createEnvelope({ from: 'peerAAA111', type: 'ping', payload: { sentAt: 1 } });
  assert.equal(validateStructure(base, base.ts).ok, true);
  assert.equal(validateStructure({ ...base, v: 99 }, base.ts).reason, 'protocol-version');
  assert.equal(validateStructure({ ...base, ttl: 99 }, base.ts).reason, 'envelope.ttl');
  assert.equal(validateStructure({ ...base, type: 'nope' }, base.ts).reason, 'envelope.type');
  assert.equal(validateStructure({ ...base, payload: {} }, base.ts).reason, 'ping');
  const huge = { ...base, payload: { sentAt: 1, blob: 'x'.repeat(LIMITS.messageBytes) } };
  assert.equal(validateStructure(huge, base.ts).reason, 'envelope.too-large');
  assert.equal(validateStructure(base, base.ts + LIMITS.clockSkewMs + 1000).reason, 'envelope.skew');
});

test('payload schemas reject malformed chunk requests', () => {
  assert.equal(validatePayload('chunk-req', { archiveId: 'a'.repeat(64), indices: [0, 1] }).ok, true);
  assert.equal(validatePayload('chunk-req', { archiveId: 'zz', indices: [0] }).ok, false);
  assert.equal(validatePayload('chunk-req', { archiveId: 'a'.repeat(64), indices: 'nope' }).ok, false);
  assert.equal(validatePayload('replica-ack', { archiveId: 'a'.repeat(64), chunks: [], hashOk: 'yes' }).ok, false);
  assert.equal(validatePayload('signal', { sdp: { type: 'offer', sdp: 'v=0' } }).ok, true);
});

test('dedup cache recognises duplicates inside the window', () => {
  const cache = new DedupCache({ windowMs: 1000 });
  assert.equal(cache.seen('a', 100), false);
  assert.equal(cache.seen('a', 200), true);
  assert.equal(cache.seen('a', 2000), false);
});

test('rate limiter applies a token bucket per peer', () => {
  const limiter = new RateLimiter({ capacity: 3, refillPerSecond: 1 });
  assert.equal(limiter.take('p', 1, 0).allowed, true);
  assert.equal(limiter.take('p', 1, 0).allowed, true);
  assert.equal(limiter.take('p', 1, 0).allowed, true);
  const blocked = limiter.take('p', 1, 0);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs >= 900);
  assert.equal(limiter.take('q', 1, 0).allowed, true);
  assert.equal(limiter.take('p', 1, 5000).allowed, true);
});

test('message guard rejects self origin, duplicates and oversized input', async () => {
  const identity = await createIdentity();
  const guard = new MessageGuard({ selfId: identity.id });
  const own = createEnvelope({ from: identity.id, type: 'ping', payload: { sentAt: 1 } });
  assert.equal(guard.check(own).reason, 'self-origin');

  const foreign = await signEnvelope(
    createEnvelope({ from: 'peerBBB2222', type: 'ping', payload: { sentAt: Date.now() }, to: identity.id }),
    identity
  );
  assert.equal(guard.check(foreign).ok, true);
  assert.equal(guard.check(foreign).reason, 'duplicate');
  assert.equal((await guard.verify(foreign)).ok, true);
});

test('archive manifests need a valid signature and consistent chunk list', async () => {
  const identity = await createIdentity();
  const buffer = new TextEncoder().encode('contenu muséal').buffer;
  const index = await buildChunkIndex(buffer, 4096);
  const record = {
    id: index.sha256,
    title: 'Salle 2046',
    artist: 'Anon',
    year: 2046,
    description: '',
    mime: 'text/plain',
    size: buffer.byteLength,
    chunkSize: index.chunkSize,
    chunkCount: index.chunkCount,
    sha256: index.sha256,
    hashList: index.hashList,
    author: identity.id,
    authorPub: { x: identity.publicJwk.x, y: identity.publicJwk.y },
    version: 0,
    createdAt: 1,
    updatedAt: 1
  };
  record.sig = await signValue(identity, record);
  assert.equal((await validateSignedArchive(record)).ok, true);
  const tampered = { ...record, title: 'Salle 9999' };
  assert.equal((await validateSignedArchive(tampered)).ok, false);
  assert.equal((await validateSignedArchive({ ...record, hashList: [] })).reason, 'record.hashList');
});

/* --------------------------------------------------------------- chunks */

test('chunk index hashes every chunk and the whole file', async () => {
  const buffer = new Uint8Array(10 * 1024).fill(7).buffer;
  const index = await buildChunkIndex(buffer, 4096);
  assert.equal(index.chunkCount, 3);
  assert.equal(planChunkCount(buffer.byteLength, 4096), 3);
  assert.equal(index.hashList.length, 3);
  assert.equal(await verifyChunk(chunkSlice(buffer, 0, 4096, buffer.byteLength), index.hashList[0]), true);
  assert.equal(await verifyChunk(new Uint8Array(4096).fill(8), index.hashList[0]), false);
});

test('reassembly rejects a corrupted chunk', async () => {
  const buffer = new Uint8Array(8192).fill(3).buffer;
  const index = await buildChunkIndex(buffer, 4096);
  const chunks = [chunkSlice(buffer, 0, 4096, buffer.byteLength), chunkSlice(buffer, 1, 4096, buffer.byteLength)];
  const good = await reassemble(chunks, index.hashList, 4096);
  assert.equal(good.ok, true);
  assert.equal(good.buffer.byteLength, 8192);
  const bad = await reassemble([chunks[0], new Uint8Array(4096)], index.hashList, 4096);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.badIndices, [1]);
});

test('throughput meter measures real bytes over a window', () => {
  const meter = new ThroughputMeter(1000);
  meter.add(1000, 0);
  meter.add(1000, 500);
  // 2000 bytes observed across a 500 ms window = 4000 B/s
  assert.ok(Math.abs(meter.rate(500) - 4000) < 1);
  assert.equal(meter.total, 2000);
  assert.equal(meter.rate(5000), 0);
});

test('missingIndices lists what is absent, in order, bounded', () => {
  assert.deepEqual(missingIndices(5, new Set([0, 2, 4]), 10), [1, 3]);
  assert.deepEqual(missingIndices(5, new Set([0, 2, 4]), 1), [1]);
});

/* ------------------------------------------------------------- conflict */

test('conflicts resolve deterministically to the same winner everywhere', () => {
  const a = { id: 'x', version: 2, updatedAt: 100, author: 'peerA', title: 'A' };
  const b = { id: 'x', version: 2, updatedAt: 100, author: 'peerB', title: 'B' };
  const forward = resolveRecords(a, b);
  const backward = resolveRecords(b, a);
  assert.equal(forward.winner, backward.winner);
  assert.equal(forward.conflict, true);
  assert.ok(compareRecords(a, b) < 0);

  const newer = { ...a, version: 3 };
  assert.equal(resolveRecords(a, newer).winner, newer);
  const { records, conflicts } = mergeRecordSets([a], [b]);
  assert.equal(records.length, 1);
  assert.deepEqual(conflicts, ['x']);
  assert.equal(bumpRecord(a, { author: 'peerC' }).version, 3);
});

/* ---------------------------------------------------------- replication */

test('replica health counts confirmed distinct peers and self custody', () => {
  const acks = [
    { peer: 'p1', chunks: [0, 1], hashOk: true, at: 1 },
    { peer: 'p2', chunks: [0], hashOk: true, at: 1 },
    { peer: 'p3', chunks: [0, 1], hashOk: false, at: 1 }
  ];
  const health = replicaHealth({ chunkCount: 2, acks, localComplete: true, peerCount: 3 });
  assert.equal(health.confirmed, 2);
  assert.equal(health.target, REPLICA_TARGET);
  assert.equal(health.state, 'degraded');
  assert.deepEqual(health.holders, ['p1']);
  const full = replicaHealth({
    chunkCount: 2,
    acks: [...acks, { peer: 'p4', chunks: [0, 1], hashOk: true, at: 1 }],
    localComplete: true,
    peerCount: 4
  });
  assert.equal(full.state, 'healthy');
  assert.equal(full.satisfied, true);
});

test('replication plan prefers peers already holding part of the archive', () => {
  const plan = planReplication({
    chunkCount: 4,
    acks: [{ peer: 'p1', chunks: [0, 1], hashOk: true, at: 1 }],
    peers: [
      { id: 'p1', score: 0.4, connected: true },
      { id: 'p2', score: 0.9, connected: true },
      { id: 'p3', score: 0.1, connected: false }
    ],
    localComplete: true,
    target: 3
  });
  assert.equal(plan.satisfied, false);
  assert.equal(plan.health.confirmed, 1);
  assert.deepEqual(plan.pushes[0].peer, 'p1');
  assert.deepEqual(plan.pushes[0].missing, [2, 3]);
  assert.ok(plan.pushes.length >= 2);
  assert.ok(!plan.pushes.some((p) => p.peer === 'p3'));
});

/* -------------------------------------------------------------- routing */

test('routing delivers locally, forwards directly and bounds fanout', () => {
  const neighbors = [
    { id: 'n1', score: 0.9, connected: true },
    { id: 'n2', score: 0.5, connected: true },
    { id: 'n3', score: 0.2, connected: true }
  ];
  const cache = new ForwardCache();
  const selfId = 'me123456';
  const direct = createEnvelope({ from: 'n1', to: 'n2', type: 'ping', payload: { sentAt: 1 }, ttl: 3 });
  assert.equal(decideRoute({ envelope: direct, selfId, neighbors, cache }).action, 'forward');
  assert.deepEqual(decideRoute({ envelope: { ...direct, id: 'x1' }, selfId, neighbors, cache }).targets, ['n2']);

  const local = createEnvelope({ from: 'n1', to: selfId, type: 'ping', payload: { sentAt: 1 } });
  assert.equal(decideRoute({ envelope: local, selfId, neighbors, cache }).action, 'deliver');

  const broadcast = createEnvelope({ from: 'n1', to: '*', type: 'ping', payload: { sentAt: 1 }, ttl: 2 });
  const routed = decideRoute({ envelope: broadcast, selfId, neighbors, cache, fanout: 2 });
  assert.equal(routed.action, 'deliver+forward');
  assert.equal(routed.targets.length, 2);
  assert.ok(!routed.targets.includes('n1'));
});

test('routing stops loops and exhausted TTL', () => {
  const cache = new ForwardCache();
  const envelope = createEnvelope({ from: 'n1', to: 'unknown', type: 'ping', payload: { sentAt: 1 }, ttl: 2 });
  const selfId = 'me123456';
  const neighbors = [{ id: 'n2', score: 0.5, connected: true }];
  assert.equal(decideRoute({ envelope, selfId, neighbors, cache }).action, 'forward');
  assert.equal(decideRoute({ envelope, selfId, neighbors, cache }).reason, 'loop-or-duplicate');

  const exhausted = createEnvelope({ from: 'n1', to: 'unknown', type: 'ping', payload: { sentAt: 1 }, ttl: 0 });
  assert.equal(decideRoute({ envelope: exhausted, selfId, neighbors, cache }).reason, 'ttl-exhausted');
  assert.equal(decrementTtl(envelope).ttl, 1);
  assert.equal(withPath(envelope, 'n2').path.length, 1);
  assert.equal(canRelay({ path: ['n2'] }, 'n2'), false);
  assert.deepEqual(pickFanout(neighbors, { exclude: ['n2'] }), []);
});

/* ----------------------------------------------------------------- mesh */

test('peer scoring rewards low latency and penalises relay paths', () => {
  const fast = scorePeer({ rttMs: 10, quality: 0.9, lastSeenMs: 0 });
  const slow = scorePeer({ rttMs: 800, quality: 0.9, lastSeenMs: 0 });
  const relayed = scorePeer({ rttMs: 10, quality: 0.9, lastSeenMs: 0, relayed: true });
  assert.ok(fast > slow);
  assert.ok(fast > relayed);
  assert.ok(scorePeer({ rttMs: 10, lastSeenMs: 120_000 }) < scorePeer({ rttMs: 10, lastSeenMs: 0 }));
});

test('neighbour selection respects the degree limit and spreads buckets', () => {
  const candidates = Array.from({ length: 10 }, (_, i) => ({ id: `peer-${i}`, score: 1 - i / 20, connected: true }));
  const { kept, dropped } = selectNeighbors(candidates, 3);
  assert.equal(kept.length, 3);
  assert.equal(dropped.length, 7);
  const weak = [{ id: 'weak', score: 0.2 }];
  const decision = shouldAcceptIncoming(weak, { id: 'new', score: 0.9 }, 1);
  assert.equal(decision.accept, true);
  assert.equal(decision.evict, 'weak');
  assert.equal(shouldAcceptIncoming([{ id: 'strong', score: 0.9 }], { id: 'new', score: 0.92 }, 1).accept, false);
  const summary = meshSummary(kept, 3);
  assert.equal(summary.degree, 3);
  assert.equal(summary.saturation, 1);
});

/* ------------------------------------------------------------------ eco */

test('eco profiles tune measurable resources only', () => {
  assert.deepEqual(MODE_IDS, ['eco', 'balanced', 'performance']);
  assert.ok(ECO_MODES.eco.maxDegree < ECO_MODES.performance.maxDegree);
  assert.ok(ECO_MODES.eco.chunkSize < ECO_MODES.performance.chunkSize);
  assert.equal(profileFor('unknown').id, 'balanced');
  assert.equal(nextMode('eco'), 'balanced');
  assert.equal(nextMode('performance'), 'eco');
});

/* ---------------------------------------------------------------- frame */

test('binary chunk frames round-trip header and body', () => {
  const body = new Uint8Array([9, 8, 7, 6, 5]);
  const header = { archiveId: 'a'.repeat(64), index: 3, hash: 'b'.repeat(64), size: body.length };
  const frame = decodeFrame(encodeFrame(FRAME_CHUNK, header, body));
  assert.equal(frame.type, FRAME_CHUNK);
  assert.deepEqual(frame.header, header);
  assert.deepEqual([...frame.body], [...body]);
  assert.equal(decodeFrame(new Uint8Array([0, 0, 0])), null);
  assert.equal(decodeFrame(new Uint8Array(20)), null);
});

/* --------------------------------------------------------------- invites */

test('invite payload compresses and decodes', async () => {
  const payload = { kind: 'offer', room: 'MUSEE1', peer: 'abc', sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n'.repeat(20) } };
  const encoded = await encodeInvite(payload);
  assert.match(encoded, /^C4[zr]\./);
  assert.deepEqual(await decodeInvite(encoded), payload);
  assert.ok(encoded.length < JSON.stringify(payload).length + 10);
  await assert.rejects(() => decodeInvite('nope'));
});

test('QR fragments reassemble in any order and reject incomplete sets', () => {
  const encoded = 'C4z.' + 'a'.repeat(2500);
  const fragments = fragmentInvite(encoded, 800);
  assert.equal(fragments.length, 4);
  const parsed = fragments.map(parseFragment);
  assert.deepEqual(parsed.map((p) => p.index), [1, 2, 3, 4]);
  const map = new Map();
  map.set(3, parsed[2]);
  map.set(1, parsed[0]);
  assert.equal(joinFragments(map).complete, false);
  map.set(2, parsed[1]);
  map.set(4, parsed[3]);
  const joined = joinFragments(map);
  assert.equal(joined.complete, true);
  assert.equal(joined.encoded, encoded);
  assert.equal(parseFragment('garbage'), null);
});

test('salon : code à 6 chiffres, lecture des QR, essaim tracker', async () => {
  const { randomRoomCode, formatCode, parseScanned } = await import('../public/js/ui/join.js');
  const { swarmIdFor } = await import('../public/js/net/tracker.js');
  for (let i = 0; i < 50; i += 1) assert.match(randomRoomCode(), /^[1-9]\d{5}$/);
  assert.equal(formatCode('482913'), '482 913');
  assert.deepEqual(parseScanned('482913'), { kind: 'code', code: '482913' });
  assert.deepEqual(parseScanned('https://common.pages.dev/#/salon?code=482913'), { kind: 'code', code: '482913' });
  assert.equal(parseScanned('C4z.abc').kind, 'offer');
  assert.equal(parseScanned('https://example.com/'), null);
  assert.equal(parseScanned('bonjour'), null);
  const a = await swarmIdFor('482913');
  assert.equal(a.length, 20);
  assert.equal(a, await swarmIdFor('482913'));
  assert.notEqual(a, await swarmIdFor('482914'));
});
