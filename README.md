# 카메라로 키오스크 화면 읽어 주는 도우미 · 키오스크 렌즈 (`kiosk-lens`)

어르신이 매장·병원·민원실·역 키오스크 앞에서 **폰 카메라로 화면을 찍으면**, 브라우저 안에서 글자를 읽어(OCR) **“이 버튼은 무슨 뜻이에요” + “지금은 이걸 누르세요”**를 큰 글씨와 음성(TTS)으로 알려 주는 정적 PWA입니다. **AI 키가 없어도 기본 동작**하고, 내 AI 키(BYOK)를 넣으면 Vision AI가 사진을 보고 더 자세히 안내합니다. 한국어 전용.

- 라이브: https://jjoljjol.github.io/kiosk-lens/
- 집에서 미리 연습하기(짝꿍 앱): https://jjoljjol.github.io/kiosk-practice/
- 브랜드: AIorSI · 버전 0.2.7 (MVP · Phase 1.5)
- 서버 없음 · 정적 GitHub Pages · 빌드 없음

## 두 단계 분석 구조

| 단계 | 이름 | 동작 | 네트워크 |
|---|---|---|---|
| **L1** | 기본 모드 | `tesseract.js@6.0.1` (Apache-2.0, `kor+eng`) 로컬 OCR → 사전 매칭 → 단계 판정 → 큰 글씨·TTS 안내 | **분석 호출 0 · 오프라인 동작.** 엔진 자산은 첫 촬영 때 같은 출처(`vendor/ocr/`)에서 1회 내려받아 Service Worker 캐시 |
| **L2** | 고급 모드 (BYOK, 선택) | 사용자가 키를 넣고 `🤖 AI에게 자세히 묻기` → 전송 확인 → 축소(긴 변 1024px JPEG q0.8) 사진 1장을 선택한 제공사로 전송(최대 2회, 실패 시 1회 재시도) → JSON 강제 응답을 카드로 표시 | 사용자가 버튼을 누를 때만 · 선택한 제공사 도메인 1곳 · 중개 서버 없음 |

L2 제공사(어댑터 3종, `vision.js`):

- **Google Gemini** — `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` (`x-goog-api-key` 헤더, `inline_data`), 기본 모델 `gemini-3.5-flash-lite`
- **OpenAI** — `https://api.openai.com/v1/chat/completions` (`Authorization: Bearer`, `image_url` data URI, `response_format: json_object`), 기본 모델 `gpt-6-luna`
- **OpenRouter** — `https://openrouter.ai/api/v1/chat/completions` (OpenAI 호환), 기본 모델 `google/gemini-3.5-flash-lite`

기본 모델 ID는 2026-12-19에 제공사 문서(ai.google.dev Gemini 모델 문서, developers.openai.com 모델 문서, openrouter.ai `/api/v1/models`)에서 확인해 `app-core.js` 상수로 고정했고, 설정 화면에서 바꿀 수 있습니다. 응답 파싱 실패 시 1회 재시도 → 그래도 실패하면 원문만 표시하고 **L1 안내는 유지**합니다. 타임아웃 15초 · 취소 버튼 지원. 키는 코드·로그·결과에 남기지 않으며 이 기기 `localStorage`에만 저장합니다.

## 화면 흐름

1. **홈** — 큰 버튼 4개(`카메라로 찍어서 물어보기` / `사진 올리기` / `키오스크 단어 사전` / `AI 키 설정(고급)`) + 상단 고지 배너 + `집에서 미리 연습하기 →` 링크. 하단에 숨김 광고 자리 1개.
2. **촬영(`#/capture`)** — 후면 카메라(`getUserMedia`, `facingMode: environment`) 실시간 미리보기 + 가이드 프레임 + 찍기 버튼. 권한 거부·미지원·카메라 없음이면 사진 올리기로 자연 폴백 안내. `<input type="file" accept="image/*" capture="environment">` + 드래그&드롭. 촬영·업로드 즉시 캔버스로 긴 변 최대 1600px 색상 그대로 축소(메모리 전용)하고, OCR 전처리·다중 패스는 `ocr.js`가 맡습니다. 광고 0.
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
| `ocr.js` | Tesseract 래퍼 — 첫 사용 시 지연 로딩(`import('./vendor/ocr/tesseract.esm.min.js')`), `createWorker('kor+eng', OEM.LSTM_ONLY, { workerPath, corePath, langPath, workerBlobURL:false, gzip:true })`, 전처리(`buildOcrCanvas`: 휘도 + 2~98% 대비 스트레치, 유채색 픽셀은 최소 채널 `min(R,G,B)` + 반전 패스), 다중 패스 OCR(PSM SINGLE_BLOCK → 필요 시 AUTO 레이아웃 패스, bbox 중복 제거 병합), 결과 단어·신뢰도 평탄화 |
| `app.js` | 상태·라우팅·카메라·TTS·설정 적용·데이터 로드(시작점, `app-part3.js`를 불러 시작) |
| `app-part2.js` | 캔버스 축소(색상 유지), OCR 분석 흐름, 결과 카드 렌더링, 직접 검색. `compressToJpeg(bitmap, maxSide=1024, q=0.8)` 포함 |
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
- L2는 사용자가 키를 넣고 버튼을 누를 때만 선택한 제공사 도메인 1곳으로 최대 2회 전송(실패 시 1회 재시도).
- 자세한 내용: [privacy.html](./privacy.html) · [terms.html](./terms.html)

