'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { actionableForDeal, listActionable } = require('../src/actionable');
const { normalizeDeal } = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const NOW = 1800000000;

async function startApp(overrides = {}) {
  const config = loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 10,
    webhookTimeoutMs: 1000,
  }, overrides));
  const app = await createApp(config, silent);
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

function deal(dealId, milestoneExtra = {}, dealExtra = {}) {
  return {
    deal_id: dealId,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'OPEN',
    amount_wei: '1000',
    active_milestone_index: 0,
    listing_deadline: 0,
    accept_deadline: 0,
    paused: false,
    pause_deadline: 0,
    milestones: [{
      index: 0,
      state: 'OPEN',
      amount_wei: '1000',
      delivery_deadline: 0,
      review_deadline: 0,
      judge_deadline: 0,
      judge_next_at: 0,
      judge_failures: 0,
      last_judge_failure_at: 0,
      settlement_proposer: '',
      settlement_expires_at: 0,
      ...milestoneExtra,
    }],
    ...dealExtra,
  };
}

test('actionable names every lapsed deadline with its contract action', () => {
  const cases = [
    // [deal, expected kind, expected action]
    [deal(1, {}, { state: 'LISTED', seller_assigned: false, listing_deadline: NOW - 5 }),
      'listing_expired', 'claim_timeout'],
    [deal(2, {}, { state: 'PENDING_SELLER_ACCEPT', accept_deadline: NOW - 5 }),
      'seller_accept_expired', 'claim_timeout'],
    [deal(3, {}, { state: 'PAUSED', paused: true, pause_deadline: NOW - 5 }),
      'pause_expired', 'claim_timeout'],
    [deal(4, { state: 'OPEN', delivery_deadline: NOW - 5 }),
      'delivery_timeout_refund', 'claim_timeout'],
    [deal(5, { state: 'DELIVERED', review_deadline: NOW - 5 }),
      'review_timeout_release', 'claim_timeout'],
    [deal(6, {
      state: 'DISPUTED', judge_deadline: NOW + 100, judge_next_at: NOW - 5,
    }), 'judge_available', 'judge_delivery'],
    [deal(7, {
      state: 'DISPUTED', judge_deadline: NOW - 5, judge_next_at: NOW - 100,
      judge_failures: 1,
    }), 'judge_fallback', 'claim_timeout'],
    [deal(8, {
      state: 'DISPUTED', judge_deadline: NOW - 5, judge_next_at: NOW - 100,
    }), 'judge_first_attempt', 'claim_timeout'],
    [deal(9, {
      state: 'DISPUTED', judge_deadline: NOW - 4 * 24 * 3600,
      judge_next_at: NOW - 100,
    }), 'judge_fallback', 'claim_timeout'],
    [deal(10, {
      state: 'DISPUTED', judge_deadline: NOW + 1000, judge_next_at: NOW + 10,
      judge_failures: 3, last_judge_failure_at: NOW - 60,
    }), 'judge_fallback', 'claim_timeout'],
  ];
  for (const [input, kind, action] of cases) {
    const items = actionableForDeal(input, NOW);
    assert.equal(items.length, 1, `deal ${input.deal_id}`);
    assert.equal(items[0].kind, kind, `deal ${input.deal_id}`);
    assert.equal(items[0].action, action, `deal ${input.deal_id}`);
    assert.equal(items[0].deal_id, input.deal_id);
    assert.equal(items[0].milestone_index, 0);
    assert.ok(items[0].overdue_seconds >= 0);
  }
});

