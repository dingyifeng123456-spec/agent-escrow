'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { Indexer } = require('../src/indexer');
const { ChainSource, backoffDelayMs, isRetryableRpcError } = require('../src/chain');
const { WebhookDispatcher, parseRetryAfterMs } = require('../src/webhooks');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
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

function deal(dealId, state = 'OPEN', extra = {}) {
  return Object.assign(
    {
      deal_id: dealId,
      buyer: BUYER,
      seller: SELLER,
      seller_assigned: true,
      state,
      total_amount_wei: '1000',
      milestones: [{ index: 0, amount_wei: '1000', state: 'OPEN' }],
    },
    extra,
  );
}

function activityEntry(seq, dealId = 0) {
  return {
    seq,
    ts: 1700000000 + seq,
    deal_id: dealId,
    milestone_index: -1,
    action: 'deal_created',
    actor: BUYER,
    detail: '',
  };
}

function makeIndexer(store, source, cfg = config()) {
  return new Indexer({
    source,
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: cfg,
    logger: silent,
  });
}

// ------------------------------------------------------------------
// Activity cursor backfill
// ------------------------------------------------------------------

test('activity backfill advances the cursor contiguously, gap reported until caught up', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  // 250 entries on-chain, one 100-entry page per poll.
  const chainActivity = Array.from({ length: 250 }, (_, seq) => activityEntry(seq));
  const cfg = config({ dataSource: 'chain', activityBackfillMaxPages: 1 });
  const src = new ChainSource(cfg);
  src.client = {
    readContract: async ({ functionName, args }) => {
      if (functionName === 'get_stats') return JSON.stringify({ deal_count: 1 });
      if (functionName === 'get_deals') return JSON.stringify([deal(0)]);
      if (functionName === 'get_activity_count') return chainActivity.length;
      if (functionName === 'get_activity_page') {
        const [offset, limit] = args.map(Number);
        const newestFirst = [...chainActivity].reverse();
        return JSON.stringify(newestFirst.slice(offset, offset + limit));
      }
      throw new Error(`unexpected ${functionName}`);
    },
  };
  const indexer = makeIndexer(store, src, cfg);

  const first = await indexer.syncOnce();
  assert.equal(first.ok, true);
  assert.equal(first.activity_cursor, 99);
  assert.equal(first.activity_gap, true);
  // No hole: everything up to the cursor is present.
  assert.equal(store.listActivity({ limit: 1 }).total, 100);
  assert.equal(indexer.status().activity.gap, true);
  assert.equal(indexer.status().activity.chain_count, 250);

  const second = await indexer.syncOnce();
  assert.equal(second.activity_cursor, 199);
  assert.equal(second.activity_gap, true);
  assert.equal(store.listActivity({ limit: 1 }).total, 200);

  const third = await indexer.syncOnce();
  assert.equal(third.activity_cursor, 249);
  assert.equal(third.activity_gap, false);
  assert.equal(store.listActivity({ limit: 1 }).total, 250);
  assert.equal(indexer.status().activity.missing, 0);

  // A burst larger than one page between polls also closes
  // without a hole under the new head.
  for (let seq = 250; seq < 500; seq += 1) chainActivity.push(activityEntry(seq));
  const burst = await indexer.syncOnce();
  assert.equal(burst.activity_cursor, 349);
  assert.equal(burst.activity_gap, true);
  assert.equal(store.listActivity({ limit: 1 }).total, 350);
  await indexer.syncOnce();
  const caughtUp = await indexer.syncOnce();
  assert.equal(caughtUp.activity_cursor, 499);
  assert.equal(caughtUp.activity_gap, false);
  assert.equal(store.listActivity({ limit: 1 }).total, 500);
});

