'use strict';

// Round 49: budget-range listings. The buyer funds the top
// of the range, sellers bid inside it, the buyer picks one
// bid (interface 13); the bid book derives from the mirrored
// deal with the contract get_bids semantics.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { buildBids } = require('../src/bids');
const {
  normalizeDeal, normalizeBids, ACTIVITY_ACTIONS,
} = require('../src/normalize');
const { buildDealTemplate } = require('../src/template');
const { MockSource } = require('../src/mock');
const { matchesSubscription } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const SELLER_B = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const ZERO = '0x0000000000000000000000000000000000000000';
const GEN = 10n ** 18n;

function rawBid(seller, genPercent, status = 'active') {
  return {
    seller,
    amount_wei: ((GEN * BigInt(genPercent)) / 100n).toString(),
    note: 'Pitch.',
    status,
    placed_at: 100,
    updated_at: 100,
    revisions: 1,
  };
}

test('bid book derives counts and standing price bounds', () => {
  const deal = normalizeDeal({
    deal_id: 7, buyer: BUYER, seller: ZERO, state: 'LISTED',
    budget_min_wei: ((GEN * 3n) / 10n).toString(),
    budget_max_wei: (GEN / 2n).toString(),
    bids: [
      rawBid(SELLER, 42),
      rawBid(SELLER_B, 38),
      rawBid(OTHER, 35, 'withdrawn'),
    ],
  });
  assert.equal(deal.is_budget_range, true);
  assert.equal(deal.bid_count, 3);
  assert.equal(deal.active_bid_count, 2);
  const book = buildBids(deal, {});
  assert.equal(book.total, 3);
  assert.equal(book.active_count, 2);
  // The withdrawn 0.35 bid bounds nothing.
  assert.equal(book.lowest_active_wei, ((GEN * 38n) / 100n).toString());
  assert.equal(book.highest_active_wei, ((GEN * 42n) / 100n).toString());
  const page = buildBids(deal, { offset: 2, limit: 1 });
  assert.equal(page.bids.length, 1);
  assert.equal(page.bids[0].seller, OTHER);
  // Interface 25: a buyer-rejected bid stays in the book
  // marked rejected, bounds no standing price and frees
  // its active slot.
  const declined = buildBids(normalizeDeal({
    deal_id: 8, buyer: BUYER, seller: ZERO, state: 'LISTED',
    budget_min_wei: ((GEN * 3n) / 10n).toString(),
    budget_max_wei: (GEN / 2n).toString(),
    bids: [rawBid(SELLER, 42), rawBid(SELLER_B, 35, 'rejected')],
  }), {});
  assert.equal(declined.total, 2);
  assert.equal(declined.active_count, 1);
  assert.equal(declined.lowest_active_wei,
    ((GEN * 42n) / 100n).toString());
  assert.equal(declined.bids[1].status, 'rejected');
  // Template carries the range beside the agreed terms.
  const template = buildDealTemplate(deal);
  assert.equal(template.budget_min_wei, deal.budget_min_wei);
  assert.equal(template.budget_max_wei, deal.budget_max_wei);
  // Interface 26: accepting a bid does not rewrite a
  // withdrawn / rejected tombstone's updated_at -- the
  // exit keeps the instant it happened at, while the
  // accepted and not-selected entries move to now. The
  // mock simulate replay carries the same rule.
  const mock = new MockSource();
  const listed = mock.deals.find((d) => d.deal_id === 1);
  listed.bids.push(
    { ...rawBid(OTHER, 35, 'withdrawn'), updated_at: 111 },
    {
      ...rawBid('0x4444444444444444444444444444444444444444',
        36, 'rejected'),
      updated_at: 222,
    },
  );
  const accepted = mock.simulate(1);
  const bySeller = new Map(
    accepted.bids.map((bid) => [bid.seller, bid]));
  assert.equal(bySeller.get(OTHER).status, 'withdrawn');
  assert.equal(bySeller.get(OTHER).updated_at, 111);
  const declinedBid = bySeller.get(
    '0x4444444444444444444444444444444444444444');
  assert.equal(declinedBid.status, 'rejected');
  assert.equal(declinedBid.updated_at, 222);
  const winner = accepted.bids.find(
    (bid) => bid.status === 'accepted');
  const loser = accepted.bids.find(
    (bid) => bid.status === 'not_selected');
  assert.ok(winner.updated_at > 222);
  assert.equal(loser.updated_at, winner.updated_at);
  // Interface 27: the funded top above the winning
  // price is named on the deal and the book -- 0.5 GEN
  // funded, 0.38 winning bid, 0.12 refunded.
  assert.equal(accepted.budget_excess_refunded_wei,
    ((GEN * 12n) / 100n).toString());
  const won = normalizeDeal({
    deal_id: 9, buyer: BUYER, seller: SELLER_B,
    seller_assigned: true, state: 'OPEN',
    total_amount_wei: ((GEN * 38n) / 100n).toString(),
    budget_min_wei: ((GEN * 3n) / 10n).toString(),
    budget_max_wei: (GEN / 2n).toString(),
    bids: [rawBid(SELLER_B, 38, 'accepted')],
  });
  assert.equal(won.budget_excess_refunded_wei,
    ((GEN * 12n) / 100n).toString());
  assert.equal(buildBids(won, {}).budget_excess_refunded_wei,
    ((GEN * 12n) / 100n).toString());
  assert.equal(deal.budget_excess_refunded_wei, '0');
  // Interface 27: an expired listing closes its book --
  // standing bids read listing_closed stamped with the
  // closure instant, tombstones keep their exit instant.
  const expiring = new MockSource();
  const expiringDeal = expiring.deals
    .find((d) => d.deal_id === 1);
  expiringDeal.listing_deadline = 1;
  expiringDeal.bids.push(
    { ...rawBid(OTHER, 35, 'withdrawn'), updated_at: 111 });
  const expired = expiring.simulate(1);
  assert.equal(expired.state, 'CANCELLED');
  const closedBids = expired.bids
    .filter((bid) => bid.status === 'listing_closed');
  assert.equal(closedBids.length, 2);
  assert.ok(closedBids.every(
    (bid) => bid.updated_at > 111
      && bid.updated_at === closedBids[0].updated_at));
  assert.equal(expired.bids
    .find((bid) => bid.seller === OTHER).updated_at, 111);
  assert.equal(expired.active_bid_count, 0);
});

