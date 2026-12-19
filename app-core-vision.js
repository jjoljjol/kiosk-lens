// kiosk-lens pure core (v0.2.6): next-stage guide, BYOK vision prompt/request/response,
// dictionary/stage validation and small helpers. Split out of app-core.js and re-exported there.
// No fetch / XMLHttpRequest here.
import { normalizeOcr, round } from './app-core.js?v=0.2.6';

/** Next-stage guide for the "다음엔 뭘 눌러요?" button. */
export function nextStage(stageId, rules) {
  const stages = Array.isArray(rules) ? rules : (rules && rules.stages) || [];
  const cur = stages.find((s) => s.id === stageId);
  if (!cur || !cur.next) return null;
  const nx = stages.find((s) => s.id === cur.next);
  if (!nx) return null;
  return { stageId: nx.id, title: nx.title, guidance: nx.guidance, pressNow: nx.pressNow || [], avoid: nx.avoid || [] };
}

// ---------- vision (BYOK, L2) ----------

export const PROVIDERS = Object.freeze({
  gemini: { id: 'gemini', name: 'Google Gemini', defaultModel: 'gemini-3.5-flash-lite' },
  openai: { id: 'openai', name: 'OpenAI', defaultModel: 'gpt-6-luna' },
  openrouter: { id: 'openrouter', name: 'OpenRouter', defaultModel: 'google/gemini-3.5-flash-lite' },
});

export const DEFAULT_MODELS = Object.freeze({
  gemini: PROVIDERS.gemini.defaultModel,
  openai: PROVIDERS.openai.defaultModel,
  openrouter: PROVIDERS.openrouter.defaultModel,
});

// Default model IDs were checked on 2026-12-19 against:
// - https://ai.google.dev/gemini-api/docs/models (gemini-3.5-flash-lite: fastest, most cost-effective 3.5 model)
// - https://developers.openai.com/api/docs/models (gpt-6-luna: most efficient, vision-capable)
// - https://openrouter.ai/api/v1/models (google/gemini-3.5-flash-lite: image input supported)
// Users can change the model in Settings.

export const VISION_PROMPT = [
  '당신은 키오스크 앞에 선 어르신을 돕는 친절한 안내자입니다.',
  '첨부한 사진은 매장·병원·민원실·역 키오스크 화면입니다. 사진에서 실제로 보이는 글자만 근거로 답하세요.',
  '쉬운 말과 존댓말(~해요)로, 짧게 답하세요. 모르는 내용은 지어내지 마세요.',
  '반드시 아래 JSON 객체 하나만 출력하세요. 설명 문장이나 코드 표시는 넣지 마세요.',
  '{"stage":"지금 화면 단계 한 줄","next_action":"지금 눌러야 할 것 한 줄(버튼 이름 그대로)","press_now":["버튼 이름"],"avoid":["누르지 말 것·주의"],"explanation":"2~3문장 쉬운 설명","buttons":[{"text":"화면의 버튼 글자","meaning":"쉬운 뜻","press_now":true}],"confidence":"high|medium|low"}',
].join('\n');

export function buildVisionPrompt() {
  return VISION_PROMPT;
}

/**
 * Build the provider request without sending it. Returns {provider, model, url, headers, body}.
 * provider: 'gemini' | 'openai' | 'openrouter'. body is a plain object.
 */
export function buildVisionRequest(provider, key, model, imageBase64, mime = 'image/jpeg') {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('unknown-provider');
  if (!key || typeof key !== 'string') throw new Error('missing-key');
  if (!imageBase64 || typeof imageBase64 !== 'string') throw new Error('missing-image');
  const usedModel = String(model || '').trim() || p.defaultModel;
  const mimeType = mime || 'image/jpeg';
  const prompt = buildVisionPrompt();

  if (provider === 'gemini') {
    return {
      provider,
      model: usedModel,
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(usedModel)}:generateContent`,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: {
        contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: imageBase64 } }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
      },
    };
  }

  const isOpenRouter = provider === 'openrouter';
  return {
    provider,
    model: usedModel,
    url: isOpenRouter ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: {
      model: usedModel,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'JSON 객체 하나만 출력하세요. 다른 말은 쓰지 마세요.' },
        { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } }] },
      ],
    },
  };
}

/** Pull the model text out of a provider response JSON. */
export function extractVisionText(provider, json) {
  try {
    if (provider === 'gemini') {
      const parts = json.candidates[0].content.parts || [];
      return parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('');
    }
    const content = json.choices[0].message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c && c.text ? c.text : '')).join('');
    return '';
  } catch {
    return '';
  }
}

/**
 * Parse model text into the guide object. Strips code fences and surrounding prose.
 * Throws Error('empty' | 'invalid-json' | 'not-object' | 'missing-field:<name>').
 */
export function parseVisionResponse(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('empty');
  let s = text.trim();
  s = s.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/\s*```\s*$/, '').trim();
  if (!s.startsWith('{')) {
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i >= 0 && j > i) s = s.slice(i, j + 1);
  }
  let obj;
  try {
    obj = JSON.parse(s);
  } catch {
    throw new Error('invalid-json');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not-object');
  for (const field of ['stage', 'next_action', 'explanation']) {
    if (typeof obj[field] !== 'string' || !obj[field].trim()) throw new Error(`missing-field:${field}`);
  }
  const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
  const buttons = (Array.isArray(obj.buttons) ? obj.buttons : [])
    .filter((b) => b && typeof b === 'object' && typeof b.text === 'string' && b.text.trim())
    .map((b) => ({
      text: b.text.trim(),
      meaning: typeof b.meaning === 'string' ? b.meaning.trim() : '',
      pressNow: b.press_now === true,
    }));
  const confidence = ['high', 'medium', 'low'].includes(obj.confidence) ? obj.confidence : 'medium';
  return {
    stage: obj.stage.trim(),
    nextAction: obj.next_action.trim(),
    pressNow: strList(obj.press_now),
    avoid: strList(obj.avoid),
    explanation: obj.explanation.trim(),
    buttons,
    confidence,
  };
}

