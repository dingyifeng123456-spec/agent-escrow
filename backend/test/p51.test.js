'use strict';

// Round 65 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - A webhook URL's empty query marker and percent-encoded
//    unreserved characters named the same receiver (the
//    delivery request is byte-identical for "/hook?" and
//    "/hook") yet stored, served, ETagged and idempotency-
//    hashed as different subscriptions, so an equivalent
//    PATCH moved the validator and an equivalent creation
//    retry conflicted instead of replaying.
//  - The metrics series keyed on the raw request method, so
//    every verb the HTTP parser knows (PUT, PURGE,
//    PROPFIND, TRACE, ...) minted its own permanent series
//    for what is one refusal class: the route template was
//    normalised against cardinality, the method dimension
//    was not.
//  - The derived-export caps (statement, reminders,
//    batch-actions, reviews) judged the address's whole
//    unfiltered history, so the narrowing the 413 itself
//    advised (role/date, horizon, action) could never
//    bring an over-cap history back under the cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { validateWebhookUrl } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };

function config(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 10,
    webhookTimeoutMs: 1000,
  }, overrides));
}

function raw(port, route, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: route, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function json(port, route, { method = 'GET', headers = {}, body } = {}) {
  return raw(port, route, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((res) => ({ ...res, json: JSON.parse(res.body) }));
}

test('webhook url spellings of one receiver canonicalise', async (t) => {
  // The empty query marker is not sent (path + search is
  // "/hook" either way) and an encoded unreserved character
  // is that character; a reserved encoding stays encoded,
  // spelled with uppercase hex.
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/%68ook?', false).url,
    'https://hooks.example.com/hook',
  );
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/hook?x=%7e&y=%2f', false).url,
    'https://hooks.example.com/hook?x=~&y=%2F',
  );
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/hook?x=~&y=%2F', false).url,
    'https://hooks.example.com/hook?x=~&y=%2F',
  );

  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const created = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'url-spelling' },
    body: { url: 'http://127.0.0.1:9/%68ook?' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.url, 'http://127.0.0.1:9/hook');

  // The same write respelled replays instead of conflicting.
  const replay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'url-spelling' },
    body: { url: 'http://127.0.0.1:9/hook' },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers['idempotent-replay'], 'true');
  assert.equal(replay.json.id, created.json.id);

  // An equivalent PATCH moves neither representation nor ETag.
  const route = `/api/webhooks/${created.json.id}`;
  const read = await json(port, route);
  const patched = await json(port, route, {
    method: 'PATCH',
    body: { url: 'http://127.0.0.1:9/ho%6fk?' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.url, 'http://127.0.0.1:9/hook');
  assert.equal(patched.headers.etag, read.headers.etag);

  // A row stored before the canonical spelling serves as
  // the receiver it names, like the event set already does.
  app.store.createWebhook({
    id: 'legacy-url-row',
    url: 'http://127.0.0.1:9/%6cegacy?',
    secret: 'legacy-secret-0123456789',
    events: ['activity'],
    address: null,
    createdAt: 1700000000,
  });
  const legacy = await json(port, '/api/webhooks/legacy-url-row');
  assert.equal(legacy.status, 200);
  assert.equal(legacy.json.url, 'http://127.0.0.1:9/legacy');
});

test('metrics method dimension is bounded', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  for (const method of ['PUT', 'PURGE', 'PROPFIND', 'TRACE', 'SEARCH']) {
    const res = await raw(port, '/api/stats', { method });
    assert.equal(res.status, 405, method);
  }
  const metrics = await raw(port, '/metrics', {
    headers: { accept: 'application/json' },
  });
  assert.equal(metrics.status, 200);
  const body = JSON.parse(metrics.body);
  assert.equal(body.requests_by_method.OTHER, 5);
  for (const method of ['PUT', 'PURGE', 'PROPFIND', 'TRACE', 'SEARCH']) {
    assert.equal(body.requests_by_method[method], undefined, method);
  }
  assert.ok(body.series.every(
    (entry) => !['PUT', 'PURGE', 'PROPFIND', 'TRACE', 'SEARCH'].includes(entry.method),
  ));

  const text = await raw(port, '/metrics');
  assert.match(text.body, /method="OTHER"/);
  assert.doesNotMatch(text.body, /method="(?:PUT|PURGE|PROPFIND|TRACE|SEARCH)"/);
});

