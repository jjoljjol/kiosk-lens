// Regression tests for PR #6: real colored-button kiosk screen
// (blue header "주문하기", orange "결제하기", gray "취소", 4 red prices,
//  "장바구니 2개 12,400원" on attachments/2026-12-19/29365-*.jpg).
// Covers: Tesseract PSM AUTO + inverted/channel-contrast second pass, bbox merge,
// tolerant price parsing and the resulting cards/stage/next-screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchDictionary, selectPrimaryMatches, detectStage, nextStage, visibleStageAvoids, extractCartInfo,
} from '../app-core.js';
import {
  OCR_PSM, COLOR_SATURATION_MIN, hasActionWord, luminance, grayValue, stretchLut,
  collectLines, bboxOverlapRatio, mergeOcrResults,
} from '../ocr.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const rules = JSON.parse(read('./data/stage-rules.json'));
const dictMain = JSON.parse(read('./data/kiosk-dictionary.json'));
const dictExtra = JSON.parse(read('./data/kiosk-dictionary-extra.json'));
const dict = { ...dictMain, items: [...dictMain.items, ...dictExtra.items], stageIds: rules.stages.map((s) => s.id) };

// Exact Tesseract output measured on live v0.2.3 (PSM SINGLE_BLOCK) for this photo.
const PASS1_TEXT = [
  '아메리카노          3,500원',
  '카페라떼           4,500원',
  '햄버거 세트                    8,9002!',
  '감자튀김          2.500원',
  '장바구니 2개 12,400원',
].join('\n');

