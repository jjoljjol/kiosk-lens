// kiosk-lens pure core: DOM-free matching, stage detection, vision prompt/request/response.
// No fetch / XMLHttpRequest here. Tested by `node --test`.

export const BRAND = 'AIorSI';
export const APP_ID = 'kiosk-lens';

export function formatPageTitle(appTitle) {
  const title = String(appTitle || APP_ID).trim();
  return title.includes(BRAND) ? title : `${title} · ${BRAND}`;
}

export function isStandalone(displayMode) {
  return displayMode === 'standalone';
}

// ---------- text normalization ----------

const HANGUL_JAMO = /^[ㄱ-ㅎㅏ-ㅣ]+$/;
const JAMO_L = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const JAMO_V = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ';
const JAMO_T = ' ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ';

// Compose runs of compatibility jamo (e.g. "ㅎㅏㄴㄱㅜㄱㅇㅓ") back into syllables.
function composeJamo(run) {
  const a = Array.from(run);
  let out = '';
  let i = 0;
  while (i < a.length) {
    const li = JAMO_L.indexOf(a[i]);
    const vi = i + 1 < a.length ? JAMO_V.indexOf(a[i + 1]) : -1;
    if (li >= 0 && vi >= 0) {
      let code = 0xac00 + (li * 21 + vi) * 28;
      i += 2;
      const ti = i < a.length ? JAMO_T.indexOf(a[i]) : -1;
      const nextIsVowel = i + 1 < a.length && JAMO_V.includes(a[i + 1]);
      if (ti > 0 && !nextIsVowel) {
        code += ti;
        i += 1;
      }
      out += String.fromCharCode(code);
    } else {
      out += a[i];
      i += 1;
    }
  }
  return out;
}

function collapseJamo(text) {
  const parts = text.split(' ');
  const out = [];
  let run = '';
  const flush = () => {
    if (!run) return;
    out.push(composeJamo(run));
    run = '';
  };
  for (const p of parts) {
    if (p && HANGUL_JAMO.test(p)) {
      run += p;
    } else {
      // a run of separated jamo followed by a syllable can still compose (e.g. "ㅎㅏ ㄴ" is rare); flush first
      flush();
      if (p) out.push(p);
    }
  }
  flush();
  return out.join(' ');
}

/**
 * Normalize OCR text or a dictionary key before matching.
 * - NFC compose, full-width to half-width, lowercase
 * - common OCR misreads: 0 -> o, 1/i -> l (so ICE / lCE / 1CE match), rn -> m
 * - strip punctuation/symbols, collapse spaces, compose separated jamo
 */
