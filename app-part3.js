// kiosk-lens UI part 3: BYOK AI, dictionary and settings screens, events and start-up.
import {
  BRAND, formatPageTitle, normalizeOcr, matchDictionary, nextStage, maskKey, spokenSummary, PROVIDERS,
} from './app-core.js?v=0.2.7';
import { askVision } from './vision.js?v=0.2.7';
import {
  CAPTURE_MAX_SIDE, MAX_UPLOAD_BYTES, STAGE_MIN_FUZZY, PRIMARY_SCORE, PRIMARY_CONF, LOW_TEXT_CONF, VISION_MAX_SIDE, VISION_QUALITY,
  state, $, el, speak, stopSpeak, speakButton, loadData, showView, navigate, leaveResult, setCameraStatus, stopCamera, startCamera,
  hasApiKey, getApiKey, providerName, modelFor, customModelFor, saveSettings, applyDisplaySettings,
  writeStore, removeStore, dictItem, categoryName, ttsSupported, loadSettings, routeFromHash, onHashChange, releasePhoto, keyStoreFor, migrateLegacyKey,
} from './app.js?v=0.2.7';
import {
  handleFile, analyzePhoto, takePhoto, showNextGuide, runDirectSearch, compressToJpeg, resultText, ACTION_LABEL, CONF_LABEL,
} from './app-part2.js?v=0.2.7';

// ---------- AI (BYOK, optional L2) ----------

function resetAiResult() {
  for (const id of ['ai-confirm', 'ai-status', 'ai-result']) {
    const node = $(id);
    if (node) { node.hidden = true; if (id !== 'ai-confirm') node.textContent = ''; }
  }
  const provider = state.settings.provider;
  const btn = $('btn-ai');
  if (btn) btn.hidden = !hasApiKey(provider);
  const cancel = $('btn-ai-cancel');
  if (cancel) cancel.hidden = true;
  const help = $('ai-help');
  if (help) {
    help.textContent = hasApiKey(provider)
      ? '버튼을 누르면 사진을 AI가 보고 더 자세히 알려 줘요. 전송 전에 꼭 확인해요.'
      : 'AI 키를 넣으면 사진을 AI가 보고 더 자세히 알려 줘요. 키는 설정 화면에서 넣을 수 있어요.';
  }
}

function refreshAiCard() {
  resetAiResult();
}

function setAiStatus(text) {
  const node = $('ai-status');
  if (!node) return;
  node.textContent = text || '';
  node.hidden = !text;
}

function cancelAi() {
  if (state.ai.controller) {
    try { state.ai.controller.abort(); } catch { /* ignore */ }
  }
}

function aiErrorText(code) {
  if (code === 'aborted') return 'AI에게 묻기를 취소했어요. 위 기본 안내는 그대로예요.';
  if (code === 'timeout') return '15초 안에 답이 오지 않았어요. 연결을 확인하거나 다시 시도해 주세요. 위 기본 안내는 그대로예요.';
  if (code === 'http-401' || code === 'http-403') return 'AI 키가 올바르지 않거나 권한이 없어요. 설정 화면에서 키를 확인해 주세요.';
  if (code === 'http-429') return 'AI 사용 한도를 넘었어요. 조금 뒤에 다시 시도해 주세요.';
  if (code === 'missing-key') return 'AI 키가 없어요. 설정 화면에서 키를 넣어 주세요.';
  return 'AI에게 묻지 못했어요. 위 기본 안내는 그대로예요.';
}

function onAiAsk() {
  const provider = state.settings.provider;
  if (!hasApiKey(provider)) { navigate('#/settings'); return; }
  if (!state.photo || state.result === null) { setAiStatus('사진이 없어요. 다시 찍고 시도해 주세요.'); return; }
  $('ai-confirm-text').textContent = `이 사진은 ${providerName(provider)}로 전송돼요. 카드번호·주민번호·얼굴이 보이면 취소하고 가리고 다시 찍으세요.`;
  $('ai-confirm').hidden = false;
  $('ai-result').hidden = true;
  setAiStatus('');
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    reader.onerror = () => reject(new Error('read-failed'));
    reader.readAsDataURL(blob);
  });
}

