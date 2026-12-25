const CACHE_NAME = 'exhibition-leadpro-v39';
const ASSETS = ['/app', '/css/theme.css', '/css/app.css', '/js/boot.js', '/js/unsaved.js', '/js/save-state.js', '/js/app.js', '/js/scan-prep.js', '/manifest.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || event.request.url.includes('/api/')) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