// Pass 2 (inverted + channel-contrast, PSM AUTO) lines; the four name lines + cart line
// overlap pass-1 rows and the three price lines sit inside pass-1 rows, so only the
// three button lines are new after the bbox merge (measured bboxes from the real photo).
const PASS1_LINES = [
  { text: '아메리카노          3,500원', confidence: 71, bbox: { x0: 72, y0: 231, x1: 805, y1: 286 }, words: [{ text: '아메리카노', confidence: 96, bbox: { x0: 72, y0: 231, x1: 307, y1: 281 } }] },
  { text: '카페라떼           4,500원', confidence: 90, bbox: { x0: 72, y0: 417, x1: 805, y1: 471 }, words: [{ text: '카페라떼', confidence: 92, bbox: { x0: 72, y0: 417, x1: 258, y1: 466 } }] },
  { text: '햄버거 세트                    8,9002!', confidence: 92, bbox: { x0: 72, y0: 601, x1: 805, y1: 656 }, words: [{ text: '햄버거', confidence: 96, bbox: { x0: 72, y0: 601, x1: 209, y1: 651 } }, { text: '세트', confidence: 97, bbox: { x0: 226, y0: 602, x1: 319, y1: 651 } }] },
  { text: '감자튀김          2.500원', confidence: 87, bbox: { x0: 55, y0: 747, x1: 845, y1: 841 }, words: [{ text: '감자튀김', confidence: 92, bbox: { x0: 55, y0: 787, x1: 256, y1: 836 } }] },
  { text: '장바구니 2개 12,400원', confidence: 91, bbox: { x0: 41, y0: 1143, x1: 440, y1: 1186 }, words: [{ text: '장바구니', confidence: 93, bbox: { x0: 41, y0: 1143, x1: 183, y1: 1181 } }] },
];
const PASS2_LINES = [
  { text: '주문하기', confidence: 94, bbox: { x0: 43, y0: 56, x1: 269, y1: 117 }, words: [{ text: '주문하기', confidence: 94, bbox: { x0: 43, y0: 56, x1: 269, y1: 117 } }] },
  { text: '아메리카노', confidence: 96, bbox: { x0: 72, y0: 232, x1: 307, y1: 281 }, words: [{ text: '아메리카노', confidence: 96, bbox: { x0: 72, y0: 232, x1: 307, y1: 281 } }] },
  { text: '카페라떼', confidence: 92, bbox: { x0: 72, y0: 417, x1: 258, y1: 466 }, words: [{ text: '카페라떼', confidence: 92, bbox: { x0: 72, y0: 417, x1: 258, y1: 466 } }] },
  { text: '햄버거 세트', confidence: 96, bbox: { x0: 72, y0: 602, x1: 319, y1: 651 }, words: [{ text: '햄버거', confidence: 96, bbox: { x0: 72, y0: 602, x1: 209, y1: 651 } }, { text: '세트', confidence: 97, bbox: { x0: 226, y0: 602, x1: 319, y1: 651 } }] },
  { text: '감자튀김', confidence: 94, bbox: { x0: 72, y0: 787, x1: 256, y1: 836 }, words: [{ text: '감자튀김', confidence: 94, bbox: { x0: 72, y0: 787, x1: 256, y1: 836 } }] },
  { text: '취소', confidence: 96, bbox: { x0: 113, y0: 1018, x1: 211, y1: 1070 }, words: [{ text: '취소', confidence: 96, bbox: { x0: 113, y0: 1018, x1: 211, y1: 1070 } }] },
  { text: '장바구니 2개 12,400원', confidence: 84, bbox: { x0: 41, y0: 1143, x1: 440, y1: 1186 }, words: [{ text: '장바구니', confidence: 93, bbox: { x0: 41, y0: 1143, x1: 183, y1: 1181 } }] },
  { text: '3.500원', confidence: 78, bbox: { x0: 651, y0: 243, x1: 805, y1: 280 }, words: [{ text: '3.500', confidence: 65, bbox: { x0: 651, y0: 243, x1: 766, y1: 280 } }] },
  { text: '4.500원', confidence: 78, bbox: { x0: 651, y0: 428, x1: 805, y1: 465 }, words: [{ text: '4.500', confidence: 65, bbox: { x0: 651, y0: 428, x1: 766, y1: 465 } }] },
  { text: '8.900원', confidence: 75, bbox: { x0: 652, y0: 610, x1: 805, y1: 656 }, words: [{ text: '8.900', confidence: 60, bbox: { x0: 652, y0: 610, x1: 766, y1: 656 } }] },
  { text: '2,5002', confidence: 47, bbox: { x0: 652, y0: 796, x1: 805, y1: 841 }, words: [{ text: '2,5002', confidence: 47, bbox: { x0: 652, y0: 796, x1: 805, y1: 841 } }] },
  { text: '결제하기', confidence: 94, bbox: { x0: 548, y0: 1018, x1: 746, y1: 1071 }, words: [{ text: '결제하기', confidence: 94, bbox: { x0: 548, y0: 1018, x1: 746, y1: 1071 } }] },
];

function match(text, options = {}) {
  return matchDictionary(text, dict, { topN: 12, minScore: 0.6, ...options });
}

// ---------- 1. OCR config / preprocessing helpers ----------

test('OCR passes use explicit PSM: SINGLE_BLOCK first, AUTO layout pass for the colored buttons', () => {
  assert.deepEqual(OCR_PSM, { singleBlock: '6', auto: '3', singleLine: '7' });
  const src = read('ocr.js');
  assert.match(src, /OCR_PSM\.singleBlock/);
  assert.match(src, /OCR_PSM\.auto/);
  assert.match(src, /tessedit_pageseg_mode: psm/, 'PSM is passed per recognize() call');
  assert.match(src, /colorContrast: true, invert: true/, 'second pass inverts saturated colored buttons');
  assert.match(src, /min\(R,G,B\)|Math\.min\(r, g, b\)/);
  assert.match(src, /hasActionWord\(result\.text\)/);
});

