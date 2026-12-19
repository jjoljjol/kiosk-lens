// Regression tests for v0.2.8 (live 6-image pack still 2/6 after v0.2.7).
// Root causes fixed: red digit glyphs classified as 품절 badges, badge-row missing for
// base-region badges, neutral outline buttons (레귤러·라지·이전) and slate fills (현금·건너뛰기)
// never detected, near-white page background blocking the crop flood (ink frame), outline
// frame ink left in crops, light-tint polarity flip, merge dropping cleaner crop readings,
// and a static 현금 in pay_method pressNow. Synthetic RGBA buffers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchDictionary, detectStage, extractPaymentAmount } from '../app-core.js';
import {
  detectButtonRegions, binarizeRegionCrop, binarizeDarkTextCrop, clearBorderInk,
  mergeOcrResults, buttonMaskClass, shouldRunRegionPass,
} from '../ocr.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const rules = JSON.parse(read('./data/stage-rules.json'));
const dictMain = JSON.parse(read('./data/kiosk-dictionary.json'));
const dictExtra = JSON.parse(read('./data/kiosk-dictionary-extra.json'));
const dict = { ...dictMain, items: [...dictMain.items, ...dictExtra.items] };

function makeImage(w, h, fill = [248, 248, 246]) {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) { a[i] = fill[0]; a[i + 1] = fill[1]; a[i + 2] = fill[2]; a[i + 3] = 255; }
  return a;
}
function fillRect(a, w, x0, y0, x1, y1, rgb) {
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
    const i = (y * w + x) * 4;
    a[i] = rgb[0]; a[i + 1] = rgb[1]; a[i + 2] = rgb[2]; a[i + 3] = 255;
  }
}
function strokeRect(a, w, x0, y0, x1, y1, t, rgb) {
  fillRect(a, w, x0, y0, x1, y0 + t, rgb);
  fillRect(a, w, x0, y1 - t, x1, y1, rgb);
  fillRect(a, w, x0, y0, x0 + t, y1, rgb);
  fillRect(a, w, x1 - t, y0, x1, y1, rgb);
}

// 03-like payment screen at pack scale: slate 현금, gray-outline 이전, red total glyphs.
function paymentScreen() {
  const w = 900; const h = 1200;
  const img = makeImage(w, h);
  fillRect(img, w, 0, 0, w, 110, [30, 41, 59]);
  // "12,400원" red glyph blocks (digit shapes: ~50% bbox fill, not filled rectangles)
  for (const [gx, gy, gw, gh] of [[305, 331, 30, 70], [345, 331, 45, 70], [400, 380, 14, 14], [425, 331, 45, 70], [480, 331, 45, 70], [535, 331, 45, 70]]) {
    // hollow-ish glyph: border strokes only, like a digit outline
    strokeRect(img, w, gx, gy, gx + gw, gy + gh, 10, [220, 38, 38]);
  }
  fillRect(img, w, 80, 470, 431, 621, [37, 99, 235]);   // 신용카드
  fillRect(img, w, 470, 470, 821, 621, [249, 115, 22]); // 간편결제
  fillRect(img, w, 80, 660, 431, 791, [100, 116, 139]); // 현금 (slate)
  fillRect(img, w, 470, 660, 821, 791, [22, 163, 74]);  // 쿠폰 사용
  strokeRect(img, w, 80, 980, 431, 1101, 4, [150, 150, 150]);  // 이전 (gray outline)
  strokeRect(img, w, 470, 980, 821, 1101, 4, [220, 38, 38]);   // 취소 (red outline)
  return { img, w, h };
}

test('red total glyphs are red-text, never a fake 품절 badge; slate 현금 and outline 이전 are regions', () => {
  const { img, w, h } = paymentScreen();
  const regions = detectButtonRegions(img, w, h);
  assert.ok(!regions.some((r) => r.kind === 'badge'), `no badge on payment screen: ${regions.map((r) => r.kind)}`);
  assert.ok(regions.some((r) => r.kind === 'red-text' && r.y0 < 450), 'red total grouped as red-text');
  const cash = regions.find((r) => r.x0 === 80 && r.y0 === 660);
  assert.ok(cash && cash.kind === 'filled', 'slate 현금 button detected as filled');
  const prev = regions.find((r) => r.x0 === 80 && r.y0 === 980);
  assert.ok(prev && prev.kind === 'outline', 'gray-outline 이전 detected as outline');
  assert.ok(regions.some((r) => r.kind === 'red-outline' && r.x0 === 470), 'red-outline 취소 kept');
  assert.equal(buttonMaskClass(100, 116, 139), 2, 'slate fill is a button class');
  assert.equal(buttonMaskClass(248, 248, 246), 0, 'near-white page background is not');
  assert.equal(shouldRunRegionPass({ text: '결제하기' }, [{ kind: 'outline', colored: false }], { saturatedRatio: 0, redRatio: 0 }), true);
});

test('neutral outline size buttons (레귤러·라지) are regions; wide menu cards are not', () => {
  const w = 900; const h = 1200;
  const img = makeImage(w, h);
  strokeRect(img, w, 80, 545, 431, 676, 4, [120, 120, 120]);
  strokeRect(img, w, 470, 545, 821, 676, 4, [120, 120, 120]);
  strokeRect(img, w, 80, 170, 821, 320, 3, [210, 210, 210]); // wide menu card outline
  const regions = detectButtonRegions(img, w, h);
  const outlines = regions.filter((r) => r.kind === 'outline');
  assert.equal(outlines.length, 2, JSON.stringify(regions.map((r) => [r.kind, r.x0, r.y0])));
  assert.ok(outlines.every((r) => r.y0 === 545));
});

