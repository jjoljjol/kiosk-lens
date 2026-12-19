import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const PROVIDER_HOSTS = ['generativelanguage.googleapis.com', 'api.openai.com', 'openrouter.ai'];

function hostsIn(text) {
  return [...text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1].toLowerCase());
}

function codeLines(src) {
  return src.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
}

test('L1 core (app-core, ocr, app) has no analysis fetch / XHR', () => {
  const core = codeLines(read('app-core.js') + '\n' + read('app-core-match.js') + '\n' + read('app-core-vision.js'));
  assert.ok(!/\bfetch\s*\(/.test(core), 'app-core must not call fetch');
  assert.ok(!/XMLHttpRequest/.test(core), 'app-core must not use XMLHttpRequest');
  assert.ok(hostsIn(core).every((h) => PROVIDER_HOSTS.includes(h)), `app-core hosts: ${hostsIn(core)}`);

  const ocr = read('ocr.js') + '\n' + read('ocr-regions.js');
  assert.ok(!/\bfetch\s*\(/.test(ocr), 'ocr.js must not call fetch');
  assert.ok(!/XMLHttpRequest/.test(ocr), 'ocr.js must not use XMLHttpRequest');
  assert.deepEqual(hostsIn(ocr), [], 'ocr.js has no remote URLs');

  const app = read('app.js') + '\n' + read('app-part2.js') + '\n' + read('app-part3.js');
  assert.ok(!/XMLHttpRequest/.test(app), 'app.js must not use XMLHttpRequest');
  const fetches = [...app.matchAll(/\bfetch\s*\(([^)]*)\)/g)].map((m) => m[1]);
  assert.ok(fetches.length > 0, 'dictionary/rules are loaded from same-origin static files');
  for (const arg of fetches) {
    assert.match(arg.trim(), /^'\.\/data\/(kiosk-dictionary|kiosk-dictionary-extra|stage-rules)\.json\?v=0\.2\.7'$/, `unexpected fetch(${arg})`);
  }
  assert.deepEqual(hostsIn(app), [], 'app.js has no remote URLs (only the injected provider adapter does)');
});

test('L2 vision.js only reaches the three provider domains, through the injected fetchImpl', () => {
  const vision = read('vision.js');
  assert.ok(!/\bfetch\s*\(/.test(vision), 'vision.js must not call a global fetch');
  assert.ok(!/window\.fetch|globalThis\.fetch/.test(vision), 'vision.js must not touch global fetch');
  assert.ok(!/XMLHttpRequest/.test(vision), 'vision.js must not use XMLHttpRequest');
  assert.match(vision, /fetchImpl\s*\(/, 'network goes through the injected fetchImpl');
  assert.match(vision, /buildVisionRequest\(/, 'URLs come from buildVisionRequest');
  assert.deepEqual(hostsIn(vision), [], 'no hard-coded URLs in vision.js');

  // Endpoints built in app-core are exactly the three providers.
  const core = codeLines(read('app-core.js') + '\n' + read('app-core-match.js') + '\n' + read('app-core-vision.js'));
  const urls = [...core.matchAll(/https:\/\/[a-z0-9.-]+\/[^\s'`"$]*/gi)].map((m) => m[0]);
  assert.ok(urls.some((u) => u.startsWith('https://generativelanguage.googleapis.com/v1beta/models/')));
  assert.ok(urls.some((u) => u === 'https://api.openai.com/v1/chat/completions'));
  assert.ok(urls.some((u) => u === 'https://openrouter.ai/api/v1/chat/completions'));
  for (const host of hostsIn(core)) assert.ok(PROVIDER_HOSTS.includes(host), host);
});

test('index.html: no AdSense script/meta; links are same-origin, kiosk-practice and GitHub', () => {
  const html = read('index.html');
  const external = [...html.matchAll(/(?:href|src)="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
  const allowedHosts = new Set(['jjoljjol.github.io', 'github.com']);
  for (const url of external) {
    assert.ok(allowedHosts.has(new URL(url).host), `unexpected external URL ${url}`);
  }
  assert.ok(external.some((u) => u === 'https://jjoljjol.github.io/kiosk-practice/'), 'link to kiosk-practice home');
  assert.ok(html.includes('집에서 미리 연습하기'));
  // v0.2.7: the AdSense script and meta were removed; only the local module script runs.
  assert.ok(!/adsbygoogle/i.test(html), 'no adsbygoogle script');
  assert.ok(!/google-adsense-account/i.test(html), 'no adsense account meta');
  assert.ok(!/<script[^>]*src="https?:\/\//i.test(html), 'no external script tag');
  const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['./app.js?v=0.2.7']);
  assert.deepEqual(hostsIn(html).filter((h) => !['jjoljjol.github.io', 'github.com', 'schema.org'].includes(h)), []);
});

test('ads: exactly two hidden slots (home bottom, dictionary bottom) and none on capture/analyzing/result/settings', () => {
  const html = read('index.html');
  const slots = [...html.matchAll(/<aside[^>]*class="ad-slot"[^>]*>/g)].map((m) => m[0]);
  assert.equal(slots.length, 2);
  for (const tag of slots) assert.match(tag, /\bhidden\b/, 'ad slot is a hidden placeholder');
  assert.ok(slots.every((tag) => /aria-hidden="true"/.test(tag)));
  const view = (id) => {
    const start = html.indexOf(`id="view-${id}"`);
    const next = html.indexOf('id="view-', start + 10);
    return html.slice(start, next > 0 ? next : html.indexOf('</main>'));
  };
  assert.match(view('home'), /data-ad-slot="home-bottom"/);
  assert.match(view('dictionary'), /data-ad-slot="dictionary-bottom"/);
  for (const id of ['capture', 'analyzing', 'result', 'settings']) {
    assert.ok(!/ad-slot|adsbygoogle|data-ad-slot/.test(view(id)), `no ad in ${id}`);
  }
  assert.ok(!/adsbygoogle/.test(view('capture') + view('analyzing') + view('result')));
});

test('privacy promise is visible: notice banner, upload-0 text, no photo storage wording', () => {
  const html = read('index.html');
  assert.match(html, /실제 결제·개인정보\(카드번호·주민번호·얼굴\)가 보이는 화면은 찍지 마세요/);
  assert.match(html, /최종 안내는 키오스크 화면과 직원에게 확인하세요/);
  assert.match(html, /사진은 서버에 저장하지 않아요/);
  assert.match(html, /찍은 사진은 저장하지 않아요/);
  const app = read('app.js') + '\n' + read('app-part2.js') + '\n' + read('app-part3.js');
  assert.match(app, /이 사진은 \$\{providerName\(provider\)\}로 전송돼요\. 카드번호·주민번호·얼굴이 보이면 취소하고 가리고 다시 찍으세요\./);
  assert.ok(!/localStorage\.setItem\([^)]*photo/i.test(app), 'photos are never stored');
});

test('privacy.html and README disclose L1 (0 calls) and L2 (BYOK provider send)', () => {
  const privacy = read('privacy.html');
  assert.match(privacy, /분석 네트워크 호출 0|분석을 위한 외부 API·추적 호출이 없고/);
  assert.match(privacy, /민감한 화면에는 고급\(AI 전송\) 모드를 쓰지 마세요/);
  assert.match(privacy, /Google Gemini, OpenAI, OpenRouter/);
  assert.match(privacy, /중개 서버나 프록시는 없/);
  const readme = read('README.md');
  assert.match(readme, /L1/);
  assert.match(readme, /L2/);
  assert.match(readme, /BYOK/);
});

test('PWA: manifest is installable-shaped and sw.js caches shell, dictionary and OCR assets', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.lang, 'ko');
  assert.ok(manifest.icons.some((i) => i.sizes === '192x192'));
  assert.ok(manifest.icons.some((i) => i.sizes === '512x512'));
  for (const icon of manifest.icons) assert.match(read('sw.js'), new RegExp(icon.src.replace('./', '').replace('.', '\\.')));

  const sw = read('sw.js');
  assert.match(sw, /aiorsi-kiosk-lens-v\d+\.\d+\.\d+/);
  for (const asset of [
    './index.html', './styles.css?v=0.2.7', './app.js?v=0.2.7', './app-part2.js?v=0.2.7', './app-part3.js?v=0.2.7', './app-core.js?v=0.2.7', './vision.js?v=0.2.7', './ocr.js?v=0.2.7',
    './data/kiosk-dictionary.json?v=0.2.7', './data/kiosk-dictionary-extra.json?v=0.2.7', './data/stage-rules.json?v=0.2.7',
    './vendor/ocr/tesseract.esm.min.js', './vendor/ocr/worker.min.js',
    './vendor/ocr/tesseract-core-simd-lstm.wasm.js', './vendor/ocr/kor.traineddata.gz', './vendor/ocr/eng.traineddata.gz',
    './privacy.html', './terms.html',
  ]) {
    assert.ok(sw.includes(`'${asset}'`), `sw.js SHELL includes ${asset}`);
  }
  assert.deepEqual(hostsIn(sw), [], 'service worker only handles same-origin assets');
  assert.match(sw, /new URL\(req\.url\)\.origin !== self\.location\.origin/);
  for (const rel of ['icon-192.png', 'icon-512.png', 'icon.svg', 'index.html', 'styles.css', 'app.js', 'app-part2.js', 'app-part3.js', 'app-core.js', 'vision.js', 'ocr.js', 'data/kiosk-dictionary.json', 'data/kiosk-dictionary-extra.json', 'data/stage-rules.json', 'vendor/ocr/SHA256SUMS', 'vendor/ocr/THIRD-PARTY-NOTICES.md', 'robots.txt', 'sitemap.xml', 'privacy.html', 'terms.html', 'README.md', 'LICENSE']) {
    assert.ok(statSync(join(root, rel)).size > 0, `${rel} exists`);
  }
});

test('no real names or personal emails in shipped files (brand AIorSI only)', () => {
  const skipDirs = new Set(['vendor', 'tools', 'tests', 'node_modules', '.git']);
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = relative(root, full);
      if (skipDirs.has(name) || rel.startsWith('.git')) continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(js|html|css|json|md|txt|xml|webmanifest)$/.test(name)) files.push(rel);
    }
  };
  walk(root);
  assert.ok(files.length > 10);
  for (const rel of files) {
    const src = read(rel);
    assert.ok(!/JB\s*Park/i.test(src), `${rel}: no personal name`);
    assert.ok(!/jbpark/i.test(src), `${rel}: no personal handle`);
    assert.ok(!/[\w.+-]+@(gmail|naver|daum|kakao)\.(com|net)/i.test(src), `${rel}: no personal email`);
    assert.ok(!/\b010-\d{3,4}-\d{4}\b/.test(src), `${rel}: no phone number`);
  }
  const html = read('index.html');
  assert.match(html, /data-brand>AIorSI</);
  assert.match(read('robots.txt'), /Sitemap: https:\/\/jjoljjol\.github\.io\/kiosk-lens\/sitemap\.xml/);
  assert.match(read('sitemap.xml'), /https:\/\/jjoljjol\.github\.io\/kiosk-lens\//);
});
