'use strict';

// Round 55: price guidance. The typical rate for a
// category (get_price_guidance, interface 19; the
// successful-completion sample is interface 21) derives
// from successfully completed mirrored deals only --
// cancelled deals
// and live asking prices never enter -- with a per-buyer
// sample cap and a suggestion only once the sample
// clears its size and distinct-buyer floors.
// /api/price-guidance serves the same shape.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildPriceGuidance, normalizePriceGuidanceTag,
} = require('../src/price-guidance');

const silent = { log() {}, warn() {}, error() {} };
const BUYERS = [1, 3, 4].map(
  (n) => `0x${String(n).repeat(40)}`,
);
const SELLERS = [2, 5].map(
  (n) => `0x${String(n).repeat(40)}`,
);
const UNIT = 10n ** 14n;

function deal(id, fields = {}) {
  return {
    deal_id: id,
    buyer: BUYERS[0],
    seller: SELLERS[0],
    state: 'RELEASED',
    total_amount_wei: (100n * UNIT).toString(),
    tags: ['logo'],
    milestones: [{
      index: 0, state: 'RELEASED', outcome: 'accepted',
      overall_seller_percent: 100,
    }],
    ...fields,
  };
}

test('guidance reads successfully completed deals', () => {
  const deals = [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
    buyer: BUYERS[i % 3],
    seller: SELLERS[i % 2],
    total_amount_wei: (BigInt(amount) * UNIT).toString(),
  }));
  deals.push(deal(5, {
    total_amount_wei: (900n * UNIT).toString(),
    tags: ['data-entry'],
  }));
  deals.push(deal(6, {
    state: 'CANCELLED',
    total_amount_wei: (800n * UNIT).toString(),
  }));
  deals.push(deal(7, {
    state: 'LISTED',
    seller: '0x0000000000000000000000000000000000000000',
    total_amount_wei: (700n * UNIT).toString(),
  }));
  const view = buildPriceGuidance(deals, ' Logo ');
  assert.equal(view.tag, 'logo');
  assert.equal(view.scanned_deals, 8);
  assert.equal(view.sample_count, 5);
  assert.equal(view.distinct_buyers, 3);
  assert.equal(view.distinct_sellers, 2);
  assert.equal(view.min_amount_wei, (100n * UNIT).toString());
  assert.equal(view.p25_amount_wei, (200n * UNIT).toString());
  assert.equal(view.median_amount_wei, (300n * UNIT).toString());
  assert.equal(view.p75_amount_wei, (400n * UNIT).toString());
  assert.equal(view.max_amount_wei, (500n * UNIT).toString());
  assert.equal(view.enough_data, true);
  assert.equal(view.suggested_amount_wei,
    (300n * UNIT).toString());
  assert.equal(view.suggested_min_wei, (200n * UNIT).toString());
  assert.equal(view.suggested_max_wei, (400n * UNIT).toString());
  // The whole board counts the other category too, but
  // the per-seller cap (interface 23) binds there:
  // SELLERS[0]'s newest three (900, 500, 300) plus
  // SELLERS[1]'s two (400, 200); the oldest 100 drops.
  const board = buildPriceGuidance(deals, '');
  assert.equal(board.sample_count, 5);
  assert.equal(board.median_amount_wei, (400n * UNIT).toString());
  assert.equal(board.max_amount_wei, (900n * UNIT).toString());
});

