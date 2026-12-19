import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { collectWords, OCR_ASSETS, OCR_LANGS, isOcrSupported, setOcrProgressListener } from '../ocr.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

test('OCR is configured for kor+eng LSTM with self-hosted assets', () => {
  assert.equal(OCR_LANGS, 'kor+eng');
  assert.equal(isOcrSupported(), false, 'no Worker in Node');
  assert.doesNotThrow(() => setOcrProgressListener(null));
  const src = read('ocr.js');
  assert.match(src, /vendor\/ocr/);
  assert.match(src, /OEM\.LSTM_ONLY|OEM \? OEM\.LSTM_ONLY : 1/);
  assert.match(src, /workerBlobURL: false/);
  assert.match(src, /gzip: true/);
  assert.match(src, /workerPath/);
  assert.match(src, /corePath/);
  assert.match(src, /langPath/);
  assert.match(src, /import\('\.\/vendor\/ocr\/tesseract\.esm\.min\.js'\)/, 'lazy dynamic import on first use');
  assert.ok(!/from '\.\/vendor\//.test(src), 'no static import of the engine at page load');
});

test('every OCR asset exists under vendor/ocr and matches SHA256SUMS', () => {
  const sums = read('vendor/ocr/SHA256SUMS').trim().split('\n').map((line) => line.trim().split(/\s+/));
  const map = new Map(sums.map(([hash, name]) => [name.replace(/^\*/, ''), hash]));
  for (const rel of OCR_ASSETS) {
    const name = rel.replace('vendor/ocr/', '');
    const file = new URL(rel, root);
    assert.ok(existsSync(file), `${rel} exists`);
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
    assert.equal(map.get(name), hash, `${name} hash matches SHA256SUMS`);
  }
  const notices = read('vendor/ocr/THIRD-PARTY-NOTICES.md');
  assert.match(notices, /tesseract\.js/);
  assert.match(notices, /Apache-2\.0/);
  assert.match(notices, /tessdata_fast/);
  assert.match(notices, /6\.0\.1/);
});

test('collectWords flattens Tesseract v6 blocks output into text/confidence tokens', () => {
  const v6 = {
    text: '포인트 적립\n건너뛰기',
    blocks: [
      {
        paragraphs: [
          {
            lines: [
              {
                words: [
                  { text: '포인트', confidence: 92.4 },
                  { text: '적립', confidence: 88 },
                  { text: ' ', confidence: 0 },
                ],
              },
              { words: [{ text: '건너뛰기', confidence: 95.1 }] },
            ],
          },
        ],
      },
    ],
  };
  const words = collectWords(v6);
  assert.deepEqual(words, [
    { text: '포인트', confidence: 92.4 },
    { text: '적립', confidence: 88 },
    { text: '건너뛰기', confidence: 95.1 },
  ]);
});

test('collectWords handles flat words array and falls back to plain text', () => {
  assert.deepEqual(collectWords({ words: [{ text: 'HOT', confidence: 90 }] }), [{ text: 'HOT', confidence: 90 }]);
  assert.deepEqual(collectWords({ text: 'HOT ICE', confidence: 71.6 }), [
    { text: 'HOT', confidence: 71.6 },
    { text: 'ICE', confidence: 71.6 },
  ]);
  assert.deepEqual(collectWords({ text: '   ', modules: [] }), []);
  assert.deepEqual(collectWords(null), []);
  assert.deepEqual(collectWords({}), []);
});
