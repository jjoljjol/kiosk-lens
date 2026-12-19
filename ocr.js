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


// Region detection helpers (detectButtonRegions, binarizeRegionCrop, edgeGuard shield, floodOutside),
// the min(R,G,B) channel-contrast gray helpers and multi-pass merging live in ocr-regions.js.
import {
  COLOR_REGION, luminance, grayValue, stretchLut,
  mergeOcrResults, meanConfidence, buttonMaskClass, colorProfile, isStrongRed,
  binarizeRedTextCrop, binarizeDarkTextCrop, detectButtonRegions, floodOutside, binarizeRegionCrop, clearBorderInk,
} from './ocr-regions.js?v=0.2.9';
export {
  OCR_STRETCH, COLOR_SATURATION_MIN, COLOR_REGION, luminance, grayValue, stretchLut,
  bboxOverlapRatio, mergeOcrResults, buttonMaskClass, colorProfile, isStrongRed, binarizeRedTextCrop, binarizeDarkTextCrop,
  detectButtonRegions, floodOutside, binarizeRegionCrop, clearBorderInk,
} from './ocr-regions.js?v=0.2.9';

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
  const kind = region.kind || 'filled';
  const pad = (kind === 'red-outline' || kind === 'outline') ? 4 : (kind === 'badge-row' ? 2 : COLOR_REGION.pad);
  const inset = kind === 'red-outline' ? Math.max(0, Number(region.inset != null ? region.inset : COLOR_REGION.outlineInset) || 0) : 0;
  const x0 = Math.max(0, region.x0 + inset - pad);
  const y0 = Math.max(0, region.y0 + inset - pad);
  const x1 = Math.min(sw, region.x1 - inset + pad);
  const y1 = Math.min(sh, region.y1 - inset + pad);
  const cw = x1 - x0; const ch = y1 - y0;
  if (cw < 8 || ch < 8) return null;
  const crop = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) {
    const srcStart = ((y0 + y) * sw + x0) * 4;
    crop.set(srcData.subarray(srcStart, srcStart + cw * 4), y * cw * 4);
  }
  let gray;
  if (kind === 'red-outline' || kind === 'red-text') {
    // White/light button with a red border or red letters: the red pixels are the ink.
    // The border frame itself is border-connected ink and would make Tesseract drop 취소.
    gray = kind === 'red-outline' ? clearBorderInk(binarizeRedTextCrop(crop, cw, ch), cw, ch, 6) : binarizeRedTextCrop(crop, cw, ch);
  } else if (kind === 'outline') {
    // White/light button with a neutral border and dark letters (레귤러 · 라지 · 이전).
    gray = clearBorderInk(binarizeDarkTextCrop(crop, cw, ch), cw, ch, 6);
  } else if (kind === 'badge-row') {
    // The row next to a red badge: dark/gray menu name on a light background, badge area blanked.
    if (region.hole) {
      const hx0 = Math.max(0, Math.floor(region.hole.x0) - x0);
      const hy0 = Math.max(0, Math.floor(region.hole.y0) - y0);
      const hx1 = Math.min(cw, Math.ceil(region.hole.x1) - x0);
      const hy1 = Math.min(ch, Math.ceil(region.hole.y1) - y0);
      for (let y = hy0; y < hy1; y += 1) {
        for (let x = hx0; x < hx1; x += 1) {
          const i = (y * cw + x) * 4;
          crop[i] = 255; crop[i + 1] = 255; crop[i + 2] = 255; crop[i + 3] = 255;
        }
      }
    }
    gray = binarizeDarkTextCrop(crop, cw, ch);
  } else {
    gray = clearBorderInk(binarizeRegionCrop(crop, cw, ch, region.colored), cw, ch, 2);
  }
  const scale = kind === 'badge-row' ? (ch < 60 ? 1.5 : 1) : (ch < COLOR_REGION.smallHeight ? COLOR_REGION.smallScale : COLOR_REGION.scale);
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

/**
 * True when the inverted layout (AUTO) pass must still run after the button-region pass.
 * A thin pass 1 means whole text rows (menu names/prices on a grayscale screen) may be
 * missing; region crops only read buttons, and their few words can push the merged text
 * just over the thin threshold, which used to suppress the layout pass that reads the
 * menu rows (02 BW regression: 63 -> 25 chars). So a thin pass 1 always gets the layout
 * pass too, regardless of how the region crops scored.
 */
export function shouldRunAutoAfterRegion({ pass1Thin, resultThin, hasAction } = {}) {
  return Boolean(pass1Thin || resultThin || !hasAction);
}

/** True when colored button regions / a red badge justify the inverted region pass. */
export function shouldRunRegionPass(result, regions, color) {
  const list = Array.isArray(regions) ? regions : [];
  if (!list.length) return false;
  if (readsCardReceipt(result && result.text)) return false;
  // Badges, red-border buttons and red text are always worth their own crop pass.
  if (list.some((r) => r && (r.kind === 'badge' || r.kind === 'red-outline' || r.kind === 'outline' || r.kind === 'red-text'))) return true;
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

    const redBadgeSeen = regions.some((r) => r && r.kind === 'badge');
    let result = await call(prepared.primary, OCR_PSM.singleBlock);
    let passes = 1;
    const pass1Thin = isThinOcr(result);

    if ((pass1Thin || !hasActionWord(result.text)) && regionAllowed()) {
      // Sparse/action-less pass 1 (option, payment, menu screens): read the button crops
      // first — garbled AUTO lines merged earlier can block the correct crop lines in the
      // merge (05: a garbled bottom-row AUTO line swallowed the 취소 crop reading).
      result = await runRegionPass(worker, result, regions);
      passes += 1;
      if (shouldRunAutoAfterRegion({ pass1Thin, resultThin: isThinOcr(result), hasAction: hasActionWord(result.text) })) {
        const invBlob = prepared.inverted ? await prepared.inverted() : null;
        if (invBlob && passes < 3) {
          const second = await call(invBlob, OCR_PSM.auto);
          passes += 1;
          result = mergeOcrResults(result, second);
        }
      }
    } else if (pass1Thin || !hasActionWord(result.text)) {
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
    return { ...result, passes, redBadgeSeen };
  } finally {
    progressListener = null;
  }
}
