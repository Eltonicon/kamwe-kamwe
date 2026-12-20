// Lets the apps open quickly and show the app screens without a connection.
// Orders and other live data always come from the backend and are never stored here.
const CACHE = 'kamwe-v2';
const FILES = ['./', 'index.html', 'admin.html', 'styles.css', 'app.js', 'api.js', 'admin.js', 'pwa.js', 'config.js',
  'manifest.webmanifest', 'manifest-admin.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png',
  'icons/admin-192.png', 'icons/admin-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.allSettled(FILES.map(f => c.add(f)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;   // backend and fonts go straight to the network
  e.respondWith(
    fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(hit => hit || caches.match(req.mode === 'navigate' && url.pathname.endsWith('admin.html') ? 'admin.html' : 'index.html')))
  );
});
