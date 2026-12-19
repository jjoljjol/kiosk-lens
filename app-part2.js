// kiosk-lens UI part 2: image processing, OCR analysis, result rendering, AI (BYOK) and events.
import {
  BRAND, formatPageTitle, normalizeOcr, matchDictionary, detectStage, nextStage, fitSize, spokenSummary,
  selectPrimaryMatches, extractCartInfo, ttsUiState, visibleStageAvoids,
  extractPaymentAmount, extractSoldOutMenus, soldOutWarning, soldOutWarningAllowed, matchCardPresentation, RED_BADGE_WARNING, AMOUNT_UNREADABLE, sourceDimensions,
} from './app-core.js?v=0.2.9';
import { isOcrSupported, recognizeImage, setOcrProgressListener } from './ocr.js?v=0.2.9';
import {
  CAPTURE_MAX_SIDE, MAX_UPLOAD_BYTES, STAGE_MIN_FUZZY, PRIMARY_SCORE, PRIMARY_CONF, LOW_TEXT_CONF, VISION_MAX_SIDE, VISION_QUALITY,
  state, $, el, speak, stopSpeak, speakButton, loadData, showView, navigate, leaveResult, setCameraStatus, stopCamera, startCamera,
  hasApiKey, getApiKey, providerName, modelFor, customModelFor, saveSettings, applyDisplaySettings,
  writeStore, removeStore, dictItem, categoryName, ttsSupported, loadSettings, routeFromHash, onHashChange, releasePhoto,
} from './app.js?v=0.2.9';

// ---------- image processing (canvas, memory only) ----------

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode-failed')); };
    img.src = url;
  });
}

// The photo is kept as a scaled COLOR image in memory. OCR preprocessing (contrast stretch,
// darkest-channel gray for colored text/buttons, inverted colored-button pass) lives in ocr.js.

async function canvasToJpeg(canvas, quality, cleanup) {
  const blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode-failed'))), 'image/jpeg', quality));
  if (cleanup) { canvas.width = 0; canvas.height = 0; }
  return blob;
}

async function processBitmap(bitmap, maxSide, quality) {
  const source = sourceDimensions(bitmap);
  const { width, height } = fitSize(source.width, source.height, maxSide);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  const blob = await canvasToJpeg(canvas, quality, false);
  canvas.width = 0;
  canvas.height = 0;
  return { blob, width, height };
}

async function fileToProcessed(file) {
  if (!file || !/^image\//.test(file.type || '')) throw new Error('not-image');
  if (file.size > MAX_UPLOAD_BYTES) throw new Error('too-big');
  let source;
  if (typeof createImageBitmap === 'function') {
    try { source = await createImageBitmap(file); } catch { source = await loadImageElement(file); }
  } else {
    source = await loadImageElement(file);
  }
  try {
    return await processBitmap(source, CAPTURE_MAX_SIDE, 0.9);
  } finally {
    if (source && typeof source.close === 'function') source.close();
  }
}

/** Compress a bitmap for the optional AI request: long side 1024px JPEG q=0.8. */
async function compressToJpeg(bitmap, maxSide = VISION_MAX_SIDE, q = VISION_QUALITY) {
  return processBitmap(bitmap, maxSide, q);
}

// ---------- analyzing ----------

function setProgress(pct, text) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  const bar = $('progress-bar');
  const fill = $('progress-fill');
  if (fill) fill.style.width = `${p}%`;
  if (bar) bar.setAttribute('aria-valuenow', String(p));
  if (text && $('analyze-status')) $('analyze-status').textContent = text;
}

function payButtonWordFrom(matches) {
  const hit = matches.find((m) => m.id === 'order-button' && /(결제하기|주문하기)/.test((m.matched || '').replace(/\s+/g, '')));
  if (!hit) return '';
  return (hit.matched || '').includes('결제하기') ? '결제하기' : '주문하기';
}