function renderAiResult(data) {
  const box = $('ai-result');
  box.textContent = '';
  box.hidden = false;
  const main = el('section', 'card');
  main.append(el('h3', '', `AI가 본 화면: ${data.stage}`), el('p', 'meaning', `지금 누를 것: ${data.nextAction}`), el('p', 'effect', data.explanation));
  if (data.pressNow.length) main.append(el('p', 'tip', `누를 버튼: ${data.pressNow.join(', ')}`));
  const replay = el('button', 'btn small', '🔊 AI 안내 다시 듣기');
  replay.type = 'button';
  replay.addEventListener('click', () => speak(`${data.stage}. ${data.nextAction}. ${data.explanation}`));
  main.append(replay);
  box.append(main);
  if (data.avoid.length) {
    const w = el('section', 'card');
    w.append(el('h3', '', '누르지 마세요'), el('p', '', data.avoid.join(', ')));
    box.append(w);
  }
  if (data.buttons.length) {
    const b = el('section', 'card');
    b.append(el('h3', '', '화면의 버튼'));
    const ul = el('ul');
    for (const item of data.buttons) {
      ul.append(el('li', '', `“${item.text}” — ${item.meaning || '설명 없음'}${item.pressNow ? ' (지금 누르세요)' : ''}`));
    }
    b.append(ul);
    box.append(b);
  }
  box.append(el('p', 'hint', `AI 확신도: ${CONF_LABEL[data.confidence] || data.confidence}`));
}

async function onAiSend() {
  const provider = state.settings.provider;
  const key = getApiKey(provider);
  if (!key || !state.photo || state.ai.busy) return;
  $('ai-confirm').hidden = true;
  state.ai.busy = true;
  state.ai.controller = new AbortController();
  const signal = state.ai.controller.signal;
  $('btn-ai').hidden = true;
  $('btn-ai-cancel').hidden = false;
  setAiStatus('사진을 줄여서 AI에게 보내는 중이에요…');
  try {
    const bitmap = await createImageBitmap(state.photo.blob);
    let compressed;
    try {
      compressed = await compressToJpeg(bitmap, VISION_MAX_SIDE, VISION_QUALITY);
    } finally {
      if (typeof bitmap.close === 'function') bitmap.close();
    }
    const imageBase64 = await blobToBase64(compressed.blob || compressed);
    setAiStatus('AI가 사진을 보고 답하고 있어요… (최대 15초)');
    const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined;
    const res = await askVision({
      provider, apiKey: key, model: modelFor(provider), imageBase64, mime: 'image/jpeg', fetchImpl, signal, timeoutMs: 15000,
    });
    if (res.ok) {
      renderAiResult(res.data);
      setAiStatus('AI의 자세한 안내를 보여 드려요. 위 기본 안내는 그대로예요.');
      speak(`${res.data.stage}. ${res.data.nextAction}. ${res.data.explanation}`);
    } else {
      setAiStatus(aiErrorText(res.error));
      if (res.rawText && res.rawText.trim()) {
        const box = $('ai-result');
        box.textContent = '';
        box.hidden = false;
        box.append(el('p', 'hint', 'AI가 보낸 답을 그대로 보여 드려요:'), el('p', 'ai-raw', res.rawText.trim().slice(0, 2000)));
      }
    }
  } catch {
    setAiStatus('사진을 준비하지 못했어요. 다시 찍고 시도해 주세요. 위 기본 안내는 그대로예요.');
  } finally {
    state.ai.busy = false;
    state.ai.controller = null;
    if ($('btn-ai-cancel')) $('btn-ai-cancel').hidden = true;
    if ($('btn-ai')) $('btn-ai').hidden = !hasApiKey(state.settings.provider);
  }
}

// ---------- dictionary ----------

function dictFilter() {
  if (!state.dict) return [];
  const query = state.dictView.query.trim();
  const cat = state.dictView.category;
  let items = state.dict.items.filter((it) => cat === 'all' || it.category === cat);
  if (query) {
    const hits = matchDictionary(query, state.dict, { topN: 60, minScore: 0.6 });
    const scoreMap = new Map(hits.map((h) => [h.id, h.score]));
    const q = normalizeOcr(query).replace(/\s+/g, '');
    items = items.filter((it) => scoreMap.has(it.id) || (q && normalizeOcr([it.label, ...it.aliases, it.meaning, it.effect, it.tip].join(' ')).replace(/\s+/g, '').includes(q)));
    items = items.slice().sort((a, b) => (scoreMap.get(b.id) || 0) - (scoreMap.get(a.id) || 0));
  }
  return items;
}

