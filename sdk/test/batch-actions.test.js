// Round 50: bulk deal actions -- buildBatchActions
// offline grouping, batchDealActions planning and plan
// revalidation, the interface-14 capability, and the CLI
// batch-actions / batch commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  BATCH_ACTIONS,
  buildBatchActions,
  capabilitiesFromStats,
  LIMITS,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const NOW = 1_800_000_000;

function milestone(state, extra = {}) {
  return {
    index: 0, title: 'Part 1', state, amount_wei: '1000',
    delivery_version: 0, activated_at: NOW - DAY,
    first_activated_at: NOW - DAY, review_deadline: 0,
    judge_deadline: 0, ...extra,
  };
}

function deal(id, state, extra = {}) {
  return {
    deal_id: id, title: `Deal ${id}`, buyer: BUYER,
    seller: SELLER, seller_assigned: true,
    seller_accepted: true, state, paused: false,
    listing_deadline: 0, accept_deadline: 0, pause_deadline: 0,
    delivery_window_seconds: 7 * DAY,
    milestones: [milestone('OPEN')], ...extra,
  };
}

test('buildBatchActions groups eligibility and chunks', () => {
  const deals = [
    deal(0, 'LISTED', {
      seller: ZERO, seller_assigned: false,
      seller_accepted: false, listing_deadline: NOW + DAY,
      milestones: [milestone('PENDING')],
    }),
    deal(1, 'OPEN'),
    deal(2, 'DELIVERED', {
      milestones: [milestone('DELIVERED', {
        delivery_version: 2, review_deadline: NOW + DAY,
      })],
    }),
    deal(3, 'LISTED', {
      seller: ZERO, seller_assigned: false,
      seller_accepted: false, listing_deadline: NOW - 1,
      milestones: [milestone('PENDING')],
    }),
    // Past the cancel midpoint: no group.
    deal(4, 'OPEN', {
      milestones: [milestone('OPEN', {
        activated_at: NOW - 6 * DAY,
        first_activated_at: NOW - 6 * DAY,
      })],
    }),
  ];
  const out = buildBatchActions(deals, BUYER, { nowSeconds: NOW });
  const g = Object.fromEntries(
    out.groups.map((group) => [group.action, group]));
  assert.deepEqual(g.cancel.items.map((i) => i.deal_id), [0, 1, 3]);
  assert.deepEqual(
    g.expire.items.map((i) => [i.deal_id, i.kind]),
    [[3, 'listing_expired']]);
  assert.deepEqual(g.accept_delivery.chunks[0].items, [{
    dealId: 2, milestoneIndex: 0, expectedDeliveryVersion: 2,
  }]);
  assert.equal(g.accept_delivery.chunks[0].items_json,
    '[{"deal_id":2,"milestone_index":0,'
    + '"expected_delivery_version":2}]');
  assert.equal(out.max_batch_items, 20);
  assert.deepEqual(BATCH_ACTIONS,
    ['cancel', 'expire', 'accept_delivery']);
  assert.throws(
    () => buildBatchActions(deals, BUYER, { action: 'explode' }),
    (error) => error.code === 'bad_input',
  );
  const only = buildBatchActions(deals, BUYER, {
    nowSeconds: NOW, action: 'cancel',
  });
  assert.deepEqual(only.groups.map((x) => x.action), ['cancel']);
  // Chunking past the contract cap.
  const many = Array.from({ length: 21 }, (_, i) => deal(i, 'LISTED', {
    seller: ZERO, seller_assigned: false, seller_accepted: false,
    listing_deadline: NOW + DAY,
    milestones: [milestone('PENDING')],
  }));
  const chunked = buildBatchActions(many, BUYER, { nowSeconds: NOW })
    .groups[0];
  assert.deepEqual(chunked.chunks.map((c) => c.count), [20, 1]);
});

