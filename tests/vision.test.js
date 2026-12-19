import test from 'node:test';
import assert from 'node:assert/strict';
import { askVision, VISION_TIMEOUT_MS, PROVIDERS } from '../vision.js';
import { DEFAULT_MODELS } from '../app-core.js';

const GOOD = {
  stage: '포인트 적립을 묻는 화면이에요',
  next_action: '건너뛰기를 누르세요',
  press_now: ['건너뛰기'],
  avoid: ['적립하기'],
  explanation: '적립 안 하실 거면 건너뛰기를 누르세요.',
  buttons: [{ text: '건너뛰기', meaning: '그냥 넘어가요', press_now: true }],
  confidence: 'high',
};

function geminiResponse(text) {
  return { candidates: [{ content: { parts: [{ text }] } }] };
}
function openaiResponse(text) {
  return { choices: [{ message: { content: text } }] };
}
function httpResponse(status, json) {
  return { ok: status >= 200 && status < 300, status, json: async () => json };
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

test('askVision sends one Gemini request through the injected fetch and parses the answer', async () => {
  const f = fakeFetch(() => httpResponse(200, geminiResponse(JSON.stringify(GOOD))));
  const res = await askVision({ provider: 'gemini', apiKey: 'TEST-KEY-A', imageBase64: 'QUJD', fetchImpl: f });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 1);
  assert.equal(res.data.nextAction, '건너뛰기를 누르세요');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers['x-goog-api-key'], 'TEST-KEY-A');
  const body = JSON.parse(f.calls[0].init.body);
  assert.equal(body.contents[0].parts[1].inline_data.data, 'QUJD');
  // key never leaks into the result or the raw text
  assert.ok(!JSON.stringify(res).includes('TEST-KEY-A'));
});

test('askVision works with OpenAI and OpenRouter endpoints (OpenAI-compatible)', async () => {
  const openai = fakeFetch(() => httpResponse(200, openaiResponse(JSON.stringify(GOOD))));
  const a = await askVision({ provider: 'openai', apiKey: 'sk-test-b', imageBase64: 'QUJD', fetchImpl: openai });
  assert.equal(a.ok, true);
  assert.equal(openai.calls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(openai.calls[0].init.headers.Authorization, 'Bearer sk-test-b');
  assert.equal(JSON.parse(openai.calls[0].init.body).model, DEFAULT_MODELS.openai);

  const or = fakeFetch(() => httpResponse(200, openaiResponse(JSON.stringify(GOOD))));
  const b = await askVision({ provider: 'openrouter', apiKey: 'or-test-c', model: 'google/gemini-4-neon', imageBase64: 'QUJD', fetchImpl: or });
  assert.equal(b.ok, true);
  assert.equal(or.calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  const body = JSON.parse(or.calls[0].init.body);
  assert.equal(body.model, 'google/gemini-4-neon');
  assert.equal(body.messages[1].content[1].image_url.url, 'data:image/jpeg;base64,QUJD');
});

test('askVision retries once when the answer is not valid JSON, then succeeds', async () => {
  const f = fakeFetch((url, init, n) => httpResponse(200, geminiResponse(n === 1 ? '여기 답이요: {broken' : JSON.stringify(GOOD))));
  const res = await askVision({ provider: 'gemini', apiKey: 'k', imageBase64: 'QUJD', fetchImpl: f });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(f.calls.length, 2);
  assert.equal(res.data.stage, GOOD.stage);
});

test('askVision returns ok:false with raw text when both attempts fail to parse; L1 result stays in the app', async () => {
  const f = fakeFetch(() => httpResponse(200, openaiResponse('죄송해요, 잘 모르겠어요.')));
  const res = await askVision({ provider: 'openai', apiKey: 'k', imageBase64: 'QUJD', fetchImpl: f });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'invalid-json');
  assert.equal(res.rawText, '죄송해요, 잘 모르겠어요.');
  assert.equal(f.calls.length, 2);
});

test('askVision retries once on a 5xx server error', async () => {
  const f = fakeFetch((url, init, n) => (n === 1 ? httpResponse(503, {}) : httpResponse(200, openaiResponse(JSON.stringify(GOOD)))));
  const res = await askVision({ provider: 'openai', apiKey: 'k', imageBase64: 'QUJD', fetchImpl: f });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
});

test('askVision does not retry on 401/403/429 and never echoes the key', async () => {
  for (const status of [401, 403, 429]) {
    const f = fakeFetch(() => httpResponse(status, { error: { message: 'bad key TEST-SECRET-KEY' } }));
    const res = await askVision({ provider: 'gemini', apiKey: 'TEST-SECRET-KEY', imageBase64: 'QUJD', fetchImpl: f });
    assert.equal(res.ok, false);
    assert.equal(res.error, `http-${status}`);
    assert.equal(f.calls.length, 1);
    assert.ok(!JSON.stringify(res).includes('TEST-SECRET-KEY'));
  }
});

test('askVision stops after 15s by default and reports timeout', async () => {
  assert.equal(VISION_TIMEOUT_MS, 15000);
  const f = fakeFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  }));
  const started = Date.now();
  const res = await askVision({ provider: 'gemini', apiKey: 'k', imageBase64: 'QUJD', fetchImpl: f, timeoutMs: 30 });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'timeout');
  assert.equal(f.calls.length, 1);
  assert.ok(Date.now() - started < 2000);
});

