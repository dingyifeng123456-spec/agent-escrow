// Round 55: price guidance -- tag normalization, the
// successful-completion derivation (interface 21;
// per-seller cap interface 23),
// contract-payload checking,
// capability gating, copy in both languages, and the app
// wiring (panel under the amount field, contract read
// with deal-page fallback, use-suggested fill).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYERS = [1, 3, 4].map((n) => `0x${String(n).repeat(40)}`);
const SELLERS = [2, 5].map((n) => `0x${String(n).repeat(40)}`);
const UNIT = 10n ** 14n;

function deal(id, fields = {}) {
  return {
    id,
    buyer: BUYERS[0],
    seller: SELLERS[0],
    state: 'RELEASED',
    amountWei: (100n * UNIT).toString(),
    tags: ['logo'],
    milestones: [{
      index: 0, state: 'RELEASED', outcome: 'accepted',
      overallSellerPercent: 100,
    }],
    ...fields,
  };
}

test('buildPriceGuidance reads successful deals only', () => {
  const deals = [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
    buyer: BUYERS[i % 3],
    seller: SELLERS[i % 2],
    amountWei: (BigInt(amount) * UNIT).toString(),
  }));
  deals.push(deal(5, {
    amountWei: (900n * UNIT).toString(), tags: ['data-entry'],
  }));
  deals.push(deal(6, {
    state: 'CANCELLED', amountWei: (800n * UNIT).toString(),
  }));
  deals.push(deal(7, {
    state: 'LISTED', amountWei: (700n * UNIT).toString(),
  }));
  const view = F.buildPriceGuidance(deals, ' Logo ');
  assert.equal(view.tag, 'logo');
  assert.equal(view.scanned_deals, 8);
  assert.equal(view.sample_count, 5);
  assert.equal(view.distinct_buyers, 3);
  assert.equal(view.median_amount_wei, (300n * UNIT).toString());
  assert.equal(view.enough_data, true);
  assert.equal(view.suggested_amount_wei,
    (300n * UNIT).toString());
  assert.equal(view.suggested_min_wei, (200n * UNIT).toString());
  assert.equal(view.suggested_max_wei, (400n * UNIT).toString());
  // Whole board: the per-seller cap (interface 23)
  // keeps SELLERS[0]'s newest three (900, 500, 300)
  // plus SELLERS[1]'s two; the oldest 100 drops out.
  assert.equal(F.buildPriceGuidance(deals).sample_count, 5);
  assert.equal(F.buildPriceGuidance(deals).median_amount_wei,
    (400n * UNIT).toString());
  assert.equal(F.buildPriceGuidance(deals).max_amount_wei,
    (900n * UNIT).toString());
  assert.equal(F.PRICE_GUIDANCE_SCAN_LIMIT, 500);
  assert.equal(F.PRICE_GUIDANCE_MIN_SAMPLE, 5);
  assert.equal(F.PRICE_GUIDANCE_MIN_DISTINCT_BUYERS, 3);
  assert.equal(F.PRICE_GUIDANCE_MAX_PER_BUYER, 3);
  assert.equal(F.PRICE_GUIDANCE_MAX_PER_SELLER, 3);
});

