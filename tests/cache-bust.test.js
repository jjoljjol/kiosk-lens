import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const V = '0.2.7';

// ---------- versioned HTML / ES modules / data fetch ----------

test('every HTML page uses styles.css?v=0.2.7 and index.html loads app.js?v=0.2.7', () => {
  const htmlFiles = readdirSync(root).filter((f) => f.endsWith('.html')).sort();
  assert.deepEqual(htmlFiles, ['dictionary.html', 'index.html', 'privacy.html', 'settings.html', 'terms.html']);
  for (const file of htmlFiles) {
    const html = read(file);
    const total = (html.match(/styles\.css/g) || []).length;
    const versioned = (html.match(/styles\.css\?v=0\.2\.7/g) || []).length;
    assert.ok(total >= 1, `${file}: links styles.css`);
    assert.equal(versioned, total, `${file}: every styles.css link carries ?v=0.2.7`);
    assert.ok(!html.includes('styles.css?v=0.2.2'), `${file}: no stale 0.2.2 stylesheet`);
  }
  const index = read('index.html');
  assert.ok(index.includes('<script type="module" src="./app.js?v=0.2.7"></script>'));
  assert.equal((index.match(/<script type="module"/g) || []).length, 1, 'one module entry script');
  assert.ok(!/<script[^>]*src="\.\/app\.js"/.test(index), 'no unversioned app.js script');
});

test('all relative ES module imports in the app carry ?v=0.2.7 and resolve to existing files', () => {
  const moduleFiles = ['app.js', 'app-part2.js', 'app-part3.js', 'vision.js'];
  const versionedSpec = /^\.\/[\w./-]+\.js\?v=0\.2\.7$/;
  let counted = 0;
  for (const file of moduleFiles) {
    const src = read(file);
    const specs = [...src.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.\/[^'"]+\.js(?:\?[^'"]*)?)['"]/g)].map((m) => m[1]);
    assert.ok(specs.length > 0, `${file} has relative imports`);
    for (const spec of specs) {
      counted += 1;
      assert.match(spec, versionedSpec, `${file}: ${spec}`);
      assert.ok(existsSync(join(root, spec.split('?')[0])), `${file}: target exists ${spec}`);
    }
  }
  assert.ok(counted >= 12, `checked ${counted} relative imports`);
  // ocr.js keeps the only unversioned import: the pinned, cache-first vendor/ocr engine.
  const ocr = read('ocr.js');
  const ocrSpecs = [...ocr.matchAll(/import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(ocrSpecs, ['./vendor/ocr/tesseract.esm.min.js']);
});

test('same-origin data fetches use ?v=0.2.7', () => {
  const app = read('app.js');
  const fetches = [...app.matchAll(/\bfetch\s*\(\s*'([^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(fetches, [
    './data/kiosk-dictionary-extra.json?v=0.2.7',
    './data/kiosk-dictionary.json?v=0.2.7',
    './data/stage-rules.json?v=0.2.7',
  ]);
});

test('versions agree across package.json, README, sw.js and HTML', () => {
  assert.equal(JSON.parse(read('package.json')).version, V);
  assert.match(read('README.md'), new RegExp(`버전 ${V.replace(/\./g, '\\.')}`));
  assert.match(read('sw.js'), /const CACHE = 'aiorsi-kiosk-lens-v0\.2\.7';/);
  assert.ok(!read('index.html').includes('0.2.2'));
  assert.ok(!read('sw.js').includes('0.2.2'));
});

// ---------- sw.js static contract ----------

test('sw.js v0.2.7 precaches versioned shell, skips waiting, claims clients and purges old caches', () => {
  const sw = read('sw.js');
  assert.match(sw, /self\.skipWaiting\(\)/);
  assert.match(sw, /self\.clients\.claim\(\)/);
  assert.match(sw, /caches\.keys\(\)[\s\S]*?caches\.delete\(k\)/);

  const shellSrc = sw.match(/const SHELL = \[([\s\S]*?)\];/)[1];
  const shell = [...shellSrc.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const asset of ['styles.css', 'app.js', 'app-part2.js', 'app-part3.js', 'app-core.js', 'vision.js', 'ocr.js']) {
    assert.ok(shell.includes(`./${asset}?v=0.2.7`), `SHELL includes ./${asset}?v=0.2.7`);
  }
  for (const data of ['kiosk-dictionary.json', 'kiosk-dictionary-extra.json', 'stage-rules.json']) {
    assert.ok(shell.includes(`./data/${data}?v=0.2.7`), `SHELL includes ./data/${data}?v=0.2.7`);
  }
  for (const vendor of ['tesseract.esm.min.js', 'worker.min.js', 'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-lstm.wasm.js', 'kor.traineddata.gz', 'eng.traineddata.gz']) {
    assert.ok(shell.includes(`./vendor/ocr/${vendor}`), `SHELL keeps vendor/ocr/${vendor} cache-first key`);
  }
  // Every precached file exists in the repo (strip the version query; './' is the scope root).
  for (const asset of shell) {
    if (asset === './') continue;
    assert.ok(existsSync(join(root, asset.split('?')[0])), `precached file exists: ${asset}`);
  }
});

// ---------- sw.js runtime behavior (sandboxed ServiceWorkerGlobalScope) ----------

const ORIGIN = 'https://jjoljjol.github.io';
const SCOPE = `${ORIGIN}/kiosk-lens/`;
const abs = (rel) => new URL(rel, `${SCOPE}sw.js`).href;

function makeResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, body, clone() { return makeResponse(body, { ok, status }); } };
}