test('hasActionWord only triggers the layout pass when pass 1 has no action word', () => {
  assert.equal(hasActionWord(PASS1_TEXT), false, 'real photo pass-1 text has menus+cart only');
  assert.equal(hasActionWord('카드 결제\n현금 결제\n영수증 받기 ㆍ영수증 필요 없음'), true, 'kiosk_sample keeps single pass');
  assert.equal(hasActionWord('카페 주문 키오스크\n취소\n결제하기'), true, 'reviewer_white keeps single pass');
  for (const w of ['주문하기', '결제하기', '취소', '확인', '다음', '이전', '처음으로', '시작하기', '건너뛰기', '매장', '포장']) {
    assert.equal(hasActionWord(w), true, w);
  }
  assert.equal(hasActionWord(''), false);
  assert.equal(hasActionWord(null), false);
});

test('grayValue uses luminance for neutral pixels and min(R,G,B) for saturated colored pixels', () => {
  assert.equal(luminance(255, 255, 255), 255);
  assert.equal(luminance(0, 0, 0), 0);
  assert.equal(grayValue(240, 240, 240, false), 240);
  assert.equal(grayValue(240, 140, 0, false), 154, 'plain luminance of the orange button');
  assert.equal(grayValue(240, 140, 0, true), 0, 'channel contrast: orange background -> darkest channel');
  assert.equal(grayValue(30, 90, 160, true), 30, 'channel contrast: blue header -> darkest channel');
  assert.equal(grayValue(201, 42, 39, true), 39, 'channel contrast: red price text -> darkest channel');
  assert.equal(grayValue(240, 240, 240, true), 240, 'neutral gray is unchanged');
  assert.equal(grayValue(255, 255, 255, true), 255);
  assert.ok(COLOR_SATURATION_MIN > 0 && COLOR_SATURATION_MIN < 128);
});

test('stretchLut performs a 2%..98% auto-levels stretch', () => {
  const hist = new Uint32Array(256);
  hist[100] = 900; hist[140] = 100; // 10% of pixels at 140, 90% at 100 (low-contrast screen)
  const lut = stretchLut(hist, 1000);
  assert.equal(lut[100], 0);
  assert.equal(lut[140], 255);
  assert.ok(Math.abs(lut[120] - 128) <= 1);
  const full = new Uint32Array(256);
  full[0] = 30; full[255] = 940; full[100] = 30;
  const lut2 = stretchLut(full, 1000);
  assert.equal(lut2[0], 0);
  assert.equal(lut2[100], 100);
  assert.equal(lut2[255], 255);
});

// ---------- 2. 두 패스 병합 (bbox 중복 제거) ----------

test('collectLines keeps line text, confidence, bbox and words from Tesseract v6 blocks', () => {
  const v6 = {
    blocks: [{
      paragraphs: [{
        lines: [{
          text: '결제하기\n', confidence: 94,
          bbox: { x0: 548, y0: 1018, x1: 746, y1: 1071 },
          words: [{ text: '결 제 하 기', confidence: 93, bbox: { x0: 548, y0: 1018, x1: 746, y1: 1071 } }],
        }],
      }],
    }],
    text: '결제하기\n',
  };
  const lines = collectLines(v6);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, '결제하기');
  assert.equal(lines[0].confidence, 94);
  assert.deepEqual(lines[0].bbox, { x0: 548, y0: 1018, x1: 746, y1: 1071 });
  assert.equal(lines[0].words[0].text, '결 제 하 기');
  assert.deepEqual(collectLines(null), []);
});

test('bboxOverlapRatio counts contained lines as duplicates', () => {
  const row = { x0: 72, y0: 231, x1: 805, y1: 286 };
  const price = { x0: 651, y0: 243, x1: 805, y1: 280 };
  const next = { x0: 43, y0: 56, x1: 269, y1: 117 };
  assert.equal(bboxOverlapRatio(row, price), 1);
  assert.equal(bboxOverlapRatio(row, next), 0);
  assert.equal(bboxOverlapRatio(null, row), 0);
});

