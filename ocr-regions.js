// kiosk-lens OCR helper module (v0.2.6): shared pixel/color helpers, multi-pass result merging
// and the colored/gray/red button-region detection + binarization used by ocr.js.
// Pure functions only (no DOM, no network); imported by ocr.js and unit-tested directly.

export const OCR_STRETCH = Object.freeze({ trim: 0.02 });

// Pixels at least this saturated (max-min channel) count as "colored" in the channel-contrast pass.
export const COLOR_SATURATION_MIN = 48;


// Colored/gray button-region pass (v0.2.5). Large bold white-on-color buttons and red 품절 badges
// are routinely dropped by page-level Tesseract passes (PSM 3/6/11), so each button-like region
// is cropped, binarized with inverted polarity (white letters -> dark ink) and read with PSM 7.
export const COLOR_REGION = Object.freeze({
  minAreaRatio: 0.0025,
  maxRegions: 14,
  maxSpecialRegions: 10,
  minWidth: 40,
  minHeight: 24,
  maxAreaRatio: 0.30,
  maxHeightRatio: 0.45,
  grayLumMin: 90,
  grayLumMax: 242,
  grayNeutral: 48,
  minFillRatio: 0.40,
  // v0.2.6: small strong-red badge (white letters on red, e.g. 품절) — down to 0.05% of the screen.
  badgeMinAreaRatio: 0.0005,
  badgeMinSide: 20,
  badgeMaxAreaRatio: 0.012,
  badgeMaxHeightRatio: 0.10,
  badgeMaxWidthRatio: 0.40,
  badgeRowMax: 4,
  // A real badge is a filled rectangle (fill ~0.85); red letter/digit glyphs fill only ~0.4-0.6
  // of their bbox and must go to red-text grouping, not become a fake 품절 badge.
  badgeMinFillRatio: 0.68,
  outlineMaxWidthRatio: 0.65,
  // v0.2.6: white/light button with a thin red border or red text (e.g. 취소).
  outlineMinWidth: 60,
  outlineMinAreaRatio: 0.0003,
  outlineInset: 5,
  outlineMaxHeightRatio: 0.25,
  // v0.2.6: red text line clusters (e.g. the big red total 12,400원).
  redTextMinWidth: 40,
  redTextMinHeight: 12,
  redTextMaxRegions: 3,
  redTextMinAreaRatio: 0.0001,
  redTextMaxHeightRatio: 0.20,
  redTextMaxWidthRatio: 0.80,
  redTextGapFactor: 6,
  // v0.2.6: dark/gray text on a light row crop (badge row label).
  rowLabelInkLumMax: 190,
  pad: 6,
  margin: 12,
  smallHeight: 90,
  smallScale: 2,
  scale: 1.25,
  textLumMin: 160,
  inkLumMax: 110,
  lightTextSatRatio: 0.12,
  edgeGuard: 6,
});
/** Rec. 601 luminance for one RGB pixel. */
export function luminance(r, g, b) {
  return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
}

/**
 * Grayscale value for one pixel.
 * colorContrast=true: strongly saturated pixels (colored price text, orange/blue/red/yellow
 * buttons and headers) use the darkest channel min(R,G,B) so red/blue text on white and white
 * text on colored backgrounds keep a strong contrast gap. Neutral pixels use luminance.
 */
export function grayValue(r, g, b, colorContrast) {
  const lum = luminance(r, g, b);
  if (!colorContrast) return lum;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  return (mx - mn) >= COLOR_SATURATION_MIN ? mn : lum;
}

/** 2%..98% contrast-stretch lookup table from a 256-bin histogram. */
export function stretchLut(hist, total, trim = OCR_STRETCH.trim) {
  let lo = 0;
  let hi = 255;
  let acc = 0;
  const totalCount = Math.max(1, Number(total) || 0);
  for (let v = 0; v < 256; v += 1) { acc += hist[v]; if (acc > totalCount * trim) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v -= 1) { acc += hist[v]; if (acc > totalCount * trim) { hi = v; break; } }
  const span = Math.max(1, hi - lo);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v += 1) lut[v] = Math.max(0, Math.min(255, Math.round(((v - lo) / span) * 255)));
  return lut;
}

