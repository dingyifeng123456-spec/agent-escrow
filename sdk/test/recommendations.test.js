// Round 56: recommended deals -- buildRecommendedDeals
// offline, recommendedDeals read shape, the interface-20
// capability (successful-completion history from
// interface 21, won-bid tag de-duplication from
// interface 23), exportRecommendedDeals paging, and the
// CLI recommended command.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildRecommendedDeals,
  capabilitiesFromStats,
  FEATURE_MIN_INTERFACE_VERSION,
  LIMITS,
  RECOMMENDATION_REASONS,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

const BUYER = `0x${'1'.repeat(40)}`;
const SELLER = `0x${'2'.repeat(40)}`;
const OUTSIDER = `0x${'3'.repeat(40)}`;
const ZERO = `0x${'0'.repeat(40)}`;
const UNIT = 10n ** 14n;
const NOW = 1800000000;
const DAY = 86400;

function deal(id, fields = {}) {
  return {
    deal_id: id,
    buyer: BUYER,
    seller: SELLER,
    state: 'RELEASED',
    total_amount_wei: (300n * UNIT).toString(),
    title: 'Work',
    tags: ['logo'],
    bids: [],
    milestones: [{
      index: 0, title: 'Work',
      amount_wei: (100n * UNIT).toString(),
      state: 'RELEASED', outcome: 'accepted',
      overall_seller_percent: 100,
    }],
    created_at: NOW,
    listing_deadline: 0,
    budget_min_wei: '0',
    budget_max_wei: '0',
    ...fields,
  };
}

function listing(id, fields = {}) {
  return deal(id, {
    seller: ZERO,
    state: 'LISTED',
    listing_deadline: NOW + 30 * DAY,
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
      total_amount_wei: (3000n * UNIT).toString(),
    }),
    listing(4, { buyer: SELLER, title: 'Own job' }),
    listing(5, {
      total_amount_wei: (1000n * UNIT).toString(),
      budget_min_wei: (500n * UNIT).toString(),
      budget_max_wei: (1000n * UNIT).toString(),
      bids: [{
        seller: SELLER,
        amount_wei: (800n * UNIT).toString(),
        note: 'Pitch.',
        status: 'active',
        placed_at: NOW,
        updated_at: NOW,
        revisions: 1,
      }],
    }),
  ];
}

