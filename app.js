// kiosk-lens UI: hash routing, camera capture, OCR flow, result cards, TTS, dictionary, BYOK settings.
// L1 (default) makes no analysis network calls. Photos stay in memory only and are released on leave.
import {
  BRAND, formatPageTitle, normalizeOcr, matchDictionary, detectStage, nextStage, fitSize, maskKey, spokenSummary,
  PROVIDERS, DEFAULT_MODELS, ttsUiState,
} from './app-core.js?v=0.2.8';
import { askVision } from './vision.js?v=0.2.8';
import { isOcrSupported, recognizeImage, setOcrProgressListener } from './ocr.js?v=0.2.8';
import { startApp, cancelAi, refreshAiCard, renderDictionary, syncSettingsForm } from './app-part3.js?v=0.2.8';

const SETTINGS_KEY = 'kiosk-lens:settings';
const LEGACY_KEY_STORE = 'kiosk-lens:api-key';
const KEY_STORE_PREFIX = 'kiosk-lens:api-key:';
// One key slot per provider: a Gemini key can never be sent to OpenAI or OpenRouter.
function keyStoreFor(provider) { return `${KEY_STORE_PREFIX}${provider}`; }
const STAGE_MIN_FUZZY = 0.6;
const PRIMARY_SCORE = 0.78;
const PRIMARY_CONF = 0.6;
const LOW_TEXT_CONF = 35;
const CAPTURE_MAX_SIDE = 1600;
const VISION_MAX_SIDE = 1024;
const VISION_QUALITY = 0.8;
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;

const DEFAULT_SETTINGS = { fontSize: 'normal', contrast: false, autoRead: true, slow: false, provider: 'gemini', models: {} };

const state = {
  dict: null,
  rules: null,
  view: 'home',
  settings: { ...DEFAULT_SETTINGS, models: {} },
  photo: null, // { blob, width, height } — current photo, memory only
  analyzeId: 0,
  ocrReady: false,
  ocrLoading: false,
  camera: { stream: null, starting: false },
  result: null,
  tts: { utter: null },
  ai: { controller: null, busy: false },
  dictView: { query: '', category: 'all' },
  direct: [],
  keyMigrationNotice: '',
};

const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
const TTS_UI = ttsUiState(ttsSupported);

const $ = (id) => document.getElementById(id);

function readStore(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeStore(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode: settings do not persist */ }
}
function removeStore(key) {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

function loadSettings() {
  const out = { ...DEFAULT_SETTINGS, models: {} };
  try {
    const saved = JSON.parse(readStore(SETTINGS_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      if (['normal', 'large', 'xlarge'].includes(saved.fontSize)) out.fontSize = saved.fontSize;
      out.contrast = saved.contrast === true;
      out.autoRead = saved.autoRead !== false;
      out.slow = saved.slow === true;
      if (PROVIDERS[saved.provider]) out.provider = saved.provider;
      if (saved.models && typeof saved.models === 'object') out.models = { ...saved.models };
    }
  } catch { /* ignore corrupt settings */ }
  return out;
}
function saveSettings() { writeStore(SETTINGS_KEY, JSON.stringify(state.settings)); }

function getApiKey(provider = state.settings.provider) { return readStore(keyStoreFor(provider)) || ''; }
function hasApiKey(provider = state.settings.provider) { return getApiKey(provider).length > 0; }
// Old builds stored one key with no provider. We cannot know which provider it belongs to,
// so we never move it to a provider slot: drop it and ask the user to enter keys again.
function migrateLegacyKey() {
  const legacy = readStore(LEGACY_KEY_STORE);
  if (legacy !== null && legacy !== undefined) {
    removeStore(LEGACY_KEY_STORE);
    state.keyMigrationNotice = '이전 버전에 저장된 제공사 구분 없는 키를 지웠어요. 제공사마다 키를 다시 넣어 주세요.';
  }
}
function providerName(provider) { return (PROVIDERS[provider] && PROVIDERS[provider].name) || provider; }
function modelFor(provider) {
  const custom = state.settings.models && typeof state.settings.models[provider] === 'string' ? state.settings.models[provider].trim() : '';
  return custom || (PROVIDERS[provider] && PROVIDERS[provider].defaultModel) || DEFAULT_MODELS[provider];
}
function customModelFor(provider) {
  return state.settings.models && typeof state.settings.models[provider] === 'string' ? state.settings.models[provider] : '';
}

// ---------- small DOM helpers ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function speakButton(text) {
  if (!TTS_UI.speakButtons) return null; // no speech support: do not show confusing sound buttons
  const btn = el('button', 'icon-btn', '🔊');
  btn.type = 'button';
  btn.setAttribute('aria-label', '이 내용 읽어 주기');
  btn.title = '읽어 주기';
  btn.addEventListener('click', () => speak(text));
  return btn;
}

// ---------- TTS ----------

function ttsRate() {
  return state.settings.slow ? 0.75 : 0.9;
}

function speak(text) {
  if (!ttsSupported || !text) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    u.rate = ttsRate();
    u.onend = () => { if (state.tts.utter === u) state.tts.utter = null; };
    u.onerror = () => { if (state.tts.utter === u) state.tts.utter = null; };
    state.tts.utter = u;
    window.speechSynthesis.speak(u);
  } catch { /* speech errors must never break the guide */ }
}