function buildResult(ocr) {
  const text = (ocr && ocr.text) || '';
  const tokens = (ocr && ocr.tokens) || [];
  const matches = matchDictionary(text, state.dict, { tokens, topN: 12, minScore: STAGE_MIN_FUZZY });
  const primary = selectPrimaryMatches(matches);
  const blurry = matches.filter((m) => !primary.includes(m));
  const normalizedLength = normalizeOcr(text).length;
  const lineCount = String(text).split(/\r?\n/).filter((s) => s.trim()).length;
  const lines = (ocr && Array.isArray(ocr.lines)) ? ocr.lines : [];
  const redBadgeSeen = Boolean(ocr && ocr.redBadgeSeen);
  // Thin-OCR honesty: sparse readings (few characters or cards) get a lowered stage confidence.
  const stage = detectStage(matches, state.rules, { textLength: normalizedLength, cardCount: primary.length, lineCount, redBadgeSeen });
  const soldOutMenus = extractSoldOutMenus({ text, lines, matches, dict: state.dict });
  const pay = extractPaymentAmount(text, { stageId: stage.stageId });
  const paymentAmount = pay && pay.amount ? pay.amount : '';
  const paymentUnreadable = Boolean(pay && pay.unreadable && !paymentAmount);
  const cart = extractCartInfo(text);
  const payButtonWord = payButtonWordFrom(matches);
  const meanConf = Math.round(Number(ocr && ocr.confidence) || 0);
  const lowText = meanConf > 0 && meanConf < LOW_TEXT_CONF && primary.length === 0;
  const noText = (primary.length === 0 && blurry.length === 0) || lowText;
  const passes = Number.isFinite(Number(ocr && ocr.passes)) ? Number(ocr.passes) : null;
  return { text, tokens, matches, primary, blurry, stage, cart, payButtonWord, paymentAmount, paymentUnreadable, soldOutMenus, redBadgeSeen, meanConf, normalizedLength, lineCount, passes, noText, lowText, ocrUnsupported: false, errorNote: '' };
}

async function analyzePhoto(photo) {
  state.photo = photo;
  const myId = ++state.analyzeId;
  stopSpeak();
  showView('analyzing');
  const firstNote = $('first-run-note');
  if (firstNote) firstNote.hidden = state.ocrReady;
  setProgress(0, '사진을 준비하고 있어요…');

  const finish = (result) => {
    if (myId !== state.analyzeId) return;
    state.result = result;
    renderResult();
    showView('result');
    if (location.hash !== '#/result') location.hash = '#/result';
    if (state.settings.autoRead) speak(spokenSummary(resultText(result)));
  };

  if (!isOcrSupported()) {
    finish({ ...buildResult({ text: '', tokens: [], confidence: 0 }), ocrUnsupported: true, errorNote: '이 브라우저는 글자 읽기(OCR)를 지원하지 않아요. 사진 올리기와 단어 사전은 그대로 쓸 수 있어요.' });
    return;
  }

  try {
    const ocr = await recognizeImage(photo.blob, (m) => {
      if (myId !== state.analyzeId) return;
      const p = Math.max(0, Math.min(1, Number(m && m.progress) || 0));
      if (m && m.status === 'recognizing text') {
        if (firstNote) firstNote.hidden = true;
        setProgress(30 + p * 70, `글자를 읽고 있어요… ${Math.round(p * 100)}%`);
      } else {
        if (firstNote) firstNote.hidden = false;
        setProgress(p * 30, `처음 한 번만 글자 읽기 엔진을 내려받고 있어요… ${Math.round(p * 30)}%`);
      }
    });
    state.ocrReady = true;
    finish(buildResult(ocr));
  } catch {
    finish({ ...buildResult({ text: '', tokens: [], confidence: 0 }), errorNote: '글자 읽기 엔진을 불러오지 못했어요. 인터넷 연결을 확인한 뒤 다시 찍어 보세요. 사진 올리기와 단어 사전은 그대로 쓸 수 있어요.' });
  }
}

