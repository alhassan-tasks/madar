/* مدار service worker — قشرة التطبيق بس، مش الـ API.
   كل ملف بيتجاب من الشبكة الأول ويرجع للكاش لما الموبايل يبقى أوفلاين، عشان
   أي تحديث يوصل من غير ما الصفحة تشتغل بسكربت قديم. */
const CACHE = 'madar-v1';
const SHELL = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== location.origin) return;
  if (u.pathname.startsWith('/api/')) return;

  const key = req.mode === 'navigate' ? '/' : req;
  e.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(key).then((hit) => hit || caches.match('/')))
  );
});
