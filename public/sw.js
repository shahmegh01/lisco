const CACHE_NAME = 'exhibition-leadpro-v48';
// Everything app.html loads, so the stall app still opens in a hall with no signal.
const ASSETS = [
  '/app', '/manifest.json', '/assets/icon-192.svg',
  '/css/theme.css', '/css/documents.css', '/css/inbox.css', '/css/followups.css', '/css/dropdown.css', '/css/app.css',
  '/vendor/jsqr/jsQR.js',
  '/js/boot.js', '/js/ist.js', '/js/unsaved.js', '/js/save-state.js', '/js/dropdown.js', '/js/icons.js', '/js/scan-prep.js',
  '/js/documents.js', '/js/followups.js', '/js/inbox.js', '/js/app.js',
];
// Addresses that open the stall app (server/index.js serves app.html for all of them).
const STALL_PAGE = /^\/(app(\/[A-Za-z0-9/_-]*)?|sales)$/;

self.addEventListener('install', (event) => {
  // One file that can't be fetched must not leave the others uncached.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => Promise.all(ASSETS.map((a) => cache.add(a).catch(() => {}))))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME && k.startsWith('exhibition-leadpro-')).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// A tapped alert brings LISCO to the front and opens the chat it is about.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (win) {
      await win.focus();
      if (data.conversationId) win.postMessage({ type: 'lisco-open-conversation', id: data.conversationId });
      return;
    }
    let url = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/app';
    if (data.conversationId && /^\/(app|sales)(\/|$)/.test(url)) url = `/app/chats/${Number(data.conversationId)}`;
    await self.clients.openWindow(url);
  })());
});

// The network first, so people always get the latest; the saved copy only when there is no connection.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  // Every stall app address (/app/new, /app/chats/5 ...) is the same page.
  const key = req.mode === 'navigate' && STALL_PAGE.test(url.pathname) ? '/app'
    : (ASSETS.includes(url.pathname) ? url.pathname : null);
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (key && res.ok && res.type === 'basic' && !res.redirected) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(key, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const saved = (key && await caches.match(key)) || await caches.match(req);
      if (saved) return saved;
      throw err;
    }
  })());
});
