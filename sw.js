// Номер должен совпадать с версией, показанной внизу экрана «Настройки».
const CACHE_NAME = 'church-shop-pwa-v1.1.0';
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
];

// Icons are cached opportunistically so replacing SVG icons with PNG files later
// does not break service worker installation when the old files disappear.
const OPTIONAL_ICON_URLS = [
  './icon-192.svg',
  './icon-512.svg',
  './icon-192.png',
  './icon-512.png',
];

function cacheOptionalUrl(cache, url) {
  return fetch(url)
    .then((response) => {
      if (!response.ok) return null;
      return cache.put(url, response);
    })
    .catch(() => null);
}

self.addEventListener('install', (event) => {
  if (self.location.protocol === 'file:') return;

  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS)
        .then(() => Promise.all(OPTIONAL_ICON_URLS.map((url) => cacheOptionalUrl(cache, url)))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  if (self.location.protocol === 'file:') return;

  event.waitUntil(
    caches.keys()
      .then((cacheNames) => Promise.all(
        cacheNames
          .filter((cacheName) => cacheName.startsWith('church-shop-pwa-') && cacheName !== CACHE_NAME)
          .map((cacheName) => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (self.location.protocol === 'file:' || event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;

  if (event.request.mode === 'navigate') {
    // Update the offline document only with a successful response for this app.
    if (![scope.pathname, scope.pathname + 'index.html'].includes(url.pathname)) return;
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(event.request, { cache: 'no-cache' });
        if (response.ok && response.headers.get('content-type')?.includes('text/html')) {
          try { await cache.put('./index.html', response.clone()); }
          catch (error) { console.warn('Offline cache update failed', error); }
        }
        if (response.ok) return response;
        return (await cache.match('./index.html')) || response;
      } catch (error) {
        const cached = await cache.match('./index.html');
        if (cached) return cached;
        throw error;
      }
    })());
    return;
  }

  event.respondWith(caches.open(CACHE_NAME).then(async cache =>
    (await cache.match(event.request)) || fetch(event.request)
  ));
});
