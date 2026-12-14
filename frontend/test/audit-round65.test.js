import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();

// Round 64 closed the bare-credential formats the backend
// named; the issuers an agent stack actually quotes back
// (npm, Hugging Face, Shopify, SendGrid, DigitalOcean,
// Groq, xAI, Perplexity, Linear, Supabase, Square, a
// Google OAuth access token) still rode into the banner
// verbatim when an upstream failure named the key it
// rejected with no key name or URL around it.
test('sanitizeErrorText redacts more bare provider credentials', () => {
  const secrets = [
    'npm_' + 'A1'.repeat(18),
    'hf_' + 'B2'.repeat(17),
    'shpat_' + 'c3'.repeat(16),
    'shpss_' + 'd4'.repeat(16),
    'SG.' + 'E5'.repeat(11) + '.' + 'F6'.repeat(21) + 'x',
    'dop_v1_' + 'a7'.repeat(32),
    'gsk_' + 'G8'.repeat(20),
    'xai-' + 'H9'.repeat(20),
    'pplx-' + 'I1'.repeat(20),
    'lin_api_' + 'J2'.repeat(20),
    'sbp_' + 'b3'.repeat(20),
    'sq0atp-' + 'K4'.repeat(11),
    'ya29.' + 'L5'.repeat(20),
  ];
  for (const secret of secrets) {
    const out = F.sanitizeErrorText(
      `upstream rejected ${secret} retrying`);
    assert.ok(!out.includes(secret), out);
    assert.ok(out.includes('[redacted]'), out);
  }
  // Prose naming a prefix, and short lookalikes, stay.
  for (const text of [
    'the npm_ prefix is documented',
    'hf_ tokens start with hf_',
    'a lin_api_ key is required',
  ]) {
    assert.equal(F.sanitizeErrorText(text), text);
  }
});

// weiString/fmtWei/weiToInput read amounts through raw
// BigInt(), which coerces spellings no deployment writes:
// "0x10" as 16 wei, true as 1, ["10"] as 10. A malformed
// payload amount rendered as money nobody escrowed
// instead of the 0 every other malformed read falls back
// to (the saved-search bound already judged this way).
test('wei reads judge the spelling, not BigInt coercion', () => {
  for (const bad of ['0x10', '0b101', '0o17', '+10', '1e3',
    '', '  ', true, false, ['10'], { valueOf: () => 10 },
    null, undefined, 1.5, NaN]) {
    assert.equal(F.weiString(bad), '0', JSON.stringify(bad));
    assert.equal(F.fmtWei(bad), '0', JSON.stringify(bad));
    assert.equal(F.weiToInput(bad), '0', JSON.stringify(bad));
  }
  // The spellings a deployment does write still read.
  assert.equal(F.weiString('1500000000000000000'),
    '1500000000000000000');
  assert.equal(F.weiString(' 10 '), '10');
  assert.equal(F.weiString(10), '10');
  assert.equal(F.weiString(10n), '10');
  assert.equal(F.fmtWei('1500000000000000000'), '1.5');
  assert.equal(F.fmtWei(-15n * 10n ** 17n), '-1.5');
  assert.equal(F.weiToInput('-1500000000000000000'), '-1.5');
  // A hex settlement split is malformed payload, not a
  // split that happens to add up: the percent split stands.
  const split = F.closedSplit({
    state: 'SETTLED', amountWei: '16', sellerPercent: 50,
    partialReleasedWei: '0', partialReleasePercent: 0,
    overallSellerPercent: 50,
    settlement: { sellerWei: '0x8', buyerWei: '0x8' },
  });
  assert.deepEqual(
    [split.sellerWei, split.buyerWei], ['8', '8']);
  // A hex cap is no cap, and never throws out of the form.
  assert.equal(F.spendingLimitBlock(
    { per_deal_max_wei: '0x10' }, 100n), null);
  assert.equal(F.spendingLimitBlock(
    { per_deal_max_wei: '10' }, '0x10'), null);
  assert.equal(F.dealMatchesAmount(
    { amountWei: '0x10' }, 0n, 0n), false);
});

// A state or reminder kind this build has no translation
// for (a newer deployment's, or a malformed payload's)
// read as the raw i18n key -- "stateSOME_NEW_STATE" in a
// receipt row -- and a stored method naming an inherited
// Object.prototype member labelled itself with the member
// function. batch_deal_actions had no label at all.
test('dynamic labels fall back to the name itself', () => {
  assert.equal(F.stateLabel('OPEN'), F.t('stateOPEN'));
  assert.equal(F.stateLabel('SOME_NEW_STATE'), 'SOME_NEW_STATE');
  assert.equal(F.stateLabel(''), '');
  F.__setLang('zh');
  try {
    assert.equal(F.stateLabel('OPEN'), F.t('stateOPEN'));
    assert.equal(F.stateLabel('SOME_NEW_STATE'), 'SOME_NEW_STATE');
  } finally {
    F.__setLang('en');
  }
  assert.equal(F.reminderKindLabel('delivery_due'),
    F.t('reminderKind_delivery_due'));
  assert.equal(F.reminderKindLabel('some_new_kind'),
    'some new kind');
  const app = readSource('app.js');
  assert.ok(!app.includes('t("state"+'), 'raw state key spliced');
  assert.ok(!app.includes('t("reminderKind_"+'),
    'raw reminder-kind key spliced');
  assert.match(app, /batch_deal_actions:"methodBatchDealActions"/);
  assert.match(app, /hasOwnProperty\.call\(\s*METHOD_LABEL_KEYS/);
  assert.equal(typeof F.I18N.en.methodBatchDealActions, 'string');
  assert.equal(typeof F.I18N.zh.methodBatchDealActions, 'string');
});
