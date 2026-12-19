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
  // v0.2.6: a 2-character payment-method button must never fall under the primary score floor.
  cash: ['현금'],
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
// Actual pixel size of a drawable source (image bitmap, canvas, video element).
// Video elements have width/height 0 unless attributes are set, so prefer videoWidth/videoHeight.
export function sourceDimensions(source) {
  const width = (source && (source.videoWidth || source.width)) || 1;
  const height = (source && (source.videoHeight || source.height)) || 1;
  return { width, height };
}

// Internal helpers shared with the split modules (exported for app-core-match.js / app-core-vision.js).
export { round, CORE_KEYS, toHalfWidth, findNumericBoundary, findWordBoundary, flexibleFind, tokenSpan, isBlockedGenericKey, strictConfidenceFor, mergeCompoundResults, formatPrice, findPrices, attachPrices };

// Matching, extraction and stage detection (including the redBadgeSeen confidence rule)
// live in app-core-match.js; next-stage, vision, validation and helpers live in app-core-vision.js.
export {
  matchDictionary, selectPrimaryMatches, extractCartInfo, extractPaymentAmount, RED_BADGE_WARNING, AMOUNT_UNREADABLE, soldOutWarning, extractSoldOutMenus, SOLD_OUT_WARNING_STAGES, soldOutWarningAllowed, matchCardPresentation, ttsUiState, STAGE_MIN_SCORE, THIN_STAGE_TEXT_MIN, THIN_STAGE_CARDS_MAX, PAY_METHOD_SIGNAL_IDS, visibleStageAvoids, fallbackStage, detectStage,
} from './app-core-match.js?v=0.2.9';
export {
  nextStage, PROVIDERS, DEFAULT_MODELS, VISION_PROMPT, buildVisionPrompt, buildVisionRequest, extractVisionText, parseVisionResponse, VALID_ACTIONS, dictValidate, stageValidate, fitSize, maskKey, spokenSummary,
} from './app-core-vision.js?v=0.2.9';
