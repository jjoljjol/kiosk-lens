// Regression tests for PR #4: static "품절" removal, guaranteed core action cards,
// cart_confirm priority + honest confidence, and price extraction for menu cards.
// Reviewer screen: 아메리카노·카페라떼·햄버거 세트 8,900원·감자튀김 2,500원
//                  + "장바구니 2개 12,400원" + 취소 / 결제하기.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchDictionary, selectPrimaryMatches, detectStage, nextStage, visibleStageAvoids,
  normalizeOcr, CORE_ACTION_ORDER,
} from '../app-core.js';

const root = new URL('../', import.meta.url);
const rules = JSON.parse(readFileSync(new URL('./data/stage-rules.json', root), 'utf8'));
const dictMain = JSON.parse(readFileSync(new URL('./data/kiosk-dictionary.json', root), 'utf8'));
const dictExtra = JSON.parse(readFileSync(new URL('./data/kiosk-dictionary-extra.json', root), 'utf8'));
const dict = { ...dictMain, items: [...dictMain.items, ...dictExtra.items], stageIds: rules.stages.map((s) => s.id) };

// Real Tesseract output shape for the reviewer's 4-menu screen (2-column grid, price line below the names).
const REVIEWER_OCR = [
  '카페 주문 키오스크',
  '아메리카노           카페라떼',
  '4,500원                5,000원',
  '햄버거 세트           감자튀김',
  '8,900원                2,.500원',
  '장바구니 2개             12,400원',
  '취소                결제하기',
].join('\n');

const REVIEWER_TEXT = '아메리카노 4,500원\n카페라떼 5,000원\n햄버거 세트 8,900원\n감자튀김 2,500원\n장바구니 2개  12,400원\n취소\n결제하기';

// Tokens as Tesseract reported them; the core button letters were split/low-confidence in the reviewer run.
const TOKENS = [
  ['카페', 96], ['주문', 93], ['키', 92], ['오', 91], ['스크', 96],
  ['아메리카노', 95], ['카', 93], ['페', 92], ['라떼', 91], ['4,500', 88], ['원', 89], ['5,000', 91], ['원', 88],
  ['햄버거', 96], ['세트', 96], ['감', 93], ['자', 91], ['튀김', 90], ['8,900', 82], ['원', 89], ['2,.500', 35], ['원', 92],
  ['장바구니', 93], ['2', 93], ['개', 93], ['12,400', 86], ['원', 92],
  ['취소', 30], ['결', 25], ['제', 25], ['하기', 25],
].map(([text, confidence]) => ({ text, confidence }));

function match(text, options = {}) {
  return matchDictionary(text, dict, { tokens: TOKENS, topN: 12, minScore: 0.6, ...options });
}

// ---------- 1. 원본에 없는 "품절" 같은 정적 avoid 제거 ----------

test('stage rules: menu_select no longer hard-codes 품절 or the unfounded "메뉴 분류" tip', () => {
  const menu = rules.stages.find((s) => s.id === 'menu_select');
  assert.deepEqual(menu.avoid, []);
  assert.ok(!menu.guidance.includes('메뉴 분류'));
  assert.ok(!/품절/.test(JSON.stringify(menu)));
});

test('visibleStageAvoids only keeps cautions whose exact term is in the OCR text', () => {
  assert.deepEqual(visibleStageAvoids(['품절'], REVIEWER_OCR), []);
  assert.deepEqual(visibleStageAvoids(['주문 취소', '처음으로'], REVIEWER_OCR), []);
  assert.deepEqual(visibleStageAvoids(['품절'], '품절임박 상품'), []);
  assert.deepEqual(visibleStageAvoids(['품절'], '품질 좋은 상품'), []);
  assert.deepEqual(visibleStageAvoids(['품절'], '아메리카노\n품절\n카페라떼'), ['품절']);
  assert.deepEqual(visibleStageAvoids(['주문 취소', '처음으로'], '주문 취소   처음으로'), ['주문 취소', '처음으로']);
  assert.deepEqual(visibleStageAvoids(['적립하기 (포인트를 쌓을 때만)'], '포인트 적립 적립하기 건너뛰기'), ['적립하기 (포인트를 쌓을 때만)']);
  assert.deepEqual(visibleStageAvoids(['샷 추가 (진하게 마실 때만)'], '샷 추가 시럽 추가'), ['샷 추가 (진하게 마실 때만)']);
  // The reviewer screen's stage cautions disappear, and no OCR-matched avoid item exists either.
  const st = detectStage(match(REVIEWER_OCR), rules);
  assert.deepEqual(visibleStageAvoids(st.avoid, REVIEWER_OCR), []);
  const avoidHits = match(REVIEWER_OCR).filter((m) => m.action === 'avoid');
  assert.deepEqual(avoidHits.map((m) => m.id), []);
  assert.ok(!match(REVIEWER_OCR).some((m) => m.id === 'sold-out' || m.id === 'order-cancel' || m.id === 'payment-cancel'));
});

