'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { normalizeDeal } = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';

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

async function request(base, method, route, payload, headers = {}) {
  const response = await fetch(base + route, {
    method,
    headers: payload === undefined
      ? headers
      : { 'content-type': 'application/json', ...headers },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

const get = (base, route) => request(base, 'GET', route);

function seedDeal(store, dealId, { amount = '1000', listingDeadline = 0 } = {}) {
  store.upsertDeal(normalizeDeal({
    deal_id: dealId,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'OPEN',
    title: `Deal ${dealId}`,
    total_amount_wei: amount,
    listing_deadline: listingDeadline,
    milestones: [],
  }), 1);
}

function seedDelivery(store, webhookId, seq, {
  status = 'pending', createdAt = 1000, nextAttemptAt = null,
} = {}) {
  const id = `delivery-${webhookId}-${seq}`;
  store.recordDelivery({
    id,
    webhook_id: webhookId,
    event: 'deal.updated',
    deal_id: null,
    status,
    attempts: 0,
    last_status_code: null,
    last_error: null,
    payload: JSON.stringify({ id, sequence: seq }),
    created_at: createdAt,
    delivered_at: status === 'delivered' ? createdAt + 1 : null,
    seq,
    next_attempt_at: nextAttemptAt,
  });
  return id;
}

function seedWebhook(store, id = 'wh-1') {
  store.createWebhook({
    id,
    url: 'https://hooks.example.com/hook',
    secret: 'seed-secret-0123456789',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
}

// Walk a store list by cursor, asserting the page contract.
function walkCursor(fetchPage, limit) {
  const items = [];
  let cursor;
  for (;;) {
    const page = fetchPage(limit, cursor);
    items.push(...page.items);
    if (!page.has_more) {
      assert.equal(page.next_cursor, null);
      return items;
    }
    assert.equal(typeof page.next_cursor, 'string');
    assert.ok(page.next_cursor.length > 0);
    cursor = page.next_cursor;
  }
}

// ------------------------------------------------------------------
// Cursor pagination: deals (every sort), activity, deliveries
// ------------------------------------------------------------------

test('deal cursor walk matches offset walk for every sort, ties included', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  // Amount and deadline ties are the cases a keyset predicate
  // gets wrong when the tie-breaker direction is mishandled.
  const amounts = ['100', '100', '99', '1000', '100', '0', '99'];
  const deadlines = [0, 500, 500, 0, 300, 0, 500];
  amounts.forEach((amount, dealId) => {
    seedDeal(store, dealId, { amount, listingDeadline: deadlines[dealId] });
  });

  for (const sort of ['newest', 'oldest', 'amount_desc', 'amount_asc', 'ending_soon']) {
    const byOffset = store.listDeals({ limit: 50, sort }).deals.map((d) => d.deal_id);
    const byCursor = walkCursor((limit, cursor) => {
      const page = store.listDeals({ limit, sort, cursor });
      assert.equal(page.total, amounts.length);
      return { items: page.deals.map((d) => d.deal_id), ...page };
    }, 2);
    assert.deepEqual(byCursor, byOffset, sort);
    assert.equal(new Set(byCursor).size, amounts.length, sort);
  }

  // A filtered walk, and an offset page handing over to a
  // cursor page mid-list.
  const first = store.listDeals({ limit: 3, offset: 0 });
  assert.equal(first.has_more, true);
  const rest = store.listDeals({ limit: 50, cursor: first.next_cursor });
  assert.deepEqual(
    [...first.deals, ...rest.deals].map((d) => d.deal_id),
    [6, 5, 4, 3, 2, 1, 0],
  );
  assert.equal(rest.has_more, false);
});

test('deal cursor is stable when a newer deal lands between pages', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (let dealId = 0; dealId < 5; dealId += 1) seedDeal(store, dealId);

  const first = store.listDeals({ limit: 2 });
  assert.deepEqual(first.deals.map((d) => d.deal_id), [4, 3]);
  // Offset paging would now repeat deal 3; the cursor must not.
  seedDeal(store, 5);
  const second = store.listDeals({ limit: 2, cursor: first.next_cursor });
  assert.deepEqual(second.deals.map((d) => d.deal_id), [2, 1]);
  const third = store.listDeals({ limit: 2, cursor: second.next_cursor });
  assert.deepEqual(third.deals.map((d) => d.deal_id), [0]);
  assert.equal(third.has_more, false);
  assert.equal(third.total, 6);
});

test('activity and delivery cursor walks match offset walks', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  seedWebhook(store);
  const entries = [];
  for (let seq = 0; seq < 9; seq += 1) {
    entries.push({
      seq,
      ts: 1000 + seq,
      deal_id: seq % 2,
      milestone_index: -1,
      action: seq % 3 === 0 ? 'deal_created' : 'deal_updated',
      actor: BUYER,
      detail: '',
    });
  }
  store.insertActivity(entries);
  const activity = walkCursor((limit, cursor) => {
    const page = store.listActivity({ limit, cursor });
    return { items: page.activity.map((entry) => entry.seq), ...page };
  }, 4);
  assert.deepEqual(activity, [8, 7, 6, 5, 4, 3, 2, 1, 0]);
  const filtered = walkCursor((limit, cursor) => {
    const page = store.listActivity({ limit, cursor, action: 'deal_created' });
    assert.equal(page.total, 3);
    return { items: page.activity.map((entry) => entry.seq), ...page };
  }, 2);
  assert.deepEqual(filtered, [6, 3, 0]);

  // Same-second created_at rows page by rowid tie-breaker.
  for (let seq = 1; seq <= 7; seq += 1) {
    seedDelivery(store, 'wh-1', seq, {
      createdAt: 2000,
      status: seq % 2 ? 'delivered' : 'failed',
    });
  }
  const deliveries = walkCursor((limit, cursor) => {
    const page = store.listDeliveries('wh-1', limit, 0, undefined, { cursor });
    assert.equal(page.total, 7);
    return { items: page.deliveries.map((d) => d.seq), ...page };
  }, 3);
  assert.deepEqual(deliveries, [7, 6, 5, 4, 3, 2, 1]);
  const failed = walkCursor((limit, cursor) => {
    const page = store.listDeliveries('wh-1', limit, 0, 'failed', { cursor });
    return { items: page.deliveries.map((d) => d.seq), ...page };
  }, 2);
  assert.deepEqual(failed, [6, 4, 2]);
  // The internal rowid tie-breaker never leaks into a row.
  assert.equal('cursor_rowid' in store.listDeliveries('wh-1', 1, 0).deliveries[0], false);
});

test('list endpoints serve cursor pages and keep offset compatible', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const dealsPage1 = await get(base, '/api/deals?limit=3');
  assert.equal(dealsPage1.status, 200);
  assert.equal(dealsPage1.body.total, 8);
  assert.equal(dealsPage1.body.has_more, true);
  assert.equal(typeof dealsPage1.body.next_cursor, 'string');
  const dealsPage2 = await get(
    base,
    `/api/deals?limit=3&cursor=${encodeURIComponent(dealsPage1.body.next_cursor)}`,
  );
  const dealsPage3 = await get(
    base,
    `/api/deals?limit=3&cursor=${encodeURIComponent(dealsPage2.body.next_cursor)}`,
  );
  assert.equal(dealsPage3.body.has_more, false);
  assert.equal(dealsPage3.body.next_cursor, null);
  const walked = [
    ...dealsPage1.body.deals, ...dealsPage2.body.deals, ...dealsPage3.body.deals,
  ].map((deal) => deal.deal_id);
  assert.deepEqual(walked, [7, 6, 5, 4, 3, 2, 1, 0]);

  // Offset paging answers exactly as before, plus the cursor
  // fields a client can switch over with.
  const offsetPage = await get(base, '/api/deals?limit=3&offset=3');
  assert.deepEqual(offsetPage.body.deals.map((deal) => deal.deal_id), [4, 3, 2]);
  assert.equal(offsetPage.body.offset, 3);
  assert.equal(offsetPage.body.has_more, true);

  const activityPage1 = await get(base, '/api/activity?limit=5');
  assert.equal(activityPage1.body.has_more, true);
  const activityPage2 = await get(
    base,
    `/api/activity?limit=5&cursor=${encodeURIComponent(activityPage1.body.next_cursor)}`,
  );
  const seqs = [...activityPage1.body.activity, ...activityPage2.body.activity]
    .map((entry) => entry.seq);
  assert.equal(new Set(seqs).size, seqs.length);
  assert.ok(seqs.every((seq, index) => index === 0 || seq < seqs[index - 1]));

  // Deliveries, seeded straight into the log.
  const created = await request(base, 'POST', '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook',
  });
  assert.equal(created.status, 201);
  for (let seq = 1; seq <= 5; seq += 1) {
    seedDelivery(app.store, created.body.id, seq, { createdAt: 3000, status: 'failed' });
  }
  const deliveriesPage1 = await get(
    base, `/api/webhooks/${created.body.id}/deliveries?limit=2`,
  );
  assert.equal(deliveriesPage1.body.total, 5);
  assert.equal(deliveriesPage1.body.has_more, true);
  const deliveriesPage2 = await get(
    base,
    `/api/webhooks/${created.body.id}/deliveries?limit=2` +
      `&cursor=${encodeURIComponent(deliveriesPage1.body.next_cursor)}`,
  );
  assert.deepEqual(
    [...deliveriesPage1.body.deliveries, ...deliveriesPage2.body.deliveries]
      .map((delivery) => delivery.seq),
    [5, 4, 3, 2],
  );

  // The other deal lists take cursors too.
  const open = await get(base, '/api/open?limit=1');
  assert.equal(open.body.has_more, false);
  assert.equal(open.body.next_cursor, null);
});

