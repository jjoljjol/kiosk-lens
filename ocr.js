// Tesseract.js wrapper (L1). All assets are self-hosted under ./vendor/ocr/.
// The engine is loaded lazily on the first photo and cached by the Service Worker.
// No network calls from this file: the worker script and data are same-origin static files.

export const OCR_LANGS = 'kor+eng';

// Files that the engine needs (kept in sync with sw.js and vendor/ocr/SHA256SUMS).
export const OCR_ASSETS = [
  'vendor/ocr/tesseract.esm.min.js',
  'vendor/ocr/worker.min.js',
  'vendor/ocr/tesseract-core-simd-lstm.wasm.js',
  'vendor/ocr/tesseract-core-lstm.wasm.js',
  'vendor/ocr/kor.traineddata.gz',
  'vendor/ocr/eng.traineddata.gz',
];

// Tesseract.js v6 starts in SINGLE_BLOCK (PSM 6). That mode skips the page layout, so on a
// kiosk screen whose header and bottom action buttons sit in their own blocks (white letters on
// a colored bar, a filled orange/blue/red button ...) those lines are never returned.
// Pass 1 keeps the fast SINGLE_BLOCK read; when it finds no action word at all, a second pass
// re-reads the image with AUTO (PSM 3) on an inverted copy so white-on-color buttons become
// dark-on-white and are laid out as their own blocks.
export const OCR_PSM = Object.freeze({ singleBlock: '6', auto: '3', singleLine: '7' });
export const OCR_MAX_SIDE = 1600;
export const OCR_STRETCH = Object.freeze({ trim: 0.02 });
// Pixels at least this saturated (max-min channel) count as "colored" in the channel-contrast pass.
export const COLOR_SATURATION_MIN = 48;

// Colored/gray button-region pass (v0.2.5). Large bold white-on-color buttons and red 품절 badges
// are routinely dropped by page-level Tesseract passes (PSM 3/6/11), so each button-like region
// is cropped, binarized with inverted polarity (white letters -> dark ink) and read with PSM 7.
export const COLOR_REGION = Object.freeze({
  minAreaRatio: 0.0025,
  maxRegions: 8,
  minWidth: 40,
  minHeight: 24,
  maxAreaRatio: 0.30,
  maxHeightRatio: 0.45,
  grayLumMin: 90,
  grayLumMax: 248,
  grayNeutral: 24,
  minFillRatio: 0.40,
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
// A first pass with fewer normalized characters than this (or a single line) is "thin" OCR:
// the app must not claim high stage confidence on it and should try the layout/color passes.
export const THIN_OCR_MIN_CHARS = 25;
export const THIN_OCR_MIN_LINES = 2;
// When pass 1 already reads a card/receipt instruction screen, extra color passes are skipped
// (keeps the existing card_receipt sample regression stable).
export const CARD_RECEIPT_READ_RE = /(영수증|IC\s*칩|카드\s*(?:넣|꽂|긁)|비밀번호)/;
const CARD_RECEIPT_CONTEXT_RE = /(카드|현금|결제)/;

// Words that tell us pass 1 already found the screen's buttons/actions.
// (A menu-only or header-only screen has none of these, which triggers the layout pass.)
const ACTION_WORD_RE = /(결제|주문|취소|확인|완료|다음|이전|처음|시작|건너뛰기|매장|포장|접수|수납|발급|선택)/;

/** True when the OCR text contains at least one button/action word. */
export function hasActionWord(text) {
  return ACTION_WORD_RE.test(String(text == null ? '' : text).replace(/\s+/g, ''));
}

let workerPromise = null;
let progressListener = null;

export function isOcrSupported() {
  return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined';
}

export function setOcrProgressListener(fn) {
  progressListener = typeof fn === 'function' ? fn : null;
}

function assetUrl(name) {
  return new URL(`./vendor/ocr/${name}`, import.meta.url).href;
}

/**
 * Create (once) the Tesseract worker. First call downloads the engine + traineddata
 * (about 7 MB in total) and reports progress through the logger.
 */
export async function getOcrWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const mod = await import('./vendor/ocr/tesseract.esm.min.js');
      const createWorker = mod.createWorker || (mod.default && mod.default.createWorker);
      const OEM = mod.OEM || (mod.default && mod.default.OEM);
      if (typeof createWorker !== 'function') throw new Error('ocr-module-missing');
      const base = assetUrl('');
      const worker = await createWorker(OCR_LANGS, OEM ? OEM.LSTM_ONLY : 1, {
        workerPath: `${base}worker.min.js`,
        corePath: base,
        langPath: base,
        workerBlobURL: false,
        gzip: true,
        logger: (m) => { if (progressListener) progressListener(m); },
      });
      try {
        // Page segmentation mode is passed per recognize() call (see OCR_PSM): do not pin it here.
        await worker.setParameters({ preserve_interword_spaces: '1' });
      } catch { /* keep default parameters if this build rejects the option */ }
      return worker;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/** Terminate the worker and allow a fresh start later (used by tests / recovery). */
export async function resetOcrWorker() {
  const p = workerPromise;
  workerPromise = null;
  if (!p) return;
  try {
    const w = await p;
    await w.terminate();
  } catch { /* ignore */ }
}

/** Flatten Tesseract v6 output into [{text, confidence}] tokens. */
export function collectWords(data) {
  const out = [];
  if (!data) return out;
  const push = (w) => {
    if (w && typeof w.text === 'string' && w.text.trim()) out.push({ text: w.text.trim(), confidence: Number(w.confidence) || 0 });
  };
  if (Array.isArray(data.words) && data.words.length) {
    data.words.forEach(push);
    if (out.length) return out;
  }
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        for (const w of line.words || []) push(w);
      }
    }
  }
  if (out.length) return out;
  if (typeof data.text === 'string' && data.text.trim()) {
    const c = Number(data.confidence) || 0;
    for (const w of data.text.split(/\s+/)) if (w.trim()) out.push({ text: w.trim(), confidence: c });
  }
  return out;
}