test('export caps judge the filtered set, not whole history', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const buyer = `0x${'a'.repeat(40)}`;
  const other = `0x${'b'.repeat(40)}`;
  const seller = `0x${'c'.repeat(40)}`;
  const now = Math.floor(Date.now() / 1000);
  const milestone = (overrides = {}) => Object.assign({
    index: 0,
    title: 'Work',
    state: 'OPEN',
    outcome: '',
    amount_wei: '1000',
    original_amount_wei: '1000',
    partial_released_wei: '0',
    seller_percent: 0,
    overall_seller_percent: 0,
    closed_at: 0,
  }, overrides);
  const deal = (id, overrides = {}) => Object.assign({
    deal_id: id,
    buyer,
    seller: other,
    seller_assigned: true,
    title: `Deal ${id}`,
    state: 'RELEASED',
    amount_wei: '1000',
    created_at: 1000,
    milestones: [],
  }, overrides);

  // One past the 10000-deal cap on each side: the buyer's
  // history is almost all old closed deals, the seller's
  // almost all unreviewed ones.
  app.store.transaction(() => {
    for (let id = 100000; id < 110000; id += 1) {
      app.store.upsertDeal(deal(id), now);
    }
    app.store.upsertDeal(deal(110000, {
      state: 'LISTED',
      seller: `0x${'0'.repeat(40)}`,
      seller_assigned: false,
      created_at: now,
      listing_deadline: now + 3600,
      milestones: [milestone()],
    }), now);
    for (let id = 200000; id < 210000; id += 1) {
      app.store.upsertDeal(deal(id, { buyer: other, seller }), now);
    }
    app.store.upsertDeal(deal(210000, {
      buyer: other,
      seller,
      created_at: now,
      milestones: [milestone({
        state: 'RELEASED',
        outcome: 'released',
        seller_percent: 100,
        overall_seller_percent: 100,
        closed_at: now,
        review_text: 'Solid work',
        review_at: now,
      })],
    }), now);
  });

  // The narrowing each 413 advises now actually narrows.
  const statement = await json(
    port,
    `/api/users/${buyer}/statement?role=buyer&created_from=${now - 60}`,
  );
  assert.equal(statement.status, 200);
  assert.equal(statement.json.total_rows, 1);
  assert.equal(statement.json.rows[0].deal_id, 110000);

  const reminders = await json(
    port,
    `/api/users/${buyer}/reminders?horizon_seconds=7200`,
  );
  assert.equal(reminders.status, 200);
  assert.equal(reminders.json.total, 1);
  assert.equal(reminders.json.reminders[0].deal_id, 110000);

  const batch = await json(
    port,
    `/api/users/${buyer}/batch-actions?action=cancel`,
  );
  assert.equal(batch.status, 200);
  assert.equal(batch.json.groups[0].total, 1);
  assert.equal(batch.json.groups[0].items[0].deal_id, 110000);

  const reviews = await json(port, `/api/sellers/${seller}/reviews`);
  assert.equal(reviews.status, 200);
  assert.equal(reviews.json.total, 1);
  assert.equal(reviews.json.reviews[0].deal_id, 210000);

  // Unfiltered, the statement still refuses past the cap
  // instead of truncating.
  const whole = await json(port, `/api/users/${buyer}/statement`);
  assert.equal(whole.status, 413);
  assert.equal(whole.json.error.code, 'export_too_large');
});