test('mergeOcrResults adds only new lines/words from the inverted pass (buttons) and drops overlaps', () => {
  const primary = {
    text: PASS1_TEXT,
    tokens: [{ text: '아메리카노', confidence: 96 }, { text: '3,500', confidence: 70 }, { text: '장바구니', confidence: 93 }],
    lines: PASS1_LINES,
    confidence: 86,
  };
  const secondary = {
    text: '주문하기\n...',
    tokens: [{ text: '주문하기', confidence: 94 }, { text: '취소', confidence: 96 }, { text: '결제하기', confidence: 94 }, { text: '아메리카노', confidence: 96 }],
    lines: PASS2_LINES,
    confidence: 86,
  };
  const merged = mergeOcrResults(primary, secondary);
  assert.equal(merged.text, [
    '주문하기',
    '아메리카노          3,500원',
    '카페라떼           4,500원',
    '햄버거 세트                    8,9002!',
    '감자튀김          2.500원',
    '취소',
    '결제하기',
    '장바구니 2개 12,400원',
  ].join('\n'));
  // The menu rows and their price lines were read by pass 1 already: no duplicates.
  assert.equal(merged.lines.filter((l) => l.text.includes('아메리카노')).length, 1);
  assert.equal(merged.lines.filter((l) => l.text.includes('3.500원')).length, 0);
  // New button words are appended to the token list for confidence weighting.
  const texts = merged.tokens.map((t) => t.text);
  assert.ok(texts.includes('결제하기'));
  assert.ok(texts.includes('취소'));
  assert.ok(!texts.includes('4.500원'));
  // Merging the same pass again changes nothing.
  const again = mergeOcrResults(merged, secondary);
  assert.equal(again.text, merged.text);
});

// ---------- 3. 실제 사진 최종 결과 ----------

const REAL_OCR_TEXT = [
  '주문하기',
  '아메리카노          3,.500원',
  '카페라떼           4,500원',
  '햄버거 세트                    8,9002!',
  '.감자튀김          2.500원',
  '취소',
  '결제하기',
  '장바구니 2개 12,400원',
].join('\n');

test('real photo: 결제하기 · 취소 · 장바구니 cards are present, core buttons first', () => {
  const matches = match(REAL_OCR_TEXT);
  const primary = selectPrimaryMatches(matches);
  const ids = primary.map((m) => m.id);
  assert.deepEqual(ids.slice(0, 3), ['order-button', 'cart', 'cancel']);
  for (const id of ['order-button', 'cart', 'cancel', 'americano', 'latte', 'burger', 'side']) {
    assert.ok(ids.includes(id), `missing ${id}: ${ids.join(',')}`);
  }
  assert.equal(primary.find((m) => m.id === 'order-button').matched, '결제하기');
  assert.equal(primary.find((m) => m.id === 'cart').matched, '장바구니');
  assert.equal(primary.find((m) => m.id === 'cancel').matched, '취소');
  assert.equal(primary.find((m) => m.id === 'burger').matched, '햄버거 세트');
});

test('real photo: all four menu prices attach despite the mangled 원 suffix', () => {
  const matches = match(REAL_OCR_TEXT);
  const priceOf = (id) => (matches.find((m) => m.id === id) || {}).price;
  assert.equal(priceOf('americano'), '3,500원');
  assert.equal(priceOf('latte'), '4,500원');
  assert.equal(priceOf('burger'), '8,900원');
  assert.equal(priceOf('side'), '2,500원');
  assert.equal(extractCartInfo(REAL_OCR_TEXT).amount, '12,400원');
  assert.equal(extractCartInfo(REAL_OCR_TEXT).count, 2);
  assert.equal(extractCartInfo(REAL_OCR_TEXT).text, '2개 · 12,400원');
});

