// Regression tests for PR #7 (v0.2.5): six-screen generalization —
//  01 original color cart · 02 grayscale · 03 payment · 04 option · 05 real sold-out · 06 point.
// Covers: colored/gray button-region OCR (crop + inverted binarize + PSM 7), edge shield,
// bbox offset merge, thin-OCR confidence honesty, pay_method judgment, option_basic without
// fabricated "건너뛰기 · 아니오", real 품절 detection — and the card_receipt sample stays stable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchDictionary, selectPrimaryMatches, detectStage, visibleStageAvoids, normalizeOcr,
  THIN_STAGE_TEXT_MIN, THIN_STAGE_CARDS_MAX,
} from '../app-core.js';
import {
  OCR_PSM, COLOR_REGION, THIN_OCR_MIN_CHARS, luminance, buttonMaskClass, colorProfile,
  detectButtonRegions, floodOutside, binarizeRegionCrop, offsetResult,
  normalizedCharLength, isThinOcr, readsCardReceipt, shouldRunRegionPass,
} from '../ocr.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const rules = JSON.parse(read('./data/stage-rules.json'));
const dictMain = JSON.parse(read('./data/kiosk-dictionary.json'));
const dictExtra = JSON.parse(read('./data/kiosk-dictionary-extra.json'));
const dict = { ...dictMain, items: [...dictMain.items, ...dictExtra.items], stageIds: rules.stages.map((s) => s.id) };

function match(text, options = {}) {
  return matchDictionary(text, dict, { topN: 12, minScore: 0.6, ...options });
}

// ---------- synthetic RGBA helpers ----------

function makeImage(w, h, fill = [255, 255, 255]) {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) { a[i] = fill[0]; a[i + 1] = fill[1]; a[i + 2] = fill[2]; a[i + 3] = 255; }
  return a;
}

function fillRect(a, w, x0, y0, x1, y1, rgb) {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * w + x) * 4;
      a[i] = rgb[0]; a[i + 1] = rgb[1]; a[i + 2] = rgb[2]; a[i + 3] = 255;
    }
  }
  return a;
}

function cropRgba(src, sw, x0, y0, cw, ch) {
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) {
    const start = ((y0 + y) * sw + x0) * 4;
    out.set(src.subarray(start, start + cw * 4), y * cw * 4);
  }
  return out;
}

// ---------- 1. OCR pipeline configuration ----------

test('v0.2.5 OCR exposes a single-line PSM and the button-region pass (capped extra passes)', () => {
  assert.equal(OCR_PSM.singleBlock, '6');
  assert.equal(OCR_PSM.auto, '3');
  assert.equal(OCR_PSM.singleLine, '7');
  const src = read('ocr.js');
  for (const re of [
    /detectButtonRegions/, /binarizeRegionCrop/, /floodOutside/, /offsetResult/,
    /shouldRunRegionPass/, /readsCardReceipt/, /isThinOcr/, /edgeGuard/, /passes < 3/,
    /OCR_PSM\.singleLine/,
  ]) assert.match(src, re, `ocr.js has ${re}`);
  assert.ok(COLOR_REGION.edgeGuard > 0, 'JPEG edge shield enabled');
  assert.ok(THIN_OCR_MIN_CHARS === 25);
});

// ---------- 2. color profile & region detection ----------

test('colorProfile reports saturated color ratio and strong-red badge ratio', () => {
  const w = 100; const h = 100;
  const color = makeImage(w, h, [30, 90, 160]);
  fillRect(color, w, 0, 0, 50, 40, [220, 30, 30]); // 2000 red px = 20%
  const p = colorProfile(color, w, h);
  assert.equal(p.saturatedRatio, 1);
  assert.equal(p.redRatio, 0.2);
  const gray = makeImage(w, h, [128, 128, 128]);
  assert.deepEqual(colorProfile(gray, w, h), { saturatedRatio: 0, redRatio: 0 });
});

