// kiosk-lens Service Worker — v0.2.8
// · App shell (HTML/CSS/JS/JSON/manifest/icons): network-first, cache only as offline fallback
//   so returning visitors always get the newest deployment.
// · Large OCR engine assets (vendor/ocr/): cache-first (they are pinned and content-verified).
const CACHE = 'aiorsi-kiosk-lens-v0.2.8';
const SHELL = [
  './', './index.html',
  './styles.css?v=0.2.8',
  './app.js?v=0.2.8', './app-part2.js?v=0.2.8', './app-part3.js?v=0.2.8',
  './app-core.js?v=0.2.8', './app-core-match.js?v=0.2.8', './app-core-vision.js?v=0.2.8',
  './vision.js?v=0.2.8', './ocr.js?v=0.2.8', './ocr-regions.js?v=0.2.8',
  './data/kiosk-dictionary.json?v=0.2.8', './data/kiosk-dictionary-extra.json?v=0.2.8', './data/stage-rules.json?v=0.2.8',
  './vendor/ocr/tesseract.esm.min.js', './vendor/ocr/worker.min.js',
  './vendor/ocr/tesseract-core-simd-lstm.wasm.js', './vendor/ocr/tesseract-core-lstm.wasm.js',
  './vendor/ocr/kor.traineddata.gz', './vendor/ocr/eng.traineddata.gz',
  './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png',
  './privacy.html', './terms.html', './dictionary.html', './settings.html',
];

const OCR_PATH_PREFIX = new URL('./vendor/ocr/', self.location.href).pathname;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// App files: try the network first (revalidating the HTTP cache), store the fresh
// response, and fall back to the cache only when the network is unavailable.
async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    // Navigate-mode requests cannot be rebuilt with init options, so fetch them by URL.
    const fresh = req.mode === 'navigate'
      ? await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
      : await fetch(req, { cache: 'no-cache' });
    if (fresh && fresh.ok) await cache.put(req, fresh.clone());
    return fresh;
  } catch (err) {
    const hit = await cache.match(req);
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const shell = await cache.match('./index.html');
      if (shell) return shell;
    }
    throw err;
  }
}

// Pinned OCR engine assets: cache first, network only on the first download.
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const fresh = await fetch(req);
  if (fresh && fresh.ok) await cache.put(req, fresh.clone());
  return fresh;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  // Only same-origin static assets are handled. Provider APIs (POST) and ads are never touched.
  if (new URL(req.url).origin !== self.location.origin) return;
  const url = new URL(req.url);
  if (url.pathname.startsWith(OCR_PATH_PREFIX)) {
    event.respondWith(cacheFirst(req));
  } else {
    event.respondWith(networkFirst(req));
  }
});