## 광고

홈 하단·단어 사전 하단에만 `hidden` placeholder 2개. 촬영·분석·결과·설정 화면에는 광고 0.

## 실행 · 테스트

```bash
python3 -m http.server 8080     # http://localhost:8080/
node --test                     # 단위 테스트
```

## OCR 전처리 · 다중 패스 (v0.2.5)

- **Tesseract.js v6 기본 PSM은 `SINGLE_BLOCK(6)`**: 화면 전체를 한 덩어리 글자로만 보고 페이지 레이아웃 분석을 건너뛰어, 색색의 헤더·하단 버튼 줄(파란 바 위 흰 `주문하기`, 주황 버튼 위 흰 `결제하기`, 회색 버튼 `취소`)을 아예 읽지 못했습니다. `recognize()` 호출마다 `tessedit_pageseg_mode`를 명시합니다.
- **1차 패스(빠름)**: 휘도 + 2%~98% 대비 스트레치(기존과 같은 모양) 이미지를 `SINGLE_BLOCK`으로 읽습니다. 결과에 `결제·주문·취소·확인·다음·이전·처음·시작·건너뛰기·매장·포장·접수·수납·발급·선택` 같은 동작 낱말이 하나도 없을 때만 2차 패스를 돕니다(속도 저하 최소화).
- **2차 패스(반전 · 채널 대비)**: 유채색 픽셀은 가장 어두운 채널 `min(R,G,B)`로 회색조를 만들고 반전해, 채도 높은 주황/파랑/빨강/노랑 버튼 위 흰 글씨를 **검정 글씨 on 흰 바탕**으로 바꾼 뒤 `AUTO(3)` 레이아웃 모드로 읽습니다. 빨간/파란 가격 글씨도 배경과 대비가 크게 살아납니다.
- **병합**: 두 패스의 줄을 bbox 겹침 비율(50% 이상)으로 맞춰, 1차가 이미 읽은 줄은 버리고 2차에서 새로 찾은 줄(예: `주문하기`, `취소`, `결제하기`)만 더합니다. 그래서 `reviewer_white`(깨끗한 2열 화면)·`kiosk_sample`(`card_receipt`)은 1차 그대로 끝나고, 색 버튼 화면만 2차 패스가 보강합니다.
- **가격 파싱**: OCR이 빨간 가격의 `원`을 `2!`·`7!`·`2` 등으로 잘못 읽어도(`8,9002!`, `4,5007!`, `2,5002`, `2.500원`), 천 단위 쉼표/점 묶음을 가격으로 읽어 메뉴 카드에 붙입니다. 이름 줄과 가격 줄이 따로 떨어진 경우도 순서대로 짝지어 붙입니다.

## 6종 화면 일반화 · 버튼 영역 패스 (v0.2.5)

