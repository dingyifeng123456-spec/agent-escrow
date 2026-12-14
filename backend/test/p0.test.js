'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { WebhookDispatcher } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';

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
        webhookRetryBaseMs: 1,
        webhookTimeoutMs: 1000,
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

function postJson(base, path, payload, headers = {}) {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

async function waitFor(check, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ------------------------------------------------------------------
// Production invariants
// ------------------------------------------------------------------

test('production forces chain data and https RPC', () => {
  const prod = {
    production: true,
    host: '127.0.0.1',
    webhookAllowPrivate: false,
    allowInsecurePublic: false,
    webhookApiKey: 'a-long-enough-key',
    rpcAllowLoopbackHttp: false,
  };
  // auto can fall back to demo data and mock is demo data: both
  // are refused as production sources.
  assert.throws(
    () => loadConfig({ ...prod, dataSource: 'auto' }),
    /DATA_SOURCE must be chain in production/,
  );
  assert.throws(
    () => loadConfig({ ...prod, dataSource: 'mock' }),
    /DATA_SOURCE must be chain in production/,
  );
  assert.equal(
    loadConfig({ ...prod, dataSource: 'chain', rpcUrl: 'https://rpc.example.com/api' })
      .dataSource,
    'chain',
  );
  // Plain-http RPC to a public endpoint is refused even with
  // the loopback switch set; the switch exempts loopback only,
  // and only when explicitly set.
  assert.throws(
    () => loadConfig({ ...prod, dataSource: 'chain', rpcUrl: 'http://rpc.example.com/api' }),
    /RPC_URL must use https/,
  );
  assert.throws(
    () =>
      loadConfig({
        ...prod,
        dataSource: 'chain',
        rpcUrl: 'http://rpc.example.com/api',
        rpcAllowLoopbackHttp: true,
      }),
    /only exempts a loopback/,
  );
  assert.throws(
    () => loadConfig({ ...prod, dataSource: 'chain', rpcUrl: 'http://127.0.0.1:8545' }),
    /RPC_ALLOW_LOOPBACK_HTTP/,
  );
  assert.equal(
    loadConfig({
      ...prod,
      dataSource: 'chain',
      rpcUrl: 'http://127.0.0.1:8545',
      rpcAllowLoopbackHttp: true,
    }).rpcUrl,
    'http://127.0.0.1:8545/',
  );
  assert.equal(
    loadConfig({
      ...prod,
      dataSource: 'chain',
      rpcUrl: 'http://[::1]:8545',
      rpcAllowLoopbackHttp: true,
    }).dataSource,
    'chain',
  );
  // Outside production a local http RPC stays available.
  assert.equal(
    loadConfig({ dataSource: 'chain', rpcUrl: 'http://127.0.0.1:8545' }).dataSource,
    'chain',
  );
});

test('non-loopback bind requires an API key of at least 16 characters', () => {
  assert.throws(
    () => loadConfig({ host: '0.0.0.0', webhookApiKey: 'short-key', allowInsecurePublic: false }),
    /at least 16 characters/,
  );
  assert.throws(
    () => loadConfig({ host: '0.0.0.0', webhookApiKey: '', allowInsecurePublic: false }),
    /not loopback/,
  );
  assert.equal(
    loadConfig({ host: '0.0.0.0', webhookApiKey: 'a-long-enough-key' }).host,
    '0.0.0.0',
  );
  // The trusted-network escape hatch still works without a key,
  // but a short key alongside it is refused rather than looking
  // protected while being guessable.
  assert.equal(
    loadConfig({ host: '0.0.0.0', webhookApiKey: '', allowInsecurePublic: true }).host,
    '0.0.0.0',
  );
  assert.throws(
    () =>
      loadConfig({ host: '0.0.0.0', webhookApiKey: 'short', allowInsecurePublic: true }),
    /at least 16 characters/,
  );
  // Loopback without a key stays the default local shape.
  assert.equal(loadConfig({ host: '127.0.0.1', webhookApiKey: '' }).host, '127.0.0.1');
});

test('webhook retry defaults cover hours, not minutes', () => {
  const cfg = loadConfig();
  assert.equal(cfg.webhookMaxAttempts, 10);
  assert.equal(cfg.webhookRetryBaseMs, 60000);
  assert.equal(cfg.webhookRetryMaxMs, 3600000);
});

// ------------------------------------------------------------------
// Activity cursor
// ------------------------------------------------------------------

function activityEntry(seq, dealId = 0) {
  return {
    seq,
    ts: 1,
    deal_id: dealId,
    milestone_index: -1,
    action: 'deal_created',
    actor: BUYER,
    detail: '',
  };
}

test('activity cursor tracks contiguous coverage across holes and tombstones', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const entries = [];
  for (let seq = 0; seq < 1000; seq += 1) {
    if (seq !== 500) entries.push(activityEntry(seq));
  }
  for (let seq = 1001; seq <= 1500; seq += 1) entries.push(activityEntry(seq));
  store.insertActivity(entries);

  assert.equal(store.activityCursor(), 499);
  let status = store.activityStatus();
  assert.equal(status.max_seq, 1500);
  assert.equal(status.missing, 2); // seq 500 and 1000
  assert.equal(status.gap, true);

  // Tombstoning the first hole advances the cached cursor to
  // the next one; filling that hole closes coverage entirely.
  store.recordSkippedActivity([{ seq: 500, reason: 'invalid' }], 1);
  assert.equal(store.activityCursor(), 999);
  status = store.activityStatus();
  assert.equal(status.missing, 1);
  assert.equal(status.skipped_total, 1);

  store.insertActivity([activityEntry(1000)]);
  assert.equal(store.activityCursor(), 1500);
  status = store.activityStatus();
  assert.equal(status.missing, 0);
  assert.equal(status.gap, false);

  // Repeated probes return the same answer.
  assert.equal(store.activityCursor(), 1500);
  assert.equal(store.activityStatus().cursor, 1500);
});

test('activity cursor honours the floor and its movement', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.setMeta('activity_floor', 100);
  const entries = [];
  for (let seq = 100; seq <= 110; seq += 1) {
    if (seq !== 105) entries.push(activityEntry(seq));
  }
  store.insertActivity(entries);
  assert.equal(store.activityCursor(), 104);

  // Floor moving down reopens history below it: coverage is
  // re-measured from the new floor, not the cached cursor.
  store.setMeta('activity_floor', 50);
  assert.equal(store.activityCursor(), 49);
  const below = [];
  for (let seq = 50; seq < 100; seq += 1) below.push(activityEntry(seq));
  store.insertActivity(below);
  assert.equal(store.activityCursor(), 104);
});

