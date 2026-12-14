'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

async function startApp() {
  const config = loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
  });
  const app = await createApp(config, { log() {}, warn() {}, error() {} });
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function getJson(base, path) {
  const response = await fetch(base + path);
  return { status: response.status, body: await response.json() };
}

test('deal discovery: keyword, amount bounds, deadline and sort', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const keyword = await getJson(base, '/api/deals?q=landing%20wallet');
  assert.equal(keyword.status, 200);
  assert.equal(keyword.body.total, 1);
  assert.match(keyword.body.deals[0].title, /Landing page/);

  // LIKE metacharacters are literal, not wildcards.
  const literal = await getJson(base, '/api/deals?q=%25');
  assert.equal(literal.body.total, 0);

  const bounded = await getJson(
    base,
    '/api/deals?min_amount_wei=500000000000000000&max_amount_wei=800000000000000000',
  );
  assert.ok(bounded.body.total >= 2);
  for (const deal of bounded.body.deals) {
    const amount = BigInt(deal.amount_wei);
    assert.ok(amount >= 500000000000000000n && amount <= 800000000000000000n);
  }

  const amountDesc = await getJson(base, '/api/deals?sort=amount_desc&limit=3');
  const amounts = amountDesc.body.deals.map((deal) => BigInt(deal.amount_wei));
  assert.deepEqual(amounts, [...amounts].sort((a, b) => (a > b ? -1 : 1)));

  const oldest = await getJson(base, '/api/deals?sort=oldest&limit=2');
  assert.deepEqual(oldest.body.deals.map((deal) => deal.deal_id), [0, 1]);

  const open = await getJson(base, '/api/open?q=governance');
  assert.equal(open.body.total, 1);
  assert.equal(open.body.deals[0].state, 'LISTED');

  const soon = await getJson(
    base,
    `/api/open?deadline_before=${Math.floor(Date.now() / 1000) + 40 * 86400}`,
  );
  assert.equal(soon.body.total, 1);
  const past = await getJson(base, '/api/open?deadline_before=1');
  assert.equal(past.body.total, 0);
});

test('deal discovery rejects malformed filters', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  for (const path of [
    '/api/deals?sort=cheapest',
    '/api/deals?min_amount_wei=1.5',
    '/api/deals?min_amount_wei=10&max_amount_wei=9',
    '/api/deals?deadline_before=tomorrow',
    `/api/deals?q=${'x'.repeat(201)}`,
  ]) {
    const result = await getJson(base, path);
    assert.equal(result.status, 400, path);
  }
});
