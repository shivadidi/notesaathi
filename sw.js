// Keeps a copy of the app so it opens without internet. Updates wait for user confirmation while the app is open.
const CACHE = 'notesaathi-28';
const FILES = ['./', 'privacy.html', 'terms.html', 'style.css', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png',
  ...['app', 'audio-worklet', 'config', 'demo', 'docx', 'extension', 'float', 'gemini', 'icons', 'import', 'interpret', 'interpreter', 'live', 'markdown', 'notes', 'soniox', 'store'].map((f) => `js/${f}.js`)];

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE)
  .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
  ));
self.addEventListener('message', (e) => { if (e.data === 'SKIP_WAITING') self.skipWaiting(); });
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  // Also removes copies kept by the app's earlier names (SunLikh, AI Notes), so no old code lingers.
  .then((keys) => Promise.all(keys.filter((k) => /^(sunlikh|ai-notes|notesaathi)-\d+$/.test(k) && k !== CACHE).map((k) => caches.delete(k))))
  .then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((res) => {
    if (res.ok) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy))); }
    return res;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});