function stopSpeak() {
  state.tts.utter = null;
  if (!ttsSupported) return;
  try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
}

// ---------- settings applied to the page ----------

function applyDisplaySettings() {
  document.documentElement.dataset.size = state.settings.fontSize;
  document.documentElement.dataset.contrast = state.settings.contrast ? 'high' : 'normal';
  for (const btn of document.querySelectorAll('[data-size]')) {
    if (btn.tagName === 'BUTTON') btn.setAttribute('aria-pressed', String(btn.dataset.size === state.settings.fontSize));
  }
  const cbtn = $('contrast-btn');
  if (cbtn) cbtn.setAttribute('aria-pressed', String(state.settings.contrast));
  const slow = $('tts-slow');
  if (slow) slow.checked = state.settings.slow;
  const auto = $('tts-auto');
  if (auto) auto.checked = state.settings.autoRead;
  const setSlow = $('set-slow');
  if (setSlow) setSlow.checked = state.settings.slow;
  const setAuto = $('set-autoread');
  if (setAuto) setAuto.checked = state.settings.autoRead;
  const setContrast = $('set-contrast');
  if (setContrast) setContrast.checked = state.settings.contrast;
  for (const id of ['tts-slow', 'tts-auto', 'set-slow', 'set-autoread']) {
    const node = $(id);
    if (node) node.disabled = TTS_UI.settingsDisabled;
  }
  const ttsNote = $('tts-set-note');
  if (ttsNote) ttsNote.hidden = !TTS_UI.hintVisible;
}

// ---------- data (same-origin static JSON only) ----------

async function loadData() {
  if (state.dict && state.rules) return;
  const [dictRes, extraRes, rulesRes] = await Promise.all([
    fetch('./data/kiosk-dictionary.json?v=0.2.8'),
    fetch('./data/kiosk-dictionary-extra.json?v=0.2.8'),
    fetch('./data/stage-rules.json?v=0.2.8'),
  ]);
  if (!dictRes.ok || !extraRes.ok || !rulesRes.ok) throw new Error('data-load-failed');
  const base = await dictRes.json();
  const extra = await extraRes.json();
  state.dict = { ...base, items: [...base.items, ...extra.items] };
  state.rules = await rulesRes.json();
}

function dictItem(id) {
  return (state.dict && state.dict.items.find((it) => it.id === id)) || null;
}
function categoryName(id) {
  const c = state.dict && state.dict.categories.find((x) => x.id === id);
  return c ? c.name : id;
}

// ---------- routing ----------

const ROUTES = {
  '': 'home', '/': 'home', '/home': 'home', '/capture': 'capture', '/result': 'result',
  '/dictionary': 'dictionary', '/settings': 'settings',
};

