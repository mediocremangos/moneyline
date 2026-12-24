// MoneyLine service worker: precache the app shell, then stale-while-revalidate so it opens instantly and offline.
const VERSION = 'moneyline-v1.3.0';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'config.js', 'css/app.css',
  'js/logic.js', 'js/mock.js', 'js/cloud.js', 'js/vendor/supabase.js', 'js/app.js',
  'icons/logo-timberline.svg', 'icons/logo-ledger.svg', 'icons/logo-saddle.svg', 'icons/logo-crepe.svg',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('moneyline-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async cache => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then(res => { if (res && res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { net.catch(() => {}); return hit; }
    const res = await net;
    if (res) return res;
    if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
    return Response.error();
  }));
});
