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

/**
 * Recognize text in an image (Blob / canvas / data URL).
 * onProgress receives {status, progress} from the engine.
 * Returns {text, tokens:[{text, confidence}], confidence(0..100)}.
 */
export async function recognizeImage(image, onProgress) {
  const worker = await getOcrWorker();
  progressListener = typeof onProgress === 'function' ? onProgress : null;
  try {
    const result = await worker.recognize(image, {}, { text: true, blocks: true });
    const data = (result && result.data) || {};
    const tokens = collectWords(data);
    const mean = tokens.length
      ? Math.round(tokens.reduce((sum, t) => sum + t.confidence, 0) / tokens.length)
      : Math.round(Number(data.confidence) || 0);
    return { text: String(data.text || ''), tokens, confidence: mean };
  } finally {
    progressListener = null;
  }
}
