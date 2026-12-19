// kiosk-lens pure core (v0.2.6): dictionary matching, cart/amount/sold-out extraction,
// option/risky-item handling and stage detection. Split out of app-core.js and re-exported there.
// No fetch / XMLHttpRequest here.
import {
  BRAND, APP_ID, formatPageTitle, isStandalone, normalizeOcr, jamoSimilarity,
  PRIMARY_SCORE, PRIMARY_CONF, CORE_PRIMARY_SCORE, CORE_PRIMARY_CONF, RISK_MIN_SCORE, RISK_MIN_CONF,
  CORE_ACTION_ORDER, isRiskItem,
  round, CORE_KEYS, toHalfWidth, findNumericBoundary, findWordBoundary, flexibleFind, tokenSpan, isBlockedGenericKey, strictConfidenceFor, mergeCompoundResults, formatPrice, findPrices, attachPrices,
} from './app-core.js?v=0.2.9';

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

/**
 * Extract the total payment amount shown on a payment screen (e.g. big red "12,400원"
 * under "총 결제금액").
 * Returns {amount, label, unreadable} or null. unreadable=true means the total label was read
 * but no amount could be parsed. options.stageId='pay_method' also accepts a single standalone
 * amount line when the label itself was not read.
 */
export function extractPaymentAmount(rawText, options = {}) {
  const text = String(rawText == null ? '' : rawText);
  if (!text.trim()) return null;
  const lines = text.split(/\r?\n/);
  const totalRe = /(총\s*결제\s*금액|총\s*결제\s*금|결제\s*금액|결제\s*금|총\s*금액|총금액|합계\s*금액|합계|총액)/;
  const amountRe = /(\d[\d,.\s]*\d|\d)\s*원/;
  const standaloneRe = /^\s*(\d{1,3}(?:[,.]\d{3})+|\d{3,})\s*(?:원|[^\d\s])?\s*$/;
  const amountIn = (s) => {
    const str = String(s || '');
    const m = amountRe.exec(str);
    if (m) {
      const price = formatPrice(m[0]);
      if (price && price.replace(/[^\d]/g, '').length >= 3) return price;
    }
    // 원 mangled by OCR ("12,4008", "12,400°"): a thousands-grouped number next to the
    // total label is the amount; findPrices already accepts that shape.
    const grouped = findPrices(str).find((p) => p.price.replace(/[^\d]/g, '').length >= 4);
    return grouped ? grouped.price : '';
  };
  const standaloneAmounts = () => {
    const out = [];
    for (const line of lines) {
      const m = standaloneRe.exec(line);
      if (!m) continue;
      const price = formatPrice(m[1]);
      if (price && !out.includes(price)) out.push(price);
    }
    return out;
  };
  let labelSeen = false;
  let label = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lm = totalRe.exec(line);
    if (!lm) continue;
    labelSeen = true;
    label = lm[1];
    const rest = line.slice(lm.index + lm[0].length);
    const same = amountIn(rest);
    if (same) return { amount: same, label, unreadable: false };
    const around = [lines[i + 1] || '', lines[i - 1] || ''];
    for (const near of around) {
      const nearAmount = amountIn(near);
      if (nearAmount) return { amount: nearAmount, label, unreadable: false };
    }
    const single = standaloneAmounts();
    if (single.length === 1) return { amount: single[0], label, unreadable: false };
    return { amount: '', label, unreadable: true };
  }
  // No total label: on a payment-method screen a single standalone amount line is the total.
  if (!labelSeen && options && options.stageId === 'pay_method') {
    const single = standaloneAmounts();
    if (single.length === 1) return { amount: single[0], label: '', unreadable: false };
  }
  return null;
}

export const RED_BADGE_WARNING = '빨간 배지가 보여요 — 품절 메뉴가 있는지 확인하세요.';

// A 품절 badge only makes sense on menu/cart screens. On payment/points/receipt screens
// red elements are amounts and buttons, and a 품절 warning there is fabricated noise
// (03 payment screen kept showing one). Unknown screens keep the honest notice.
export const SOLD_OUT_WARNING_STAGES = Object.freeze(['menu_select', 'cart_confirm', 'unknown']);
export function soldOutWarningAllowed(stageId) {
  return SOLD_OUT_WARNING_STAGES.includes(stageId);
}

/**
 * Card presentation for one dictionary match. A menu paired with a 품절 badge must not
 * keep its normal "누르기 / 장바구니에 담겨요" guidance next to the sold-out warning —
 * the card flips to avoid with sold-out meaning/effect instead.
 */
export function matchCardPresentation(match, item, soldOutMenus) {
  const soldOut = Boolean(match && Array.isArray(soldOutMenus)
    && soldOutMenus.some((s) => s && s.id && s.id === match.id));
  if (soldOut) {
    return {
      soldOut: true,
      action: 'avoid',
      meaning: '품절된 메뉴예요. 지금은 주문할 수 없어요.',
      effect: '눌러도 주문할 수 없어요. 다른 메뉴를 고르세요.',
      tip: '',
    };
  }
  return {
    soldOut: false,
    action: (item && item.action) || (match && match.action) || 'neutral',
    meaning: item ? item.meaning : '',
    effect: item ? item.effect : '',
    tip: item ? (item.tip || '') : '',
  };
}
export const AMOUNT_UNREADABLE = '금액을 못 읽었어요 — 화면의 총 결제금액을 직접 확인하세요.';