test('a filled base-region 품절 badge also gets a badge-row companion crop', () => {
  const w = 900; const h = 1200;
  const img = makeImage(w, h);
  fillRect(img, w, 470, 575, 611, 656, [220, 38, 38]); // 품절 badge (filled, base path)
  fillRect(img, w, 470, 980, 821, 1101, [37, 99, 235]); // 주문하기
  const regions = detectButtonRegions(img, w, h);
  assert.ok(regions.some((r) => r.kind === 'badge'), 'badge detected');
  const row = regions.find((r) => r.kind === 'badge-row');
  assert.ok(row && row.y0 <= 575 && row.y1 >= 656 && row.hole, 'badge-row covers the badge row with a hole');
});

test('crop binarization: no ink frame from page background, slate white letters are ink, pale tint keeps dark letters', () => {
  const w = 363; const h = 143;
  // Slate button with white letter block on near-white page background (padded crop shape).
  const slate = makeImage(w, h);
  fillRect(slate, w, 6, 6, w - 6, h - 6, [100, 116, 139]);
  fillRect(slate, w, 150, 50, 215, 95, [255, 255, 255]);
  const sb = clearBorderInk(binarizeRegionCrop(slate, w, h, false), w, h, 2);
  assert.equal(sb[72 * w + 182], 0, 'white 현금 letter becomes ink');
  assert.equal(sb[20 * w + 20], 255, 'slate fill becomes white');
  assert.equal(sb[2 * w + 2], 255, 'page background corner stays white (no frame)');
  // Pale-yellow tint with dark letters (샷 추가): fill must not ink the whole crop.
  const tint = makeImage(w, h);
  fillRect(tint, w, 6, 6, w - 6, h - 6, [254, 243, 199]);
  fillRect(tint, w, 150, 50, 215, 95, [120, 53, 15]);
  const tb = binarizeRegionCrop(tint, w, h, true);
  assert.equal(tb[72 * w + 182], 0, 'dark letter on pale tint becomes ink');
  assert.equal(tb[20 * w + 20], 255, 'pale tint fill stays white');
  // Outline frame ink is removed by the border band, letters survive.
  const ow = 359; const oh = 139;
  const outline = makeImage(ow, oh, [255, 255, 255]);
  strokeRect(outline, ow, 4, 4, ow - 4, oh - 4, 4, [120, 120, 120]);
  fillRect(outline, ow, 150, 50, 215, 95, [20, 20, 20]);
  const ob = clearBorderInk(binarizeDarkTextCrop(outline, ow, oh), ow, oh, 6);
  assert.equal(ob[5 * ow + 180], 255, 'outline frame removed');
  assert.equal(ob[72 * ow + 182], 0, 'dark 레귤러 letter stays ink');
});

test('merge keeps cleaner crop readings and small badge lines inside wide row lines', () => {
  const primary = {
    text: '총 결제금액\n12,4008\nE5502',
    tokens: [],
    lines: [
      { text: '총 결제금액', confidence: 90, bbox: { x0: 364, y0: 270, x1: 536, y1: 306 }, words: [] },
      { text: '12,4008', confidence: 80, bbox: { x0: 305, y0: 332, x1: 594, y1: 406 }, words: [] },
      { text: 'E5502', confidence: 60, bbox: { x0: 470, y0: 575, x1: 611, y1: 656 }, words: [] },
    ],
    confidence: 80,
  };
  const secondary = {
    text: '12,400원\n품절\n딸기라떼 5,500원',
    tokens: [],
    lines: [
      { text: '12,400원', confidence: 89, bbox: { x0: 305, y0: 331, x1: 596, y1: 407 }, words: [] },
      { text: '품절', confidence: 96, bbox: { x0: 495, y0: 595, x1: 590, y1: 640 }, words: [] },
      { text: '딸기라떼 5,500원', confidence: 93, bbox: { x0: 133, y0: 597, x1: 767, y1: 642 }, words: [] },
    ],
    confidence: 90,
  };
  const merged = mergeOcrResults(primary, secondary);
  assert.ok(merged.text.includes('12,400원'), 'cleaner amount replaces mangled pass-1 line');
  assert.ok(!merged.text.includes('12,4008'));
  assert.ok(merged.text.includes('품절'), 'badge line survives inside the wide row line');
  assert.ok(merged.text.includes('딸기라떼 5,500원'), 'row label survives');
  assert.ok(!merged.text.includes('E5502'), 'gibberish at badge pixels is replaced');
});

test('extractPaymentAmount accepts a thousands-grouped total whose 원 was mangled', () => {
  assert.equal(extractPaymentAmount('총 결제금액\n12,4008\n신용카드').amount, '12,400원');
  assert.equal(extractPaymentAmount('총 결제금액\n12,400°').amount, '12,400원');
  assert.equal(extractPaymentAmount('총 결제금액\n신용카드').unreadable, true);
});

test('pay_method pressNow names only payment methods actually read', () => {
  const cardOnly = matchDictionary('결제하기\n결제 방법을 선택하세요\n총 결제금액\n12,400원\n신용카드\n간편결제\n취소', dict);
  const stage = detectStage(cardOnly, rules, { textLength: 40, cardCount: 5 });
  assert.equal(stage.stageId, 'pay_method');
  assert.deepEqual(stage.pressNow, ['신용카드 · 간편결제 중 하나']);
  const withCash = matchDictionary('결제하기\n결제 방법을 선택하세요\n신용카드\n간편결제\n현금\n취소', dict);
  const stage2 = detectStage(withCash, rules, { textLength: 40, cardCount: 5 });
  assert.deepEqual(stage2.pressNow, ['신용카드 · 간편결제 · 현금 중 하나']);
});
