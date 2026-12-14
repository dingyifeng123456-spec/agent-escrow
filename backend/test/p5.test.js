'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../src/db');
const { normalizeDeal } = require('../src/normalize');
const { MockSource } = require('../src/mock');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const BUYER_B = '0x1111111111111111111111111111111111111111';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';

function deal(dealId, milestones, extra = {}) {
  return normalizeDeal(Object.assign({
    deal_id: dealId,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'CANCELLED',
    total_amount_wei: '1000',
    milestones,
  }, extra));
}

test('sellerStats counts abandoned as a 0 percent recorded result', () => {
  const store = new Store(':memory:');
  store.upsertDeal(deal(0, [{
    index: 0, amount_wei: '1000', state: 'CANCELLED',
    outcome: 'abandoned', disputed: true, seller_percent: 0,
  }]), 1);
  store.upsertDeal(deal(1, [{
    index: 0, amount_wei: '1000', state: 'RELEASED',
    outcome: 'accepted', disputed: false, seller_percent: 100,
  }], { state: 'RELEASED' }), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.abandoned_count, 1);
  assert.equal(stats.completed, 2);
  assert.equal(stats.recorded_count, 2);
  assert.equal(stats.disputed, 1);
  assert.equal(stats.avg_seller_percent, 50);
  assert.equal(stats.scored_amount_wei, '2000');
  assert.equal(stats.successful_count, 1);
  assert.equal(stats.successful_distinct_buyers, 1);
  assert.equal(stats.successful_scored_amount_wei, '1000');
  store.close();
});

test('sellerStats counts mutual cancellation at 0 percent', () => {
  const store = new Store(':memory:');
  store.upsertDeal(deal(0, [{
    index: 0, amount_wei: '500', state: 'CANCELLED',
    outcome: 'cancelled', disputed: false, seller_percent: 0,
  }]), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.cancelled_count, 1);
  assert.equal(stats.recorded_count, 1);
  assert.equal(stats.avg_seller_percent, 0);
  assert.equal(stats.successful_count, 0);
  store.close();
});

test('sellerStats: successful needs a seller share of at least 50 percent', () => {
  const store = new Store(':memory:');
  const settled = (dealId, outcome, sellerPercent, extra = {}) =>
    store.upsertDeal(deal(dealId, [Object.assign({
      index: 0, amount_wei: '1000', state: 'SETTLED',
      outcome, disputed: false, seller_percent: sellerPercent,
    }, extra)], { state: 'SETTLED' }), 1);
  settled(0, 'judged', 25); // low-share verdict: completes, not successful
  settled(1, 'settlement', 49); // just under the floor
  settled(2, 'settlement', 50); // exactly at the floor
  settled(3, 'judged', 75);
  settled(4, 'fallback', 50); // fallback split is never successful
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.completed, 5);
  assert.equal(stats.recorded_count, 5);
  assert.equal(stats.successful_count, 2);
  assert.equal(stats.successful_distinct_buyers, 1);
  // Earned share of the two successful results only: 500 + 750.
  assert.equal(stats.successful_scored_amount_wei, '1250');
  // Low-share and fallback results still earn in full.
  assert.equal(stats.earned_wei, '2490');
  assert.equal(stats.scored_amount_wei, '5000');
  store.close();
});