function renderDictionary() {
  if (!state.dict) {
    if ($('dict-count')) $('dict-count').textContent = '사전을 불러오지 못했어요. 인터넷 연결을 확인한 뒤 다시 열어 주세요.';
    return;
  }
  const chips = $('dict-cats');
  chips.textContent = '';
  const cats = [{ id: 'all', name: '전체' }, ...state.dict.categories];
  for (const c of cats) {
    const b = el('button', 'cat-chip', c.name);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(state.dictView.category === c.id));
    b.addEventListener('click', () => { state.dictView.category = c.id; renderDictionary(); });
    chips.append(b);
  }
  const items = dictFilter();
  $('dict-count').textContent = `${items.length}개 항목 · 전체 ${state.dict.items.length}개`;
  const list = $('dict-list');
  list.textContent = '';
  for (const it of items) {
    const li = el('li', 'dict-card');
    const head = el('div', 'dict-head');
    const wrap = el('div');
    wrap.append(el('p', 'dict-label', it.label));
    const meta = el('p', 'hint');
    meta.append(el('span', 'chip', categoryName(it.category)), document.createTextNode(` · ${ACTION_LABEL[it.action] || ''}`));
    wrap.append(meta);
    const sb = speakButton(`${it.label}. ${it.meaning} ${it.effect}`);
    if (sb) head.append(wrap, sb); else head.append(wrap);
    li.append(head, el('p', 'dict-mean', it.meaning), el('p', 'dict-effect', `누르면: ${it.effect}`));
    if (it.tip) li.append(el('p', 'dict-tip', `팁: ${it.tip}`));
    list.append(li);
  }
  if (!items.length) {
    const li = el('li', 'dict-card');
    li.append(el('p', 'dict-mean', '찾는 말이 없어요. 다른 말로 검색해 보세요.'));
    list.append(li);
  }
}

// ---------- settings ----------

function syncSettingsForm() {
  const provider = state.settings.provider;
  const sel = $('set-provider');
  if (sel) sel.value = provider;
  const modelInput = $('set-model');
  if (modelInput) modelInput.value = customModelFor(provider);
  const def = $('model-default');
  if (def) def.textContent = `기본 모델: ${PROVIDERS[provider].defaultModel} (비워 두면 이 모델을 써요)`;
  const keyInput = $('set-key');
  if (keyInput) keyInput.value = '';
  const status = $('key-status');
  if (status) {
    const key = getApiKey(provider);
    let text = key
      ? `저장된 키: ${maskKey(key)} · ${providerName(provider)}`
      : '저장된 키가 없어요. 키 없이도 기본 기능이 모두 동작해요.';
    if (state.keyMigrationNotice) text = `${state.keyMigrationNotice} ${text}`;
    status.textContent = text;
  }
  applyDisplaySettings();
}

function saveKey() {
  const input = $('set-key');
  const value = (input && input.value || '').trim();
  const status = $('key-status');
  if (!value) {
    if (status) status.textContent = '키를 입력해 주세요.';
    return;
  }
  writeStore(keyStoreFor(state.settings.provider), value);
  if (input) input.value = '';
  syncSettingsForm();
  if (status) status.textContent = `키를 이 기기에만 저장했어요. 저장된 키: ${maskKey(value)} · ${providerName(state.settings.provider)}`;
}

function deleteKey() {
  removeStore(keyStoreFor(state.settings.provider));
  syncSettingsForm();
  const status = $('key-status');
  if (status) status.textContent = '저장된 키를 삭제했어요. 공용 기기에서는 꼭 삭제해 주세요.';
}

// ---------- events ----------