test('renderResult hides the avoid box entirely when nothing is visible in the OCR text', () => {
  const part2 = readFileSync(new URL('./app-part2.js', root), 'utf8');
  assert.match(part2, /visibleStageAvoids\(st\.avoid \|\| \[\], r\.text\)/);
  assert.match(part2, /if \(!unique\.length\) \{\s*avoidBox\.hidden = true;\s*\}/);
});

// ---------- 2. 결제하기 · 취소 · 장바구니 설명 카드 필수 포함 ----------

test('reviewer screen: 결제하기 · 장바구니 · 취소 cards are present and first even with shaky tokens', () => {
  for (const options of [{}, { tokens: [] }, { tokens: TOKENS }]) {
    const matches = match(REVIEWER_OCR, options);
    const primary = selectPrimaryMatches(matches);
    const ids = primary.map((m) => m.id);
    for (const id of ['order-button', 'cart', 'cancel']) assert.ok(ids.includes(id), `missing core ${id}: ${ids.join(',')}`);
    assert.equal(ids[0], 'order-button');
    assert.equal(ids[1], 'cart');
    assert.equal(ids[2], 'cancel');
    assert.equal(primary.find((m) => m.id === 'order-button').matched, '결제하기');
    assert.equal(primary.find((m) => m.id === 'cancel').matched, '취소');
    assert.equal(primary.find((m) => m.id === 'cart').matched, '장바구니');
  }
  // Core buttons keep their order defined in CORE_ACTION_ORDER.
  assert.deepEqual(CORE_ACTION_ORDER, ['order-button', 'cart', 'cancel']);
});

test('menu items can never push core buttons out of the top-N cap', () => {
  const crowded = [
    '아메리카노 카페라떼 햄버거 세트 감자튀김',
    '에이드 피자 치킨 라면 떡볶이 샌드위치 샐러드 파스타',
    '수프 베이글 도너츠 쿠키 토스트 핫도그',
    '장바구니 2개 12,400원',
    '취소 결제하기',
  ].join('\n');
  for (const topN of [3, 5, 12]) {
    const matches = match(crowded, { topN });
    const ids = matches.map((m) => m.id);
    for (const core of ['order-button', 'cart', 'cancel']) assert.ok(ids.includes(core), `topN=${topN} lost ${core}: ${ids.join(',')}`);
    const primary = selectPrimaryMatches(matches).map((m) => m.id);
    assert.deepEqual(primary.slice(0, 3), ['order-button', 'cart', 'cancel'], `topN=${topN}: ${primary.join(',')}`);
  }
});

test('이전 · 처음으로 core words are included when matched', () => {
  const m = matchDictionary('이전', dict, { topN: 3 });
  const p = selectPrimaryMatches(m);
  assert.ok(p.some((x) => x.id === 'cancel' && x.core));
  const m2 = matchDictionary('처음으로', dict, { topN: 3 });
  assert.ok(selectPrimaryMatches(m2).some((x) => x.id === 'cancel' && x.core));
});

// ---------- 3. cart_confirm 최우선 판정 + 확신도 정직화 + 다음 화면 ----------

test('reviewer screen is judged cart_confirm (not menu_select) with honest "medium" confidence', () => {
  for (const text of [REVIEWER_OCR, REVIEWER_TEXT]) {
    const st = detectStage(match(text), rules);
    assert.equal(st.stageId, 'cart_confirm', `got ${st.stageId}`);
    assert.notEqual(st.stageId, 'menu_select');
    assert.equal(st.confidence, 'medium', 'mixed menu + payment signals must not claim high');
    assert.ok(!st.guidance.includes('메뉴 분류'));
    const nx = nextStage(st.stageId, rules);
    assert.ok(nx);
    assert.equal(nx.stageId, 'point_confirm');
    assert.ok(!/HOT|ICE|크기/.test(nx.title + nx.guidance + nx.pressNow.join(' ')), 'no HOT/ICE prediction after cart');
    assert.match(nx.title, /적립/);
  }
});

