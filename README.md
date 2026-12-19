# 카메라로 키오스크 화면 읽어 주는 도우미 · 키오스크 렌즈 (`kiosk-lens`)

어르신이 매장·병원·민원실·역 키오스크 앞에서 **폰 카메라로 화면을 찍으면**, 브라우저 안에서 글자를 읽어(OCR) **“이 버튼은 무슨 뜻이에요” + “지금은 이걸 누르세요”**를 큰 글씨와 음성(TTS)으로 알려 주는 정적 PWA입니다. **AI 키가 없어도 기본 동작**하고, 내 AI 키(BYOK)를 넣으면 Vision AI가 사진을 보고 더 자세히 안내합니다. 한국어 전용.

- 라이브: https://jjoljjol.github.io/kiosk-lens/
- 집에서 미리 연습하기(짝꿍 앱): https://jjoljjol.github.io/kiosk-practice/
- 브랜드: AIorSI · 버전 0.2.3 (MVP · Phase 1.5)
- 서버 없음 · 정적 GitHub Pages · 빌드 없음

## 두 단계 분석 구조

| 단계 | 이름 | 동작 | 네트워크 |
|---|---|---|---|
| **L1** | 기본 모드 | `tesseract.js@6.0.1` (Apache-2.0, `kor+eng`) 로컬 OCR → 사전 매칭 → 단계 판정 → 큰 글씨·TTS 안내 | **분석 호출 0 · 오프라인 동작.** 엔진 자산은 첫 촬영 때 같은 출처(`vendor/ocr/`)에서 1회 내려받아 Service Worker 캐시 |
| **L2** | 고급 모드 (BYOK, 선택) | 사용자가 키를 넣고 `🤖 AI에게 자세히 묻기` → 전송 확인 → 축소(긴 변 1024px JPEG q0.8) 사진 1장을 선택한 제공사로 1회 전송 → JSON 강제 응답을 카드로 표시 | 사용자가 버튼을 누를 때만 · 선택한 제공사 도메인 1곳 · 중개 서버 없음 |

L2 제공사(어댑터 3종, `vision.js`):

- **Google Gemini** — `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` (`x-goog-api-key` 헤더, `inline_data`), 기본 모델 `gemini-3.5-flash-lite`
- **OpenAI** — `https://api.openai.com/v1/chat/completions` (`Authorization: Bearer`, `image_url` data URI, `response_format: json_object`), 기본 모델 `gpt-6-luna`
- **OpenRouter** — `https://openrouter.ai/api/v1/chat/completions` (OpenAI 호환), 기본 모델 `google/gemini-3.5-flash-lite`

기본 모델 ID는 2026-12-19에 제공사 문서(ai.google.dev Gemini 모델 문서, developers.openai.com 모델 문서, openrouter.ai `/api/v1/models`)에서 확인해 `app-core.js` 상수로 고정했고, 설정 화면에서 바꿀 수 있습니다. 응답 파싱 실패 시 1회 재시도 → 그래도 실패하면 원문만 표시하고 **L1 안내는 유지**합니다. 타임아웃 15초 · 취소 버튼 지원. 키는 코드·로그·결과에 남기지 않으며 이 기기 `localStorage`에만 저장합니다.

## 화면 흐름

1. **홈** — 큰 버튼 4개(`카메라로 찍어서 물어보기` / `사진 올리기` / `키오스크 단어 사전` / `AI 키 설정(고급)`) + 상단 고지 배너 + `집에서 미리 연습하기 →` 링크. 하단에 숨김 광고 자리 1개.
2. **촬영(`#/capture`)** — 후면 카메라(`getUserMedia`, `facingMode: environment`) 실시간 미리보기 + 가이드 프레임 + 찍기 버튼. 권한 거부·미지원·카메라 없음이면 사진 올리기로 자연 폴백 안내. `<input type="file" accept="image/*" capture="environment">` + 드래그&드롭. 촬영·업로드 즉시 캔버스로 긴 변 최대 1600px 축소 + 대비 자동 강화(2%~98% 휘도 스트레치). 광고 0.
3. **분석 중** — 진행률 막대, 첫 1회만 엔진을 내려받는다는 안내. 광고 0.
4. **결과(`#/result`)** — ① 지금 이 화면은? ② 지금 하실 일(가장 큰 카드 + 노란/검정 `지금 이걸` 배지 + 누르지 마세요) ③ 화면에 보이는 버튼들(읽힌 글자 → 쉬운 뜻 → 누르면 일어나는 일 → 팁, 흐릿한 항목은 접힘) ④ 조심하세요 ⑤ `다음엔 뭘 눌러요?` / `다시 찍기` / `단어 사전에서 찾기` / `직접 버튼 이름 입력` 폴백 + 선택적 AI 카드. 글자를 못 읽으면 3갈래 폴백 안내. 사진 미보관. 광고 0.
5. **단어 사전(`#/dictionary`, `dictionary.html` 리디렉트)** — 카테고리 7종 칩 + 검색 + 항목별 뜻·효과·팁·🔊. 하단에 숨김 광고 자리 1개.
6. **설정(`#/settings`, `settings.html` 리디렉트)** — 제공사 선택, API 키(마스킹 표시 · 저장 · 삭제), 모델 이름, 음성·화면 설정. 공용 기기 안내.

