/* 車庫管家 Service Worker：靜態資源 Stale-While-Revalidate，GAS API 一律直連不快取 */
const CACHE_NAME = 'garage-pwa-v6';
const PRECACHE_URLS = [
  './',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }

  // Google Apps Script API 絕不快取，避免讀到舊資料或攔截重新導向
  if (
    url.hostname === 'script.google.com' ||
    url.hostname === 'script.googleusercontent.com'
  ) {
    return;
  }

  // 僅處理同源靜態檔與 Chart.js CDN
  const isSameOrigin = url.origin === self.location.origin;
  const isChartCdn = url.hostname === 'cdn.jsdelivr.net' && url.pathname.includes('chart');
  if (!isSameOrigin && !isChartCdn) return;

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.match(req).then((cached) => {
        const networkPromise = fetch(req)
          .then((response) => {
            if (response && (response.ok || response.type === 'opaque')) {
              cache.put(req, response.clone()).catch(() => {});
            }
            return response;
          })
          .catch(() => {
            if (cached) return cached;
            if (req.mode === 'navigate') {
              return cache.match('./');
            }
            return new Response('', { status: 504, statusText: 'Offline' });
          });

        return cached || networkPromise;
      });
    })
  );
});