test('activity gap from a legacy page degrades health until the hole closes', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = {
    stats: { deal_count: 1 },
    deals: [deal(0)],
    activity: [activityEntry(0), activityEntry(1)],
    activity_total: 2,
    activity_floor: 0,
  };
  const source = { kind: 'chain', fetchSnapshot: async () => current };
  const indexer = makeIndexer(store, source);
  await indexer.syncOnce();
  assert.equal(indexer.status().activity.gap, false);

  // Newest page only: seqs 2..4 never arrive.
  current = {
    stats: { deal_count: 1 },
    deals: [deal(0)],
    activity: [activityEntry(5), activityEntry(6)],
    activity_total: 7,
    activity_floor: 5,
  };
  const gapped = await indexer.syncOnce();
  assert.equal(gapped.activity_gap, true);
  assert.equal(indexer.status().activity.cursor, 1);
  assert.equal(indexer.status().activity.missing, 3);
});

// ------------------------------------------------------------------
// RPC timeout / retry
// ------------------------------------------------------------------

test('rpc reads pass an AbortSignal and abort on timeout', async () => {
  const cfg = config({ dataSource: 'chain', rpcMaxRetries: 0 });
  cfg.rpcTimeoutMs = 20;
  const src = new ChainSource(cfg);
  let seenSignal = null;
  src.client = {
    readContract: ({ signal }) => {
      seenSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
  };
  await assert.rejects(() => src.read('get_stats'), /timed out after 20ms/);
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted, true);
});

test('rpc transient failures retry with exponential backoff and jitter', async () => {
  const delays = [];
  const cfg = config({ dataSource: 'chain', rpcMaxRetries: 3, rpcRetryBaseMs: 100 });
  const src = new ChainSource(cfg, {
    sleepImpl: async (ms) => delays.push(ms),
    randomImpl: () => 0.5,
  });
  let calls = 0;
  src.client = {
    readContract: async () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('read ECONNRESET');
        error.code = 'ECONNRESET';
        throw error;
      }
      if (calls === 2) throw new Error('HTTP 503 temporarily unavailable');
      return JSON.stringify({ deal_count: 0 });
    },
  };
  const result = await src.read('get_stats');
  assert.deepEqual(result, { deal_count: 0 });
  assert.equal(calls, 3);
  // Full jitter with random=0.5: half of 100, then half of 200.
  assert.deepEqual(delays, [50, 100]);
  assert.equal(backoffDelayMs(0, 100, () => 0), 0);
  assert.ok(backoffDelayMs(3, 100, () => 0.999) < 800);
  assert.equal(isRetryableRpcError(new Error('execution failed')), false);
  assert.equal(isRetryableRpcError(new Error('fetch failed')), true);
});

test('rpc deterministic errors are not retried; retries are bounded', async () => {
  const cfg = config({ dataSource: 'chain', rpcMaxRetries: 2, rpcRetryBaseMs: 1 });
  const src = new ChainSource(cfg, { sleepImpl: async () => {} });
  let calls = 0;
  src.client = {
    readContract: async () => {
      calls += 1;
      throw new Error('Missing or invalid parameters. Details: execution failed');
    },
  };
  await assert.rejects(() => src.read('get_activity_page'), /execution failed/);
  assert.equal(calls, 1);

  calls = 0;
  src.client = {
    readContract: async () => {
      calls += 1;
      throw new Error('fetch failed');
    },
  };
  await assert.rejects(() => src.read('get_stats'), /fetch failed/);
  assert.equal(calls, 3); // initial attempt + 2 retries
});

// ------------------------------------------------------------------
// Poison records
// ------------------------------------------------------------------

