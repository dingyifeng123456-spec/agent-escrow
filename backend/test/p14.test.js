'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { WebhookDispatcher } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';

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

async function startApp(overrides = {}) {
  const app = await createApp(config(overrides), silent);
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function request(base, method, route, payload) {
  const response = await fetch(base + route, {
    method,
    headers: payload === undefined
      ? {}
      : { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

const get = (base, route) => request(base, 'GET', route);

// ------------------------------------------------------------------
// Pending-cap dropped rows stay bounded
// ------------------------------------------------------------------

test('pending-cap drops prune dropped rows, keeping the newest and the gap', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.createWebhook({
    id: 'wh-1',
    url: 'http://127.0.0.1:9/hook',
    secret: 'seed-secret-0123456789',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const dispatcher = new WebhookDispatcher(
    store, config({ webhookMaxPendingPerWebhook: 1 }), { logger: silent },
  );
  t.after(() => dispatcher.stop(1000));
  const event = () => [
    'deal.state_changed',
    { deal: { deal_id: 0, buyer: BUYER, seller: SELLER } },
  ];

  // One pending row fills the cap; the other 1199 events in
  // the round drop. Without pruning on drop, every one of
  // them would leave a failed dropped row behind forever (no
  // delivery settles, so the settle-time prune never runs).
  const outcome = dispatcher.enqueueMany(
    Array.from({ length: 1200 }, event), { kick: false },
  );
  assert.equal(outcome.records.length, 1);
  assert.equal(outcome.dropped, 1199);

  let failed = store.listDeliveries('wh-1', 5000, 0, 'failed');
  assert.ok(failed.total <= 500, `terminal rows bounded, got ${failed.total}`);
  // The newest dropped row survives pruning, so the loss is
  // still visible at the head of the log and the next real
  // delivery continues after the gap instead of reusing a
  // pruned sequence number.
  assert.equal(failed.deliveries[0].seq, 1200);
  assert.match(failed.deliveries[0].last_error, /dropped/);
  assert.equal(store.nextDeliverySequence('wh-1'), 1201);
  assert.equal(store.pendingDeliveryCount('wh-1'), 1);

  // Standalone enqueues past the cap prune synchronously too,
  // not only whole rounds.
  for (let i = 0; i < 60; i += 1) {
    dispatcher.enqueue(...event(), { kick: false });
  }
  failed = store.listDeliveries('wh-1', 5000, 0, 'failed');
  assert.ok(failed.total <= 500, `terminal rows still bounded, got ${failed.total}`);
  assert.equal(failed.deliveries[0].seq, 1260);
  assert.equal(store.nextDeliverySequence('wh-1'), 1261);

  // The retained newest dropped row keeps its full payload
  // and redelivers once the queue drains. (The pending row
  // goes first: at the cap, redeliver answers the pending
  // limit instead.)
  store.deleteDelivery(outcome.records[0].id);
  const droppedRow = store.getDelivery(failed.deliveries[0].id);
  const retained = JSON.parse(droppedRow.payload);
  assert.equal(retained.dropped, true);
  assert.equal(retained.data.deal.deal_id, 0);
  const resent = dispatcher.redeliver(
    store.getWebhook('wh-1'), droppedRow, { kick: false },
  );
  assert.equal(resent.status, 'pending');
  assert.deepEqual(JSON.parse(resent.payload).data, retained.data);
  // The cumulative counters saw every drop, pruned or not.
  assert.equal(store.deliveryCounters().deliveries_dropped_total, 1259);
});

// ------------------------------------------------------------------
// Caller-supplied webhook secrets must carry real entropy
// ------------------------------------------------------------------

test('weak caller-supplied webhook secrets are refused on create and rotate', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  for (const weak of [
    'aaaaaaaaaaaaaaaa',
    '1234567890123456',
    'abcd1234abcd1234',
    'passwordpassword',
  ]) {
    const refused = await request(base, 'POST', '/api/webhooks', {
      url: 'https://example.com/hook',
      secret: weak,
    });
    assert.equal(refused.status, 400, weak);
    assert.equal(refused.body.error.param, 'secret', weak);
    assert.equal(refused.body.error.type, 'validation_error', weak);
    assert.match(refused.body.error.message, /too weak/, weak);
  }
  assert.equal(app.store.webhookCount(), 0, 'no subscription created');

  // A strong caller-supplied secret is accepted as before.
  const created = await request(base, 'POST', '/api/webhooks', {
    url: 'https://example.com/hook',
    secret: 'kX9$mQ2!vR7#zL4&pW8',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.secret, 'kX9$mQ2!vR7#zL4&pW8');

  // Rotation goes through the same validation, and a refused
  // rotation leaves the current secret in place.
  const refused = await request(base, 'PATCH', `/api/webhooks/${created.body.id}`, {
    secret: 'aaaaaaaaaaaaaaaa',
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.param, 'secret');
  assert.equal(
    app.store.getWebhook(created.body.id).secret,
    'kX9$mQ2!vR7#zL4&pW8',
  );
});

// ------------------------------------------------------------------
// GET /api/webhooks cursor envelope
// ------------------------------------------------------------------

test('webhook list serves cursor pages and keeps offset compatible', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  // Same-second created_at rows page by the rowid tie-breaker.
  for (let i = 1; i <= 5; i += 1) {
    app.store.createWebhook({
      id: `wh-${i}`,
      url: 'https://hooks.example.com/hook',
      secret: 'seed-secret-0123456789',
      events: ['*'],
      address: null,
      createdAt: 1000,
    });
  }

  const page1 = await get(base, '/api/webhooks?limit=2');
  assert.equal(page1.status, 200);
  assert.deepEqual(page1.body.webhooks.map((w) => w.id), ['wh-5', 'wh-4']);
  assert.equal(page1.body.total, 5);
  assert.equal(page1.body.limit, 2);
  assert.equal(page1.body.offset, 0);
  assert.equal(page1.body.has_more, true);
  assert.equal(typeof page1.body.next_cursor, 'string');
  assert.equal(page1.body.webhooks[0].secret, undefined);

  const page2 = await get(
    base,
    `/api/webhooks?limit=2&cursor=${encodeURIComponent(page1.body.next_cursor)}`,
  );
  assert.deepEqual(page2.body.webhooks.map((w) => w.id), ['wh-3', 'wh-2']);
  assert.equal(page2.body.has_more, true);

  const page3 = await get(
    base,
    `/api/webhooks?limit=2&cursor=${encodeURIComponent(page2.body.next_cursor)}`,
  );
  assert.deepEqual(page3.body.webhooks.map((w) => w.id), ['wh-1']);
  assert.equal(page3.body.has_more, false);
  assert.equal(page3.body.next_cursor, null);
  assert.equal(page3.body.total, 5);

  // Offset paging answers as before, plus the cursor fields a
  // client can switch over with.
  const offsetPage = await get(base, '/api/webhooks?limit=2&offset=2');
  assert.deepEqual(offsetPage.body.webhooks.map((w) => w.id), ['wh-3', 'wh-2']);
  assert.equal(offsetPage.body.offset, 2);
  assert.equal(offsetPage.body.has_more, true);
  assert.equal(typeof offsetPage.body.next_cursor, 'string');

  // A cursor is bound to its filter set, and cannot be
  // combined with a non-zero offset.
  const cursor = encodeURIComponent(page1.body.next_cursor);
  for (const route of [
    `/api/webhooks?limit=2&active=true&cursor=${cursor}`,
    `/api/webhooks?limit=2&offset=2&cursor=${cursor}`,
    '/api/webhooks?cursor=not-a-cursor!!',
  ]) {
    const refused = await get(base, route);
    assert.equal(refused.status, 400, route);
    assert.equal(refused.body.error.param, 'cursor', route);
  }
});
