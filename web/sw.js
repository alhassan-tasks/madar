/* مدار — service worker بسيط: بيفتح التطبيق من الكاش لو النت قطع،
   وبيجيب البيانات دايمًا من السيرفر (مفيش تخزين لأي رد API). */
const CACHE = 'madar-v1';
const SHELL = [
  '/', '/index.html', '/style.css', '/app.js', '/manifest.json',
  '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;      // البيانات دايمًا من السيرفر
  if (url.pathname.endsWith('.apk')) return;         // ملفات التحميل دايمًا من السيرفر

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('/', copy)).catch(() => {});
        return res;
      }).catch(() => caches.match('/').then((r) => r || offline()))
    );
    return;
  }

  // الكاش الأول وبعدين تحديث في الخلفية — عشان أي تحديث للسيرفر يوصل
  // من غير ما حد يمسك نسخة قديمة للأبد.
  e.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        return res;
      }).catch(() => null);
      return hit || net.then((r) => r || offline());
    })
  );
});

function offline() {
  return new Response(
    '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>مدار — مفيش اتصال</title>' +
    '<body style="margin:0;font-family:Tahoma,system-ui,sans-serif;background:#f2f4fb;color:#161d3d;' +
    'display:grid;place-items:center;min-height:100vh;text-align:center;padding:24px">' +
    '<div><div style="font-size:22px;font-weight:800;color:#1f2a6b;margin-bottom:10px">مدار</div>' +
    '<p style="font-size:16px;line-height:1.8;margin:0">مفيش اتصال بالإنترنت دلوقتي.<br>' +
    'افتح النت وجرّب تاني — بياناتك محفوظة على السيرفر.</p></div></body></html>',
    { headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
}
