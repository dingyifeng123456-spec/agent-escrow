// Round 52: buyer spending limits --
// buildBuyerSpendingLimits offline replay,
// buyerSpendingLimits read shape, setBuyerSpendingLimits /
// clearBuyerSpendingLimits planning and plan revalidation,
// the interface-16 capability, and the CLI spending-limits
// / set-spending-limits / clear-spending-limits commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildBuyerSpendingLimits,
  capabilitiesFromStats,
  FEATURE_MIN_INTERFACE_VERSION,
  LIMITS,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const DAY = 86400;
const HOUR = 3600;
const NOW = 1_800_000_000;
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
  const entries = [
    createEntry(BUYER, NOW, GEN / 2n),
    setEntry(BUYER, BUYER, NOW + HOUR, GEN, GEN * 2n),
    createEntry(BUYER, NOW + 2 * HOUR, GEN),
  ];
  const view = buildBuyerSpendingLimits(
    entries, BUYER, { nowSeconds: NOW + 3 * HOUR });
  assert.equal(view.limited, true);
  assert.equal(view.per_deal_max_wei, GEN.toString());
  assert.equal(view.window_used_wei, (GEN * 3n / 2n).toString());
  assert.equal(view.window_remaining_wei, (GEN / 2n).toString());
  entries.push(setEntry(
    BUYER, BUYER, NOW + 4 * HOUR, GEN * 2n, GEN * 2n,
    NOW + 4 * HOUR + DAY));
  const pending = buildBuyerSpendingLimits(
    entries, BUYER, { nowSeconds: NOW + 5 * HOUR });
  assert.equal(pending.per_deal_max_wei, GEN.toString());
  assert.equal(
    pending.pending_per_deal_max_wei, (GEN * 2n).toString());
  const matured = buildBuyerSpendingLimits(
    entries, BUYER, { nowSeconds: NOW + 4 * HOUR + DAY });
  assert.equal(matured.per_deal_max_wei, (GEN * 2n).toString());
  assert.equal(matured.pending_effective_at, 0);
  // What the contract would refuse is ignored, not repaired:
  // someone else's cap, a raise claiming to land at once, a
  // creation past the standing cap.
  seq = 0;
  const poisoned = [
    setEntry(OTHER, BUYER, NOW, GEN, GEN),
    setEntry(BUYER, BUYER, NOW, GEN, GEN * 2n),
    setEntry(BUYER, BUYER, NOW + HOUR, GEN * 2n, GEN * 2n, 0),
    createEntry(BUYER, NOW + 2 * HOUR, GEN * 2n),
  ];
  const clean = buildBuyerSpendingLimits(
    poisoned, BUYER, { nowSeconds: NOW + 3 * HOUR });
  assert.equal(clean.per_deal_max_wei, GEN.toString());
  assert.equal(clean.pending_effective_at, 0);
  assert.equal(clean.window_used_wei, '0');
  assert.equal(
    buildBuyerSpendingLimits([], OTHER, { nowSeconds: NOW }).limited,
    false);
  // Interface 22: at a spent cap an ordinary lowering is
  // ignored, entering the freeze and cancelling a pending
  // raise land.
  seq = 0;
  const spent = [setEntry(BUYER, BUYER, NOW, GEN, GEN * 2n)];
  for (let i = 1; i < LIMITS.maxSpendingLimitChanges; i++) {
    spent.push(setEntry(
      BUYER, BUYER, NOW + i * HOUR, GEN - BigInt(i), GEN * 2n));
  }
  spent.push(setEntry(
    BUYER, BUYER, NOW + 20 * HOUR, GEN - 100n, GEN * 2n));
  assert.equal(buildBuyerSpendingLimits(
    spent, BUYER, { nowSeconds: NOW + 20 * HOUR })
    .per_deal_max_wei, (GEN - 19n).toString());
  spent.push(setEntry(BUYER, BUYER, NOW + 21 * HOUR, 1n, GEN * 2n));
  assert.equal(buildBuyerSpendingLimits(
    spent, BUYER, { nowSeconds: NOW + 21 * HOUR })
    .per_deal_max_wei, '1');
  seq = 0;
  const pendingSpent = [setEntry(BUYER, BUYER, NOW, GEN, GEN * 2n)];
  for (let i = 1; i < LIMITS.maxSpendingLimitChanges - 1; i++) {
    pendingSpent.push(setEntry(
      BUYER, BUYER, NOW + i * HOUR, GEN - BigInt(i), GEN * 2n));
  }
  pendingSpent.push(setEntry(
    BUYER, BUYER, NOW + 19 * HOUR, GEN * 2n, GEN * 2n,
    NOW + 19 * HOUR + DAY));
  pendingSpent.push(setEntry(
    BUYER, BUYER, NOW + 20 * HOUR, GEN - 18n, GEN * 2n));
  const cancelled = buildBuyerSpendingLimits(
    pendingSpent, BUYER, { nowSeconds: NOW + 20 * HOUR });
  assert.equal(cancelled.pending_effective_at, 0);
  assert.equal(cancelled.per_deal_max_wei, (GEN - 18n).toString());
});

