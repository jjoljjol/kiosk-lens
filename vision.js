// BYOK Vision AI adapters (L2, optional).
// Network is only touched through the injected fetchImpl, and only to the
// selected provider's endpoint built by buildVisionRequest(). No logs, no key storage here.

import { PROVIDERS, buildVisionRequest, extractVisionText, parseVisionResponse } from './app-core.js?v=0.2.8';

export const VISION_TIMEOUT_MS = 15000;
// One request, plus at most one retry when the answer is malformed or the server fails.
// Max 2 sends total — the settings hint and privacy policy say "최대 2회(실패 시 1회 재시도)".
export const VISION_MAX_ATTEMPTS = 2;

/**
 * Ask the selected provider once (with at most one retry when the answer is not valid JSON).
 * fetchImpl: fetch-compatible function (injected; tests pass a fake).
 * signal: optional AbortSignal for the Cancel button.
 * Returns {ok:true, data, attempts, rawText} or {ok:false, error, rawText}.
 * The API key is never included in the returned object or in error messages.
 */
export async function askVision({
  provider = 'gemini',
  apiKey,
  model = '',
  imageBase64,
  mime = 'image/jpeg',
  fetchImpl,
  signal,
  timeoutMs = VISION_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'missing-fetch', rawText: '' };
  if (!PROVIDERS[provider]) return { ok: false, error: 'unknown-provider', rawText: '' };
  if (!apiKey) return { ok: false, error: 'missing-key', rawText: '' };
  if (!imageBase64) return { ok: false, error: 'missing-image', rawText: '' };

  let lastError = 'unknown';
  let rawText = '';

  for (let attempt = 1; attempt <= VISION_MAX_ATTEMPTS; attempt += 1) {
    if (signal && signal.aborted) return { ok: false, error: 'aborted', rawText };
    const request = buildVisionRequest(provider, apiKey, model, imageBase64, mime);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await fetchImpl(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        const status = response ? response.status : 0;
        lastError = `http-${status}`;
        // Do not retry on auth / quota / bad request errors.
        if ([400, 401, 403, 404, 429].includes(status)) return { ok: false, error: lastError, rawText };
        continue;
      }
      const json = await response.json();
      rawText = extractVisionText(provider, json);
      try {
        const data = parseVisionResponse(rawText);
        return { ok: true, data, attempts: attempt, rawText };
      } catch (parseErr) {
        lastError = parseErr && parseErr.message ? parseErr.message : 'parse-error';
        // one retry on malformed answer, then keep L1 and show raw text
      }
    } catch (err) {
      if (signal && signal.aborted) return { ok: false, error: 'aborted', rawText };
      if (timedOut) return { ok: false, error: 'timeout', rawText };
      lastError = err && err.message ? String(err.message).slice(0, 80) : 'network-error';
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  return { ok: false, error: lastError, rawText };
}

export { PROVIDERS };
