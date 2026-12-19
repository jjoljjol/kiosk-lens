// Regression tests for the 5 OCR matching defects fixed in PR #3.
// Synthetic kiosk screen: 4 menu items + "장바구니 2개 12,400원" + 취소 / 결제하기.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchDictionary, detectStage, selectPrimaryMatches, extractCartInfo, ttsUiState, isRiskItem,
  normalizeOcr, RISK_MIN_SCORE, RISK_MIN_CONF,
} from '../app-core.js';

const root = new URL('../', import.meta.url);
const rules = JSON.parse(readFileSync(new URL('./data/stage-rules.json', root), 'utf8'));
const dictMain = JSON.parse(readFileSync(new URL('./data/kiosk-dictionary.json', root), 'utf8'));
const dictExtra = JSON.parse(readFileSync(new URL('./data/kiosk-dictionary-extra.json', root), 'utf8'));
const dict = { ...dictMain, items: [...dictMain.items, ...dictExtra.items], stageIds: rules.stages.map((s) => s.id) };

// OCR text read from the synthetic kiosk screen (photo → Tesseract kor+eng).
const SYNTH_OCR = [
  '버거 주문 키오스크',
  '햄버거 세트        지즈버거',
  '7,500원                4,900원',
  '감자튀김               콜라',
  '2.500원                2.000원',
  '장바구니 2개             12,400원',
  '취소                결제하기',
].join('\n');

const SYNTH_TEXT = '햄버거 세트 7,500원\n치즈버거 4,900원\n감자튀김 2,500원\n콜라 2,000원\n장바구니 2개  12,400원\n취소\n결제하기';

function idsOf(text, options) {
  return matchDictionary(text, dict, { topN: 30, minScore: 0.6, ...(options || {}) }).map((m) => m.id);
}

// ---------- 1. 위험 오매칭 차단 (0원 결제, 품절) ----------

test('synthetic screen: 0원 결제 and 품절 never appear', () => {
  for (const text of [SYNTH_OCR, SYNTH_TEXT]) {
    const ids = idsOf(text);
    assert.ok(!ids.includes('zero-pay'), `zero-pay must not match: ${ids.join(',')}`);
    assert.ok(!ids.includes('sold-out'), `sold-out must not match: ${ids.join(',')}`);
  }
});

test('numeric boundary: price tails (12,400원 / 4,000원) never match 0원, lone 0원 does', () => {
  for (const price of ['12,400원', '4,000원', '2,000원', '7,500원', '100원', '10원', '12,400 원']) {
    assert.ok(!idsOf(price).includes('zero-pay'), `${price} must not match zero-pay`);
  }
  assert.ok(idsOf('0원').includes('zero-pay'));
  assert.ok(idsOf('0원 결제').includes('zero-pay'));
  // Standalone 0원 next to real prices still matches.
  assert.ok(idsOf('아메리카노 4,500원 0원 결제').includes('zero-pay'));
});

test('품절 requires an exact whole word: fuzzy neighbours and low-confidence noise are dropped', () => {
  assert.ok(idsOf('품절').includes('sold-out'));
  assert.ok(idsOf('품절 상품').includes('sold-out'));
  for (const noise of ['품질', '풍절', '품졸', '품절임박', '상품절차']) {
    assert.ok(!idsOf(noise).includes('sold-out'), `${noise} must not match sold-out`);
  }
  // Low-confidence OCR token for 품절 is excluded instead of shown as a warning.
  const low = matchDictionary('품절', dict, { tokens: [{ text: '품절', confidence: 30 }] });
  assert.ok(!low.some((m) => m.id === 'sold-out'));
  // High confidence token (real 품절 badge) still matches.
  const high = matchDictionary('품절', dict, { tokens: [{ text: '품절', confidence: 95 }] });
  assert.ok(high.some((m) => m.id === 'sold-out' && m.score >= RISK_MIN_SCORE));
});

test('dangerous items (결제 취소 / 주문 취소 / 0원) use strict threshold and exact boundary', () => {
  assert.ok(isRiskItem(dict.items.find((it) => it.id === 'sold-out')));
  assert.ok(isRiskItem(dict.items.find((it) => it.id === 'zero-pay')));
  assert.ok(isRiskItem(dict.items.find((it) => it.id === 'payment-cancel')));
  assert.equal(RISK_MIN_SCORE > 0.78, true);
  assert.equal(RISK_MIN_CONF >= 0.7, true);
  assert.ok(idsOf('결제 취소').includes('payment-cancel'));
  assert.ok(idsOf('주문 취소').includes('order-cancel'));
  // Fuzzy noise around 결제 취소 must not create a risk card.
  assert.ok(!idsOf('결제 취쇼').includes('payment-cancel'));
  const low = matchDictionary('결제 취소', dict, { tokens: [{ text: '결제', confidence: 40 }, { text: '취소', confidence: 35 }] });
  assert.ok(!low.some((m) => m.id === 'payment-cancel'));
});