test('bad cursors are 400s naming the cursor parameter', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const cases = [
    '/api/deals?cursor=not-a-cursor!!',
    '/api/deals?cursor=aGVsbG8', // base64url, but not a cursor payload
    '/api/activity?cursor=',
    '/api/deals?limit=2&offset=2&cursor=abc',
  ];
  for (const route of cases) {
    const result = await get(base, route);
    assert.equal(result.status, 400, route);
    assert.equal(result.body.error.param, 'cursor', route);
    assert.equal(result.body.error.type, 'validation_error', route);
  }

  // A cursor issued under one filter set is refused under
  // another, and on a different list.
  const page = await get(base, '/api/deals?limit=2');
  const cursor = encodeURIComponent(page.body.next_cursor);
  for (const route of [
    `/api/deals?limit=2&state=OPEN&cursor=${cursor}`,
    `/api/deals?limit=2&sort=oldest&cursor=${cursor}`,
    `/api/activity?limit=2&cursor=${cursor}`,
    `/api/open?limit=2&cursor=${cursor}`,
  ]) {
    const result = await get(base, route);
    assert.equal(result.status, 400, route);
    assert.equal(result.body.error.param, 'cursor', route);
  }
  // The same cursor under its own query still works, and a
  // different limit is fine (limit is not part of the position).
  const continued = await get(base, `/api/deals?limit=4&cursor=${cursor}`);
  assert.equal(continued.status, 200);
  assert.equal(continued.body.deals.length, 4);
  // An explicit offset=0 names no second position and is fine.
  const continuedZero = await get(base, `/api/deals?limit=4&offset=0&cursor=${cursor}`);
  assert.equal(continuedZero.status, 200);
});