test('batchDealActions plans exactly and refuses bad items', () => {
  const client = new AgentEscrowClient({});
  const plan = client.planWrite('batchDealActions', {
    action: 'cancel',
    items: [{ dealId: 1 }, { deal_id: 2 }],
  });
  assert.equal(plan.functionName, 'batch_deal_actions');
  assert.deepEqual(plan.args,
    ['cancel', '[{"deal_id":1},{"deal_id":2}]']);
  assert.equal(plan.valueWei, '0');
  const accept = client.planWrite('batchDealActions', {
    action: 'accept_delivery',
    items: [{
      dealId: 3, milestoneIndex: 1, expectedDeliveryVersion: 2,
    }],
  });
  assert.equal(accept.args[1],
    '[{"deal_id":3,"milestone_index":1,'
    + '"expected_delivery_version":2}]');
  for (const input of [
    { action: 'explode', items: [{ dealId: 1 }] },
    { action: 'cancel', items: [] },
    {
      action: 'cancel',
      items: Array.from({ length: 21 }, (_, i) => ({ dealId: i })),
    },
    { action: 'cancel', items: [{ dealId: 1 }, { dealId: 1 }] },
    { action: 'cancel', items: [{ dealId: 1, milestoneIndex: 0 }] },
    { action: 'cancel', items: [{ dealId: 1, deal_id: 1 }] },
    { action: 'cancel', items: [{ dealId: -1 }] },
    { action: 'cancel', items: [{ dealId: 1.5 }] },
    { action: 'accept_delivery', items: [{ dealId: 1 }] },
  ]) {
    assert.throws(
      () => client.planWrite('batchDealActions', input),
      (error) => error.code === 'bad_input',
      JSON.stringify(input),
    );
  }
  assert.equal(LIMITS.maxBatchItems, 20);
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    capabilitiesFromStats({ interface_version: 14 })
      .features.batchDealActions,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 13 })
      .features.batchDealActions,
    false,
  );
});

test('executePlan revalidates a hand-built batch plan', async () => {
  const client = new AgentEscrowClient({
    account: { address: BUYER },
    writeClient: {
      account: { address: BUYER },
      async writeContract() { return '0x' + 'ab'.repeat(32); },
      async waitForTransactionReceipt() {
        return { status: 'FINALIZED' };
      },
    },
  });
  const good = client.planWrite('batchDealActions', {
    action: 'expire', items: [{ dealId: 1 }],
  });
  for (const args of [
    ['explode', '[{"deal_id":1}]'],
    ['expire', 'not json'],
    ['expire', '[{"deal_id":1},{"deal_id":1}]'],
    ['expire', '[ { "deal_id": 1 } ]'],
    ['expire', '[{"dealId":1}]'],
  ]) {
    await assert.rejects(
      client.executePlan({ ...good, args }),
      (error) => error.code === 'bad_plan',
      JSON.stringify(args),
    );
  }
});

test('CLI batch dry-run and batch-actions help', async () => {
  const out = [];
  const code = await run(
    ['batch', '--action', 'cancel', '--deal-ids', '1,2,3',
      '--dry-run'],
    {
      env: {},
      stdout: (text) => out.push(text),
      stderr: () => {},
    },
  );
  assert.equal(code, 0);
  const body = JSON.parse(out.join(''));
  assert.equal(body.plan.method, 'batchDealActions');
  assert.deepEqual(body.plan.args,
    ['cancel', '[{"deal_id":1},{"deal_id":2},{"deal_id":3}]']);
  const help = [];
  assert.equal(await run(['batch', '--help'], {
    env: {}, stdout: (text) => help.push(text), stderr: () => {},
  }), 0);
  assert.match(help.join(''), /best-effort per deal/);
  const bad = [];
  assert.notEqual(await run(
    ['batch', '--action', 'cancel', '--dry-run'],
    { env: {}, stdout: () => {}, stderr: (t) => bad.push(t) },
  ), 0);
});