test('buttonMaskClass separates colored blocks, neutral gray button fills and background', () => {
  assert.equal(buttonMaskClass(30, 90, 160), 1, 'blue header/button');
  assert.equal(buttonMaskClass(240, 140, 0), 1, 'orange button');
  assert.equal(buttonMaskClass(200, 40, 40), 1, 'red 품절 badge');
  assert.equal(buttonMaskClass(240, 240, 240), 2, 'light-gray 취소 button');
  assert.equal(buttonMaskClass(128, 128, 128), 2, 'mid-gray button');
  assert.equal(buttonMaskClass(255, 255, 255), 0, 'white page');
  assert.equal(buttonMaskClass(20, 20, 20), 0, 'black text');
  assert.equal(buttonMaskClass(24, 28, 38), 0, 'dark theme background');
});

test('detectButtonRegions finds filled colored/gray buttons and drops outlines, glyphs, full-page background', () => {
  const w = 600; const h = 400;
  const img = makeImage(w, h);
  fillRect(img, w, 40, 40, 360, 200, [240, 140, 0]);     // orange button (area 51200 = 21%)
  fillRect(img, w, 40, 240, 360, 340, [240, 240, 240]);  // light-gray 취소 button (area 32000)
  fillRect(img, w, 400, 40, 560, 80, [200, 40, 40]);     // red 품절 badge (area 6400)
  // thin 4px outline rectangle → low fill ratio, must be filtered
  fillRect(img, w, 400, 240, 404, 390, [200, 200, 200]);
  fillRect(img, w, 400, 386, 596, 390, [200, 200, 200]);
  fillRect(img, w, 592, 240, 596, 390, [200, 200, 200]);
  fillRect(img, w, 400, 240, 596, 244, [200, 200, 200]);
  // tiny glyph-like dot (below min area)
  fillRect(img, w, 560, 360, 576, 376, [200, 40, 40]);

  const regions = detectButtonRegions(img, w, h);
  assert.equal(regions.length, 3, JSON.stringify(regions));
  assert.deepEqual({ x0: regions[0].x0, y0: regions[0].y0, x1: regions[0].x1, y1: regions[0].y1 }, { x0: 40, y0: 40, x1: 360, y1: 200 });
  assert.equal(regions[0].colored, true);
  assert.deepEqual({ x0: regions[1].x0, y0: regions[1].y0, x1: regions[1].x1, y1: regions[1].y1 }, { x0: 40, y0: 240, x1: 360, y1: 340 });
  assert.equal(regions[1].colored, false, 'light-gray button is a gray region');
  assert.deepEqual({ x0: regions[2].x0, y0: regions[2].y0, x1: regions[2].x1, y1: regions[2].y1 }, { x0: 400, y0: 40, x1: 560, y1: 80 });
  assert.equal(regions[2].colored, true, 'red 품절 badge is a colored region');
  // maxRegions option caps the list to the largest regions
  assert.equal(detectButtonRegions(img, w, h, { maxRegions: 1 }).length, 1);

  // a colored button with a white text hole keeps its full bounding box
  const holed = makeImage(600, 400);
  fillRect(holed, 600, 40, 40, 360, 200, [30, 90, 160]);
  fillRect(holed, 600, 120, 90, 300, 130, [255, 255, 255]);
  const hr = detectButtonRegions(holed, 600, 400);
  assert.equal(hr.length, 1);
  assert.deepEqual({ x0: hr[0].x0, y0: hr[0].y0, x1: hr[0].x1, y1: hr[0].y1 }, { x0: 40, y0: 40, x1: 360, y1: 200 });
});

// ---------- 3. binarize (inverted), flood fill, offset ----------

test('floodOutside marks the border-connected background and keeps enclosed text inside', () => {
  const w = 7; const h = 7;
  const mask = new Uint8Array(w * h);
  // a 3x3 button box at (2..5) — its inside center (3,3) is enclosed, the page border is outside
  for (let y = 2; y <= 4; y += 1) for (let x = 2; x <= 4; x += 1) mask[y * w + x] = 1;
  const out = floodOutside(mask, w, h);
  assert.equal(out[0], 1, 'page corner is outside');
  assert.equal(out[3 * w + 3], 0, 'enclosed centre is inside');
  assert.equal(out[2 * w + 2], 0, 'button pixel is not outside');
  assert.equal(out[1 * w + 3], 1, 'gap between border and button is outside');
});