test('poison deals and activity are skipped, counted, and keep the cached copy', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = {
    stats: { deal_count: 2 },
    deals: [deal(0), deal(1)],
    activity: [activityEntry(0, 0), activityEntry(1, 1)],
    activity_total: 2,
    activity_floor: 0,
  };
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = makeIndexer(store, source);
  assert.equal((await indexer.syncOnce()).ok, true);
  assert.equal(store.getDeal(1).state, 'OPEN');

  // Deal 1 turns poison, one activity entry is schema-invalid,
  // deal 0 moves on. The poll still applies.
  current = {
    stats: { deal_count: 2 },
    deals: [deal(0, 'DELIVERED'), deal(1, 'BOGUS')],
    activity: [
      activityEntry(2, 0),
      { seq: 3, ts: 1, deal_id: 0, milestone_index: -1, action: '', actor: BUYER, detail: '' },
      activityEntry(4, 1),
    ],
    activity_total: 5,
    activity_floor: 0,
  };
  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.equal(result.skipped_deals, 1);
  assert.equal(result.skipped_activity, 1);
  assert.equal(store.getDeal(0).state, 'DELIVERED');
  // The previously cached copy of the poison deal survives.
  assert.equal(store.getDeal(1).state, 'OPEN');
  // The poison seq is tombstoned, so the cursor advances past it
  // and no permanent gap is reported.
  assert.equal(result.activity_cursor, 4);
  assert.equal(result.activity_gap, false);
  const status = indexer.status();
  assert.deepEqual(status.skipped, { deals: 1, activity: 1 });
  assert.equal(status.activity.skipped_total, 1);
  assert.equal(store.getMeta('last_skipped_deals'), '1');
});

// ------------------------------------------------------------------
// Health liveness / readiness / freshness
// ------------------------------------------------------------------

test('health splits liveness from readiness and reports freshness', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const live = await fetch(`${base}/health/live`);
  assert.equal(live.status, 200);
  assert.equal((await live.json()).status, 'live');

  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 200);
  const readyBody = await ready.json();
  assert.equal(readyBody.status, 'ready');
  assert.equal(readyBody.ready, true);
  assert.ok(readyBody.last_success_at > 0);
  assert.equal(readyBody.freshness.stale, false);
  assert.equal(readyBody.activity.gap, false);
  assert.deepEqual(readyBody.skipped, { deals: 0, activity: 0 });

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');

  // A failing poll fails readiness, never liveness.
  app.source.fetchSnapshot = async () => {
    throw new Error('rpc down');
  };
  await app.indexer.syncOnce();
  const degraded = await fetch(`${base}/health/ready`);
  assert.equal(degraded.status, 503);
  const degradedBody = await degraded.json();
  assert.equal(degradedBody.status, 'not_ready');
  assert.ok(degradedBody.reasons.includes('last_poll_failed'));
  assert.equal(degradedBody.consecutive_failures, 1);
  assert.equal((await fetch(`${base}/health`)).status, 503);
  assert.equal((await fetch(`${base}/health/live`)).status, 200);

  // A stale cache (no recent success) is not ready either.
  app.indexer.lastError = null;
  app.indexer.lastSuccessAt = Math.floor(Date.now() / 1000) - 100000;
  const stale = await fetch(`${base}/health/ready`);
  assert.equal(stale.status, 503);
  const staleBody = await stale.json();
  assert.ok(staleBody.reasons.includes('stale'));
  assert.equal(staleBody.freshness.stale, true);
  assert.ok(staleBody.freshness.age_seconds >= 100000);
});

// ------------------------------------------------------------------
// POST idempotency
// ------------------------------------------------------------------

