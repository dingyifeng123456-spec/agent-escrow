// Round 56: recommended deals -- the ranked derivation
// (successful-completion history, interface 21; won-bid
// tag de-duplication, interface 23),
// contract-payload checking, capability gating, copy in
// both languages, and the app wiring (panel above the
// board, contract read with deal-page fallback, view row).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = `0x${'1'.repeat(40)}`;
const SELLER = `0x${'2'.repeat(40)}`;
const OUTSIDER = `0x${'3'.repeat(40)}`;
const ZERO = `0x${'0'.repeat(40)}`;
const UNIT = 10n ** 14n;
const NOW = 1800000000;
const DAY = 86400;

function deal(id, fields = {}) {
  return {
    id,
    buyer: BUYER,
    seller: SELLER,
    state: 'RELEASED',
    amountWei: (300n * UNIT).toString(),
    title: 'Work',
    tags: ['logo'],
    bids: [],
    milestones: [{
      index: 0, state: 'RELEASED', outcome: 'accepted',
      overallSellerPercent: 100,
    }],
    createdAt: NOW,
    listingDeadline: 0,
    budgetMinWei: '0',
    budgetMaxWei: '0',
    ...fields,
  };
}

function listing(id, fields = {}) {
  return deal(id, {
    seller: ZERO,
    state: 'LISTED',
    listingDeadline: NOW + 30 * DAY,
    ...fields,
  });
}

function board() {
  return [
    deal(0),
    deal(1),
    listing(2, { title: 'Logo job' }),
    listing(3, {
      buyer: OUTSIDER,
      title: 'Data job',
      tags: ['data-entry'],
      amountWei: (3000n * UNIT).toString(),
    }),
    listing(4, { buyer: SELLER, title: 'Own job' }),
    listing(5, {
      amountWei: (1000n * UNIT).toString(),
      budgetMinWei: (500n * UNIT).toString(),
      budgetMaxWei: (1000n * UNIT).toString(),
      bids: [{
        seller: SELLER,
        amountWei: (800n * UNIT).toString(),
        note: 'Pitch.',
        status: 'active',
        placedAt: NOW,
        updatedAt: NOW,
        revisions: 1,
      }],
    }),
  ];
}