## 데이터

- `data/kiosk-dictionary.json`(94개: 주문 시작·메뉴·결제·적립) + `data/kiosk-dictionary-extra.json`(66개: 발권·신분증·공통UI) — 합쳐서 **160개 항목**, 카테고리 7종(`주문 시작 · 메뉴·옵션 · 결제 · 적립·할인 · 발권·수납 · 신분증 · 공통UI`). 앱은 시작 때 두 파일을 합쳐 160개로 씁니다.
  스키마 `{ id, category, label, aliases[], meaning, effect, tip, action: 'press'|'avoid'|'neutral', stageHints[] }`.
  `kiosk-practice/kiosk-terms.js`의 42개 항목은 **같은 id·같은 대표 표기·같은 말투(~해요체)**로 옮기고 대표 항목을 더해 160개로 늘렸습니다.
- `data/stage-rules.json` — 단계 15종: `start_touch`, `store_type`, `menu_select`, `option_basic`, `option_extra`, `cart_confirm`, `point_confirm`, `pay_method`, `card_receipt`, `done_receipt`, `hospital_checkin`, `hospital_pay`, `civil_doc`, `ticket`, `unknown`(폴백). 각 단계에 `title · guidance · pressNow[] · avoid[] · keywords[] · next`.
- 데이터 검증은 `dictValidate`·`stageValidate`(`tests/app-core.test.js`)가 합니다.

## 엔진 (DOM 없는 순수 함수 · `node --test`)

| 파일 | 역할 |
|---|---|
| `app-core.js` | `normalizeOcr`(0↔O, 1/l/I, rn↔m, 전각, 자모 합성), `matchDictionary`(부분 문자열 + 자모 편집거리 + OCR 단어 신뢰도 가중, 상위 N), `detectStage`/`nextStage`/`fallbackStage`, `buildVisionPrompt`, `buildVisionRequest`(3개 제공사), `extractVisionText`, `parseVisionResponse`, `dictValidate`, `stageValidate`, `fitSize`, `maskKey`, `spokenSummary` |
| `vision.js` | BYOK 어댑터 `askVision({ provider, apiKey, model, imageBase64, mime, fetchImpl, signal, timeoutMs })` — fetch 주입식, 15초 타임아웃, 취소, JSON 실패 1회 재시도 |
| `ocr.js` | Tesseract 래퍼 — 첫 사용 시 지연 로딩(`import('./vendor/ocr/tesseract.esm.min.js')`), `createWorker('kor+eng', OEM.LSTM_ONLY, { workerPath, corePath, langPath, workerBlobURL:false, gzip:true })`, 결과 단어·신뢰도 평탄화 |
| `app.js` | 상태·라우팅·카메라·TTS·설정 적용·데이터 로드(시작점, `app-part3.js`를 불러 시작) |
| `app-part2.js` | 캔버스 축소·대비 강화, OCR 분석 흐름, 결과 카드 렌더링, 직접 검색. `compressToJpeg(bitmap, maxSide=1024, q=0.8)` 포함 |
| `app-part3.js` | BYOK AI 전송·결과 카드, 단어 사전 화면, 설정 화면, 이벤트 연결, 시작(`startApp`) |

## `vendor/ocr/` (자체 호스팅 고정 · CDN 없음)

| 파일 | 출처 | 버전 |
|---|---|---|
| `tesseract.esm.min.js`, `worker.min.js` | tesseract.js | 6.0.1 |
| `tesseract-core-simd-lstm.wasm.js`, `tesseract-core-lstm.wasm.js` | tesseract.js-core | 6.1.2 |
| `kor.traineddata.gz` (~1.1MB), `eng.traineddata.gz` (~2.0MB) | tessdata_fast | 2026-12-19 스냅샷 |