test('binarizeRegionCrop turns white-on-color and dark-on-gray labels into dark ink on white', () => {
  const w = 120; const h = 60;
  // colored blue button with a white "letter" block
  const blue = makeImage(w, h);
  fillRect(blue, w, 10, 10, 110, 50, [30, 90, 160]);
  fillRect(blue, w, 40, 24, 80, 36, [255, 255, 255]);
  const b = binarizeRegionCrop(blue, w, h, true);
  assert.equal(b[0], 255, 'outside corner is white');
  assert.equal(b[11 * w + 11], 255, 'blue button fill becomes white');
  assert.equal(b[30 * w + 60], 0, 'white letter becomes ink');
  // light-gray button with dark letter
  const gray = makeImage(w, h);
  fillRect(gray, w, 10, 10, 110, 50, [240, 240, 240]);
  fillRect(gray, w, 40, 24, 80, 36, [20, 20, 20]);
  const g = binarizeRegionCrop(gray, w, h, false);
  assert.equal(g[11 * w + 11], 255, 'gray fill becomes white');
  assert.equal(g[30 * w + 60], 0, 'dark letter becomes ink');
  // mid-gray button with white letter (light text polarity detected from pixels)
  const mid = makeImage(w, h);
  fillRect(mid, w, 10, 10, 110, 50, [128, 128, 128]);
  fillRect(mid, w, 40, 24, 80, 36, [255, 255, 255]);
  const m = binarizeRegionCrop(mid, w, h, false);
  assert.equal(m[11 * w + 11], 255, 'mid-gray fill becomes white');
  assert.equal(m[30 * w + 60], 0, 'white letter on mid-gray becomes ink');
  // edge shield: a 2px bright halo right at the button border is suppressed (white), not ink
  const halo = makeImage(w, h);
  fillRect(halo, w, 10, 10, 110, 50, [30, 90, 160]);
  fillRect(halo, w, 12, 12, 108, 16, [230, 230, 230]); // bright ringing inside the edge (depth <= 6)
  const hz = binarizeRegionCrop(halo, w, h, true);
  assert.equal(hz[14 * w + 60], 255, 'edge halo stays white');
  assert.ok(luminance(255, 255, 255) === 255);
});

test('offsetResult maps crop OCR bboxes back to source-image coordinates', () => {
  const crop = {
    text: 'HOT',
    tokens: [{ text: 'HOT', confidence: 95 }],
    lines: [{ text: 'HOT', confidence: 95, bbox: { x0: 24, y0: 24, x1: 48, y1: 36 }, words: [{ text: 'HOT', confidence: 95, bbox: { x0: 24, y0: 24, x1: 48, y1: 36 } }] }],
    confidence: 95,
  };
  const out = offsetResult(crop, { dx: -12, dy: -12, scale: 2 });
  assert.deepEqual(out.lines[0].bbox, { x0: 0, y0: 0, x1: 12, y1: 6 });
  assert.deepEqual(out.lines[0].words[0].bbox, { x0: 0, y0: 0, x1: 12, y1: 6 });
  assert.equal(out.text, 'HOT');
});

// ---------- 4. thin-OCR predicates & pass gating ----------

// OCR text measured on live v0.2.5 for the card_receipt sample (kiosk_sample.png).
const CARD_RECEIPT_TEXT = '카드 결제 / 현금 결제\n영수증 받기 ㆍ영수증 필요 없음\n';
// Pass-1 SINGLE_BLOCK text of the option screen before the button-region pass.
const OPTION_THIN = '아메리카노                 3,500원\n사이즈\n보통                    큰컵';

test('isThinOcr flags sparse readings (<25 normalized chars or <2 lines) and accepts readable ones', () => {
  assert.equal(normalizedCharLength(OPTION_THIN), 22);
  assert.equal(isThinOcr({ text: OPTION_THIN, lines: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }), true);
  assert.equal(normalizedCharLength(CARD_RECEIPT_TEXT), 28);
  assert.equal(isThinOcr({ text: CARD_RECEIPT_TEXT, lines: [{ text: 'a' }, { text: 'b' }] }), false);
  assert.equal(isThinOcr({ text: '주문하기', lines: [{ text: '주문하기' }] }), true);
  assert.equal(isThinOcr(null), true);
});

