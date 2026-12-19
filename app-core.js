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

// ---------- match safety / priority constants ----------

export const PRIMARY_SCORE = 0.78;
export const PRIMARY_CONF = 0.6;
export const CORE_PRIMARY_SCORE = 0.75;
export const CORE_PRIMARY_CONF = 0.45;
export const RISK_MIN_SCORE = 0.82;
export const RISK_MIN_CONF = 0.75;

// Core action buttons that must always surface as explanation cards when read.
export const CORE_ACTION_ORDER = Object.freeze(['order-button', 'cart', 'cancel']);
const CORE_KEYS = {
  'order-button': ['주문하기', '결제하기'],
  cart: ['장바구니', '주문 확인', '주문내역', '주문 목록'],
  cancel: ['취소', '이전', '처음으로', '뒤로'],
};
// Menu modifiers that belong to the dish name on the same line (e.g. "햄버거 세트").
const COMPOUND_MODIFIER_IDS = new Set(['set', 'single']);
// Dangerous / easily-misleading items: exact whole-word (or numeric-boundary) match only.
const RISK_KEY_RE = /(품절|매진|sold\s*out|0\s*원|결제\s*취소|승인\s*취소|거래\s*취소|주문\s*취소|카드\s*등록|자동\s*결제|회원\s*가입|환불|반환|초기화)/;