export function normalizeOcr(raw) {
  let s = String(raw == null ? '' : raw).normalize('NFC');
  s = s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  s = s.toLowerCase();
  s = s.replace(/rn/g, 'm').replace(/0/g, 'o').replace(/1/g, 'l').replace(/i/g, 'l');
  s = s.replace(/[^가-힣ㄱ-ㅎㅏ-ㅣa-z\s]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (/[ㄱ-ㅎㅏ-ㅣ]/.test(s.replace(/[가-힣]/g, ''))) s = collapseJamo(s);
  return s.replace(/\s+/g, ' ').trim();
}

// Jamo-level Levenshtein distance (NFD splits Hangul syllables into jamo).
function jamoArray(text) {
  return Array.from(text.normalize('NFD'));
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/** Similarity 0..1 between two normalized strings at jamo level. */
export function jamoSimilarity(a, b) {
  const x = jamoArray(String(a).replace(/\s+/g, ''));
  const y = jamoArray(String(b).replace(/\s+/g, ''));
  if (!x.length || !y.length) return 0;
  const d = editDistance(x, y);
  return 1 - d / Math.max(x.length, y.length);
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Match normalized OCR text against the dictionary.
 * text: raw or normalized OCR text. tokens: optional [{text, confidence(0..100)}] from Tesseract.
 * Low-confidence tokens pull the score down (confidence weighting).
 * Returns [{id, label, category, score, matched, confidence, stageHints, action}] sorted by score.
 */
export function matchDictionary(text, dict, options = {}) {
  const items = Array.isArray(dict) ? dict : (dict && dict.items) || [];
  const topN = options.topN || 12;
  const minScore = options.minScore == null ? 0.6 : options.minScore;
  const normText = normalizeOcr(text);
  if (!normText) return [];
  const flatText = normText.replace(/\s+/g, '');

  // Per-token confidence lookup (normalized token -> average confidence 0..1).
  const tokens = Array.isArray(options.tokens) ? options.tokens : [];
  const tokenConf = tokens
    .map((tk) => ({ t: normalizeOcr(tk.text || ''), c: Math.max(0, Math.min(100, Number(tk.confidence) || 0)) / 100 }))
    .filter((tk) => tk.t);
  const words = normText.split(' ');
  const windows = [];
  for (let i = 0; i < words.length; i++) {
    windows.push(words[i]);
    if (i + 1 < words.length) windows.push(`${words[i]} ${words[i + 1]}`);
    if (i + 2 < words.length) windows.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  }

  const confidenceFor = (key) => {
    if (!tokenConf.length) return 0.85;
    const keySquashed = key.replace(/\s+/g, '');
    let sum = 0;
    let n = 0;
    for (const tk of tokenConf) {
      const tSquashed = tk.t.replace(/\s+/g, '');
      if (!tSquashed) continue;
      if (keySquashed.includes(tSquashed) || tSquashed.includes(keySquashed)) {
        sum += tk.c;
        n += 1;
      }
    }
    return n ? sum / n : 0.85;
  };

  const results = [];
  for (const item of items) {
    const keys = [item.label, ...(item.aliases || [])];
    let best = 0;
    let matched = '';
    let matchedConf = 0.85;
    for (const key of keys) {
      const nk = normalizeOcr(key);
      if (!nk) continue;
      const nkFlat = nk.replace(/\s+/g, '');
      let score = 0;
      if (normText.includes(nk) || flatText.includes(nkFlat)) {
        // exact substring (spaces ignored): longer keys are stronger evidence
        score = 0.75 + 0.25 * Math.min(1, nkFlat.length / 6);
      } else if (nkFlat.length >= 2) {
        let sim = 0;
        const nkSq = nk.replace(/\s+/g, '');
        for (const w of windows) {
          const wSq = w.replace(/\s+/g, '');
          if (!wSq) continue;
          // ignore very long windows against short keys
          if (wSq.length > nkSq.length * 2 + 2) continue;
          sim = Math.max(sim, jamoSimilarity(wSq, nkSq));
        }
        if (sim >= 0.8) score = sim * 0.85;
      }
      if (score > 0) {
        const conf = confidenceFor(nk);
        const weighted = score * (0.55 + 0.45 * conf);
        if (weighted > best) {
          best = weighted;
          matched = key;
          matchedConf = conf;
        }
      }
    }
    if (best >= minScore) {
      results.push({
        id: item.id,
        label: item.label,
        category: item.category,
        score: round(best),
        matched,
        confidence: round(matchedConf),
        stageHints: item.stageHints || [],
        action: item.action,
      });
    }
  }
  results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return results.slice(0, topN);
}

// ---------- stage detection ----------

export const STAGE_MIN_SCORE = 0.9;

/** Pick the unknown/fallback stage rule. */
export function fallbackStage(rules) {
  const stages = Array.isArray(rules) ? rules : (rules && rules.stages) || [];
  const found = stages.find((s) => s.fallback) || stages.find((s) => s.id === 'unknown');
  return found || { id: 'unknown', title: '무슨 화면인지 잘 모르겠어요', guidance: '화면을 가까이·밝게 다시 찍어 보세요.', pressNow: [], avoid: [], next: '', keywords: [] };
}

/**
 * Rule-based screen stage classification from dictionary matches.
 * matches: output of matchDictionary. rules: array or {stages} from stage-rules.json.
 * Returns {stageId, title, guidance, pressNow, avoid, next, confidence, score, matchedIds}.
 */
export function detectStage(matches, rules) {
  const stages = Array.isArray(rules) ? rules : (rules && rules.stages) || [];
  const list = Array.isArray(matches) ? matches.filter((m) => m && m.score > 0) : [];
  const fallback = fallbackStage(stages);
  const make = (rule, confidence, score, matchedIds) => ({
    stageId: rule.id,
    title: rule.title,
    guidance: rule.guidance,
    pressNow: Array.isArray(rule.pressNow) ? rule.pressNow.slice() : [],
    avoid: Array.isArray(rule.avoid) ? rule.avoid.slice() : [],
    next: rule.next || '',
    confidence,
    score: round(score),
    matchedIds,
  });
  if (!list.length) return make(fallback, 'low', 0, []);

  const norm = (s) => normalizeOcr(s).replace(/\s+/g, '');
  let best = null;
  for (const rule of stages) {
    if (rule.fallback || rule.id === 'unknown') continue;
    const kws = (rule.keywords || []).map(norm).filter(Boolean);
    let score = 0;
    for (const m of list) {
      let s = 0;
      if (Array.isArray(m.stageHints) && m.stageHints.includes(rule.id)) s += 1.0;
      const mm = norm(m.matched || '');
      if (mm && kws.length && kws.some((k) => mm.includes(k) || k.includes(mm))) s += 0.4;
      score += s * m.score;
    }
    if (score > 0 && (!best || score > best.score + 1e-9)) best = { rule, score };
  }
  if (!best || best.score < STAGE_MIN_SCORE) {
    return make(fallback, 'low', best ? best.score : 0, list.map((m) => m.id));
  }
  const confidence = best.score >= 2.5 ? 'high' : best.score >= 1.4 ? 'medium' : 'low';
  return make(best.rule, confidence, best.score, list.map((m) => m.id));
}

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