test('thin or wash samples suggest nothing', () => {
  // Six completions from one buyer keep the newest three.
  const wash = [100, 200, 300, 400, 500, 600].map(
    (amount, i) => deal(i, {
      total_amount_wei: (BigInt(amount) * UNIT).toString(),
    }),
  );
  const view = buildPriceGuidance(wash, 'logo');
  assert.equal(view.sample_count, 3);
  assert.equal(view.distinct_buyers, 1);
  assert.equal(view.min_amount_wei, (400n * UNIT).toString());
  assert.equal(view.enough_data, false);
  assert.equal(view.suggested_amount_wei, '0');
  // Merely SETTLED is not a successful completion
  // (interface 21): a 0-percent judged deal, the 50/50
  // fallback, a low settlement, an abandoned remainder
  // and a deal with one failed milestone never enter,
  // however large their agreed amount; a settlement at
  // exactly half does.
  const failed = [
    ['judged', 0], ['fallback', 50], ['settlement', 25],
    ['abandoned', 75], ['', 100],
  ].map(([outcome, overall], i) => deal(20 + i, {
    state: 'SETTLED',
    total_amount_wei: (900n * UNIT).toString(),
    milestones: [{
      index: 0, state: 'SETTLED', outcome,
      overall_seller_percent: overall,
    }],
  }));
  failed.push(deal(30, {
    state: 'SETTLED',
    milestones: [
      { index: 0, state: 'RELEASED', outcome: 'accepted',
        overall_seller_percent: 100 },
      { index: 1, state: 'SETTLED', outcome: 'judged',
        overall_seller_percent: 0 },
    ],
  }));
  failed.push(deal(31, { state: 'SETTLED', milestones: [] }));
  assert.equal(
    buildPriceGuidance(failed, 'logo').sample_count, 0);
  const half = buildPriceGuidance([deal(32, {
    state: 'SETTLED',
    milestones: [{
      index: 0, state: 'SETTLED', outcome: 'settlement',
      overall_seller_percent: 50,
    }],
  })], 'logo');
  assert.equal(half.sample_count, 1);
  // A self-deal and poisoned rows contribute nothing.
  const poisoned = [
    deal(0, { seller: BUYERS[0] }),
    deal(1, { total_amount_wei: '0' }),
    deal(2, { total_amount_wei: '0100' }),
    deal(2, {}),
    deal(3, { buyer: 'nope' }),
    null,
    { deal_id: 'x' },
  ];
  const empty = buildPriceGuidance(poisoned, 'logo');
  // The duplicated id 2 is ambiguous, so neither row counts.
  assert.equal(empty.sample_count, 0);
  assert.equal(empty.enough_data, false);
  assert.equal(normalizePriceGuidanceTag(' Logo '), 'logo');
  assert.equal(normalizePriceGuidanceTag(''), '');
  assert.equal(normalizePriceGuidanceTag(undefined), '');
  assert.equal(normalizePriceGuidanceTag('web design'), null);
  assert.equal(normalizePriceGuidanceTag('a'), null);
  // Five completions, three buyers, one seller: the
  // per-seller cap (interface 23) keeps the newest
  // three, so one seller fronted by several buyer
  // addresses cannot reach a suggestion alone.
  const fronted = [100, 200, 300, 400, 500].map(
    (amount, i) => deal(i, {
      buyer: BUYERS[i % 3],
      total_amount_wei: (BigInt(amount) * UNIT).toString(),
    }),
  );
  const capped = buildPriceGuidance(fronted, 'logo');
  assert.equal(capped.sample_count, 3);
  assert.equal(capped.distinct_buyers, 3);
  assert.equal(capped.distinct_sellers, 1);
  assert.equal(capped.min_amount_wei, (300n * UNIT).toString());
  assert.equal(capped.median_amount_wei, (400n * UNIT).toString());
  assert.equal(capped.enough_data, false);
  assert.equal(capped.suggested_amount_wei, '0');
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

test('price-guidance route over the mock board', async (t) => {
  const base = await startApp(t);
  const res = await fetch(`${base}/api/price-guidance`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.tag, '');
  assert.equal(body.scan_limit, 500);
  assert.ok(body.scanned_deals >= body.sample_count);
  assert.ok(body.sample_count >= 1);
  assert.equal(body.enough_data, false);
  assert.equal(body.suggested_amount_wei, '0');
  assert.ok(body.contract && body.chain_id);
  // The mock board's tagged deal is still listed: an
  // asking price is not a sample.
  const tagged = await (await fetch(
    `${base}/api/price-guidance?tag=research`,
  )).json();
  assert.equal(tagged.tag, 'research');
  assert.equal(tagged.sample_count, 0);
  const bad = await fetch(
    `${base}/api/price-guidance?tag=web%20design`,
  );
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.param, 'tag');
  const bogus = await fetch(`${base}/api/price-guidance?bogus=1`);
  assert.equal(bogus.status, 400);
  assert.equal((await bogus.json()).error.param, 'bogus');
  const wrongMethod = await fetch(`${base}/api/price-guidance`, {
    method: 'POST',
  });
  assert.equal(wrongMethod.status, 405);
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes('GET /api/price-guidance?tag='));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/price-guidance'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getPriceGuidance');
  assert.ok(openapi.components.schemas.PriceGuidance);
});