// ------------------------------------------------------------------
// Error bodies: param + type
// ------------------------------------------------------------------

test('error bodies carry param and type, validation errors locate the field', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const cases = [
    ['GET', '/api/deals?limit=abc', undefined, 400, 'limit', 'validation_error'],
    ['GET', '/api/deals?offset=-1', undefined, 400, 'offset', 'validation_error'],
    ['GET', '/api/deals?state=BOGUS', undefined, 400, 'state', 'validation_error'],
    ['GET', '/api/deals?buyer=nope', undefined, 400, 'buyer', 'validation_error'],
    ['GET', '/api/deals?sort=bogus', undefined, 400, 'sort', 'validation_error'],
    ['GET', '/api/deals?min_amount_wei=10&max_amount_wei=1', undefined, 400, 'min_amount_wei', 'validation_error'],
    ['GET', '/api/deals?limt=2', undefined, 400, 'limt', 'validation_error'],
    ['GET', '/api/activity?deal_id=abc', undefined, 400, 'deal_id', 'validation_error'],
    ['GET', '/api/deals/999', undefined, 404, 'id', 'not_found_error'],
    ['GET', '/api/deals/abc', undefined, 400, 'id', 'validation_error'],
    ['POST', '/api/webhooks', { url: 'https://example.com/hook', event: [] }, 400, 'event', 'validation_error'],
    ['POST', '/api/webhooks', {}, 400, 'url', 'validation_error'],
    ['POST', '/api/webhooks', { url: 'not a url' }, 400, 'url', 'validation_error'],
    ['POST', '/api/webhooks', { url: 'https://example.com/hook', secret: 'short' }, 400, 'secret', 'validation_error'],
    ['POST', '/api/webhooks', { url: 'https://example.com/hook', events: ['bogus'] }, 400, 'events', 'validation_error'],
    ['POST', '/api/webhooks', { url: 'https://example.com/hook', address: 'nope' }, 400, 'address', 'validation_error'],
  ];
  for (const [method, route, payload, status, param, type] of cases) {
    const result = await request(base, method, route, payload);
    assert.equal(result.status, status, route);
    assert.equal(result.body.error.param, param, route);
    assert.equal(result.body.error.type, type, route);
    assert.equal(typeof result.body.error.code, 'string', route);
    assert.equal(typeof result.body.error.message, 'string', route);
    assert.equal(result.body.error.request_id, result.body.request_id, route);
  }

  // Errors with no single field at fault say so with null.
  const notFound = await get(base, '/api/nope');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.body.error.param, null);
  assert.equal(notFound.body.error.type, 'not_found_error');
  const wrongMethod = await request(base, 'DELETE', '/api/deals');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.body.error.param, null);
  assert.equal(wrongMethod.body.error.type, 'method_not_allowed_error');

  // Delivery-log status validation locates its parameter too.
  const created = await request(base, 'POST', '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook',
  });
  const badStatus = await get(
    base, `/api/webhooks/${created.body.id}/deliveries?status=bogus`,
  );
  assert.equal(badStatus.body.error.param, 'status');
  const badActive = await request(base, 'PATCH', `/api/webhooks/${created.body.id}`, {
    active: 'yes',
  });
  assert.equal(badActive.body.error.param, 'active');
});