test('POST idempotency-key replays webhook creation and test pings', async (t) => {
  const received = [];
  const receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());
  const receiverUrl = `http://127.0.0.1:${receiver.address().port}/hook`;

  const { app, base } = await startApp();
  t.after(() => app.close());
  const post = (pathName, payload, headers = {}) =>
    fetch(base + pathName, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });

  const first = await post(
    '/api/webhooks',
    { url: receiverUrl, events: ['deal.state_changed'] },
    { 'idempotency-key': 'create-1' },
  );
  assert.equal(first.status, 201);
  const firstBody = await first.json();

  const replay = await post(
    '/api/webhooks',
    { url: receiverUrl, events: ['deal.state_changed'] },
    { 'idempotency-key': 'create-1' },
  );
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  const replayBody = await replay.json();
  assert.equal(replayBody.id, firstBody.id);
  assert.equal(replayBody.secret, firstBody.secret);
  const listed = await (await fetch(`${base}/api/webhooks`)).json();
  assert.equal(listed.total, 1);

  const conflict = await post(
    '/api/webhooks',
    { url: receiverUrl, events: ['activity'] },
    { 'idempotency-key': 'create-1' },
  );
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'idempotency_conflict');

  const badKey = await post(
    '/api/webhooks',
    { url: receiverUrl },
    { 'idempotency-key': 'has spaces' },
  );
  assert.equal(badKey.status, 400);

  // A validation error is not stored: the key can be reused.
  const invalid = await post(
    '/api/webhooks',
    { url: 'not a url' },
    { 'idempotency-key': 'create-2' },
  );
  assert.equal(invalid.status, 400);
  const fixed = await post(
    '/api/webhooks',
    { url: receiverUrl },
    { 'idempotency-key': 'create-2' },
  );
  assert.equal(fixed.status, 201);

  // Test ping: one delivery for two identical keyed calls.
  const ping1 = await post(
    `/api/webhooks/${firstBody.id}/test`, {}, { 'idempotency-key': 'ping-1' },
  );
  const ping1Body = await ping1.json();
  assert.equal(ping1.status, 202);
  const ping2 = await post(
    `/api/webhooks/${firstBody.id}/test`, {}, { 'idempotency-key': 'ping-1' },
  );
  const ping2Body = await ping2.json();
  assert.equal(ping2.status, 202);
  assert.equal(ping2.headers.get('idempotent-replay'), 'true');
  assert.equal(ping2Body.delivery_id, ping1Body.delivery_id);
  for (let i = 0; i < 100 && received.length < 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(received.length, 1);
  const deliveries = await (
    await fetch(`${base}/api/webhooks/${firstBody.id}/deliveries`)
  ).json();
  assert.equal(deliveries.total, 1);

  // Simulate is idempotent too: the state advances once.
  const sim1 = await post('/api/dev/simulate', { deal_id: 1 }, { 'idempotency-key': 'sim-1' });
  const sim1Body = await sim1.json();
  const sim2 = await post('/api/dev/simulate', { deal_id: 1 }, { 'idempotency-key': 'sim-1' });
  assert.equal(sim2.headers.get('idempotent-replay'), 'true');
  assert.deepEqual(await sim2.json(), sim1Body);
});

// ------------------------------------------------------------------
// Schema version migrations
// ------------------------------------------------------------------

test('db schema is versioned, legacy databases migrate, newer ones are refused', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fresh = new Store(path.join(dir, 'fresh.db'));
  assert.equal(fresh.schemaVersion, Store.SCHEMA_VERSION);
  assert.equal(
    fresh.db.prepare('PRAGMA user_version').get().user_version,
    Store.SCHEMA_VERSION,
  );
  fresh.close();

  // Legacy database: v1 tables, no user_version, no seq column.
  const legacyPath = path.join(dir, 'legacy.db');
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec(`
    CREATE TABLE webhooks (
      id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL,
      events TEXT NOT NULL, address TEXT,
      active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
    );
    CREATE TABLE webhook_deliveries (
      id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL, event TEXT NOT NULL,
      deal_id INTEGER, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_status_code INTEGER,
      last_error TEXT, payload TEXT NOT NULL,
      created_at INTEGER NOT NULL, delivered_at INTEGER
    );
    INSERT INTO webhooks VALUES('wh-1', 'https://hooks.example.com/h', 's', '["*"]', NULL, 1, 1);
    INSERT INTO webhook_deliveries VALUES('d-1', 'wh-1', 'activity', 0, 'delivered', 1, 200, NULL, '{}', 1, 2);
    INSERT INTO webhook_deliveries VALUES('d-2', 'wh-1', 'activity', 0, 'pending', 0, NULL, NULL, '{}', 2, NULL);
  `);
  legacy.close();

  const migrated = new Store(legacyPath);
  assert.equal(migrated.schemaVersion, Store.SCHEMA_VERSION);
  assert.equal(migrated.getWebhook('wh-1').url, 'https://hooks.example.com/h');
  assert.equal(migrated.getDelivery('d-1').seq, 1);
  assert.equal(migrated.getDelivery('d-2').seq, 2);
  // v3 tables exist and work.
  migrated.putIdempotencyKey({
    route: 'POST /x', key: 'k', requestHash: 'h',
    responseStatus: 201, responseBody: '{}', resourceId: 'r',
    createdAt: Math.floor(Date.now() / 1000),
  });
  assert.equal(migrated.getIdempotencyKey('POST /x', 'k').resource_id, 'r');
  migrated.close();

  // Reopening a migrated database is a no-op.
  const reopened = new Store(legacyPath);
  assert.equal(reopened.schemaVersion, Store.SCHEMA_VERSION);
  reopened.close();

  // A database from a newer release is refused, not misread.
  const futurePath = path.join(dir, 'future.db');
  const future = new DatabaseSync(futurePath);
  future.exec(`PRAGMA user_version = ${Store.SCHEMA_VERSION + 1}`);
  future.close();
  assert.throws(() => new Store(futurePath), /newer than this backend supports/);
});

