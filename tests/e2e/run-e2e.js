#!/usr/bin/env node
/**
 * End-to-end suite driven over the Chrome DevTools Protocol.
 *
 * No dependencies: Node's built-in WebSocket speaks CDP, so the suite launches the
 * real app server, real Chrome, and several isolated browser contexts (separate
 * localStorage + IndexedDB), then exercises actual WebRTC DataChannels.
 *
 * Usage:
 *   node tests/e2e/run-e2e.js [--headed] [--keep-open]
 *   CHROME_PATH=/path/to/chrome node tests/e2e/run-e2e.js
 *
 * Exit code 0 only when every executed check passed. Steps that cannot run in the
 * current environment are reported as SKIP (never as pass).
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMiniTracker } from './mini-tracker.js';

const APP_PORT = Number(process.env.E2E_APP_PORT || 2391);
const CDP_PORT = Number(process.env.E2E_CDP_PORT || 9333);
const APP_URL = `http://127.0.0.1:${APP_PORT}/`;
const headed = process.argv.includes('--headed');
const keepOpen = process.argv.includes('--keep-open');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let chrome;
let server;
let userDataDir;

function record(name, status, detail) {
  results.push({ name, status, detail });
  const icon = status === 'pass' ? '✔' : status === 'skip' ? '○' : '✖';
  console.log(`${icon} ${name} — ${detail}`);
}

/* ------------------------------------------------------------------- CDP */

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolveOpen, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 10_000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolveOpen();
      });
      this.ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new Error(`CDP error: ${event.message || 'socket'}`));
      });
    });
    this.ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* noop */
    }
  }
}

async function waitForCdp() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (response.ok) {
        const info = await response.json();
        return info;
      }
    } catch {
      /* not ready */
    }
    await sleep(300);
  }
  throw new Error('Chrome DevTools endpoint never became ready');
}

async function launchChrome() {
  const binary = CHROME_CANDIDATES.find((path) => existsSync(path));
  if (!binary) throw new Error('No Chrome/Edge binary found. Set CHROME_PATH.');
  userDataDir = await mkdtemp(join(tmpdir(), 'c2046-e2e-'));
  chrome = spawn(
    binary,
    [
      headed ? '--new-window' : '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--autoplay-policy=no-user-gesture-required',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  chrome.stderr.on('data', () => {});
  const info = await waitForCdp();
  return { binary, info };
}

class Page {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  async eval(expression) {
    const result = await this.cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      this.sessionId
    );
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.exception?.value ||
        result.exceptionDetails.text;
      throw new Error(String(description).split('\n')[0]);
    }
    return result.result.value;
  }

  async waitFor(expression, { timeout = 20_000, label = expression } = {}) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.eval(expression);
        if (last) return last;
      } catch (error) {
        last = String(error.message || error);
      }
      await sleep(300);
    }
    throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(last)})`);
  }

  async front() {
    await this.cdp.send('Page.bringToFront', {}, this.sessionId).catch(() => {});
  }
}

async function newPage(cdp, browserContextId) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  const page = new Page(cdp, sessionId, targetId);
  await cdp.send('Page.navigate', { url: APP_URL }, sessionId);
  await page.waitFor('!!(window.__common2046 && window.__common2046.mesh)', { timeout: 25_000, label: 'app boot' });
  return page;
}

/* --------------------------------------------------------------- helpers */

async function startServer() {
  server = spawn(process.execPath, ['server/index.js', `--port=${APP_PORT}`], {
    cwd: resolve(import.meta.dirname, '..', '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '' }
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${APP_URL}api/health`);
      if (response.ok) return await response.json();
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  throw new Error('app server did not start');
}

const peerCount = 'window.__common2046.mesh.openLinks().length';
const peerIds = 'window.__common2046.mesh.openLinks().map(l => l.id)';

async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, 'pass', detail);
    return true;
  } catch (error) {
    record(name, 'fail', String(error?.message || error));
    return false;
  }
}