test('setBuyerSpendingLimits planning and revalidation', () => {
  const client = new AgentEscrowClient({});
  const byGen = client.planWrite('setBuyerSpendingLimits', {
    perDealMaxGen: '1', windowMaxGen: '2.5',
  });
  assert.equal(byGen.functionName, 'set_buyer_spending_limits');
  assert.deepEqual(byGen.args, [
    GEN.toString(), (GEN * 5n / 2n).toString(),
  ]);
  assert.equal(byGen.valueWei, '0');
  const oneDimension = client.planWrite('setBuyerSpendingLimits', {
    windowMaxWei: '1000',
  });
  assert.deepEqual(oneDimension.args, ['0', '1000']);
  const clear = client.planWrite('clearBuyerSpendingLimits', {});
  assert.equal(clear.functionName, 'clear_buyer_spending_limits');
  assert.deepEqual(clear.args, []);
  for (const input of [
    {},
    { perDealMaxGen: '0', windowMaxGen: '0' },
    { perDealMaxGen: '1', perDealMaxWei: '1' },
    { windowMaxGen: 'much' },
    { perDealMaxGen: '1', bogus: 1 },
  ]) {
    assert.throws(
      () => client.planWrite('setBuyerSpendingLimits', input),
      (error) => error instanceof Error,
      JSON.stringify(input),
    );
  }
  const tampered = { ...byGen, args: ['0', '0'] };
  assert.throws(
    () => client.checkPlan(tampered),
    (error) => error.code === 'bad_plan',
  );
  assert.equal(LIMITS.spendingWindowSeconds, DAY);
  assert.equal(LIMITS.spendingLimitIncreaseDelaySeconds, DAY);
  assert.equal(LIMITS.maxSpendingLimitChanges, 20);
});

test('buyerSpendingLimits read shape and capability gate', async () => {
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.buyerSpendingLimits, 16);
  assert.equal(
    capabilitiesFromStats({ interface_version: 16 })
      .features.buyerSpendingLimits,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 15 })
      .features.buyerSpendingLimits,
    false,
  );
  const caps = {
    buyer: BUYER, limited: true,
    per_deal_max_wei: GEN.toString(),
    window_max_wei: (GEN * 2n).toString(),
    window_seconds: DAY,
    window_used_wei: (GEN / 2n).toString(),
    window_remaining_wei: (GEN * 3n / 2n).toString(),
    pending_per_deal_max_wei: null,
    pending_window_max_wei: null,
    pending_effective_at: 0, set_at: NOW,
  };
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName }) => {
        assert.equal(functionName, 'get_buyer_spending_limits');
        return JSON.stringify(caps);
      },
    },
  });
  assert.deepEqual(await client.buyerSpendingLimits(BUYER), caps);
  const broken = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify({
        ...caps, window_remaining_wei: '1',
      }),
    },
  });
  await assert.rejects(
    () => broken.buyerSpendingLimits(BUYER),
    (error) => error.code === 'read_failed',
  );
});

test('CLI spending-limits commands plan and read', async () => {
  let out = '';
  let err = '';
  const io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    env: {},
  };
  assert.equal(await run(
    ['set-spending-limits', '--per-deal-gen', '1',
      '--window-gen', '2', '--dry-run'],
    io), 0);
  const planned = JSON.parse(out);
  assert.equal(planned.sent, false);
  assert.equal(planned.plan.method, 'setBuyerSpendingLimits');
  assert.deepEqual(planned.plan.args, [
    GEN.toString(), (GEN * 2n).toString(),
  ]);
  out = '';
  assert.equal(await run(
    ['clear-spending-limits', '--dry-run'], io), 0);
  assert.equal(
    JSON.parse(out).plan.functionName,
    'clear_buyer_spending_limits');
  out = '';
  assert.equal(await run(['set-spending-limits'], io), 2);
  assert.match(err, /needs a per-deal or window cap/);
  seq = 0;
  const realNow = Math.floor(Date.now() / 1000);
  const entries = [
    setEntry(BUYER, BUYER, realNow - HOUR, GEN, GEN * 2n),
  ];
  out = '';
  const code = await run(
    ['spending-limits', '--address', BUYER],
    {
      ...io,
      clientFactory: async () => ({
        exportBuyerSpendingLimits: async (address) => (
          buildBuyerSpendingLimits(entries, address)),
      }),
    },
  );
  assert.equal(code, 0);
  const body = JSON.parse(out);
  assert.equal(body.limited, true);
  assert.equal(body.per_deal_max_wei, GEN.toString());
});