// ---------- multi-pass merging (pure, unit-tested) ----------

export function bboxOverlapRatio(a, b) {
  if (!a || !b) return 0;
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  if (!inter) return 0;
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  return inter / Math.min(areaA, areaB);
}

function lineKey(text) {
  return String(text || '').toLowerCase().replace(/[^0-9a-z가-힣]+/g, '');
}

/**
 * Merge a second OCR pass into the first without duplicating lines that the first pass
 * already read: a second-pass line is kept only when its bbox does not overlap a kept line
 * (a line read by both passes sits at the same pixels) and its text is new.
 * Returns {text, tokens, lines, confidence}.
 */
export function mergeOcrResults(primary, secondary) {
  const p = primary || {};
  const s = secondary || {};
  const kept = Array.isArray(p.lines) ? p.lines.map((line) => ({ ...line })) : [];
  const keptTokens = Array.isArray(p.tokens) ? p.tokens.slice() : [];
  const seen = new Set(kept.map((line) => lineKey(line.text)).filter(Boolean));
  let added = 0;

  const priceLike = (t) => /\d[\d.,]*\s*원|\d{1,3}(?:[,.]\d{3})+/.test(String(t || ''));
  for (const line of Array.isArray(s.lines) ? s.lines : []) {
    const key = lineKey(line.text);
    if (!key) continue;
    // A line already contained in a kept line's text at the same pixels is a duplicate
    // (price crop inside the menu row), even when its bbox is much smaller.
    const digits = (t) => String(t || '').replace(/[^0-9]/g, '');
    const contained = kept.some((k) => bboxOverlapRatio(k.bbox, line.bbox) >= 0.5
      && (lineKey(k.text).includes(key)
        || (priceLike(line.text) && digits(line.text).length >= 4
          && !(String(line.text).includes('원') && !String(k.text).includes('원')
            && lineKey(k.text).length <= key.length + 2)
          && digits(k.text).length >= 4
          && (digits(k.text).includes(digits(line.text)) || digits(line.text).startsWith(digits(k.text).slice(0, 4))))));
    if (contained) continue;
    // Same line read twice has similar-sized bboxes. A small badge line inside a wide
    // row-crop line (품절 inside the 딸기라떼 row) is a different reading, not a duplicate.
    const overlapIdx = kept.findIndex((k) => {
      if (!k.bbox || !line.bbox) return false;
      const ix = Math.max(0, Math.min(k.bbox.x1, line.bbox.x1) - Math.max(k.bbox.x0, line.bbox.x0));
      const iy = Math.max(0, Math.min(k.bbox.y1, line.bbox.y1) - Math.max(k.bbox.y0, line.bbox.y0));
      const inter = ix * iy;
      if (!inter) return false;
      const areaK = Math.max(1, (k.bbox.x1 - k.bbox.x0) * (k.bbox.y1 - k.bbox.y0));
      const areaL = Math.max(1, (line.bbox.x1 - line.bbox.x0) * (line.bbox.y1 - line.bbox.y0));
      return inter / Math.min(areaK, areaL) >= 0.5 && inter / Math.max(areaK, areaL) >= 0.25;
    });
    if (overlapIdx >= 0) {
      // Same pixels read twice: keep the cleaner reading. A crop pass that recovers the
      // trailing 원 ("12,400원") must replace pass 1's mangled "12,4008", not be dropped.
      const prev = kept[overlapIdx];
      const hangul = (t) => (String(t || '').match(/[가-힣]/g) || []).length;
      const better = (String(line.text).includes('원') && !String(prev.text).includes('원') && priceLike(line.text))
        || (hangul(line.text) >= 2 && hangul(prev.text) === 0)
        || ((Number(line.confidence) || 0) >= (Number(prev.confidence) || 0) + 15
          && lineKey(line.text).length >= lineKey(prev.text).length);
      if (better && !seen.has(key)) {
        seen.delete(lineKey(prev.text));
        kept[overlapIdx] = { ...line };
        seen.add(key);
        added += 1;
        for (const w of line.words || []) keptTokens.push({ text: w.text, confidence: w.confidence });
      }
      continue;
    }
    if (seen.has(key)) continue;
    kept.push({ ...line });
    seen.add(key);
    added += 1;
    for (const w of line.words || []) keptTokens.push({ text: w.text, confidence: w.confidence });
  }

  // Fallback when a pass returned no block lines (flat text only).
  if (!kept.length && s.text) {
    const text = [p.text, s.text].filter((t) => t && String(t).trim()).join('\n');
    const tokens = keptTokens.concat(Array.isArray(s.tokens) ? s.tokens : []);
    return { text, tokens, lines: [], confidence: meanConfidence(tokens, Math.max(p.confidence || 0, s.confidence || 0)) };
  }
  if (added === 0 && !kept.length) return { ...p };

  const ordered = kept.slice().sort((a, b) => {
    if (a.bbox && b.bbox) return (a.bbox.y0 - b.bbox.y0) || (a.bbox.x0 - b.bbox.x0);
    return 0;
  });
  const text = ordered.length ? ordered.map((line) => line.text).join('\n') : String(p.text || '');
  return { text, tokens: keptTokens, lines: ordered, confidence: meanConfidence(keptTokens, Number(p.confidence) || 0) };
}

