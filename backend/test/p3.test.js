'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { Indexer, validateSnapshot } = require('../src/indexer');
const { WebhookDispatcher } = require('../src/webhooks');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const silent = { log() {}, warn() {}, error() {} };
const okResponse = { status: 200, headers: { get: () => null }, body: null };
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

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

function postJson(base, pathName, payload, headers = {}) {
  return fetch(base + pathName, {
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

function deal(dealId, state = 'OPEN') {
  return {
    deal_id: dealId,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state,
    total_amount_wei: '1000',
    milestones: [{ index: 0, amount_wei: '1000', state: 'OPEN' }],
  };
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

function addWebhook(store, id = 'wh-1', events = ['*']) {
  return store.createWebhook({
    id,
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events,
    address: null,
    createdAt: 1,
  });
}

function addDelivery(store, id, overrides = {}) {
  const record = Object.assign(
    {
      id,
      webhook_id: 'wh-1',
      event: 'deal.created',
      deal_id: 0,
      status: 'pending',
      attempts: 0,
      last_status_code: null,
      last_error: null,
      payload: '{}',
      created_at: 1,
      delivered_at: null,
      seq: 1,
    },
    overrides,
  );
  store.recordDelivery(record);
  return record;
}

// ------------------------------------------------------------------
// Transaction rollback and the cursor/tombstone caches
// ------------------------------------------------------------------

test('a rolled-back transaction does not pollute the cursor caches', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.insertActivity([activityEntry(0)]);
  store.recordSkippedActivity([{ seq: 5, reason: 'invalid' }], 1);
  // Prime both caches.
  assert.equal(store.activityCursor(), 0);
  assert.equal(store.activityStatus().skipped_total, 1);

  assert.throws(
    () => store.transaction(() => {
      store.insertActivity([activityEntry(1)]);
      store.recordSkippedActivity([{ seq: 2, reason: 'invalid' }], 1);
      // Both caches advance inside the transaction...
      assert.equal(store.activityCursor(), 2);
      assert.equal(store.activityStatus().skipped_total, 2);
      throw new Error('boom');
    }),
    /boom/,
  );
  // ...but the rollback undid the rows, so the caches must not
  // keep describing them.
  assert.equal(store.activityCursor(), 0);
  assert.equal(store.activityStatus().skipped_total, 1);
  assert.equal(store.listActivity({}).total, 1);

  // A committed transaction still maintains the caches.
  store.transaction(() => {
    store.insertActivity([activityEntry(1)]);
    store.recordSkippedActivity([{ seq: 2, reason: 'invalid' }], 1);
  });
  assert.equal(store.activityCursor(), 2);
  assert.equal(store.activityStatus().skipped_total, 2);
});

test('transaction refuses async and thenable callbacks', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());

  // An async callback is refused before it runs at all: its
  // synchronous prefix must not write outside a transaction.
  assert.throws(
    () => store.transaction(async () => {
      store.insertActivity([activityEntry(0)]);
    }),
    /must be synchronous/,
  );
  assert.equal(store.listActivity({}).total, 0);

  // A synchronous callback returning a thenable is refused and
  // its writes roll back.
  assert.throws(
    () => store.transaction(() => {
      store.insertActivity([activityEntry(0)]);
      return Promise.resolve();
    }),
    /thenable/,
  );
  assert.equal(store.listActivity({}).total, 0);

  // A rejecting thenable surfaces as the refusal, not as an
  // unhandled rejection later.
  assert.throws(
    () => store.transaction(() => Promise.reject(new Error('late failure'))),
    /thenable/,
  );

  // The store is left usable, outside any transaction.
  assert.equal(store.transaction(() => 'ok'), 'ok');
  store.insertActivity([activityEntry(0)]);
  assert.equal(store.activityCursor(), 0);
});

// ------------------------------------------------------------------
// Future activity seqs
// ------------------------------------------------------------------

test('activity at or past activity_total is poison, never stored or tombstoned', async (t) => {
  const snapshot = {
    stats: { deal_count: 1 },
    deals: [deal(0)],
    activity: [activityEntry(0), activityEntry(1), activityEntry(2), activityEntry(9)],
    activity_total: 2,
    activity_floor: 0,
  };
  const validated = validateSnapshot(snapshot);
  assert.deepEqual(validated.activity.map((entry) => entry.seq), [0, 1]);
  assert.equal(validated.skipped.activity.length, 2);
  assert.ok(validated.skipped.activity.every((entry) => entry.tombstone === false));
  assert.match(validated.skipped.activity[0].reason, /activity_total/);

  // Through the indexer: counted as skipped, no row, no
  // tombstone, and the cursor stops at the real head.
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = snapshot;
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = new Indexer({
    source,
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
  const first = await indexer.syncOnce();
  assert.equal(first.ok, true);
  assert.equal(first.skipped_activity, 2);
  assert.equal(first.new_activity, 2);
  assert.equal(store.listActivity({}).total, 2);
  assert.equal(store.activityStatus().skipped_total, 0);
  assert.equal(store.activityStatus().cursor, 1);
  assert.equal(store.activityStatus().max_seq, 1);

  // When the total catches up, the real seq 2 lands normally:
  // nothing tombstoned it and no future row shadows it.
  current = {
    stats: { deal_count: 1 },
    deals: [deal(0)],
    activity: [activityEntry(2)],
    activity_total: 3,
    activity_floor: 0,
  };
  const second = await indexer.syncOnce();
  assert.equal(second.ok, true);
  assert.equal(second.skipped_activity, 0);
  assert.equal(second.new_activity, 1);
  assert.equal(store.activityStatus().cursor, 2);
});

// ------------------------------------------------------------------
// Idempotency rows die with their webhook
// ------------------------------------------------------------------

test('deleting a webhook removes its idempotency rows only', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store, 'wh-1');
  addWebhook(store, 'wh-10');
  const put = (route, key, resourceId) => store.putIdempotencyKey({
    route,
    key,
    requestHash: 'hash',
    responseStatus: 201,
    responseBody: '{}',
    resourceId,
    createdAt: 1000,
  });
  put('POST /api/webhooks', 'create-1', 'wh-1');
  put('POST /api/webhooks/wh-1/test', 'ping-1', 'delivery-1');
  put('POST /api/webhooks/wh-1/deliveries/delivery-1/redeliver', 'redo-1', 'delivery-2');
  put('POST /api/webhooks', 'create-10', 'wh-10');
  put('POST /api/webhooks/wh-10/test', 'ping-10', 'delivery-10');
  put('POST /api/dev/simulate', 'sim-1', '0');

  assert.equal(store.deleteWebhook('wh-1'), true);
  assert.equal(store.getIdempotencyKey('POST /api/webhooks', 'create-1', 1000), null);
  assert.equal(
    store.getIdempotencyKey('POST /api/webhooks/wh-1/test', 'ping-1', 1000),
    null,
  );
  assert.equal(
    store.getIdempotencyKey(
      'POST /api/webhooks/wh-1/deliveries/delivery-1/redeliver', 'redo-1', 1000,
    ),
    null,
  );
  // Other subscriptions and unrelated routes keep their rows.
  assert.ok(store.getIdempotencyKey('POST /api/webhooks', 'create-10', 1000));
  assert.ok(store.getIdempotencyKey('POST /api/webhooks/wh-10/test', 'ping-10', 1000));
  assert.ok(store.getIdempotencyKey('POST /api/dev/simulate', 'sim-1', 1000));
});

test('recreating after delete with the same idempotency key creates fresh', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const body = { url: 'http://127.0.0.1:9/hook', events: ['deal.created'] };
  const headers = { 'idempotency-key': 'create-then-delete' };

  const first = await postJson(base, '/api/webhooks', body, headers);
  assert.equal(first.status, 201);
  const firstBody = await first.json();

  const removed = await fetch(`${base}/api/webhooks/${firstBody.id}`, {
    method: 'DELETE',
  });
  assert.equal(removed.status, 200);
  await removed.json();

  // The stored creation response named a deleted webhook; the
  // repeat must create a new subscription, not replay it.
  const second = await postJson(base, '/api/webhooks', body, headers);
  assert.equal(second.status, 201);
  assert.equal(second.headers.get('idempotent-replay'), null);
  const secondBody = await second.json();
  assert.notEqual(secondBody.id, firstBody.id);
  const listed = await (await fetch(`${base}/api/webhooks`)).json();
  assert.deepEqual(listed.webhooks.map((webhook) => webhook.id), [secondBody.id]);
});