async function takePhoto() {
  const video = $('camera-video');
  if (!video || !video.videoWidth) return;
  // video.width/height are 0 (no width/height attributes); processBitmap prefers videoWidth/videoHeight.
  try {
    setCameraStatus('');
    const shot = await processBitmap(video, CAPTURE_MAX_SIDE, 0.9);
    stopCamera();
    await analyzePhoto(shot);
  } catch {
    setCameraStatus('사진을 찍지 못했어요. 다시 한 번 찍어 주세요.');
  }
}

async function handleFile(file) {
  if (!file) return;
  if (!/^image\//.test(file.type || '')) {
    setCameraStatus('사진 파일만 올릴 수 있어요.');
    return;
  }
  try {
    setCameraStatus('');
    const processed = await fileToProcessed(file);
    await analyzePhoto(processed);
  } catch (err) {
    const msg = err && err.message === 'too-big'
      ? '사진이 너무 커요(40MB 이하). 다른 사진을 골라 주세요.'
      : '사진을 읽지 못했어요. 다른 사진으로 다시 해 주세요.';
    setCameraStatus(msg);
    if (state.view !== 'capture') {
      alert(msg);
      navigate('#/capture');
    }
  }
}

// ---------- result rendering ----------

function resultText(result) {
  if (!result) return '';
  if (result.noText) return '글자를 못 읽었어요. 화면을 가까이 밝게 다시 찍어 보세요. 아래에서 버튼 이름을 직접 적어 찾을 수도 있어요.';
  const base = spokenSummary(result.stage);
  const extra = [];
  if (result.cart) {
    const cta = result.payButtonWord || '결제하기';
    const detail = result.cart.text ? ` ${result.cart.text}.` : '';
    extra.push(`장바구니에 담은 내용을 확인한 뒤 ${cta}를 누르세요.${detail}`.trim());
  }
  if (result.paymentAmount) extra.push(`결제 금액은 ${result.paymentAmount}이에요.`);
  else if (result.paymentUnreadable) extra.push(AMOUNT_UNREADABLE);
  if (soldOutWarningAllowed(result.stage && result.stage.stageId)) {
    for (const s of result.soldOutMenus || []) extra.push(soldOutWarning(s.name));
  }
  return [base, ...extra].join(' ').replace(/\s+/g, ' ').trim();
}

const ACTION_LABEL = { press: '누르기', avoid: '누르지 마세요', neutral: '알아 두세요' };
const CONF_LABEL = { high: '높음', medium: '보통', low: '낮음' };

function renderMatchCard(m) {
  const item = dictItem(m.id);
  const li = el('li');
  const body = el('div', 'btn-body');
  const heading = el('p', 'ocr-text');
  let shown = m.matched || (item && item.label) || m.id;
  // OCR text is normalized to lowercase; show an all-caps label (HOT · ICE · QR ...) as written on screen.
  if (item && item.label && shown && /^[A-Z0-9 .]+$/.test(item.label) && normalizeOcr(shown) === normalizeOcr(item.label)) shown = item.label;
  heading.append(document.createTextNode(`“${shown}”`));
  // A sold-out menu card flips to avoid + sold-out guidance (no "누르기/담겨요" contradiction).
  const pres = matchCardPresentation(m, item, state.result ? state.result.soldOutMenus : []);
  const action = pres.action;
  if (item && item.label && item.label !== shown) heading.append(el('span', 'ocr-meta neutral', item.label));
  body.append(heading);
  if (item) {
    body.append(el('span', `ocr-meta ${action}`, ACTION_LABEL[action] || ''));
    if (m.price) body.append(el('p', 'price', `가격: ${m.price}`));
    // v0.2.6: total payment amount on the total card (or the honest "could not read" line).
    if (m.id === 'order-total' && state.result) {
      if (state.result.paymentAmount) body.append(el('p', 'price', `결제 금액: ${state.result.paymentAmount}`));
      else if (state.result.paymentUnreadable) body.append(el('p', 'price', AMOUNT_UNREADABLE));
    }
    // Show the button that is actually on screen (결제하기 vs 주문하기) instead of assuming one.
    let meaning = pres.meaning;
    if (m.id === 'cart' && state.result && state.result.payButtonWord) {
      meaning = meaning.replace('"결제하기" 또는 "주문하기"', `"${state.result.payButtonWord}"`);
    }
    body.append(el('p', pres.soldOut ? 'warning' : 'meaning', meaning));
    body.append(el('p', 'effect', `누르면: ${pres.effect}`));
    if (pres.tip) body.append(el('p', 'tip', `팁: ${pres.tip}`));
    const sb = speakButton(`${item.label}. ${m.price ? '가격 ' + m.price + '. ' : ''}${meaning} ${pres.effect}${pres.tip ? ' ' + pres.tip : ''}`);
    if (sb) li.append(body, sb); else li.append(body);
  } else {
    const sb = speakButton(shown);
    if (sb) li.append(body, sb); else li.append(body);
  }
  return li;
}

