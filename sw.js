// MoneyLine service worker (v1.5.1): precache the app shell fresh from the network (bypassing the browser HTTP cache),
// network-first for page navigations so an online open always gets the latest index.html, cache-first + revalidate for assets.
const VERSION = 'moneyline-v1.5.1';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'manifest.webmanifest?v=1.5.1', 'config.js', 'css/app.css',
  'js/logic.js', 'js/mock.js', 'js/import-csv.js', 'js/cloud.js', 'js/vendor/supabase.js', 'js/app.js',
  'icons/logo-ml2.svg', 'icons/icon-ml2-192.png', 'icons/icon-ml2-512.png', 'icons/icon-ml2-maskable-512.png', 'icons/apple-touch-icon-ml2.png',
  'icons/logo-ml.svg', 'icons/icon-ml-192.png', 'icons/icon-ml-512.png', 'icons/icon-ml-maskable-512.png', 'icons/apple-touch-icon-ml.png',
  'icons/logo-timberline.svg', 'icons/logo-ledger.svg', 'icons/logo-saddle.svg', 'icons/logo-crepe.svg',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
  // versioned URLs referenced by index.html (?v=1.5.1) so the app still loads styled and working offline
  'css/app.css?v=1.5.1', 'config.js?v=1.5.1', 'js/vendor/supabase.js?v=1.5.1', 'js/logic.js?v=1.5.1',
  'js/mock.js?v=1.5.1', 'js/import-csv.js?v=1.5.1', 'js/cloud.js?v=1.5.1', 'js/app.js?v=1.5.1',
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(async u => {
    try {
      // cache: 'reload' skips Safari/GitHub Pages HTTP cache so a new version never precaches stale files.
      const res = await fetch(new Request(u, { cache: 'reload' }));
      if (res && res.ok) await c.put(u, res);
    } catch (err) { /* offline during install: fetched on demand later */ }
  }))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('moneyline-') && k !== VERSION).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  if (req.mode === 'navigate') {
    // Network-first: latest HTML when online; cached shell when offline (?demo=1 / ?theme= still open offline).
    e.respondWith((async () => {
      const cache = await caches.open(VERSION);
      try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (res && res.ok) { cache.put('index.html', res.clone()).catch(() => {}); return res; }
        throw new Error('bad response');
      } catch (err) {
        return (await cache.match(req, { ignoreSearch: true })) || (await cache.match('index.html')) || (await cache.match('./', { ignoreSearch: true })) || Response.error();
      }
    })());
    return;
  }
  // Assets: exact URL match (versioned ?v= URLs are distinct), serve cache, refresh it in the background.
  e.respondWith(caches.open(VERSION).then(async cache => {
    const hit = await cache.match(req);
    const net = fetch(req).then(res => { if (res && res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { net.catch(() => {}); return hit; }
    const res = await net;
    return res || Response.error();
  }));
});