export function meanConfidence(tokens, fallback) {
  if (!tokens.length) return Math.round(Number(fallback) || 0);
  return Math.round(tokens.reduce((sum, t) => sum + (Number(t.confidence) || 0), 0) / tokens.length);
}

// ---------- colored/gray button-region detection (pure, unit-tested) ----------

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

/** Pixel class for the button-region pass: 1 = saturated color block, 2 = neutral light-gray button fill. */
export function buttonMaskClass(r, g, b) {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  if (mx - mn >= COLOR_SATURATION_MIN) return 1;
  // Neutral gray and muted slate/blue-gray fills (현금 · 건너뛰기 buttons): channel spread
  // below the saturated threshold but well above neutral. Luminance bounds exclude the
  // near-white page background and dark text/headers.
  if (mx - mn < COLOR_REGION.grayNeutral) {
    const lum = luminance(r, g, b);
    if (lum >= COLOR_REGION.grayLumMin && lum <= COLOR_REGION.grayLumMax) return 2;
  }
  return 0;
}

/** Color statistics of an RGBA buffer: saturated (colored) area ratio and strong-red badge ratio. */
export function colorProfile(rgba, width, height) {
  const total = Math.max(1, (Number(width) || 0) * (Number(height) || 0));
  let saturated = 0;
  let red = 0;
  const n = Math.min(rgba ? rgba.length : 0, total * 4);
  for (let i = 0; i < n; i += 4) {
    const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
    const mx = Math.max(r, g, b); const mn = Math.min(r, g, b);
    if (mx - mn >= COLOR_SATURATION_MIN) saturated += 1;
    if (r >= 130 && r - Math.max(g, b) >= 60) red += 1;
  }
  return { saturatedRatio: round4(saturated / total), redRatio: round4(red / total) };
}

/** Strong-red pixel test for badges, red borders and red lettering. */
export function isStrongRed(r, g, b) {
  return r >= 130 && (r - Math.max(g, b)) >= 50;
}

function isRedInk(r, g, b) {
  if (r >= 130 && (r - Math.max(g, b)) >= 40) return true;
  const mx = Math.max(r, g, b); const mn = Math.min(r, g, b);
  return (mx - mn) >= COLOR_SATURATION_MIN && r >= g + 20 && r >= b + 20;
}

/** Binarize a light-background crop whose ink is red text (red -> 0, everything else -> 255). */
export function binarizeRedTextCrop(rgba, width, height) {
  const W = Math.max(0, Number(width) | 0);
  const H = Math.max(0, Number(height) | 0);
  const total = W * H;
  const out = new Uint8Array(total).fill(255);
  if (!rgba || total <= 0) return out;
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) {
    if (isRedInk(rgba[i], rgba[i + 1], rgba[i + 2])) out[p] = 0;
  }
  return out;
}

