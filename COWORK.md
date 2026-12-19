# COWORK.md — kiosk-lens 작업 규약 (허브 포인터)

> **이 파일은 규약이 아니다. 허브를 가리키는 포인터다.**
> 규칙 원본은 중앙 허브 `jjoljjol/jjoljjol-agent-cowork`의 [`ORCHESTRATION.md`](https://github.com/jjoljjol/jjoljjol-agent-cowork/blob/main/ORCHESTRATION.md) 하나뿐이다. 이 파일에 규칙을 복사하지 않는다.

| 항목 | 값 |
|---|---|
| 규약 원본 | https://github.com/jjoljjol/jjoljjol-agent-cowork/blob/main/ORCHESTRATION.md |
| 태스크 보드 | https://github.com/jjoljjol/jjoljjol-agent-cowork/issues/20 |
| 이 레포 | `jjoljjol/kiosk-lens` (public) · 기본 브랜치 `main` |
| 앱 ID | `kiosk-lens` |
| 갱신 | 2026-12-19 |

## 이 레포에서 일하는 방법 (요약)

1. 이슈는 허브에서 만든다. 이 레포에는 이슈 보드를 만들지 않는다.
2. 브랜치: Freebuff 코딩 에이전트는 `freebuff/<task-slug>`. `main` 직접 push 금지.
3. PR은 `templates/PULL_REQUEST_TEMPLATE.md` 규격 + `HANDOFF.md`를 따른다. 작성자는 머지하지 않는다.
4. 비밀값·개인정보는 어디에도 쓰지 않는다.
5. 상태의 진실은 허브 이슈의 마지막 코멘트다.

## 이 레포 고유 사실 (규약 아님 — 환경 정보)

- 정적 웹앱: 순수 HTML/CSS/JS(ES modules), 빌드 없음, GitHub Pages
- 라이브 URL: https://jjoljjol.github.io/kiosk-lens/
- 단위 테스트: `node --test`
- 브랜드: `AIorSI`
- 형제 앱: `kiosk-practice` (집에서 연습) — https://jjoljjol.github.io/kiosk-practice/
- 개인정보처리방침 / 이용약관: https://jjoljjol.github.io/kiosk-lens/privacy.html · https://jjoljjol.github.io/kiosk-lens/terms.html