- **원인**: v0.2.4까지는 1차 패스에 `결제`·`주문`·`선택` 같은 동작 낱말이 **하나라도** 있으면 2차 패스를 건너뛰었습니다. 그래서 헤더(`결제하기`·`옵션 선택`·`포인트 적립`)만 읽힌 03~06 화면에서 컬러 버튼 위 흰 글씨(`신용카드`·`간편결제`·`HOT`·`ICE`·`선택 완료`·`품절`)와 회색 `취소`가 통째로 빠졌고, 흑백 사진은 글자가 적은데도 `단계 확신도 높음`이 떴습니다.
- **버튼 영역 감지(`detectButtonRegions`)**: 원본 컬러 픽셀에서 ① 채도 높은 유색 블록(채널 차이 ≥ 48) ② 중립 회색 버튼 채움(휘도 90~248)을 연결 요소로 찾습니다. 면적 ≥ 0.25%, 가로 ≥ 40px·세로 ≥ 24px, 채움률 ≥ 40%(얇은 테두리·작은 글자 제외), 화면 면적 30%·높이 45% 이하, 큰 것부터 최대 8개.
- **영역 크롭 → 반전 이진화(`binarizeRegionCrop`)**: 각 영역을 잘라 바깥(테두리에서 닿는 배경)은 흰색으로, 버튼 안은 **어두운 글씨 on 흰 바탕**으로 바꿉니다. 유색/어두운 회색 버튼은 흰 글씨→검정, 밝은 회색 버튼은 검정 글씨→검정(픽셀 밝기 분포로 방향 자동 판별). JPEG 링잉이 버튼 테두리에 검은 프레임을 만들지 않도록 가장자리 6px는 흰색으로 덮습니다(`edgeGuard`). 작은 라벨(높이 90px 미만)은 2배, 나머지는 1.25배로 키워 `SINGLE_LINE(7)`로 읽고, bbox를 원본 좌표로 되돌려(`offsetResult`) 기존 bbox 겹침 병합(`mergeOcrResults`)에 더합니다.
- **패스 순서·상한**: ① `SINGLE_BLOCK(6)` → ② 1차가 빈약(정규화 25자 미만 또는 2줄 미만)하고 유색 영역이 있으면 영역 패스를 먼저, 아니면 기존 반전 `AUTO(3)` 패스 → ③ 여전히 빈약하거나 동작 낱말이 없으면 반전 `AUTO(3)`/일반 `AUTO(3)`(영역이 없을 때). 1차가 충분해도 유색/회색 버튼 영역이 감지되면(v0.2.4의 `hasActionWord` 차단을 제거) 영역 패스를 1회 더합니다. **추가 패스는 최대 2회(전체 ≤ 3패스)**. 카드·영수증 안내가 이미 읽힌 `card_receipt` 샘플은 영역 패스를 건너뛰어 기존 결과를 그대로 유지합니다(`readsCardReceipt`).
- **단계 판정·확신도 정직화(`app-core.js`·`stage-rules.json`)**: ① `신용카드`·`간편결제`·`카드 결제`·`카카오페이`·`네이버페이`·`결제 수단`이 보이면(장바구니가 없으면) 헤더 `결제하기`만으로 `cart_confirm`으로 가지 않고 `pay_method`로 판정합니다. ② `HOT`/`ICE`/`사이즈`/`옵션 선택`/`선택 완료`가 보이면 `option_basic`이며, `option_extra` 키워드에서 단독 `옵션`을 빼고 `지금 이걸`에 없는 `건너뛰기`·`아니오`를 강제로 노출하지 않습니다. ③ `point_confirm`의 `pressNow`는 `건너뛰기`만 표시합니다. ④ `품절`은 OCR에 실제로 읽힐 때만 `누르지 마세요` 주의·설명에 뜹니다(없으면 0건). ⑤ 인식 글자 < 25자 또는 카드 ≤ 2장이면 단계 확신도를 **낮음**으로 내립니다(`buildResult`가 `{textLength, cardCount}` 전달).
- **사전 보강**: `HOT`·`ICE`, `사이즈`(큰컵 등), `옵션 선택`, `선택 완료`, `딸기라떼`, `신용카드`·`간편결제`·`카카오페이`·`네이버페이`·`삼성페이`·`페이코`·`결제 수단 선택` 별칭, `취소`의 단계 힌트(option_basic·point_confirm) 추가.

## 결제·품절·포인트 화면 보완 (v0.2.6)

