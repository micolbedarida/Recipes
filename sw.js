// Service worker: keeps the app's own files so it opens offline.
// Recipes and photos live in IndexedDB, not here.
//
// IMPORTANT: after changing any app file (including config.js),
// increase VERSION or devices will keep the old copy.
const VERSION = 'v31';
const CACHE = `recipes-shell-${VERSION}`;
const SHELL = [
  './', 'index.html', 'app.js', 'AI_assistant.js', 'sync.js', 'db.js', 'logic.js', 'styles.css',
  'manifest.webmanifest', 'fonts/Lora-Regular.woff2', 'fonts/Lora-OFL.txt', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const fresh = (url) => new Request(url, { cache: 'reload' }); // skip the HTTP cache
    await cache.addAll(SHELL.map(fresh));
    await cache.add(fresh('config.js')).catch(() => {}); // may not exist yet
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('recipes-shell-') && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Google requests are never intercepted or cached.
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return (await cache.match(request, { ignoreSearch: true })) ?? fetch(request);
  })());
});
