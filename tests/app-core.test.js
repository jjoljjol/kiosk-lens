import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BRAND, APP_ID, formatPageTitle, isStandalone,
  normalizeOcr, jamoSimilarity, matchDictionary, detectStage, nextStage, fallbackStage,
  buildVisionPrompt, buildVisionRequest, extractVisionText, parseVisionResponse,
  dictValidate, stageValidate, fitSize, maskKey, spokenSummary,
  PROVIDERS, DEFAULT_MODELS, STAGE_MIN_SCORE,
} from '../app-core.js';

const rules = JSON.parse(readFileSync(new URL('../data/stage-rules.json', import.meta.url), 'utf8'));
const dictMain = JSON.parse(readFileSync(new URL('../data/kiosk-dictionary.json', import.meta.url), 'utf8'));
const dictExtra = JSON.parse(readFileSync(new URL('../data/kiosk-dictionary-extra.json', import.meta.url), 'utf8'));
const dictRaw = { ...dictMain, items: [...dictMain.items, ...dictExtra.items] };
const dict = { ...dictRaw, stageIds: rules.stages.map((s) => s.id) };
const items = dict.items;

function top(text, options) {
  const m = matchDictionary(text, dict, options);
  return m.length ? m[0].id : '';
}

function stageOf(text, options) {
  return detectStage(matchDictionary(text, dict, options), rules);
}

// ---------- scaffold basics ----------

test('brand and app id are set', () => {
  assert.equal(BRAND, 'AIorSI');
  assert.equal(APP_ID, 'kiosk-lens');
});

test('formatPageTitle appends brand once', () => {
  assert.equal(formatPageTitle('테스트'), '테스트 · AIorSI');
  assert.equal(formatPageTitle('테스트 · AIorSI'), '테스트 · AIorSI');
  assert.equal(formatPageTitle(''), 'kiosk-lens · AIorSI');
});

test('isStandalone detects display mode', () => {
  assert.equal(isStandalone('standalone'), true);
  assert.equal(isStandalone('browser'), false);
});

// ---------- dictionary ----------

test('dictionary has 150+ items in 7 categories and passes dictValidate', () => {
  assert.ok(items.length >= 150, `items=${items.length}`);
  assert.equal(dict.categories.length, 7);
  assert.deepEqual(dict.categories.map((c) => c.name), ['주문 시작', '메뉴·옵션', '결제', '적립·할인', '발권·수납', '신분증', '공통UI']);
  const res = dictValidate(dict);
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
  for (const c of dict.categories) {
    assert.ok(items.some((it) => it.category === c.id), `category ${c.id} has items`);
  }
  const ids = new Set(items.map((it) => it.id));
  assert.equal(ids.size, items.length, 'ids are unique');
});

test('dictionary keeps the kiosk-practice terms (same labels) and required representatives', () => {
  const labelOf = (id) => (items.find((it) => it.id === id) || {}).label;
  // Same ids and labels as kiosk-practice/kiosk-terms.js
  assert.equal(labelOf('store'), '매장');
  assert.equal(labelOf('takeout'), '포장 (테이크아웃)');
  assert.equal(labelOf('ice'), 'ICE');
  assert.equal(labelOf('hot'), 'HOT');
  assert.equal(labelOf('size'), '사이즈 (레귤러 · 라지)');
  assert.equal(labelOf('point'), '포인트 적립 · 제휴할인');
  assert.equal(labelOf('skip'), '건너뛰기 · 다음에 하기');
  assert.equal(labelOf('order-button'), '주문하기 · 결제하기');
  assert.equal(labelOf('visit-type'), '초진 · 재진');
  assert.equal(labelOf('payment'), '수납');
  assert.equal(labelOf('prescription'), '처방전');
  assert.equal(labelOf('id-card'), '신분증 (주민등록증 · 운전면허증)');
  assert.equal(labelOf('help'), '직원 호출 · 도움 요청');
  // Required representative items from the spec (8-2)
  for (const id of ['shot', 'syrup', 'whip', 'point-accumulate', 'affiliate-discount', 'answer-no', 'cart', 'card', 'easy-pay', 'cash', 'receipt-no', 'cancel', 'reception', 'department', 'symptom', 'resident-register', 'seal-certificate', 'family-cert', 'fee', 'print', 'id-scan', 'departure-station', 'arrival-station', 'travel-date', 'seat', 'ticket-issue', 'lang']) {
    assert.ok(items.some((it) => it.id === id), `missing representative item ${id}`);
  }
});