test('sellerStats: one buyer contributes at most three successful results', () => {
  const store = new Store(':memory:');
  // Five successful results from one buyer, inserted out of
  // closing order: the cap keeps the first three that closed
  // (amounts 100, 200, 300 at 100%), not the first three stored.
  const amountsByClose = [100, 200, 300, 4000, 5000];
  const insertOrder = [4, 2, 0, 3, 1];
  for (const closeRank of insertOrder) {
    store.upsertDeal(deal(closeRank, [{
      index: 0,
      amount_wei: String(amountsByClose[closeRank]),
      state: 'RELEASED',
      outcome: 'accepted',
      disputed: false,
      seller_percent: 100,
      closed_at: 1000 + closeRank,
    }], { state: 'RELEASED' }), 1);
  }
  // A second buyer's successful result counts in full.
  store.upsertDeal(deal(5, [{
    index: 0, amount_wei: '700', state: 'SETTLED',
    outcome: 'settlement', disputed: false, seller_percent: 50,
    closed_at: 2000,
  }], { state: 'SETTLED', buyer: BUYER_B }), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.completed, 6);
  assert.equal(stats.recorded_count, 6);
  assert.equal(stats.successful_count, 4); // 3 capped + 1 other buyer
  assert.equal(stats.successful_distinct_buyers, 2);
  // First three closed from BUYER (100 + 200 + 300) plus half of
  // BUYER_B's 700; the over-cap 4000 + 5000 stay out.
  assert.equal(stats.successful_scored_amount_wei, '950');
  // Over-cap repeats still complete and earn in full.
  assert.equal(stats.earned_wei, '9950');
  assert.equal(stats.distinct_buyers, 2);
  store.close();
});

const GEN = 1000000000000000000n;
const CAP = 10n * GEN; // MAX_REPUTATION_AMOUNT_PER_BUYER_WEI

test('sellerStats: one buyer counts at most 10 GEN of reputation value', () => {
  const store = new Store(':memory:');
  const accepted = (dealId, buyer, amountWei, closedAt) =>
    store.upsertDeal(deal(dealId, [{
      index: 0, amount_wei: amountWei.toString(10), state: 'RELEASED',
      outcome: 'accepted', disputed: false, seller_percent: 100,
      closed_at: closedAt,
    }], { state: 'RELEASED', buyer }), 1);
  // One outsized wash result counts at most the cap toward the
  // successful total and the weighted average, however large it
  // was; the lifetime totals still record it in full.
  accepted(0, BUYER, 100n * CAP, 1000);
  // A second buyer's failure at exactly the cap balances the wash
  // deal in the weighted average (uncapped it would still read
  // 99), and a further success from the wash buyer adds no
  // counted value at all, though it still counts as successful.
  store.upsertDeal(deal(1, [{
    index: 0, amount_wei: CAP.toString(10), state: 'CANCELLED',
    outcome: 'timeout', disputed: false, seller_percent: 0,
    closed_at: 2000,
  }], { buyer: BUYER_B }), 1);
  accepted(2, BUYER, 100n * CAP, 3000);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.recorded_count, 3);
  assert.equal(stats.completed, 2);
  assert.equal(stats.timeout_count, 1);
  assert.equal(stats.successful_count, 2);
  assert.equal(stats.successful_distinct_buyers, 1);
  assert.equal(stats.distinct_buyers, 2);
  assert.equal(stats.successful_scored_amount_wei, CAP.toString(10));
  assert.equal(stats.weighted_scored_amount_wei, (2n * CAP).toString(10));
  assert.equal(stats.weighted_earned_wei, CAP.toString(10));
  assert.equal(stats.weighted_avg_seller_percent, 50);
  assert.equal(stats.earned_wei, (200n * CAP).toString(10));
  assert.equal(stats.scored_amount_wei, (201n * CAP).toString(10));
  store.close();
});