/** Binarize a light-background crop with dark/gray text (e.g. the faint menu name next to a badge). */
export function binarizeDarkTextCrop(rgba, width, height, options = {}) {
  const opts = { ...COLOR_REGION, ...options };
  const W = Math.max(0, Number(width) | 0);
  const H = Math.max(0, Number(height) | 0);
  const total = W * H;
  const out = new Uint8Array(total).fill(255);
  if (!rgba || total <= 0) return out;
  const inkMax = Number(opts.rowLabelInkLumMax) || 190;
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) {
    if (grayValue(rgba[i], rgba[i + 1], rgba[i + 2], true) < inkMax) out[p] = 0;
  }
  return out;
}

function bboxInside(inner, outer, slack = 1) {
  return inner.x0 >= outer.x0 - slack && inner.y0 >= outer.y0 - slack
    && inner.x1 <= outer.x1 + slack && inner.y1 <= outer.y1 + slack;
}

function verticalRowOverlap(a, b) {
  const ha = Math.max(1, a.y1 - a.y0);
  const hb = Math.max(1, b.y1 - b.y0);
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  return iy >= 0.4 * Math.min(ha, hb);
}

function boxesShareRow(a, b) {
  const ha = Math.max(1, a.y1 - a.y0);
  const hb = Math.max(1, b.y1 - b.y0);
  if (verticalRowOverlap(a, b)) return true;
  const ca = (a.y0 + a.y1) / 2; const cb = (b.y0 + b.y1) / 2;
  return Math.abs(ca - cb) <= 0.5 * Math.max(ha, hb);
}

function mergeRedTextGlyphs(glyphs, opts) {
  const used = new Array(glyphs.length).fill(false);
  const gapFactor = Number(opts.redTextGapFactor) || 6;
  const groups = [];
  for (let i = 0; i < glyphs.length; i += 1) {
    if (used[i]) continue;
    used[i] = true;
    const g = glyphs[i];
    const box = { x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, area: g.area };
    let changed = true;
    while (changed) {
      changed = false;
      for (let j = 0; j < glyphs.length; j += 1) {
        if (used[j]) continue;
        const o = glyphs[j];
        const h = Math.max(1, Math.max(box.y1 - box.y0, o.y1 - o.y0));
        const gap = Math.max(o.x0 - box.x1, box.x0 - o.x1, 0);
        if (boxesShareRow(box, o) && gap <= gapFactor * h) {
          used[j] = true;
          box.x0 = Math.min(box.x0, o.x0); box.y0 = Math.min(box.y0, o.y0);
          box.x1 = Math.max(box.x1, o.x1); box.y1 = Math.max(box.y1, o.y1);
          box.area += o.area;
          changed = true;
        }
      }
    }
    groups.push(box);
  }
  return groups;
}

/**
 * Button-like regions of an RGBA buffer: saturated colored blocks (colored buttons, headers),
 * neutral light-gray button fills, small strong-red badges (품절), white buttons with a red
 * border/red text (취소) and red text line clusters (big red total 12,400원). Small text glyphs,
 * thin outlines and full-page backgrounds are filtered out; largest filled regions come first.
 * Each region carries a `kind`: 'filled' | 'badge' | 'red-outline' | 'red-text' | 'badge-row'.
 */
