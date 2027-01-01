// Service Worker لتطبيق قيد V2 (الدفعة 15):
// - لا يخمّن أو يخزّن طلبات /api/ مطلقاً (البيانات المالية والمخزنية تبقى حية ومؤكدة دائماً).
// - استراتيجية Network-First للأصول الثابتة (JS/CSS/HTML) مع نسخة احتياطية فورية في الكاش عند انقطاع الإنترنت.
const CACHE_NAME = 'qayd-shell-v1';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icons/qayd-icon.svg',
  '/css/fonts.css',
  '/css/app.css',
  '/css/pos.css',
  '/design-system/tokens.css',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // لا نخزّن مسارات API أو الـ Service Worker نفسه
  if (url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === 'navigate') {
          return caches.match('/index.html');
        }
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      }),
  );
});