test('dictValidate reports missing fields, duplicate aliases and empty meanings', () => {
  const base = { categories: dict.categories };
  assert.equal(dictValidate(null).ok, false);
  assert.equal(dictValidate({ categories: dict.categories, items: 'nope' }).ok, false);
  const bad = {
    ...base,
    items: [
      { id: 'a', category: 'pay', label: '결제하기', aliases: ['결제'], meaning: '', effect: 'x', tip: '', action: 'press', stageHints: [] },
      { id: 'b', category: 'nope', label: '다른 것', aliases: ['결제'], meaning: '뜻', effect: 'x', tip: '', action: 'weird', stageHints: [] },
      { id: 'c', category: 'pay', label: '표', aliases: [], meaning: '뜻', effect: 'x', tip: '', action: 'press', stageHints: [] },
      { id: 'b', category: 'pay', label: '두 번째', aliases: ['두번째별칭'], meaning: '뜻', effect: 'x', tip: '', action: 'press', stageHints: [] },
    ],
  };
  const res = dictValidate(bad);
  assert.equal(res.ok, false);
  const joined = res.errors.join('\n');
  assert.match(joined, /'meaning' 값이 비어/);
  assert.match(joined, /중복된 id/);
  assert.match(joined, /알 수 없는 category/);
  assert.match(joined, /action은 press\/avoid\/neutral/);
  assert.match(joined, /aliases가 비어/);
  assert.match(joined, /중복 alias "결제"/);
});

// ---------- normalizeOcr ----------

test('normalizeOcr fixes common OCR misreads and cleans text', () => {
  assert.equal(normalizeOcr('  H0T   ICE!! '), 'hot lce');
  assert.equal(normalizeOcr('1CE'), 'lce');
  assert.equal(normalizeOcr('rnENU'), 'menu');
  assert.equal(normalizeOcr('ＩＣＥ'), 'lce');
  assert.equal(normalizeOcr('결제하기'), '결제하기');
  assert.equal(normalizeOcr('포인트  적립\n건너뛰기'), '포인트 적립 건너뛰기');
  // Separated jamo compose back to syllables, NFD text is recomposed (NFC).
  assert.equal(normalizeOcr('ㅎㅏㄴㄱㅜㄱㅇㅓ'), '한국어');
  assert.equal(normalizeOcr('한국어'.normalize('NFD')), '한국어');
  assert.equal(normalizeOcr(''), '');
  assert.equal(normalizeOcr(null), '');
  assert.equal(normalizeOcr('   '), '');
});

test('jamoSimilarity is 1 for equal text and lower for near misses', () => {
  assert.equal(jamoSimilarity('결제', '결제'), 1);
  assert.ok(jamoSimilarity('결제', '결재') > 0.6);
  assert.ok(jamoSimilarity('결제', 'abc') < 0.2);
});

// ---------- matchDictionary: 20+ representative cases ----------

const MATCH_CASES = [
  ['포장', 'takeout'], ['테이크아웃', 'takeout'], ['매장', 'store'],
  ['ICE', 'ice'], ['HOT', 'hot'], ['레귤러', 'size'], ['라지', 'size'],
  ['샷 추가', 'shot'], ['시럽 추가', 'syrup'], ['휘핑', 'whip'],
  ['포인트 적립', 'point'], ['제휴할인', 'affiliate-discount'], ['적립하기', 'point-accumulate'],
  ['건너뛰기', 'skip'], ['아니오', 'answer-no'],
  ['주문하기', 'order-button'], ['장바구니', 'cart'], ['결제하기', 'order-button'],
  ['신용카드', 'card'], ['간편결제', 'easy-pay'], ['현금', 'cash'],
  ['영수증 필요 없음', 'receipt-no'], ['영수증', 'receipt'],
  ['취소', 'cancel'], ['처음으로', 'cancel'],
  ['초진', 'visit-type'], ['재진', 'visit-type'], ['접수', 'reception'], ['수납', 'payment'],
  ['처방전', 'prescription'], ['진료과', 'department'], ['증상', 'symptom'],
  ['주민등록등본', 'resident-register'], ['인감증명', 'seal-certificate'], ['가족관계증명', 'family-cert'],
  ['발급', 'print'], ['수수료', 'fee'], ['신분증 인식', 'id-scan'],
  ['출발역', 'departure-station'], ['도착역', 'arrival-station'], ['가는 날', 'travel-date'],
  ['좌석', 'seat'], ['승차권 받기', 'ticket-issue'],
  ['도움말', 'help'], ['직원 호출', 'help'], ['호출', 'help'], ['한국어', 'lang'],
];