// ------------------------------------------------------------------
// Dispatcher: exhausted rows, stop waiters, cancelled cleanup
// ------------------------------------------------------------------

test('recovery fails rows already at the attempt cap without sending', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  addDelivery(store, 'exhausted', { attempts: 3, seq: 1 });
  addDelivery(store, 'over', { attempts: 7, seq: 2, status: 'delivering' });
  addDelivery(store, 'owed', { attempts: 2, seq: 3 });

  let sent = 0;
  const dispatcher = new WebhookDispatcher(
    store,
    config({ webhookMaxAttempts: 3 }),
    {
      logger: silent,
      lookupImpl: publicLookup,
      fetchImpl: async () => {
        sent += 1;
        return okResponse;
      },
    },
  );
  t.after(() => dispatcher.stop(1000));
  assert.equal(dispatcher.recover(), 1);
  await dispatcher.drain(5000);
  assert.equal(sent, 1);
  assert.equal(store.getDelivery('exhausted').status, 'failed');
  assert.match(store.getDelivery('exhausted').last_error, /attempts exhausted/);
  assert.equal(store.getDelivery('over').status, 'failed');
  assert.equal(store.getDelivery('owed').status, 'delivered');
  assert.equal(store.getDelivery('owed').attempts, 3);
});

test('backlog refill fails exhausted rows instead of sending them', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  addDelivery(store, 'first', { attempts: 0, seq: 1 });
  addDelivery(store, 'exhausted', { attempts: 2, seq: 2 });

  let sent = 0;
  const dispatcher = new WebhookDispatcher(
    store,
    config({ webhookMaxAttempts: 2, webhookMaxPendingPerWebhook: 1 }),
    {
      logger: silent,
      lookupImpl: publicLookup,
      fetchImpl: async () => {
        sent += 1;
        return okResponse;
      },
    },
  );
  t.after(() => dispatcher.stop(1000));
  // The cap queues only the first row; the exhausted row waits
  // in the outbox and is settled by the refill, unsent.
  assert.equal(dispatcher.recover(), 1);
  await dispatcher.drain(5000);
  await waitFor(
    () => store.getDelivery('exhausted').status === 'failed',
    'exhausted backlog row to fail',
  );
  assert.equal(sent, 1);
  assert.equal(store.getDelivery('first').status, 'delivered');
  assert.equal(store.pendingDeliveryCount('wh-1'), 0);
});

