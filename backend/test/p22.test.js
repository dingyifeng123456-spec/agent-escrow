'use strict';

// Partial release, pull-payment credit and the buyer's dispute
// reply: the milestone fields normalize and index (the original
// amounts, not the remainders, sum to the deal total), the new
// activity actions validate and store -- payment_withdrawn
// belongs to no deal -- seller stats record the overall share,
// and stats carry total_claimable_wei.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeDeal, normalizeStats, ACTIVITY_ACTIONS,
} = require('../src/normalize');
const { validateSnapshot } = require('../src/indexer');
const { Store } = require('../src/db');
const { actionableForDeal } = require('../src/actionable');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';

function partialDeal(extra = {}) {
  return {
    deal_id: 0,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'DISPUTED',
    total_amount_wei: '1000',
    milestones: [{
      index: 0,
      title: 'Work',
      amount_wei: '600',
      original_amount_wei: '1000',
      partial_released_wei: '400',
      partial_release_percent: 40,
      partial_release_count: 1,
      overall_seller_percent: 0,
      state: 'DISPUTED',
      dispute_reason: 'last part missing',
      dispute_response: 'it is there',
      dispute_response_at: 100,
      dispute_first_response_at: 100,
      dispute_response_count: 1,
      dispute_reply: 'not in the snapshot',
      dispute_reply_at: 200,
      dispute_reply_count: 1,
      judge_deadline: 9999999999,
      judge_next_at: 0,
    }],
    ...extra,
  };
}

test('normalize keeps partial-release and dispute-reply fields', () => {
  const deal = normalizeDeal(partialDeal());
  const m = deal.milestones[0];
  assert.equal(m.amount_wei, '600');
  assert.equal(m.original_amount_wei, '1000');
  assert.equal(m.partial_released_wei, '400');
  assert.equal(m.partial_release_percent, 40);
  assert.equal(m.partial_release_count, 1);
  assert.equal(m.dispute_reply, 'not in the snapshot');
  assert.equal(m.dispute_reply_count, 1);
  assert.equal(m.dispute_first_response_at, 100);

  // Legacy payload: original falls back to the amount, no partial.
  const legacy = normalizeDeal({
    deal_id: 1, buyer: BUYER, seller: SELLER, seller_assigned: true,
    state: 'OPEN', total_amount_wei: '500',
    milestones: [{ index: 0, amount_wei: '500', state: 'OPEN' }],
  }).milestones[0];
  assert.equal(legacy.original_amount_wei, '500');
  assert.equal(legacy.partial_released_wei, '0');
  assert.equal(legacy.dispute_reply, '');
  assert.equal(legacy.overall_seller_percent, 0);
});

test('snapshot with a partial release is not poison; new actions store', () => {
  for (const action of [
    'partial_released', 'dispute_replied',
    'payment_credited', 'payment_withdrawn',
  ]) {
    assert.ok(ACTIVITY_ACTIONS.includes(action), action);
  }
  const snapshot = {
    stats: { deal_count: 1, total_claimable_wei: '250' },
    deals: [partialDeal()],
    activity: [
      {
        seq: 0, ts: 10, deal_id: 0, milestone_index: 0,
        action: 'partial_released', actor: BUYER,
        detail: 'seller_percent=40 amount_wei=400',
      },
      {
        seq: 1, ts: 20, deal_id: 0, milestone_index: 0,
        action: 'dispute_replied', actor: BUYER,
        detail: 'not in the snapshot',
      },
      {
        seq: 2, ts: 30, deal_id: 0, milestone_index: -1,
        action: 'payment_credited', actor: BUYER,
        detail: `payee=${SELLER} amount_wei=250`,
      },
      {
        // Belongs to no deal: deal_id -1 must index, not wedge
        // the cursor as an unknown-deal entry.
        seq: 3, ts: 40, deal_id: -1, milestone_index: -1,
        action: 'payment_withdrawn', actor: BUYER,
        detail: `payee=${SELLER} amount_wei=250`,
      },
    ],
    activity_total: 4,
  };
  const { deals, activity, stats, skipped } = validateSnapshot(snapshot);
  assert.equal(deals.length, 1);
  assert.equal(activity.length, 4);
  assert.deepEqual(skipped.deals, []);
  assert.deepEqual(skipped.activity, []);
  assert.equal(stats.total_claimable_wei, '250');
});

test('seller stats record the overall share, partial included', () => {
  const store = new Store(':memory:');
  // Judged at 50% of the 600 remainder after 400 already paid:
  // earned 700 of the original 1000, overall 70%, successful.
  const judged = partialDeal({ state: 'SETTLED' });
  judged.milestones[0] = {
    ...judged.milestones[0],
    state: 'SETTLED', seller_percent: 50,
    overall_seller_percent: 70, outcome: 'judged', closed_at: 300,
  };
  store.upsertDeal(normalizeDeal(judged), 1);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.recorded_count, 1);
  assert.equal(stats.successful_count, 1);
  assert.equal(stats.avg_seller_percent, 70);
  assert.equal(stats.earned_wei, '700');
  assert.equal(stats.scored_amount_wei, '1000');
  assert.equal(stats.successful_scored_amount_wei, '700');
  store.close();
});

test('stats normalize total_claimable_wei, legacy reads zero', () => {
  assert.equal(
    normalizeStats({ deal_count: 0, total_claimable_wei: '42' }, null)
      .total_claimable_wei,
    '42',
  );
  assert.equal(
    normalizeStats({ deal_count: 0 }, null).total_claimable_wei, '0',
  );
});

test('actionable names the remainder and the partial already paid', () => {
  const deal = normalizeDeal(partialDeal());
  deal.milestones[0].judge_next_at = 1000;
  const items = actionableForDeal(deal, 2000);
  assert.equal(items.length, 1);
  assert.equal(items[0].action, 'judge_delivery');
  assert.equal(items[0].amount_wei, '600');
  assert.equal(items[0].original_amount_wei, '1000');
  assert.equal(items[0].partial_released_wei, '400');
});