for (const [text, expected] of MATCH_CASES) {
  test(`matchDictionary: "${text}" -> ${expected}`, () => {
    const id = top(text);
    assert.equal(id, expected, `${text} -> ${id}`);
  });
}

test('matchDictionary handles OCR misreads (0/O, 1/l/I, rn/m, full-width, jamo, spacing)', () => {
  assert.equal(top('H0T'), 'hot');
  assert.equal(top('lCE'), 'ice');
  assert.equal(top('1CE'), 'ice');
  assert.equal(top('ＩＣＥ'), 'ice');
  assert.equal(top('rnENU'), 'menu-category');
  assert.equal(top('포인트적립'), 'point');
  assert.equal(top('ㅍㅗㅇㅣㄴㅌㅡ 적립'), 'point');
  assert.equal(top('H O T'), 'hot');
  assert.equal(top('영수증 필요없음'), 'receipt-no');
  assert.equal(top('주민등록 등본'), 'resident-register');
  assert.equal(top('신분증인식'), 'id-scan');
});

test('matchDictionary works on noisy OCR screens and returns sorted top N', () => {
  const screen = '매장 포장\nHOT ICE\n아메리카노 4,500원\n샷 추가 시럽 추가\n주문하기';
  const m = matchDictionary(screen, dict, { topN: 20 });
  const ids = m.map((x) => x.id);
  for (const id of ['store', 'takeout', 'hot', 'ice', 'americano', 'shot', 'syrup', 'order-button']) {
    assert.ok(ids.includes(id), `missing ${id} in ${ids.join(',')}`);
  }
  for (let i = 1; i < m.length; i++) assert.ok(m[i - 1].score >= m[i].score);
  assert.ok(m.every((x) => x.label && x.category && x.stageHints));
  assert.ok(matchDictionary(screen, dict, { topN: 3 }).length <= 3);
});

test('matchDictionary returns [] for empty or unmatched text', () => {
  assert.deepEqual(matchDictionary('', dict), []);
  assert.deepEqual(matchDictionary('   ', dict), []);
  const none = matchDictionary('qqqq zzzz', dict);
  assert.deepEqual(none.map((x) => x.id).filter((id) => items.find((it) => it.id === id).aliases.some((a) => /^[a-z0-9 ]+$/.test(a))), []);
});

test('low-confidence OCR tokens lower the match score', () => {
  const high = matchDictionary('포인트 적립', dict, { tokens: [{ text: '포인트', confidence: 96 }, { text: '적립', confidence: 94 }] });
  const low = matchDictionary('포인트 적립', dict, { tokens: [{ text: '포인트', confidence: 15 }, { text: '적립', confidence: 15 }] });
  assert.ok(high.some((x) => x.id === 'point'));
  const hp = high.find((x) => x.id === 'point');
  const lp = low.find((x) => x.id === 'point');
  assert.ok(hp.score > 0.85);
  // Low confidence either drops the item or gives it a clearly lower score.
  if (lp) {
    assert.ok(lp.score < hp.score - 0.2, `${lp.score} vs ${hp.score}`);
    assert.ok(lp.confidence < 0.3);
  } else {
    assert.ok(high.find((x) => x.id === 'point').score > 0.85);
  }
  // A confident token next to a blurry one still matches.
  const mixed = matchDictionary('포인트 건너뛰기', dict, { tokens: [{ text: '포인트', confidence: 10 }, { text: '건너뛰기', confidence: 95 }] });
  assert.ok(mixed.some((x) => x.id === 'skip'));
  assert.ok(mixed.find((x) => x.id === 'skip').score > 0.8);
});