function routeFromHash() {
  const raw = String(location.hash || '').replace(/^#/, '');
  const path = raw.split('?')[0].replace(/\/+$/, '') || '/';
  return ROUTES[path] || ROUTES[raw] || 'home';
}

function showView(name) {
  const target = name === 'result' && !state.result ? 'home' : name;
  if (state.view === 'result' && target !== 'result') leaveResult();
  if (state.view === 'capture' && target !== 'capture') stopCamera();
  state.view = target;
  for (const section of document.querySelectorAll('[data-view]')) {
    section.hidden = section.dataset.view !== target;
  }
  if (target === 'capture') {
    enterCapture();
  } else if (target === 'dictionary') {
    renderDictionary();
  } else if (target === 'settings') {
    syncSettingsForm();
  } else if (target === 'result') {
    refreshAiCard();
  }
  window.scrollTo(0, 0);
}

function navigate(hash) {
  if (location.hash === hash) showView(routeFromHash());
  else location.hash = hash;
}

function onHashChange() {
  showView(routeFromHash());
}

function leaveResult() {
  stopSpeak();
  cancelAi();
  releasePhoto();
  state.result = null;
  state.direct = [];
  const guide = $('next-guide');
  if (guide) guide.hidden = true;
  const aiResult = $('ai-result');
  if (aiResult) aiResult.hidden = true;
}

function releasePhoto() {
  state.photo = null;
}

// ---------- camera ----------

function setCameraStatus(text) {
  const node = $('camera-status');
  if (node) node.textContent = text || '';
}

function stopCamera() {
  const stream = state.camera.stream;
  state.camera.stream = null;
  if (stream) {
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch { /* ignore */ }
    }
  }
  const video = $('camera-video');
  if (video) {
    try { video.pause(); } catch { /* ignore */ }
    video.srcObject = null;
  }
  const wrap = $('camera-wrap');
  if (wrap) wrap.hidden = true;
}

function cameraErrorText(err) {
  const name = (err && err.name) || '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return '카메라 권한이 꺼져 있어요. 브라우저 주소창의 카메라 권한을 허용하거나, 아래 “사진 올리기”로 사진을 골라 주세요.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return '카메라를 찾지 못했어요. 아래 “사진 올리기”로 사진을 골라 주세요.';
  }
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return '카메라는 https 주소에서만 바로 쓸 수 있어요. 아래 “사진 올리기”로 사진을 골라 주세요.';
  }
  return '카메라를 켜지 못했어요. 아래 “사진 올리기”로 사진을 골라 주세요.';
}

async function enterCapture() {
  setCameraStatus('');
  const drop = $('drop-zone');
  if (drop) drop.classList.remove('is-over');
  const supported = typeof navigator !== 'undefined' && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const retry = $('retry-camera-btn');
  if (retry) retry.hidden = !supported;
  if (!supported) {
    stopCamera();
    setCameraStatus('이 브라우저나 기기에서는 카메라를 바로 쓸 수 없어요. 아래 “사진 올리기”로 사진을 골라 주세요.');
    return;
  }
  await startCamera();
}

async function startCamera() {
  if (state.camera.starting) return;
  state.camera.starting = true;
  stopCamera();
  setCameraStatus('카메라를 켜고 있어요… 권한을 물으면 허용을 눌러 주세요.');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    if (state.view !== 'capture') {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    state.camera.stream = stream;
    const video = $('camera-video');
    video.srcObject = stream;
    try { await video.play(); } catch { /* autoplay may wait for a tap; the preview still shows */ }
    $('camera-wrap').hidden = false;
    setCameraStatus('');
  } catch (err) {
    stopCamera();
    setCameraStatus(cameraErrorText(err));
  } finally {
    state.camera.starting = false;
  }
}
export {
  CAPTURE_MAX_SIDE, MAX_UPLOAD_BYTES, STAGE_MIN_FUZZY, PRIMARY_SCORE, PRIMARY_CONF, LOW_TEXT_CONF, VISION_MAX_SIDE, VISION_QUALITY,
  state, $, el, speak, stopSpeak, speakButton, loadData, showView, navigate, leaveResult, setCameraStatus, stopCamera, startCamera,
  hasApiKey, getApiKey, providerName, modelFor, customModelFor, saveSettings, applyDisplaySettings,
  writeStore, removeStore, dictItem, categoryName, ttsSupported, loadSettings, routeFromHash, onHashChange, releasePhoto,
  LEGACY_KEY_STORE, KEY_STORE_PREFIX, keyStoreFor, migrateLegacyKey,
};

startApp();