test('thin or wash samples suggest nothing; tag rules', () => {
  // Merely SETTLED is not a successful completion
  // (interface 21): judged-zero, the 50/50 fallback, a
  // low settlement, an abandoned remainder, a missing
  // outcome and one failed milestone in a deal all stay
  // out; a settlement at exactly half enters.
  const failed = [
    ['judged', 0], ['fallback', 50], ['settlement', 25],
    ['abandoned', 75], ['', 100],
  ].map(([outcome, overall], i) => deal(20 + i, {
    state: 'SETTLED',
    milestones: [{
      index: 0, state: 'SETTLED', outcome,
      overallSellerPercent: overall,
    }],
  }));
  failed.push(deal(30, {
    state: 'SETTLED',
    milestones: [
      { index: 0, state: 'RELEASED', outcome: 'accepted',
        overallSellerPercent: 100 },
      { index: 1, state: 'SETTLED', outcome: 'judged',
        overallSellerPercent: 0 },
    ],
  }));
  failed.push(deal(31, { state: 'SETTLED', milestones: [] }));
  assert.equal(F.buildPriceGuidance(failed, 'logo')
    .sample_count, 0);
  assert.equal(F.buildPriceGuidance([deal(32, {
    state: 'SETTLED',
    milestones: [{
      index: 0, state: 'SETTLED', outcome: 'settlement',
      overallSellerPercent: 50,
    }],
  })], 'logo').sample_count, 1);
  assert.equal(F.dealSuccessfullyCompleted(deal(33)), true);
  const wash = [100, 200, 300, 400, 500, 600].map(
    (amount, i) => deal(i, {
      amountWei: (BigInt(amount) * UNIT).toString(),
    }),
  );
  const view = F.buildPriceGuidance(wash, 'logo');
  assert.equal(view.sample_count, 3);
  assert.equal(view.min_amount_wei, (400n * UNIT).toString());
  assert.equal(view.enough_data, false);
  assert.equal(view.suggested_amount_wei, '0');
  assert.equal(F.normPriceGuidanceTag(' Logo '), 'logo');
  assert.equal(F.normPriceGuidanceTag(''), '');
  assert.equal(F.normPriceGuidanceTag(undefined), '');
  assert.equal(F.normPriceGuidanceTag('web design'), null);
  assert.equal(F.normPriceGuidanceTag('a'), null);
  assert.equal(F.normPriceGuidanceTag(7), null);
  // Five completions, three buyers, one seller: the
  // per-seller cap keeps the newest three, so one
  // seller fronted by several buyer addresses cannot
  // reach a suggestion alone.
  const fronted = F.buildPriceGuidance(
    [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
      buyer: BUYERS[i % 3],
      amountWei: (BigInt(amount) * UNIT).toString(),
    })), 'logo');
  assert.equal(fronted.sample_count, 3);
  assert.equal(fronted.distinct_buyers, 3);
  assert.equal(fronted.distinct_sellers, 1);
  assert.equal(fronted.min_amount_wei, (300n * UNIT).toString());
  assert.equal(fronted.enough_data, false);
});

test('normPriceGuidance checks the contract payload', () => {
  const view = F.buildPriceGuidance(
    [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
      buyer: BUYERS[i % 3],
      seller: SELLERS[i % 2],
      amountWei: (BigInt(amount) * UNIT).toString(),
    })),
    'logo',
  );
  assert.deepEqual(F.normPriceGuidance(view), view);
  assert.deepEqual(
    F.normPriceGuidance(JSON.stringify(view)), view);
  for (const broken of [
    { ...view, suggested_amount_wei: '1' },
    { ...view, enough_data: false },
    { ...view, tag: 'Logo' },
    { ...view, median_amount_wei: '1' },
    { ...view, sample_count: 99 },
    null, 'nope', [],
  ]) {
    assert.equal(F.normPriceGuidance(broken), null,
      JSON.stringify(broken));
  }
});

test('price guidance capability gates on interface 19', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.priceGuidance, 19);
  assert.equal(F.featureAvailable(18, 'priceGuidance'), false);
  assert.equal(F.featureAvailable(19, 'priceGuidance'), true);
  assert.equal(F.featureAvailable(null, 'priceGuidance'), null);
  // The successful-only sample is interface 21 and the
  // per-seller cap interface 23; below 23 the panel
  // derives instead of reading the contract view.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.successfulCompletionHistory,
    21);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.balancedDiscoveryReads, 23);
  assert.equal(F.featureAvailable(
    22, 'balancedDiscoveryReads'), false);
  assert.equal(F.featureAvailable(
    23, 'balancedDiscoveryReads'), true);
  const app = readSource('app.js');
  assert.ok(app.includes('"balancedDiscoveryReads"'));
});

test('price-guidance copy in both languages; app is wired', () => {
  for (const key of [
    'priceGuidanceTitle', 'priceGuidanceSub',
    'priceGuidanceTagLabel', 'priceGuidanceTagPh',
    'priceGuidanceCheck', 'priceGuidanceLoading',
    'priceGuidanceErrTag', 'priceGuidanceErrLoad',
    'priceGuidanceSuggested', 'priceGuidanceScopeTag',
    'priceGuidanceThin', 'priceGuidanceUse',
    'priceGuidanceUsed',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  const app = readSource('app.js');
  for (const needle of [
    'checkPriceGuidance', 'renderPriceGuidance',
    'get_price_guidance', 'buildPriceGuidance',
    'normPriceGuidance', 'priceGuidanceCheck',
    'data-price-guidance-use',
  ]) {
    assert.ok(app.includes(needle), `app wires ${needle}`);
  }
  const template = readSource('index.template.html');
  for (const needle of [
    'id="priceGuidancePanel"', 'id="priceGuidanceTag"',
    'id="priceGuidanceCheck"', 'id="priceGuidanceResult"',
    'data-i18n="priceGuidanceTitle"',
  ]) {
    assert.ok(template.includes(needle),
      `template has ${needle}`);
  }
});