test('sellerStats: a partly counted result scales its earned share', () => {
  const store = new Store(':memory:');
  // 6 GEN counted in full, then an 8 GEN half-share settlement of
  // which only the remaining 4 GEN of scored value counts,
  // carrying 2 GEN of counted earned value, so the result's
  // percent is preserved in what counts.
  store.upsertDeal(deal(0, [{
    index: 0, amount_wei: (6n * GEN).toString(10), state: 'RELEASED',
    outcome: 'accepted', disputed: false, seller_percent: 100,
    closed_at: 1000,
  }], { state: 'RELEASED' }), 1);
  store.upsertDeal(deal(1, [{
    index: 0, amount_wei: (8n * GEN).toString(10), state: 'SETTLED',
    outcome: 'settlement', disputed: false, seller_percent: 50,
    closed_at: 2000,
  }], { state: 'SETTLED' }), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.weighted_scored_amount_wei, CAP.toString(10));
  assert.equal(stats.weighted_earned_wei, (8n * GEN).toString(10));
  assert.equal(stats.weighted_avg_seller_percent, 80);
  // Successful earned value caps the same way: 6 + 4 of the 4
  // earned, so the total stops at the cap.
  assert.equal(stats.successful_count, 2);
  assert.equal(stats.successful_scored_amount_wei, CAP.toString(10));
  assert.equal(stats.earned_wei, CAP.toString(10));
  assert.equal(stats.scored_amount_wei, (14n * GEN).toString(10));
  store.close();

  // The proportional scaling floors, as on-chain: with 1 wei of
  // headroom left, a 3-wei half-share result (1 wei earned)
  // counts 1 wei scored and 1 * 1 / 3 = 0 wei earned.
  const dust = new Store(':memory:');
  dust.upsertDeal(deal(0, [{
    index: 0, amount_wei: (CAP - 1n).toString(10), state: 'RELEASED',
    outcome: 'accepted', disputed: false, seller_percent: 100,
    closed_at: 1000,
  }], { state: 'RELEASED' }), 1);
  dust.upsertDeal(deal(1, [{
    index: 0, amount_wei: '3', state: 'SETTLED',
    outcome: 'settlement', disputed: false, seller_percent: 50,
    closed_at: 2000,
  }], { state: 'SETTLED' }), 1);
  const dustStats = dust.sellerStats(SELLER);
  assert.equal(dustStats.weighted_scored_amount_wei, CAP.toString(10));
  assert.equal(dustStats.weighted_earned_wei, (CAP - 1n).toString(10));
  dust.close();
});

test('sellerStats: the 10 GEN cap accumulates across one buyer\'s results', () => {
  const store = new Store(':memory:');
  const accepted = (dealId, buyer, closedAt) =>
    store.upsertDeal(deal(dealId, [{
      index: 0, amount_wei: (6n * GEN).toString(10), state: 'RELEASED',
      outcome: 'accepted', disputed: false, seller_percent: 100,
      closed_at: closedAt,
    }], { state: 'RELEASED', buyer }), 1);
  // Three 6 GEN successes from one buyer: the counted value stops
  // at 10 GEN (6 + 4 + 0) in both totals, while the count cap
  // still admits all three. A fourth success from that buyer
  // grows neither the count nor the value.
  accepted(0, BUYER, 1000);
  accepted(1, BUYER, 2000);
  accepted(2, BUYER, 3000);
  accepted(3, BUYER, 4000);
  // A different buyer contributes again, count and value alike.
  accepted(4, BUYER_B, 5000);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.completed, 5);
  assert.equal(stats.successful_count, 4); // 3 capped + 1 other buyer
  assert.equal(stats.successful_distinct_buyers, 2);
  assert.equal(
    stats.successful_scored_amount_wei, (16n * GEN).toString(10),
  );
  assert.equal(stats.weighted_scored_amount_wei, (16n * GEN).toString(10));
  assert.equal(stats.weighted_earned_wei, (16n * GEN).toString(10));
  assert.equal(stats.weighted_avg_seller_percent, 100);
  // Over-cap repeats still complete and earn in full.
  assert.equal(stats.earned_wei, (30n * GEN).toString(10));
  assert.equal(stats.scored_amount_wei, (30n * GEN).toString(10));
  store.close();
});

test('sellerStats: disputed counts only buyer-opened disputes', () => {
  const store = new Store(':memory:');
  const settled = (dealId, extra) =>
    store.upsertDeal(deal(dealId, [Object.assign({
      index: 0, amount_wei: '1000', state: 'SETTLED',
      outcome: 'judged', seller_percent: 75,
    }, extra)], { state: 'SETTLED' }), 1);
  // Buyer disputed, then withdrew and settled: ever_disputed
  // survives, so the result still counts as disputed.
  settled(0, { disputed: false, ever_disputed: true, dispute_source: '' });
  // Review-timeout dispute only: the buyer never disputed.
  settled(1, {
    disputed: true, ever_disputed: false, dispute_source: 'review_timeout',
  });
  // Buyer disputed and withdrew, then the review window lapsed
  // into a timeout dispute: the earlier buyer dispute stands.
  settled(2, {
    disputed: true, ever_disputed: true, dispute_source: 'review_timeout',
  });
  // Legacy payload with neither field: the disputed flag is the
  // only attribution available, as in the contract fallback.
  settled(3, { disputed: true });
  // Abandoned after a review-timeout dispute: still not the
  // buyer's dispute.
  store.upsertDeal(deal(4, [{
    index: 0, amount_wei: '1000', state: 'CANCELLED',
    outcome: 'abandoned', disputed: true, ever_disputed: false,
    dispute_source: 'review_timeout', seller_percent: 0,
  }]), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.recorded_count, 5);
  assert.equal(stats.disputed, 3);
  store.close();
});