export function detectButtonRegions(rgba, width, height, options = {}) {
  const opts = { ...COLOR_REGION, ...options };
  const W = Math.max(0, Number(width) | 0);
  const H = Math.max(0, Number(height) | 0);
  const total = W * H;
  if (!rgba || total <= 0) return [];
  const cls = new Uint8Array(total);
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) cls[p] = buttonMaskClass(rgba[i], rgba[i + 1], rgba[i + 2]);
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  const base = [];
  const outlines = [];
  const minArea = Math.max(1, Math.round(total * opts.minAreaRatio));
  for (let start = 0; start < total; start += 1) {
    const kind = cls[start];
    if (!kind || visited[start]) continue;
    let sp = 0;
    stack[sp++] = start;
    visited[start] = 1;
    let minX = W; let minY = H; let maxX = 0; let maxY = 0; let area = 0; let redCount = 0;
    const pixels = [];
    while (sp > 0) {
      const p = stack[--sp];
      const y = Math.floor(p / W);
      const x = p - y * W;
      area += 1;
      if (pixels.length < 200000) pixels.push(p);
      const pi = p * 4;
      if (isStrongRed(rgba[pi], rgba[pi + 1], rgba[pi + 2])) redCount += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0) { const q = p - 1; if (!visited[q] && cls[q] === kind) { visited[q] = 1; stack[sp++] = q; } }
      if (x < W - 1) { const q = p + 1; if (!visited[q] && cls[q] === kind) { visited[q] = 1; stack[sp++] = q; } }
      if (y > 0) { const q = p - W; if (!visited[q] && cls[q] === kind) { visited[q] = 1; stack[sp++] = q; } }
      if (y < H - 1) { const q = p + W; if (!visited[q] && cls[q] === kind) { visited[q] = 1; stack[sp++] = q; } }
    }
    const w = maxX - minX + 1; const h = maxY - minY + 1;
    if (area > total * opts.maxAreaRatio || h > H * opts.maxHeightRatio) continue;
    const fillRatio = area / Math.max(1, w * h);
    if (area < w * h * opts.minFillRatio) {
      // White/light button with a neutral gray border (레귤러 · 라지 · 이전): the border is a
      // thin ring component. Wide menu-card outlines are excluded by the width cap.
      if (kind === 2 && w >= opts.outlineMinWidth && w <= W * opts.outlineMaxWidthRatio
        && h >= opts.minHeight && h <= H * opts.outlineMaxHeightRatio
        && area >= total * opts.outlineMinAreaRatio && fillRatio >= 0.03) {
        const t = Math.max(2, Math.round(Math.min(w, h) * 0.12));
        let ring = 0;
        for (const p of pixels) {
          const y = Math.floor(p / W);
          const x = p - y * W;
          if (x - minX < t || maxX - x < t || y - minY < t || maxY - y < t) ring += 1;
        }
        if (pixels.length && ring / pixels.length >= 0.6) {
          outlines.push({ x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1, area, colored: false, kind: 'outline' });
        }
      }
      continue;
    }
    if (area < minArea || w < opts.minWidth || h < opts.minHeight) continue;
    const redFrac = redCount / Math.max(1, area);
    const isBadge = kind === 1 && redFrac >= 0.8 && fillRatio >= opts.badgeMinFillRatio && w >= h * 0.75 && w <= W * opts.badgeMaxWidthRatio && h <= H * opts.badgeMaxHeightRatio
      && area <= total * opts.badgeMaxAreaRatio && Math.min(w, h) >= opts.badgeMinSide;
    const region = { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1, area, colored: kind === 1, kind: isBadge ? 'badge' : 'filled' };
    base.push(region);
  }
  base.sort((a, b) => b.area - a.area || a.y0 - b.y0 || a.x0 - b.x0);

  // ---- v0.2.6 special regions from strong-red pixels not covered by a filled region ----
  const badges = [];
  const glyphs = [];
  const seenRed = new Uint8Array(total);
  const redAt = (p) => {
    const i = p * 4;
    return isStrongRed(rgba[i], rgba[i + 1], rgba[i + 2]);
  };
  for (let start = 0; start < total; start += 1) {
    if (seenRed[start] || !redAt(start)) continue;
    let sp = 0;
    stack[sp++] = start;
    seenRed[start] = 1;
    let minX = W; let minY = H; let maxX = 0; let maxY = 0; let area = 0;
    const pixels = [];
    while (sp > 0) {
      const p = stack[--sp];
      const y = Math.floor(p / W);
      const x = p - y * W;
      area += 1;
      if (pixels.length < 200000) pixels.push(p);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0) { const q = p - 1; if (!seenRed[q] && redAt(q)) { seenRed[q] = 1; stack[sp++] = q; } }
      if (x < W - 1) { const q = p + 1; if (!seenRed[q] && redAt(q)) { seenRed[q] = 1; stack[sp++] = q; } }
      if (y > 0) { const q = p - W; if (!seenRed[q] && redAt(q)) { seenRed[q] = 1; stack[sp++] = q; } }
      if (y < H - 1) { const q = p + W; if (!seenRed[q] && redAt(q)) { seenRed[q] = 1; stack[sp++] = q; } }
    }
    const w = maxX - minX + 1; const h = maxY - minY + 1;
    const box = { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 };
    if (base.some((b) => bboxInside(box, b))) continue;
    const fill = area / Math.max(1, w * h);
    if (fill >= opts.minFillRatio) {
      // Filled-rectangle badges only: red digit/letter glyphs (fill ~0.4-0.6) are red text,
      // and classifying them as badges fabricates a 품절 warning on payment screens.
      if (fill >= opts.badgeMinFillRatio && area >= total * opts.badgeMinAreaRatio && Math.min(w, h) >= opts.badgeMinSide && w >= h * 0.75
        && area <= total * opts.badgeMaxAreaRatio && h <= H * opts.badgeMaxHeightRatio && w <= W * opts.badgeMaxWidthRatio) {
        badges.push({ ...box, area, colored: true, kind: 'badge' });
      } else if (fill >= opts.badgeMinFillRatio && area >= total * opts.minAreaRatio && w >= opts.minWidth && h >= opts.minHeight
        && w <= W * opts.badgeMaxWidthRatio && h <= H * opts.badgeMaxHeightRatio) {
        badges.push({ ...box, area, colored: true, kind: 'badge' });
      } else {
        glyphs.push({ ...box, area });
      }
    } else if (w >= opts.outlineMinWidth && h >= opts.minHeight && h <= H * opts.outlineMaxHeightRatio
      && w <= W * 0.95 && area >= total * opts.outlineMinAreaRatio) {
      const t = Math.max(2, Math.round(Math.min(w, h) * 0.12));
      let ring = 0;
      for (const p of pixels) {
        const y = Math.floor(p / W);
        const x = p - y * W;
        if (x - minX < t || maxX - x < t || y - minY < t || maxY - y < t) ring += 1;
      }
      if (pixels.length && ring / pixels.length >= 0.6) {
        outlines.push({ ...box, area, colored: true, kind: 'red-outline', inset: opts.outlineInset });
      } else {
        glyphs.push({ ...box, area });
      }
    } else {
      glyphs.push({ ...box, area });
    }
  }

  // Red text line clusters (big red amount text on white).
  const groups = mergeRedTextGlyphs(glyphs, opts);
  const redTexts = [];
  for (const g of groups) {
    const w = g.x1 - g.x0; const h = g.y1 - g.y0;
    if (w < opts.redTextMinWidth || h < opts.redTextMinHeight || h > H * opts.redTextMaxHeightRatio || w > W * opts.redTextMaxWidthRatio) continue;
    if (g.area < total * opts.redTextMinAreaRatio) continue;
    if (base.some((b) => bboxInside(g, b)) || outlines.some((b) => bboxInside(g, b)) || badges.some((b) => bboxInside(g, b))) continue;
    redTexts.push({ ...g, colored: true, kind: 'red-text' });
  }
  redTexts.sort((a, b) => b.area - a.area || a.y0 - b.y0 || a.x0 - b.x0);

  // Row-band companion crops for badges: read the faint gray menu name on the same row.
  // Badges found as filled base regions need the row crop too, not only special-path badges.
  const allBadges = [...base.filter((b) => b.kind === 'badge'), ...badges]
    .filter((b, i, arr) => arr.findIndex((o) => o.x0 === b.x0 && o.y0 === b.y0 && o.x1 === b.x1 && o.y1 === b.y1) === i);
  const badgeRows = allBadges.slice(0, opts.badgeRowMax).map((b) => {
    const bh = b.y1 - b.y0;
    const y0 = Math.max(0, b.y0 - Math.round(bh * 0.6));
    const y1 = Math.min(H, b.y1 + Math.round(bh * 0.6));
    return {
      x0: Math.max(0, Math.round(W * 0.01)), y0, x1: Math.min(W, Math.round(W * 0.99)), y1,
      area: (y1 - y0) * W, colored: false, kind: 'badge-row',
      hole: { x0: Math.max(0, b.x0 - 3), y0: Math.max(0, b.y0 - 3), x1: b.x1 + 3, y1: b.y1 + 3 },
    };
  });

  outlines.sort((a, b) => a.area - b.area || a.y0 - b.y0 || a.x0 - b.x0);
  const specials = [
    ...badges.slice(0, 4),
    ...badgeRows,
    ...outlines.filter((o) => o.kind === 'red-outline').slice(0, 4),
    ...outlines.filter((o) => o.kind === 'outline').slice(0, 4),
    ...redTexts.slice(0, opts.redTextMaxRegions),
  ].slice(0, opts.maxSpecialRegions);
  const baseCap = Math.max(0, opts.maxRegions - specials.length);
  return [...base.slice(0, baseCap), ...specials];
}