- **빨간 테두리 흰 버튼(`취소`)**: `detectButtonRegions`가 채움 블록 외에 흰/밝은 바탕 + 얇은 빨간 테두리(채움률 < 40%, 테두리 안쪽을 ROI로 크롭) 영역을 `kind:'red-outline'`로 찾습니다. 빨간 글씨/테두리 픽셀을 잉크로 바꾸는 `binarizeRedTextCrop`으로 이진화하고 `SINGLE_LINE(7)`로 읽어 03·05·06의 `취소`를 카드에 올립니다.
- **작은 빨간 배지(`품절`)**: 면적비 0.05% 이상(최소 변 20px, 채움률 ≥ 40%, 종횡비 완화)의 작은 빨간 고채도 블록을 `kind:'badge'`로 탐지합니다. 배지와 같은 행의 회색 메뉴명(`딸기라떼`)을 배지 부분만 지운 행 크롭(`kind:'badge-row'`, `binarizeDarkTextCrop`)으로 함께 읽습니다. `품절`이 읽히면 같은 행의 메뉴명을 짝지어(`extractSoldOutMenus`) ④ 조심하세요 최상단에 `딸기라떼 — 품절된 메뉴예요. 누를 수 없어요. 다른 메뉴를 고르세요.`를, ② 지금 하실 일에서 품절 메뉴 제외·경고를 표시합니다. 빨간 배지가 보였는데 `품절` 글자가 없으면 단계 확신도를 `높음`에서 `보통`으로 내리고 `빨간 배지가 보여요 — 품절 메뉴가 있는지 확인하세요.`를 안내합니다.
- **큰 빨간 결제 금액(`12,400원`)**: 흰 바탕의 빨간 글씨 줄기를 `kind:'red-text'` 영역으로 묶어 같은 빨간 잉크 극성으로 크롭·판독합니다. `extractPaymentAmount`가 `총 결제금액`/`결제 금액`/`합계`/`총액` 줄과 그 아래·옆의 `[\d,]{3,}\s*원`을 찾아 ①(화면 요약)·②(지금 하실 일)·③(`총 결제금액` 카드)에 `결제 금액: 12,400원`을 표시합니다. 라벨은 읽혔는데 금액을 못 읽으면 `금액을 못 읽었어요 — 화면의 총 결제금액을 직접 확인하세요.`를 표시합니다.
- **버튼 크롭 극성 보강**: 채도 픽셀은 가장 어두운 채널 `min(R,G,B)` 기준 밝기로 극성을 판정해 밝은 주황·파랑·노랑 버튼 위 흰 글씨(`간편결제`·`주문하기` 등)가 빠지지 않게 했고, 영역 상한을 14개로 늘려 배지·테두리·금액 영역이 잘리지 않게 했습니다. `총 결제금액`·`결제금액` 별칭을 추가했습니다.
- **`아니오` 문구 제거**: `point` 항목 설명과 `phone-number` 팁에서 화면에 없는 `아니오`를 빼고 `건너뛰기`만 안내합니다(`아니오`는 실제로 OCR에 잡힐 때만 `answer-no`로 매칭).
- **회귀 유지**: 01 카트·02 흑백·`card_receipt` 결과는 그대로이며 `tests/regression-pr8.test.js`에 회귀·신규 테스트를 추가했습니다.

## 카메라·파일 선택·키 저장·외부 스크립트 보완 (v0.2.7)

- **카메라 촬영 실제 해상도**: `processBitmap`이 `videoWidth`/`videoHeight`를 먼저 쓰는 `sourceDimensions()`로 원본 크기를 구합니다. `width`/`height` 속성이 없는 `<video>`에서도 1×1 캔버스가 되지 않습니다.
- **앨범·카메라 입력 분리**: `capture="environment"`는 카메라용 input(`capture-file-input`)에만 둡니다. 홈의 `사진 올리기`(`home-file-input`)와 촬영 화면의 `사진 올리기 (앨범)`(`capture-album-input`)은 `capture` 없이 앨범을 엽니다.
- **AI 전송 횟수 문구 일치**: `vision.js`는 파싱 실패·일부 서버 오류에서 1회 재시도(최대 2회)합니다. 설정 화면·개인정보처리방침 문구를 "최대 2회(실패 시 1회 재시도)"로 맞췄습니다.
- **제공사별 API 키 슬롯**: `kiosk-lens:api-key:gemini`, `:openai`, `:openrouter`로 분리했습니다. 이전 단일 키(`kiosk-lens:api-key`)는 제공사를 알 수 없으므로 옮기지 않고 지운 뒤 설정 화면에서 다시 입력하라고 안내합니다.
- **AdSense 스크립트 제거**: `index.html`의 `adsbygoogle` 스크립트와 `google-adsense-account` 메타를 뺐습니다. 숨김 광고 자리 2개는 남기고, 개인정보처리방침 문구를 사실에 맞게 고쳤습니다.
- **Service Worker**: network-first 앱 셸 + 오프라인 캐시 폴백(`vendor/ocr/`만 cache-first)을 유지하고 캐시를 v0.2.7로 올렸습니다.

