import test from 'node:test';
import assert from 'node:assert/strict';
import { BRAND, APP_ID, formatPageTitle, isStandalone } from './app-core.js';

test('brand and app id are set', () => {
  assert.equal(BRAND, 'AIorSI');
  assert.equal(APP_ID, 'kiosk-lens');
});

test('formatPageTitle appends brand once', () => {
  assert.equal(formatPageTitle('Test'), 'Test · AIorSI');
  assert.equal(formatPageTitle('Test · AIorSI'), 'Test · AIorSI');
  assert.equal(formatPageTitle(''), 'kiosk-lens · AIorSI');
});

test('isStandalone detects display mode', () => {
  assert.equal(isStandalone('standalone'), true);
  assert.equal(isStandalone('browser'), false);
});