test('stop settles waiters for queued and abort-ignoring deliveries', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  const dispatcher = new WebhookDispatcher(
    store,
    config({ webhookConcurrency: 1, webhookTimeoutMs: 100 }),
    {
      logger: silent,
      lookupImpl: publicLookup,
      // Never resolves and ignores the abort signal.
      fetchImpl: () => new Promise(() => {}),
    },
  );
  const [active] = dispatcher.enqueue('webhook.test', {});
  const [queued] = dispatcher.enqueue('webhook.test', {});
  const activeWaiter = dispatcher.whenDelivered(active.id);
  const queuedWaiter = dispatcher.whenDelivered(queued.id);

  assert.equal(await dispatcher.stop(50), false);
  const settled = await Promise.race([
    Promise.all([activeWaiter, queuedWaiter]),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('waiters hung past stop')), 2000);
    }),
  ]);
  assert.equal(settled[0].id, active.id);
  assert.equal(settled[1].id, queued.id);
  assert.equal(dispatcher.waiters.size, 0);
  assert.equal(dispatcher.cancelled.size, 0);
  // Rows stay pending for the next start.
  assert.equal(store.pendingDeliveryCount('wh-1'), 2);
});

test('cancelled set does not leak queued, backoff or in-flight ids', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store, 'wh-queued', ['deal.created']);
  addWebhook(store, 'wh-backoff', ['deal.updated']);
  addWebhook(store, 'wh-active', ['webhook.test']);

  // Queued (never started): dropped by cancel, no marker left.
  const queuedDispatcher = new WebhookDispatcher(store, config(), {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => okResponse,
  });
  const queuedRecords = queuedDispatcher.enqueue('deal.created', {}, { kick: false });
  const queuedWaiter = queuedDispatcher.whenDelivered(queuedRecords[0].id);
  queuedDispatcher.cancelSubscription('wh-queued');
  assert.equal(await queuedWaiter, null);
  assert.equal(queuedDispatcher.cancelled.size, 0);
  store.deleteWebhook('wh-queued');

  // Waiting out a backoff: timer dropped, no marker left.
  const backoffDispatcher = new WebhookDispatcher(
    store,
    config({ webhookRetryBaseMs: 60000, webhookRetryMaxMs: 60000 }),
    {
      logger: silent,
      lookupImpl: publicLookup,
      fetchImpl: async () => ({ status: 500, headers: { get: () => null }, body: null }),
    },
  );
  const [backoffRecord] = backoffDispatcher.enqueue('deal.updated', {});
  await waitFor(() => backoffDispatcher.delayed.size === 1, 'backoff to start');
  const backoffWaiter = backoffDispatcher.whenDelivered(backoffRecord.id);
  backoffDispatcher.cancelSubscription('wh-backoff');
  assert.equal(await backoffWaiter, null);
  assert.equal(backoffDispatcher.delayed.size, 0);
  assert.equal(backoffDispatcher.cancelled.size, 0);
  store.deleteWebhook('wh-backoff');

  // In flight: the marker lives only until the attempt settles.
  const activeDispatcher = new WebhookDispatcher(store, config(), {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  const [activeRecord] = activeDispatcher.enqueue('webhook.test', {});
  const activeWaiter = activeDispatcher.whenDelivered(activeRecord.id);
  await waitFor(() => activeDispatcher.active.size === 1, 'attempt to start');
  activeDispatcher.cancelSubscription('wh-active');
  store.deleteWebhook('wh-active');
  assert.equal(await activeWaiter, null);
  await activeDispatcher.drain(5000);
  assert.equal(activeDispatcher.cancelled.size, 0);
});