function toHalfWidth(value) {
  return String(value == null ? '' : value).normalize('NFC')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/** True for items whose wrong match would mislead the user (avoid items, 0원, 결제 취소 ...). */
export function isRiskItem(item) {
  if (!item) return false;
  if (item.action === 'avoid') return true;
  if (item.id === 'zero-pay' || item.action === 'avoid') return true;
  const keys = [item.label, ...(Array.isArray(item.aliases) ? item.aliases : [])];
  return keys.some((k) => RISK_KEY_RE.test(toHalfWidth(k)));
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Numeric boundary: "0원" must NOT match the tail of "12,400원" / "4,000원".
function findNumericBoundary(rawText, key) {
  const k = toHalfWidth(key).toLowerCase().replace(/[\s,]/g, '');
  if (!k) return null;
  const hay = toHalfWidth(rawText).toLowerCase().replace(/[\s,]/g, '');
  const re = new RegExp(`(?<![0-9.])${escapeRegExp(k)}(?![0-9])`);
  const m = re.exec(hay);
  if (!m) return null;
  return { index: m.index, key: k };
}

// Whole-token boundary on normalized text ("품절" matches "품절" but not "품절임박" or a fuzzy neighbour).
function findWordBoundary(normText, nk) {
  if (!nk) return null;
  const re = new RegExp(`(?:^|\\s)(${escapeRegExp(nk)})(?=\\s|$)`);
  const m = re.exec(normText);
  if (!m) return null;
  const start = m.index + (m[0].length - m[1].length);
  return { start, end: start + m[1].length };
}

function flexibleFind(normText, nk) {
  const chars = Array.from(nk.replace(/\s+/g, ''));
  if (!chars.length) return null;
  const re = new RegExp(chars.map(escapeRegExp).join('\\s*'));
  const m = re.exec(normText);
  if (!m) return null;
  return { start: m.index, end: m.index + m[0].length };
}

function tokenSpan(normText, start, end) {
  let a = start;
  while (a > 0 && normText[a - 1] !== ' ') a -= 1;
  let b = end;
  while (b < normText.length && normText[b] !== ' ') b += 1;
  return [a, b].every((i) => i >= 0) ? [a, b] : null;
}

// Skip bare generic words that are part of a risk phrase or another label.
function isBlockedGenericKey(itemId, nk, normText, span) {
  if (!span) return false;
  const tokens = normText.split(' ');
  let pos = 0;
  let idx = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    if (span[0] >= pos && span[0] <= pos + tokens[i].length) { idx = i; break; }
    pos += tokens[i].length + 1;
  }
  if (idx < 0) return false;
  if (itemId === 'cancel' && nk === '취소') {
    const prev = tokens[idx - 1] || '';
    if (['주문', '결제', '승인', '거래', '예약'].includes(prev)) return true;
  }
  if (itemId === 'order-button' && nk === '결제') {
    const prev = tokens[idx - 1] || '';
    const next = tokens[idx + 1] || '';
    if (['취소', '수단', '방법', '금액', '오류', '실패', '내역'].includes(next)) return true;
    if (['0원', 'o원', '무료'].includes(prev)) return true;
  }
  // "옵션 선택" is the option-screen header, not the "옵션 추가" (샷·시럽) step.
  if (itemId === 'option' && nk === '옵션') {
    const next = tokens[idx + 1] || '';
    if (next === '선택') return true;
  }
  // "선택 완료" / "옵션 선택" / "메뉴 선택" / "선택하세요": 선택 is part of a label or header, not the 담기 button.
  if (itemId === 'add-to-cart' && nk === '선택') {
    const prev = tokens[idx - 1] || '';
    const next = tokens[idx + 1] || '';
    const tok = tokens[idx] || '';
    if (next === '완료' || prev === '옵션' || prev === '메뉴') return true;
    if (tok !== '선택' && tok !== '선택하기') return true;
  }
  return false;
}

// Confidence for strict (risk) matches: if tokenConf is supplied, the key must align with it.
function strictConfidenceFor(key, tokenConf) {
  if (!tokenConf.length) return 0.85;
  const keySquashed = key.replace(/\s+/g, '');
  let sum = 0;
  let n = 0;
  for (const tk of tokenConf) {
    const t = (tk.t || '').replace(/\s+/g, '');
    if (!t) continue;
    if (keySquashed.includes(t) || t.includes(keySquashed)) { sum += tk.c; n += 1; }
  }
  return n ? sum / n : null;
}

// Merge adjacent "<menu> <set>" matches (e.g. "햄버거 세트") into one card.
function mergeCompoundResults(results, normText, items) {
  if (results.length < 2) return results;
  const mods = results.filter((r) => COMPOUND_MODIFIER_IDS.has(r.id) && Array.isArray(r.span));
  if (!mods.length) return results;
  const byId = new Map((items || []).map((it) => [it.id, it]));
  // Token positions on the normalized text.
  const tokenList = [];
  let cursor = 0;
  for (const tok of normText.split(' ')) {
    tokenList.push({ text: tok, start: cursor, end: cursor + tok.length });
    cursor += tok.length + 1;
  }
  const tokenAt = (index) => {
    let pos = 0;
    for (let i = 0; i < tokenList.length; i += 1) {
      if (index >= tokenList[i].start && index <= tokenList[i].end) return i;
      pos = tokenList[i].end + 1;
    }
    return -1;
  };
  const itemMatchesToken = (item, token) => {
    if (!item || !token) return false;
    const keys = [item.label, ...(item.aliases || [])].map(normalizeOcr).filter(Boolean);
    return keys.some((k) => {
      const kf = k.replace(/\s+/g, '');
      return kf && (token === kf || token.includes(kf));
    });
  };
  const removed = new Set();
  for (const mod of mods) {
    if (removed.has(mod)) continue;
    const mi = tokenAt(mod.span[0]);
    if (mi < 0) continue;
    const neighbours = [tokenList[mi - 1], tokenList[mi + 1]].filter(Boolean);
    for (const nb of neighbours) {
      const food = results.find((r) => r !== mod && !removed.has(r) && r.category === 'menu'
        && r.action !== 'avoid' && !COMPOUND_MODIFIER_IDS.has(r.id) && !r.mergedWith
        && itemMatchesToken(byId.get(r.id), nb.text));
      if (!food) continue;
      const start = Math.min(mod.span[0], nb.start);
      const end = Math.max(mod.span[1], nb.end);
      food.span = [start, end];
      food.matched = normText.slice(start, end).trim();
      food.score = round(Math.min(1, Math.max(food.score, mod.score) + 0.02));
      food.mergedWith = [mod.id];
      removed.add(mod);
      break;
    }
  }
  return results.filter((r) => !removed.has(r));
}

// Price token: "3,500원" or "8,900 원" as read; also a thousands-grouped number whose
// trailing "원" OCR mangled differently ("8,9002!", "4,5007!", "2,5002", "2.500원", "2,500").
const PRICE_RE = /\d[\d.,]*\s*원|\d{1,3}(?:[,.]\d{3})+/g;

function formatPrice(raw) {
  const digits = String(raw == null ? '' : raw).replace(/[^\d]/g, '').replace(/^0+(?=\d)/, '');
  if (!digits) return '';
  if (digits.length <= 3) return `${digits}원`;
  return `${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}원`;
}

function findPrices(line) {
  const out = [];
  const re = new RegExp(PRICE_RE.source, 'g');
  let m;
  while ((m = re.exec(line))) {
    const price = formatPrice(m[0]);
    if (price) out.push({ price, index: m.index, end: m.index + m[0].length });
    if (!m[0].length) re.lastIndex += 1;
  }
  return out;
}

// Attach prices to menu cards from the same line or an adjacent name/price line pair.
function attachPrices(results, rawText) {
  if (!rawText) return results;
  const menuItems = results.filter((r) => r.category === 'menu' && r.matched);
  if (!menuItems.length) return results;
  const keyOf = (r) => normalizeOcr(r.matched).replace(/\s+/g, '');
  const lines = String(rawText).split(/\r?\n/);
  const info = lines.map((line) => {
    const lineNorm = normalizeOcr(line).replace(/\s+/g, '');
    const prices = findPrices(line);
    const hits = [];
    if (lineNorm) {
      for (const r of menuItems) {
        const k = keyOf(r);
        if (!k) continue;
        const pos = lineNorm.indexOf(k);
        if (pos >= 0) hits.push({ r, pos });
      }
    }
    hits.sort((a, b) => a.pos - b.pos);
    return { line, lineNorm, prices, hits: hits.map((h) => h.r) };
  });
  const setPrice = (r, price) => { if (r && price && !r.price) r.price = price; };

  // Pass 1: menu name and price on the same OCR line (one or several columns).
  for (const d of info) {
    if (!d.prices.length || !d.hits.length) continue;
    if (d.prices.length === 1 && d.hits.length === 1) {
      setPrice(d.hits[0], d.prices[0].price);
      continue;
    }
    const used = new Set();
    let prevEnd = 0;
    for (let pi = 0; pi < d.prices.length; pi += 1) {
      const p = d.prices[pi];
      const seg = normalizeOcr(d.line.slice(prevEnd, p.index)).replace(/\s+/g, '');
      prevEnd = p.end;
      if (!seg) continue;
      const inSeg = d.hits.filter((r) => keyOf(r) && seg.includes(keyOf(r)));
      if (inSeg.length === 1 && !inSeg[0].price) {
        setPrice(inSeg[0], p.price);
        used.add(pi);
      }
    }
    // Fallback when OCR puts all names first and all prices after (e.g. "아메리카노 카페라떼 4,500원 5,000원").
    if (d.prices.length === d.hits.length) {
      const remHits = d.hits.filter((r) => !r.price);
      const remPrices = d.prices.filter((_, i) => !used.has(i));
      if (remHits.length && remHits.length === remPrices.length) {
        remHits.forEach((r, k) => setPrice(r, remPrices[k].price));
      }
    }
  }

  // Pass 2: OCR puts a row of names on one line and the prices right below/above as another line.
  const PAY_LINE_RE = /(장바구니|주문\s*확인|주문내역|주문\s*목록|합계|총\s*금액|총액|결제\s*금액|결제하기|주문하기|취소)/;
  for (let i = 0; i < info.length; i += 1) {
    const d = info[i];
    if (!d.prices.length || d.hits.length || PAY_LINE_RE.test(d.line)) continue;
    for (const j of [i - 1, i + 1]) {
      if (j < 0 || j >= info.length) continue;
      const n = info[j];
      if (n.prices.length || !n.hits.length) continue;
      const names = n.hits.filter((r) => !r.price);
      if (!names.length) continue;
      if (names.length === d.prices.length) {
        names.forEach((r, k) => setPrice(r, d.prices[k].price));
        break;
      }
      if (names.length === 1 && d.prices.length === 1) {
        setPrice(names[0], d.prices[0].price);
        break;
      }
    }
  }

  // Pass 3: OCR groups all menu names in one column and all prices in a separate block
  // ("아메리카노 / 카페라떼 / ... / 3,500원 / 4,500원 / ..."). Pair the remaining unpriced
  // menu cards with the remaining price-only lines in reading order when the counts match.
  const orderedNames = [];
  for (const d of info) for (const r of d.hits) if (!orderedNames.includes(r)) orderedNames.push(r);
  const leftoverNames = orderedNames.filter((r) => !r.price);
  const leftoverPrices = [];
  for (const d of info) {
    if (!d.prices.length || d.hits.length || PAY_LINE_RE.test(d.line)) continue;
    for (const p of d.prices) leftoverPrices.push(p);
  }
  if (leftoverNames.length && leftoverNames.length === leftoverPrices.length) {
    leftoverNames.forEach((r, k) => setPrice(r, leftoverPrices[k].price));
  }
  return results;
}

/**
 * Match normalized OCR text against the dictionary.
 * text: raw or normalized OCR text. tokens: optional [{text, confidence(0..100)}] from Tesseract.
 * Low-confidence tokens pull the score down (confidence weighting).
 * Risk items (품절, 0원 결제, 결제 취소 ...) require an exact whole-word/numeric-boundary match.
 * Returns [{id, label, category, score, matched, confidence, stageHints, action, core, span, price?}] sorted by score.
 */
export function matchDictionary(text, dict, options = {}) {
  const items = Array.isArray(dict) ? dict : (dict && dict.items) || [];
  const topN = options.topN || 12;
  const minScore = options.minScore == null ? 0.6 : options.minScore;
  const rawText = String(text == null ? '' : text);
  const normText = normalizeOcr(rawText);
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
    const risk = isRiskItem(item);
    const coreKeys = (CORE_KEYS[item.id] || []).map(normalizeOcr);
    const keys = [item.label, ...(item.aliases || [])];
    let best = null;
    for (const key of keys) {
      const nk = normalizeOcr(key);
      if (!nk) continue;
      const nkFlat = nk.replace(/\s+/g, '');
      const hasDigit = /[0-9]/.test(key);
      let score = 0;
      let matched = '';
      let span = null;
      let conf = 0.85;
      let core = false;

      if (risk) {
        // Exact whole-key match only (whole token / numeric boundary); never fuzzy.
        let boundary = null;
        if (hasDigit) {
          boundary = findNumericBoundary(rawText, key);
          if (boundary) { matched = String(key).trim(); span = null; }
        } else {
          boundary = findWordBoundary(normText, nk);
          if (boundary) { matched = normText.slice(boundary.start, boundary.end); span = [boundary.start, boundary.end]; }
        }
        if (!boundary) continue;
        if (isBlockedGenericKey(item.id, nk, normText, span)) continue;
        const strictConf = strictConfidenceFor(nk, tokenConf);
        if (strictConf == null || strictConf < RISK_MIN_CONF) continue;
        score = 0.88 + 0.12 * Math.min(1, nkFlat.length / 4);
        conf = strictConf;
        const weighted = score * (0.55 + 0.45 * conf);
        if (weighted < RISK_MIN_SCORE) continue;
        if (!best || weighted > best.weighted) best = { weighted, matched, confidence: conf, span, core: false };
        continue;
      }

      // --- normal items ---
      core = coreKeys.some((ck) => ck && (nk === ck || nk.includes(ck)));
      const directIdx = normText.indexOf(nk);
      if (directIdx >= 0 || flatText.includes(nkFlat)) {
        if (directIdx >= 0) {
          span = tokenSpan(normText, directIdx, directIdx + nk.length);
          matched = span ? normText.slice(span[0], span[1]) : key;
        } else {
          const hit = flexibleFind(normText, nk);
          span = hit ? [hit.start, hit.end] : null;
          matched = String(key).trim();
        }
        if (core) {
          score = 0.9 + 0.1 * Math.min(1, nkFlat.length / 4);
        } else {
          // exact substring (spaces ignored): longer keys are stronger evidence
          score = 0.75 + 0.25 * Math.min(1, nkFlat.length / 6);
        }
      } else if (nkFlat.length >= 3 || (core && nkFlat.length >= 3)) {
        let sim = 0;
        let bestWin = '';
        const nkSq = nk.replace(/\s+/g, '');
        for (const w of windows) {
          const wSq = w.replace(/\s+/g, '');
          if (!wSq) continue;
          // ignore very long windows against short keys
          if (wSq.length > nkSq.length * 2 + 2) continue;
          const s = jamoSimilarity(wSq, nkSq);
          if (s > sim) { sim = s; bestWin = w; }
        }
        if (sim >= 0.8) {
          matched = bestWin;
          if (core && nkFlat.length >= 3) {
            // Core buttons get a stronger weight so OCR near-misses (결재하기) still surface.
            score = Math.min(1, 0.8 + 0.2 * sim);
          } else {
            score = sim * 0.85;
          }
        }
      }
      if (!score) continue;
      if (isBlockedGenericKey(item.id, nk, normText, span)) continue;
      conf = confidenceFor(nk);
      // Core action buttons (결제하기/주문하기/장바구니/취소 ...) must surface even when OCR token confidence is shaky.
      const weighted = core ? score : score * (0.55 + 0.45 * conf);
      if (!best || weighted > best.weighted) best = { weighted, matched: matched || key, confidence: conf, span, core };
    }
    if (best && best.weighted >= minScore) {
      const entry = {
        id: item.id,
        label: item.label,
        category: item.category,
        score: round(best.weighted),
        matched: best.matched,
        confidence: round(best.confidence),
        stageHints: item.stageHints || [],
        action: item.action,
        core: Boolean(best.core),
      };
      if (Array.isArray(best.span)) entry.span = best.span;
      results.push(entry);
    }
  }
  const merged = mergeCompoundResults(results, normText, items);
  attachPrices(merged, rawText);
  merged.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  // Core action buttons are never pushed out of the result cap by menu items.
  const guaranteed = merged.filter((m) => m.core && m.score >= CORE_PRIMARY_SCORE);
  const rest = merged.filter((m) => !guaranteed.includes(m));
  const out = [...guaranteed, ...rest.slice(0, Math.max(0, topN - guaranteed.length))];
  out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return out;
}