/** Warning sentence for a sold-out menu ("딸기라떼 — 품절된 메뉴예요. 누를 수 없어요. 다른 메뉴를 고르세요."). */
export function soldOutWarning(name) {
  const n = String(name == null ? '' : name).trim();
  return n
    ? `${n} — 품절된 메뉴예요. 누를 수 없어요. 다른 메뉴를 고르세요.`
    : '품절된 메뉴가 있어요. 누를 수 없어요. 다른 메뉴를 고르세요.';
}

function rowBandsOverlap(a, b) {
  if (!a || !b) return false;
  const ha = Math.max(1, a.y1 - a.y0);
  const hb = Math.max(1, b.y1 - b.y0);
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  return iy >= 0.4 * Math.min(ha, hb);
}

/**
 * Pair each 품절 hit with the menu name on the same row (or the same/neighbour text line).
 * input: { text, lines:[{text, bbox}], matches, dict }
 * Returns [{id, name}] (empty when 품절 is not on screen).
 */
export function extractSoldOutMenus(input = {}) {
  const text = String(input.text == null ? '' : input.text);
  const matches = Array.isArray(input.matches) ? input.matches : [];
  const hasSold = matches.some((m) => m && m.id === 'sold-out') || /품\s*절/.test(text);
  if (!hasSold) return [];
  const dictItems = Array.isArray(input.dict) ? input.dict : (input.dict && Array.isArray(input.dict.items) ? input.dict.items : []);
  const labelFor = (id) => {
    const it = dictItems.find((d) => d && d.id === id);
    return it ? String(it.label || '') : '';
  };
  const menuMatches = matches.filter((m) => m && m.category === 'menu' && m.id !== 'sold-out' && m.matched);
  const nameOf = (m) => labelFor(m.id) || String(m.matched || '');
  const keyOf = (m) => {
    // Use the dictionary item's own label/aliases so a fuzzy match on another menu name
    // (e.g. 카페라떼 matched from 딸기라떼) never pairs with the wrong row.
    const it = dictItems.find((d) => d && d.id === m.id);
    const keys = it ? [it.label, ...(Array.isArray(it.aliases) ? it.aliases : [])] : [];
    if (!keys.length) keys.push(m.matched || '');
    return keys.map((k) => normalizeOcr(k).replace(/\s+/g, '')).filter(Boolean);
  };
  const found = [];
  const add = (id, name) => {
    const n = String(name || '').trim();
    if (!n || found.some((f) => f.name === n)) return;
    found.push({ id, name: n });
  };
  // Longest dictionary key wins: "딸기라떼" beats the shorter "라떼" alias of 카페라떼.
  const addMatchesIn = (lineText) => {
    const norm = normalizeOcr(lineText).replace(/\s+/g, '');
    if (!norm) return false;
    let bestLen = 0;
    const hits = [];
    for (const m of menuMatches) {
      for (const k of keyOf(m)) {
        if (k && norm.includes(k)) {
          if (k.length > bestLen) { bestLen = k.length; hits.length = 0; }
          if (k.length === bestLen) hits.push(m);
        }
      }
    }
    for (const m of hits) add(m.id, nameOf(m));
    return hits.length > 0;
  };
  const lines = Array.isArray(input.lines) ? input.lines : [];
  const soldLines = lines.filter((l) => l && l.bbox && /품\s*절/.test(String(l.text || '')));
  for (const sl of soldLines) {
    for (const mate of lines) {
      if (!mate || mate === sl || !mate.bbox || /품\s*절/.test(String(mate.text || ''))) continue;
      if (!rowBandsOverlap(mate.bbox, sl.bbox)) continue;
      addMatchesIn(mate.text);
    }
  }
  if (!found.length) {
    const rawLines = text.split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i += 1) {
      if (!/품\s*절/.test(rawLines[i])) continue;
      const candidates = [rawLines[i], rawLines[i - 1] || '', rawLines[i + 1] || ''];
      for (const cand of candidates) {
        if (addMatchesIn(cand)) break;
      }
    }
  }
  return found;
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
  if (!list.length) {
    const fb = make(fallback, 'low', 0, []);
    fb.redBadgeNotice = Boolean(evidence && evidence.redBadgeSeen === true);
    return fb;
  }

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
  // v0.2.6: a red badge was detected on screen — never claim "high" stage confidence.
  // When 품절 itself was not read, also flag the honest "check for a sold-out menu" notice.
  const soldOutMatched = list.some((m) => m.id === 'sold-out');
  const redBadgeNotice = Boolean(evidence && evidence.redBadgeSeen === true && !soldOutMatched
    && soldOutWarningAllowed(best.rule.id));
  if (evidence && evidence.redBadgeSeen === true && confidence === 'high') confidence = 'medium';
  const out = make(best.rule, confidence, best.score, list.map((m) => m.id));
  out.redBadgeNotice = redBadgeNotice;
  if (best.rule.id === 'pay_method') {
    // Never name a payment method that was not read on screen (e.g. 현금 on a card-only screen).
    const methodNames = [['card', '신용카드'], ['easy-pay', '간편결제'], ['cash', '현금']];
    const seen = methodNames.filter(([id]) => list.some((m) => m.id === id && m.score >= 0.75)).map(([, name]) => name);
    out.pressNow = seen.length ? [`${seen.join(' · ')} 중 하나`] : ['결제 방법 중 하나'];
  }
  return out;
}
