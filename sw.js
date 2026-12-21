/**
 * Trading Playbook v2 - Lightweight Offline App Shell Service Worker
 * - Network-first for HTML navigations (offline fallback to cached index.html)
 * - Stale-while-revalidate for same-origin static assets (JS/CSS/Icons)
 * - Never intercepts Firebase RTDB or cross-origin API requests
 */

const CACHE_NAME = 'trading-playbook-v2.0.1';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/main.js',
  './js/state.js',
  './js/db.js',
  './js/sync.js',
  './js/image.js',
  './js/ui/dom.js',
  './js/ui/icons.js',
  './js/ui/modal.js',
  './js/ui/settingsModal.js',
  './js/views/listView.js',
  './js/views/detailView.js',
  './js/views/editorView.js',
  './js/views/lightbox.js',
  './icons/icon.svg',
  './icons/favicon.png',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith('trading-playbook-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Skip cross-origin calls (Firebase RTDB, Google Fonts CDN, etc.)
  if (url.origin !== self.location.origin) return;

  // Network-first for HTML navigations
  if (req.mode === 'navigate' || url.pathname.endsWith('.html')) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
    );
    return;
  }

  // Stale-while-revalidate for static local assets
  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);

      return cached || fetchPromise;
    })
  );
});

