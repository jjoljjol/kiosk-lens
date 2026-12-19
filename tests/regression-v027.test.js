// Regression tests for v0.2.8 (camera capture size, album/camera inputs, BYOK retry wording,
// per-provider API key slots, AdSense removal, network-first service worker v0.2.8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sourceDimensions, fitSize } from '../app-core.js';
import { VISION_MAX_ATTEMPTS, VISION_TIMEOUT_MS } from '../vision.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

// ---------- 1. camera capture uses real video resolution, never 1x1 ----------

test('a video element without width/height attributes is sized from videoWidth/videoHeight', () => {
  // <video id="camera-video"> has no width/height attributes: width/height are 0, videoWidth/Height real.
  const fakeVideo = { width: 0, height: 0, videoWidth: 1280, videoHeight: 720 };
  assert.deepEqual(sourceDimensions(fakeVideo), { width: 1280, height: 720 });
  const size = fitSize(1280, 720, 1600);
  assert.deepEqual(size, { width: 1280, height: 720 });
  assert.notDeepEqual(size, { width: 1, height: 1 }, 'must not collapse to a 1x1 canvas');
  // A portrait phone camera stream keeps its real aspect ratio.
  const portrait = { width: 0, height: 0, videoWidth: 1080, videoHeight: 1920 };
  assert.deepEqual(fitSize(sourceDimensions(portrait).width, sourceDimensions(portrait).height, 1600), { width: 900, height: 1600 });
  // ImageBitmap / canvas sources still work.
  assert.deepEqual(sourceDimensions({ width: 4000, height: 3000 }), { width: 4000, height: 3000 });
  // Missing size falls back to 1x1 only when there is nothing to read.
  assert.deepEqual(sourceDimensions({}), { width: 1, height: 1 });
});