// ---------- stage rules ----------

test('stage-rules.json has 15 stages, 14 real stages + unknown fallback, valid next links', () => {
  assert.equal(rules.stages.length, 15);
  const res = stageValidate(rules);
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
  const ids = rules.stages.map((s) => s.id);
  for (const id of ['start_touch', 'store_type', 'menu_select', 'option_basic', 'option_extra', 'cart_confirm', 'point_confirm', 'pay_method', 'card_receipt', 'done_receipt', 'hospital_checkin', 'hospital_pay', 'civil_doc', 'ticket', 'unknown']) {
    assert.ok(ids.includes(id), `missing stage ${id}`);
  }
  for (const s of rules.stages) {
    assert.ok(s.title.length > 0);
    assert.ok(s.guidance.length > 0);
    assert.ok(Array.isArray(s.pressNow));
    assert.ok(Array.isArray(s.avoid));
  }
  const prev = rules.stages.find((s) => s.id === 'point_confirm');
  assert.match(prev.guidance, /건너뛰기/);
  assert.match(prev.guidance, /적립하기/);
  assert.ok(prev.pressNow.some((p) => p.includes('건너뛰기')));
  assert.ok(prev.avoid.some((p) => p.includes('적립하기')));
  assert.ok(prev.next && ids.includes(prev.next));
  assert.equal(fallbackStage(rules).id, 'unknown');
  assert.equal(stageValidate({ stages: [{ id: 'x', title: '', guidance: '', pressNow: [], avoid: [], keywords: [], next: 'nope' }] }).ok, false);
});

const STAGE_SAMPLES = {
  start_touch: '어서 오세요 화면을 눌러 주세요',
  store_type: '매장 포장 테이크아웃',
  menu_select: '아메리카노 카페라떼 추천 메뉴',
  option_basic: 'HOT ICE 레귤러 라지',
  option_extra: '샷 추가 시럽 추가 휘핑 옵션',
  cart_confirm: '장바구니 주문내역 합계 주문하기',
  point_confirm: '포인트 적립 제휴할인 적립하기 건너뛰기 아니오',
  pay_method: '결제 수단 신용카드 간편결제 현금',
  card_receipt: '카드를 넣어 주세요 IC칩 영수증',
  done_receipt: '감사합니다 주문이 완료되었습니다 주문번호',
  hospital_checkin: '초진 재진 진료과 접수 증상',
  hospital_pay: '수납 진료비 처방전 약국',
  civil_doc: '주민등록등본 인감증명 가족관계증명서 수수료 신분증 발급',
  ticket: '출발역 도착역 가는 날 좌석 승차권 받기',
};

for (const [stageId, text] of Object.entries(STAGE_SAMPLES)) {
  test(`detectStage: ${stageId}`, () => {
    const m = matchDictionary(text, dict);
    assert.ok(m.length > 0, 'matches exist');
    const st = detectStage(m, rules);
    const rule = rules.stages.find((s) => s.id === stageId);
    assert.equal(st.stageId, stageId, `got ${st.stageId} (${st.score})`);
    assert.equal(st.title, rule.title);
    assert.equal(st.guidance, rule.guidance);
    assert.deepEqual(st.pressNow, rule.pressNow);
    assert.deepEqual(st.avoid, rule.avoid);
    assert.equal(st.next, rule.next);
    assert.ok(['high', 'medium', 'low'].includes(st.confidence));
    assert.ok(st.score >= STAGE_MIN_SCORE);
    assert.ok(Array.isArray(st.matchedIds) && st.matchedIds.length > 0);
  });
}

test('detectStage: point confirm screen recommends 건너뛰기 and warns about 적립하기', () => {
  const st = stageOf('포인트 적립 제휴할인 적립하기 건너뛰기 아니오');
  assert.equal(st.stageId, 'point_confirm');
  assert.equal(st.confidence, 'high');
  assert.match(st.guidance, /적립 안 하실 거면/);
  assert.ok(st.avoid.some((a) => a.includes('적립하기')));
  assert.equal(st.next, 'pay_method');
});

