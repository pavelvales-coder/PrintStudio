/* Offline cache aplikace. Při změně souborů zvýšit VERSION. */
const VERSION = 'v2';
const CACHE = 'printstudio-' + VERSION;
const ASSETS = [
  './', 'index.html', 'style.css', 'app.js', 'worker.js', 'pipeline.js', 'mask-worker.js', 'manifest.webmanifest',
  'vendor/ort/ort.wasm.min.js', 'vendor/ort/ort-wasm-simd-threaded.mjs',
  'vendor/jszip.min.js', 'vendor/exifr.lite.umd.js', 'vendor/jpeg-encoder.js',
  'fonts/inter-latin-400-normal.woff2', 'fonts/inter-latin-600-normal.woff2',
  'fonts/inter-latin-ext-400-normal.woff2', 'fonts/inter-latin-ext-600-normal.woff2',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((k) => k.startsWith('printstudio-') && !k.startsWith('printstudio-models-') && k !== CACHE).map((k) => caches.delete(k))
  )).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // model a WASM (~62 MB) si ukládá mask-worker do vlastní trvalé cache
  if (/\.(onnx|wasm)$/.test(url.pathname)) return;
  // síť napřed (ať se aktualizace projeví), cache jako záloha offline
  e.respondWith(
    fetch(e.request).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