라이선스 고지 `THIRD-PARTY-NOTICES.md`, 해시 `SHA256SUMS`(CI에서 검증). 합계 약 11MB.

## 접근성

- 기본 글자 크기 20px, 상단 고정 3단계(보통 20px · 크게 23px · 아주 크게 27px)
- 고대비(검정 바탕 · 노란 글씨) 토글, `prefers-reduced-motion` 존중
- 터치 대상 56px 이상, 한 화면 한 동작, `지금 이걸` 배지(노랑/검정)
- TTS: `speechSynthesis` ko-KR, 기본 속도 0.9 · 느리게 0.75 토글 · 자동 읽기 끄기 · 읽기 멈춤 · 다시 듣기 · 항목별 🔊 · 미지원 브라우저는 버튼 숨김 + 안내

## 프라이버시

- 사진은 서버 저장 0 · 브라우저 메모리에서만 처리하고 결과 화면을 벗어나면 참조 해제. `localStorage`에 사진을 저장하지 않음.
- L1은 분석 네트워크 호출 0. 앱 로직(`app-core.js`, `ocr.js`, `app.js`, `app-part2.js`, `app-part3.js`)에서 바깥으로 나가는 요청은 없다(같은 출처 JSON 3개 제외). `tests/no-network.test.js`로 강제.
- L2는 사용자가 키를 넣고 버튼을 누를 때만 선택한 제공사 도메인 1곳으로 1회 전송.
- 자세한 내용: [privacy.html](./privacy.html) · [terms.html](./terms.html)

## 광고

홈 하단·단어 사전 하단에만 `hidden` placeholder 2개. 촬영·분석·결과·설정 화면에는 광고 0.

## 실행 · 테스트

```bash
python3 -m http.server 8080     # http://localhost:8080/
node --test                     # 단위 테스트
```

## 캐시 버스팅 · Service Worker (v0.2.3)

- 정적 자산 버전 쿼리 `?v=0.2.3`: 모든 HTML의 `styles.css`, `index.html`의 `app.js`, ES 모듈 상호 import(`app-core.js`·`app-part2.js`·`app-part3.js`·`vision.js`·`ocr.js`), 같은 출처 데이터 `fetch('./data/*.json')`에 붙입니다. 버전을 올릴 때는 버전 문자열을 함께 바꿉니다.
- `sw.js` 캐시 이름 `aiorsi-kiosk-lens-v0.2.3`, `install`에서 `self.skipWaiting()`, `activate`에서 구버전 캐시 전부 삭제 + `self.clients.claim()`. 앱을 등록할 때 `updateViaCache: 'none'`으로 `sw.js` 갱신 확인이 HTTP 캐시에 막히지 않게 합니다.
- 요청 전략: 앱 셸(HTML·CSS·JS·JSON·매니페스트·아이콘)은 **network-first**(`cache: 'no-cache'`로 재검증, 오프라인일 때만 캐시 폴백 · 내비게이션은 `index.html` 폴백), 대용량 고정 자산 `vendor/ocr/`만 **cache-first**. `vendor/ocr/tesseract.esm.min.js`의 지연 import는 고정 자산이라 쿼리를 붙이지 않습니다.

## 테스트 구성 (`tests/`)

- `app-core.test.js` — 사전 150+·`dictValidate`, 대표 20케이스+ 매칭, OCR 오인식, 신뢰도 가중, 단계 14종+폴백, `parseVisionResponse` 4케이스, `buildVisionRequest` 3개 제공사 골든, 헬퍼
- `vision.test.js` — fetch 주입식 어댑터(성공·재시도·실패·타임아웃·취소·키 비노출)
- `ocr.test.js` — Tesseract 설정·자산 해시·단어 평탄화
- `no-network.test.js` — L1 fetch/XHR 부재, L2 도메인 제한, 광고 자리, 프라이버시 문구, PWA 자산, 실명·개인정보 부재
- `cache-bust.test.js` — 모든 HTML·모듈 import·데이터 fetch의 `?v=0.2.3`, 버전 일치, `sw.js` precache/skipWaiting/clients.claim/구캐시 삭제, 샌드박스에서 network-first·오프라인 폴백·vendor cache-first·교차 출처 미개입 검증

## 라이선스

MIT · [LICENSE](./LICENSE). 제3자 고지는 `vendor/ocr/THIRD-PARTY-NOTICES.md`.