test('cart + 결제하기 beats 10 menu items and stays cart_confirm; menu-only stays menu_select', () => {
  const heavy = '아메리카노 카페라떼 햄버거 세트 감자튀김 에이드 피자 치킨 라면 떡볶이 샌드위치 샐러드 장바구니 2개 12,400원 결제하기';
  const st = detectStage(match(heavy), rules);
  assert.equal(st.stageId, 'cart_confirm');
  assert.notEqual(st.confidence, 'high');

  const menuOnly = detectStage(match('아메리카노 카페라떼 햄버거 세트 감자튀김'), rules);
  assert.equal(menuOnly.stageId, 'menu_select');
  const pureCart = detectStage(matchDictionary('장바구니 합계 결제하기', dict), rules);
  assert.equal(pureCart.stageId, 'cart_confirm');
});

// ---------- 4. 복합 메뉴 · 감자튀김 가격 추출 보강 ----------

test('reviewer screen: every menu card gets its price (including 햄버거 세트 8,900원 · 감자튀김 2,500원)', () => {
  for (const text of [REVIEWER_OCR, REVIEWER_TEXT]) {
    const matches = match(text, { topN: 30 });
    const priceOf = (id) => (matches.find((m) => m.id === id) || {}).price;
    assert.equal(priceOf('americano'), '4,500원');
    assert.equal(priceOf('latte'), '5,000원');
    assert.equal(priceOf('burger'), '8,900원');
    assert.equal(priceOf('side'), '2,500원');
  }
  // OCR noise "2,.500원" is normalized to 2,500원.
  assert.equal(match(REVIEWER_OCR, { topN: 30 }).find((m) => m.id === 'side').price, '2,500원');
});

test('prices attach on same line, multi-column line, and adjacent name/price lines', () => {
  const sameLine = matchDictionary(REVIEWER_TEXT.replace(/\n/g, ' '), dict, { topN: 30 });
  assert.equal(sameLine.find((m) => m.id === 'burger').price, '8,900원');
  const inline = matchDictionary('아메리카노 4,500원 카페라떼 5,000원\n햄버거 세트 8,900원\n감자튀김 2,500원', dict, { topN: 30 });
  assert.equal(inline.find((m) => m.id === 'americano').price, '4,500원');
  assert.equal(inline.find((m) => m.id === 'latte').price, '5,000원');
  assert.equal(inline.find((m) => m.id === 'burger').price, '8,900원');
  assert.equal(inline.find((m) => m.id === 'side').price, '2,500원');
  const stacked = matchDictionary('아메리카노\n4,500원\n햄버거 세트\n8,900원\n감자튀김\n2,500원', dict, { topN: 30 });
  assert.equal(stacked.find((m) => m.id === 'americano').price, '4,500원');
  assert.equal(stacked.find((m) => m.id === 'burger').price, '8,900원');
  assert.equal(stacked.find((m) => m.id === 'side').price, '2,500원');
  // Names all first, then prices (column-major OCR) pair in order; cart total never leaks onto a menu.
  const columnMajor = matchDictionary('아메리카노 카페라떼\n4,500원 5,000원\n장바구니 2개 12,400원', dict, { topN: 30 });
  assert.equal(columnMajor.find((m) => m.id === 'americano').price, '4,500원');
  assert.equal(columnMajor.find((m) => m.id === 'latte').price, '5,000원');
  const noLeak = matchDictionary('아메리카노\n장바구니 2개 12,400원', dict, { topN: 30 });
  assert.ok(!noLeak.find((m) => m.id === 'americano').price);
});

test('"품절" is never produced for the reviewer screen; normalizeOcr sanity unchanged', () => {
  assert.ok(!normalizeOcr(REVIEWER_OCR).includes('품절'));
  const m = match(REVIEWER_OCR, { topN: 30 });
  assert.ok(!m.some((x) => x.id === 'sold-out'));
  assert.ok(m.some((x) => x.id === 'order-button' && x.core));
  // The real word on screen still triggers the strict warning.
  const real = matchDictionary('아메리카노 품절', dict, { topN: 30, tokens: [{ text: '품절', confidence: 95 }] });
  assert.ok(real.some((x) => x.id === 'sold-out' && x.action === 'avoid'));
});
