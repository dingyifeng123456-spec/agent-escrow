'use strict';

// Round 52: buyer spending limits. set_buyer_spending_limits /
// clear_buyer_spending_limits (interface 16) cap a buyer's
// per-deal and rolling-24-hour gross funded amounts; lowering
// lands at once, raising or clearing pends 24 hours. The
// standing caps derive from the indexed cap and creation
// activity with the contract get_buyer_spending_limits
// semantics, and ride in buyer stats.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildBuyerSpendingLimits, MAX_SPENDING_LIMIT_CHANGES,
} = require('../src/spending-limits');
const { ACTIVITY_ACTIONS } = require('../src/normalize');
const { validateSnapshot } = require('../src/indexer');
const { matchesSubscription } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x3333333333333333333333333333333333333333';
const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const HOUR = 3600;
const NOW = 1_700_000_000;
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
function clearEntry(actor, buyer, ts, pendingAt = 0) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'buyer_spending_limits_cleared', actor,
    detail: `buyer=${buyer} per_deal_max_wei=0 `
      + `window_max_wei=0 pending_effective_at=${pendingAt}`,
  };
}
function createEntry(actor, ts, amount) {
  return {
    seq: seq++, ts, deal_id: seq, milestone_index: -1,
    action: 'open_deal_created', actor,
    detail: `milestones=1 amount_wei=${amount}`,
  };
}

test('spending limits replay set, spend, pending raise, clear', () => {
  seq = 0;
  const entries = [
    // Spend before any cap stands still joins the window.
    createEntry(BUYER, NOW, GEN / 2n),
    setEntry(BUYER, BUYER, NOW + HOUR, GEN, GEN * 2n),
    createEntry(BUYER, NOW + 2 * HOUR, GEN),
  ];
  let view = buildBuyerSpendingLimits(entries, BUYER, NOW + 3 * HOUR);
  assert.equal(view.limited, true);
  assert.equal(view.per_deal_max_wei, GEN.toString());
  assert.equal(view.window_used_wei, (GEN * 3n / 2n).toString());
  assert.equal(view.window_remaining_wei, (GEN / 2n).toString());
  assert.equal(view.pending_effective_at, 0);
  // Raising pends: standing caps hold until the delay lapses.
  entries.push(setEntry(
    BUYER, BUYER, NOW + 4 * HOUR, GEN * 2n, GEN * 2n,
    NOW + 4 * HOUR + DAY));
  view = buildBuyerSpendingLimits(entries, BUYER, NOW + 5 * HOUR);
  assert.equal(view.per_deal_max_wei, GEN.toString());
  assert.equal(view.pending_per_deal_max_wei, (GEN * 2n).toString());
  assert.equal(view.pending_effective_at, NOW + 4 * HOUR + DAY);
  view = buildBuyerSpendingLimits(
    entries, BUYER, NOW + 4 * HOUR + DAY);
  assert.equal(view.per_deal_max_wei, (GEN * 2n).toString());
  assert.equal(view.pending_per_deal_max_wei, null);
  // The window rolled: the first day's spend no longer counts.
  assert.equal(view.window_used_wei, '0');
  // Clearing pends the same way, then reads uncapped.
  entries.push(clearEntry(
    BUYER, BUYER, NOW + 2 * DAY, NOW + 3 * DAY));
  view = buildBuyerSpendingLimits(entries, BUYER, NOW + 2 * DAY);
  assert.equal(view.limited, true);
  assert.equal(view.pending_per_deal_max_wei, '0');
  view = buildBuyerSpendingLimits(entries, BUYER, NOW + 3 * DAY);
  assert.equal(view.limited, false);
  assert.equal(view.window_remaining_wei, null);
  assert.equal(
    buildBuyerSpendingLimits([], OTHER, NOW).limited, false);
});

