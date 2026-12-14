'use strict';

// Round 50: bulk deal actions. batch_deal_actions
// (interface 14) applies one housekeeping action to up to
// 20 deals in one transaction, best-effort per item; the
// backend groups one party's mirrored deals by the action
// each is eligible for right now and hands back ready-made
// chunks whose items_json is the exact contract argument.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildBatchActions, BATCH_ACTIONS, MAX_BATCH_ITEMS,
} = require('../src/batch-actions');

const silent = { log() {}, warn() {}, error() {} };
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

function groups(deals, address = BUYER, options = {}) {
  const out = buildBatchActions(deals, address, {
    nowSeconds: NOW, ...options,
  });
  return Object.fromEntries(out.groups.map((g) => [g.action, g]));
}

test('batch groups mirror contract eligibility per action', () => {
  const deals = [
    // Cancel: listing, pending named, early active.
    deal(0, 'LISTED', {
      seller: ZERO, seller_assigned: false,
      seller_accepted: false,
      listing_deadline: NOW + DAY,
      milestones: [milestone('PENDING')],
    }),
    deal(1, 'PENDING_SELLER_ACCEPT', {
      seller_accepted: false, accept_deadline: NOW + DAY,
      milestones: [milestone('PENDING')],
    }),
    deal(2, 'OPEN'),
    // Past the cancel midpoint: no group.
    deal(3, 'OPEN', {
      milestones: [milestone('OPEN', {
        activated_at: NOW - 6 * DAY,
        first_activated_at: NOW - 6 * DAY,
      })],
    }),
    // Delivered inside review: accept, never cancel.
    deal(4, 'DELIVERED', {
      milestones: [milestone('DELIVERED', {
        delivery_version: 2, review_deadline: NOW + DAY,
      })],
    }),
    // Delivered past review: the timeout path owns it.
    deal(5, 'DELIVERED', {
      milestones: [milestone('DELIVERED', {
        delivery_version: 1, review_deadline: NOW - 1,
      })],
    }),
    // Disputed inside the judge window: accept (concede).
    deal(6, 'DISPUTED', {
      milestones: [milestone('DISPUTED', {
        delivery_version: 3, judge_deadline: NOW + DAY,
      })],
    }),
    // Expired listing and pending accept: expire group,
    // and the listing is still buyer-cancellable too.
    deal(7, 'LISTED', {
      seller: ZERO, seller_assigned: false,
      seller_accepted: false, listing_deadline: NOW - 1,
      milestones: [milestone('PENDING')],
    }),
    deal(8, 'PENDING_SELLER_ACCEPT', {
      seller_accepted: false, accept_deadline: NOW - 1,
      milestones: [milestone('PENDING')],
    }),
    deal(9, 'PAUSED', {
      paused: true, pause_deadline: NOW - 1,
      milestones: [milestone('PENDING')],
    }),
    // Someone else's deal never groups for the buyer.
    deal(10, 'LISTED', {
      buyer: SELLER, seller: ZERO, seller_assigned: false,
      seller_accepted: false, listing_deadline: NOW - 1,
      milestones: [milestone('PENDING')],
    }),
  ];
  const g = groups(deals);
  assert.deepEqual(
    g.cancel.items.map((i) => i.deal_id), [0, 1, 2, 7, 8]);
  assert.deepEqual(
    g.expire.items.map((i) => [i.deal_id, i.kind]),
    [[7, 'listing_expired'], [8, 'seller_accept_expired'],
      [9, 'pause_expired']]);
  assert.deepEqual(
    g.accept_delivery.items.map(
      (i) => [i.deal_id, i.expected_delivery_version]),
    [[4, 2], [6, 3]]);
  assert.equal(g.cancel.total_amount_wei, '5000');
  assert.equal(g.accept_delivery.chunks[0].items_json,
    JSON.stringify([
      { deal_id: 4, milestone_index: 0,
        expected_delivery_version: 2 },
      { deal_id: 6, milestone_index: 0,
        expected_delivery_version: 3 },
    ]));
  assert.equal(g.cancel.chunks[0].items_json,
    JSON.stringify([0, 1, 2, 7, 8].map((deal_id) => ({ deal_id }))));
  // The seller sees the expire group for shared deals and
  // no accept group; the one cancel item is the deal where
  // the seller is the buyer.
  const seller = groups(deals, SELLER);
  assert.deepEqual(
    seller.cancel.items.map((i) => i.deal_id), [10]);
  assert.deepEqual(seller.accept_delivery.items, []);
  assert.deepEqual(
    seller.expire.items.map((i) => i.deal_id), [8, 9, 10]);
  // Narrowing to one action returns only that group.
  const only = buildBatchActions(deals, BUYER, {
    nowSeconds: NOW, action: 'expire',
  });
  assert.deepEqual(only.groups.map((x) => x.action), ['expire']);
  assert.equal(only.max_batch_items, MAX_BATCH_ITEMS);
  assert.deepEqual(BATCH_ACTIONS,
    ['cancel', 'expire', 'accept_delivery']);
});