test('detectStage: unknown fallback for empty, unmatched, low-confidence or too-weak screens', () => {
  assert.equal(detectStage([], rules).stageId, 'unknown');
  assert.equal(detectStage(null, rules).stageId, 'unknown');
  assert.equal(detectStage(matchDictionary('', dict), rules).stageId, 'unknown');
  assert.equal(detectStage(matchDictionary('oops qqqq', dict), rules).stageId, 'unknown');
  // One weak single match stays below the threshold -> fallback.
  const weak = matchDictionary('홈', dict);
  const st = detectStage(weak, rules);
  assert.equal(st.stageId, 'unknown', `score=${st.score}`);
  assert.ok(st.score < STAGE_MIN_SCORE);
  assert.ok(st.confidence === 'low');
  assert.ok(st.title.includes('모르') || st.title.length > 0);
  // Blurry tokens push the score down into the fallback.
  const blurry = matchDictionary('포인트 적립 건너뛰기', dict, { tokens: [{ text: '포인트', confidence: 12 }, { text: '적립', confidence: 12 }, { text: '건너뛰기', confidence: 12 }] });
  assert.notEqual(detectStage(blurry, rules).stageId, 'point_confirm');
});

test('nextStage returns the following stage guidance or null', () => {
  const nx = nextStage('point_confirm', rules);
  assert.equal(nx.stageId, 'pay_method');
  assert.ok(nx.guidance.length > 0);
  assert.ok(nx.pressNow.length > 0);
  assert.equal(nextStage('done_receipt', rules), null);
  assert.equal(nextStage('unknown', rules), null);
  assert.equal(nextStage('nope', rules), null);
});

// ---------- vision: prompt, request golden tests, response parsing ----------

test('buildVisionPrompt asks for Korean senior-friendly JSON only', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /어르신/);
  assert.match(prompt, /존댓말/);
  for (const key of ['stage', 'next_action', 'press_now', 'avoid', 'explanation', 'buttons', 'confidence']) {
    assert.ok(prompt.includes(key), `prompt mentions ${key}`);
  }
  assert.match(prompt, /JSON/);
  assert.equal(buildVisionPrompt(), prompt);
});

test('default model IDs are pinned constants for the three providers', () => {
  assert.deepEqual(Object.keys(PROVIDERS).sort(), ['gemini', 'openai', 'openrouter']);
  assert.equal(DEFAULT_MODELS.gemini, 'gemini-3.5-flash-lite');
  assert.equal(DEFAULT_MODELS.openai, 'gpt-6-luna');
  assert.equal(DEFAULT_MODELS.openrouter, 'google/gemini-3.5-flash-lite');
  assert.equal(PROVIDERS.gemini.defaultModel, DEFAULT_MODELS.gemini);
  assert.equal(PROVIDERS.openai.defaultModel, DEFAULT_MODELS.openai);
  assert.equal(PROVIDERS.openrouter.defaultModel, DEFAULT_MODELS.openrouter);
});

