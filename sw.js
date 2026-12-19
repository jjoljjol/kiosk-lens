// Service Worker for kiosk-lens (v0.2.6): versioned shell precache,
// network-first app shell, cache-first pinned OCR engine under vendor/ocr/.
const CACHE = 'aiorsi-kiosk-lens-v0.2.6';
const SHELL = [
  './', './index.html',
  './styles.css?v=0.2.6',
  './app.js?v=0.2.6', './app-part2.js?v=0.2.6', './app-part3.js?v=0.2.6',
  './app-core.js?v=0.2.6', './app-core-match.js?v=0.2.6', './app-core-vision.js?v=0.2.6',
  './vision.js?v=0.2.6', './ocr.js?v=0.2.6', './ocr-regions.js?v=0.2.6',
  './data/kiosk-dictionary.json?v=0.2.6', './data/kiosk-dictionary-extra.json?v=0.2.6', './data/stage-rules.json?v=0.2.6',
  './vendor/ocr/tesseract.esm.min.js', './vendor/ocr/worker.min.js',
  './vendor/ocr/tesseract-core-simd-lstm.wasm.js', './vendor/ocr/tesseract-core-lstm.wasm.js',
  './vendor/ocr/kor.traineddata.gz', './vendor/ocr/eng.traineddata.gz',
  './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png',
  './privacy.html', './terms.html', './dictionary.html', './settings.html',
];
// · Large OCR engine assets (vendor/ocr/): cache-first (they are pinned and content-verified).
// · App shell (HTML/CSS/JS/JSON/icons): network-first with cache fallback when offline.
const OCR_PATH_PREFIX = new URL('./vendor/ocr/', self.location.href).pathname;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function isVendorOcr(url) {
  try {
    return new URL(url).pathname.startsWith(OCR_PATH_PREFIX);
  } catch {
    return false;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  if (isVendorOcr(req.url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
      if (fresh && fresh.ok) cache.put(req, fresh.clone());
      return fresh;
    } catch {
      const cached = await cache.match(req);
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      throw new Error('offline');
    }
  })());
});
