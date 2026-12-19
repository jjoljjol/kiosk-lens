// Regression tests for v0.2.8 (reviewer patch: 03 payment · 05 menu select · 06 point).
// Covers: white + red-border 취소 button (red-outline), small red 품절 badge + row label,
// big red total 12,400원 (red-text crop + extractPaymentAmount), sold-out warning text and
// confidence demotion when a red badge is seen but 품절 was not read, removal of the
// fabricated "아니오" wording, and unchanged 01 cart · 02 thin grayscale · card_receipt results.
// All images here are synthetic RGBA buffers drawn in code (no real photos in the repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchDictionary, selectPrimaryMatches, detectStage, normalizeOcr, dictValidate,
  extractPaymentAmount, extractSoldOutMenus, soldOutWarning, RED_BADGE_WARNING, AMOUNT_UNREADABLE,
} from '../app-core.js';
import {
  OCR_PSM, COLOR_REGION, detectButtonRegions, binarizeRegionCrop, binarizeRedTextCrop,
  binarizeDarkTextCrop, shouldRunRegionPass, isStrongRed,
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

function stageWithEvidence(text, extra = {}) {
  const matches = match(text);
  const primary = selectPrimaryMatches(matches);
  const stage = detectStage(matches, rules, { textLength: normalizeOcr(text).length, cardCount: primary.length, ...extra });
  return { matches, primary, stage };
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

function strokeRect(a, w, x0, y0, x1, y1, t, rgb) {
  fillRect(a, w, x0, y0, x1, y0 + t, rgb);
  fillRect(a, w, x0, y1 - t, x1, y1, rgb);
  fillRect(a, w, x0, y0, x0 + t, y1, rgb);
  fillRect(a, w, x1 - t, y0, x1, y1, rgb);
  return a;
}

// Synthetic 03 payment screen (1600x900): navy header, blue/orange/gray/green method buttons,
// gray outline 이전, white + red border/text 취소, small red badge, big red amount 12,400원.
function syntheticPayScreen() {
  const w = 1600; const h = 900;
  const img = makeImage(w, h);
  fillRect(img, w, 0, 0, w, 96, [24, 44, 92]);                    // navy header
  fillRect(img, w, 80, 300, 760, 400, [40, 110, 210]);            // 신용카드 (blue)
  fillRect(img, w, 820, 300, 1500, 400, [240, 150, 40]);          // 간편결제 (orange)
  fillRect(img, w, 80, 430, 760, 530, [232, 232, 232]);           // 현금 (light gray fill)
  fillRect(img, w, 820, 430, 1500, 530, [40, 160, 80]);           // 쿠폰 사용 (green)
  strokeRect(img, w, 80, 740, 760, 840, 4, [150, 150, 150]);      // 이전 (gray outline, ignored)
  strokeRect(img, w, 860, 740, 1500, 840, 4, [210, 35, 35]);      // 취소 (white + red border)
  fillRect(img, w, 1100, 775, 1140, 810, [210, 35, 35]);          // 취소 red glyph strokes
  fillRect(img, w, 1160, 775, 1200, 810, [210, 35, 35]);
  return img;
}

// ---------- 1. white + red-border 취소 button ----------

test('white button with a thin red border (취소) is detected as a red-outline region inside the border', () => {
  const w = 1600; const h = 900;
  const img = syntheticPayScreen();
  const regions = detectButtonRegions(img, w, h);
  const outline = regions.find((r) => r.kind === 'red-outline');
  assert.ok(outline, `red-outline region missing: ${JSON.stringify(regions.map((r) => [r.kind, r.x0, r.y0, r.x1, r.y1]))}`);
  assert.deepEqual({ x0: outline.x0, y0: outline.y0, x1: outline.x1, y1: outline.y1 }, { x0: 860, y0: 740, x1: 1500, y1: 840 });
  assert.ok(outline.inset > 0 && outline.inset < 20, 'crop is taken inside the red border');
  // Filled blue/orange/green buttons and the light-gray 현금 button are still detected.
  for (const [x0, y0] of [[80, 300], [820, 300], [80, 430], [820, 430]]) {
    assert.ok(regions.some((r) => r.x0 === x0 && r.y0 === y0), `filled button at ${x0},${y0} missing`);
  }
  // The thin gray outline (이전) is emitted as a neutral outline button region (v0.2.8),
  // not as a filled button.
  const grayOutline = regions.find((r) => r.x0 === 80 && r.y0 === 740 && r.x1 === 760);
  assert.ok(grayOutline && grayOutline.kind === 'outline', 'gray outline button is an outline region');
  // Region pass is justified by the red-outline alone.
  assert.equal(shouldRunRegionPass({ text: '결제하기\n결제 방법을 선택하세요' }, [{ kind: 'red-outline', colored: true }], { saturatedRatio: 0, redRatio: 0 }), true);
});

test('binarizeRedTextCrop turns red letters/red border ink into dark ink on white', () => {
  const w = 120; const h = 60;
  const img = makeImage(w, h);
  fillRect(img, w, 20, 20, 100, 40, [210, 35, 35]);
  fillRect(img, w, 0, 0, w, 3, [210, 35, 35]);
  const b = binarizeRedTextCrop(img, w, h);
  assert.equal(b[30 * w + 60], 0, 'red glyph is ink');
  assert.equal(b[1 * w + 60], 0, 'red border line is ink');
  assert.equal(b[10 * w + 10], 255, 'white background stays white');
  assert.equal(isStrongRed(210, 35, 35), true);
  assert.equal(isStrongRed(120, 80, 80), false, 'faint pink/gray is not strong red');
  assert.equal(isStrongRed(40, 110, 210), false, 'blue is not red');
});

// ---------- 2. small red 품절 badge and its row label ----------

test('a small strong-red badge (below the old 0.25% area floor) is detected as badge + badge-row', () => {
  const w = 1600; const h = 900;
  const img = makeImage(w, h);
  fillRect(img, w, 80, 300, 700, 360, [35, 90, 190]);   // 주문하기 (blue) 5.2%
  fillRect(img, w, 80, 720, 700, 800, [236, 236, 236]); // 취소 (light gray fill)
  fillRect(img, w, 1250, 560, 1320, 598, [205, 35, 35]); // 품절 badge 70x38 = 2660px = 0.185%
  const regions = detectButtonRegions(img, w, h);
  const badge = regions.find((r) => r.kind === 'badge');
  assert.ok(badge, `badge missing: ${JSON.stringify(regions.map((r) => r.kind))}`);
  assert.deepEqual({ x0: badge.x0, y0: badge.y0, x1: badge.x1, y1: badge.y1 }, { x0: 1250, y0: 560, x1: 1320, y1: 598 });
  assert.equal(badge.colored, true);
  const row = regions.find((r) => r.kind === 'badge-row');
  assert.ok(row, 'badge-row companion crop missing');
  assert.ok(row.y0 <= badge.y0 && row.y1 >= badge.y1, 'row crop covers the badge row');
  assert.ok(row.x1 - row.x0 > 1000, 'row crop spans the menu row');
  assert.ok(row.hole && row.hole.x0 <= badge.x0 && row.hole.x1 >= badge.x1, 'badge area is blanked in the row crop');
  assert.ok(COLOR_REGION.badgeMinAreaRatio <= 0.0005, 'badge floor is 0.05%');
  assert.ok(COLOR_REGION.badgeMinSide >= 20 && COLOR_REGION.badgeMinSide <= 24, 'badge min side 20~24px');
  // A badge alone justifies the region pass.
  assert.equal(shouldRunRegionPass({ text: '메뉴 선택\n아메리카노 3,500원' }, [{ kind: 'badge', colored: true }], { saturatedRatio: 0, redRatio: 0 }), true);
});

test('badge crop reads white 품절 letters and the badge-row crop keeps the faint gray menu name', () => {
  // Badge: red fill with a white letter block -> white letter becomes ink.
  const bw = 100; const bh = 50;
  const badge = makeImage(bw, bh);
  fillRect(badge, bw, 10, 10, 90, 40, [205, 35, 35]);
  fillRect(badge, bw, 40, 20, 70, 32, [255, 255, 255]);
  const bb = binarizeRegionCrop(badge, bw, bh, true);
  assert.equal(bb[25 * bw + 55], 0, 'white 품절 letter becomes ink');
  assert.equal(bb[12 * bw + 12], 255, 'red badge fill becomes white');

  // Row: white background with faint gray text; the badge area is blanked to white before binarizing.
  const rw = 200; const rh = 60;
  const row = makeImage(rw, rh);
  fillRect(row, rw, 20, 20, 120, 40, [165, 165, 165]); // faint gray 딸기라떼 glyph block
  fillRect(row, rw, 140, 16, 190, 44, [205, 35, 35]);  // badge area (must be ignored)
  for (let y = 16; y < 44; y += 1) for (let x = 140; x < 190; x += 1) {
    const i = (y * rw + x) * 4; row[i] = 255; row[i + 1] = 255; row[i + 2] = 255;
  }
  const rb = binarizeDarkTextCrop(row, rw, rh);
  assert.equal(rb[30 * rw + 60], 0, 'faint gray menu name becomes ink');
  assert.equal(rb[5 * rw + 5], 255, 'white page stays white');
  assert.equal(rb[30 * rw + 160], 255, 'blanked badge area stays white');
});

// ---------- 3. big red total 12,400원 ----------

test('red amount glyphs on white are grouped into a red-text region and binarized as red ink', () => {
  const w = 1600; const h = 900;
  const img = makeImage(w, h);
  // "12,400원" drawn as separate red glyph blocks on one row.
  const glyphs = [[560, 230], [595, 230], [620, 242], [650, 230], [690, 230], [730, 230], [770, 230], [815, 230]];
  for (const [gx, gy] of glyphs) fillRect(img, w, gx, gy, gx + 26, gy + 44, [212, 32, 32]);
  const regions = detectButtonRegions(img, w, h, { maxSpecialRegions: 4 });
  const redText = regions.find((r) => r.kind === 'red-text');
  assert.ok(redText, `red-text region missing: ${JSON.stringify(regions.map((r) => r.kind))}`);
  assert.ok(redText.x0 <= 560 && redText.x1 >= 841, 'group covers the whole number');
  assert.ok(redText.y0 <= 230 && redText.y1 >= 274, 'group covers the text height');
  // Red text crop: glyph -> ink, white -> white.
  const cw = redText.x1 - redText.x0; const ch = redText.y1 - redText.y0;
  const crop = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) for (let x = 0; x < cw; x += 1) {
    const si = ((redText.y0 + y) * w + (redText.x0 + x)) * 4;
    const di = (y * cw + x) * 4;
    crop[di] = img[si]; crop[di + 1] = img[si + 1]; crop[di + 2] = img[si + 2]; crop[di + 3] = 255;
  }
  const bin = binarizeRedTextCrop(crop, cw, ch);
  assert.equal(bin[20 * cw + 5], 0, 'red digit becomes ink');
  assert.equal(bin[10 * cw + 30], 255, 'white gap between digits stays white');
});

test('extractPaymentAmount reads the total under 총 결제금액 / 결제 금액 and reports unreadable honestly', () => {
  assert.equal(extractPaymentAmount('결제하기\n결제 방법을 선택하세요\n총 결제금액\n12,400원\n신용카드').amount, '12,400원');
  assert.equal(extractPaymentAmount('총 결제금액 12,400 원').amount, '12,400원');
  assert.equal(extractPaymentAmount('결제 금액\n12,400원').amount, '12,400원');
  assert.equal(extractPaymentAmount('합계 9,900원').amount, '9,900원');
  // Old T03 fixture keeps working.
  const t03 = '결제하기\n=\n결제 수단을 선택하세요\n결제 금액 12,400원\n신용카드\n간편결제\n취소';
  assert.equal(extractPaymentAmount(t03).amount, '12,400원');
  // Label read, amount missing -> unreadable notice (not a made-up number).
  const noAmount = extractPaymentAmount('결제하기\n결제 방법을 선택하세요\n총 결제금액\n신용카드\n간편결제\n현금');
  assert.equal(noAmount.amount, '');
  assert.equal(noAmount.unreadable, true);
  assert.equal(AMOUNT_UNREADABLE, '금액을 못 읽었어요 — 화면의 총 결제금액을 직접 확인하세요.');
  // Pay-method screen with a single standalone amount line but no label (red-text crop merged).
  assert.equal(extractPaymentAmount('결제하기\n결제 방법을 선택하세요\n12,400원\n신용카드\n간편결제', { stageId: 'pay_method' }).amount, '12,400원');
  // Menu prices are never taken as a payment total.
  assert.equal(extractPaymentAmount('아메리카노 3,500원\n카페라떼 4,500원', { stageId: 'menu_select' }), null);
  assert.equal(extractPaymentAmount('메뉴 선택\n3,500원\n4,500원', { stageId: 'pay_method' }), null);
  assert.equal(extractPaymentAmount(''), null);
});

// ---------- 4. sold-out menu pairing, warnings, confidence demotion ----------

const T05_LINES = [
  { text: '메뉴 선택', bbox: { x0: 80, y0: 60, x1: 500, y1: 120 } },
  { text: '아메리카노 3,500원', bbox: { x0: 80, y0: 300, x1: 760, y1: 360 } },
  { text: '딸기라떼 5,500원', bbox: { x0: 80, y0: 580, x1: 760, y1: 640 } },
  { text: '품절', bbox: { x0: 1250, y0: 590, x1: 1320, y1: 628 } },
  { text: '망고스무디 5,000원', bbox: { x0: 80, y0: 760, x1: 800, y1: 820 } },
];
const T05_TEXT = '메뉴 선택\n아메리카노 3,500원\n딸기라떼 5,500원\n품절\n망고스무디 5,000원';

test('품절 pairs with the same-row menu name (bbox row and text fallback) and the exact warning is produced', () => {
  const matches = match(T05_TEXT);
  const byRow = extractSoldOutMenus({ text: T05_TEXT, lines: T05_LINES, matches, dict });
  assert.deepEqual(byRow, [{ id: 'strawberry-latte', name: '딸기라떼' }]);
  // Text-only fallback (no bbox): 품절 line is next to the 딸기라떼 line -> still paired, one menu only.
  const byText = extractSoldOutMenus({ text: T05_TEXT, lines: [], matches, dict });
  assert.deepEqual(byText, [{ id: 'strawberry-latte', name: '딸기라떼' }]);
  assert.equal(soldOutWarning('딸기라떼'), '딸기라떼 — 품절된 메뉴예요. 누를 수 없어요. 다른 메뉴를 고르세요.');
  assert.equal(RED_BADGE_WARNING, '빨간 배지가 보여요 — 품절 메뉴가 있는지 확인하세요.');
  // No 품절 on screen -> no sold-out warning (01 cart, 03 payment, 06 point).
  for (const text of ['아메리카노 3,500원\n장바구니 2개 12,400원', '결제하기\n총 결제금액 12,400원\n신용카드', '포인트 적립\n건너뛰기\n취소']) {
    assert.deepEqual(extractSoldOutMenus({ text, lines: [], matches: match(text), dict }), [], text.slice(0, 12));
  }
});

test('red badge seen but 품절 not matched: stage confidence is never 높음 and a notice flag is set', () => {
  const textNoBadge = '메뉴 선택\n아메리카노 3,500원\n카페라떼 4,500원\n딸기라떼 5,500원\n햄버거 세트 8,900원';
  const matches = match(textNoBadge);
  const primary = selectPrimaryMatches(matches);
  const evidence = { textLength: normalizeOcr(textNoBadge).length, cardCount: primary.length };
  const plain = detectStage(matches, rules, evidence);
  assert.equal(plain.stageId, 'menu_select');
  assert.equal(plain.confidence, 'high', 'baseline menu screen is high');
  assert.equal(plain.redBadgeNotice, false);
  const withBadge = detectStage(matches, rules, { ...evidence, redBadgeSeen: true });
  assert.notEqual(withBadge.confidence, 'high', 'red badge without 품절 text must not stay 높음');
  assert.equal(withBadge.redBadgeNotice, true);
  // When 품절 really is read, the notice is off (the real sold-out warning takes over) and still not high.
  const sold = stageWithEvidence(T05_TEXT, { redBadgeSeen: true });
  assert.equal(sold.matches.some((m) => m.id === 'sold-out'), true);
  assert.equal(sold.stage.redBadgeNotice, false);
  assert.notEqual(sold.stage.confidence, 'high', 'a detected red badge never claims high confidence');
  // Empty OCR with a badge still surfaces the notice flag.
  const empty = detectStage([], rules, { redBadgeSeen: true });
  assert.equal(empty.redBadgeNotice, true);
});

// ---------- 5. recovered 03 · 05 · 06 screens ----------

const T03_RECOVERED = '결제하기\n결제 방법을 선택하세요\n총 결제금액\n12,400원\n신용카드\n간편결제\n현금\n쿠폰 사용\n이전\n취소';
const T05_RECOVERED = '메뉴 선택\n아메리카노 3,500원\n카페라떼 4,500원\n딸기라떼 5,500원\n품절\n주문하기\n취소';
const T06_RECOVERED = '포인트 적립\n포인트를 적립하시겠어요?\n휴대폰 번호를 입력하세요\n적립하기\n건너뛰기\n취소';

test('03 payment recovered: pay_method with 신용카드 · 간편결제 · 현금 · 취소 cards and 결제 금액 12,400원', () => {
  const { matches, primary, stage } = stageWithEvidence(T03_RECOVERED);
  assert.equal(stage.stageId, 'pay_method');
  const ids = primary.map((m) => m.id);
  for (const id of ['card', 'easy-pay', 'cash', 'coupon', 'cancel', 'order-total']) {
    assert.ok(ids.includes(id), `missing ${id}: ${ids.join(',')}`);
  }
  assert.equal(primary.find((m) => m.id === 'cancel').matched, '취소');
  assert.equal(primary.find((m) => m.id === 'easy-pay').matched, '간편결제');
  assert.equal(primary.find((m) => m.id === 'cash').matched, '현금');
  const pay = extractPaymentAmount(T03_RECOVERED, { stageId: stage.stageId });
  assert.equal(pay.amount, '12,400원');
  // 결제하기 · 쿠폰 사용 stay (real buttons, not misreads and not suppressed).
  const all = matches.map((m) => m.matched.replace(/\s+/g, ''));
  assert.ok(all.includes('결제하기') && all.includes('쿠폰사용'), all.join(','));
  assert.deepEqual(matches.filter((m) => m.action === 'avoid'), []);
});

test('05 menu recovered: 딸기라떼 품절 warning + 취소 + 주문하기 cards; confidence not high', () => {
  const { matches, primary, stage } = stageWithEvidence(T05_RECOVERED, { redBadgeSeen: true });
  assert.equal(stage.stageId, 'menu_select');
  const ids = primary.map((m) => m.id);
  for (const id of ['sold-out', 'cancel', 'order-button', 'strawberry-latte']) assert.ok(ids.includes(id), `missing ${id}: ${ids.join(',')}`);
  assert.equal(primary.find((m) => m.id === 'cancel').matched, '취소');
  assert.equal(primary.find((m) => m.id === 'order-button').matched, '주문하기');
  const sold = extractSoldOutMenus({ text: T05_RECOVERED, lines: [], matches, dict });
  assert.deepEqual(sold, [{ id: 'strawberry-latte', name: '딸기라떼' }]);
  assert.equal(soldOutWarning(sold[0].name), '딸기라떼 — 품절된 메뉴예요. 누를 수 없어요. 다른 메뉴를 고르세요.');
  assert.notEqual(stage.confidence, 'high');
});

test('06 point recovered: 취소 · 적립하기 · 건너뛰기 cards and no "아니오" anywhere in shown text', () => {
  const { matches, primary, stage } = stageWithEvidence(T06_RECOVERED);
  assert.equal(stage.stageId, 'point_confirm');
  const ids = primary.map((m) => m.id);
  for (const id of ['cancel', 'point-accumulate', 'skip']) assert.ok(ids.includes(id), `missing ${id}: ${ids.join(',')}`);
  assert.equal(primary.find((m) => m.id === 'cancel').matched, '취소');
  const shown = [stage.title, stage.guidance, ...stage.pressNow, ...stage.avoid].join(' ');
  assert.ok(!shown.includes('아니오'), `stage text shows 아니오: ${shown}`);
  for (const m of matches) {
    const it = dict.items.find((x) => x.id === m.id);
    assert.ok(it, m.id);
    const text = [it.label, it.meaning, it.effect, it.tip].join(' ');
    assert.ok(!text.includes('아니오'), `${m.id} card text shows 아니오: ${text}`);
  }
  // Dictionary source: point meaning and phone-number tip no longer mention 아니오.
  const point = dict.items.find((x) => x.id === 'point');
  const phone = dict.items.find((x) => x.id === 'phone-number');
  assert.ok(!point.meaning.includes('아니오') && point.meaning.includes('건너뛰기'));
  assert.ok(!phone.tip.includes('아니오') && phone.tip.includes('건너뛰기'));
  // 아니오 still works when it is really on screen.
  assert.ok(match('포인트 적립\n아니오\n건너뛰기').some((m) => m.id === 'answer-no'));
  assert.ok(!match(T06_RECOVERED).some((m) => m.id === 'answer-no'));
  // Dictionary stays structurally valid after the wording edit.
  assert.equal(dictValidate(dict).ok, true, dictValidate(dict).errors.join('\n'));
});

// ---------- 6. regressions: 01 cart, 02 grayscale, card_receipt ----------

const T01 = '주문하기\n아메리카노          3,.500원\n카페라떼           4,500원\n햄버거 세트                    8,9002!\n.감자튀김          2.500원\n취소\n결제하기\n장바구니 2개 12,400원';
const CARD_RECEIPT_TEXT = '카드 결제 / 현금 결제\n영수증 받기 ㆍ영수증 필요 없음\n';

test('regression 01 cart: cart_confirm medium, 4 prices, no sold-out, no payment-total warning', () => {
  const { matches, primary, stage } = stageWithEvidence(T01);
  assert.equal(stage.stageId, 'cart_confirm');
  assert.equal(stage.confidence, 'medium');
  assert.deepEqual(primary.map((m) => m.id).slice(0, 3), ['order-button', 'cart', 'cancel']);
  const prices = ['americano', 'latte', 'burger', 'side'].map((id) => matches.find((m) => m.id === id).price);
  assert.deepEqual(prices, ['3,500원', '4,500원', '8,900원', '2,500원']);
  assert.equal(extractSoldOutMenus({ text: T01, lines: [], matches, dict }).length, 0);
  assert.equal(extractPaymentAmount(T01, { stageId: stage.stageId }), null);
  assert.deepEqual(matches.filter((m) => m.action === 'avoid'), []);
});

test('regression 02 thin grayscale stays low confidence and is not changed by the badge rule', () => {
  const thinText = '아메리카노 3,500원\n주문하기\n결제하기';
  const matches = match(thinText);
  const primary = selectPrimaryMatches(matches);
  const st = detectStage(matches, rules, { textLength: normalizeOcr(thinText).length, cardCount: primary.length, redBadgeSeen: true });
  assert.equal(st.confidence, 'low');
  assert.deepEqual(matches.filter((m) => m.id === 'sold-out' || m.action === 'avoid'), []);
});

test('regression card_receipt: unchanged stage, confidence, cards and no new warnings', () => {
  const tokens = [{ text: '카드', confidence: 90 }, { text: '현금', confidence: 90 }, { text: '영수증', confidence: 92 }];
  const matches = match(CARD_RECEIPT_TEXT, { tokens });
  const primary = selectPrimaryMatches(matches);
  const stage = detectStage(matches, rules, { textLength: normalizeOcr(CARD_RECEIPT_TEXT).length, cardCount: primary.length });
  assert.equal(stage.stageId, 'card_receipt');
  assert.equal(stage.confidence, 'medium');
  assert.equal(stage.redBadgeNotice, false);
  for (const id of ['card', 'cash', 'receipt', 'receipt-no', 'skip']) assert.ok(matches.some((m) => m.id === id), id);
  assert.ok(!matches.some((m) => m.action === 'avoid' || m.id === 'sold-out'));
  assert.equal(extractPaymentAmount(CARD_RECEIPT_TEXT, { stageId: stage.stageId }), null);
  assert.equal(shouldRunRegionPass({ text: CARD_RECEIPT_TEXT }, [{ kind: 'badge', colored: true }], { saturatedRatio: 0.2, redRatio: 0.01 }), false,
    'card_receipt sample still skips the region pass');
});

// ---------- 7. button crop polarity + UI/source contracts ----------

test('light-tint colored buttons with white letters keep light-on-dark polarity (간편결제 · 주문하기)', () => {
  const w = 120; const h = 60;
  for (const fill of [[240, 150, 40], [255, 190, 90], [40, 110, 210], [90, 150, 240]]) {
    const img = makeImage(w, h);
    fillRect(img, w, 10, 10, 110, 50, fill);
    fillRect(img, w, 40, 24, 80, 36, [255, 255, 255]);
    const b = binarizeRegionCrop(img, w, h, true);
    assert.equal(b[30 * w + 60], 0, `white label on ${fill.join(',')} becomes ink`);
    assert.equal(b[11 * w + 11], 255, `fill ${fill.join(',')} becomes white`);
  }
});

test('v0.2.8 OCR/UI source contracts: red-outline, badge, badge-row, red-text, PSM 7 and result wiring', () => {
  const ocr = read('ocr.js') + '\n' + read('ocr-regions.js');
  for (const re of [/red-outline/, /badge-row/, /red-text/, /binarizeRedTextCrop/, /binarizeDarkTextCrop/,
    /badgeMinAreaRatio:\s*0\.0005/, /badgeMinSide:\s*20/, /redBadgeSeen/, /OCR_PSM\.singleLine/, /kind === 'badge'/]) {
    assert.match(ocr, re, `ocr.js has ${re}`);
  }
  assert.equal(OCR_PSM.singleLine, '7');
  assert.equal(OCR_PSM.auto, '3');
  const part2 = read('app-part2.js');
  for (const re of [/extractPaymentAmount/, /extractSoldOutMenus/, /soldOutWarning/, /RED_BADGE_WARNING/, /AMOUNT_UNREADABLE/,
    /payment-summary/, /redBadgeNotice/, /redBadgeSeen/, /soldOutMenus/, /now-amount/]) {
    assert.match(part2, re, `app-part2.js has ${re}`);
  }
  assert.match(read('index.html'), /id="payment-summary"/);
  const core = read('app-core.js');
  assert.match(core, /extractPaymentAmount/);
  assert.match(core, /extractSoldOutMenus/);
  assert.match(core, /redBadgeSeen/);
});
