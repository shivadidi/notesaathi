// Keeps a copy of the app so it opens without internet. The network copy is used first, so updates arrive at once.
const CACHE = 'sunlikh-7';
const FILES = ['./', 'privacy.html', 'style.css', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png',
  ...['app', 'audio-worklet', 'config', 'docx', 'gemini', 'import', 'live', 'markdown', 'notes', 'store'].map((f) => `js/${f}.js`)];

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE)
  .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
  .then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((keys) => Promise.all(keys.filter((k) => /^(sunlikh|ai-notes)-\d+$/.test(k) && k !== CACHE).map((k) => caches.delete(k))))
  .then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((res) => {
    if (res.ok) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy))); }
    return res;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});
