'use strict';

// Round 56: recommended deals. The ranked live listings
// for one seller (get_recommended_deals, interface 20;
// successful-completion history from interface 21)
// derive from the mirrored deals: personal points from
// successfully completed / bid-on tags, repeat buyers
// and typical
// amount, generic points from freshness, competition and
// runway, each row naming its reasons.
// /api/users/:address/recommendations serves the shape.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildRecommendations,
} = require('../src/recommendations');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const OUTSIDER = '0x3333333333333333333333333333333333333333';
const ZERO = '0x0000000000000000000000000000000000000000';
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
      index: 0, state: 'RELEASED', outcome: 'accepted',
      overall_seller_percent: 100,
    }],
    created_at: NOW,
    listing_deadline: 0,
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

test('recommendations rank personal matches first', () => {
  const deals = [
    deal(0),
    deal(1),
    listing(2, { title: 'Logo job' }),
    listing(3, {
      buyer: OUTSIDER,
      title: 'Data job',
      tags: ['data-entry'],
      total_amount_wei: (3000n * UNIT).toString(),
    }),
    // The seller's own listing never recommends itself.
    listing(4, { buyer: SELLER, title: 'Own job' }),
    // Already bid on: excluded, but tag interest counts.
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
  const view = buildRecommendations(deals, SELLER, { now: NOW });
  assert.equal(view.address, SELLER);
  assert.equal(view.scanned_deals, 6);
  assert.equal(view.scan_limit, 500);
  assert.equal(view.history_deals, 2);
  assert.equal(view.interest_deals, 1);
  assert.equal(view.personalized, true);
  assert.equal(view.total, 2);
  const [match, other] = view.recommendations;
  assert.equal(match.deal_id, 2);
  // Tag 15 + repeat buyer 12 + amount fit 10 + generic 45.
  assert.equal(match.score, 82);
  assert.deepEqual(match.matched_tags, ['logo']);
  assert.equal(match.buyer_repeat_deals, 2);
  assert.deepEqual(match.reasons, [
    'tag_match', 'repeat_buyer', 'amount_fit', 'fresh',
    'low_competition', 'long_runway',
  ]);
  assert.equal(other.deal_id, 3);
  assert.equal(other.score, 45);
  assert.deepEqual(other.reasons, [
    'fresh', 'low_competition', 'long_runway',
  ]);
  const page = buildRecommendations(deals, SELLER, {
    now: NOW, offset: 1, limit: 1,
  });
  assert.equal(page.total, 2);
  assert.deepEqual(
    page.recommendations.map((row) => row.deal_id), [3],
  );
  // The zero address ranks generically over every live
  // listing; the bid-carrying budget listing loses three
  // competition points.
  // Interface 27: amount fit reads a budget listing's
  // whole range -- a 100..3000 range against a 300 median
  // holds a bid inside the half-to-double band, where
  // the funded top alone (3000) never fit.
  const ranged = buildRecommendations([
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
  const anon = buildRecommendations(deals, ZERO, { now: NOW });
  assert.equal(anon.personalized, false);
  assert.equal(anon.total, 4);
  assert.deepEqual(
    anon.recommendations.map((row) => row.score),
    [45, 45, 45, 42],
  );
  // Interface 30: a budget listing whose active bid book
  // stands at the cap drops out; one declined bid frees
  // the slot and it ranks again.
  const fullBook = listing(9, {
    buyer: OUTSIDER,
    total_amount_wei: (1000n * UNIT).toString(),
    budget_min_wei: (500n * UNIT).toString(),
    budget_max_wei: (1000n * UNIT).toString(),
    bids: Array.from({ length: 50 }, (_, i) => ({
      seller: `0x${(0x1000 + i).toString(16).padStart(40, '0')}`,
      amount_wei: (800n * UNIT).toString(),
      note: 'Pitch.', status: 'active',
      placed_at: NOW, updated_at: NOW, revisions: 1,
    })),
  });
  assert.equal(
    buildRecommendations([fullBook], SELLER, { now: NOW })
      .total, 0);
  assert.equal(buildRecommendations([{
    ...fullBook,
    bids: fullBook.bids.map((bid, i) => (
      i ? bid : { ...bid, status: 'rejected' })),
  }], SELLER, { now: NOW }).total, 1);
});

test('cold, expired, capped and poisoned inputs', () => {
  const deals = [
    listing(0, { listing_deadline: NOW - 1 }),
    listing(1, { title: 'Fresh job' }),
    // Poisoned rows contribute nothing.
    listing(2, { total_amount_wei: '0' }),
    listing(3, { buyer: 'nope' }),
    listing(1, { title: 'Duplicate id' }),
    null,
    { deal_id: 'x' },
  ];
  const view = buildRecommendations(deals, OUTSIDER, { now: NOW });
  assert.equal(view.personalized, false);
  assert.equal(view.total, 1);
  assert.equal(view.recommendations[0].deal_id, 1);
  assert.equal(view.recommendations[0].score, 45);
  // A failed settlement earns no history (interface
  // 21): the fallback / 0-percent deals below add no
  // tag, repeat-buyer or amount signal.
  const failedHistory = buildRecommendations([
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
  // Five completions from one buyer count three toward
  // history; the repeat count stays raw.
  const wash = [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
    total_amount_wei: (BigInt(amount) * UNIT).toString(),
  }));
  wash.push(listing(5, {
    total_amount_wei: (400n * UNIT).toString(),
  }));
  const capped = buildRecommendations(wash, SELLER, { now: NOW });
  assert.equal(capped.history_deals, 3);
  assert.equal(capped.recommendations[0].buyer_repeat_deals, 5);
  assert.equal(capped.recommendations[0].score, 85);
  // A won bid counts its tags once (interface 23): the
  // completed deal below is both history and bid
  // interest, but one deal is one tag signal -- five
  // points, not ten for the same completed work.
  const wonBid = buildRecommendations([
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
  // Tag 5 (once) + amount fit 10 + generic 45.
  assert.equal(wonBid.recommendations[0].score, 60);
  // Interface 24: a withdrawn bid is no interest, and
  // the per-buyer history cap cannot be bypassed through
  // interest -- the oldest completion below is capped
  // out of history, so its distinct tag must not
  // re-enter as bid interest.
  const withdrawn = buildRecommendations([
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
  assert.deepEqual(
    withdrawn.recommendations.map((row) => row.score),
    [45, 45],
  );
  // Interface 25: a buyer-rejected bid still counts as
  // interest (only the seller's own withdrawal revokes
  // it), is no active competition, and the listing ranks
  // for that seller again since they may re-bid.
  const rejected = buildRecommendations([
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
  const cappedWon = buildRecommendations([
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
  // Tag 15 (three counted) + amount fit 10 + generic 45;
  // the capped deal's tag adds nothing.
  assert.equal(cappedWon.recommendations[0].score, 70);
  // A malformed viewer reads as the zero address here;
  // the route answers 400 before deriving.
  const generic = buildRecommendations(deals, 'nope', { now: NOW });
  assert.equal(generic.address, ZERO);
});

async function startApp(t) {
  const app = await createApp(loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
  }), silent);
  const address = await app.listen();
  t.after(() => app.close());
  return `http://127.0.0.1:${address.port}`;
}

test('recommendations route over the mock board', async (t) => {
  const base = await startApp(t);
  const seller = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
  const res = await fetch(
    `${base}/api/users/${seller}/recommendations`,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.address, seller);
  assert.equal(body.scan_limit, 500);
  assert.ok(body.scanned_deals >= body.total);
  // The mock seller completed the governance-copy deal
  // and holds an active bid on the listed governance
  // summary, so that listing is already engaged and
  // excluded rather than recommended back.
  assert.ok(body.history_deals >= 1);
  assert.equal(body.personalized, true);
  assert.ok(body.recommendations.every(
    (row) => row.score >= 0 && row.score <= 100
      && Array.isArray(row.reasons),
  ));
  assert.ok(body.contract && body.chain_id);
  const anon = await (await fetch(
    `${base}/api/users/${ZERO}/recommendations`,
  )).json();
  assert.equal(anon.personalized, false);
  assert.ok(anon.total >= 1);
  const bad = await fetch(
    `${base}/api/users/not-an-address/recommendations`,
  );
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.param, 'address');
  const bogus = await fetch(
    `${base}/api/users/${seller}/recommendations?bogus=1`,
  );
  assert.equal(bogus.status, 400);
  assert.equal((await bogus.json()).error.param, 'bogus');
  const wrongMethod = await fetch(
    `${base}/api/users/${seller}/recommendations`,
    { method: 'POST' },
  );
  assert.equal(wrongMethod.status, 405);
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes(
    'GET /api/users/:address/recommendations?limit=&offset=',
  ));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/users/{address}/recommendations'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getUserRecommendations');
  assert.ok(openapi.components.schemas.Recommendations);
  assert.ok(openapi.components.schemas.RecommendedDeal);
});
