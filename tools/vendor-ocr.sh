#!/usr/bin/env bash
# kiosk-lens L1 OCR 자산을 고정 버전 소스에서 내려받아 vendor/ocr/ 에 둔다.
# 버전은 바꾸지 않는다. 바꿀 때는 아래 상수와 vendor/ocr/SHA256SUMS·THIRD-PARTY-NOTICES.md 를 함께 갱신한다.
# 사용: bash tools/vendor-ocr.sh
set -euo pipefail
cd "$(dirname "$0")/.."

DEST="vendor/ocr"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

TESSERACT_JS_TGZ="https://registry.npmjs.org/tesseract.js/-/tesseract.js-6.0.1.tgz"
TESSERACT_CORE_TGZ="https://registry.npmjs.org/tesseract.js-core/-/tesseract.js-core-6.1.2.tgz"
TESSDATA_FAST_COMMIT="87416418657359cb625c412a48b6e1d6d41c29bd"
TESSDATA_FAST_RAW="https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/${TESSDATA_FAST_COMMIT}"

fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }

mkdir -p "$DEST" "$TMP/tj" "$TMP/tc"

fetch "$TESSERACT_JS_TGZ" "$TMP/tj.tgz"
tar -xzf "$TMP/tj.tgz" -C "$TMP/tj"
fetch "$TESSERACT_CORE_TGZ" "$TMP/tc.tgz"
tar -xzf "$TMP/tc.tgz" -C "$TMP/tc"

cp "$TMP/tj/package/dist/tesseract.esm.min.js" "$DEST/tesseract.esm.min.js"
cp "$TMP/tj/package/dist/worker.min.js" "$DEST/worker.min.js"
cp "$TMP/tc/package/tesseract-core-simd-lstm.wasm.js" "$DEST/tesseract-core-simd-lstm.wasm.js"
cp "$TMP/tc/package/tesseract-core-lstm.wasm.js" "$DEST/tesseract-core-lstm.wasm.js"

for lang in kor eng; do
  fetch "${TESSDATA_FAST_RAW}/${lang}.traineddata" "$TMP/${lang}.traineddata"
  gzip -9 -n -c "$TMP/${lang}.traineddata" > "$DEST/${lang}.traineddata.gz"
done

for extra in SHA256SUMS THIRD-PARTY-NOTICES.md; do
  if [ ! -f "$DEST/$extra" ]; then
    echo "missing $DEST/$extra" >&2
    exit 1
  fi
done

(cd "$DEST" && sha256sum -c SHA256SUMS)
