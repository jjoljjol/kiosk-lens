const CACHE = 'aiorsi-kiosk-lens-v0.2.0';
const SHELL = [
  './', './index.html',
  './styles.css?v=0.2.0', './app.js', './app-part2.js', './app-part3.js',
  './app-core.js', './vision.js', './ocr.js',
  './data/kiosk-dictionary.json', './data/kiosk-dictionary-extra.json', './data/stage-rules.json',
  './vendor/ocr/tesseract.esm.min.js', './vendor/ocr/worker.min.js',
  './vendor/ocr/tesseract-core-simd-lstm.wasm.js', './vendor/ocr/tesseract-core-lstm.wasm.js',
  './vendor/ocr/kor.traineddata.gz', './vendor/ocr/eng.traineddata.gz',
  './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png',
  './privacy.html', './terms.html',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  // Only same-origin static assets are cached. Provider APIs (POST) and ads are never touched.
  if (new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
      }
      return res;
    }).catch(() => caches.match('./index.html'))),
  );
});