/**
 * Flood fill from the crop border through non-button pixels: 1 = page background outside the
 * button (rounded corners, padding). White letters inside a colored button and dark letters inside
 * a gray button are enclosed by button pixels, so they stay 0 (inside).
 */
export function floodOutside(buttonMask, width, height) {
  const W = Math.max(0, Number(width) | 0);
  const H = Math.max(0, Number(height) | 0);
  const total = W * H;
  const outside = new Uint8Array(total);
  if (total <= 0) return outside;
  const stack = new Int32Array(total);
  let sp = 0;
  const push = (p) => { if (!buttonMask[p] && !outside[p]) { outside[p] = 1; stack[sp++] = p; } };
  for (let x = 0; x < W; x += 1) { push(x); push((H - 1) * W + x); }
  for (let y = 0; y < H; y += 1) { push(y * W); push(y * W + W - 1); }
  while (sp > 0) {
    const p = stack[--sp];
    const y = Math.floor(p / W);
    const x = p - y * W;
    if (x > 0) push(p - 1);
    if (x < W - 1) push(p + 1);
    if (y > 0) push(p - W);
    if (y < H - 1) push(p + W);
  }
  return outside;
}

/** Remove ink components connected to the crop border (button outline frame, edge ringing). */
export function clearBorderInk(gray, width, height, band = 0) {
  const W = Math.max(0, Number(width) | 0);
  const H = Math.max(0, Number(height) | 0);
  const total = W * H;
  const out = Uint8Array.from(gray || []);
  if (total <= 0 || out.length < total) return out;
  const seen = new Uint8Array(total);
  const stack = new Int32Array(total);
  let sp = 0;
  const push = (p) => { if (out[p] === 0 && !seen[p]) { seen[p] = 1; stack[sp++] = p; } };
  // Seed from a border band: an outline frame sits a few px inside the padded crop.
  const b = Math.max(0, Math.min(Number(band) || 0, Math.floor(Math.min(W, H) / 3)));
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (x <= b || y <= b || x >= W - 1 - b || y >= H - 1 - b) push(y * W + x);
    }
  }
  while (sp > 0) {
    const p = stack[--sp];
    out[p] = 255;
    const y = Math.floor(p / W);
    const x = p - y * W;
    if (x > 0) push(p - 1);
    if (x < W - 1) push(p + 1);
    if (y > 0) push(p - W);
    if (y < H - 1) push(p + W);
  }
  return out;
}

