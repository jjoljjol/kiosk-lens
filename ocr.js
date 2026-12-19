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
export const OCR_PSM = Object.freeze({ singleBlock: '6', auto: '3' });
export const OCR_MAX_SIDE = 1600;
export const OCR_STRETCH = Object.freeze({ trim: 0.02 });
// Pixels at least this saturated (max-min channel) count as "colored" in the channel-contrast pass.
export const COLOR_SATURATION_MIN = 48;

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

async function preparePassBlobs(image) {
  if (typeof document === 'undefined') return { prepared: false, primary: image, inverted: async () => null };
  try {
    // Pass 1: the same luminance + contrast-stretch look the app has always used.
    const plain = await buildOcrCanvas(image, { colorContrast: false, invert: false });
    const primary = await canvasToBlob(plain, 'image/jpeg', 0.9);
    plain.width = 0; plain.height = 0;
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
    return { prepared: true, primary, inverted };
  } catch {
    return { prepared: false, primary: image, inverted: async () => null };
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
export async function recognizeImage(image, onProgress) {
  const worker = await getOcrWorker();
  progressListener = typeof onProgress === 'function' ? onProgress : null;
  try {
    const prepared = await preparePassBlobs(image);
    const call = async (blob, psm) => normalizeResult((await worker.recognize(blob, { tessedit_pageseg_mode: psm }, { text: true, blocks: true })).data);

    let result = await call(prepared.primary, OCR_PSM.singleBlock);
    let passes = 1;

    if (!hasActionWord(result.text)) {
      const invBlob = prepared.inverted ? await prepared.inverted() : null;
      if (invBlob) {
        const second = await call(invBlob, OCR_PSM.auto);
        passes += 1;
        result = mergeOcrResults(result, second);
      }
      if (!hasActionWord(result.text) && prepared.prepared) {
        // Last resort: layout-aware AUTO pass in normal polarity.
        const third = await call(prepared.primary, OCR_PSM.auto);
        passes += 1;
        result = mergeOcrResults(result, third);
      }
    }
    return { ...result, passes };
  } finally {
    progressListener = null;
  }
}
