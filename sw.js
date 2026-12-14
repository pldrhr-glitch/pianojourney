const CACHE = 'pianojourney-mic-v5';
const FILES = ['./index.html', './microphone.js', './manifest.webmanifest', './icon.png'];
self.addEventListener('install', event => event.waitUntil(
  caches.open(CACHE).then(cache => cache.addAll(FILES)).then(() => self.skipWaiting())
));
self.addEventListener('activate', event => event.waitUntil(
  caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith('pianojourney-') && key !== CACHE)
    .map(key => caches.delete(key))))
    .then(() => self.clients.claim())
));
// Network first. Only app files are cached; profile storage is never touched.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  const known = FILES.some(file => new URL(file, self.registration.scope).pathname === url.pathname);
  if (!known && event.request.mode !== 'navigate') return;
  const key = event.request.mode === 'navigate' ? new URL('./index.html', self.registration.scope).href : event.request;
  event.respondWith(fetch(event.request).then(async response => {
    if (response.ok) {
      try { const cache = await caches.open(CACHE); await cache.put(key, response.clone()); } catch { /* Quota errors must not break online use. */ }
    }
    return response;
  }).catch(async () => (await caches.match(key)) || Response.error()));
});