/**
 * Binarize one button crop to dark ink (0) on white (255). Colored buttons: light letters become
 * ink (channel-contrast inversion). Gray buttons: dark letters become ink. Outside pixels go white.
 */
export function binarizeRegionCrop(rgba, width, height, coloredHint, options = {}) {
  const opts = { ...COLOR_REGION, ...options };
  const W = Math.max(0, Number(width) | 0);
  const H = Math.max(0, Number(height) | 0);
  const total = W * H;
  const out = new Uint8Array(total);
  if (!rgba || total <= 0) return out;
  const buttonMask = new Uint8Array(total);
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) {
    const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
    // Near-white page background counts as outside even when it falls in the gray-button
    // luminance band; otherwise the flood never starts and the crop gains an ink frame
    // that makes Tesseract drop the label. White letters enclosed by a colored fill
    // stay inside because the flood cannot cross the fill.
    const nearWhitePage = luminance(r, g, b) >= 235 && (Math.max(r, g, b) - Math.min(r, g, b)) < COLOR_SATURATION_MIN;
    // Dark letters are barriers too, or the flood would swallow them as background.
    if (!nearWhitePage && (buttonMaskClass(r, g, b) || luminance(r, g, b) < opts.inkLumMax)) buttonMask[p] = 1;
  }
  const outside = floodOutside(buttonMask, W, H);
  // Edge shield: JPEG ringing near the button border is bright and would binarize into a thin
  // frame around the crop, which makes Tesseract drop the label. Pixels within edgeGuard steps
  // of the outside go white.
  const k = Math.max(0, Number(opts.edgeGuard) || 0);
  const shield = new Uint8Array(total);
  if (k > 0) {
    const depth = new Uint8Array(total).fill(255);
    const queue = new Int32Array(total);
    let head = 0; let tail = 0;
    for (let p = 0; p < total; p += 1) {
      if (outside[p]) { depth[p] = 0; queue[tail++] = p; }
    }
    while (head < tail) {
      const p = queue[head++];
      const y = Math.floor(p / W);
      const x = p - y * W;
      const dep = depth[p];
      if (dep >= k) continue;
      const visit = (q) => { if (depth[q] > dep + 1) { depth[q] = dep + 1; shield[q] = 1; queue[tail++] = q; } };
      if (x > 0) visit(p - 1);
      if (x < W - 1) visit(p + 1);
      if (y > 0) visit(p - W);
      if (y < H - 1) visit(p + W);
    }
  }
  // Polarity: white/light letters on a colored or dark-mid-gray button (light text -> ink)
  // vs dark letters on a light-gray button (dark text -> ink).
  let insideN = 0; let satInside = 0; let brightInside = 0; let lumSum = 0; let cgSum = 0;
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) {
    if (outside[p]) continue;
    const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
    const lum = luminance(r, g, b);
    insideN += 1;
    lumSum += lum;
    cgSum += grayValue(r, g, b, true);
    if (Math.max(r, g, b) - Math.min(r, g, b) >= COLOR_SATURATION_MIN) satInside += 1;
    if (lum >= 200) brightInside += 1;
  }
  const satRatio = insideN ? satInside / insideN : 0;
  const brightRatio = insideN ? brightInside / insideN : 0;
  const meanLum = insideN ? lumSum / insideN : 0;
  const meanCg = insideN ? cgSum / insideN : 255;
  // v0.2.6: a saturated fill whose channel-contrast gray is dark (orange/blue/green/light-tint
  // buttons) with bright letters is treated as light-on-dark even when the fill is a lighter tint.
  // Light letters need a fill that is dark in channel-contrast gray; a light tint fill
  // (pale yellow 샷 추가) with dark letters must not flip polarity and ink the whole crop.
  // White letters are a small bright minority on a darker fill. A slate/gray fill has no
  // saturated pixels and two-character labels are only ~3% bright, so saturation/bright
  // floors alone miss it; a light fill with dark letters is mostly bright instead.
  // A light-gray fill (lum ~240) is classified as page background, so the flood swallows
  // it and "inside" is only the dark letter islands plus their antialias fringe. That
  // fringe reads as a bright minority and flips polarity, erasing the label (01 취소).
  // A real colored/slate fill stays inside and fills most of the crop, so require the
  // inside area to be a substantial fraction before treating letters as light-on-dark.
  const insideRatio = total ? insideN / total : 0;
  const lightText = insideN
    ? (insideRatio >= 0.25 && brightRatio >= 0.01 && brightRatio <= 0.45 && meanCg < 180
      && (satRatio >= opts.lightTextSatRatio || meanLum < 200 || meanCg < 140))
    : coloredHint === true;
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) {
    const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
    let v = 255;
    // Edge shield suppresses bright ringing only; dark letters near the fill edge stay ink.
    if (!outside[p] && !(shield[p] && grayValue(r, g, b, true) >= opts.textLumMin)) {
      if (lightText) {
        const cg = grayValue(r, g, b, true);
        v = cg >= opts.textLumMin ? 0 : 255;
      } else {
        v = luminance(r, g, b) < opts.inkLumMax ? 0 : 255;
      }
    }
    out[p] = v;
  }
  return out;
}