test('401 and idempotency-conflict errors carry param and type', async (t) => {
  const { app, base } = await startApp({ webhookApiKey: 'a-long-enough-key' });
  t.after(() => app.close());

  const unauthorized = await get(base, '/api/webhooks');
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.body.error.param, 'x-api-key');
  assert.equal(unauthorized.body.error.type, 'authentication_error');

  const headers = { 'x-api-key': 'a-long-enough-key', 'idempotency-key': 'p13-key' };
  const created = await request(
    base, 'POST', '/api/webhooks', { url: 'http://127.0.0.1:9/hook' }, headers,
  );
  assert.equal(created.status, 201);
  const conflict = await request(
    base, 'POST', '/api/webhooks', { url: 'http://127.0.0.1:9/other' }, headers,
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.param, 'idempotency-key');
  assert.equal(conflict.body.error.type, 'conflict_error');
});

// ------------------------------------------------------------------
// Health observability
// ------------------------------------------------------------------

test('health reports delivery queue depth, oldest pending age and counts', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const empty = await get(base, '/health');
  assert.deepEqual(empty.body.deliveries, {
    queue_depth: 0,
    pending: 0,
    delivering: 0,
    oldest_pending_at: null,
    oldest_pending_age_seconds: null,
    delivered_total: 0,
    failed_total: 0,
    queued: 0,
    in_flight: 0,
    delayed: 0,
  });

  const now = Math.floor(Date.now() / 1000);
  seedWebhook(app.store);
  seedDelivery(app.store, 'wh-1', 1, { status: 'pending', createdAt: now - 120 });
  seedDelivery(app.store, 'wh-1', 2, { status: 'delivering', createdAt: now - 60 });
  seedDelivery(app.store, 'wh-1', 3, { status: 'delivered', createdAt: now - 300 });
  seedDelivery(app.store, 'wh-1', 4, { status: 'failed', createdAt: now - 200 });
  seedDelivery(app.store, 'wh-1', 5, { status: 'failed', createdAt: now - 100 });

  const health = await get(base, '/health');
  assert.equal(health.status, 200);
  const deliveries = health.body.deliveries;
  assert.equal(deliveries.queue_depth, 2);
  assert.equal(deliveries.pending, 1);
  assert.equal(deliveries.delivering, 1);
  assert.equal(deliveries.oldest_pending_at, now - 120);
  assert.ok(deliveries.oldest_pending_age_seconds >= 120);
  assert.ok(deliveries.oldest_pending_age_seconds < 130);
  assert.equal(deliveries.delivered_total, 1);
  assert.equal(deliveries.failed_total, 2);
  assert.equal(deliveries.queued, 0);
  assert.equal(deliveries.in_flight, 0);
  assert.equal(deliveries.delayed, 0);

  // The ready report carries the same block.
  const ready = await get(base, '/health/ready');
  assert.equal(ready.body.deliveries.queue_depth, 2);

  // Store-level, with a fixed clock.
  assert.deepEqual(app.store.deliveryStats(now), {
    queue_depth: 2,
    pending: 1,
    delivering: 1,
    oldest_pending_at: now - 120,
    oldest_pending_age_seconds: 120,
    delivered_total: 1,
    failed_total: 2,
  });
});