function cleanBox(box) {
  if (!box || typeof box !== 'object') return null;
  const x0 = Number(box.x0); const y0 = Number(box.y0); const x1 = Number(box.x1); const y1 = Number(box.y1);
  if (![x0, y0, x1, y1].every(Number.isFinite)) return null;
  return { x0, y0, x1, y1 };
}

/** Flatten Tesseract v6 blocks into lines [{text, confidence, bbox, words}] (kept for pass merging). */
export function collectLines(data) {
  const lines = [];
  if (!data) return lines;
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        if (!line || typeof line.text !== 'string' || !line.text.trim()) continue;
        const words = [];
        for (const w of line.words || []) {
          if (w && typeof w.text === 'string' && w.text.trim()) {
            words.push({ text: w.text.trim(), confidence: Number(w.confidence) || 0, bbox: cleanBox(w.bbox) });
          }
        }
        lines.push({
          text: line.text.replace(/\r?\n$/, '').trim(),
          confidence: Number(line.confidence) || 0,
          bbox: cleanBox(line.bbox),
          words,
        });
      }
    }
  }
  return lines;
}

// ---------- preprocessing (pure helpers + canvas) ----------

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

/** Fit {width, height} into maxSide preserving aspect ratio (no upscaling). */
function fitSide(width, height, maxSide) {
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const max = Math.max(1, Number(maxSide) || Math.max(w, h));
  const long = Math.max(w, h);
  if (long <= max) return { width: w, height: h };
  const scale = max / long;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

async function toDrawable(image) {
  if (typeof image === 'string') {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('decode-failed')); img.src = image; });
    return { source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, close: () => {} };
  }
  if (typeof createImageBitmap === 'function' && (typeof Blob !== 'undefined' && image instanceof Blob)) {
    const bmp = await createImageBitmap(image);
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => { try { bmp.close(); } catch { /* ignore */ } } };
  }
  const width = image && (image.width || image.videoWidth) || 0;
  const height = image && (image.height || image.videoHeight) || 0;
  return { source: image, width, height, close: () => {} };
}

