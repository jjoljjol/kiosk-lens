// Regression tests for v0.2.9 (live pack after v0.2.8: strict 3/6 — 01·04·06 pass).
// Remaining failures fixed: 02 BW menu rows lost when region crops pushed merged text
// over the thin threshold and suppressed the layout pass; 03 payment screen still showed
// an invented 품절 warning; 05 취소 crop line could be blocked by an earlier garbled
// AUTO line, and the 품절 menu card kept "누르기/장바구니에 담겨요" guidance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchDictionary, detectStage, soldOutWarningAllowed, matchCardPresentation,
} from '../app-core.js';
import { shouldRunAutoAfterRegion, binarizeRegionCrop, clearBorderInk } from '../ocr.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const rules = JSON.parse(read('./data/stage-rules.json'));
const dictMain = JSON.parse(read('./data/kiosk-dictionary.json'));
const dictExtra = JSON.parse(read('./data/kiosk-dictionary-extra.json'));
const dict = { ...dictMain, items: [...dictMain.items, ...dictExtra.items] };

test('thin pass 1 always gets the layout pass after region crops (02 BW menu rows)', () => {
  // 02: pass 1 thin, region crops (취소·결제하기) push merged text to 25 chars with an
  // action word — the layout pass that reads menu names/prices must still run.
  assert.equal(shouldRunAutoAfterRegion({ pass1Thin: true, resultThin: false, hasAction: true }), true);
  assert.equal(shouldRunAutoAfterRegion({ pass1Thin: false, resultThin: true, hasAction: true }), true);
  assert.equal(shouldRunAutoAfterRegion({ pass1Thin: false, resultThin: false, hasAction: false }), true);
  // 05: pass 1 readable but action-less, region crops recover 취소·주문하기 — no AUTO junk.
  assert.equal(shouldRunAutoAfterRegion({ pass1Thin: false, resultThin: false, hasAction: true }), false);
});

test('region crops run before the AUTO layout pass when pass 1 is thin or action-less (05 취소)', () => {
  const src = read('./ocr.js');
  const body = src.slice(src.indexOf('export async function recognizeImage'));
  const regionFirst = body.indexOf('runRegionPass(worker, result, regions)');
  const autoCall = body.indexOf('OCR_PSM.auto');
  assert.ok(regionFirst >= 0 && autoCall > regionFirst, 'region pass precedes AUTO in recognizeImage');
  assert.ok(body.includes('shouldRunAutoAfterRegion'), 'AUTO-after-region decision is the tested helper');
});

test('품절 warning is gated to menu/cart screens, never payment/points (03)', () => {
  assert.equal(soldOutWarningAllowed('menu_select'), true);
  assert.equal(soldOutWarningAllowed('cart_confirm'), true);
  assert.equal(soldOutWarningAllowed('unknown'), true);
  assert.equal(soldOutWarningAllowed('pay_method'), false);
  assert.equal(soldOutWarningAllowed('point_confirm'), false);
  assert.equal(soldOutWarningAllowed('card_receipt'), false);

  const pay = matchDictionary('결제하기\n결제 방법을 선택하세요\n총 결제금액\n12,400원\n신용카드\n간편결제\n현금\n취소', dict);
  const payStage = detectStage(pay, rules, { textLength: 40, cardCount: 6, redBadgeSeen: true });
  assert.equal(payStage.stageId, 'pay_method');
  assert.equal(payStage.redBadgeNotice, false, 'no invented 품절 warning on the payment screen');

  const menu = matchDictionary('메뉴 선택\n아메리카노 3,500원\n카페라떼 4,500원\n주문하기\n취소', dict);
  const menuStage = detectStage(menu, rules, { textLength: 40, cardCount: 5, redBadgeSeen: true });
  assert.equal(menuStage.stageId, 'menu_select');
  assert.equal(menuStage.redBadgeNotice, true, 'unread red badge on a menu screen still warns honestly');
});

test('sold-out menu card flips to avoid guidance, normal card unchanged (05)', () => {
  const item = dict.items.find((d) => d.id === 'strawberry-latte');
  const match = { id: 'strawberry-latte', matched: '딸기라떼', action: 'press' };
  const pres = matchCardPresentation(match, item, [{ id: 'strawberry-latte', name: '딸기라떼' }]);
  assert.equal(pres.soldOut, true);
  assert.equal(pres.action, 'avoid');
  assert.ok(pres.meaning.includes('품절'));
  assert.ok(!pres.effect.includes('담겨요'), 'no "장바구니에 담겨요" contradiction');
  assert.equal(pres.tip, '');

  const normal = matchCardPresentation(match, item, []);
  assert.equal(normal.soldOut, false);
  assert.equal(normal.action, item.action);
  assert.equal(normal.meaning, item.meaning);
  assert.equal(normal.effect, item.effect);
});

test('light-gray button with dark letters keeps its label ink (01 취소 crop)', () => {
  const w = 403; const h = 153;
  const img = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) { img[i] = 255; img[i + 1] = 255; img[i + 2] = 255; img[i + 3] = 255; }
  const fill = (x0, y0, x1, y1, v) => {
    for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
      const i = (y * w + x) * 4;
      img[i] = v; img[i + 1] = v; img[i + 2] = v;
    }
  };
  fill(6, 6, w - 6, h - 6, 240); // light-gray button fill (page-background luminance band)
  fill(160, 50, 245, 105, 0); // dark 취소 letter block
  const out = clearBorderInk(binarizeRegionCrop(img, w, h, false), w, h, 2);
  assert.equal(out[77 * w + 200], 0, 'dark letter becomes ink');
  assert.equal(out[20 * w + 20], 255, 'light-gray fill stays white');
});