test('app-part2 processBitmap and takePhoto use sourceDimensions/videoWidth contracts', () => {
  const part2 = read('app-part2.js');
  assert.match(part2, /import \{[\s\S]*?sourceDimensions[\s\S]*?\} from '\.\/app-core\.js\?v=0\.2\.8'/);
  assert.match(part2, /async function processBitmap\(bitmap, maxSide, quality\) \{\s*const source = sourceDimensions\(bitmap\);\s*const \{ width, height \} = fitSize\(source\.width, source\.height, maxSide\);/);
  assert.ok(!/fitSize\(bitmap\.width \|\| 1, bitmap\.height \|\| 1/.test(part2), 'no 1x1 fallback from video.width');
  assert.match(part2, /async function takePhoto\(\) \{\s*const video = \$\('camera-video'\);\s*if \(!video \|\| !video\.videoWidth\) return;/);
  assert.match(part2, /processBitmap\(video, CAPTURE_MAX_SIDE, 0\.9\)/);
  const html = read('index.html');
  assert.match(html, /<video id="camera-video" playsinline muted autoplay aria-label="카메라 미리 보기"><\/video>/);
});

// ---------- 2. album and camera file inputs are separate ----------

test('only the camera input forces capture="environment"; album inputs open the gallery', () => {
  const html = read('index.html');
  const inputs = [...html.matchAll(/<input[^>]*type="file"[^>]*>/g)].map((m) => m[0]);
  assert.equal(inputs.length, 3, 'home album, capture camera, capture album');
  const byId = {};
  for (const tag of inputs) {
    const id = (tag.match(/id="([^"]+)"/) || [])[1];
    byId[id] = tag;
  }
  assert.ok(byId['home-file-input'], 'home album input exists');
  assert.ok(!/capture=/.test(byId['home-file-input']), 'home 사진 올리기 has no capture attribute');
  assert.ok(byId['capture-album-input'], 'capture album input exists');
  assert.ok(!/capture=/.test(byId['capture-album-input']), '앨범 input has no capture attribute');
  assert.ok(byId['capture-file-input'], 'capture camera input exists');
  assert.match(byId['capture-file-input'], /capture="environment"/);
  assert.equal((html.match(/capture="environment"/g) || []).length, 1, 'exactly one capture input');
  for (const tag of inputs) assert.match(tag, /accept="image\/\*"/);
  for (const tag of inputs) assert.match(tag, /aria-label="[^"]+"/, 'every file input has an aria-label');

  // Labels point at the right inputs.
  assert.match(html, /<label class="big-btn" for="capture-file-input">[\s\S]*?사진 찍기 \(카메라\)<\/label>/);
  assert.match(html, /<label class="big-btn primary" for="capture-album-input">[\s\S]*?사진 올리기 \(앨범\)<\/label>/);

  // JS handlers are wired for all three inputs.
  const part3 = read('app-part3.js');
  assert.match(part3, /\$\('btn-upload'\)\.addEventListener\('click', \(\) => \$\('home-file-input'\)\.click\(\)\)/);
  assert.match(part3, /\$\('home-file-input'\)\.addEventListener\('change'/);
  assert.match(part3, /for \(const id of \['capture-file-input', 'capture-album-input'\]\)/);
});

// ---------- 3. BYOK retry count and wording agree ----------

test('BYOK wording says up to 2 sends (1 retry) and vision.js retries at most once', async () => {
  assert.equal(VISION_MAX_ATTEMPTS, 2);
  assert.equal(VISION_TIMEOUT_MS, 15000);
  const vision = read('vision.js');
  assert.match(vision, /export const VISION_MAX_ATTEMPTS = 2;/);
  assert.match(vision, /for \(let attempt = 1; attempt <= VISION_MAX_ATTEMPTS; attempt \+= 1\)/);
  assert.ok(!/attempt <= 3|attempt < 3/.test(vision), 'never more than 2 attempts');

  const html = read('index.html');
  const settingsHint = html.match(/<p class="hint">키를 넣고 결과 화면에서[\s\S]*?<\/p>/)[0];
  assert.match(settingsHint, /최대 2회/);
  assert.match(settingsHint, /실패 시 1회 다시/);
  assert.ok(!/한 번 전송|1회 전송/.test(settingsHint), 'old one-send wording removed');

  const privacy = read('privacy.html');
  assert.match(privacy, /최대 2회\(실패 시 1회 재시도\)/);
  assert.match(privacy, /1회 다시 전송합니다\(최대 2회\)/);
  const privacyBody = privacy.replace(/<meta name="description"[^>]*>/, '');
  assert.ok(!/한 번 전송|1회 전송/.test(privacyBody), 'privacy page has no one-send claim');

  const readme = read('README.md');
  assert.match(readme, /최대 2회/);
  assert.ok(!/사진 1장을 선택한 제공사로 1회 전송|도메인 1곳으로 1회 전송/.test(readme), 'README no one-send claim');
});

// ---------- 4. per-provider API key slots ----------

test('API keys are stored per provider and the old single slot is cleared, never copied', () => {
  const app = read('app.js');
  assert.match(app, /const LEGACY_KEY_STORE = 'kiosk-lens:api-key';/);
  assert.match(app, /const KEY_STORE_PREFIX = 'kiosk-lens:api-key:';/);
  assert.match(app, /function keyStoreFor\(provider\) \{ return `\$\{KEY_STORE_PREFIX\}\$\{provider\}`; \}/);
  assert.match(app, /function getApiKey\(provider = state\.settings\.provider\) \{ return readStore\(keyStoreFor\(provider\)\) \|\| ''; \}/);
  assert.match(app, /function hasApiKey\(provider = state\.settings\.provider\) \{ return getApiKey\(provider\)\.length > 0; \}/);
  assert.match(app, /function migrateLegacyKey\(\) \{[\s\S]*?readStore\(LEGACY_KEY_STORE\)[\s\S]*?removeStore\(LEGACY_KEY_STORE\);[\s\S]*?제공사마다 키를 다시 넣어 주세요\./);
  assert.ok(!/writeStore\(keyStoreFor\(/.test(app), 'legacy key is never copied into a provider slot');
  const part3Init = read('app-part3.js');
  assert.match(part3Init, /state\.settings = loadSettings\(\);\s*migrateLegacyKey\(\);/);
  // Legacy slot must not be used directly for reads/writes anywhere.
  assert.ok(!/readStore\(LEGACY_KEY_STORE\)/.test(read('app-part3.js')));

  const part3 = read('app-part3.js');
  assert.match(part3, /writeStore\(keyStoreFor\(state\.settings\.provider\), value\);/);
  assert.match(part3, /removeStore\(keyStoreFor\(state\.settings\.provider\)\);/);
  assert.match(part3, /const key = getApiKey\(provider\);\s*if \(!key \|\| !state\.photo/);
  assert.match(part3, /if \(!hasApiKey\(provider\)\) \{ navigate\('#\/settings'\); return; \}/);
  assert.match(part3, /btn\.hidden = !hasApiKey\(provider\)/);
  assert.match(part3, /status\.textContent = text;/);

  // Settings hint tells the user that keys are saved per provider.
  const html = read('index.html');
  assert.match(html, /제공사마다 키를 따로 저장해요/);
  const core = read('app-core.js') + read('app-core-match.js') + read('app-core-vision.js');
  for (const provider of ['gemini', 'openai', 'openrouter']) {
    assert.ok(core.includes(provider), `provider ${provider} known`);
  }
});

// ---------- 5. AdSense script removed ----------

test('index.html has no AdSense script/meta; hidden placeholders stay; privacy wording is true', () => {
  const html = read('index.html');
  assert.ok(!/adsbygoogle/i.test(html));
  assert.ok(!/google-adsense-account/i.test(html));
  assert.ok(!/pagead2\.googlesyndication\.com/i.test(html));
  const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"[^>]*>/g)].map((m) => m[0]);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0], '<script type="module" src="./app.js?v=0.2.8">');
  const slots = html.match(/<aside[^>]*class="ad-slot"[^>]*>/g) || [];
  assert.equal(slots.length, 2, 'two hidden placeholders remain');
  for (const tag of slots) assert.match(tag, /\bhidden\b/);

  assert.ok(!/adsbygoogle/i.test(read('app.js') + read('app-part3.js')));
  const privacy = read('privacy.html');
  assert.ok(!/AdSense를 사용할 수 있습니다/.test(privacy), 'old AdSense-in-use wording removed');
  assert.match(privacy, /현재 Google AdSense를 포함한 어떤 광고·제3자 스크립트도 불러오지 않습니다/);
});

// ---------- 6. service worker v0.2.8 network-first ----------

test('sw.js is v0.2.8 with network-first app shell and cache-first vendor/ocr', () => {
  const sw = read('sw.js');
  assert.match(sw, /v0\.2\.8/);
  assert.match(sw, /const CACHE = 'aiorsi-kiosk-lens-v0\.2\.8';/);
  assert.match(sw, /async function networkFirst\(req\)/);
  assert.match(sw, /async function cacheFirst\(req\)/);
  assert.match(sw, /if \(url\.pathname\.startsWith\(OCR_PATH_PREFIX\)\) \{\s*event\.respondWith\(cacheFirst\(req\)\);\s*\} else \{\s*event\.respondWith\(networkFirst\(req\)\);/);
  assert.equal(JSON.parse(read('package.json')).version, '0.2.8');
});