// ---------- 2. 핵심 버튼 노출 (결제하기 · 취소 · 주문하기 · 장바구니) ----------

test('synthetic screen: 결제하기, 장바구니, 취소 are primary cards, core buttons first', () => {
  const matches = matchDictionary(SYNTH_OCR, dict, { topN: 30, minScore: 0.6 });
  const primary = selectPrimaryMatches(matches);
  const ids = primary.map((m) => m.id);
  assert.ok(ids.includes('order-button'));
  assert.ok(ids.includes('cart'));
  assert.ok(ids.includes('cancel'));
  const order = primary.find((m) => m.id === 'order-button');
  const cart = primary.find((m) => m.id === 'cart');
  const cancel = primary.find((m) => m.id === 'cancel');
  assert.equal(order.matched, '결제하기');
  assert.equal(cart.matched, '장바구니');
  assert.equal(cancel.matched, '취소');
  assert.equal(order.core, true);
  // Core action buttons come before ordinary menu cards.
  assert.equal(ids[0], 'order-button');
  assert.ok(ids.indexOf('order-button') < ids.indexOf('burger'));
  assert.ok(ids.indexOf('cart') < ids.indexOf('burger'));
  assert.ok(ids.indexOf('cancel') < ids.indexOf('burger'));
});

test('core buttons tolerate 1-jamo OCR near-miss and 결제 취소 no longer creates 취소 card', () => {
  const near = matchDictionary('결재하기', dict, { topN: 10 });
  const primary = selectPrimaryMatches(near);
  assert.ok(primary.some((m) => m.id === 'order-button'), '결재하기 near-miss still surfaces');
  // "주문 취소" must not also be read as the generic 취소 core button.
  const cancelIds = matchDictionary('주문 취소', dict, { topN: 10 }).map((m) => m.id);
  assert.ok(cancelIds.includes('order-cancel'));
  assert.ok(!cancelIds.includes('cancel'));
  // "결제 수단" must not surface a 결제하기 card.
  const payIds = matchDictionary('결제 수단 선택', dict, { topN: 10 }).map((m) => m.id);
  assert.ok(payIds.includes('pay-method'));
  assert.ok(!payIds.includes('order-button'));
});

// ---------- 3. 단계 오판정 (결제/장바구니 확인 우선, 엄격한 확신도) ----------

test('synthetic screen is judged as cart_confirm, not menu_select', () => {
  for (const text of [SYNTH_OCR, SYNTH_TEXT]) {
    const matches = matchDictionary(text, dict, { topN: 30, minScore: 0.6 });
    const st = detectStage(matches, rules);
    assert.equal(st.stageId, 'cart_confirm', `got ${st.stageId}`);
    assert.notEqual(st.stageId, 'menu_select');
    assert.ok(st.pressNow.length > 0);
  }
});

test('결제하기 + 장바구니 beats many menu items, and conflicting signals are not "high"', () => {
  const text = '아메리카노 라떼 피자 치킨 버거 세트 추천 메뉴 장바구니 결제하기';
  const st = detectStage(matchDictionary(text, dict, { topN: 30, minScore: 0.6 }), rules);
  assert.equal(st.stageId, 'cart_confirm');
  assert.notEqual(st.confidence, 'high', 'conflicting menu + cart signals must not be high confidence');

  // 장바구니 + 합계 (금액) without explicit 결제하기 also prefers cart_confirm over menu.
  const text2 = '아메리카노 카페라떼 추천 메뉴 장바구니 합계';
  const st2 = detectStage(matchDictionary(text2, dict, { topN: 30, minScore: 0.6 }), rules);
  assert.equal(st2.stageId, 'cart_confirm');
});

test('menu-only screen stays menu_select and clear point screen stays high confidence', () => {
  const menu = detectStage(matchDictionary('아메리카노 카페라떼 추천 메뉴 버거', dict), rules);
  assert.equal(menu.stageId, 'menu_select');
  const point = detectStage(matchDictionary('포인트 적립 제휴할인 적립하기 건너뛰기 아니오', dict), rules);
  assert.equal(point.stageId, 'point_confirm');
  assert.equal(point.confidence, 'high');
});

// ---------- 4. 햄버거 세트 비분리 + 안내 정합성 ----------