## 캐시 버스팅 · Service Worker (v0.2.7)

- 정적 자산 버전 쿼리 `?v=0.2.7`: 모든 HTML의 `styles.css`, `index.html`의 `app.js`, ES 모듈 상호 import(`app-core.js`·`app-part2.js`·`app-part3.js`·`vision.js`·`ocr.js`), 같은 출처 데이터 `fetch('./data/*.json')`에 붙입니다. 버전을 올릴 때는 버전 문자열을 함께 바꿉니다.
- `sw.js` 캐시 이름 `aiorsi-kiosk-lens-v0.2.7`, `install`에서 `self.skipWaiting()`, `activate`에서 구버전 캐시 전부 삭제 + `self.clients.claim()`. 앱을 등록할 때 `updateViaCache: 'none'`으로 `sw.js` 갱신 확인이 HTTP 캐시에 막히지 않게 합니다.
- 요청 전략: 앱 셸(HTML·CSS·JS·JSON·매니페스트·아이콘)은 **network-first**(`cache: 'no-cache'`로 재검증, 오프라인일 때만 캐시 폴백 · 내비게이션은 `index.html` 폴백), 대용량 고정 자산 `vendor/ocr/`만 **cache-first**. `vendor/ocr/tesseract.esm.min.js`의 지연 import는 고정 자산이라 쿼리를 붙이지 않습니다.

## 테스트 구성 (`tests/`)

- `app-core.test.js` — 사전 150+·`dictValidate`, 대표 20케이스+ 매칭, OCR 오인식, 신뢰도 가중, 단계 14종+폴백, `parseVisionResponse` 4케이스, `buildVisionRequest` 3개 제공사 골든, 헬퍼
- `vision.test.js` — fetch 주입식 어댑터(성공·재시도·실패·타임아웃·취소·키 비노출)
- `ocr.test.js` — Tesseract 설정·자산 해시·단어 평탄화
- `no-network.test.js` — L1 fetch/XHR 부재, L2 도메인 제한, 광고 자리, 프라이버시 문구, PWA 자산, 실명·개인정보 부재
- `cache-bust.test.js` — 모든 HTML·모듈 import·데이터 fetch의 `?v=0.2.7`, 버전 일치, `sw.js` precache/skipWaiting/clients.claim/구캐시 삭제, 샌드박스에서 network-first·오프라인 폴백·vendor cache-first·교차 출처 미개입 검증
- `regression-ocr.test.js`·`regression-pr4.test.js` — OCR 매칭 결함 5건, 정적 품절 제거·핵심 카드·`cart_confirm`·가격 추출 회귀
- `regression-pr6.test.js` — 실제 컬러 버튼 화면(파란 헤더 `주문하기`, 주황 `결제하기`, 회색 `취소`, 빨간 가격 4개) OCR 재현 텍스트·전처리(`grayValue`·`stretchLut`·`hasActionWord`)·다중 패스 병합(`mergeOcrResults`)·가격 파싱(`8,9002!` 등) 회귀
- `regression-pr8.test.js` — v0.2.6: 빨간 테두리 `취소` 영역(`red-outline`)·소형 빨간 `품절` 배지(`badge`·`badge-row`)·빨간 금액 `12,400원`(`red-text`·`extractPaymentAmount`)·품절 메뉴 경고 문구·빨간 배지 미판독 확신도 강등·`아니오` 문구 미노출·`취소`/`간편결제`/`현금`/`주문하기` 카드 회귀
- `regression-v027.test.js` — v0.2.7: 비디오 실제 해상도(`sourceDimensions`), 앨범/카메라 input 분리, AI 전송 횟수 문구와 재시도 일치, 제공사별 키 슬롯·이전 키 정리, AdSense 스크립트 부재
- `regression-pr7.test.js` — 6종 화면(01 원본·02 흑백·03 결제·04 옵션·05 진짜 품절·06 적립) 회귀: 영역 감지·반전 이진화·edge shield·bbox 오프셋 병합, 빈약 OCR 확신도 하향, `pay_method` 판정, `option_basic`(건너뛰기·아니오 미노출), 실제 `품절` 탐지, `card_receipt` 샘플 유지, 사전 별칭

## 라이선스

MIT · [LICENSE](./LICENSE). 제3자 고지는 `vendor/ocr/THIRD-PARTY-NOTICES.md`.
