'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { sanitizeErrorMessage } = require('../src/errors');
const { validateSnapshot } = require('../src/indexer');
const { normalizeDeal } = require('../src/normalize');
const {
  WebhookDispatcher,
  validateWebhookUrl,
  parseRetryAfterMs,
} = require('../src/webhooks');

const BUYER = '0x1111111111111111111111111111111111111111';
const ZERO = '0x0000000000000000000000000000000000000000';
const silent = { log() {}, warn() {}, error() {} };

function config(overrides = {}) {
  return loadConfig(
    Object.assign(
      {
        dataSource: 'mock',
        host: '127.0.0.1',
        port: 0,
        dbPath: ':memory:',
        pollIntervalMs: 60000,
        webhookAllowPrivate: true,
        webhookRetryBaseMs: 10,
        webhookTimeoutMs: 2000,
      },
      overrides,
    ),
  );
}

async function startApp(overrides = {}) {
  const app = await createApp(config(overrides), silent);
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

function postJson(base, pathName, payload, headers = {}) {
  return fetch(base + pathName, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

// ------------------------------------------------------------------
// Address handling: surrounding space is trimmed before use, and
// percent-encoded path segments decode inside their segment.
// ------------------------------------------------------------------

test('address filters and webhook address trim surrounding space', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const filtered = await (
    await fetch(`${base}/api/deals?buyer=${encodeURIComponent(` ${BUYER} `)}`)
  ).json();
  assert.ok(filtered.total > 0, 'padded buyer filter still matches');

  const created = await (
    await postJson(base, '/api/webhooks', {
      url: 'https://example.com/hook',
      address: ` ${BUYER} `,
    })
  ).json();
  assert.equal(created.address, BUYER, 'stored filter is the bare address');
});

test('percent-encoded path segments decode; %2F is not a separator', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  assert.equal((await fetch(`${base}/api/deals/%30`)).status, 200);
  assert.equal((await fetch(`${base}/api/%64eals/0`)).status, 200);
  assert.equal(
    (await fetch(`${base}/api/users/%20${BUYER}/deals`)).status,
    200,
  );
  // An encoded slash stays inside its segment: this is one
  // segment "deals/0", not the deal route.
  assert.equal((await fetch(`${base}/api/deals%2F0`)).status, 404);
  const malformed = await fetch(`${base}/api/deals/%zz`);
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, 'bad_request');
});

// ------------------------------------------------------------------
// OPTIONS answers only known routes, with Allow.
// ------------------------------------------------------------------

test('OPTIONS on an unknown path is 404; known routes carry Allow', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const unknown = await fetch(`${base}/nope`, { method: 'OPTIONS' });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'not_found');

  const known = await fetch(`${base}/api/deals`, { method: 'OPTIONS' });
  assert.equal(known.status, 204);
  assert.match(known.headers.get('allow'), /GET, HEAD, OPTIONS/);
});

// ------------------------------------------------------------------
// Idempotency record and resource commit together.
// ------------------------------------------------------------------

test('a failed idempotency write rolls back the webhook creation', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const original = app.store.putIdempotencyKey.bind(app.store);
  let failOnce = true;
  app.store.putIdempotencyKey = (entry) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated write failure');
    }
    return original(entry);
  };

  const headers = { 'idempotency-key': 'atomic-1' };
  const body = { url: 'https://example.com/hook' };
  const failed = await postJson(base, '/api/webhooks', body, headers);
  assert.equal(failed.status, 500);
  await failed.json();
  assert.equal(app.store.webhookCount(), 0, 'no orphan subscription');

  const retried = await postJson(base, '/api/webhooks', body, headers);
  assert.equal(retried.status, 201);
  const created = await retried.json();
  assert.equal(app.store.webhookCount(), 1);

  const replay = await postJson(base, '/api/webhooks', body, headers);
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).id, created.id);
  assert.equal(app.store.webhookCount(), 1, 'replay creates nothing');
});

// ------------------------------------------------------------------
// A dropped delivery keeps its full payload and redelivers.
// ------------------------------------------------------------------