/**
 * Pick the explanation cards shown as primary ("화면에 보이는 버튼들").
 * Core action buttons (주문하기/결제하기, 장바구니, 취소) are listed first.
 */
export function selectPrimaryMatches(matches, options = {}) {
  const list = Array.isArray(matches) ? matches.filter(Boolean) : [];
  const minScore = options.primaryScore == null ? PRIMARY_SCORE : options.primaryScore;
  const minConf = options.primaryConf == null ? PRIMARY_CONF : options.primaryConf;
  const selected = list.filter((m) => {
    // Core action buttons are always included once matched, regardless of the card cap or OCR token confidence.
    if (m.core) return m.score >= CORE_PRIMARY_SCORE;
    return m.score >= minScore && (m.score >= 0.9 || m.confidence >= minConf);
  });
  const rank = (m) => {
    const i = CORE_ACTION_ORDER.indexOf(m.id);
    return i < 0 ? CORE_ACTION_ORDER.length : i;
  };
  return selected.slice().sort((a, b) => rank(a) - rank(b) || b.score - a.score || a.id.localeCompare(b.id));
}

/**
 * Read the cart count/amount from OCR text (e.g. "장바구니 2개 12,400원").
 * Returns {count, amount, text} or null.
 */
export function extractCartInfo(text) {
  const raw = String(text == null ? '' : text);
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);
  const cartRe = /장바구니|주문\s*확인|주문내역|주문\s*목록/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const cm = cartRe.exec(line);
    if (!cm) continue;
    // Look at the cart line and the next line for count / amount.
    const windowLines = [line, lines[i + 1] || ''];
    let count = null;
    let amount = '';
    for (const part of windowLines) {
      if (count == null) {
        const c = /(?:^|[^\d])(\d{1,3})\s*개/.exec(part);
        if (c) count = Number(c[1]);
      }
      if (!amount) {
        const a = findPrices(part)[0];
        if (a) amount = a.price;
      }
    }
    if (count == null && !amount) count = 0;
    const bits = [];
    if (count != null && count > 0) bits.push(`${count}개`);
    if (amount) bits.push(amount);
    return { count, amount, text: bits.join(' · ') };
  }
  return null;
}

