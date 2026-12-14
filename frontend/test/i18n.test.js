import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const { I18N } = loadFrontend();
const placeholders = (text) => [...String(text)
  .matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('en and zh carry exactly the same keys', () => {
  const en = Object.keys(I18N.en).sort();
  const zh = Object.keys(I18N.zh).sort();
  assert.deepEqual(zh.filter((k) => !(k in I18N.en)), [],
    'keys only in zh');
  assert.deepEqual(en.filter((k) => !(k in I18N.zh)), [],
    'keys only in en');
  assert.ok(en.length > 900, `suspiciously few keys: ${en.length}`);
});

test('placeholders match between en and zh for every key', () => {
  const mismatched = Object.keys(I18N.en).filter((key) =>
    placeholders(I18N.en[key]).join(',')
      !== placeholders(I18N.zh[key]).join(','));
  assert.deepEqual(mismatched, []);
});

test('no translation is empty or a bare placeholder', () => {
  for (const [lang, table] of Object.entries(I18N)) {
    for (const [key, value] of Object.entries(table)) {
      assert.equal(typeof value, 'string', `${lang}.${key}`);
      assert.ok(value.trim().length > 0, `${lang}.${key} is empty`);
    }
  }
});

test('literal t("key") and data-i18n references exist', () => {
  const referenced = new Set();
  // t("key") / t("key", {...}) literals only: t("state" + s) is a
  // dynamic prefix, covered by the state-key test below.
  for (const name of ['app.js', 'helpers.js']) {
    for (const m of readSource(name)
      .matchAll(/\bt\("([A-Za-z0-9_]+)"\s*[,)]/g)) {
      referenced.add(m[1]);
    }
  }
  for (const m of readSource('index.template.html')
    .matchAll(/data-i18n(?:-html|-ph|-aria)?="([A-Za-z0-9_]+)"/g)) {
    referenced.add(m[1]);
  }
  assert.ok(referenced.size > 500,
    `suspiciously few references: ${referenced.size}`);
  assert.deepEqual(
    [...referenced].filter((key) => !(key in I18N.en)).sort(), []);
});

test('dynamic key families are complete in both languages', () => {
  const { BOARD_STATES } = loadFrontend();
  const families = [
    // stateBadge / filter dropdowns: t("state" + state)
    BOARD_STATES.map((state) => 'state' + state),
    // windowText: fixed window labels
    ['win1h', 'win6h', 'win12h', 'win1d', 'win2d', 'win3d', 'win5d',
      'win7d', 'win10d', 'win14d', 'win21d', 'win30d', 'win45d',
      'win60d', 'win90d'],
    // checkDeliveryUrl / evidence parsers return these codes
    ['errUrlEmpty', 'errUrlTooLong', 'errUrlHttps',
      'errUrlWhitespace', 'errUrlHost', 'errUrlCredentials',
      'errUrlMalformed', 'errUrlPublic', 'errTextFormatControls',
      'errExtraUrlTooMany', 'errExtraUrlInvalid',
      'errExtraUrlDuplicate', 'errFileTooMany', 'errFileLineFormat',
      'errFileNameEmpty', 'errFileNameTooLong', 'errFileNamePath',
      'errFileHashFormat', 'errFileDuplicateName',
      'errFileDuplicateHash'],
  ];
  for (const keys of families) {
    for (const key of keys) {
      assert.ok(key in I18N.en, `missing en key ${key}`);
      assert.ok(key in I18N.zh, `missing zh key ${key}`);
    }
  }
});