function renderResult() {
  const r = state.result;
  if (!r) return;
  const st = r.stage;
  const stageTitle = $('stage-title');
  const stageGuidance = $('stage-guidance');
  const steps = $('no-text-steps');
  const meta = $('stage-meta');
  if (r.noText) {
    stageTitle.textContent = r.ocrUnsupported || r.errorNote ? '지금은 화면을 읽을 수 없어요' : '글자를 못 읽었어요';
    stageGuidance.textContent = r.errorNote || '화면을 가까이·밝게 다시 찍어 보세요. 아래에서 버튼 이름을 직접 적어 찾을 수도 있어요.';
    if (steps) steps.hidden = Boolean(r.errorNote);
    meta.textContent = r.errorNote ? '' : `읽은 글자가 너무 적거나 흐려요. 글자 신뢰도 ${r.meanConf}%`;
  } else {
    stageTitle.textContent = st.title;
    stageGuidance.textContent = st.guidance;
    if (steps) steps.hidden = true;
    meta.textContent = `읽은 글자 ${r.normalizedLength}자 · 글자 신뢰도 ${r.meanConf}% · 단계 확신도 ${CONF_LABEL[st.confidence] || st.confidence}`;
  }
  const cartSummary = $('cart-summary');
  if (cartSummary) {
    if (!r.noText && r.cart) {
      const cta = r.payButtonWord || '결제하기';
      const detail = r.cart.text ? `(${r.cart.text})` : '';
      cartSummary.textContent = `장바구니에 담은 내용${detail}을 확인한 뒤 "${cta}"를 누르세요.`;
      cartSummary.hidden = false;
    } else {
      cartSummary.textContent = '';
      cartSummary.hidden = true;
    }
  }

  // v0.2.6: payment amount line and sold-out menu warnings (synthetic fixture verified).
  const payLine = r.paymentAmount ? `결제 금액: ${r.paymentAmount}` : (r.paymentUnreadable ? AMOUNT_UNREADABLE : '');
  const paySummary = $('payment-summary');
  if (paySummary) {
    paySummary.textContent = payLine;
    paySummary.hidden = !payLine || r.noText;
  }
  // 품절 warnings only on menu/cart screens — never fabricated on payment/points screens.
  const soldAllowed = soldOutWarningAllowed(st.stageId);
  const soldWarnings = soldAllowed ? (r.soldOutMenus || []).map((s) => soldOutWarning(s.name)) : [];
  const soldNames = soldAllowed ? (r.soldOutMenus || []).map((s) => s.name).filter(Boolean) : [];

  // ② 지금 하실 일
  const nowList = $('now-list');
  nowList.textContent = '';
  let pressNow = st.pressNow && st.pressNow.length ? st.pressNow.slice() : ['화면을 다시 찍어 보세요'];
  if (soldNames.length) {
    // Sold-out menus are removed from "지금 할 일" and warned about instead.
    const kept = pressNow.filter((t) => !soldNames.some((n) => String(t).includes(n)));
    pressNow = kept.length ? kept : ['품절되지 않은 다른 메뉴를 고르세요'];
  }
  pressNow.forEach((text, idx) => {
    const li = el('li');
    if (idx === 0) li.append(el('span', 'badge-now', '지금 이걸'));
    else li.append(el('span', 'num', String(idx + 1)));
    li.append(el('span', 'now-text', text));
    const nowSb = speakButton(text);
    if (nowSb) li.append(nowSb);
    nowList.append(li);
  });
  if (payLine && !r.noText) {
    const li = el('li', 'now-amount');
    li.append(el('span', 'badge-now', '금액'), el('span', 'now-text', payLine));
    nowList.append(li);
  }
  const avoidBox = $('now-avoid');
  avoidBox.textContent = '';
  if (r.noText) {
    avoidBox.hidden = true;
  } else {
    // Stage-rule cautions only appear when that exact term is really in the OCR text (no fabricated "품절").
    const avoid = visibleStageAvoids(st.avoid || [], r.text);
    for (const m of r.matches) {
      const it = dictItem(m.id);
      if (m.id === 'sold-out' && !soldAllowed) continue;
      if (it && it.action === 'avoid' && visibleStageAvoids([it.label], r.text).length && !avoid.some((a) => a.includes(it.label))) avoid.push(it.label);
    }
    const front = [...soldWarnings];
    if (st.redBadgeNotice) front.push(RED_BADGE_WARNING);
    const unique = [...new Set([...front, ...avoid])];
    if (!unique.length) {
      avoidBox.hidden = true;
    } else {
      avoidBox.hidden = false;
      avoidBox.append(el('strong', '', '누르지 마세요'));
      const ul = el('ul');
      for (const a of unique) ul.append(el('li', '', a));
      avoidBox.append(ul);
    }
  }

  // ③ 화면에 보이는 버튼들
  const list = $('button-list');
  list.textContent = '';
  for (const m of r.primary) list.append(renderMatchCard(m));
  // v0.2.6: the total card is always shown when the amount (or its unreadable notice) is known.
  if (payLine && !r.noText && !r.primary.some((m) => m.id === 'order-total')) {
    const li = el('li');
    const body = el('div', 'btn-body');
    body.append(el('p', 'ocr-text', '“총 결제금액”'), el('p', 'price', payLine));
    li.append(body);
    list.append(li);
  }
  if ($('no-buttons')) $('no-buttons').hidden = r.primary.length > 0 || Boolean(payLine && !r.noText);
  const blurryList = $('blurry-list');
  blurryList.textContent = '';
  for (const m of r.blurry) blurryList.append(renderMatchCard(m));
  const blurryDetails = $('blurry-details');
  blurryDetails.hidden = r.blurry.length === 0;
  blurryDetails.open = false;
  blurryDetails.querySelector('summary').textContent = `흐릿하게 읽힌 항목 더 보기 (${r.blurry.length}개)`;

  // ④ 조심하세요
  const warnList = $('warn-list');
  warnList.textContent = '';
  const warnFront = [];
  if (!r.noText) {
    for (const w of soldWarnings) warnFront.push(w);
    if (st.redBadgeNotice) warnFront.push(RED_BADGE_WARNING);
  }
  const warns = [...warnFront, '주민번호·카드번호·비밀번호가 보이면 찍지 말고 직원에게 물어보세요.', '“카드 등록”·“자동 결제”는 직원에게 물어보세요.']; 
  if (!r.noText) {
    for (const m of r.matches) {
      const it = dictItem(m.id);
      if (it && it.action === 'avoid') warns.push(`“${it.label}”은(는) 누르지 마세요. ${it.tip || it.meaning}`);
    }
  }
  warns.push('안내는 참고용이에요. 최종 내용은 키오스크 화면과 직원에게 확인하세요.');
  for (const w of [...new Set(warns)]) warnList.append(el('li', '', w));

  // ⑤ 다음에 할 일
  const guide = $('next-guide');
  guide.hidden = true;
  guide.textContent = '';
  const ttsUi = ttsUiState(ttsSupported);
  const ttsBar = $('tts-bar');
  if (ttsBar) ttsBar.hidden = ttsUi.barHidden;
  if ($('tts-unsupported')) $('tts-unsupported').hidden = !ttsUi.hintVisible;
  if ($('tts-slow')) $('tts-slow').checked = state.settings.slow;
  if ($('tts-auto')) $('tts-auto').checked = state.settings.autoRead;
  const direct = $('direct-search');
  if (direct) direct.open = false;
  const directResults = $('direct-results');
  if (directResults) directResults.textContent = '';
  if ($('direct-input')) $('direct-input').value = '';
  refreshAiCard();
  resetAiResult();
}