test('removing deals tombstones their activity and keeps the cursor', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.upsertDeal(
    {
      deal_id: 7,
      buyer: BUYER,
      seller: SELLER,
      seller_assigned: true,
      state: 'OPEN',
      amount_wei: '1',
      title: '',
      created_at: 0,
      milestones: [],
    },
    1,
  );
  store.insertActivity([activityEntry(0, 7), activityEntry(1, 7)]);
  assert.equal(store.activityCursor(), 1);

  assert.deepEqual(store.deleteDealsNotIn([]), [7]);
  assert.equal(store.listActivity({}).total, 0);
  assert.equal(store.activityCursor(), 1);
  assert.equal(store.activityStatus().skipped_total, 2);

  store.clearChainCache();
  assert.equal(store.activityCursor(), -1);
  assert.equal(store.activityStatus().skipped_total, 0);
});

// ------------------------------------------------------------------
// Webhook redelivery and backoff behaviour
// ------------------------------------------------------------------

test('redeliver queues a new delivery for a failed one', async (t) => {
  const received = [];
  let receiverOk = false;
  const receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(receiverOk ? 200 : 500);
      res.end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());

  const { app, base } = await startApp({ webhookMaxAttempts: 1 });
  t.after(() => app.close());
  const hookUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
  const created = await (
    await postJson(base, '/api/webhooks', { url: hookUrl, events: ['*'] })
  ).json();

  const pingResponse = await postJson(base, `/api/webhooks/${created.id}/test`, {});
  assert.equal(pingResponse.status, 202);
  const ping = await pingResponse.json();
  assert.equal(ping.event, 'webhook.test');
  assert.equal(ping.sequence, 1);
  // The ping settles asynchronously; wait for the failure
  // before redelivering it.
  await waitFor(
    () => app.store.getDelivery(ping.delivery_id)?.status === 'failed',
    'test ping to fail',
  );
  assert.equal(received.length, 1);

  receiverOk = true;
  const redeliverPath = `/api/webhooks/${created.id}/deliveries/${ping.delivery_id}/redeliver`;
  const queued = await postJson(base, redeliverPath, {}, { 'idempotency-key': 'redo-1' });
  assert.equal(queued.status, 202);
  const queuedBody = await queued.json();
  assert.equal(queuedBody.original_delivery_id, ping.delivery_id);
  assert.notEqual(queuedBody.delivery_id, ping.delivery_id);
  assert.equal(queuedBody.event, 'webhook.test');
  assert.equal(queuedBody.sequence, 2);

  // Repeating the idempotency key replays instead of queueing
  // a second copy.
  const replay = await postJson(base, redeliverPath, {}, { 'idempotency-key': 'redo-1' });
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).delivery_id, queuedBody.delivery_id);

  const delivered = await waitFor(async () => {
    const list = await (await fetch(`${base}/api/webhooks/${created.id}/deliveries`)).json();
    const row = list.deliveries.find((d) => d.id === queuedBody.delivery_id);
    return row && row.status === 'delivered' ? list : null;
  }, 'redelivery to land');
  assert.equal(delivered.total, 2);
  assert.equal(received.length, 2);
  assert.equal(received[1].headers['x-agent-escrow-delivery'], queuedBody.delivery_id);
  assert.equal(received[1].body.id, queuedBody.delivery_id);
  assert.equal(received[1].body.event, 'webhook.test');
  assert.deepEqual(received[1].body.data, received[0].body.data);

  // A delivered delivery can be redelivered too (replay).
  const again = await postJson(
    base,
    `/api/webhooks/${created.id}/deliveries/${queuedBody.delivery_id}/redeliver`,
    {},
  );
  assert.equal(again.status, 202);
  const againBody = await again.json();
  await waitFor(
    () => app.store.getDelivery(againBody.delivery_id)?.status === 'delivered',
    'replay to land',
  );

  // Unknown delivery, and a delivery owned by another
  // subscription, are both plain 404s.
  const missing = await postJson(
    base,
    `/api/webhooks/${created.id}/deliveries/no-such-id/redeliver`,
    {},
  );
  assert.equal(missing.status, 404);
  const other = await (
    await postJson(base, '/api/webhooks', { url: hookUrl, events: ['*'] })
  ).json();
  const cross = await postJson(
    base,
    `/api/webhooks/${other.id}/deliveries/${ping.delivery_id}/redeliver`,
    {},
  );
  assert.equal(cross.status, 404);

  // A delivery still in flight cannot be redelivered.
  const pending = app.dispatcher
    .enqueue('webhook.test', {}, { kick: false })
    .find((record) => record.webhook_id === created.id);
  const conflict = await postJson(
    base,
    `/api/webhooks/${created.id}/deliveries/${pending.id}/redeliver`,
    {},
  );
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'delivery_in_flight');
  app.dispatcher.kick();
  await app.dispatcher.drain(5000);

  // Redeliver takes no body fields.
  const withField = await postJson(base, redeliverPath, { force: true });
  assert.equal(withField.status, 400);
});

