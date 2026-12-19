# 카메라로 키오스크 화면 읽어 주는 도우미

폰 카메라로 키오스크 화면을 찍으면 브라우저 안에서 글자를 읽어(OCR) 버튼의 뜻과 지금 눌러야 할 것을 큰 글씨·음성으로 알려 주는 정적 PWA입니다. AI 키가 없어도 기본으로 동작하고, 내 AI 키를 넣으면 Vision AI가 더 자세히 안내합니다.

- 라이브: https://jjoljjol.github.io/kiosk-lens/
- 브랜드: AIorSI
- 언어: 한국어
- 처리 방식: 서버 없음, 정적 GitHub Pages, 사진과 글자는 브라우저 안에서만 처리
- 형제 앱: [집에서 미리 연습하기 — kiosk-practice](https://jjoljjol.github.io/kiosk-practice/)

## 기능 (설계 기준)

| 기능 | 내용 |
|---|---|
| 카메라·사진 입력 | 키오스크 화면 촬영 또는 사진 올리기 (브라우저 안에서 처리) |
| 브라우저 내 OCR | Tesseract.js 한국어·영어 인식, 서버 전송 없음 |
| 쉬운 안내 | 공통 메뉴 사전·단계 판정 → 큰 글씨·음성(TTS) 안내 |
| 선택 Vision AI(BYOK) | 사용자가 넣은 AI 키로 더 자세한 안내 (기본은 키 없이 동작) |
| 프라이버시 | 촬영·업로드 사진 저장 0, 기본 분석의 네트워크 호출 0 |

> 이 저장소는 Phase 0 공통 스캐폴딩 상태입니다. 앱 기능은 Phase 1.5에서 구현합니다.

## 실행

빌드가 필요 없습니다. 정적 서버로 엽니다.

```bash
python3 -m http.server 8080
# 브라우저에서 http://localhost:8080/ 열기
```

## 테스트

```bash
node --test
```

## 개인정보 · 약관

- 개인정보처리방침: [privacy.html](./privacy.html)
- 이용약관: [terms.html](./terms.html)

모든 처리는 브라우저 안에서 이루어지며 사진·입력값을 서버로 보내지 않습니다.

## 라이선스

MIT · [LICENSE](./LICENSE)