test('redelivering a dropped delivery queues it again with its data', async (t) => {
  const { app, base } = await startApp({ webhookMaxPendingPerWebhook: 1 });
  t.after(() => app.close());

  const created = await (
    await postJson(base, '/api/webhooks', { url: 'https://example.com/hook' })
  ).json();
  // Fill the pending cap, then enqueue past it to drop one.
  app.store.recordDelivery({
    id: 'pending-1',
    webhook_id: created.id,
    event: 'deal.created',
    deal_id: 1,
    status: 'pending',
    attempts: 0,
    last_status_code: null,
    last_error: null,
    payload: '{}',
    created_at: 1,
    delivered_at: null,
    seq: 1,
  });
  const { dropped } = app.dispatcher.enqueueMany(
    [['deal.created', { deal: { deal_id: 1, buyer: BUYER, seller: BUYER } }]],
    { kick: false },
  );
  assert.equal(dropped, 1);
  app.store.deleteDelivery('pending-1');

  const log = await (
    await fetch(`${base}/api/webhooks/${created.id}/deliveries`)
  ).json();
  const droppedRow = log.deliveries.find(
    (row) => row.last_error && row.last_error.includes('dropped'),
  );
  assert.ok(droppedRow);
  // The retained payload is the full envelope, data included.
  const retained = JSON.parse(app.store.getDelivery(droppedRow.id).payload);
  assert.equal(retained.dropped, true);
  assert.equal(retained.data.deal.deal_id, 1);
  const res = await postJson(
    base,
    `/api/webhooks/${created.id}/deliveries/${droppedRow.id}/redeliver`,
    {},
  );
  assert.equal(res.status, 202);
  const queued = await res.json();
  assert.equal(queued.original_delivery_id, droppedRow.id);
  const resent = JSON.parse(app.store.getDelivery(queued.delivery_id).payload);
  assert.equal(resent.dropped, undefined);
  assert.deepEqual(resent.data, retained.data);
});

// ------------------------------------------------------------------
// Outbox refill must not skip rows when orphans are deleted.
// ------------------------------------------------------------------