test('askVision can be cancelled with an AbortController (already aborted or during request)', async () => {
  const f = fakeFetch(() => httpResponse(200, geminiResponse(JSON.stringify(GOOD))));
  const pre = new AbortController();
  pre.abort();
  const a = await askVision({ provider: 'gemini', apiKey: 'k', imageBase64: 'QUJD', fetchImpl: f, signal: pre.signal });
  assert.equal(a.ok, false);
  assert.equal(a.error, 'aborted');
  assert.equal(f.calls.length, 0);

  const during = new AbortController();
  const slow = fakeFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
    setTimeout(() => during.abort(), 10);
  }));
  const b = await askVision({ provider: 'gemini', apiKey: 'k', imageBase64: 'QUJD', fetchImpl: slow, signal: during.signal, timeoutMs: 5000 });
  assert.equal(b.ok, false);
  assert.equal(b.error, 'aborted');
  assert.equal(slow.calls.length, 1);
});

test('askVision validates inputs and only ever calls the three provider hosts', async () => {
  assert.equal((await askVision({ provider: 'gemini', apiKey: 'k', imageBase64: 'QUJD' })).error, 'missing-fetch');
  assert.equal((await askVision({ provider: 'other', apiKey: 'k', imageBase64: 'QUJD', fetchImpl: async () => {} })).error, 'unknown-provider');
  assert.equal((await askVision({ provider: 'gemini', apiKey: '', imageBase64: 'QUJD', fetchImpl: async () => {} })).error, 'missing-key');
  assert.equal((await askVision({ provider: 'gemini', apiKey: 'k', imageBase64: '', fetchImpl: async () => {} })).error, 'missing-image');

  const allowed = new Set(['generativelanguage.googleapis.com', 'api.openai.com', 'openrouter.ai']);
  for (const provider of Object.keys(PROVIDERS)) {
    const f = fakeFetch(() => httpResponse(200, provider === 'gemini' ? geminiResponse(JSON.stringify(GOOD)) : openaiResponse(JSON.stringify(GOOD))));
    const res = await askVision({ provider, apiKey: 'k', imageBase64: 'QUJD', fetchImpl: f });
    assert.equal(res.ok, true, provider);
    assert.equal(f.calls.length, 1);
    assert.ok(allowed.has(new URL(f.calls[0].url).host), f.calls[0].url);
  }
});