test('spending limits ignore what the contract would refuse', () => {
  seq = 0;
  const entries = [
    // Someone else capping the buyer.
    setEntry(OTHER, BUYER, NOW, GEN, GEN),
    // Clear with nothing standing.
    clearEntry(BUYER, BUYER, NOW, NOW + DAY),
    // A raise claiming to land at once (pending instant
    // does not match the delay rule) after a real cap.
    setEntry(BUYER, BUYER, NOW, GEN, GEN * 2n),
    setEntry(BUYER, BUYER, NOW + HOUR, GEN * 2n, GEN * 2n, 0),
    // Identical re-set.
    setEntry(BUYER, BUYER, NOW + 2 * HOUR, GEN, GEN * 2n),
    // A creation past the per-deal cap never landed.
    createEntry(BUYER, NOW + 3 * HOUR, GEN * 2n),
    // Malformed detail.
    {
      seq: seq++, ts: NOW + 4 * HOUR, deal_id: -1,
      milestone_index: -1, action: 'buyer_spending_limits_set',
      actor: BUYER, detail: `buyer=${BUYER} per_deal_max_wei=much`,
    },
  ];
  const view = buildBuyerSpendingLimits(entries, BUYER, NOW + DAY);
  assert.equal(view.per_deal_max_wei, GEN.toString());
  assert.equal(view.pending_effective_at, 0);
  assert.equal(view.window_used_wei, '0');
  assert.equal(view.set_at, NOW);
  // The rolling change cap holds in derivation too.
  seq = 0;
  const many = [];
  for (let i = 0; i < MAX_SPENDING_LIMIT_CHANGES; i++) {
    many.push(setEntry(
      BUYER, BUYER, NOW + i * DAY, BigInt(300 + i), 0n,
      i === 0 ? 0 : NOW + i * DAY + DAY));
  }
  many.push(setEntry(
    BUYER, BUYER, NOW + 20 * DAY, 999n, 0n, NOW + 21 * DAY));
  const capped = buildBuyerSpendingLimits(
    many, BUYER, NOW + 22 * DAY);
  assert.equal(capped.per_deal_max_wei, '319');
  // Interface 22: at a spent cap an ordinary lowering is
  // ignored, but entering the emergency freeze lands.
  seq = 0;
  const spent = [setEntry(BUYER, BUYER, NOW, GEN, GEN * 2n)];
  for (let i = 1; i < MAX_SPENDING_LIMIT_CHANGES; i++) {
    spent.push(setEntry(
      BUYER, BUYER, NOW + i * HOUR, GEN - BigInt(i), GEN * 2n));
  }
  spent.push(setEntry(
    BUYER, BUYER, NOW + 20 * HOUR, GEN - 100n, GEN * 2n));
  assert.equal(buildBuyerSpendingLimits(
    spent, BUYER, NOW + 20 * HOUR).per_deal_max_wei,
  (GEN - 19n).toString());
  spent.push(setEntry(BUYER, BUYER, NOW + 21 * HOUR, 1n, GEN * 2n));
  assert.equal(buildBuyerSpendingLimits(
    spent, BUYER, NOW + 21 * HOUR).per_deal_max_wei, '1');
  // Cancelling a pending raise by naming the standing caps
  // is likewise exempt.
  seq = 0;
  const pendingSpent = [setEntry(BUYER, BUYER, NOW, GEN, GEN * 2n)];
  for (let i = 1; i < MAX_SPENDING_LIMIT_CHANGES - 1; i++) {
    pendingSpent.push(setEntry(
      BUYER, BUYER, NOW + i * HOUR, GEN - BigInt(i), GEN * 2n));
  }
  pendingSpent.push(setEntry(
    BUYER, BUYER, NOW + 19 * HOUR, GEN * 2n, GEN * 2n,
    NOW + 19 * HOUR + DAY));
  pendingSpent.push(setEntry(
    BUYER, BUYER, NOW + 20 * HOUR, GEN - 18n, GEN * 2n));
  const cancelled = buildBuyerSpendingLimits(
    pendingSpent, BUYER, NOW + 20 * HOUR);
  assert.equal(cancelled.pending_effective_at, 0);
  assert.equal(cancelled.per_deal_max_wei, (GEN - 18n).toString());
  assert.ok(ACTIVITY_ACTIONS.includes('buyer_spending_limits_set'));
  assert.ok(
    ACTIVITY_ACTIONS.includes('buyer_spending_limits_cleared'));
});