// ------------------------------------------------------------------
// Secret rotation invalidates the creation idempotency record
// ------------------------------------------------------------------

test('PATCH secret rotation stops creation replay returning the old secret', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const headers = { 'idempotency-key': 'p13-create' };
  const body = { url: 'http://127.0.0.1:9/hook' };

  const created = await request(base, 'POST', '/api/webhooks', body, headers);
  assert.equal(created.status, 201);
  const replay = await request(base, 'POST', '/api/webhooks', body, headers);
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  assert.equal(replay.body.id, created.body.id);
  assert.equal(replay.body.secret, created.body.secret);

  // A non-secret PATCH leaves the creation record alone.
  const patched = await request(base, 'PATCH', `/api/webhooks/${created.body.id}`, {
    events: ['deal.created'],
  });
  assert.equal(patched.status, 200);
  const replayAfterPatch = await request(base, 'POST', '/api/webhooks', body, headers);
  assert.equal(replayAfterPatch.body.id, created.body.id);
  assert.equal(replayAfterPatch.body.secret, created.body.secret);

  // Rotating the secret retires the stored creation response:
  // replaying the key now creates a fresh subscription with a
  // fresh secret instead of handing back the retired one.
  const rotated = await request(base, 'PATCH', `/api/webhooks/${created.body.id}`, {
    secret: 'rotated-secret-0123456789',
  });
  assert.equal(rotated.status, 200);
  assert.equal(app.store.getWebhook(created.body.id).secret, 'rotated-secret-0123456789');
  const replayAfterRotation = await request(base, 'POST', '/api/webhooks', body, headers);
  assert.equal(replayAfterRotation.status, 201);
  assert.equal(replayAfterRotation.headers.get('idempotent-replay'), null);
  assert.notEqual(replayAfterRotation.body.id, created.body.id);
  assert.notEqual(replayAfterRotation.body.secret, created.body.secret);
  assert.notEqual(replayAfterRotation.body.secret, 'rotated-secret-0123456789');
});

test('store secret rotation drops only the creation idempotency record', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  seedWebhook(store);
  store.putIdempotencyKey({
    route: 'POST /api/webhooks',
    key: 'create-key',
    requestHash: 'hash',
    responseStatus: 201,
    responseBody: '{"secret":"seed-secret-0123456789"}',
    resourceId: 'wh-1',
    createdAt: Math.floor(Date.now() / 1000),
  });
  store.putIdempotencyKey({
    route: 'POST /api/webhooks/wh-1/test',
    key: 'test-key',
    requestHash: 'hash',
    responseStatus: 202,
    responseBody: '{"delivery_id":"d1"}',
    resourceId: 'd1',
    createdAt: Math.floor(Date.now() / 1000),
  });

  store.updateWebhook('wh-1', { secret: 'rotated-secret-0123456789' });
  assert.equal(store.getIdempotencyKey('POST /api/webhooks', 'create-key'), null);
  assert.ok(store.getIdempotencyKey('POST /api/webhooks/wh-1/test', 'test-key'));
});

// ------------------------------------------------------------------
// Timestamp units: next_attempt_at in epoch seconds
// ------------------------------------------------------------------

test('migration to v7 converts millisecond next_attempt_at to seconds', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const seed = new Store(dbPath, { logger: silent });
  seedWebhook(seed);
  seedDelivery(seed, 'wh-1', 1, { createdAt: 1765684800, nextAttemptAt: 1765684801 });
  seed.close();

  // Simulate a v6 database: due time in epoch milliseconds.
  const raw = new DatabaseSync(dbPath);
  raw.exec('UPDATE webhook_deliveries SET next_attempt_at = 1765684800123');
  raw.exec('PRAGMA user_version = 6');
  raw.close();

  const store = new Store(dbPath, { logger: silent });
  t.after(() => store.close());
  assert.equal(store.schemaVersion, Store.SCHEMA_VERSION);
  // Rounded up: the retry never becomes due early.
  assert.equal(store.getDelivery('delivery-wh-1-1').next_attempt_at, 1765684801);
  assert.equal(
    store.listDeliveries('wh-1', 10, 0).deliveries[0].next_attempt_at,
    1765684801,
  );

  // A millisecond value written by mistake is refused at the
  // storage boundary instead of parking the row.
  assert.throws(
    () => seedDelivery(store, 'wh-1', 2, { nextAttemptAt: Date.now() }),
    /epoch seconds/,
  );
});