test('redeliver requires auth before revealing existence', async (t) => {
  const { app, base } = await startApp({ webhookApiKey: 'a-long-enough-key' });
  t.after(() => app.close());
  const probe = await postJson(base, '/api/webhooks/nope/deliveries/also-nope/redeliver', {});
  assert.equal(probe.status, 401);
});

test('retry backoff releases the concurrency slot', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({
    webhookAllowPrivate: false,
    webhookMaxAttempts: 2,
    webhookRetryBaseMs: 250,
    webhookRetryMaxMs: 250,
    webhookConcurrency: 1,
  });
  let slowCalls = 0;
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url) => {
      if (url.includes('slow.example.com')) {
        slowCalls += 1;
        return { status: slowCalls === 1 ? 500 : 200, headers: { get: () => null }, body: null };
      }
      return { status: 200, headers: { get: () => null }, body: null };
    },
  });
  const slow = store.createWebhook({
    id: 'wh-slow',
    url: 'https://slow.example.com/hook',
    secret: 'test-secret-test-secret',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const fast = store.createWebhook({
    id: 'wh-fast',
    url: 'https://fast.example.com/hook',
    secret: 'test-secret-test-secret',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const [slowRecord] = dispatcher.enqueue('webhook.test', {});
  // Both subscriptions matched; find each record by owner.
  const rows = store.pendingDeliveries(10, 0);
  const slowRow = rows.find((row) => row.webhook_id === slow.id);
  const fastRow = rows.find((row) => row.webhook_id === fast.id);
  assert.equal(slowRecord.id, slowRow.id);

  // With one slot and the first delivery backing off for
  // 125-250ms, the second delivery still lands immediately.
  await waitFor(
    () => store.getDelivery(fastRow.id)?.status === 'delivered',
    'second delivery to land during backoff',
    1000,
  );
  const slowState = store.getDelivery(slowRow.id);
  assert.equal(slowState.status, 'pending');
  assert.equal(slowState.attempts, 1);

  const settled = await dispatcher.whenDelivered(slowRow.id);
  assert.equal(settled.status, 'delivered');
  assert.equal(settled.attempts, 2);
});

// ------------------------------------------------------------------
// request_id and 405 Allow
// ------------------------------------------------------------------

test('every response carries x-request-id; errors include request_id', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const generated = await fetch(`${base}/health/live`);
  assert.match(generated.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  await generated.json();

  // The server id is always server-generated: a caller id is
  // echoed apart as x-client-request-id, never adopted, so two
  // callers sending the same value cannot collide in the logs.
  const passthrough = await fetch(`${base}/health/live`, {
    headers: { 'x-request-id': 'client-req-123' },
  });
  assert.match(passthrough.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.notEqual(passthrough.headers.get('x-request-id'), 'client-req-123');
  assert.equal(
    passthrough.headers.get('x-client-request-id'), 'client-req-123',
  );
  await passthrough.json();

  // An unusable caller id is dropped, never reflected.
  const replaced = await fetch(`${base}/health/live`, {
    headers: { 'x-request-id': 'bad id with spaces' },
  });
  assert.notEqual(replaced.headers.get('x-request-id'), 'bad id with spaces');
  assert.match(replaced.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.equal(replaced.headers.get('x-client-request-id'), null);
  await replaced.json();

  const missing = await fetch(`${base}/api/deals/999999`, {
    headers: { 'x-request-id': 'trace-me-1' },
  });
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.equal(missing.headers.get('x-client-request-id'), 'trace-me-1');
  const missingBody = await missing.json();
  assert.equal(missingBody.request_id, missing.headers.get('x-request-id'));
  assert.equal(missingBody.error.request_id, missingBody.request_id);
  assert.equal(missingBody.error.code, 'not_found');
});

test('405 responses carry an Allow header; unknown sub-paths stay 404', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const put = await fetch(`${base}/api/deals`, { method: 'PUT' });
  assert.equal(put.status, 405);
  assert.match(put.headers.get('allow'), /GET/);
  assert.match(put.headers.get('allow'), /OPTIONS/);
  const putBody = await put.json();
  assert.equal(putBody.error.code, 'method_not_allowed');
  assert.equal(putBody.request_id, put.headers.get('x-request-id'));

  const postStats = await postJson(base, '/api/stats', {});
  assert.equal(postStats.status, 405);
  assert.match(postStats.headers.get('allow'), /^GET, HEAD, OPTIONS$/);
  await postStats.json();

  const created = await (
    await postJson(base, '/api/webhooks', { url: 'https://example.com/hook' })
  ).json();
  const getOne = await fetch(`${base}/api/webhooks/${created.id}`);
  assert.equal(getOne.status, 200);
  assert.equal((await getOne.json()).id, created.id);

  const putOne = await fetch(`${base}/api/webhooks/${created.id}`, { method: 'PUT' });
  assert.equal(putOne.status, 405);
  assert.match(putOne.headers.get('allow'), /GET, HEAD, PATCH, DELETE, OPTIONS/);
  await putOne.json();

  const getRedeliver = await fetch(
    `${base}/api/webhooks/${created.id}/deliveries/some-id/redeliver`,
  );
  assert.equal(getRedeliver.status, 405);
  assert.match(getRedeliver.headers.get('allow'), /POST/);
  await getRedeliver.json();

  const bogus = await fetch(`${base}/api/webhooks/${created.id}/bogus`);
  assert.equal(bogus.status, 404);
  await bogus.json();

  const options = await fetch(`${base}/api/deals`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.ok(options.headers.get('x-request-id'));
});