/**
 * Preprocess a source image (Blob / canvas / image / video) for OCR:
 * scale to maxSide, grayscale (luminance, or darkest-channel gray on saturated pixels when
 * colorContrast), 2–98% contrast stretch, then optional inversion (light letters on colored
 * buttons become dark-on-white). Returns an HTMLCanvasElement. Browser-only.
 */
export async function buildOcrCanvas(source, options = {}) {
  const maxSide = options.maxSide || OCR_MAX_SIDE;
  const colorContrast = options.colorContrast === true;
  const invert = options.invert === true;
  const drawable = await toDrawable(source);
  try {
    const sw = drawable.width || 1;
    const sh = drawable.height || 1;
    const { width, height } = fitSide(sw, sh, maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(drawable.source, 0, 0, width, height);
    try {
      const img = ctx.getImageData(0, 0, width, height);
      const d = img.data;
      const total = width * height;
      const gray = new Uint8Array(total);
      const hist = new Uint32Array(256);
      for (let i = 0, p = 0; i < d.length; i += 4, p += 1) {
        const v = grayValue(d[i], d[i + 1], d[i + 2], colorContrast);
        gray[p] = v;
        hist[v] += 1;
      }
      const lut = stretchLut(hist, total);
      for (let i = 0, p = 0; i < d.length; i += 4, p += 1) {
        let y = lut[gray[p]];
        if (invert) y = 255 - y;
        d[i] = y; d[i + 1] = y; d[i + 2] = y;
      }
      ctx.putImageData(img, 0, 0);
    } catch { /* keep the plain scaled image if pixel access fails */ }
    return canvas;
  } finally {
    drawable.close();
  }
}

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.9) {
  if (typeof canvas.toBlob !== 'function') return Promise.resolve(canvas);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode-failed'))), type, quality);
  });
}

async function buildRegionCropBlob(srcData, sw, sh, region) {
  const pad = COLOR_REGION.pad;
  const x0 = Math.max(0, region.x0 - pad);
  const y0 = Math.max(0, region.y0 - pad);
  const x1 = Math.min(sw, region.x1 + pad);
  const y1 = Math.min(sh, region.y1 + pad);
  const cw = x1 - x0; const ch = y1 - y0;
  if (cw < 8 || ch < 8) return null;
  const crop = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) {
    const srcStart = ((y0 + y) * sw + x0) * 4;
    crop.set(srcData.subarray(srcStart, srcStart + cw * 4), y * cw * 4);
  }
  const gray = binarizeRegionCrop(crop, cw, ch, region.colored);
  const scale = ch < COLOR_REGION.smallHeight ? COLOR_REGION.smallScale : COLOR_REGION.scale;
  const margin = COLOR_REGION.margin;
  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = cw; cropCanvas.height = ch;
  const cctx = cropCanvas.getContext('2d');
  const img = cctx.createImageData(cw, ch);
  for (let i = 0, p = 0; p < cw * ch; i += 4, p += 1) {
    const v = gray[p];
    img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v; img.data[i + 3] = 255;
  }
  cctx.putImageData(img, 0, 0);
  const out = document.createElement('canvas');
  out.width = Math.round((cw + margin * 2) * scale);
  out.height = Math.round((ch + margin * 2) * scale);
  const octx = out.getContext('2d');
  octx.fillStyle = '#ffffff';
  octx.fillRect(0, 0, out.width, out.height);
  try { octx.imageSmoothingEnabled = true; octx.imageSmoothingQuality = 'high'; } catch { /* ignore */ }
  octx.drawImage(cropCanvas, margin * scale, margin * scale, cw * scale, ch * scale);
  cropCanvas.width = 0; cropCanvas.height = 0;
  const blob = await canvasToBlob(out, 'image/png');
  out.width = 0; out.height = 0;
  return { blob, dx: x0 - margin, dy: y0 - margin, scale };
}