// ------------------------------------------------------------------
// Config validation
// ------------------------------------------------------------------

test('boolean config overrides must be booleans', () => {
  for (const key of [
    'rpcAllowLoopbackHttp',
    'production',
    'allowInsecurePublic',
    'trustProxy',
    'webhookAllowPrivate',
    'webhookRequireHttps',
    'emitOnFirstSync',
  ]) {
    for (const value of ['false', 'true', '0', 0, 1, null]) {
      assert.throws(
        () => loadConfig({ [key]: value }),
        new RegExp(`${key} must be a boolean`),
        `${key}=${JSON.stringify(value)}`,
      );
    }
  }
  assert.equal(loadConfig({ trustProxy: true }).trustProxy, true);
  assert.equal(loadConfig({ emitOnFirstSync: false }).emitOnFirstSync, false);
});

test('CORS_ORIGIN rejects trailing slashes and paths', () => {
  for (const corsOrigin of [
    'https://frontend.example.com/',
    'https://frontend.example.com/app',
    'https://frontend.example.com/?next=/',
    'https://frontend.example.com/#frag',
    'https://user@frontend.example.com',
    'ftp://frontend.example.com',
    'frontend.example.com',
    'https://frontend.example.com,https://other.example.com/',
    'https://frontend.example.com,,https://other.example.com',
  ]) {
    assert.throws(
      () => loadConfig({ corsOrigin }),
      /CORS_ORIGIN entries must be origins/,
      corsOrigin,
    );
  }
  assert.equal(loadConfig({ corsOrigin: '*' }).corsOrigin, '*');
  assert.equal(
    loadConfig({ corsOrigin: 'https://frontend.example.com' }).corsOrigin,
    'https://frontend.example.com',
  );
  assert.equal(
    loadConfig({ corsOrigin: 'http://localhost:8000, http://127.0.0.1:8000' }).corsOrigin,
    'http://localhost:8000,http://127.0.0.1:8000',
  );
  assert.equal(loadConfig({ corsOrigin: '  ' }).corsOrigin, '');

  const saved = process.env.CORS_ORIGIN;
  try {
    process.env.CORS_ORIGIN = 'https://frontend.example.com/';
    assert.throws(() => loadConfig(), /CORS_ORIGIN entries must be origins/);
  } finally {
    if (saved === undefined) delete process.env.CORS_ORIGIN;
    else process.env.CORS_ORIGIN = saved;
  }
});

test('WEBHOOK_API_KEY is trimmed before use and length checks', () => {
  assert.equal(
    loadConfig({ webhookApiKey: '  a-long-enough-key  ' }).webhookApiKey,
    'a-long-enough-key',
  );
  assert.equal(loadConfig({ webhookApiKey: '   ' }).webhookApiKey, '');
  // Padding must not carry a short key past the length check.
  assert.throws(
    () => loadConfig({ host: '0.0.0.0', webhookApiKey: '  short  ' }),
    /at least 16/,
  );

  const saved = process.env.WEBHOOK_API_KEY;
  try {
    process.env.WEBHOOK_API_KEY = '  env-key-with-padding  ';
    assert.equal(loadConfig().webhookApiKey, 'env-key-with-padding');
  } finally {
    if (saved === undefined) delete process.env.WEBHOOK_API_KEY;
    else process.env.WEBHOOK_API_KEY = saved;
  }
});

// ------------------------------------------------------------------
// enqueueMany round caches and the sequence index
// ------------------------------------------------------------------