function bind() {
  for (const btn of document.querySelectorAll('button[data-size]')) {
    btn.addEventListener('click', () => {
      state.settings.fontSize = btn.dataset.size;
      saveSettings();
      applyDisplaySettings();
    });
  }
  $('contrast-btn').addEventListener('click', () => {
    state.settings.contrast = !state.settings.contrast;
    saveSettings();
    applyDisplaySettings();
  });
  const onToggle = (id, key, after) => {
    const node = $(id);
    if (!node) return;
    node.addEventListener('change', () => { state.settings[key] = node.checked; saveSettings(); if (after) after(); });
  };
  onToggle('tts-slow', 'slow');
  onToggle('tts-auto', 'autoRead');
  onToggle('set-slow', 'slow');
  onToggle('set-autoread', 'autoRead');
  onToggle('set-contrast', 'contrast');

  for (const node of document.querySelectorAll('[data-go]')) {
    node.addEventListener('click', (e) => {
      e.preventDefault();
      navigate(node.dataset.go === 'home' ? '#/' : `#/${node.dataset.go}`);
    });
  }

  // home
  $('btn-camera').addEventListener('click', () => navigate('#/capture'));
  $('btn-upload').addEventListener('click', () => $('home-file-input').click());
  $('home-file-input').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    const go = () => handleFile(file);
    if (state.view !== 'capture') { navigate('#/capture'); setTimeout(go, 0); } else go();
  });

  // capture
  for (const id of ['capture-file-input', 'capture-album-input']) {
    const input = $(id);
    if (!input) continue;
    input.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      handleFile(file);
    });
  }
  $('shutter-btn').addEventListener('click', takePhoto);
  $('retry-camera-btn').addEventListener('click', startCamera);

  const captureView = $('view-capture');
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  captureView.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); $('drop-zone').classList.add('is-over'); } });
  captureView.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); $('drop-zone').classList.add('is-over'); } });
  captureView.addEventListener('dragleave', (e) => { if (!captureView.contains(e.relatedTarget)) $('drop-zone').classList.remove('is-over'); });
  captureView.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    $('drop-zone').classList.remove('is-over');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    handleFile(file);
  });

  // result
  $('tts-toggle').addEventListener('click', () => speak(resultText(state.result)));
  $('tts-stop').addEventListener('click', stopSpeak);
  $('btn-next').addEventListener('click', showNextGuide);
  $('btn-again').addEventListener('click', () => { stopSpeak(); state.analyzeId += 1; navigate('#/capture'); });
  $('btn-dict').addEventListener('click', () => { stopSpeak(); navigate('#/dictionary'); });
  $('direct-btn').addEventListener('click', runDirectSearch);
  $('direct-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runDirectSearch(); } });
  $('btn-ai').addEventListener('click', onAiAsk);
  $('btn-ai-cancel').addEventListener('click', cancelAi);
  $('ai-send').addEventListener('click', onAiSend);
  $('ai-cancel-send').addEventListener('click', () => { $('ai-confirm').hidden = true; });

  // dictionary
  $('dict-search').addEventListener('input', (e) => { state.dictView.query = e.target.value; renderDictionary(); });

  // settings
  $('set-provider').addEventListener('change', (e) => {
    if (PROVIDERS[e.target.value]) state.settings.provider = e.target.value;
    saveSettings();
    syncSettingsForm();
  });
  $('set-model').addEventListener('change', (e) => {
    const provider = state.settings.provider;
    state.settings.models = { ...state.settings.models, [provider]: e.target.value.trim() };
    saveSettings();
    syncSettingsForm();
  });
  $('key-save').addEventListener('click', saveKey);
  $('key-delete').addEventListener('click', deleteKey);

  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('pagehide', () => { stopSpeak(); cancelAi(); stopCamera(); releasePhoto(); });
}

async function init() {
  for (const node of document.querySelectorAll('[data-brand]')) node.textContent = BRAND;
  document.title = formatPageTitle(document.body.dataset.appTitle || '');
  state.settings = loadSettings();
  migrateLegacyKey();
  applyDisplaySettings();
  bind();
  try {
    await loadData();
  } catch { /* views show a hint if data is missing */ }
  if (routeFromHash() === 'result') history.replaceState(null, '', '#/');
  showView(routeFromHash());
  if ('serviceWorker' in navigator) {
    const registerSw = () => { navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {}); };
    if (document.readyState === 'complete') registerSw();
    else window.addEventListener('load', registerSw, { once: true });
  }
}

export function startApp() {
  init();
}


export { refreshAiCard, setAiStatus, cancelAi, renderDictionary, syncSettingsForm, resetAiResult };
