const CACHE = 'v3-1';
const FILES = ['./', 'index.html', 'app.css', 'logic.js', 'app.js', 'manifest.json', 'icon.png', 'archivo.woff'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))));
// Opens from the cache at once, then fetches a fresh copy for next time, so updates arrive by themselves.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  const fresh = caches.open(CACHE).then(c => fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }));
  e.waitUntil(fresh.catch(() => {}));
  e.respondWith(caches.match(e.request).then(hit => hit || fresh));
});