test('readsCardReceipt / shouldRunRegionPass keep the card_receipt sample on its single pass', () => {
  assert.equal(readsCardReceipt(CARD_RECEIPT_TEXT), true);
  assert.equal(readsCardReceipt('결제하기\n결제 수단을 선택하세요\n신용카드\n간편결제\n취소'), false);
  const colored = [{ colored: true }];
  assert.equal(shouldRunRegionPass({ text: '결제하기\n결제 수단을 선택하세요\n신용카드' }, colored, { saturatedRatio: 0.3, redRatio: 0.002 }), true);
  assert.equal(shouldRunRegionPass({ text: CARD_RECEIPT_TEXT }, colored, { saturatedRatio: 0.22, redRatio: 0 }), false);
  assert.equal(shouldRunRegionPass({ text: '결제하기' }, [{ colored: false }], { saturatedRatio: 0, redRatio: 0 }), false);
  assert.equal(shouldRunRegionPass({ text: '결제하기' }, [], { saturatedRatio: 0.4, redRatio: 0.02 }), false);
});

// ---------- 5. six-screen OCR fixtures (measured live v0.2.5) ----------

// 01 original color photo (regression, unchanged from v0.2.4).
const T01 = '주문하기\n아메리카노          3,.500원\n카페라떼           4,500원\n햄버거 세트                    8,9002!\n.감자튀김          2.500원\n취소\n결제하기\n장바구니 2개 12,400원';
// 03 payment screen after the colored-region pass recovered 신용카드.
const T03 = '결제하기\n=\n결제 수단을 선택하세요\n결제 금액             12,400원\n신용카드\n간편결제\n취소';
// 04 option screen after the colored/gray-region pass recovered HOT · ICE · 선택 완료 · 취소.
const T04 = '옵션 선택\n아메리카노                 3,500원\nHOT\nICE\n사이즈\n보통                    큰컵\n선택 완료\n취소';
// 05 real sold-out badge 읽힘 (red badge with white 품절 letters).
const T05 = '메뉴 선택\nㄴㄴ\n아메리카노             3,500원\n카페라떼                4,500원\n딸기라떼                5,500원\n품절\n망고스무디              5,000원';
// 06 point screen after the region pass recovered gray 취소.
const T06 = '포인트 적립\n포인트를 적립하시겠어요?\n휴대폰 번호를 입력해 주세요\n취소               건너뛰기';

function stageWithEvidence(text) {
  const matches = match(text);
  const primary = selectPrimaryMatches(matches);
  const stage = detectStage(matches, rules, { textLength: normalizeOcr(text).length, cardCount: primary.length });
  return { matches, primary, stage };
}

test('01 original cart photo stays cart_confirm medium with 4 prices and zero 품절', () => {
  const { matches, primary, stage } = stageWithEvidence(T01);
  assert.equal(stage.stageId, 'cart_confirm');
  assert.equal(stage.confidence, 'medium');
  assert.deepEqual(primary.map((m) => m.id).slice(0, 3), ['order-button', 'cart', 'cancel']);
  for (const id of ['americano', 'latte', 'burger', 'side']) assert.ok(primary.some((m) => m.id === id), id);
  const prices = ['americano', 'latte', 'burger', 'side'].map((id) => matches.find((m) => m.id === id).price);
  assert.deepEqual(prices, ['3,500원', '4,500원', '8,900원', '2,500원']);
  assert.ok(!T01.includes('품절'));
  assert.deepEqual(visibleStageAvoids(stage.avoid, T01), []);
  assert.equal(matches.filter((m) => m.action === 'avoid').length, 0);
});

