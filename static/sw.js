/* FPL Helper — service worker: офлайн-оболочка PWA.
 *
 * Здесь больше нет /api/*: приложение считает всё само, данные живут в
 * IndexedDB. Кэшируем оболочку (HTML/CSS/JS), WebAssembly-решатель HiGHS и
 * встроенный CSV, чтобы приложение открывалось и работало без сети.
 *
 *  - навигация — network-first, офлайн отдаём index.html;
 *  - статика — cache-first + обновление в фоне (stale-while-revalidate).
 */
const CACHE = 'fpl-helper-v3';
const SHELL = [
  './',
  'index.html',
  'css/styles.css',
  'js/api.js',
  'js/ui.js',
  'js/app.js',
  'js/core/config.js',
  'js/core/math.js',
  'js/core/odds.js',
  'js/core/model.js',
  'js/core/optimizer.js',
  'js/core/chips.js',
  'js/core/ingest.js',
  'js/core/store.js',
  'vendor/highs/highs.mjs',
  'vendor/highs/highs.wasm',
  'data/fpl_player_statistics.csv',
  'manifest.json',
  'icons/icon.svg',
  'icons/icon-144.png',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // Кэшируем по одному: если один файл не скачался, остальные всё равно
      // попадут в кэш и приложение откроется.
      .then((cache) => Promise.all(
        SHELL.map((path) => cache.add(new Request(path, { cache: 'reload' })).catch(() => null)),
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Навигация: свежая страница, а без сети — сохранённая оболочка.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put('index.html', copy)).catch(() => {});
          return response;
        })
        .catch(() => caches.match('index.html', { ignoreSearch: true })
          .then((cached) => cached || caches.match('./', { ignoreSearch: true })))
    );
    return;
  }

  // Статика: мгновенно из кэша, параллельно обновляем копию.
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