test('normalize drops bids the contract would never write', () => {
  const bids = normalizeBids([
    rawBid(SELLER, 42),
    rawBid(SELLER.toUpperCase().replace('0X', '0x'), 40), // repeat
    rawBid(ZERO, 40),
    { ...rawBid(SELLER_B, 40), amount_wei: '0' },
    { ...rawBid(OTHER, 40), status: 'pending' },
    'junk',
  ]);
  assert.equal(bids.length, 1);
  assert.equal(bids[0].seller, SELLER);
  // A legacy payload reads as a fixed-price deal, empty book.
  const legacy = normalizeDeal({
    deal_id: 1, buyer: BUYER, seller: SELLER, state: 'OPEN',
  });
  assert.equal(legacy.is_budget_range, false);
  assert.equal(legacy.budget_min_wei, '0');
  assert.deepEqual(legacy.bids, []);
  const book = buildBids(legacy, {});
  assert.equal(book.total, 0);
  assert.equal(book.lowest_active_wei, null);
  for (const action of [
    'bid_placed', 'bid_withdrawn', 'bid_accepted', 'bid_rejected',
  ]) {
    assert.ok(ACTIVITY_ACTIONS.includes(action), action);
  }
});

test('address-filtered webhooks reach the bidder', () => {
  const deal = {
    buyer: BUYER, seller: ZERO, seller_assigned: false,
  };
  const sub = (address) => ({ events: ['activity'], address });
  const placed = {
    activity: {
      action: 'bid_placed', actor: SELLER,
      detail: 'amount_wei=420000000000000000',
    },
  };
  assert.equal(
    matchesSubscription(sub(SELLER), 'activity', deal, null, placed),
    true,
  );
  assert.equal(
    matchesSubscription(sub(BUYER), 'activity', deal, null, placed),
    true,
  );
  assert.equal(
    matchesSubscription(sub(OTHER), 'activity', deal, null, placed),
    false,
  );
  const accepted = {
    activity: {
      action: 'bid_accepted', actor: BUYER,
      detail: `seller=${SELLER} amount_wei=1 refund_wei=1`,
    },
  };
  assert.equal(
    matchesSubscription(sub(SELLER), 'activity', deal, null, accepted),
    true,
  );
  assert.equal(
    matchesSubscription(sub(OTHER), 'activity', deal, null, accepted),
    false,
  );
  // Interface 25: the declined seller hears the rejection
  // (the detail names them); nobody else does.
  const rejected = {
    activity: {
      action: 'bid_rejected', actor: BUYER,
      detail: `seller=${SELLER} amount_wei=1`,
    },
  };
  assert.equal(
    matchesSubscription(sub(SELLER), 'activity', deal, null, rejected),
    true,
  );
  assert.equal(
    matchesSubscription(sub(OTHER), 'activity', deal, null, rejected),
    false,
  );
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

test('bids route serves the mock book and refuses bad input', async (t) => {
  const base = await startApp(t);
  const res = await fetch(`${base}/api/deals/1/bids`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.is_budget_range, true);
  assert.equal(body.budget_min_wei, ((GEN * 3n) / 10n).toString());
  assert.equal(body.budget_max_wei, (GEN / 2n).toString());
  assert.equal(body.total, 2);
  assert.equal(body.active_count, 2);
  assert.equal(body.lowest_active_wei, ((GEN * 38n) / 100n).toString());
  assert.equal(body.bids[0].seller, SELLER);
  const paged = await (await fetch(
    `${base}/api/deals/1/bids?limit=1&offset=1`,
  )).json();
  assert.equal(paged.bids[0].seller, SELLER_B);
  // The deal payload itself carries the book.
  const deal = await (await fetch(`${base}/api/deals/1`)).json();
  assert.equal(deal.deal.is_budget_range, true);
  assert.equal(deal.deal.active_bid_count, 2);
  // A fixed-price deal answers an empty book, not an error.
  const fixed = await (await fetch(`${base}/api/deals/2/bids`)).json();
  assert.equal(fixed.is_budget_range, false);
  assert.equal(fixed.total, 0);
  assert.equal(fixed.lowest_active_wei, null);

  const cases = [
    ['/api/deals/999/bids', 404, 'id'],
    ['/api/deals/1/bids?limit=0', 400, 'limit'],
    ['/api/deals/1/bids?offset=-1', 400, 'offset'],
    ['/api/deals/1/bids?cursor=x', 400, 'cursor'],
  ];
  for (const [path, status, param] of cases) {
    const bad = await fetch(base + path);
    assert.equal(bad.status, status, path);
    assert.equal((await bad.json()).error.param, param, path);
  }
  const wrongMethod = await fetch(
    `${base}/api/deals/1/bids`, { method: 'POST' },
  );
  assert.equal(wrongMethod.status, 405);

  const activity = await (await fetch(
    `${base}/api/activity?action=bid_placed`,
  )).json();
  assert.equal(activity.activity.length, 2);
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes(
    'GET /api/deals/:id/bids?limit=&offset=',
  ));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/deals/{id}/bids'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getDealBids');
  assert.ok(openapi.components.schemas.Bid);
  assert.ok(openapi.components.schemas.BidBook);
  assert.ok(
    openapi.components.schemas.Deal.required
      .includes('active_bid_count'),
  );
});