/** TTS control visibility for browsers without speechSynthesis. */
export function ttsUiState(ttsSupported) {
  const on = ttsSupported === true;
  return Object.freeze({
    barHidden: !on,
    hintVisible: !on,
    speakButtons: on,
    settingsDisabled: !on,
  });
}

// ---------- stage detection ----------

export const STAGE_MIN_SCORE = 0.9;
// Thin-OCR honesty guard (v0.2.5): with fewer than 25 normalized characters or at most 2 cards
// the stage confidence is never "high" — it is lowered to "low" so a sparse grayscale read
// cannot look certain.
export const THIN_STAGE_TEXT_MIN = 25;
export const THIN_STAGE_CARDS_MAX = 2;
// Payment-method signals that make a screen a "pay_method" step rather than a cart confirmation.
export const PAY_METHOD_SIGNAL_IDS = Object.freeze(['card', 'easy-pay', 'pay-method', 'cash']);

// "누르지 마세요" entries from stage rules may only appear when the exact term is really in the OCR text.
function avoidEntryTerms(entry) {
  return String(entry == null ? '' : entry)
    .replace(/\([^)]*\)/g, ' ')
    .split(/[·,/]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function exactTermInText(term, hayLower) {
  const chars = Array.from(toHalfWidth(term).toLowerCase().replace(/\s+/g, ''));
  if (!chars.length) return false;
  const re = new RegExp(`(?:^|[^가-힣a-z0-9])${chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')}(?![가-힣a-z0-9])`);
  return re.test(hayLower);
}

/** Filter a stage's candidate avoid list to entries actually present in the OCR text. */
export function visibleStageAvoids(avoidList, rawText) {
  const list = Array.isArray(avoidList) ? avoidList : [];
  const hay = toHalfWidth(rawText).toLowerCase().replace(/\s+/g, ' ').trim();
  if (!hay || !list.length) return [];
  return list.filter((entry) => avoidEntryTerms(entry).some((term) => exactTermInText(term, hay)));
}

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
 * When cart + payment signals are visible, the cart/payment confirmation stage wins over
 * earlier menu-selection stages. "high" confidence needs a clear margin over competing stages.
 * evidence: optional { textLength, cardCount } from the OCR result; when the reading is thin
 * (textLength < 25 or cardCount <= 2) the confidence is lowered to "low".
 */
export function detectStage(matches, rules, evidence) {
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
  const scored = [];
  for (const rule of stages) {
    if (rule.fallback || rule.id === 'unknown') continue;
    const kws = (rule.keywords || []).map(norm).filter(Boolean);
    let score = 0;
    let anchors = 0;
    for (const m of list) {
      let s = 0;
      if (Array.isArray(m.stageHints) && m.stageHints.includes(rule.id)) { s += 1.0; anchors += 1; }
      const mm = norm(m.matched || '');
      if (mm && kws.length && kws.some((k) => mm.includes(k) || k.includes(mm))) s += 0.4;
      score += s * m.score;
    }
    if (score > 0) scored.push({ rule, score, anchors });
  }
  scored.sort((a, b) => b.score - a.score || (Number(a.rule.order) || 50) - (Number(b.rule.order) || 50));
  if (!scored.length || scored[0].score < STAGE_MIN_SCORE) {
    return make(fallback, 'low', scored.length ? scored[0].score : 0, list.map((m) => m.id));
  }

  const orderOf = (rule) => Number(rule.order) || 50;
  const cartSeen = list.some((m) => m.id === 'cart' && m.score >= 0.75);
  const payCtaSeen = list.some((m) => m.id === 'order-button' && m.score >= 0.75);
  const totalSeen = list.some((m) => m.id === 'order-total' && m.score >= 0.75);

  let best = scored[0];
  let overridden = false;
  const cartRule = stages.find((s) => s.id === 'cart_confirm');
  const early = best.rule.id !== 'cart_confirm' && cartRule && orderOf(best.rule) < orderOf(cartRule);
  if (early && cartSeen && (payCtaSeen || totalSeen)) {
    const cartScored = scored.find((x) => x.rule.id === 'cart_confirm');
    best = { rule: cartRule, score: cartScored ? cartScored.score : 1.0, anchors: cartScored ? cartScored.anchors : 1 };
    overridden = true;
  }

  // 결제 수단 선택 화면(신용카드 · 간편결제 · 카드 결제 · 카카오페이 · 네이버페이 · 결제 수단 …):
  // a header "결제하기" alone must not read as cart confirmation when payment-method buttons are on screen.
  const payRule = stages.find((s) => s.id === 'pay_method');
  const paySignals = list.filter((m) => PAY_METHOD_SIGNAL_IDS.includes(m.id) && m.score >= 0.75);
  const payMethodStrong = paySignals.length >= 2 || paySignals.some((m) => m.id === 'pay-method');
  if (payRule && !cartSeen && payMethodStrong && best.rule.id !== 'pay_method' && best.rule.id !== 'card_receipt'
    && orderOf(best.rule) <= orderOf(payRule)) {
    const pmScored = scored.find((x) => x.rule.id === 'pay_method');
    best = { rule: payRule, score: pmScored ? pmScored.score : round(1.0 * paySignals.length), anchors: pmScored ? pmScored.anchors : paySignals.length };
    overridden = true;
  }

  const runnerUp = scored.find((x) => x.rule.id !== best.rule.id);
  const runnerUpScore = runnerUp ? runnerUp.score : 0;
  const margin = runnerUpScore > 0 ? best.score / runnerUpScore : Infinity;
  const strongAnchor = best.anchors >= 1;
  let confidence;
  if (best.score >= 2.5 && margin >= 1.25 && strongAnchor) confidence = 'high';
  else if (best.score >= 1.4 && margin >= 1.02) confidence = 'medium';
  else confidence = 'low';
  // Mixed screens (e.g. many menu items plus a cart bar) are conflicting evidence: never claim "high".
  const conflictingEarlier = scored.some((x) => x.rule.id !== best.rule.id && orderOf(x.rule) < orderOf(best.rule) && x.score >= 1.0);
  if (conflictingEarlier && confidence === 'high') confidence = 'medium';
  if (overridden && cartSeen && payCtaSeen && confidence === 'low') confidence = 'medium';
  // Thin OCR honesty: a sparse read (few characters or cards) must never claim high confidence.
  const textLength = evidence && Number.isFinite(Number(evidence.textLength)) ? Number(evidence.textLength) : null;
  const cardCount = evidence && Number.isFinite(Number(evidence.cardCount)) ? Number(evidence.cardCount) : null;
  const thinReading = (textLength != null && textLength < THIN_STAGE_TEXT_MIN)
    || (cardCount != null && cardCount <= THIN_STAGE_CARDS_MAX);
  if (thinReading) confidence = 'low';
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