test('buildRecommendedDeals ranks personal matches first', () => {
  const view = F.buildRecommendedDeals(board(), SELLER,
    { now: NOW });
  assert.equal(view.address, SELLER);
  assert.equal(view.scanned_deals, 6);
  assert.equal(view.scan_limit, 500);
  assert.equal(view.history_deals, 2);
  assert.equal(view.interest_deals, 1);
  assert.equal(view.personalized, true);
  assert.equal(view.total, 2);
  const [match, other] = view.recommendations;
  assert.equal(match.deal_id, 2);
  assert.equal(match.score, 82);
  assert.deepEqual(match.matched_tags, ['logo']);
  assert.equal(match.buyer_repeat_deals, 2);
  assert.deepEqual(match.reasons, [
    'tag_match', 'repeat_buyer', 'amount_fit', 'fresh',
    'low_competition', 'long_runway',
  ]);
  assert.equal(other.deal_id, 3);
  assert.equal(other.score, 45);
  const page = F.buildRecommendedDeals(board(), SELLER,
    { now: NOW, offset: 1, limit: 1 });
  assert.deepEqual(
    page.recommendations.map((row) => row.deal_id), [3]);
  // Interface 27: amount fit reads a budget listing's
  // whole range -- 100..3000 against a 300 median holds
  // a bid inside the half-to-double band, where the
  // funded top alone never fit.
  const ranged = F.buildRecommendedDeals([
    deal(0), deal(1),
    listing(6, {
      buyer: OUTSIDER, tags: ['data-entry'],
      amountWei: (3000n * UNIT).toString(),
      budgetMinWei: (100n * UNIT).toString(),
      budgetMaxWei: (3000n * UNIT).toString(),
    }),
  ], SELLER, { now: NOW });
  assert.ok(ranged.recommendations[0].reasons
    .includes('amount_fit'));
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.budgetRangeAmountFit, 27);
  const anon = F.buildRecommendedDeals(board(), ZERO,
    { now: NOW });
  assert.equal(anon.personalized, false);
  assert.equal(anon.total, 4);
  assert.deepEqual(
    anon.recommendations.map((row) => row.score),
    [45, 45, 45, 42]);
  assert.equal(F.RECOMMENDATION_SCAN_LIMIT, 500);
  assert.equal(F.RECOMMENDATION_MAX_PER_BUYER, 3);
  assert.deepEqual(F.RECOMMENDATION_REASONS, [
    'tag_match', 'repeat_buyer', 'amount_fit', 'fresh',
    'low_competition', 'long_runway',
  ]);
  // A failed settlement earns no history (interface
  // 21): no tag, repeat-buyer or amount signal.
  const failedHistory = F.buildRecommendedDeals([
    deal(10, {
      state: 'SETTLED',
      milestones: [{
        index: 0, state: 'SETTLED', outcome: 'fallback',
        overallSellerPercent: 50,
      }],
    }),
    deal(11, {
      state: 'SETTLED',
      milestones: [{
        index: 0, state: 'SETTLED', outcome: 'judged',
        overallSellerPercent: 0,
      }],
    }),
    listing(12),
  ], SELLER, { now: NOW });
  assert.equal(failedHistory.history_deals, 0);
  assert.equal(failedHistory.personalized, false);
  assert.equal(
    failedHistory.recommendations[0].buyer_repeat_deals, 0);
  assert.equal(failedHistory.recommendations[0].score, 45);
  // A won bid counts its tags once (interface 23): one
  // deal is one tag signal, five points not ten.
  const wonBid = F.buildRecommendedDeals([
    deal(20, {
      bids: [{
        seller: SELLER,
        amountWei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'accepted',
        placedAt: NOW, updatedAt: NOW, revisions: 1,
      }],
    }),
    listing(21, { buyer: OUTSIDER }),
  ], SELLER, { now: NOW });
  assert.equal(wonBid.history_deals, 1);
  assert.equal(wonBid.interest_deals, 1);
  assert.equal(wonBid.recommendations[0].buyer_repeat_deals, 0);
  assert.equal(wonBid.recommendations[0].score, 60);
  // Interface 24: withdrawn is no interest; the history
  // cap cannot be bypassed through interest.
  const withdrawn = F.buildRecommendedDeals([
    listing(30, {
      buyer: OUTSIDER,
      bids: [{
        seller: SELLER,
        amountWei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'withdrawn',
        placedAt: NOW, updatedAt: NOW, revisions: 2,
      }],
    }),
    listing(31, { buyer: OUTSIDER }),
  ], SELLER, { now: NOW });
  assert.equal(withdrawn.interest_deals, 0);
  assert.equal(withdrawn.personalized, false);
  // Interface 25: a buyer-rejected bid still counts as
  // interest, is no active competition, and the listing
  // ranks for that seller again since they may re-bid.
  const rejected = F.buildRecommendedDeals([
    listing(32, {
      buyer: OUTSIDER,
      bids: [{
        seller: SELLER,
        amountWei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'rejected',
        placedAt: NOW, updatedAt: NOW, revisions: 1,
      }],
    }),
    listing(33, { buyer: OUTSIDER }),
  ], SELLER, { now: NOW });
  assert.equal(rejected.interest_deals, 1);
  assert.equal(rejected.personalized, true);
  assert.equal(rejected.total, 2);
  assert.deepEqual(
    rejected.recommendations.map((row) => row.score),
    [50, 50],
  );
  assert.ok(rejected.recommendations.every(
    (row) => row.active_bid_count === 0));
  const cappedWon = F.buildRecommendedDeals([
    deal(40, {
      tags: ['data-entry'],
      bids: [{
        seller: SELLER,
        amountWei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'accepted',
        placedAt: NOW, updatedAt: NOW, revisions: 1,
      }],
    }),
    deal(41), deal(42), deal(43),
    listing(44, {
      buyer: OUTSIDER, tags: ['data-entry', 'logo'],
    }),
  ], SELLER, { now: NOW });
  assert.equal(cappedWon.history_deals, 3);
  assert.equal(cappedWon.interest_deals, 1);
  assert.deepEqual(
    cappedWon.recommendations[0].matched_tags, ['logo']);
  assert.equal(cappedWon.recommendations[0].score, 70);
});

test('normRecommendedDeals checks the contract payload', () => {
  const view = F.buildRecommendedDeals(board(), SELLER,
    { now: NOW });
  assert.deepEqual(F.normRecommendedDeals(view), view);
  assert.deepEqual(
    F.normRecommendedDeals(JSON.stringify(view)), view);
  for (const broken of [
    { ...view, personalized: false },
    { ...view, scan_limit: 10 },
    { ...view, total: 1 },
    {
      ...view,
      recommendations: [...view.recommendations].reverse(),
    },
    {
      ...view,
      recommendations: view.recommendations.map((row, i) => (
        i ? row : { ...row, score: 101 })),
    },
    {
      ...view,
      recommendations: view.recommendations.map((row, i) => (
        i ? row : { ...row, reasons: ['fresh', 'tag_match'] })),
    },
    {
      ...view,
      recommendations: view.recommendations.map((row, i) => (
        i ? row : { ...row, buyer: SELLER })),
    },
    null, 'nope', [],
  ]) {
    assert.equal(F.normRecommendedDeals(broken), null,
      JSON.stringify(broken));
  }
});