// ------------------------------------------------------------------
// Delete subscription: cascade + in-flight recheck
// ------------------------------------------------------------------

test('deleting a subscription cascade-deletes deliveries and stops in-flight sends', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({ webhookAllowPrivate: false, webhookConcurrency: 1 });
  let releaseFetch;
  let fetchStarted;
  const started = new Promise((resolve) => { fetchStarted = resolve; });
  let fetchCalls = 0;
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => {
      fetchCalls += 1;
      fetchStarted();
      await new Promise((resolve) => { releaseFetch = resolve; });
      return { status: 200, headers: { get: () => null }, body: null };
    },
  });
  const webhook = store.createWebhook({
    id: 'wh-1',
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events: ['*'],
    address: null,
    createdAt: 1,
  });

  const inflight = dispatcher.deliver(webhook, 'webhook.test', {});
  await started;
  const queued = dispatcher.deliver(webhook, 'webhook.test', {});
  assert.equal(store.listDeliveries('wh-1').total, 2);

  // Delete mid-flight, the way the DELETE route does.
  dispatcher.cancelSubscription('wh-1');
  assert.equal(store.deleteWebhook('wh-1'), true);
  assert.equal(store.getWebhook('wh-1'), null);
  assert.equal(store.listDeliveries('wh-1').total, 0);

  releaseFetch();
  assert.equal(await inflight, null);
  assert.equal(await queued, null);
  await dispatcher.drain(1000);
  // The late 200 result did not resurrect a delivery row, and
  // the queued delivery was never sent.
  assert.equal(fetchCalls, 1);
  assert.equal(store.listDeliveries('wh-1').total, 0);
  assert.equal(store.pendingDeliveries().length, 0);
  assert.equal(
    store.recordDelivery({
      id: 'late', webhook_id: 'wh-1', event: 'activity', deal_id: 0,
      status: 'delivered', attempts: 1, payload: '{}', created_at: 1, seq: 9,
    }),
    false,
  );
  assert.equal(store.getDelivery('late'), null);
});

