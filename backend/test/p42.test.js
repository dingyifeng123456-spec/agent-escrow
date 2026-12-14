'use strict';

// Round 41 contract sync, backend side: dispute filing
// histories are append-only on-chain (dispute_reason_history
// joins the response/reply histories), so normalization must
// keep them instead of dropping them at the whitelist; and
// reputation buckets follow the outcome -- a timeout,
// abandonment or recorded cancellation feeds the weighted
// average's failure bucket and contributes at most 49 percent
// to the plain and weighted averages, even when a partial
// release already paid most of the milestone. The paid share
// still stands in overall_seller_percent and the lifetime
// earned total.

const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../src/db');
const {
  normalizeDeal, MAX_DISPUTE_HISTORY_ITEMS,
} = require('../src/normalize');
const { buildOpenApiDocument } = require('../src/openapi');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const GEN = 1000000000000000000n;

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

test('normalize keeps the append-only dispute filing histories', () => {
  const normalized = deal(0, [{
    index: 0,
    amount_wei: '1000',
    state: 'DISPUTED',
    dispute_reason: 'second reason',
    dispute_reason_history: [
      { count: 1, text: 'first reason', filed_at: 100 },
      { count: 2, text: 'second reason', filed_at: 300, extra: 'drop' },
    ],
    dispute_response_history: [
      { count: 1, text: 'first response', filed_at: 150 },
      { count: 2, text: 'revised response', filed_at: 200 },
    ],
    dispute_reply_history: [
      { count: 1, text: 'a reply', filed_at: 250 },
    ],
  }], { state: 'DISPUTED' });
  const m = normalized.milestones[0];
  // The withdrawn dispute's reason survives beside the live one.
  assert.deepEqual(m.dispute_reason_history, [
    { count: 1, text: 'first reason', filed_at: 100 },
    { count: 2, text: 'second reason', filed_at: 300 },
  ]);
  assert.deepEqual(m.dispute_response_history, [
    { count: 1, text: 'first response', filed_at: 150 },
    { count: 2, text: 'revised response', filed_at: 200 },
  ]);
  assert.deepEqual(m.dispute_reply_history, [
    { count: 1, text: 'a reply', filed_at: 250 },
  ]);

  // Legacy payloads predate the histories: always materialized
  // as empty, like the flat fields around them.
  const legacy = deal(1, [{
    index: 0, amount_wei: '1000', state: 'OPEN',
  }], { state: 'OPEN' }).milestones[0];
  assert.deepEqual(legacy.dispute_reason_history, []);
  assert.deepEqual(legacy.dispute_response_history, []);
  assert.deepEqual(legacy.dispute_reply_history, []);

  // A non-conforming payload is bounded, not stored whole:
  // junk entries drop, counts/timestamps clamp, text caps at
  // the flat field's cap, and the list itself is capped.
  const junk = deal(2, [{
    index: 0,
    amount_wei: '1000',
    state: 'DISPUTED',
    dispute_reason_history: 'first reason',
    dispute_response_history: [
      null,
      'a response',
      { count: -3, text: 'x'.repeat(5000), filed_at: 'soon' },
      { count: 2, filed_at: 10 },
      ...Array.from({ length: 40 }, (_, i) => ({
        count: i + 3, text: `response ${i}`, filed_at: i,
      })),
    ],
  }], { state: 'DISPUTED' }).milestones[0];
  assert.deepEqual(junk.dispute_reason_history, []);
  assert.equal(
    junk.dispute_response_history.length, MAX_DISPUTE_HISTORY_ITEMS,
  );
  assert.deepEqual(junk.dispute_response_history[0], {
    count: 0, text: 'x'.repeat(4096), filed_at: 0,
  });
});

test('openapi milestone schema carries the filing histories', () => {
  const doc = buildOpenApiDocument({
    version: 'test', contract: '', chainId: 0, source: 'mock',
  });
  const milestone = doc.components.schemas.Milestone;
  for (const field of [
    'dispute_reason_history',
    'dispute_response_history',
    'dispute_reply_history',
  ]) {
    assert.ok(milestone.required.includes(field), field);
    const schema = milestone.properties[field];
    assert.equal(schema.type, 'array', field);
    assert.deepEqual(
      schema.items.required, ['count', 'text', 'filed_at'], field,
    );
  }
});

// One milestone that paid 90 percent out through a partial
// release, then closed the remainder by a failure outcome.
function partialThenFailure(dealId, outcome, closedAt, amount = 1000n) {
  const partial = (amount * 90n) / 100n;
  return deal(dealId, [{
    index: 0,
    amount_wei: (amount - partial).toString(10),
    original_amount_wei: amount.toString(10),
    partial_released_wei: partial.toString(10),
    partial_release_percent: 90,
    partial_release_count: 1,
    overall_seller_percent: 90,
    state: 'CANCELLED',
    outcome,
    disputed: false,
    seller_percent: 0,
    closed_at: closedAt,
  }]);
}

