import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const app = readSource('app.js');

// Contract refusals must map to the failure that actually
// happened: a too-long window is not a too-long text field,
// "listing has not expired" is not "deadline has passed", and
// an either-party action must not tell the seller that only
// the buyer may act. Order in ERROR_MAP is the whole fix, so
// pin the relative order of the competing patterns.
test('error map order: window, not-yet, either-party first', () => {
  const at = (needle) => {
    const i = app.indexOf(needle);
    assert.ok(i >= 0, needle);
    return i;
  };
  assert.ok(at('(window|extension) is too (long|short)')
    < at('[/is too long/i,"errTextTooLong"]'));
  assert.ok(at('deadline has not passed')
    < at('[/deadline has passed/i,"errDeadlinePassed"]'));
  assert.ok(!app.includes('listing has not expired/i,"errDeadlinePassed"'));
  assert.ok(at('only the buyer or seller')
    < at('[/only the buyer/i,"errNotBuyer"]'));
  assert.ok(at('[/review extension limit/i')
    < at('[/extension limit/i,"errExtensionLimit"]'),
    'generic extension limit must not shadow the review one');
  // Previously unmapped contract messages now land somewhere
  // specific instead of the generic unknown-error wrapper.
  for (const needle of [
    'url (host|port) is malformed',
    'url host must be (a )?public',
    '[/must not be empty/i,"errTextEmpty"]',
    'settlement share must be between',
    'buyer cannot accept their own',
    'adjudication is still available',
  ]) assert.ok(app.includes(needle), needle);
  for (const key of ['errNotParty', 'errTextEmpty',
    'errDeadlineNotPassed']) {
    assert.ok(F.I18N.en[key], `en ${key}`);
    assert.ok(F.I18N.zh[key], `zh ${key}`);
  }
});

// A persistent error banner outlives a language switch, so it
// stores the message key (like the notify status before it)
// and re-renders in the selected language. Dynamic detail
// with no key still renders as stored text.
test('error banners store message keys, not rendered text', () => {
  assert.ok(app.includes('msgKey:opts.msgKey||null'));
  assert.ok(app.includes(
    'esc(st.msgKey?t(st.msgKey,st.msgVars):st.msg)'));
  assert.ok(app.includes('{msgKey:"toastLoadFail"}'));
  assert.ok(app.includes('{msgKey:"errOfflineConnect"}'));
  assert.ok(app.includes('function friendlyErrorParts(e,method=null)'));
  assert.ok(app.includes('bannerOpts(parts)'));
  // A thrown own-language message recovers its key by exact
  // table match, so send()-style throws follow the switch too.
  assert.ok(app.includes('const ownKey=ownMessageKey('));
});

// Arbitrary windows from other clients decompose exactly in
// both languages instead of reading as a raw second count in
// an extension preset or summary row.
test('windowText decomposes arbitrary durations exactly', () => {
  F.__setLang('en');
  assert.equal(F.windowText(90061), '1d 1h 1m 1s');
  assert.equal(F.windowText(5400), '1h 30m');
  assert.equal(F.windowText(2700), '45m');
  assert.equal(F.windowText(45), '45s');
  assert.equal(F.windowText(129600), '36h');
  assert.equal(F.windowText(129660), '1d 12h 1m');
  assert.equal(F.windowText(0), '');
  assert.equal(F.windowText(-3600), '');
  assert.equal(F.windowText('nope'), '');
  F.__setLang('zh');
  assert.equal(F.windowText(90061), '1 天 1 小时 1 分钟 1 秒');
  assert.equal(F.windowText(5400), '1 小时 30 分钟');
  assert.equal(F.windowText(15 * 86400), '15 天');
  F.__setLang('en');
});

// Malformed timestamps are unknown, never "Invalid Date" or a
// 1969 deadline; chain counters group like money.
test('invalid timestamps and grouped counters', () => {
  assert.equal(F.fmtTs(-5), '—');
  assert.equal(F.fmtTs(1e20), '—');
  assert.equal(F.fmtTs('nope'), '—');
  assert.equal(F.isoTs(-5), '');
  assert.equal(F.leftText(-5), '');
  assert.equal(F.fmtCount(1234567), '1,234,567');
  assert.equal(F.fmtCount('1234567'), '1,234,567');
  assert.equal(F.fmtCount(0), '0');
  assert.equal(F.fmtCount('—'), '—');
  assert.equal(F.fmtCount('1.5'), '1.5');
  assert.ok(app.includes('cell(esc(fmtCount(s.deals))'));
  assert.ok(app.includes('{val:fmtCount(completed)'));
});