test('buildRecommendedDeals ranks personal matches first', () => {
  const view = buildRecommendedDeals(board(), SELLER,
    { now: NOW });
  assert.equal(view.address, SELLER);
  assert.equal(view.scanned_deals, 6);
  assert.equal(view.scan_limit, LIMITS.recommendationScanLimit);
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
  // Interface 27: amount fit reads a budget listing's
  // whole range -- 100..3000 against a 300 median holds
  // a bid inside the half-to-double band, where the
  // funded top alone never fit.
  const ranged = buildRecommendedDeals([
    deal(0), deal(1),
    listing(6, {
      buyer: OUTSIDER, tags: ['data-entry'],
      total_amount_wei: (3000n * UNIT).toString(),
      budget_min_wei: (100n * UNIT).toString(),
      budget_max_wei: (3000n * UNIT).toString(),
    }),
  ], SELLER, { now: NOW });
  assert.ok(ranged.recommendations[0].reasons
    .includes('amount_fit'));
  const anon = buildRecommendedDeals(board(), ZERO,
    { now: NOW });
  assert.equal(anon.personalized, false);
  assert.equal(anon.total, 4);
  assert.deepEqual(
    anon.recommendations.map((row) => row.score),
    [45, 45, 45, 42]);
  assert.deepEqual(RECOMMENDATION_REASONS, [
    'tag_match', 'repeat_buyer', 'amount_fit', 'fresh',
    'low_competition', 'long_runway',
  ]);
  assert.equal(LIMITS.recommendationMaxPerBuyer, 3);
  // A failed settlement earns no history (interface
  // 21): no tag, repeat-buyer or amount signal.
  const failedHistory = buildRecommendedDeals([
    deal(10, {
      state: 'SETTLED',
      milestones: [{
        index: 0, state: 'SETTLED', outcome: 'fallback',
        overall_seller_percent: 50,
      }],
    }),
    deal(11, {
      state: 'SETTLED',
      milestones: [{
        index: 0, state: 'SETTLED', outcome: 'judged',
        overall_seller_percent: 0,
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
  const wonBid = buildRecommendedDeals([
    deal(20, {
      bids: [{
        seller: SELLER,
        amount_wei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'accepted',
        placed_at: NOW, updated_at: NOW, revisions: 1,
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
  const withdrawn = buildRecommendedDeals([
    listing(30, {
      buyer: OUTSIDER,
      bids: [{
        seller: SELLER,
        amount_wei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'withdrawn',
        placed_at: NOW, updated_at: NOW, revisions: 2,
      }],
    }),
    listing(31, { buyer: OUTSIDER }),
  ], SELLER, { now: NOW });
  assert.equal(withdrawn.interest_deals, 0);
  assert.equal(withdrawn.personalized, false);
  // Interface 25: a buyer-rejected bid still counts as
  // interest, is no active competition, and the listing
  // ranks for that seller again since they may re-bid.
  const rejected = buildRecommendedDeals([
    listing(32, {
      buyer: OUTSIDER,
      bids: [{
        seller: SELLER,
        amount_wei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'rejected',
        placed_at: NOW, updated_at: NOW, revisions: 1,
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
  const cappedWon = buildRecommendedDeals([
    deal(40, {
      tags: ['data-entry'],
      bids: [{
        seller: SELLER,
        amount_wei: (300n * UNIT).toString(),
        note: 'Pitch.', status: 'accepted',
        placed_at: NOW, updated_at: NOW, revisions: 1,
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
  // Strict inputs refuse rather than guess.
  for (const [fn, code] of [
    [() => buildRecommendedDeals(board(), 'nope'), 'bad_address'],
    [() => buildRecommendedDeals('nope', SELLER), 'bad_input'],
    [() => buildRecommendedDeals(board(), SELLER,
      { limit: 0 }), 'bad_input'],
    [() => buildRecommendedDeals(board(), SELLER,
      { now: -1 }), 'bad_input'],
    [() => buildRecommendedDeals(board(), SELLER,
      { bogus: 1 }), 'bad_input'],
  ]) {
    assert.throws(fn, (error) => error.code === code);
  }
});

test('recommendedDeals read shape and capability gate', async () => {
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.recommendedDeals, 20);
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.successfulCompletionHistory,
    21);
  assert.equal(
    capabilitiesFromStats({ interface_version: 20 })
      .features.recommendedDeals,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 19 })
      .features.recommendedDeals,
    false,
  );
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.balancedDiscoveryReads, 23);
  assert.equal(
    capabilitiesFromStats({ interface_version: 23 })
      .features.balancedDiscoveryReads,
    true,
  );
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.bidInterestIntegrity, 24);
  assert.equal(
    capabilitiesFromStats({ interface_version: 23 })
      .features.bidInterestIntegrity,
    false,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 24 })
      .features.bidInterestIntegrity,
    true,
  );
  const view = buildRecommendedDeals(board(), SELLER,
    { now: NOW });
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName, args }) => {
        assert.equal(functionName, 'get_recommended_deals');
        assert.deepEqual(args, [SELLER, 0n, 50n]);
        return JSON.stringify(view);
      },
    },
  });
  assert.deepEqual(await client.recommendedDeals(SELLER), view);
  // Interface 30: a full active bid book drops out of
  // the derivation, and a payload row naming one (or a
  // decomposed title) is no ranking this contract serves.
  for (const feature of ['unicodeCanonicalText',
    'caseInsensitiveFileCommitmentNames',
    'fullBidBookRecommendationExclusion']) {
    assert.equal(
      FEATURE_MIN_INTERFACE_VERSION[feature], 30);
    assert.equal(capabilitiesFromStats(
      { interface_version: 29 }).features[feature], false);
    assert.equal(capabilitiesFromStats(
      { interface_version: 30 }).features[feature], true);
  }
  const fullBook = listing(9, {
    buyer: OUTSIDER,
    total_amount_wei: (1000n * UNIT).toString(),
    budget_min_wei: (500n * UNIT).toString(),
    budget_max_wei: (1000n * UNIT).toString(),
    bids: Array.from({ length: 50 }, (_, i) => ({
      seller: `0x${(0x1000 + i).toString(16).padStart(40, '0')}`,
      status: 'active',
    })),
  });
  assert.equal(
    buildRecommendedDeals([fullBook], SELLER, { now: NOW })
      .total, 0);
  const oneFreeView = buildRecommendedDeals([{
    ...fullBook,
    bids: fullBook.bids.map((bid, i) => (
      i ? bid : { ...bid, status: 'rejected' })),
  }], SELLER, { now: NOW });
  assert.equal(oneFreeView.total, 1);
  for (const brokenView of [
    { ...view, personalized: false },
    {
      ...oneFreeView,
      recommendations: oneFreeView.recommendations.map(
        (row) => ({ ...row, active_bid_count: 50 })),
    },
    {
      ...oneFreeView,
      recommendations: oneFreeView.recommendations.map(
        (row) => ({ ...row, title: 'cafe\u0301' })),
    },
    {
      ...view,
      recommendations: [...view.recommendations].reverse(),
    },
    {
      ...view,
      recommendations: view.recommendations.map((row, i) => (
        i ? row : { ...row, score: 101 })),
    },
  ]) {
    const broken = new AgentEscrowClient({
      readClient: {
        readContract: async () => JSON.stringify(brokenView),
      },
    });
    await assert.rejects(
      () => broken.recommendedDeals(SELLER),
      (error) => error.code === 'read_failed',
    );
  }
});

test('exportRecommendedDeals derives from deal pages', async () => {
  const deals = board().map((row) => dealFixture(row.deal_id,
    { ...row, amount_wei: row.total_amount_wei,
      locked_amount_wei: row.total_amount_wei }));
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName, args }) => {
        assert.equal(functionName, 'get_deals');
        const [offset, limit] = args.map(Number);
        return JSON.stringify(
          [...deals].sort((a, b) => b.deal_id - a.deal_id)
            .slice(offset, offset + limit),
        );
      },
    },
  });
  const view = await client.exportRecommendedDeals(SELLER,
    { now: NOW, limit: 1 });
  assert.equal(view.total, 2);
  assert.equal(view.recommendations.length, 1);
  assert.equal(view.recommendations[0].score, 82);
});

test('CLI recommended help and address validation', async () => {
  let out = '';
  let err = '';
  const io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    env: {},
  };
  assert.equal(await run(['recommended', '--help'], io), 0);
  assert.match(out, /agent-escrow recommended --address/);
  out = '';
  assert.equal(await run(
    ['recommended', '--address', 'nope'], io), 2);
  assert.match(err, /address/);
});