test('failure outcomes cap reputation at 49 after a partial release', () => {
  for (const outcome of ['timeout', 'abandoned', 'cancelled']) {
    const store = new Store(':memory:');
    store.upsertDeal(partialThenFailure(0, outcome, 1000), 1);
    const stats = store.sellerStats(SELLER);
    assert.equal(stats[`${outcome}_count`], 1, outcome);
    assert.equal(stats.recorded_count, 1, outcome);
    // A timeout is recorded but not a completion; the other
    // two complete, as on-chain.
    assert.equal(stats.completed, outcome === 'timeout' ? 0 : 1, outcome);
    // Plain and weighted averages read at most 49, never the
    // 90 percent already paid.
    assert.equal(stats.total_seller_percent, 49, outcome);
    assert.equal(stats.avg_seller_percent, 49, outcome);
    assert.equal(stats.weighted_scored_amount_wei, '1000', outcome);
    assert.equal(stats.weighted_earned_wei, '490', outcome);
    assert.equal(stats.weighted_avg_seller_percent, 49, outcome);
    // The money is not rewritten: lifetime totals and the
    // milestone record still state the 90 percent paid.
    assert.equal(stats.earned_wei, '900', outcome);
    assert.equal(stats.scored_amount_wei, '1000', outcome);
    assert.equal(stats.successful_count, 0, outcome);
    store.close();
  }

  // The same 90 percent reached by settlement is not capped:
  // the cap follows the outcome, not the share.
  const store = new Store(':memory:');
  store.upsertDeal(deal(0, [{
    index: 0,
    amount_wei: '100',
    original_amount_wei: '1000',
    partial_released_wei: '900',
    partial_release_percent: 90,
    partial_release_count: 1,
    overall_seller_percent: 90,
    state: 'SETTLED',
    outcome: 'settlement',
    disputed: false,
    seller_percent: 0,
    closed_at: 1000,
  }], { state: 'SETTLED' }), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.total_seller_percent, 90);
  assert.equal(stats.weighted_earned_wei, '900');
  assert.equal(stats.weighted_avg_seller_percent, 90);
  assert.equal(stats.successful_count, 1);
  store.close();
});

test('a failure outcome cannot hide behind a saturated success cap', () => {
  const store = new Store(':memory:');
  // One buyer saturates the 10 GEN success bucket at 100
  // percent, then the seller abandons a second 10 GEN
  // milestone after a 90 percent partial release. The
  // abandonment feeds the separate failure bucket, so the
  // weighted average moves instead of staying at 100.
  store.upsertDeal(deal(0, [{
    index: 0,
    amount_wei: (10n * GEN).toString(10),
    state: 'RELEASED',
    outcome: 'accepted',
    disputed: false,
    seller_percent: 100,
    closed_at: 1000,
  }], { state: 'RELEASED' }), 1);
  store.upsertDeal(partialThenFailure(1, 'abandoned', 2000, 10n * GEN), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.total_seller_percent, 149);
  assert.equal(stats.avg_seller_percent, 74);
  assert.equal(
    stats.weighted_scored_amount_wei, (20n * GEN).toString(10),
  );
  // 10 GEN counted earned from the success, plus 49 percent
  // of the abandonment's 10 GEN counted scored.
  assert.equal(
    stats.weighted_earned_wei,
    (10n * GEN + (49n * GEN) / 10n).toString(10),
  );
  assert.equal(stats.weighted_avg_seller_percent, 74);
  assert.equal(stats.earned_wei, (19n * GEN).toString(10));
  store.close();
});

test('the failure bucket caps at 50 GEN per buyer, apart from success', () => {
  const store = new Store(':memory:');
  // A 100 GEN abandonment after a 90 percent partial release:
  // only 50 GEN of scored value counts from this buyer, and
  // its counted earned caps at 49 percent of that, not the
  // proportional 45 GEN.
  store.upsertDeal(partialThenFailure(0, 'abandoned', 1000, 100n * GEN), 1);
  // A later success from the same buyer still counts under
  // the untouched success cap: neither bucket spends the
  // other.
  store.upsertDeal(deal(1, [{
    index: 0,
    amount_wei: (10n * GEN).toString(10),
    state: 'RELEASED',
    outcome: 'accepted',
    disputed: false,
    seller_percent: 100,
    closed_at: 2000,
  }], { state: 'RELEASED' }), 1);
  // A further failure from the same buyer adds no counted
  // value: the failure cap is already spent.
  store.upsertDeal(deal(2, [{
    index: 0,
    amount_wei: (10n * GEN).toString(10),
    state: 'CANCELLED',
    outcome: 'timeout',
    disputed: false,
    seller_percent: 0,
    closed_at: 3000,
  }]), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(
    stats.weighted_scored_amount_wei, (60n * GEN).toString(10),
  );
  assert.equal(
    stats.weighted_earned_wei,
    ((49n * GEN) / 2n + 10n * GEN).toString(10),
  );
  assert.equal(stats.weighted_avg_seller_percent, 57);
  assert.equal(stats.total_seller_percent, 149);
  assert.equal(stats.earned_wei, (100n * GEN).toString(10));
  assert.equal(stats.scored_amount_wei, (120n * GEN).toString(10));
  store.close();
});