// ---------- validation helpers ----------

export const VALID_ACTIONS = Object.freeze(['press', 'avoid', 'neutral']);

/** Validate the dictionary structure. Returns {ok, errors[]}. */
export function dictValidate(dict) {
  const errors = [];
  const items = Array.isArray(dict) ? dict : dict && Array.isArray(dict.items) ? dict.items : null;
  if (!items) return { ok: false, errors: ['items 배열이 없습니다'] };
  const categories = (dict && dict.categories) || [];
  const catIds = new Set(categories.map((c) => c.id));
  const stageHints = (dict && dict.stageIds) || null;
  const seenIds = new Set();
  const seenKeys = new Map();
  const norm = (s) => normalizeOcr(s).replace(/\s+/g, '');
  items.forEach((it, i) => {
    const who = it && it.id ? it.id : `#${i}`;
    if (!it || typeof it !== 'object') {
      errors.push(`${who}: 항목이 객체가 아닙니다`);
      return;
    }
    for (const f of ['id', 'category', 'label', 'meaning', 'effect', 'tip']) {
      if (typeof it[f] !== 'string') errors.push(`${who}: '${f}' 값이 문자열이 아닙니다`);
    }
    for (const f of ['id', 'category', 'label', 'meaning', 'effect']) {
      if (typeof it[f] === 'string' && !it[f].trim()) errors.push(`${who}: '${f}' 값이 비어 있습니다`);
    }
    if (typeof it.id === 'string' && seenIds.has(it.id)) errors.push(`${who}: 중복된 id입니다`);
    if (typeof it.id === 'string') seenIds.add(it.id);
    if (catIds.size && !catIds.has(it.category)) errors.push(`${who}: 알 수 없는 category(${it.category})`);
    if (!VALID_ACTIONS.includes(it.action)) errors.push(`${who}: action은 press/avoid/neutral 중 하나여야 합니다`);
    if (!Array.isArray(it.aliases) || !it.aliases.length) errors.push(`${who}: aliases가 비어 있습니다`);
    if (!Array.isArray(it.stageHints)) errors.push(`${who}: stageHints가 배열이 아닙니다`);
    if (Array.isArray(it.stageHints) && stageHints && it.stageHints.some((h) => !stageHints.includes(h))) errors.push(`${who}: 알 수 없는 stageHints(${it.stageHints.join(',')})`);
    if (typeof it.meaning === 'string' && /[<>]/.test(it.meaning + (it.effect || '') + (it.label || ''))) errors.push(`${who}: HTML 태그를 넣지 마세요`);
    for (const key of [it.label, ...(Array.isArray(it.aliases) ? it.aliases : [])]) {
      if (typeof key !== 'string' || !key.trim()) {
        errors.push(`${who}: 빈 표기가 있습니다`);
        continue;
      }
      const n = norm(key);
      if (!n) continue;
      if (seenKeys.has(n) && seenKeys.get(n) !== it.id) errors.push(`${who}: 중복 alias "${key}" (${seenKeys.get(n)})`);
      else if (!seenKeys.has(n)) seenKeys.set(n, it.id);
    }
  });
  return { ok: errors.length === 0, errors };
}

/** Validate stage rules. Returns {ok, errors[]}. */
export function stageValidate(rules) {
  const errors = [];
  const stages = Array.isArray(rules) ? rules : rules && Array.isArray(rules.stages) ? rules.stages : null;
  if (!stages) return { ok: false, errors: ['stages 배열이 없습니다'] };
  const ids = new Set();
  for (const s of stages) {
    if (!s || typeof s.id !== 'string' || !s.id.trim()) { errors.push('id가 없는 단계가 있습니다'); continue; }
    if (ids.has(s.id)) errors.push(`${s.id}: 중복 id`);
    ids.add(s.id);
    for (const f of ['title', 'guidance']) if (typeof s[f] !== 'string' || !s[f].trim()) errors.push(`${s.id}: '${f}' 비어 있음`);
    for (const f of ['pressNow', 'avoid', 'keywords']) if (!Array.isArray(s[f])) errors.push(`${s.id}: '${f}' 배열 아님`);
    if (s.next != null && typeof s.next !== 'string') errors.push(`${s.id}: next는 문자열이어야 합니다`);
  }
  for (const s of stages) {
    if (s && s.next && !ids.has(s.next)) errors.push(`${s.id}: next(${s.next})가 없습니다`);
  }
  if (!stages.some((s) => s && s.fallback)) errors.push('폴백(unknown) 단계가 없습니다');
  return { ok: errors.length === 0, errors };
}

// ---------- small helpers ----------

/** Fit {width, height} into maxSide preserving aspect ratio (no upscaling). */
export function fitSize(width, height, maxSide) {
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const max = Math.max(1, Number(maxSide) || Math.max(w, h));
  const long = Math.max(w, h);
  if (long <= max) return { width: w, height: h };
  const scale = max / long;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** Mask an API key for display. Never returns the full key. */
export function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '••••••';
  return `${s.slice(0, 3)}••••${s.slice(-3)}`;
}

/** Merge sentence(s) for TTS: stage title + guidance + pressNow. */
export function spokenSummary(result) {
  const parts = [];
  if (result && result.title) parts.push(result.title + '.');
  if (result && result.guidance) parts.push(result.guidance);
  if (result && Array.isArray(result.pressNow) && result.pressNow.length) parts.push('지금 누를 것: ' + result.pressNow.join(', ') + '.');
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