test('02 thin grayscale OCR never claims high confidence (honesty guard)', () => {
  const thinMatches = match('아메리카노 3,500원\n주문하기\n결제하기');
  const thinPrimary = selectPrimaryMatches(thinMatches);
  assert.ok(normalizeOcr('아메리카노 3,500원\n주문하기\n결제하기').length < THIN_STAGE_TEXT_MIN);
  // Evidence passed from buildResult: textLength / cardCount.
  const st = detectStage(thinMatches, rules, { textLength: 17, cardCount: 2 });
  assert.equal(st.confidence, 'low', '17자 · 카드 2장이면 높음 금지');
  // Rich matches but a thin reading still -> low.
  const rich = match(T04);
  assert.equal(detectStage(rich, rules, { textLength: 17, cardCount: 5 }).confidence, 'low');
  assert.equal(detectStage(rich, rules, { textLength: 42, cardCount: THIN_STAGE_CARDS_MAX }).confidence, 'low');
  // Same matches with healthy evidence keep their normal confidence.
  assert.equal(detectStage(rich, rules, { textLength: 42, cardCount: 7 }).confidence, 'medium');
  assert.ok(thinPrimary.length <= THIN_STAGE_CARDS_MAX);
});

test('03 payment screen: pay_method (not cart_confirm) and 신용카드 · 간편결제 · 취소 cards', () => {
  const { matches, primary, stage } = stageWithEvidence(T03);
  assert.equal(stage.stageId, 'pay_method');
  assert.equal(stage.title, '무엇으로 낼지 고르는 화면이에요');
  assert.notEqual(stage.stageId, 'cart_confirm');
  const ids = primary.map((m) => m.id);
  for (const id of ['card', 'easy-pay', 'cancel', 'pay-method']) assert.ok(ids.includes(id), `missing ${id}: ${ids.join(',')}`);
  assert.equal(primary.find((m) => m.id === 'card').matched, '신용카드');
  assert.equal(primary.find((m) => m.id === 'easy-pay').matched, '간편결제');
  assert.equal(primary.find((m) => m.id === 'cancel').matched, '취소');
  assert.deepEqual(matches.filter((m) => m.action === 'avoid'), []);
});

test('03b payment-method buttons override a header-only 결제하기 / cart-like screen (no 장바구니)', () => {
  for (const text of ['결제하기\n신용카드\n간편결제\n12,400원', '결제하기\n결제 수단\n카카오페이\n네이버페이', '결제하기\n카드 결제\n현금 결제']) {
    const st = detectStage(match(text), rules);
    assert.equal(st.stageId, 'pay_method', text);
  }
  // A real cart screen (장바구니 + 결제하기) still wins as cart_confirm.
  assert.equal(detectStage(match('장바구니 2개 12,400원\n취소\n결제하기'), rules).stageId, 'cart_confirm');
});

test('04 option screen: option_basic, HOT · ICE · 사이즈 · 선택 완료 · 취소 cards, no fabricated 건너뛰기 · 아니오', () => {
  const { matches, primary, stage } = stageWithEvidence(T04);
  assert.equal(stage.stageId, 'option_basic');
  assert.equal(stage.title, '음료의 온도나 크기를 고르는 화면이에요');
  const ids = primary.map((m) => m.id);
  for (const id of ['hot', 'ice', 'size', 'select-done', 'cancel', 'option-select']) assert.ok(ids.includes(id), `missing ${id}: ${ids.join(',')}`);
  assert.ok(!ids.includes('option'), 'generic 옵션 추가 card must not be fabricated from the 옵션 선택 header');
  assert.deepEqual(stage.pressNow, ['HOT 또는 ICE', '레귤러 (보통 크기)']);
  const nowText = stage.pressNow.join(' ');
  assert.ok(!/건너뛰기/.test(nowText), 'no 건너뛰기 on the option screen');
  assert.ok(!/아니오/.test(nowText), 'no 아니오 on the option screen');
  assert.ok(!/건너뛰기/.test(stage.guidance));
  assert.deepEqual(matches.filter((m) => m.action === 'avoid'), []);
  // option_extra keywords no longer include the bare 옵션 word
  const extra = rules.stages.find((s) => s.id === 'option_extra');
  assert.ok(!extra.keywords.includes('옵션'));
});