test('actionable respects contract boundaries and live settlement offers', () => {
  // Exactly at the deadline second nothing has lapsed yet
  // (claim_timeout requires now > deadline); judging opens
  // exactly at judge_next_at.
  assert.deepEqual(
    actionableForDeal(deal(1, { delivery_deadline: NOW }), NOW), [],
  );
  assert.deepEqual(
    actionableForDeal(
      deal(2, { state: 'DELIVERED', review_deadline: NOW }), NOW,
    ),
    [],
  );
  assert.deepEqual(
    actionableForDeal(deal(3, {
      state: 'DISPUTED', judge_deadline: NOW + 100, judge_next_at: NOW + 1,
    }), NOW),
    [],
  );
  const judgeNow = actionableForDeal(deal(4, {
    state: 'DISPUTED', judge_deadline: NOW + 100, judge_next_at: NOW,
  }), NOW);
  assert.equal(judgeNow[0].kind, 'judge_available');
  // A live settlement offer restricts third-party judging and
  // the exhausted-failure fallback to the parties.
  const restricted = actionableForDeal(deal(5, {
    state: 'DISPUTED', judge_deadline: NOW + 100, judge_next_at: NOW - 1,
    settlement_proposer: BUYER, settlement_expires_at: NOW + 100,
  }), NOW);
  assert.equal(restricted[0].restricted_to_parties, true);
  const lapsedOffer = actionableForDeal(deal(6, {
    state: 'DISPUTED', judge_deadline: NOW + 100, judge_next_at: NOW - 1,
    settlement_proposer: BUYER, settlement_expires_at: NOW - 1,
  }), NOW);
  assert.equal(lapsedOffer[0].restricted_to_parties, false);
  // Closed and not-yet-due deals name nothing.
  assert.deepEqual(
    actionableForDeal(deal(7, { state: 'RELEASED', review_deadline: 1 }), NOW),
    [],
  );
  assert.deepEqual(actionableForDeal(deal(8, {}), NOW), []);
});

test('actionable list sorts longest-overdue first and filters by party', () => {
  const deals = [
    deal(1, { delivery_deadline: NOW - 10 }),
    deal(2, { delivery_deadline: NOW - 1000 }),
    deal(3, { state: 'DELIVERED', review_deadline: NOW - 100 },
      { buyer: '0x3333333333333333333333333333333333333333' }),
  ];
  const all = listActionable(deals, { nowSeconds: NOW });
  assert.deepEqual(all.map((item) => item.deal_id), [2, 3, 1]);
  const mine = listActionable(deals, { nowSeconds: NOW, address: SELLER });
  assert.deepEqual(mine.map((item) => item.deal_id), [2, 3, 1]);
  const buyers = listActionable(deals, {
    nowSeconds: NOW,
    address: '0x3333333333333333333333333333333333333333',
  });
  assert.deepEqual(buyers.map((item) => item.deal_id), [3]);
  // An unassigned listing's placeholder seller matches nobody.
  const listing = deal(4, {}, {
    state: 'LISTED', seller_assigned: false, listing_deadline: NOW - 1,
  });
  assert.deepEqual(
    listActionable([listing], { nowSeconds: NOW, address: SELLER }), [],
  );
});