test('compound menu "햄버거 세트" stays one card instead of burger + set', () => {
  for (const text of [SYNTH_OCR, SYNTH_TEXT, '햄버거 세트']) {
    const matches = matchDictionary(text, dict, { topN: 30, minScore: 0.6 });
    const ids = matches.map((m) => m.id);
    assert.ok(ids.includes('burger'), `burger present: ${ids.join(',')}`);
    assert.ok(!ids.includes('set'), `set must be merged into burger: ${ids.join(',')}`);
    const burger = matches.find((m) => m.id === 'burger');
    assert.equal(burger.matched, '햄버거 세트');
  }
  // A standalone 세트 button still matches on its own.
  assert.ok(idsOf('세트').includes('set'));
});

test('cart guidance mentions both 결제하기 and 주문하기 and prefers the recognized button', () => {
  const cart = dict.items.find((it) => it.id === 'cart');
  assert.match(cart.meaning, /결제하기/);
  assert.match(cart.meaning, /주문하기/);
  assert.ok(!/맞으면 "주문하기"를 누르세요\.?$/.test(cart.meaning), 'no longer assumes 주문하기 only');
  // Stage guidance for cart_confirm lists both.
  const rule = rules.stages.find((s) => s.id === 'cart_confirm');
  assert.match(rule.guidance, /결제하기/);
  assert.match(rule.guidance, /주문하기/);
});

test('extractCartInfo reads count and amount from 장바구니 line', () => {
  const info = extractCartInfo(SYNTH_OCR);
  assert.equal(info.count, 2);
  assert.equal(info.amount, '12,400원');
  assert.equal(info.text, '2개 · 12,400원');
  assert.equal(extractCartInfo('버거 주문 키오스크'), null);
  // count on one line, amount on the next
  const split = extractCartInfo('장바구니 3개\n15,000원');
  assert.equal(split.count, 3);
  assert.equal(split.amount, '15,000원');
});

// ---------- 5. TTS 미지원 UI ----------

test('ttsUiState hides TTS bar and sound buttons when speechSynthesis is missing', () => {
  const off = ttsUiState(false);
  assert.equal(off.barHidden, true);
  assert.equal(off.hintVisible, true);
  assert.equal(off.speakButtons, false);
  assert.equal(off.settingsDisabled, true);
  const on = ttsUiState(true);
  assert.equal(on.barHidden, false);
  assert.equal(on.hintVisible, false);
  assert.equal(on.speakButtons, true);
  assert.equal(on.settingsDisabled, false);
  // UI source: speakButton returns null when unsupported, result bar/hint use ttsUiState.
  const app = readFileSync(new URL('./app.js', root), 'utf8');
  assert.match(app, /function speakButton\([^)]*\)\s*\{\s*if \(!TTS_UI\.speakButtons\) return null;/);
  const part2 = readFileSync(new URL('./app-part2.js', root), 'utf8');
  assert.match(part2, /ttsUiState\(ttsSupported\)/);
  assert.match(part2, /ttsBar\.hidden = ttsUi\.barHidden/);
  assert.match(part2, /tts-unsupported'\)\.hidden = !ttsUi\.hintVisible/);
  // All speakButton call sites handle a null return.
  assert.match(part2, /const sb = speakButton\([\s\S]*?if \(sb\) li\.append/);
  assert.match(part2, /const nowSb = speakButton\(text\);\s*if \(nowSb\) li\.append\(nowSb\)/);
  const part3 = readFileSync(new URL('./app-part3.js', root), 'utf8');
  assert.match(part3, /const sb = speakButton\([\s\S]*?if \(sb\) head\.append/);
});

// ---------- versions / small CSS fix ----------

test('asset versions bumped to 0.2.3 (sw cache, stylesheet, module script, package)', () => {
  const sw = readFileSync(new URL('./sw.js', root), 'utf8');
  assert.match(sw, /aiorsi-kiosk-lens-v0\.2\.3/);
  assert.ok(sw.includes("'./styles.css?v=0.2.3'"));
  const html = readFileSync(new URL('./index.html', root), 'utf8');
  assert.ok(html.includes('styles.css?v=0.2.3'));
  assert.ok(html.includes('<script type="module" src="./app.js?v=0.2.3"></script>'));
  const pkg = JSON.parse(readFileSync(new URL('./package.json', root), 'utf8'));
  assert.equal(pkg.version, '0.2.3');
});

test('mobile header is not sticky under 700px and cart summary element exists', () => {
  const css = readFileSync(new URL('./styles.css', root), 'utf8');
  assert.match(css, /@media \(max-width:700px\)\{[\s\S]*?\.site-header\{position:static\}/);
  const html = readFileSync(new URL('./index.html', root), 'utf8');
  assert.match(html, /id="cart-summary"/);
  assert.match(html, /id="tts-set-note"/);
  // normalizeOcr untouched for English OCR fixes.
  assert.equal(normalizeOcr('H0T   ICE!!'), 'hot lce');
});