test('05 real sold-out: 품절 badge is detected, warned "누르지 마세요", and 딸기라떼 keeps its price', () => {
  const { matches, primary, stage } = stageWithEvidence(T05);
  assert.equal(stage.stageId, 'menu_select');
  const sold = matches.find((m) => m.id === 'sold-out');
  assert.ok(sold, 'sold-out matched');
  assert.equal(sold.action, 'avoid');
  assert.equal(sold.matched, '품절');
  assert.deepEqual(visibleStageAvoids(['품절'], T05), ['품절']);
  assert.deepEqual(visibleStageAvoids(stage.avoid, T05), []);
  assert.ok(primary.some((m) => m.id === 'sold-out'), '품절 shown as a card with 누르지 마세요');
  assert.equal(matches.find((m) => m.id === 'strawberry-latte').price, '5,500원');
  assert.equal(matches.find((m) => m.id === 'latte').price, '4,500원');
  // 원문에 품절이 없으면 여전히 0건
  for (const text of [T01, T03, T04, T06]) {
    assert.ok(!text.includes('품절'));
    assert.deepEqual(match(text).filter((m) => m.id === 'sold-out'), [], text.slice(0, 10));
  }
});

test('06 point screen: point_confirm, 건너뛰기 (no 아니오), and 취소 card present', () => {
  const { matches, primary, stage } = stageWithEvidence(T06);
  assert.equal(stage.stageId, 'point_confirm');
  assert.deepEqual(stage.pressNow, ['건너뛰기']);
  assert.ok(!JSON.stringify(stage.pressNow).includes('아니오'));
  assert.ok(!stage.guidance.includes('아니오'));
  const ids = primary.map((m) => m.id);
  assert.ok(ids.includes('cancel') && ids.includes('skip'), ids.join(','));
  assert.equal(primary.find((m) => m.id === 'skip').matched, '건너뛰기');
  assert.equal(primary.find((m) => m.id === 'cancel').matched, '취소');
  assert.equal(stage.next, 'pay_method');
  assert.deepEqual(matches.filter((m) => m.action === 'avoid'), []);
});

test('card_receipt sample regression: still card_receipt, no 품절, same key cards', () => {
  const matches = match(CARD_RECEIPT_TEXT, { tokens: [{ text: '카드', confidence: 90 }, { text: '현금', confidence: 90 }, { text: '영수증', confidence: 92 }] });
  const primary = selectPrimaryMatches(matches);
  const stage = detectStage(matches, rules, { textLength: normalizeOcr(CARD_RECEIPT_TEXT).length, cardCount: primary.length });
  assert.equal(stage.stageId, 'card_receipt');
  assert.equal(stage.confidence, 'medium');
  const ids = matches.map((m) => m.id);
  for (const id of ['card', 'cash', 'receipt', 'receipt-no', 'skip']) assert.ok(ids.includes(id), `missing ${id}: ${ids.join(',')}`);
  assert.ok(!matches.some((m) => m.action === 'avoid'));
  assert.ok(!CARD_RECEIPT_TEXT.includes('품절'));
});

// ---------- 6. dictionary aliases for common kiosk labels ----------

test('dictionary matches common kiosk labels: HOT · ICE · 선택 완료 · 신용카드 · 간편결제 · 카카오페이 · 네이버페이 · 결제 수단', () => {
  const ids = (text) => match(text).map((m) => m.id);
  assert.ok(ids('HOT').includes('hot'));
  assert.ok(ids('ICE').includes('ice'));
  assert.ok(ids('선택 완료').includes('select-done'));
  assert.ok(ids('선택완료').includes('select-done'));
  assert.ok(ids('신용카드').includes('card'));
  assert.ok(ids('간편결제').includes('easy-pay'));
  assert.ok(ids('카카오페이').includes('easy-pay'));
  assert.ok(ids('네이버페이').includes('easy-pay'));
  assert.ok(ids('결제 수단 선택').includes('pay-method'));
  // Stage-rule keywords for option_basic / pay_method include the new terminology.
  const ob = rules.stages.find((s) => s.id === 'option_basic');
  for (const k of ['옵션 선택', '선택 완료']) assert.ok(ob.keywords.includes(k), k);
  const pm = rules.stages.find((s) => s.id === 'pay_method');
  for (const k of ['카드 결제', '카카오페이', '네이버페이']) assert.ok(pm.keywords.includes(k), k);
});
