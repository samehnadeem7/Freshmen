// VNIT Freshmen Guide service worker: makes the guide installable and readable offline.
// Pages: network first (always fresh when online), cached copy when offline.
// Scripts, styles, icons and fonts: served from cache and refreshed in the background.
// Supabase (reviews, posts, admin) is never cached: those always need the internet.
const CACHE = 'vnit-guide-v1';
const CORE = ['./', 'index.html', 'salah.html', 'wudhu-ghusl.html', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-48.png'];
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith('vnit-guide-') && key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// The page sends the files it loaded, so the first visit is enough to work offline later.
self.addEventListener('message', event => {
  if (event.data?.type !== 'cache-urls' || !Array.isArray(event.data.urls)) return;
  event.waitUntil(caches.open(CACHE).then(cache => Promise.all(event.data.urls
    .filter(cacheable)
    .map(url => cache.match(url).then(hit => hit || fetch(url, { mode: sameOrigin(url) ? 'same-origin' : 'cors' })
      .then(response => { if (response.ok) return cache.put(url, response); })
      .catch(() => {}))))));
});

function sameOrigin(url) { return new URL(url, self.location.href).origin === self.location.origin; }
function cacheable(url) {
  const u = new URL(url, self.location.href);
  return (u.origin === self.location.origin && !u.pathname.endsWith('sw.js')) || FONT_HOSTS.includes(u.hostname);
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!cacheable(url.href)) return; // Supabase and other sites go straight to the network.

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) { const copy = response.clone(); caches.open(CACHE).then(cache => cache.put(request, copy)); }
          return response;
        })
        .catch(() => caches.match(request, { ignoreSearch: true })
          .then(hit => hit || caches.match('index.html')))
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE).then(cache => cache.match(request).then(hit => {
      const refresh = fetch(request)
        .then(response => { if (response.ok || response.type === 'opaque') cache.put(request, response.clone()); return response; })
        .catch(() => hit);
      return hit || refresh;
    }))
  );
});