test('buildVisionRequest golden: Gemini (header key, inline_data, JSON mime)', () => {
  const req = buildVisionRequest('gemini', 'TEST-KEY-123', '', 'QUJD', 'image/jpeg');
  assert.equal(req.provider, 'gemini');
  assert.equal(req.model, 'gemini-3.5-flash-lite');
  assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.deepEqual(req.headers, { 'Content-Type': 'application/json', 'x-goog-api-key': 'TEST-KEY-123' });
  assert.ok(!('Authorization' in req.headers));
  assert.equal(req.body.contents.length, 1);
  assert.equal(req.body.contents[0].role, 'user');
  assert.equal(req.body.contents[0].parts[0].text, buildVisionPrompt());
  assert.deepEqual(req.body.contents[0].parts[1], { inline_data: { mime_type: 'image/jpeg', data: 'QUJD' } });
  assert.equal(req.body.generationConfig.responseMimeType, 'application/json');
  assert.ok(!JSON.stringify(req.body).includes('TEST-KEY-123'), 'key is only in headers');
  // custom model is used as-is
  const custom = buildVisionRequest('gemini', 'k', 'gemini-3.8-flash', 'QUJD');
  assert.equal(custom.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.equal(custom.model, 'gemini-3.8-flash');
});

test('buildVisionRequest golden: OpenAI (Bearer, data URI, json_object)', () => {
  const req = buildVisionRequest('openai', 'sk-test-key', '', 'QUJD', 'image/jpeg');
  assert.equal(req.provider, 'openai');
  assert.equal(req.model, 'gpt-6-luna');
  assert.equal(req.url, 'https://api.openai.com/v1/chat/completions');
  assert.deepEqual(req.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer sk-test-key' });
  assert.equal(req.body.model, 'gpt-6-luna');
  assert.deepEqual(req.body.response_format, { type: 'json_object' });
  assert.equal(req.body.messages.length, 2);
  assert.equal(req.body.messages[0].role, 'system');
  assert.equal(req.body.messages[1].role, 'user');
  assert.equal(req.body.messages[1].content[0].text, buildVisionPrompt());
  assert.deepEqual(req.body.messages[1].content[1], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } });
  const custom = buildVisionRequest('openai', 'k', 'gpt-6.1-terra', 'QUJD');
  assert.equal(custom.model, 'gpt-6.1-terra');
  assert.equal(custom.body.model, 'gpt-6.1-terra');
});