test('refill pages past orphan deletions without skipping rows', () => {
  const store = new Store(':memory:');
  const cfg = config({ webhookMaxPendingPerWebhook: 100000 });
  const dispatcher = new WebhookDispatcher(store, cfg, {
    fetchImpl: async () => ({ status: 200, headers: { get: () => null } }),
    logger: silent,
  });
  store.createWebhook({
    id: 'w2',
    url: 'http://127.0.0.1:9/hook',
    secret: 's'.repeat(20),
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  for (let i = 0; i < 1500; i += 1) {
    store.recordDelivery(
      {
        id: `d${i}`,
        webhook_id: i < 600 ? 'ghost' : 'w2',
        event: 'deal.created',
        deal_id: null,
        status: 'pending',
        attempts: 0,
        last_status_code: null,
        last_error: null,
        payload: '{}',
        created_at: i,
        delivered_at: null,
        seq: i + 1,
      },
      { webhookKnown: true },
    );
  }
  dispatcher.outboxBacklog = true;
  dispatcher._refillFromOutbox();
  assert.equal(dispatcher.queue.length, 900, 'every live row is queued');
  assert.equal(dispatcher.outboxBacklog, false);
  assert.equal(store.pendingDeliveryCount('ghost'), 0, 'orphans deleted');
  store.close();
});

// ------------------------------------------------------------------
// Fair scheduling: one subscription cannot occupy every slot.
// ------------------------------------------------------------------

test('kick prefers a subscription with nothing in flight', async () => {
  const store = new Store(':memory:');
  const cfg = config({ webhookConcurrency: 2, webhookRetryBaseMs: 0 });
  const started = [];
  const gates = new Map();
  const dispatcher = new WebhookDispatcher(store, cfg, {
    fetchImpl: (url, options) => {
      const body = JSON.parse(options.body);
      started.push(body.data.tag);
      return new Promise((resolve) => {
        gates.set(body.data.tag, () =>
          resolve({ status: 200, headers: { get: () => null } }));
      });
    },
    logger: silent,
  });
  for (const id of ['a', 'b']) {
    store.createWebhook({
      id,
      url: 'http://127.0.0.1:9/hook',
      secret: 's'.repeat(20),
      events: ['*'],
      address: null,
      createdAt: 1,
    });
  }
  const hookA = store.getWebhook('a');
  const hookB = store.getWebhook('b');
  dispatcher.queueDelivery(hookA, 'deal.created', { tag: 'a1' }, { kick: false });
  dispatcher.queueDelivery(hookA, 'deal.created', { tag: 'a2' }, { kick: false });
  dispatcher.queueDelivery(hookA, 'deal.created', { tag: 'a3' }, { kick: false });
  dispatcher.queueDelivery(hookB, 'deal.created', { tag: 'b1' }, { kick: false });
  dispatcher.kick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Two slots: a1 first, then b1 (not a2), because a already
  // has a delivery in flight.
  assert.deepEqual(started, ['a1', 'b1']);
  const drained = dispatcher.drain(2000);
  for (let i = 0; i < 50; i += 1) {
    for (const release of gates.values()) release();
    gates.clear();
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (dispatcher.queue.length === 0 && dispatcher.active.size === 0) break;
  }
  assert.equal(await drained, true);
  store.close();
});

// ------------------------------------------------------------------
// Snapshot poison checks judge values as written.
// ------------------------------------------------------------------

test('over-long buyer and bad milestone amount are poison, not rewritten', () => {
  const base = {
    deal_id: 0,
    buyer: BUYER,
    seller: ZERO,
    seller_assigned: false,
    state: 'OPEN',
    total_amount_wei: '0',
    milestones: [{ state: 'OPEN', amount_wei: '0' }],
  };
  const snapshot = (deal) => ({
    stats: { deal_count: 1 },
    deals: [deal],
    activity: [],
  });

  let result = validateSnapshot(snapshot({ ...base, buyer: `${BUYER}b` }));
  assert.equal(result.deals.length, 0);
  assert.equal(result.skipped.deals[0].reason, 'invalid buyer');

  result = validateSnapshot(
    snapshot({
      ...base,
      milestones: [{ state: 'OPEN', amount_wei: 'garbage' }],
    }),
  );
  assert.equal(result.deals.length, 0);
  assert.match(result.skipped.deals[0].reason, /bad amount_wei/);

  const { state, ...noState } = base;
  result = validateSnapshot(snapshot(noState));
  assert.equal(result.deals.length, 0, 'missing state is not invented OPEN');
  assert.match(result.skipped.deals[0].reason, /unknown state/);
});

test('string caps do not split a surrogate pair', () => {
  const deal = normalizeDeal({
    deal_id: 0,
    buyer: BUYER,
    seller: ZERO,
    state: 'OPEN',
    total_amount_wei: '0',
    title: `${'x'.repeat(511)}\u{1F600}`,
    milestones: [],
  });
  assert.equal(deal.title.length, 511);
  assert.ok(!/[\uD800-\uDBFF]$/.test(deal.title));
});

test('sellerStats degrades on legacy malformed payloads instead of throwing', () => {
  const store = new Store(':memory:');
  const insert = (payload) =>
    store.db
      .prepare(
        'INSERT INTO deals(deal_id, buyer, seller, seller_assigned, state, ' +
          'amount_wei, title, created_at, payload, payload_hash, updated_at) ' +
          'VALUES(0, ?, ?, 1, ?, ?, ?, 0, ?, ?, 0)',
      )
      .run(BUYER, BUYER, 'RELEASED', '0', '', JSON.stringify(payload), 'h');
  insert({
    deal_id: 0,
    buyer: BUYER,
    state: 'RELEASED',
    milestones: [
      { state: 'RELEASED', outcome: 'accepted', seller_percent: 100, amount_wei: 'garbage' },
    ],
  });
  assert.equal(store.sellerStats(BUYER).earned_wei, '0');
  store.db.prepare('DELETE FROM deals').run();
  insert({ deal_id: 0, buyer: BUYER, state: 'RELEASED', milestones: {} });
  assert.equal(store.sellerStats(BUYER).recorded_count, 0);
  store.close();
});

// ------------------------------------------------------------------
// Error redaction: Basic credentials and cookies.
// ------------------------------------------------------------------

test('sanitizeErrorMessage redacts Basic credentials and cookies', () => {
  const basic = sanitizeErrorMessage(
    'Authorization: Basic dXNlcjpwYXNzd29yZA== rejected',
  );
  assert.ok(!basic.includes('dXNlcjpwYXNzd29yZA'), basic);
  const cookie = sanitizeErrorMessage('Cookie: session=abc123secret; theme=dark failed');
  assert.ok(!cookie.includes('abc123secret'), cookie);
  assert.ok(cookie.includes('failed'), cookie);
  const bare = sanitizeErrorMessage('upstream said Basic dXNlcjpwYXNz');
  assert.ok(!bare.includes('dXNlcjpwYXNz'), bare);
});

// ------------------------------------------------------------------
// Config: canonical CORS origins, trimmed host, no value echo.
// ------------------------------------------------------------------

test('CORS origins are stored canonically; host is trimmed', () => {
  const cfg = loadConfig({
    corsOrigin: 'HTTPS://Example.COM:443,http://LOCALHOST:80,https://example.com',
    host: ' 127.0.0.1 ',
  });
  assert.equal(cfg.corsOrigin, 'https://example.com,http://localhost');
  assert.equal(cfg.host, '127.0.0.1');
});

test('config errors do not echo the raw value', () => {
  const secret = 'sk-live-do-not-log-me';
  process.env.POLL_INTERVAL_MS = secret;
  try {
    assert.throws(
      () => loadConfig(),
      (error) => !error.message.includes(secret),
    );
  } finally {
    delete process.env.POLL_INTERVAL_MS;
  }
  assert.throws(
    () => loadConfig({ rpcUrl: 'https://exa\tmple.com/api' }),
    /rpcUrl must be a valid URL/,
  );
});

// ------------------------------------------------------------------
// Webhook URL strictness and Retry-After parsing.
// ------------------------------------------------------------------

test('webhook URLs reject whitespace and normalize trailing dot', () => {
  assert.equal(validateWebhookUrl('https://exa\tmple.com/hook', false).ok, false);
  assert.equal(validateWebhookUrl(' https://example.com/hook', false).ok, false);
  const dotted = validateWebhookUrl('https://example.com./hook', false);
  assert.equal(dotted.ok, true);
  assert.equal(dotted.url, 'https://example.com/hook');
});

test('Retry-After delta-seconds must be an integer', () => {
  assert.equal(parseRetryAfterMs('30'), 30000);
  assert.equal(parseRetryAfterMs('1.5'), null);
  assert.equal(parseRetryAfterMs('-5'), null);
  assert.equal(parseRetryAfterMs('0'), null);
});

// ------------------------------------------------------------------
// Health reports a broken store as not-ready, not a 500.
// ------------------------------------------------------------------

test('health is 503 degraded when the store cannot answer', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const original = app.store.dealCount.bind(app.store);
  app.store.dealCount = () => {
    throw new Error('disk gone');
  };
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.ready, false);
    assert.ok(body.reasons.includes('store_unavailable'));
    assert.equal(body.cached_deals, null);
  } finally {
    app.store.dealCount = original;
  }
});

// ------------------------------------------------------------------
// A receiver that answers 200 then stalls the body still settles
// by timeout, and the delivery is recorded from the status line.
// ------------------------------------------------------------------

test('delivery to a stalling receiver settles within the timeout', async (t) => {
  const receiver = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial');
      // Never end: the attempt timeout must settle it.
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());

  const { app, base } = await startApp({ webhookTimeoutMs: 300 });
  t.after(() => app.close());
  const created = await (
    await postJson(base, '/api/webhooks', {
      url: `http://127.0.0.1:${receiver.address().port}/hook`,
    })
  ).json();
  const ping = await (
    await postJson(base, `/api/webhooks/${created.id}/test`, {})
  ).json();
  const deadline = Date.now() + 5000;
  for (;;) {
    const log = await (
      await fetch(`${base}/api/webhooks/${created.id}/deliveries`)
    ).json();
    const row = log.deliveries.find((entry) => entry.id === ping.delivery_id);
    if (row && row.status !== 'pending' && row.status !== 'delivering') {
      assert.equal(row.last_status_code, 200);
      break;
    }
    assert.ok(Date.now() < deadline, 'delivery settled');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});
