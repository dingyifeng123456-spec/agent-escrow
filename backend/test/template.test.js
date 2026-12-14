'use strict';

// Round 43: deal template / repeat deal. The reusable
// creation terms of one deal (original milestone amounts,
// windows, listing floor), derived from the mirrored deal
// with the contract get_deal_template semantics.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { buildDealTemplate } = require('../src/template');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const ZERO = '0x0000000000000000000000000000000000000000';
const GEN = 10n ** 18n;
const DAY = 86400;

function deal(overrides = {}) {
  return Object.assign({
    deal_id: 7,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: 'Two-part build',
    criteria: 'Both parts must ship.',
    state: 'OPEN',
    created_at: 1_700_000_000,
    delivery_window_seconds: 7 * DAY,
    review_window_seconds: 3 * DAY,
    listing_deadline: 0,
    min_completed: 0,
    min_weighted_avg: 0,
    min_distinct_buyers: 0,
    min_successful_scored_amount_wei: '0',
    milestones: [
      {
        index: 0,
        title: 'Part 1',
        criteria: 'Part 1 must be visible.',
        state: 'DELIVERED',
        amount_wei: (3n * GEN / 10n).toString(),
        original_amount_wei: (4n * GEN / 10n).toString(),
        partial_released_wei: (GEN / 10n).toString(),
        delivery_url: 'https://example.com',
        dispute_reason: 'secret history',
      },
      {
        index: 1,
        title: 'Part 2',
        criteria: 'Part 2 must be visible.',
        state: 'PENDING',
        amount_wei: (6n * GEN / 10n).toString(),
        original_amount_wei: (6n * GEN / 10n).toString(),
        partial_released_wei: '0',
      },
    ],
  }, overrides);
}

test('template carries original amounts, not remainders', () => {
  const template = buildDealTemplate(deal());
  assert.equal(template.source_deal_id, 7);
  assert.equal(template.kind, 'assigned');
  assert.equal(template.seller, SELLER);
  assert.equal(template.seller_assigned, true);
  // 0.4 + 0.6 original, although a partial release already
  // paid 0.1 of the first milestone.
  assert.equal(template.total_amount_wei, GEN.toString());
  assert.deepEqual(
    template.milestones.map((m) => m.amount_wei),
    [(4n * GEN / 10n).toString(), (6n * GEN / 10n).toString()],
  );
  assert.equal(
    template.milestones.reduce(
      (sum, m) => sum + BigInt(m.amount_wei), 0n,
    ),
    BigInt(template.total_amount_wei),
  );
  assert.equal(template.delivery_window_seconds, 7 * DAY);
  assert.equal(template.review_window_seconds, 3 * DAY);
  assert.equal(template.listing_window_seconds, 0);
  // History does not ride along into the next deal's terms.
  for (const leaked of [
    'state', 'buyer', 'created_at', 'delivery_url',
    'dispute_reason', 'verdict',
  ]) {
    assert.equal(template[leaked], undefined, leaked);
  }
  assert.deepEqual(
    Object.keys(template.milestones[0]).sort(),
    ['amount_wei', 'criteria', 'index', 'title'],
  );
});

test('open listing template keeps window and floor', () => {
  const created = 1_700_000_000;
  const listed = deal({
    seller: ZERO,
    seller_assigned: false,
    state: 'LISTED',
    created_at: created,
    listing_deadline: created + 30 * DAY,
    min_completed: 2,
    min_weighted_avg: 75,
    min_distinct_buyers: 1,
    min_successful_scored_amount_wei: (2n * GEN).toString(),
  });
  const template = buildDealTemplate(listed);
  assert.equal(template.kind, 'open');
  assert.equal(template.seller, ZERO);
  assert.equal(template.seller_assigned, false);
  assert.equal(template.listing_window_seconds, 30 * DAY);
  assert.equal(template.min_completed, 2);
  assert.equal(template.min_weighted_avg, 75);
  assert.equal(template.min_distinct_buyers, 1);
  assert.equal(
    template.min_successful_scored_amount_wei, (2n * GEN).toString(),
  );
  // Taken by a seller, it still templates as the open listing
  // it started as, with the seller named for a rehire.
  const taken = buildDealTemplate(deal({
    created_at: created,
    listing_deadline: created + 30 * DAY,
    min_completed: 2,
  }));
  assert.equal(taken.kind, 'open');
  assert.equal(taken.seller, SELLER);
  assert.equal(taken.min_completed, 2);
});

test('template derives originals on pre-partial payloads', () => {
  // Older deployments carry no original_amount_wei; the
  // remainder plus what already paid out is the original.
  const legacy = deal({
    delivery_window_seconds: undefined,
    review_window_seconds: undefined,
    delivery_window: 7 * DAY,
    review_window: 3 * DAY,
    milestones: [{
      index: 0,
      title: 'Only part',
      criteria: 'Must be visible.',
      state: 'DELIVERED',
      amount_wei: (3n * GEN / 10n).toString(),
      partial_released_wei: (GEN / 10n).toString(),
    }],
  });
  const template = buildDealTemplate(legacy);
  assert.equal(template.total_amount_wei, (4n * GEN / 10n).toString());
  assert.equal(template.delivery_window_seconds, 7 * DAY);
  assert.equal(template.review_window_seconds, 3 * DAY);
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

test('template route serves terms and refuses bad input', async (t) => {
  const base = await startApp(t);
  const res = await fetch(`${base}/api/deals/0/template`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.template.source_deal_id, 0);
  assert.ok(body.template.title);
  assert.ok(body.template.milestones.length >= 1);
  assert.equal(
    body.template.milestones.reduce(
      (sum, m) => sum + BigInt(m.amount_wei), 0n,
    ),
    BigInt(body.template.total_amount_wei),
  );
  assert.ok(body.contract);
  assert.ok(body.chain_id);

  // The listed mock deal templates as an open listing.
  const listed = await (await fetch(`${base}/api/deals/1/template`))
    .json();
  assert.equal(listed.template.kind, 'open');
  assert.ok(listed.template.listing_window_seconds > 0);

  // HEAD carries headers and no body.
  const head = await fetch(`${base}/api/deals/0/template`, {
    method: 'HEAD',
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const cases = [
    ['/api/deals/9999/template', 404, 'id'],
    ['/api/deals/nope/template', 400, 'id'],
    ['/api/deals/0/template?limit=5', 400, 'limit'],
  ];
  for (const [path, status, param] of cases) {
    const bad = await fetch(base + path);
    assert.equal(bad.status, status, path);
    assert.equal((await bad.json()).error.param, param, path);
  }
  const wrongMethod = await fetch(`${base}/api/deals/0/template`, {
    method: 'POST',
  });
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow'), /GET/);

  // Service info and OpenAPI name the route.
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes('GET /api/deals/:id/template'));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/deals/{id}/template'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getDealTemplate');
  assert.ok(openapi.components.schemas.DealTemplate);
  assert.ok(openapi.components.schemas.DealTemplateMilestone);
});
