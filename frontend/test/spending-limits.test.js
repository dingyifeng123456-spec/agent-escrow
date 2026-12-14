// Round 52: buyer spending limits -- the cap replay
// helper, the create-form block check, capability gating,
// copy in both languages, and the app wiring (My Deals
// panel, pre-signing block, activity labels).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const T0 = 1_700_000_000;
const DAY = 86400;
const HOUR = 3600;
const GEN = 10n ** 18n;

let seq = 0;
function setEntry(actor, buyer, ts, perDeal, window, pendingAt = 0) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'buyer_spending_limits_set', actor,
    detail: `buyer=${buyer} per_deal_max_wei=${perDeal} `
      + `window_max_wei=${window} `
      + `pending_effective_at=${pendingAt}`,
  };
}
function createEntry(actor, ts, amount) {
  return {
    seq: seq++, ts, deal_id: seq, milestone_index: -1,
    action: 'open_deal_created', actor,
    detail: `milestones=1 amount_wei=${amount}`,
  };
}

test('buildBuyerSpendingLimits replays caps, spend, pending raise', () => {
  seq = 0;
  const log = [
    createEntry(BUYER, T0, GEN / 2n),
    setEntry(BUYER, BUYER, T0 + HOUR, GEN, GEN * 2n),
    createEntry(BUYER, T0 + 2 * HOUR, GEN),
  ];
  let view = F.buildBuyerSpendingLimits(log, BUYER, T0 + 3 * HOUR);
  assert.equal(view.limited, true);
  assert.equal(view.per_deal_max_wei, GEN.toString());
  assert.equal(view.window_used_wei, (GEN * 3n / 2n).toString());
  assert.equal(view.window_remaining_wei, (GEN / 2n).toString());
  log.push(setEntry(
    BUYER, BUYER, T0 + 4 * HOUR, GEN * 2n, GEN * 2n,
    T0 + 4 * HOUR + DAY));
  view = F.buildBuyerSpendingLimits(log, BUYER, T0 + 5 * HOUR);
  assert.equal(view.per_deal_max_wei, GEN.toString());
  assert.equal(
    view.pending_per_deal_max_wei, (GEN * 2n).toString());
  view = F.buildBuyerSpendingLimits(log, BUYER, T0 + 4 * HOUR + DAY);
  assert.equal(view.per_deal_max_wei, (GEN * 2n).toString());
  assert.equal(view.pending_effective_at, 0);
  assert.equal(
    F.buildBuyerSpendingLimits(log, OTHER, T0).limited, false);
  // Poisoned entries are ignored, not repaired.
  seq = 0;
  const poisoned = [
    setEntry(OTHER, BUYER, T0, GEN, GEN),
    setEntry(BUYER, BUYER, T0, GEN, GEN * 2n),
    setEntry(BUYER, BUYER, T0 + HOUR, GEN * 2n, GEN * 2n, 0),
    createEntry(BUYER, T0 + 2 * HOUR, GEN * 2n),
  ];
  view = F.buildBuyerSpendingLimits(poisoned, BUYER, T0 + 3 * HOUR);
  assert.equal(view.per_deal_max_wei, GEN.toString());
  assert.equal(view.window_used_wei, '0');
  // Interface 22: at a spent cap an ordinary lowering is
  // ignored, entering the freeze and cancelling a pending
  // raise land.
  seq = 0;
  const spent = [setEntry(BUYER, BUYER, T0, GEN, GEN * 2n)];
  for (let i = 1; i < 20; i++) {
    spent.push(setEntry(
      BUYER, BUYER, T0 + i * HOUR, GEN - BigInt(i), GEN * 2n));
  }
  spent.push(setEntry(
    BUYER, BUYER, T0 + 20 * HOUR, GEN - 100n, GEN * 2n));
  assert.equal(F.buildBuyerSpendingLimits(
    spent, BUYER, T0 + 20 * HOUR).per_deal_max_wei,
  (GEN - 19n).toString());
  spent.push(setEntry(BUYER, BUYER, T0 + 21 * HOUR, 1n, GEN * 2n));
  assert.equal(F.buildBuyerSpendingLimits(
    spent, BUYER, T0 + 21 * HOUR).per_deal_max_wei, '1');
  seq = 0;
  const pendingSpent = [setEntry(BUYER, BUYER, T0, GEN, GEN * 2n)];
  for (let i = 1; i < 19; i++) {
    pendingSpent.push(setEntry(
      BUYER, BUYER, T0 + i * HOUR, GEN - BigInt(i), GEN * 2n));
  }
  pendingSpent.push(setEntry(
    BUYER, BUYER, T0 + 19 * HOUR, GEN * 2n, GEN * 2n,
    T0 + 19 * HOUR + DAY));
  pendingSpent.push(setEntry(
    BUYER, BUYER, T0 + 20 * HOUR, GEN - 18n, GEN * 2n));
  const cancelled = F.buildBuyerSpendingLimits(
    pendingSpent, BUYER, T0 + 20 * HOUR);
  assert.equal(cancelled.pending_effective_at, 0);
  assert.equal(cancelled.per_deal_max_wei, (GEN - 18n).toString());
});

test('spendingLimitBlock names the binding cap', () => {
  const limits = {
    per_deal_max_wei: GEN.toString(),
    window_max_wei: (GEN * 2n).toString(),
    window_used_wei: (GEN * 3n / 2n).toString(),
  };
  assert.equal(F.spendingLimitBlock(limits, GEN / 2n), null);
  assert.equal(F.spendingLimitBlock(limits, GEN + 1n), 'perDeal');
  assert.equal(
    F.spendingLimitBlock(limits, GEN * 3n / 4n), 'window');
  assert.equal(F.spendingLimitBlock(null, GEN), null);
  assert.equal(F.spendingLimitBlock({
    per_deal_max_wei: '0', window_max_wei: '0',
    window_used_wei: '0',
  }, GEN * 100n), null);
});

test('spending capability gates on interface 16', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.buyerSpendingLimits, 16);
  assert.equal(F.featureAvailable(15, 'buyerSpendingLimits'), false);
  assert.equal(F.featureAvailable(16, 'buyerSpendingLimits'), true);
  assert.equal(F.featureAvailable(null, 'buyerSpendingLimits'), null);
});

test('spending copy exists in both languages; app is wired', () => {
  for (const key of [
    'spendingTitle', 'spendingSub', 'spendingNowUncapped',
    'spendingNowCapped', 'spendingPending', 'spendingSet',
    'spendingClear', 'spendingCancelPending',
    'errSpendingPerDeal', 'errSpendingWindow',
    'evSpendingSet', 'evSpendingCleared',
    'methodSetSpending', 'methodClearSpending',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  const app = readSource('app.js');
  for (const needle of [
    'mineSpending', 'renderMineSpending',
    'get_buyer_spending_limits', 'set_buyer_spending_limits',
    'clear_buyer_spending_limits', 'spendingBlock(total)',
    'buyer_spending_limits_set', 'buyerSpendingLimits',
  ]) {
    assert.ok(app.includes(needle), `app wires ${needle}`);
  }
  const template = readSource('index.template.html');
  assert.ok(template.includes('id="mineSpending"'));
});