test('deal-less spending entries index; webhooks match the buyer', () => {
  const snapshot = {
    deals: [],
    stats: { deal_count: 0 },
    activity: [{
      seq: 0, ts: NOW, deal_id: -1, milestone_index: -1,
      action: 'buyer_spending_limits_set', actor: BUYER,
      detail: `buyer=${BUYER} per_deal_max_wei=100 `
        + 'window_max_wei=200 pending_effective_at=0',
    }],
    activity_total: 1,
  };
  const { activity, skipped } = validateSnapshot(snapshot, {});
  assert.equal(activity.length, 1);
  assert.equal(skipped.activity.length, 0);
  const data = { activity: snapshot.activity[0] };
  const sub = (address) => ({ events: ['activity'], address });
  assert.equal(
    matchesSubscription(sub(BUYER), 'activity', null, null, data),
    true);
  assert.equal(
    matchesSubscription(sub(OTHER), 'activity', null, null, data),
    false);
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

test('spending-limits route serves caps, refuses bad input',
  async (t) => {
    const base = await startApp(t);
    // Mock: BUYER capped themselves at 1 GEN per deal and
    // 2 GEN per rolling day, then funded a 0.5 GEN listing.
    const res = await fetch(
      `${base}/api/buyers/${BUYER}/spending-limits`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.buyer, BUYER);
    assert.equal(body.limited, true);
    assert.equal(body.per_deal_max_wei, GEN.toString());
    assert.equal(body.window_max_wei, (GEN * 2n).toString());
    assert.equal(body.window_used_wei, (GEN / 2n).toString());
    assert.equal(body.window_remaining_wei, (GEN * 3n / 2n).toString());
    assert.equal(body.pending_effective_at, 0);
    assert.ok(body.contract);
    assert.ok(body.chain_id);
    // Buyer stats carry the same standing caps.
    const stats = await (await fetch(`${base}/api/buyers/${BUYER}`))
      .json();
    assert.equal(stats.spending_limited, true);
    assert.equal(stats.spending_per_deal_max_wei, GEN.toString());
    assert.equal(
      stats.spending_window_remaining_wei, (GEN * 3n / 2n).toString());
    // A buyer with no caps reads uncapped.
    const open = await (await fetch(
      `${base}/api/buyers/${OTHER}/spending-limits`)).json();
    assert.equal(open.limited, false);
    assert.equal(open.window_remaining_wei, null);

    const head = await fetch(
      `${base}/api/buyers/${BUYER}/spending-limits`,
      { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const cases = [
      [`/api/buyers/${ZERO}/spending-limits`, 400, 'address'],
      ['/api/buyers/nope/spending-limits', 400, 'address'],
      [`/api/buyers/${BUYER}/spending-limits?limit=1`, 400, 'limit'],
    ];
    for (const [path, status, param] of cases) {
      const bad = await fetch(base + path);
      assert.equal(bad.status, status, path);
      assert.equal((await bad.json()).error.param, param, path);
    }
    const wrongMethod = await fetch(
      `${base}/api/buyers/${BUYER}/spending-limits`,
      { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.get('allow'), /GET/);

    const activity = await (await fetch(
      `${base}/api/activity?action=buyer_spending_limits_set`)).json();
    assert.equal(activity.activity.length, 1);
    const info = await (await fetch(`${base}/`)).json();
    assert.ok(info.endpoints.includes(
      'GET /api/buyers/:address/spending-limits'));
    const openapi = await (await fetch(`${base}/api/openapi.json`))
      .json();
    const path = openapi.paths['/api/buyers/{address}/spending-limits'];
    assert.ok(path && path.get);
    assert.equal(path.get.operationId, 'getBuyerSpendingLimits');
    assert.ok(openapi.components.schemas.BuyerSpendingLimits);
    assert.ok(
      openapi.components.schemas.BuyerStats.required
        .includes('spending_limited'));
  });