async function analyzeColorRegions(image) {
  const drawable = await toDrawable(image);
  try {
    const { width, height } = fitSide(drawable.width || 1, drawable.height || 1, OCR_MAX_SIDE);
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(drawable.source, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    const color = colorProfile(data, width, height);
    const regions = [];
    for (const region of detectButtonRegions(data, width, height)) {
      const crop = await buildRegionCropBlob(data, width, height, region);
      if (crop) regions.push({ ...region, ...crop });
    }
    canvas.width = 0; canvas.height = 0;
    return { color, regions };
  } finally {
    drawable.close();
  }
}

async function preparePassBlobs(image) {
  if (typeof document === 'undefined') {
    return { prepared: false, primary: image, inverted: async () => null, regions: [], color: { saturatedRatio: 0, redRatio: 0 } };
  }
  try {
    // Pass 1: the same luminance + contrast-stretch look the app has always used.
    const plain = await buildOcrCanvas(image, { colorContrast: false, invert: false });
    const primary = await canvasToBlob(plain, 'image/jpeg', 0.9);
    plain.width = 0; plain.height = 0;
    // Color statistics + button-like regions from the scaled COLOR pixels (the OCR canvas above is already grayscale).
    let regions = [];
    let color = { saturatedRatio: 0, redRatio: 0 };
    try {
      const found = await analyzeColorRegions(image);
      color = found.color;
      regions = found.regions;
    } catch { /* no color pass when pixel access or crops fail */ }
    const inverted = async () => {
      try {
        const inv = await buildOcrCanvas(image, { colorContrast: true, invert: true });
        const blob = await canvasToBlob(inv, 'image/jpeg', 0.92);
        inv.width = 0; inv.height = 0;
        return blob;
      } catch {
        return null;
      }
    };
    return { prepared: true, primary, inverted, regions, color };
  } catch {
    return { prepared: false, primary: image, inverted: async () => null, regions: [], color: { saturatedRatio: 0, redRatio: 0 } };
  }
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

  for (const line of Array.isArray(s.lines) ? s.lines : []) {
    const key = lineKey(line.text);
    if (!key) continue;
    const overlaps = kept.some((k) => bboxOverlapRatio(k.bbox, line.bbox) >= 0.5);
    if (overlaps || seen.has(key)) continue;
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

function meanConfidence(tokens, fallback) {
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

/**
 * Button-like regions of an RGBA buffer: saturated colored blocks (colored buttons, headers, 품절
 * badges) and neutral light-gray button fills. Small text glyphs, thin outlines and full-page
 * backgrounds are filtered out; largest regions come first.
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
  const out = [];
  const minArea = Math.max(1, Math.round(total * opts.minAreaRatio));
  for (let start = 0; start < total; start += 1) {
    const kind = cls[start];
    if (!kind || visited[start]) continue;
    let sp = 0;
    stack[sp++] = start;
    visited[start] = 1;
    let minX = W; let minY = H; let maxX = 0; let maxY = 0; let area = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const y = Math.floor(p / W);
      const x = p - y * W;
      area += 1;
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
    if (area < minArea || w < opts.minWidth || h < opts.minHeight) continue;
    if (area > total * opts.maxAreaRatio || h > H * opts.maxHeightRatio) continue;
    // Filled button blocks only: thin card/box outlines have a low fill ratio.
    if (area < w * h * opts.minFillRatio) continue;
    out.push({ x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1, area, colored: kind === 1 });
  }
  out.sort((a, b) => b.area - a.area || a.y0 - b.y0 || a.x0 - b.x0);
  return out.slice(0, opts.maxRegions);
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
    if (buttonMaskClass(rgba[i], rgba[i + 1], rgba[i + 2])) buttonMask[p] = 1;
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
  let insideN = 0; let satInside = 0; let brightInside = 0; let lumSum = 0;
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) {
    if (outside[p]) continue;
    const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
    const lum = luminance(r, g, b);
    insideN += 1;
    lumSum += lum;
    if (Math.max(r, g, b) - Math.min(r, g, b) >= COLOR_SATURATION_MIN) satInside += 1;
    if (lum >= 200) brightInside += 1;
  }
  const lightText = insideN
    ? (satInside / insideN >= opts.lightTextSatRatio || ((brightInside / insideN) >= 0.03 && (lumSum / insideN) < 200))
    : coloredHint === true;
  for (let i = 0, p = 0; i < rgba.length && p < total; i += 4, p += 1) {
    const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
    let v = 255;
    if (!outside[p] && !shield[p]) {
      const lum = luminance(r, g, b);
      if (lightText) v = lum >= opts.textLumMin ? 0 : 255;
      else v = lum < opts.inkLumMax ? 0 : 255;
    }
    out[p] = v;
  }
  return out;
}

/** Map line/word bboxes of a crop OCR result back to the source-image coordinates. */
export function offsetResult(result, offset) {
  const r = result || {};
  const dx = Number(offset && offset.dx) || 0;
  const dy = Number(offset && offset.dy) || 0;
  const scale = Number(offset && offset.scale) || 1;
  const shift = (box) => (box && typeof box === 'object' ? {
    x0: dx + Number(box.x0) / scale,
    y0: dy + Number(box.y0) / scale,
    x1: dx + Number(box.x1) / scale,
    y1: dy + Number(box.y1) / scale,
  } : box);
  return {
    ...r,
    lines: (Array.isArray(r.lines) ? r.lines : []).map((line) => ({
      ...line,
      bbox: shift(line.bbox),
      words: (Array.isArray(line.words) ? line.words : []).map((w) => ({ ...w, bbox: shift(w.bbox) })),
    })),
  };
}

/** Character count the way the UI counts "읽은 글자" (normalized, punctuation removed). */
export function normalizedCharLength(text) {
  const s = String(text == null ? '' : text).normalize('NFC').toLowerCase()
    .replace(/[^가-힣ㄱ-ㅎㅏ-ㅣa-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return s.length;
}

/** True when an OCR result is too thin to trust (fewer than 25 normalized chars or < 2 lines). */
export function isThinOcr(result) {
  if (!result) return true;
  const text = String(result.text || '');
  if (normalizedCharLength(text) < THIN_OCR_MIN_CHARS) return true;
  const lines = Array.isArray(result.lines) && result.lines.length
    ? result.lines.filter((l) => l && String(l.text || '').trim()).length
    : text.split(/\r?\n/).filter((s) => s.trim()).length;
  return lines < THIN_OCR_MIN_LINES;
}

/** True when the first pass already reads a card/receipt instruction screen (skip color passes). */
export function readsCardReceipt(text) {
  const s = String(text == null ? '' : text);
  return CARD_RECEIPT_READ_RE.test(s) && CARD_RECEIPT_CONTEXT_RE.test(s);
}

/** True when colored button regions / a red badge justify the inverted region pass. */
export function shouldRunRegionPass(result, regions, color) {
  const list = Array.isArray(regions) ? regions : [];
  if (!list.length) return false;
  if (readsCardReceipt(result && result.text)) return false;
  if (color && (Number(color.saturatedRatio) >= 0.02 || Number(color.redRatio) >= 0.002)) return true;
  return list.some((r) => r && r.colored);
}

function normalizeResult(data) {
  const d = data || {};
  const tokens = collectWords(d);
  const lines = collectLines(d);
  return {
    text: String(d.text || ''),
    tokens,
    lines,
    confidence: meanConfidence(tokens, Number(d.confidence) || 0),
  };
}

/**
 * Recognize text in an image (Blob / canvas / data URL).
 * onProgress receives {status, progress} from the engine.
 * Pass 1 reads the whole screen in SINGLE_BLOCK; when no action word is found, a layout-aware
 * AUTO pass on an inverted, channel-contrasted copy recovers the colored button rows.
 * Returns {text, tokens:[{text, confidence}], confidence(0..100), passes}.
 */
async function runRegionPass(worker, base, regions) {
  let result = base;
  for (const region of regions) {
    try {
      if (!region || !region.blob) continue;
      const data = (await worker.recognize(region.blob, { tessedit_pageseg_mode: OCR_PSM.singleLine }, { text: true, blocks: true })).data;
      const cropResult = normalizeResult(data);
      if (!String(cropResult.text || '').trim()) continue;
      result = mergeOcrResults(result, offsetResult(cropResult, region));
    } catch { /* one crop failing must not lose the rest of the reading */ }
  }
  return result;
}

/**
 * Recognize text in an image (Blob / canvas / data URL).
 * onProgress receives {status, progress} from the engine.
 *
 * v0.2.5 multi-pass pipeline:
 *  1. SINGLE_BLOCK (PSM 6) on the plain contrast-stretched screen.
 *  2. When pass 1 is thin (or has no action word): inverted channel-contrast AUTO (PSM 3) pass,
 *     then — if still thin/no action word — the button-region crop pass (or a plain AUTO pass
 *     when no color regions exist, e.g. a faint grayscale photo).
 *  3. When pass 1 is already readable but colored/gray button regions are detected (and the
 *     screen is not a card/receipt instruction screen): the button-region crop pass (each
 *     colored/gray button cropped, inverted to dark ink on white, PSM 7 single line) is merged
 *     in — recovering white-on-color labels like 신용카드 · HOT · ICE · 선택 완료 · 품절 · 취소.
 * Extra passes are capped at 2 (total passes ≤ 3).
 * Returns {text, tokens:[{text, confidence}], lines, confidence(0..100), passes}.
 */
export async function recognizeImage(image, onProgress) {
  const worker = await getOcrWorker();
  progressListener = typeof onProgress === 'function' ? onProgress : null;
  try {
    const prepared = await preparePassBlobs(image);
    const call = async (blob, psm) => normalizeResult((await worker.recognize(blob, { tessedit_pageseg_mode: psm }, { text: true, blocks: true })).data);
    const regions = Array.isArray(prepared.regions) ? prepared.regions : [];
    const regionAllowed = () => shouldRunRegionPass(result, regions, prepared.color);

    let result = await call(prepared.primary, OCR_PSM.singleBlock);
    let passes = 1;

    if (isThinOcr(result) && regionAllowed()) {
      // Sparse pass 1 on a colored screen (e.g. option/payment): read the colored button crops
      // first — this avoids the garbled AUTO lines that would block the correct crop lines.
      result = await runRegionPass(worker, result, regions);
      passes += 1;
      if (isThinOcr(result) || !hasActionWord(result.text)) {
        const invBlob = prepared.inverted ? await prepared.inverted() : null;
        if (invBlob && passes < 3) {
          const second = await call(invBlob, OCR_PSM.auto);
          passes += 1;
          result = mergeOcrResults(result, second);
        }
      }
    } else if (isThinOcr(result) || !hasActionWord(result.text)) {
      const invBlob = prepared.inverted ? await prepared.inverted() : null;
      if (invBlob) {
        const second = await call(invBlob, OCR_PSM.auto);
        passes += 1;
        result = mergeOcrResults(result, second);
      }
      if ((isThinOcr(result) || !hasActionWord(result.text)) && regionAllowed()) {
        result = await runRegionPass(worker, result, regions);
        passes += 1;
      } else if ((isThinOcr(result) || !hasActionWord(result.text)) && prepared.prepared) {
        // Last resort for faint screens without color button regions: layout-aware AUTO pass.
        const third = await call(prepared.primary, OCR_PSM.auto);
        passes += 1;
        result = mergeOcrResults(result, third);
      }
    } else if (regionAllowed()) {
      // Pass 1 is readable, but colored buttons / a red 품절 badge may still hide their labels.
      result = await runRegionPass(worker, result, regions);
      passes += 1;
    }
    return { ...result, passes };
  } finally {
    progressListener = null;
  }
}