function showNextGuide() {
  if (!state.result) return;
  const guide = $('next-guide');
  guide.textContent = '';
  guide.hidden = false;
  const nx = state.result.noText ? null : nextStage(state.result.stage.stageId, state.rules);
  if (!nx) {
    const text = state.result.noText
      ? '화면을 다시 찍어 보거나, 아래 “직접 버튼 이름 입력”에서 버튼 이름을 찾아보세요.'
      : '이 화면이 마지막 단계예요. 주문번호·영수증·카드·신분증을 꼭 챙기고, 모르면 직원에게 물어보세요.';
    guide.append(el('p', '', text));
    speak(text);
    return;
  }
  guide.append(el('p', '', '다음 화면은 이래요:'), el('strong', '', nx.title), el('p', '', nx.guidance));
  if (nx.pressNow && nx.pressNow.length) {
    const ul = el('ul');
    for (const p of nx.pressNow) ul.append(el('li', '', p));
    guide.append(ul);
  }
  speak(`다음 화면은 ${nx.title}. ${nx.guidance}`);
  guide.scrollIntoView({ block: 'nearest' });
}

function runDirectSearch() {
  const input = $('direct-input');
  const out = $('direct-results');
  const query = (input && input.value || '').trim();
  const results = [];
  if (query && state.dict) {
    const m = matchDictionary(query, state.dict, { topN: 6, minScore: 0.5 });
    for (const hit of m) {
      const it = dictItem(hit.id);
      if (it && !results.some((x) => x.id === it.id)) results.push({ ...it, score: hit.score, matched: hit.matched });
    }
    const nq = normalizeOcr(query).replace(/\s+/g, '');
    for (const it of state.dict.items) {
      if (results.some((x) => x.id === it.id)) continue;
      const hay = normalizeOcr([it.label, ...it.aliases, it.meaning].join(' ')).replace(/\s+/g, '');
      if (nq && hay.includes(nq)) results.push({ ...it, score: 0.5, matched: it.label });
    }
  }
  out.textContent = '';
  if (!query) {
    out.append(el('li', '', '버튼 이름을 적고 “찾기”를 눌러 주세요.'));
    return;
  }
  if (!results.length) {
    out.append(el('li', '', '사전에서 찾지 못했어요. “단어 사전에서 찾기”로 직접 찾아보거나 직원에게 물어보세요.'));
    return;
  }
  results.slice(0, 6).forEach((item, idx) => {
    const li = el('li', 'direct-item');
    const body = el('div', 'btn-body');
    body.append(el('p', 'ocr-text', `“${item.label}”`), el('p', 'meaning', item.meaning), el('p', 'effect', `누르면: ${item.effect}`));
    if (item.tip) body.append(el('p', 'tip', `팁: ${item.tip}`));
    const directSb = speakButton(`${item.label}. ${item.meaning} ${item.effect}`);
    if (directSb) li.append(body, directSb); else li.append(body);
    out.append(li);
    if (idx === 0) speak(`${item.label}. ${item.meaning} ${item.effect}`);
  });
}

import { resetAiResult, refreshAiCard } from './app-part3.js?v=0.2.9';
export { compressToJpeg, loadImageElement, canvasToJpeg, processBitmap, fileToProcessed, setProgress, buildResult, analyzePhoto, takePhoto, handleFile, resultText, ACTION_LABEL, CONF_LABEL, renderMatchCard, renderResult, showNextGuide, runDirectSearch };