test('a subscription deleted during retry backoff is not delivered to again', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({
    webhookAllowPrivate: false,
    webhookMaxAttempts: 3,
    webhookRetryBaseMs: 60000,
  });
  let fetchCalls = 0;
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => {
      fetchCalls += 1;
      return { status: 500, headers: { get: () => null }, body: null };
    },
  });
  const webhook = store.createWebhook({
    id: 'wh-1',
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const delivery = dispatcher.deliver(webhook, 'webhook.test', {});
  // Wait until the first attempt failed and backoff began.
  for (let i = 0; i < 100 && fetchCalls === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  dispatcher.cancelSubscription('wh-1');
  store.deleteWebhook('wh-1');
  assert.equal(await delivery, null);
  assert.equal(fetchCalls, 1);
  assert.equal(store.listDeliveries('wh-1').total, 0);
});

// ------------------------------------------------------------------
// Config bounds and listen errors
// ------------------------------------------------------------------

test('config values out of range fail fast instead of being clamped', () => {
  const saved = { ...process.env };
  try {
    process.env.PORT = '99999';
    assert.throws(() => loadConfig(), /PORT must be between 0 and 65535/);
    delete process.env.PORT;
    process.env.POLL_INTERVAL_MS = '0';
    assert.throws(() => loadConfig(), /POLL_INTERVAL_MS must be between/);
    delete process.env.POLL_INTERVAL_MS;
    process.env.RPC_MAX_RETRIES = '9';
    assert.throws(() => loadConfig(), /RPC_MAX_RETRIES must be between 0 and 5/);
    delete process.env.RPC_MAX_RETRIES;
  } finally {
    process.env = saved;
  }
  assert.throws(() => loadConfig({ port: 70000 }), /port must be an integer between/);
  assert.throws(() => loadConfig({ pollIntervalMs: 50 }), /pollIntervalMs must be/);
  assert.throws(() => loadConfig({ rpcMaxRetries: -1 }), /rpcMaxRetries must be/);
  assert.throws(() => loadConfig({ pageSize: 101 }), /pageSize must be/);
  assert.throws(() => loadConfig({ typoKey: 1 }), /unknown config override/);
});

test('listen failure rejects with the bind error instead of hanging', async (t) => {
  const first = await startApp();
  t.after(() => first.app.close());
  const port = first.app.server.address().port;

  const second = await createApp(config({ port }), silent);
  t.after(() => second.close());
  await assert.rejects(
    () => second.listen(),
    (error) => {
      assert.equal(error.code, 'EADDRINUSE');
      assert.match(error.message, /failed to listen on 127\.0\.0\.1:/);
      return true;
    },
  );
});


test('idempotency keys expire on read, prune keeps pending deliveries', () => {
  const store = new Store(':memory:');
  store.putIdempotencyKey({
    route: 'POST /api/webhooks', key: 'k1', requestHash: 'h',
    responseStatus: 201, responseBody: '{}', resourceId: 'w1',
    createdAt: 1000,
  });
  assert.ok(store.getIdempotencyKey('POST /api/webhooks', 'k1', 2000));
  assert.equal(
    store.getIdempotencyKey('POST /api/webhooks', 'k1', 1000 + 86401),
    null,
  );
  // Pruning bounds finished rows but never touches the outbox.
  const webhook = store.createWebhook({
    id: 'wh-prune', url: 'https://example.com/hook',
    events: ['activity'], address: null,
    secret: 'test-secret-1234564', createdAt: 1,
  });
  for (let i = 0; i < 5; i += 1) {
    store.recordDelivery({
      id: 'done-' + i, webhook_id: webhook.id, event: 'activity',
      deal_id: 0, status: 'delivered', attempts: 1, payload: '{}',
      created_at: 100 + i, seq: i,
    });
  }
  store.recordDelivery({
    id: 'pending-0', webhook_id: webhook.id, event: 'activity',
    deal_id: 0, status: 'pending', attempts: 0, payload: '{}',
    created_at: 1, seq: 99,
  });
  store.pruneDeliveries(webhook.id, 2);
  assert.ok(store.getDelivery('pending-0'));
  assert.equal(store.listDeliveries(webhook.id, 50, 0).total, 3);
  store.close();
});

test('parseRetryAfterMs handles seconds and HTTP-date, capped', () => {
  const now = Date.parse('2027-01-15T08:00:00Z');
  assert.equal(parseRetryAfterMs('5', now), 5000);
  // The default cap is the one-hour retry-delay ceiling.
  assert.equal(parseRetryAfterMs('3600', now), 3600000);
  assert.equal(parseRetryAfterMs('7200', now), 3600000);
  assert.equal(
    parseRetryAfterMs('Fri, 15 Jan 2027 08:00:30 GMT', now),
    30000,
  );
  assert.equal(parseRetryAfterMs('Fri, 15 Jan 2027 07:00:00 GMT', now), null);
  assert.equal(parseRetryAfterMs('soon', now), null);
  assert.equal(parseRetryAfterMs(null, now), null);
});