function urlOf(input) {
  if (typeof input === 'string') return new URL(input, `${SCOPE}sw.js`).href;
  return new URL(input.url, `${SCOPE}sw.js`).href;
}

function createSwHarness({ network } = {}) {
  const listeners = new Map();
  const cachesStore = new Map(); // cacheName -> Map(url -> response)
  const calls = [];
  let networkHandler = network || (async (url) => makeResponse(`net:${url}`));
  let skipWaitingCalls = 0;
  let claimCalls = 0;

  const callNetwork = (url, init) => {
    calls.push({ url, init });
    return networkHandler(url, init);
  };

  const cacheFor = (name) => {
    if (!cachesStore.has(name)) cachesStore.set(name, new Map());
    const map = cachesStore.get(name);
    return {
      async addAll(urls) {
        for (const u of urls) {
          const full = abs(u);
          const res = await callNetwork(full);
          if (!res || !res.ok) throw new Error(`precache failed: ${u}`);
          map.set(full, res);
        }
      },
      async put(req, res) { map.set(urlOf(req), res); return undefined; },
      async match(req) { return map.get(urlOf(req)); },
    };
  };

  const caches = {
    async open(name) { return cacheFor(name); },
    async keys() { return [...cachesStore.keys()]; },
    async delete(name) { return cachesStore.delete(name); },
    async match(req) {
      for (const map of cachesStore.values()) {
        const hit = map.get(urlOf(req));
        if (hit) return hit;
      }
      return undefined;
    },
  };

  const self = {
    location: { origin: ORIGIN, href: abs('sw.js') },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async skipWaiting() { skipWaitingCalls += 1; },
    clients: { async claim() { claimCalls += 1; } },
  };

  const fetchStub = (input, init) => {
    const url = urlOf(input);
    return callNetwork(url, init);
  };

  const sandbox = {
    self, caches, fetch: fetchStub, URL, Promise, Error, console,
    encodeURIComponent, decodeURIComponent,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(read('sw.js'), context, { filename: 'sw.js' });

  function dispatchLifecycle(type) {
    const event = { waits: [], waitUntils: [] };
    event.waitUntil = (p) => { event.waits.push(Promise.resolve(p)); };
    event.respondWith = (p) => { event.response = Promise.resolve(p); };
    for (const fn of listeners.get(type) || []) fn(event);
    return event;
  }

  function dispatchFetch({ url, method = 'GET', mode = 'cors' }) {
    const event = { request: { url, method, mode }, response: null };
    event.waitUntil = () => {};
    event.respondWith = (p) => { event.response = Promise.resolve(p); };
    for (const fn of listeners.get('fetch') || []) fn(event);
    return event.response;
  }

  return {
    self, caches, cachesStore, calls,
    setNetwork(fn) { networkHandler = fn; },
    async install() {
      const ev = dispatchLifecycle('install');
      await Promise.all(ev.waits);
      return ev;
    },
    async activate() {
      const ev = dispatchLifecycle('activate');
      await Promise.all(ev.waits);
      return ev;
    },
    dispatchFetch,
    stats: () => ({ skipWaitingCalls, claimCalls }),
  };
}

test('SW install precaches the v0.2.7 shell and activates with skipWaiting + old cache purge + clients.claim', async () => {
  const h = createSwHarness();
  h.cachesStore.set('aiorsi-kiosk-lens-v0.2.2', new Map([[abs('app.js'), makeResponse('old')]]));
  await h.install();
  assert.equal(h.stats().skipWaitingCalls, 1);
  const names = [...h.cachesStore.keys()];
  assert.ok(names.includes('aiorsi-kiosk-lens-v0.2.7'));
  const cache = h.cachesStore.get('aiorsi-kiosk-lens-v0.2.7');
  for (const key of ['styles.css?v=0.2.7', 'app.js?v=0.2.7', 'app-part2.js?v=0.2.7', 'app-part3.js?v=0.2.7', 'app-core.js?v=0.2.7', 'vision.js?v=0.2.7', 'ocr.js?v=0.2.7', 'data/stage-rules.json?v=0.2.7', 'index.html']) {
    assert.ok(cache.has(abs(key)), `precached ${key}`);
  }
  assert.ok(h.calls.some((c) => c.url === abs('app.js?v=0.2.7')), 'install fetched versioned module');

  await h.activate();
  assert.equal(h.stats().claimCalls, 1);
  assert.deepEqual([...h.cachesStore.keys()], ['aiorsi-kiosk-lens-v0.2.7'], 'old v0.2.2 cache deleted');
});

test('SW fetch uses network-first for app JS/HTML/CSS/JSON and updates the cache with the fresh copy', async () => {
  const h = createSwHarness();
  await h.install();
  await h.activate();

  // Seed an older copy of app-core.js in the cache, then serve a newer one on the network.
  const cache = h.cachesStore.get('aiorsi-kiosk-lens-v0.2.7');
  const url = abs('app-core.js?v=0.2.7');
  cache.set(url, makeResponse('OLD-APP-CORE'));
  h.calls.length = 0;
  h.setNetwork(async (u) => makeResponse(`FRESH:${u.split('/').pop()}`));

  const res = await h.dispatchFetch({ url, mode: 'cors' });
  assert.equal(res.body, 'FRESH:app-core.js?v=0.2.7');
  const netCall = h.calls.find((c) => c.url === url);
  assert.ok(netCall, 'went to the network even though a cache entry existed');
  assert.equal(netCall.init.cache, 'no-cache');
  assert.equal(cache.get(url).body, 'FRESH:app-core.js?v=0.2.7', 'cache refreshed with the new response');

  // HTML, CSS and data JSON go the same network-first route.
  for (const rel of ['index.html', 'styles.css?v=0.2.7', 'data/stage-rules.json?v=0.2.7', 'privacy.html']) {
    const u = abs(rel);
    cache.set(u, makeResponse('STALE'));
    h.setNetwork(async () => makeResponse('NEW'));
    const r = await h.dispatchFetch({ url: u, mode: rel.endsWith('.html') ? 'navigate' : 'cors' });
    assert.equal(r.body, 'NEW', `${rel} network-first`);
  }
});

test('SW fetch falls back to cache offline for app assets and to index.html for navigations', async () => {
  const h = createSwHarness();
  await h.install();
  await h.activate();

  // Offline after a normal online visit: cached script is returned.
  h.setNetwork(async () => { throw new Error('offline'); });
  const cached = await h.dispatchFetch({ url: abs('app.js?v=0.2.7'), mode: 'cors' });
  assert.ok(cached && cached.ok);
  assert.ok(String(cached.body).includes('app.js?v=0.2.7'));

  // Navigation to an unknown path offline falls back to the cached index.html shell.
  const nav = await h.dispatchFetch({ url: `${SCOPE}some/deep/link`, mode: 'navigate' });
  assert.ok(nav && nav.ok);
  assert.ok(String(nav.body).includes('index.html'), 'offline navigation gets cached index.html');
  const navCall = h.calls.find((c) => c.url === `${SCOPE}some/deep/link`);
  assert.equal(typeof navCall.init.cache, 'string', 'navigate fetch by URL with cache options');
});

test('SW fetch keeps vendor/ocr cache-first, leaves cross-origin and POST requests alone', async () => {
  const h = createSwHarness();
  await h.install();
  await h.activate();

  // vendor/ocr hit: served from cache, network untouched.
  const ocrUrl = abs('vendor/ocr/kor.traineddata.gz');
  h.calls.length = 0;
  h.setNetwork(async () => { throw new Error('should not fetch cached vendor asset'); });
  const hit = await h.dispatchFetch({ url: ocrUrl, mode: 'cors' });
  assert.ok(String(hit.body).includes('kor.traineddata.gz'));
  assert.equal(h.calls.length, 0, 'cache-first vendor asset did not hit the network');

  // vendor/ocr miss: fetched once and stored, second request served from cache.
  const newVendor = abs('vendor/ocr/extra.bin');
  h.calls.length = 0;
  h.setNetwork(async (u) => makeResponse(`vendor:${u}`));
  const first = await h.dispatchFetch({ url: newVendor, mode: 'cors' });
  assert.match(first.body, /^vendor:/);
  assert.equal(h.calls.length, 1);
  const second = await h.dispatchFetch({ url: newVendor, mode: 'cors' });
  assert.equal(second.body, first.body);
  assert.equal(h.calls.length, 1, 'second vendor request came from cache');

  // Cross-origin (AI provider) is not intercepted at all.
  h.calls.length = 0;
  assert.equal(h.dispatchFetch({ url: 'https://api.openai.com/v1/chat/completions', mode: 'cors' }), null);
  // Non-GET is not intercepted.
  assert.equal(h.dispatchFetch({ url: abs('app.js?v=0.2.7'), method: 'POST' }), null);
  assert.equal(h.calls.length, 0);
});