test('recommended deals capability gates on interface 20', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.recommendedDeals, 20);
  assert.equal(F.featureAvailable(19, 'recommendedDeals'),
    false);
  assert.equal(F.featureAvailable(20, 'recommendedDeals'),
    true);
  assert.equal(F.featureAvailable(null, 'recommendedDeals'),
    null);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.successfulCompletionHistory,
    21);
  assert.equal(F.featureAvailable(
    20, 'successfulCompletionHistory'), false);
  assert.equal(F.featureAvailable(
    21, 'successfulCompletionHistory'), true);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.balancedDiscoveryReads, 23);
  assert.equal(F.featureAvailable(
    22, 'balancedDiscoveryReads'), false);
  assert.equal(F.featureAvailable(
    23, 'balancedDiscoveryReads'), true);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.bidInterestIntegrity, 24);
  assert.equal(F.featureAvailable(
    23, 'bidInterestIntegrity'), false);
  assert.equal(F.featureAvailable(
    24, 'bidInterestIntegrity'), true);
  assert.ok(readSource('app.js')
    .includes('"bidInterestIntegrity"'));
  // A rejected bid counting as interest is interface 25.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.bidRejection, 25);
  assert.equal(F.featureAvailable(24, 'bidRejection'),
    false);
  assert.equal(F.featureAvailable(25, 'bidRejection'),
    true);
  // Interface 30: a budget listing whose active bid book
  // stands at the cap drops out of the derivation (and a
  // payload row naming one is no ranking this contract
  // serves), file commitment names duplicate-check
  // case-insensitively in canonical Unicode form, and a
  // saved search spelled decomposed is the composed one.
  for (const feature of ['unicodeCanonicalText',
    'caseInsensitiveFileCommitmentNames',
    'fullBidBookRecommendationExclusion']) {
    assert.equal(
      F.FEATURE_MIN_INTERFACE_VERSION[feature], 30);
    assert.equal(F.featureAvailable(29, feature), false);
    assert.equal(F.featureAvailable(30, feature), true);
  }
  const fullBook = listing(9, {
    buyer: OUTSIDER,
    amountWei: (1000n * UNIT).toString(),
    budgetMinWei: (500n * UNIT).toString(),
    budgetMaxWei: (1000n * UNIT).toString(),
    bids: Array.from({ length: 50 }, (_, i) => ({
      seller: `0x${(0x1000 + i).toString(16).padStart(40, '0')}`,
      status: 'active',
    })),
  });
  assert.equal(
    F.buildRecommendedDeals([fullBook], SELLER, { now: NOW })
      .total, 0);
  const oneFree = {
    ...fullBook,
    bids: fullBook.bids.map((bid, i) => (
      i ? bid : { ...bid, status: 'rejected' })),
  };
  assert.equal(
    F.buildRecommendedDeals([oneFree], SELLER, { now: NOW })
      .total, 1);
  const view = F.buildRecommendedDeals([oneFree], SELLER,
    { now: NOW });
  assert.equal(F.normRecommendedDeals({
    ...view,
    recommendations: view.recommendations.map((row) => ({
      ...row, active_bid_count: 50 })),
  }), null);
  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  assert.equal(F.parseFileCommitments(
    `Report.pdf | ${hashA}\nreport.pdf | ${hashB}`).code,
  'errFileDuplicateName');
  assert.deepEqual(F.parseFileCommitments(
    `cafe\u0301.pdf | ${hashA}`).files,
  [{ name: 'caf\u00e9.pdf', sha256: hashA }]);
  assert.equal(F.parseFileCommitments(
    `caf\u00e9.pdf | ${hashA}\ncafe\u0301.pdf | ${hashB}`).code,
  'errFileDuplicateName');
  assert.deepEqual(F.validateSavedSearch({
    name: 'cafe\u0301 jobs', query: 'cafe\u0301',
  }).search, {
    name: 'caf\u00e9 jobs', query: 'caf\u00e9', tag: '',
    state: '', sort: 'newest', min_amount_wei: '0',
    max_amount_wei: '0',
  });
});

test('recommendation copy in both languages; app is wired', () => {
  for (const key of [
    'recTitle', 'recSub', 'recAddrLabel', 'recAddrPh',
    'recCheck', 'recLoading', 'recErrAddr', 'recErrLoad',
    'recEmpty', 'recSummaryPersonal', 'recSummaryGeneric',
    'recScore', 'recView', 'recReasonTagMatch',
    'recReasonRepeatBuyer', 'recReasonAmountFit',
    'recReasonFresh', 'recReasonLowCompetition',
    'recReasonLongRunway',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  const app = readSource('app.js');
  for (const needle of [
    'checkRecommendations', 'renderRecommendations',
    'get_recommended_deals', 'buildRecommendedDeals',
    'normRecommendedDeals', 'recCheck', 'data-rec-view',
  ]) {
    assert.ok(app.includes(needle), `app wires ${needle}`);
  }
  const template = readSource('index.template.html');
  for (const needle of [
    'id="recPanel"', 'id="recAddr"', 'id="recCheck"',
    'id="recResult"', 'data-i18n="recTitle"',
  ]) {
    assert.ok(template.includes(needle),
      `template has ${needle}`);
  }
});