test('normalizeDeal materializes ever_disputed from the dispute source', () => {
  const milestoneOf = (extra) => deal(0, [Object.assign({
    index: 0, amount_wei: '1000', state: 'DISPUTED',
  }, extra)], { state: 'DISPUTED' }).milestones[0];
  // A review-timeout dispute alone never attributes to the buyer.
  assert.equal(milestoneOf({
    disputed: true, dispute_source: 'review_timeout',
  }).ever_disputed, false);
  // A buyer-opened dispute does, even without the explicit flag.
  assert.equal(milestoneOf({
    disputed: true, dispute_source: 'buyer',
  }).ever_disputed, true);
  // An explicit flag wins over the current source: a withdrawn
  // buyer dispute followed by a timeout dispute stays attributed.
  assert.equal(milestoneOf({
    disputed: true, ever_disputed: true, dispute_source: 'review_timeout',
  }).ever_disputed, true);
  assert.equal(milestoneOf({
    disputed: true, ever_disputed: false, dispute_source: 'buyer',
  }).ever_disputed, false);
  // Legacy payloads with neither field keep the disputed flag.
  assert.equal(milestoneOf({ disputed: true }).ever_disputed, true);
  assert.equal(milestoneOf({ disputed: false }).ever_disputed, false);
  assert.equal(milestoneOf({}).ever_disputed, false);
  assert.equal(milestoneOf({}).disputed, false);
});

test('normalizeDeal keeps rating-floor, settlement and extension fields', () => {
  const normalized = normalizeDeal(deal(0, [{
    index: 0, amount_wei: '1000', state: 'DISPUTED',
    dispute_source: 'review_timeout',
    dispute_response_count: 2,
    settlement_nonce: 3,
    settlement_proposals_by_buyer: 1,
    settlement_proposals_by_seller: 2,
    delivery_extension_count: 2,
    delivery_extended_seconds: 4 * 24 * 3600,
    activated_at: 1700003600,
    first_activated_at: 1700000000,
  }], {
    state: 'DISPUTED',
    min_distinct_buyers: 4,
    min_successful_scored_amount_wei: '12345',
    cancel_request_count: 1,
  }));
  assert.equal(normalized.min_distinct_buyers, 4);
  assert.equal(normalized.min_successful_scored_amount_wei, '12345');
  assert.equal(normalized.cancel_request_count, 1);
  const m = normalized.milestones[0];
  assert.equal(m.dispute_source, 'review_timeout');
  assert.equal(m.dispute_response_count, 2);
  assert.equal(m.settlement_nonce, 3);
  assert.equal(m.settlement_proposals_by_buyer, 1);
  assert.equal(m.settlement_proposals_by_seller, 2);
  assert.equal(m.delivery_extension_count, 2);
  assert.equal(m.delivery_extended_seconds, 4 * 24 * 3600);
  // first_activated_at passes through untouched (it anchors the
  // cancellation halfway point across revision rounds).
  assert.equal(m.first_activated_at, 1700000000);
  // Payloads from deployments without extend_delivery_deadline
  // omit the fields; they materialize as 0 / 0, never undefined.
  const legacy = normalizeDeal(deal(1, [{
    index: 0, amount_wei: '1000', state: 'OPEN',
  }], { state: 'OPEN' })).milestones[0];
  assert.equal(legacy.delivery_extension_count, 0);
  assert.equal(legacy.delivery_extended_seconds, 0);
  // Same for first_activated_at: absent means 0, never undefined.
  assert.equal(legacy.first_activated_at, 0);
  // A malformed count cannot smuggle a negative or float through.
  const malformed = normalizeDeal(deal(2, [{
    index: 0, amount_wei: '1000', state: 'OPEN',
    delivery_extension_count: -1,
    delivery_extended_seconds: '604800',
    first_activated_at: -5,
  }], { state: 'OPEN' })).milestones[0];
  assert.equal(malformed.delivery_extension_count, 0);
  assert.equal(malformed.delivery_extended_seconds, 604800);
  // A negative or non-numeric first_activated_at cannot smuggle
  // through either; a numeric string parses like other timestamps.
  assert.equal(malformed.first_activated_at, 0);
  assert.equal(normalizeDeal(deal(3, [{
    index: 0, amount_wei: '1000', state: 'OPEN',
    first_activated_at: '1700000000',
  }], { state: 'OPEN' })).milestones[0].first_activated_at, 1700000000);
  assert.equal(normalizeDeal(deal(4, [{
    index: 0, amount_wei: '1000', state: 'OPEN',
    first_activated_at: 'not-a-time',
  }], { state: 'OPEN' })).milestones[0].first_activated_at, 0);
});

