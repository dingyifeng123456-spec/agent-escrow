// Round 50: bulk deal actions -- the grouping helper
// (eligibility per action, chunking, exact itemsJson),
// copy in both languages, and the app wiring (bulk bar,
// capability gate, confirm dialog, batch_deal_actions
// send).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const GEN = 10n ** 18n;
const wei = (n) => (BigInt(n) * GEN / 100n).toString();
const DAY = 86400;
const NOW = 1_800_000_000;

function deal(id, state, over = {}) {
  return F.normDeal({
    id, state, buyer: BUYER, seller: SELLER,
    seller_assigned: true, seller_accepted: true,
    title: `Deal ${id}`, criteria: 'cited',
    amount_wei: wei(100), created_at: NOW - DAY,
    delivery_window_seconds: 7 * DAY,
    milestones: [{
      index: 0, title: 't', criteria: 'c', amount_wei: wei(100),
      state: 'OPEN', activated_at: NOW - DAY,
      first_activated_at: NOW - DAY,
    }],
    ...over,
  });
}

test('buildBatchActions groups eligibility per action', () => {
  const deals = [
    deal(0, 'LISTED', {
      seller: F.ZERO, seller_assigned: false,
      seller_accepted: false, listing_deadline: NOW + DAY,
      milestones: [{ index: 0, title: 't', criteria: 'c',
        amount_wei: wei(100), state: 'PENDING' }],
    }),
    deal(1, 'OPEN'),
    deal(2, 'DELIVERED', {
      milestones: [{ index: 0, title: 't', criteria: 'c',
        amount_wei: wei(100), state: 'DELIVERED',
        delivery_version: 2, review_deadline: NOW + DAY }],
    }),
    deal(3, 'LISTED', {
      seller: F.ZERO, seller_assigned: false,
      seller_accepted: false, listing_deadline: NOW - 1,
      milestones: [{ index: 0, title: 't', criteria: 'c',
        amount_wei: wei(100), state: 'PENDING' }],
    }),
    // Past the cancel midpoint: no group.
    deal(4, 'OPEN', {
      milestones: [{ index: 0, title: 't', criteria: 'c',
        amount_wei: wei(100), state: 'OPEN',
        activated_at: NOW - 6 * DAY,
        first_activated_at: NOW - 6 * DAY }],
    }),
  ];
  const out = F.buildBatchActions(deals, BUYER, NOW);
  const g = Object.fromEntries(
    out.groups.map((group) => [group.action, group]));
  assert.deepEqual(g.cancel.items.map((i) => i.dealId), [0, 1, 3]);
  assert.deepEqual(
    g.expire.items.map((i) => [i.dealId, i.kind]),
    [[3, 'listing_expired']]);
  assert.equal(g.accept_delivery.chunks[0].itemsJson,
    '[{"deal_id":2,"milestone_index":0,'
    + '"expected_delivery_version":2}]');
  assert.equal(g.cancel.totalAmountWei, wei(300));
  assert.equal(out.maxBatchItems, 20);
  // Chunking past the contract cap.
  const many = Array.from({ length: 21 }, (_, i) => deal(i, 'LISTED', {
    seller: F.ZERO, seller_assigned: false, seller_accepted: false,
    listing_deadline: NOW + DAY,
    milestones: [{ index: 0, title: 't', criteria: 'c',
      amount_wei: wei(100), state: 'PENDING' }],
  }));
  const chunked = F.buildBatchActions(many, BUYER, NOW).groups[0];
  assert.deepEqual(chunked.chunks.map((c) => c.count), [20, 1]);
});

test('batch capability gates on interface 14', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.featureAvailable(14, 'batchDealActions'), true);
  assert.equal(F.featureAvailable(13, 'batchDealActions'), false);
  assert.equal(F.featureAvailable(null, 'batchDealActions'), null);
});

test('bulk bar, dialog and send wiring exist; copy both languages',
  () => {
    const app = readSource('app.js');
    assert.match(app, /function batchBarHtml\(\)/);
    assert.match(app, /data-batch-action=/);
    assert.match(app, /async function batchActionFlow\(action\)/);
    assert.match(app, /send\("batch_deal_actions"/);
    assert.match(app, /batchBarHtml\(\)\s*\n\s*\+live\.map/);
    const i18n = readSource('i18n.js');
    for (const key of [
      'batchTitle', 'batchCancel', 'batchExpire', 'batchAccept',
      'batchModalCancelTitle', 'batchModalExpireTitle',
      'batchModalAcceptTitle', 'batchDone', 'receiptBatch',
    ]) {
      assert.equal(
        i18n.split(`${key}:`).length - 1, 2, key);
    }
    const helpers = readSource('helpers.js');
    assert.match(helpers, /const MAX_BATCH_ITEMS=20;/);
    assert.match(helpers, /batchDealActions:14/);
  });