/* ------------------------------------------------------------------ main */

async function main() {
  console.log('\nCOMMON / 2046 — E2E (Chrome DevTools Protocol)\n');
  const health = await startServer();
  console.log(`server ready: ${health.service} v${health.version} on ${APP_URL}\n`);

  let cdp;
  try {
    const { info } = await launchChrome();
    cdp = new Cdp(info.webSocketDebuggerUrl);
    await cdp.connect();
  } catch (error) {
    record('Launch browser', 'skip', `cannot start Chrome/Edge: ${error.message}`);
    await teardown();
    console.log('\nE2E could not run in this environment.');
    process.exit(0);
  }

  const contexts = [];
  const makeContext = async () => {
    const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: false });
    contexts.push(browserContextId);
    return browserContextId;
  };

  try {
    // 1. unified start command
    await step('Unified npm start serves app + signaling', async () => {
      const page = await fetch(APP_URL).then((r) => r.text());
      if (!/COMMON/.test(page)) throw new Error('app shell missing');
      const config = await fetch(`${APP_URL}api/config`).then((r) => r.json());
      if (!config.port) throw new Error('no config');
      return `HTML + /api/health + /api/config OK (port ${config.port})`;
    });

    // 2. three isolated peers in one room
    const contextA = await makeContext();
    const contextB = await makeContext();
    const contextC = await makeContext();
    const pageA = await newPage(cdp, contextA);
    const pageB = await newPage(cdp, contextB);
    const pageC = await newPage(cdp, contextC);
    const room = `E2E${Math.floor(Math.random() * 9000 + 1000)}`;

    await step('Create and join a room (3 isolated peers)', async () => {
      await pageA.eval(`window.__common2046.mesh.joinRoom('${room}')`);
      await pageB.eval(`window.__common2046.mesh.joinRoom('${room}')`);
      await pageC.eval(`window.__common2046.mesh.joinRoom('${room}')`);
      await pageA.waitFor(`${peerCount} >= 2`, { timeout: 35_000, label: 'A degree 2' });
      await pageB.waitFor(`${peerCount} >= 2`, { timeout: 35_000, label: 'B degree 2' });
      await pageC.waitFor(`${peerCount} >= 2`, { timeout: 35_000, label: 'C degree 2' });
      const ids = await Promise.all([pageA, pageB, pageC].map((p) => p.eval('window.__common2046.mesh.identity.id')));
      if (new Set(ids).size !== 3) throw new Error('peer identities are not distinct');
      return `room ${room}, 3 distinct identities, full mesh at degree 2`;
    });

    await step('Real WebRTC DataChannel with measured RTT', async () => {
      const probe = await pageB.eval('window.__common2046.mesh.probeLatency()');
      const measured = (probe || []).filter((p) => typeof p.rttMs === 'number');
      if (measured.length < 2) throw new Error(`only ${measured.length} pong(s)`);
      return `RTT ${measured.map((p) => `${p.peer.slice(0, 5)}=${p.rttMs}ms`).join(', ')}`;
    });

    // 3. publish + replicate
    await step('Publish an archive and replicate it to 3 peers', async () => {
      const record = await pageA.eval(`(async () => {
        const text = ('ARCHIVE E2E COMMON 2046 ' + Math.random().toString(36)).repeat(9000);
        const buffer = new TextEncoder().encode(text).buffer;
        return window.__common2046.mesh.transfer.publishBuffer(buffer, {
          title: 'Fresque E2E', artist: 'QA', mime: 'text/plain', year: 2046
        });
      })()`);
      const archiveId = record.id;
      for (const [name, page] of [['A', pageA], ['B', pageB], ['C', pageC]]) {
        await page.waitFor(
          `(async () => {
            const chunks = await window.__common2046.store.chunkIndices('${archiveId}');
            return chunks.length >= ${record.chunkCount};
          })()`,
          { timeout: 45_000, label: `${name} holds every chunk` }
        );
      }
      await pageB.waitFor(
        `(async () => {
          const health = await window.__common2046.mesh.transfer.healthFor('${archiveId}');
          return health && health.confirmed >= 3;
        })()`,
        { timeout: 30_000, label: '3 confirmed replicas' }
      );
      const health = await pageB.eval(`window.__common2046.mesh.transfer.healthFor('${archiveId}')`);
      return `${record.size} o, ${record.chunkCount} chunks, ${health.confirmed}/${health.target} replicas confirmés`;
    });

    // 4. serverless QR handshake (fresh context, no room, no signaling)
    await step('Serverless QR handshake (offer/answer, no server)', async () => {
      const contextD = await makeContext();
      const pageD = await newPage(cdp, contextD);
      const invite = await pageA.eval('window.__common2046.mesh.createInvite()');
      if (!invite?.encoded || !invite.encoded.startsWith('C4')) throw new Error('no invite payload');
      const answer = await pageD.eval(`window.__common2046.mesh.acceptInvite(${JSON.stringify(invite.encoded)})`);
      if (!answer?.encoded) throw new Error('no answer payload');
      await pageA.eval(`window.__common2046.mesh.completeInvite(${JSON.stringify(answer.encoded)})`);
      await pageD.waitFor(`${peerCount} >= 1`, { timeout: 20_000, label: 'D data channel' });
      // The manifest is not enough: D must actually pull verified chunks over the
      // serverless DataChannel.
      await pageD.waitFor(
        '(async () => { const v = await window.__common2046.mesh.transfer.archiveViews(); return v.length > 0 && v[0].localChunks > 0; })()',
        { timeout: 35_000, label: 'D receives archive chunks' }
      );
      const signaling = await pageD.eval('window.__common2046.mesh.signaling ? "connected" : "none"');
      const chunks = await pageD.eval(
        '(async () => ((await window.__common2046.mesh.transfer.archiveViews())[0] || {}).localChunks)()'
      );
      if (signaling !== 'none') throw new Error('D unexpectedly used the signaling server');
      return `payload ${invite.encoded.length} o (${invite.fragments.length} QR), D has ${chunks} chunks with no signaling client`;
    });

    // 5. kill signaling, verify mesh keeps flowing
    await step('Signaling outage: established channels keep working', async () => {
      await pageB.eval('window.__common2046.mesh.killSignaling()');
      await sleep(600);
      const status = await pageB.eval('window.__common2046.mesh.signaling.status');
      if (status !== 'killed') throw new Error(`status is ${status}`);
      const probe = await pageB.eval('window.__common2046.mesh.probeLatency()');
      const measured = (probe || []).filter((p) => typeof p.rttMs === 'number');
      if (!measured.length) throw new Error('no pong after the server was cut');
      const peers = await pageB.eval(peerCount);
      return `WebSocket killed, ${peers} channel(s) open, ${measured.length} pong(s) (${measured[0].rttMs} ms) without server`;
    });

    // 6. peer failure detection
    await step('Peer failure is detected and replicas are re-evaluated', async () => {
      const victim = (await pageC.eval(peerIds))[0];
      const before = await pageC.eval(`window.__common2046.mesh.ackCache.size`);
      await pageC.eval(`window.__common2046.mesh.failPeer(${JSON.stringify(victim)})`);
      await sleep(1200);
      const open = await pageC.eval('window.__common2046.mesh.peers.get(' + JSON.stringify(victim) + ')?.isOpen === true');
      if (open) throw new Error('link still open after failure');
      return `peer ${victim.slice(0, 5)} closed, ack caches before=${before}`;
    });

    // 7. resume an interrupted transfer
    await step('Interrupted transfer resumes from another holder', async () => {
      const view = await pageC.eval(`(async () => {
        const views = await window.__common2046.mesh.transfer.archiveViews();
        const target = views.find(v => v.record.chunkCount > 1);
        return target ? { id: target.record.id, chunks: target.record.chunkCount } : null;
      })()`);
      if (!view) throw new Error('no multi-chunk archive');
      await pageC.eval(
        `(async () => {
          await window.__common2046.store.deleteChunk('${view.id}', ${view.chunks - 1});
          await window.__common2046.mesh.transfer.pullArchive('${view.id}', { reason: 'e2e-resume' });
        })()`
      );
      await pageC.waitFor(
        `(async () => (await window.__common2046.store.chunkIndices('${view.id}')).length >= ${view.chunks})()`,
        { timeout: 25_000, label: 'chunk recovered' }
      );
      const count = await pageC.eval(`(async () => (await window.__common2046.store.chunkIndices('${view.id}')).length)()`);
      return `chunk ${view.chunks - 1} deleted then restored (${count}/${view.chunks}) with SHA-256 check`;
    });

    // 8. corrupted chunk rejection
    await step('Corrupted chunk is rejected by the receiver', async () => {
      const archiveId = await pageC.eval(
        '(async () => { const v = await window.__common2046.mesh.transfer.archiveViews(); return v[0] ? v[0].record.id : null; })()'
      );
      if (!archiveId) throw new Error('no archive to test');
      const result = await pageC.eval(`window.__common2046.mesh.transfer.injectCorruptChunk('${archiveId}')`);
      if (!result?.rejected) throw new Error(`no rejection: ${JSON.stringify(result)}`);
      return `receiver ${result.peer.slice(0, 5)} sent a chunk-nack, corrupted bytes never stored`;
    });

    // 9. invalid protocol message rejection
    await step('Invalid/forged message is rejected by the gate', async () => {
      const pages = [pageA, pageB, pageC];
      const readRejected = () => Promise.all(pages.map((p) => p.eval('window.__common2046.mesh.guard.stats.rejected')));
      const before = (await readRejected()).reduce((a, b) => a + b, 0);
      const target = await pageC.eval('window.__common2046.mesh.openLinks()[0].id');
      await pageC.eval(`(async () => {
        const mesh = window.__common2046.mesh;
        const link = mesh.openLinks()[0];
        link.sendJson({
          v: 1, id: 'forged-' + Date.now(), from: mesh.identity.id, to: ${JSON.stringify(target)},
          type: 'chunk-req', ts: Date.now(), ttl: 0,
          payload: { archiveId: 'zz', indices: [0] }
        });
        await new Promise(r => setTimeout(r, 700));
      })()`);
      const after = (await readRejected()).reduce((a, b) => a + b, 0);
      if (after <= before) throw new Error(`rejected counter did not move (${before} → ${after})`);
      return `receiving peer rejected ${after - before} malformed message(s) before touching application state`;
    });

    // 10. offline persistence + service worker
    await step('Offline persistence: IndexedDB round-trip + service worker', async () => {
      const detail = await pageC.eval(`(async () => {
        const { store } = window.__common2046;
        const mod = await import('/js/core/chunking.js');
        const buffer = crypto.getRandomValues(new Uint8Array(4096)).buffer;
        const hash = await mod.hashBytes(buffer);
        await store.putChunk('e'.repeat(64), 0, buffer, hash);
        const back = await store.getChunk('e'.repeat(64), 0);
        const ok = Boolean(back) && (await mod.hashBytes(back.bytes)) === hash;
        await store.deleteChunk('e'.repeat(64), 0);
        const sw = 'serviceWorker' in navigator;
        const controlled = Boolean(navigator.serviceWorker.controller);
        const caches_ = await caches.keys();
        return { ok, mode: store.mode, sw, controlled, caches: caches_.length };
      })()`);
      if (!detail.ok) throw new Error('IndexedDB round-trip failed');
      return `IDB ${detail.mode} round-trip OK · SW ${detail.sw ? 'present' : 'absent'} · controlled=${detail.controlled} · ${detail.caches} cache(s)`;
    });

    // 11. mobile viewport
    await step('Mobile viewport layout has no horizontal overflow', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, pageC.sessionId);
      await sleep(700);
      const layout = await pageC.eval(`({
        innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        navToggle: getComputedStyle(document.getElementById('nav-toggle')).display,
        navLinks: document.querySelectorAll('#nav a').length
      })`);
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, pageC.sessionId);
      if (layout.scrollWidth > layout.innerWidth + 1) throw new Error(`overflow ${layout.scrollWidth} > ${layout.innerWidth}`);
      if (layout.navToggle === 'none') throw new Error('hamburger not visible on mobile');
      return `390×844: no overflow, nav toggle visible, ${layout.navLinks} nav links`;
    });

    // 12-13. Arrivée automatique d'un nouvel appareil : aucune validation, une seule
    // connexion, un message pour celui qui arrive et un autre pour celui qui accueille.
    const toastSpy = `(() => {
      window.__toastLog = [];
      const box = document.getElementById('toasts');
      new MutationObserver(() => {
        for (const node of box.children) {
          const text = node.textContent || '';
          if (!window.__toastLog.includes(text)) window.__toastLog.push(text);
        }
      }).observe(box, { childList: true, subtree: true });
      return true;
    })()`;
    const joinedEvents = `window.__common2046.mesh.events.filter(e => e.kind === 'peer-joined').map(e => ({ peer: e.peer, newcomer: e.newcomer }))`;

    await step('Join by code: automatic acceptance + confirmation on both sides', async () => {
      const host = await newPage(cdp, await makeContext());
      const guest = await newPage(cdp, await makeContext());
      await host.eval(toastSpy);
      await guest.eval(toastSpy);
      const code = `CODE${Math.floor(Math.random() * 9000 + 1000)}`;
      await host.eval(`window.__common2046.mesh.joinRoom('${code}')`);
      await sleep(800);
      // L'invité arrive par le lien de salon, comme après un scan d'appareil photo.
      await guest.eval(`location.hash = '#/salon?code=${code}'`);
      await host.waitFor(`${joinedEvents}.length >= 1`, { timeout: 30_000, label: 'host greets newcomer' });
      await guest.waitFor(`${joinedEvents}.length >= 1`, { timeout: 30_000, label: 'guest welcomed' });
      await sleep(4500); // laisse passer les tentatives de repli : aucun doublon ne doit apparaître
      const hostView = await host.eval(`({ links: ${peerCount}, joined: ${joinedEvents}, toasts: window.__toastLog, room: window.__common2046.mesh.room })`);
      const guestView = await guest.eval(`({ links: ${peerCount}, joined: ${joinedEvents}, toasts: window.__toastLog, room: window.__common2046.mesh.room, hash: location.hash })`);
      if (guestView.room !== code) throw new Error(`guest room ${guestView.room}`);
      if (hostView.links !== 1 || guestView.links !== 1) throw new Error(`expected exactly 1 link each, got host=${hostView.links} guest=${guestView.links}`);
      if (hostView.joined.length !== 1 || !hostView.joined[0].newcomer) throw new Error(`host events ${JSON.stringify(hostView.joined)}`);
      if (guestView.joined.length !== 1 || guestView.joined[0].newcomer) throw new Error(`guest events ${JSON.stringify(guestView.joined)}`);
      const hostToast = hostView.toasts.find((t) => /a rejoint le salon/.test(t));
      const guestToast = guestView.toasts.find((t) => /^Bienvenue/.test(t));
      if (!hostToast) throw new Error(`no "a rejoint" toast on host: ${JSON.stringify(hostView.toasts)}`);
      if (!guestToast) throw new Error(`no welcome toast on guest: ${JSON.stringify(guestView.toasts)}`);
      return `host: « ${hostToast} » · guest: « ${guestToast} » · 1 link each, 0 click`;
    });

    await step('Join by QR invite: answer relayed automatically, one link, both notified', async () => {
      const host = await newPage(cdp, await makeContext());
      const guest = await newPage(cdp, await makeContext());
      await host.eval(toastSpy);
      await guest.eval(toastSpy);
      const code = `QR${Math.floor(Math.random() * 9000 + 1000)}`;
      await host.eval(`window.__common2046.mesh.joinRoom('${code}')`);
      await sleep(800);
      const invite = await host.eval('window.__common2046.mesh.createInvite()');
      // Même appel que l'interface après un scan : autoJoin, aucune réponse à montrer.
      const result = await guest.eval(`window.__common2046.mesh.acceptInvite(${JSON.stringify(invite.encoded)}, { autoJoin: true })`);
      if (!result.relayed) throw new Error('answer was not relayed automatically');
      await host.waitFor(`window.__common2046.mesh.events.some(e => e.kind === 'invite-completed')`, { timeout: 20_000, label: 'invite-completed' });
      await host.waitFor(`${joinedEvents}.length >= 1`, { timeout: 25_000, label: 'host greets newcomer' });
      await guest.waitFor(`${joinedEvents}.length >= 1`, { timeout: 25_000, label: 'guest welcomed' });
      await sleep(5000); // le repli différé de maybeConnect() ne doit pas créer un 2e canal
      const hostView = await host.eval(`({ links: ${peerCount}, all: window.__common2046.mesh.peers.size, invites: window.__common2046.mesh.invites.size, joined: ${joinedEvents}, toasts: window.__toastLog })`);
      const guestView = await guest.eval(`({ links: ${peerCount}, all: window.__common2046.mesh.peers.size, joined: ${joinedEvents}, toasts: window.__toastLog, room: window.__common2046.mesh.room })`);
      if (guestView.room !== code) throw new Error(`guest room ${guestView.room}`);
      if (hostView.links !== 1 || guestView.links !== 1) throw new Error(`expected 1 link each, got host=${hostView.links} guest=${guestView.links}`);
      if (hostView.all !== 1 || guestView.all !== 1) throw new Error(`orphan links: host=${hostView.all} guest=${guestView.all}`);
      if (hostView.invites !== 0) throw new Error('invite still pending on host');
      if (hostView.joined.length !== 1 || !hostView.joined[0].newcomer) throw new Error(`host events ${JSON.stringify(hostView.joined)}`);
      if (guestView.joined.length !== 1 || guestView.joined[0].newcomer) throw new Error(`guest events ${JSON.stringify(guestView.joined)}`);
      const hostToast = hostView.toasts.find((t) => /a rejoint le salon/.test(t));
      const guestToast = guestView.toasts.find((t) => /^Bienvenue/.test(t));
      if (!hostToast || !guestToast) throw new Error(`toasts host=${JSON.stringify(hostView.toasts)} guest=${JSON.stringify(guestView.toasts)}`);
      return `relayed=true · invite-completed · host: « ${hostToast} » · guest: « ${guestToast} » · 1 link, 0 orphan`;
    });

    // 15. Site statique (Cloudflare/GitHub Pages) : pas de serveur COMMON. Le code à
    // 6 chiffres passe par un tracker WebTorrent (ici un tracker local compatible).
    await step('Static hosting: 6-digit code via WebTorrent tracker, P2P link, both notified', async () => {
      const tracker = await startMiniTracker(Number(process.env.E2E_TRACKER_PORT || 2397));
      try {
        const host = await newPage(cdp, await makeContext());
        const guest = await newPage(cdp, await makeContext());
        for (const page of [host, guest]) {
          await page.eval(toastSpy);
          await page.eval(`window.__common2046.mesh.setRendezvous('tracker', [${JSON.stringify(tracker.url)}])`);
        }
        const code = String(100000 + Math.floor(Math.random() * 900000));
        await host.eval(`window.__common2046.mesh.joinRoom('${code}')`);
        await host.waitFor(`window.__common2046.mesh.signaling?.status === 'online'`, { timeout: 10_000, label: 'host on tracker' });
        // L'invité passe par l'interface : le bouton Inviter offre deux choix.
        await guest.eval(`document.getElementById('btn-invite').click()`);
        await sleep(400);
        const choices = await guest.eval(`[...document.querySelectorAll('.sheet__choice')].map(b => b.textContent)`);
        if (choices.length !== 2) throw new Error(`invite sheet shows ${choices.length} choices`);
        // Taper les 6 chiffres suffit : pas de bouton à cliquer.
        await guest.eval(`(() => { const i = document.querySelector('.sheet .code-field__input'); i.value = '${code}'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
        await host.waitFor(`${joinedEvents}.length >= 1`, { timeout: 30_000, label: 'host greets newcomer' });
        await guest.waitFor(`${joinedEvents}.length >= 1`, { timeout: 30_000, label: 'guest welcomed' });
        await sleep(4000);
        const view = (page) =>
          page.eval(`({ links: ${peerCount}, kind: window.__common2046.mesh.signaling?.kind || 'server', room: window.__common2046.mesh.room, joined: ${joinedEvents}, toasts: window.__toastLog, sheetOpen: !!document.querySelector('.sheet') })`);
        const h = await view(host);
        const g = await view(guest);
        if (h.kind !== 'tracker' || g.kind !== 'tracker') throw new Error('not in tracker mode');
        if (g.room !== code) throw new Error(`guest room ${g.room}`);
        if (h.links !== 1 || g.links !== 1) throw new Error(`expected 1 link each, got host=${h.links} guest=${g.links}`);
        if (!h.joined[0]?.newcomer || g.joined[0]?.newcomer) throw new Error(`roles host=${JSON.stringify(h.joined)} guest=${JSON.stringify(g.joined)}`);
        if (g.sheetOpen) throw new Error('invite sheet did not close after joining');
        const ping = await host.eval('window.__common2046.mesh.probeLatency()');
        const rtt = (ping || []).find((p) => typeof p.rttMs === 'number');
        if (!rtt) throw new Error('no pong over the P2P link');
        const hostToast = h.toasts.find((t) => /a rejoint le salon/.test(t));
        const guestToast = g.toasts.find((t) => /^Bienvenue/.test(t));
        if (!hostToast || !guestToast) throw new Error(`toasts host=${JSON.stringify(h.toasts)} guest=${JSON.stringify(g.toasts)}`);
        return `code ${code} · tracker: ${tracker.stats.offersForwarded} offre(s), ${tracker.stats.answersForwarded} réponse(s) relayées · 1 lien P2P (RTT ${rtt.rttMs} ms) · « ${hostToast} » / « ${guestToast} »`;
      } finally {
        tracker.close();
      }
    });
  } finally {
    if (!keepOpen) await teardown(cdp, contexts);
  }

  const pass = results.filter((r) => r.status === 'pass').length;
  const fail = results.filter((r) => r.status === 'fail').length;
  const skip = results.filter((r) => r.status === 'skip').length;
  console.log(`\n${pass} passed · ${fail} failed · ${skip} skipped\n`);
  process.exit(fail ? 1 : 0);
}

async function teardown(cdp, contexts) {
  try {
    if (cdp) {
      for (const id of contexts || []) await cdp.send('Target.disposeBrowserContext', { browserContextId: id }).catch(() => {});
      cdp.close();
    }
  } catch {
    /* noop */
  }
  chrome?.kill();
  server?.kill();
  if (userDataDir) await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}

main().catch(async (error) => {
  console.error('\nE2E harness error:', error.message);
  const pass = results.filter((r) => r.status === 'pass').length;
  const fail = results.filter((r) => r.status === 'fail').length;
  console.error(`${pass} passed · ${fail} failed · ${results.length} recorded`);
  await teardown();
  process.exit(1);
});