test('mock stats carry the milestone minimum', () => {
  const source = new MockSource();
  const stats = source.stats();
  assert.equal(stats.min_milestone_amount_wei, '1000000000000000');
  // The demo OPEN deal shows one buyer-granted extension, in the
  // milestone fields and as a delivery_deadline_extended entry.
  const open = source.deals.find((d) => d.deal_id === 2);
  assert.equal(open.milestones[0].delivery_extension_count, 1);
  assert.equal(open.milestones[0].delivery_extended_seconds, 24 * 3600);
  const extended = source.activity.filter(
    (entry) => entry.action === 'delivery_deadline_extended',
  );
  assert.equal(extended.length, 1);
  assert.equal(extended[0].deal_id, 2);
  assert.match(extended[0].detail, /^extension_seconds=86400 delivery_deadline=\d+$/);
});

const { loadConfig } = require('../src/config');
const { WebhookDispatcher } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };

function webhookConfig(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 1,
    webhookTimeoutMs: 1000,
  }, overrides));
}

function addHook(store) {
  store.createWebhook({
    id: 'wh-1',
    url: 'http://127.0.0.1:9/hook',
    secret: 's'.repeat(24),
    events: ['*'],
    address: null,
    createdAt: 1,
  });
}

test('dropped deliveries burn sequence numbers, leaving a visible gap', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addHook(store);
  const dispatcher = new WebhookDispatcher(
    store, webhookConfig({ webhookMaxPendingPerWebhook: 1 }),
    { logger: silent },
  );
  t.after(() => dispatcher.stop(1000));
  const events = Array.from({ length: 3 }, () => [
    'deal.state_changed',
    { deal: { deal_id: 0, buyer: BUYER, seller: SELLER } },
  ]);
  const outcome = dispatcher.enqueueMany(events, { kick: false });
  assert.equal(outcome.records.length, 1);
  assert.equal(outcome.dropped, 2);
  const rows = store.listDeliveries('wh-1', 10, 0).deliveries;
  const seqs = rows.map((r) => r.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3]);
  const dropped = rows.filter((r) => r.status === 'failed');
  assert.equal(dropped.length, 2);
  assert.match(dropped[0].last_error, /dropped/);
  // The next real delivery continues after the gap.
  assert.equal(store.nextDeliverySequence('wh-1'), 4);
});

test('a 3xx receiver response fails immediately without retries', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addHook(store);
  let calls = 0;
  const dispatcher = new WebhookDispatcher(store, webhookConfig(), {
    logger: silent,
    fetchImpl: async () => {
      calls += 1;
      return { status: 301, headers: { get: () => null }, body: null };
    },
  });
  t.after(() => dispatcher.stop(1000));
  const record = await dispatcher.deliver(
    store.getWebhook('wh-1'), 'webhook.test', {},
  );
  assert.equal(record.status, 'failed');
  assert.equal(calls, 1);
});