test('GET /api/actionable serves the envelope and validates input', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const response = await fetch(`${base}/api/actionable`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(Array.isArray(body.actionable));
  assert.equal(body.total, body.actionable.length);
  assert.equal(body.limit, 50);
  assert.equal(body.offset, 0);
  assert.equal(body.has_more, false);
  assert.equal(body.next_cursor, null);
  for (const item of body.actionable) {
    assert.ok(['claim_timeout', 'judge_delivery'].includes(item.action));
    assert.equal(typeof item.kind, 'string');
    assert.equal(typeof item.deadline, 'number');
  }

  const paged = await fetch(`${base}/api/actionable?limit=1&offset=0`);
  const pagedBody = await paged.json();
  assert.ok(pagedBody.actionable.length <= 1);
  assert.equal(pagedBody.limit, 1);

  const badAddress = await fetch(`${base}/api/actionable?address=nope`);
  assert.equal(badAddress.status, 400);
  assert.equal((await badAddress.json()).error.param, 'address');

  const zero = await fetch(
    `${base}/api/actionable?address=0x0000000000000000000000000000000000000000`,
  );
  assert.equal(zero.status, 400);

  const cursor = await fetch(`${base}/api/actionable?cursor=abc`);
  assert.equal(cursor.status, 400);
  assert.equal((await cursor.json()).error.param, 'cursor');

  const unknown = await fetch(`${base}/api/actionable?state=OPEN`);
  assert.equal(unknown.status, 400);

  const wrongMethod = await fetch(`${base}/api/actionable`, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow'), /GET/);
});

test('read-only GETs carry an ETag and answer If-None-Match with 304', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  for (const path of [
    '/api/stats', '/api/deals?limit=2', '/api/deals/0', '/api/open',
    '/api/actionable', '/api/activity?limit=2',
    `/api/sellers/${SELLER}`, `/api/buyers/${BUYER}`,
  ]) {
    const first = await fetch(base + path);
    assert.equal(first.status, 200, path);
    const etag = first.headers.get('etag');
    assert.match(etag, /^"[0-9a-f]{64}"$/, path);
    assert.equal(first.headers.get('cache-control'), 'private, no-cache', path);
    await first.text();

    const revalidated = await fetch(base + path, {
      headers: { 'if-none-match': etag },
    });
    assert.equal(revalidated.status, 304, path);
    assert.equal(revalidated.headers.get('etag'), etag, path);
    assert.equal(await revalidated.text(), '', path);

    const weak = await fetch(base + path, {
      headers: { 'if-none-match': `W/${etag}` },
    });
    assert.equal(weak.status, 304, path);
    await weak.text();

    const star = await fetch(base + path, {
      headers: { 'if-none-match': '*' },
    });
    assert.equal(star.status, 304, path);
    await star.text();

    const stale = await fetch(base + path, {
      headers: { 'if-none-match': '"0000000000000000000000000000000000000000000000000000000000000000"' },
    });
    assert.equal(stale.status, 200, path);
    await stale.text();
  }

  // HEAD revalidates the same way, with the GET validator.
  const head = await fetch(`${base}/api/stats`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  const headEtag = head.headers.get('etag');
  assert.ok(headEtag);
  const head304 = await fetch(`${base}/api/stats`, {
    method: 'HEAD',
    headers: { 'if-none-match': headEtag },
  });
  assert.equal(head304.status, 304);

  // Errors and mutations get no validator and stay no-store.
  const missing = await fetch(`${base}/api/deals/999`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('etag'), null);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
  await missing.text();
});

test('normalize redacts signed delivery URLs and excerpts from any source', () => {
  const normalized = normalizeDeal({
    deal_id: 7,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'DELIVERED',
    amount_wei: '1000',
    total_amount_wei: '1000',
    delivery_url: 'https://example.com/work?token=abc#part',
    milestones: [{
      index: 0,
      state: 'DELIVERED',
      amount_wei: '1000',
      delivery_url: 'https://example.com/work?token=abc#part',
      evidence_hash: 'a'.repeat(64),
      evidence_excerpt: 'Pinned page text.',
      evidence_items: [{
        url: 'https://example.com/docs?sig=xyz',
        evidence_hash: 'b'.repeat(64),
        evidence_excerpt: 'Docs text.',
      }],
    }],
  });
  assert.equal(normalized.delivery_url, 'https://example.com/work');
  const milestone = normalized.milestones[0];
  assert.equal(milestone.delivery_url, 'https://example.com/work');
  assert.equal(milestone.evidence_excerpt, '');
  assert.equal(milestone.evidence_hash, 'a'.repeat(64));
  assert.equal(milestone.evidence_items[0].url, 'https://example.com/docs');
  assert.equal(milestone.evidence_items[0].evidence_excerpt, '');
  assert.equal(milestone.evidence_items[0].evidence_hash, 'b'.repeat(64));
  const rendered = JSON.stringify(normalized);
  assert.ok(!rendered.includes('token=abc'));
  assert.ok(!rendered.includes('Pinned page text'));
});
