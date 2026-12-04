/* COMMON / 2046 — offline first service worker.
 * Caches the whole application shell. Archives live in IndexedDB, not here.
 */
const VERSION = 'c2046-v4.2.0';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/css/app.css',
  '/css/salon.css',
  '/icons/icon.svg',
  '/icons/icon-maskable.svg',
  '/js/main.js',
  '/js/ui/app.js',
  '/js/ui/dom.js',
  '/js/ui/topology.js',
  '/js/ui/qr.js',
  '/js/ui/join.js',
  '/js/ui/salon.js',
  '/js/ui/views.js',
  '/js/ui/lab.js',
  '/js/ui/impact.js',
  '/impact.json',
  '/js/core/util.js',
  '/js/core/crypto.js',
  '/js/core/protocol.js',
  '/js/core/chunking.js',
  '/js/core/conflict.js',
  '/js/core/replication.js',
  '/js/core/routing.js',
  '/js/core/mesh.js',
  '/js/core/eco.js',
  '/js/net/frame.js',
  '/js/net/signaling.js',
  '/js/net/tracker.js',
  '/js/net/store.js',
  '/js/net/peer.js',
  '/js/net/invite.js',
  '/js/net/mesh.js',
  '/js/net/transfer.js',
  '/vendor/qrcode.js',
  '/vendor/jsQR.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch((error) => console.warn('[sw] precache partial', error))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/ws' || url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(VERSION).then((cache) => cache.put('/index.html', copy)).catch(() => {});
          return response;
        })
        .catch(async () => (await caches.match('/index.html')) || (await caches.match('/')))
    );
    return;
  }

  // Network-first for code so an updated build is picked up immediately;
  // the cached copy still serves the app while offline.
  const isCode = /\.(js|css|html|webmanifest)$/.test(url.pathname) || url.pathname === '/sw.js';
  if (isCode) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => (await caches.match(request)) || Response.error())
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});