test('enqueueMany caches webhooks, sequences and serialized data per round', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store, 'wh-1');
  addWebhook(store, 'wh-2');
  const dispatcher = new WebhookDispatcher(store, config(), {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => okResponse,
  });
  t.after(() => dispatcher.stop(1000));

  let webhookReads = 0;
  const originalGetWebhook = store.getWebhook.bind(store);
  store.getWebhook = (id) => {
    webhookReads += 1;
    return originalGetWebhook(id);
  };
  let sequenceReads = 0;
  const originalSequence = store.nextDeliverySequence.bind(store);
  store.nextDeliverySequence = (id) => {
    sequenceReads += 1;
    return originalSequence(id);
  };

  let serializations = 0;
  const events = Array.from({ length: 5 }, (_, i) => {
    const data = {
      deal: { deal_id: i, buyer: BUYER, seller: SELLER },
      toJSON() {
        serializations += 1;
        return { deal: this.deal, n: i };
      },
    };
    return ['deal.state_changed', data];
  });
  const { records, dropped } = dispatcher.enqueueMany(events, { kick: false });
  assert.equal(dropped, 0);
  assert.equal(records.length, 10);
  // No per-delivery subscription re-read, one sequence read per
  // subscription, one data serialization per event.
  assert.equal(webhookReads, 0);
  assert.equal(sequenceReads, 2);
  assert.equal(serializations, 5);

  for (const webhookId of ['wh-1', 'wh-2']) {
    const mine = records.filter((record) => record.webhook_id === webhookId);
    assert.deepEqual(mine.map((record) => record.seq), [1, 2, 3, 4, 5]);
    for (const [i, record] of mine.entries()) {
      const payload = JSON.parse(record.payload);
      assert.equal(payload.id, record.id);
      assert.equal(payload.event, 'deal.state_changed');
      assert.equal(payload.sequence, i + 1);
      assert.deepEqual(payload.data, {
        deal: { deal_id: i, buyer: BUYER, seller: SELLER },
        n: i,
      });
    }
  }
  assert.equal(new Set(records.map((record) => record.id)).size, 10);

  dispatcher.kick();
  assert.equal(await dispatcher.drain(5000), true);
  assert.equal(store.pendingDeliveryCount('wh-1'), 0);
  assert.equal(store.pendingDeliveryCount('wh-2'), 0);
});

test('schema v4/v5 adds the unique (webhook_id, seq) index, including on upgrade', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'index.db');

  const indexSql = (store) => {
    const row = store.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' " +
          "AND name = 'idx_deliveries_webhook_seq'",
      )
      .get();
    return row ? row.sql : null;
  };

  const fresh = new Store(dbPath);
  assert.match(indexSql(fresh), /CREATE UNIQUE INDEX/);
  assert.match(indexSql(fresh), /webhook_deliveries\(webhook_id, seq\)/);
  // Simulate a v3 database: drop the index and rewind the
  // version; reopening must re-apply the migration.
  fresh.db.exec('DROP INDEX idx_deliveries_webhook_seq');
  fresh.db.exec('PRAGMA user_version = 3');
  fresh.close();

  const upgraded = new Store(dbPath);
  t.after(() => upgraded.close());
  assert.equal(upgraded.schemaVersion, Store.SCHEMA_VERSION);
  assert.match(indexSql(upgraded), /webhook_deliveries\(webhook_id, seq\)/);
  const plan = upgraded.db
    .prepare(
      'EXPLAIN QUERY PLAN SELECT COALESCE(MAX(seq), 0) ' +
        'FROM webhook_deliveries WHERE webhook_id = ?',
    )
    .all('wh-1')
    .map((row) => row.detail)
    .join(' ');
  assert.match(plan, /idx_deliveries_webhook_seq/);
});

// ------------------------------------------------------------------
// Test ping answers 202 like redeliver
// ------------------------------------------------------------------

test('test ping returns 202 with delivery_id without waiting for delivery', async (t) => {
  const received = [];
  const receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      // Slow receiver: the ping response must not wait for it.
      setTimeout(() => {
        res.writeHead(200);
        res.end();
      }, 300);
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());

  const { app, base } = await startApp();
  t.after(() => app.close());
  const created = await (
    await postJson(base, '/api/webhooks', {
      url: `http://127.0.0.1:${receiver.address().port}/hook`,
    })
  ).json();

  const started = Date.now();
  const ping = await postJson(base, `/api/webhooks/${created.id}/test`, {});
  const elapsed = Date.now() - started;
  assert.equal(ping.status, 202);
  const pingBody = await ping.json();
  assert.ok(pingBody.delivery_id);
  assert.equal(pingBody.event, 'webhook.test');
  assert.equal(pingBody.sequence, 1);
  assert.ok(elapsed < 250, `ping took ${elapsed}ms, delivery takes 300ms`);

  await waitFor(
    () => app.store.getDelivery(pingBody.delivery_id)?.status === 'delivered',
    'test ping delivery to land',
  );
  assert.equal(received.length, 1);
  assert.equal(received[0].id, pingBody.delivery_id);
  assert.equal(received[0].event, 'webhook.test');
});
