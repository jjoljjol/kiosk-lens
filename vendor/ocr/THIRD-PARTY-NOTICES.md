# Third-party notices — `vendor/ocr/`

This folder contains the OCR engine used by kiosk-lens L1 (on-device text recognition).
Everything is pinned and served from this repository (same origin). No CDN is used.

| File | Package / source | Version | License |
|---|---|---|---|
| `tesseract.esm.min.js` | [tesseract.js](https://github.com/naptha/tesseract.js) (`dist/tesseract.esm.min.js`) | 6.0.1 | Apache-2.0 |
| `worker.min.js` | tesseract.js (`dist/worker.min.js`) | 6.0.1 | Apache-2.0 |
| `tesseract-core-simd-lstm.wasm.js` | [tesseract.js-core](https://github.com/naptha/tesseract.js-core) | 6.1.2 | Apache-2.0 |
| `tesseract-core-lstm.wasm.js` | tesseract.js-core (non-SIMD fallback) | 6.1.2 | Apache-2.0 |
| `kor.traineddata.gz` | [tessdata_fast](https://github.com/tesseract-ocr/tessdata_fast) `kor.traineddata` (gzip) | commit 8741641 (2024-08-01) | Apache-2.0 |
| `eng.traineddata.gz` | tessdata_fast `eng.traineddata` (gzip) | commit 8741641 (2024-08-01) | Apache-2.0 |

- tesseract.js: Copyright (c) 2018 The Tesseract.js Authors — Apache License 2.0.
- tesseract.js-core (Tesseract WASM build): Apache License 2.0; Tesseract itself is Copyright (c) Google LLC, Apache License 2.0.
- tessdata_fast traineddata: derived from tessdata, Apache License 2.0.

License text: https://www.apache.org/licenses/LICENSE-2.0

`SHA256SUMS` lists the SHA-256 hash of every file in this folder (except itself and this notice).
`tools/vendor-ocr.sh` (run by `.github/workflows/vendor-ocr.yml`) downloads the pinned sources, verifies `SHA256SUMS`, and commits the files.
`tests/ocr.test.js` verifies the hashes in CI.