test('real photo: stage is cart_confirm with 보통 confidence, next screen is point_confirm (no HOT/ICE)', () => {
  const matches = match(REAL_OCR_TEXT);
  const st = detectStage(matches, rules);
  assert.equal(st.stageId, 'cart_confirm');
  assert.equal(st.title, '고른 메뉴를 확인하고 주문하는 화면이에요');
  assert.equal(st.confidence, 'medium');
  const nx = nextStage(st.stageId, rules);
  assert.equal(nx.stageId, 'point_confirm');
  assert.match(nx.title, /포인트 적립/);
  assert.ok(!/HOT|ICE/.test(JSON.stringify(nx)), 'next guide must not predict HOT/ICE');
  // 품절 0건 · "누르지 마세요" 없음
  assert.deepEqual(matches.filter((m) => m.action === 'avoid').map((m) => m.id), []);
  assert.ok(!matches.some((m) => m.id === 'sold-out' || m.id === 'zero-pay'));
  assert.deepEqual(visibleStageAvoids(st.avoid || [], REAL_OCR_TEXT), []);
  assert.ok(!REAL_OCR_TEXT.includes('품절'));
});

test('pass-1-only OCR text still yields cart_confirm once 결제하기 is read (PR #6 core cause)', () => {
  // What v0.2.3 showed: same photo without the AUTO pass -> 결제하기/취소/주문하기 missing -> menu_select.
  const oldMatches = match(PASS1_TEXT);
  const oldStage = detectStage(oldMatches, rules);
  assert.equal(oldStage.stageId, 'menu_select', 'reproduces the pre-fix wrong stage');
  assert.ok(!oldMatches.some((m) => m.id === 'order-button' || m.id === 'cancel'));
  // With the joined pass-2 buttons the same text becomes cart_confirm.
  const fixed = detectStage(match(`${PASS1_TEXT}\n주문하기\n취소\n결제하기`), rules);
  assert.equal(fixed.stageId, 'cart_confirm');
  assert.equal(fixed.confidence, 'medium');
});

// ---------- 4. OCR 가격 노이즈 허용 ----------

test('price parsing tolerates mangled 원 suffixes and separator noise', () => {
  const cases = [
    ['아메리카노 3,500원', 'americano', '3,500원'],
    ['아메리카노 3,.500원', 'americano', '3,500원'],
    ['아메리카노 3,500 원', 'americano', '3,500원'],
    ['아메리카노 3,5002', 'americano', '3,500원'],
    ['카페라떼 4,5002!', 'latte', '4,500원'],
    ['카페라떼 4,5007!', 'latte', '4,500원'],
    ['햄버거 세트 8,9002!', 'burger', '8,900원'],
    ['감자튀김 2.500원', 'side', '2,500원'],
    ['감자튀김 2,5002', 'side', '2,500원'],
    ['감자튀김 2,.500원', 'side', '2,500원'],
  ];
  for (const [text, id, price] of cases) {
    const m = match(text);
    assert.equal((m.find((x) => x.id === id) || {}).price, price, `${text} -> ${id}`);
  }
  assert.equal(extractCartInfo('장바구니 2개 12,4002!').amount, '12,400원');
  assert.equal(extractCartInfo('장바구니 2개 12,400 원').amount, '12,400원');
});

test('two prices on one line are never merged into one huge number', () => {
  const text = '아메리카노 3,5002 4,500원';
  const m = match(text);
  // 3,500 goes to the name before it; 4,500원 is a second price candidate, not part of 3,500.
  assert.equal((m.find((x) => x.id === 'americano') || {}).price, '3,500원');
});

test('name-only column and price-only column blocks are paired in reading order', () => {
  const text = [
    '아메리카노',
    '카페라떼',
    '햄버거 세트',
    '감자튀김',
    '장바구니 2개 12,400원',
    '3,500원',
    '4,500원',
    '8,900원',
    '2,500원',
  ].join('\n');
  const m = match(text);
  assert.equal((m.find((x) => x.id === 'americano') || {}).price, '3,500원');
  assert.equal((m.find((x) => x.id === 'latte') || {}).price, '4,500원');
  assert.equal((m.find((x) => x.id === 'burger') || {}).price, '8,900원');
  assert.equal((m.find((x) => x.id === 'side') || {}).price, '2,500원');
});