test('batch chunks cap at the contract batch size', () => {
  const deals = Array.from({ length: 21 }, (_, i) => deal(i, 'LISTED', {
    seller: ZERO, seller_assigned: false, seller_accepted: false,
    listing_deadline: NOW + DAY,
    milestones: [milestone('PENDING')],
  }));
  const g = groups(deals);
  assert.equal(g.cancel.total, 21);
  assert.deepEqual(g.cancel.chunks.map((c) => c.count), [20, 1]);
  assert.equal(
    JSON.parse(g.cancel.chunks[1].items_json)[0].deal_id, 20);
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

test('batch-actions route serves groups, refuses bad input',
  async (t) => {
    const base = await startApp(t);
    const res = await fetch(
      `${base}/api/users/${BUYER}/batch-actions`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.address, BUYER);
    assert.equal(body.max_batch_items, 20);
    assert.deepEqual(body.groups.map((g) => g.action),
      ['cancel', 'expire', 'accept_delivery']);
    for (const group of body.groups) {
      assert.equal(group.total, group.items.length);
      for (const chunk of group.chunks) {
        assert.ok(chunk.count <= 20);
        assert.equal(
          JSON.parse(chunk.items_json).length, chunk.count);
      }
    }
    assert.ok(body.contract);
    assert.ok(body.chain_id);

    const narrowed = await (await fetch(
      `${base}/api/users/${BUYER}/batch-actions?action=cancel`,
    )).json();
    assert.deepEqual(
      narrowed.groups.map((g) => g.action), ['cancel']);

    const head = await fetch(
      `${base}/api/users/${BUYER}/batch-actions`,
      { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const cases = [
      [`/api/users/${ZERO}/batch-actions`, 400, 'address'],
      ['/api/users/nope/batch-actions', 400, 'address'],
      [`/api/users/${BUYER}/batch-actions?action=explode`,
        400, 'action'],
      [`/api/users/${BUYER}/batch-actions?limit=1`, 400, 'limit'],
    ];
    for (const [path, status, param] of cases) {
      const bad = await fetch(base + path);
      assert.equal(bad.status, status, path);
      assert.equal((await bad.json()).error.param, param, path);
    }
    const wrongMethod = await fetch(
      `${base}/api/users/${BUYER}/batch-actions`,
      { method: 'POST' });
    assert.equal(wrongMethod.status, 405);

    const info = await (await fetch(`${base}/`)).json();
    assert.ok(info.endpoints.includes(
      'GET /api/users/:address/batch-actions?action='));
    const openapi = await (await fetch(`${base}/api/openapi.json`))
      .json();
    const path = openapi.paths['/api/users/{address}/batch-actions'];
    assert.ok(path && path.get);
    assert.equal(path.get.operationId, 'getUserBatchActions');
    assert.ok(openapi.components.schemas.BatchActions);
    assert.ok(openapi.components.schemas.BatchActionGroup);
  });