test('buildVisionRequest golden: OpenRouter (OpenAI-compatible, own domain and model)', () => {
  const req = buildVisionRequest('openrouter', 'or-key', '', 'QUJD', 'image/png');
  assert.equal(req.provider, 'openrouter');
  assert.equal(req.model, 'google/gemini-3.5-flash-lite');
  assert.equal(req.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.deepEqual(req.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer or-key' });
  assert.equal(req.body.model, 'google/gemini-3.5-flash-lite');
  assert.deepEqual(req.body.response_format, { type: 'json_object' });
  assert.equal(req.body.messages[1].content[1].image_url.url, 'data:image/png;base64,QUJD');
  const custom = buildVisionRequest('openrouter', 'k', 'google/gemini-4-neon', 'QUJD');
  assert.equal(custom.model, 'google/gemini-4-neon');
});

test('buildVisionRequest rejects unknown provider, missing key or missing image', () => {
  assert.throws(() => buildVisionRequest('other', 'k', '', 'QUJD'), /unknown-provider/);
  assert.throws(() => buildVisionRequest('gemini', '', '', 'QUJD'), /missing-key/);
  assert.throws(() => buildVisionRequest('openai', 'k', '', ''), /missing-image/);
});

test('parseVisionResponse: normal JSON', () => {
  const text = JSON.stringify({
    stage: '포인트 적립을 묻는 화면이에요',
    next_action: '건너뛰기를 누르세요',
    press_now: ['건너뛰기'],
    avoid: ['적립하기'],
    explanation: '적립 안 하실 거면 건너뛰기를 누르세요.',
    buttons: [{ text: '적립하기', meaning: '포인트를 쌓아요', press_now: false }, { text: '건너뛰기', meaning: '그냥 넘어가요', press_now: true }],
    confidence: 'high',
  });
  const out = parseVisionResponse(text);
  assert.equal(out.stage, '포인트 적립을 묻는 화면이에요');
  assert.equal(out.nextAction, '건너뛰기를 누르세요');
  assert.deepEqual(out.pressNow, ['건너뛰기']);
  assert.deepEqual(out.avoid, ['적립하기']);
  assert.equal(out.explanation, '적립 안 하실 거면 건너뛰기를 누르세요.');
  assert.equal(out.buttons.length, 2);
  assert.deepEqual(out.buttons[1], { text: '건너뛰기', meaning: '그냥 넘어가요', pressNow: true });
  assert.equal(out.confidence, 'high');
});

test('parseVisionResponse: JSON wrapped in a code fence or prose', () => {
  const inner = JSON.stringify({ stage: '결제 수단 선택', next_action: '신용카드를 누르세요', explanation: '카드를 고르는 화면이에요.', confidence: 'medium' });
  const fenced = '```json\n' + inner + '\n```';
  const a = parseVisionResponse(fenced);
  assert.equal(a.stage, '결제 수단 선택');
  assert.deepEqual(a.pressNow, []);
  assert.deepEqual(a.avoid, []);
  assert.deepEqual(a.buttons, []);
  assert.equal(a.confidence, 'medium');
  const prose = '아래가 답입니다.\n' + inner + '\n도움이 되셨길 바래요.';
  assert.equal(parseVisionResponse(prose).nextAction, '신용카드를 누르세요');
  const plainFence = '```\n' + inner + '\n```';
  assert.equal(parseVisionResponse(plainFence).stage, '결제 수단 선택');
});

test('parseVisionResponse: broken JSON throws invalid-json', () => {
  assert.throws(() => parseVisionResponse('{ "stage": "x", '), /invalid-json/);
  assert.throws(() => parseVisionResponse('not json at all'), /invalid-json/);
  assert.throws(() => parseVisionResponse('```json\n{broken}\n```'), /invalid-json/);
});

test('parseVisionResponse: missing fields or wrong shape throw', () => {
  assert.throws(() => parseVisionResponse(''), /empty/);
  assert.throws(() => parseVisionResponse('[]'), /not-object|invalid-json/);
  assert.throws(() => parseVisionResponse(JSON.stringify({ next_action: 'a', explanation: 'b' })), /missing-field:stage/);
  assert.throws(() => parseVisionResponse(JSON.stringify({ stage: 'a', explanation: 'b' })), /missing-field:next_action/);
  assert.throws(() => parseVisionResponse(JSON.stringify({ stage: 'a', next_action: 'b', explanation: '   ' })), /missing-field:explanation/);
  // Unknown confidence falls back to medium, junk arrays are dropped.
  const out = parseVisionResponse(JSON.stringify({ stage: 'a', next_action: 'b', explanation: 'c', confidence: 'sure', press_now: 'x', buttons: [{ text: '' }, null, { text: '확인', meaning: 3 }] }));
  assert.equal(out.confidence, 'medium');
  assert.deepEqual(out.pressNow, []);
  assert.deepEqual(out.buttons, [{ text: '확인', meaning: '', pressNow: false }]);
});

test('extractVisionText reads Gemini and OpenAI/OpenRouter responses', () => {
  const gemini = { candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] };
  assert.equal(extractVisionText('gemini', gemini), '{"a":1}');
  const openai = { choices: [{ message: { content: '{"b":2}' } }] };
  assert.equal(extractVisionText('openai', openai), '{"b":2}');
  assert.equal(extractVisionText('openrouter', openai), '{"b":2}');
  assert.equal(extractVisionText('openai', { choices: [{ message: { content: [{ text: 'x' }, { text: 'y' }] } }] }), 'xy');
  assert.equal(extractVisionText('gemini', null), '');
  assert.equal(extractVisionText('openai', {}), '');
});

// ---------- helpers ----------

test('fitSize fits into maxSide without upscaling', () => {
  assert.deepEqual(fitSize(4000, 3000, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(fitSize(3000, 4000, 1600), { width: 1200, height: 1600 });
  assert.deepEqual(fitSize(1024, 768, 1600), { width: 1024, height: 768 });
  assert.deepEqual(fitSize(1024, 768, 1024), { width: 1024, height: 768 });
  assert.deepEqual(fitSize(2000, 2000, 1024), { width: 1024, height: 1024 });
});

test('maskKey never shows the full key', () => {
  assert.equal(maskKey(''), '');
  assert.equal(maskKey('short'), '••••••');
  assert.equal(maskKey('12345678'), '••••••');
  const masked = maskKey('AIzaSyD-EXAMPLE-KEY-9876');
  assert.equal(masked, 'AIz••••876');
  assert.ok(!masked.includes('EXAMPLE'));
});

test('spokenSummary joins stage title, guidance and press-now items', () => {
  const st = stageOf('포인트 적립 적립하기 건너뛰기');
  const s = spokenSummary(st);
  assert.ok(s.includes(st.title));
  assert.ok(s.includes(st.guidance));
  assert.ok(s.includes('지금 누를 것'));
  assert.equal(spokenSummary(null), '');
});
