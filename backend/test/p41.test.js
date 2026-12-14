'use strict';

// Round 41: webhook retry schedule lengthened to an
// hour-scale backoff (a receiver outage of minutes used to
// exhaust all 8 attempts inside 5-10 minutes), dropped
// deliveries at the pending cap retain their full payload
// so they can be redelivered instead of reconciled by hand,
// and /metrics gains domain metrics (queue depth, oldest
// pending age, cumulative delivery outcomes, sync lag)
// next to the request counters.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { createServer } = require('../src/server');
const { WebhookDispatcher, retryDelayMs } = require('../src/webhooks');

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
    webhookRetryBaseMs: 1,
    webhookRetryMaxMs: 5,
    webhookTimeoutMs: 1000,
  }, overrides));
}

async function startApp(t, overrides = {}) {
  const app = await createApp(config(overrides), silent);
  const address = await app.listen();
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${address.port}` };
}

function addHook(store, id = 'wh-1') {
  store.createWebhook({
    id,
    url: 'http://127.0.0.1:9/hook',
    secret: 'whsec_p41_test_secret_value',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
}

function seedDelivery(store, webhookId, seq, overrides = {}) {
  const row = Object.assign({
    id: `delivery-${webhookId}-${seq}`,
    webhook_id: webhookId,
    event: 'deal.created',
    deal_id: 1,
    status: 'pending',
    attempts: 0,
    last_status_code: null,
    last_error: null,
    payload: '{}',
    created_at: Math.floor(Date.now() / 1000),
    delivered_at: null,
    seq,
    next_attempt_at: null,
  }, overrides);
  store.recordDelivery(row);
  return row;
}

async function waitFor(check, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ------------------------------------------------------------------
// Retry schedule: hour-scale default, wider config bounds
// ------------------------------------------------------------------

test('default retry schedule spans hours and bounds allow a day-scale one', () => {
  const cfg = loadConfig();
  assert.equal(cfg.webhookMaxAttempts, 10);
  assert.equal(cfg.webhookRetryBaseMs, 60000);
  assert.equal(cfg.webhookRetryMaxMs, 3600000);
  // Delay caps before attempts 2-10, jittered to 50-100%:
  // the schedule spans roughly 2-4 hours, not minutes.
  let capTotal = 0;
  let floorTotal = 0;
  for (let attempt = 1; attempt < cfg.webhookMaxAttempts; attempt += 1) {
    capTotal += retryDelayMs(
      attempt, cfg.webhookRetryBaseMs, cfg.webhookRetryMaxMs, null, () => 1,
    );
    floorTotal += retryDelayMs(
      attempt, cfg.webhookRetryBaseMs, cfg.webhookRetryMaxMs, null, () => 0,
    );
  }
  assert.equal(capTotal, 14580000);
  assert.equal(floorTotal, capTotal / 2);
  assert.ok(floorTotal >= 2 * 3600000 && capTotal <= 4.1 * 3600000);

  // The relaxed ceilings: 20 attempts, a one-hour first
  // delay, a one-day delay ceiling -- via overrides and env.
  const stretched = loadConfig({
    webhookMaxAttempts: 20,
    webhookRetryBaseMs: 3600000,
    webhookRetryMaxMs: 86400000,
  });
  assert.equal(stretched.webhookMaxAttempts, 20);
  assert.equal(stretched.webhookRetryMaxMs, 86400000);
  assert.throws(() => loadConfig({ webhookMaxAttempts: 21 }), /webhookMaxAttempts/);
  assert.throws(
    () => loadConfig({ webhookRetryBaseMs: 3600001, webhookRetryMaxMs: 86400000 }),
    /webhookRetryBaseMs/,
  );
  assert.throws(
    () => loadConfig({ webhookRetryMaxMs: 86400001 }),
    /webhookRetryMaxMs/,
  );
  const saved = process.env.WEBHOOK_RETRY_MAX_MS;
  try {
    process.env.WEBHOOK_RETRY_MAX_MS = '86400000';
    assert.equal(loadConfig().webhookRetryMaxMs, 86400000);
    process.env.WEBHOOK_RETRY_MAX_MS = '86400001';
    assert.throws(() => loadConfig(), /WEBHOOK_RETRY_MAX_MS must be between/);
  } finally {
    if (saved === undefined) delete process.env.WEBHOOK_RETRY_MAX_MS;
    else process.env.WEBHOOK_RETRY_MAX_MS = saved;
  }

  // A dispatcher built without the retry keys falls back to
  // the same defaults, not the old minute-scale ones.
  const store = new Store(':memory:');
  const dispatcher = new WebhookDispatcher(store, {}, { logger: silent });
  assert.equal(dispatcher._maxAttempts(), 10);
  store.close();
});

test('a long Retry-After is honoured up to the one-hour ceiling', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addHook(store);
  // No retry overrides: the shipped defaults decide.
  const cfg = loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    webhookAllowPrivate: true,
  });
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    fetchImpl: async () => ({
      status: 429,
      headers: {
        get: (name) => (name === 'retry-after' ? '7200' : null),
      },
      body: null,
    }),
  });
  t.after(() => dispatcher.stop(1000));
  const startedAt = Math.floor(Date.now() / 1000);
  const [record] = dispatcher.enqueue('deal.updated', { deal: { deal_id: 0 } });
  await waitFor(() => dispatcher.delayed.size === 1, 'backoff to start');
  const waiting = store.getDelivery(record.id);
  assert.equal(waiting.status, 'pending');
  // Two hours asked, one hour honoured: the due time sits an
  // hour out, where the old ceiling parked it five minutes.
  assert.ok(waiting.next_attempt_at >= startedAt + 3595,
    `next_attempt_at ${waiting.next_attempt_at} vs start ${startedAt}`);
  assert.ok(waiting.next_attempt_at <= startedAt + 3605);
});

// ------------------------------------------------------------------
// Dropped deliveries retain the full payload
// ------------------------------------------------------------------

test('dropped delivery keeps its payload and redelivers it verbatim', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addHook(store);
  const dispatcher = new WebhookDispatcher(
    store, config({ webhookMaxPendingPerWebhook: 1 }), { logger: silent },
  );
  t.after(() => dispatcher.stop(1000));
  const data = {
    deal: { deal_id: 7, buyer: BUYER, seller: SELLER, state: 'DELIVERED' },
    previous_state: 'OPEN',
    state: 'DELIVERED',
  };
  const outcome = dispatcher.enqueueMany([
    ['deal.state_changed', { deal: { deal_id: 1, buyer: BUYER, seller: SELLER } }],
    ['deal.state_changed', data],
  ], { kick: false });
  assert.equal(outcome.records.length, 1);
  assert.equal(outcome.dropped, 1);

  const droppedRow = store.listDeliveries('wh-1', 10, 0, 'failed').deliveries[0];
  assert.match(droppedRow.last_error, /^dropped:/);
  const retained = JSON.parse(store.getDelivery(droppedRow.id).payload);
  assert.equal(retained.id, droppedRow.id);
  assert.equal(retained.event, 'deal.state_changed');
  assert.equal(retained.sequence, droppedRow.seq);
  assert.equal(retained.dropped, true);
  assert.deepEqual(retained.data, data);

  // Once the queue drains, redelivery resends the same data
  // under a fresh id/sequence and without the dropped marker.
  store.deleteDelivery(outcome.records[0].id);
  const resent = dispatcher.redeliver(
    store.getWebhook('wh-1'), store.getDelivery(droppedRow.id), { kick: false },
  );
  assert.equal(resent.status, 'pending');
  assert.notEqual(resent.id, droppedRow.id);
  assert.ok(resent.seq > droppedRow.seq);
  const resentPayload = JSON.parse(resent.payload);
  assert.equal(resentPayload.dropped, undefined);
  assert.deepEqual(resentPayload.data, data);
  // The original dropped row stays as the audit record.
  assert.equal(store.getDelivery(droppedRow.id).status, 'failed');
});

test('a legacy dropped row without data still answers delivery_dropped', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addHook(store);
  const dispatcher = new WebhookDispatcher(store, config(), { logger: silent });
  t.after(() => dispatcher.stop(1000));
  // The pre-retention tombstone shape: marker, no data.
  seedDelivery(store, 'wh-1', 1, {
    status: 'failed',
    last_error: 'dropped: pending delivery limit reached',
    payload: JSON.stringify({
      id: null, event: 'deal.created', sequence: 1,
      created_at: 1, dropped: true,
    }),
  });
  assert.throws(
    () => dispatcher.redeliver(
      store.getWebhook('wh-1'), store.getDelivery('delivery-wh-1-1'),
      { kick: false },
    ),
    (error) => error.code === 'WEBHOOK_DELIVERY_DROPPED',
  );
});

// ------------------------------------------------------------------
// Cumulative delivery counters
// ------------------------------------------------------------------

test('delivery counters count first terminal transitions and never shrink', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addHook(store);
  assert.deepEqual(store.deliveryCounters(), {
    deliveries_created_total: 0,
    deliveries_delivered_total: 0,
    deliveries_failed_total: 0,
    deliveries_dropped_total: 0,
  });

  // One delivered (re-recorded per attempt: counted once),
  // one failed, one dropped, two cancelled in bulk.
  const delivered = seedDelivery(store, 'wh-1', 1);
  store.recordDelivery({ ...delivered, status: 'delivering', attempts: 1 });
  store.recordDelivery({ ...delivered, status: 'pending', attempts: 1 });
  store.recordDelivery({ ...delivered, status: 'delivered', attempts: 2 });
  store.recordDelivery({ ...delivered, status: 'delivered', attempts: 2 });
  seedDelivery(store, 'wh-1', 2, { status: 'failed', attempts: 3 });
  seedDelivery(store, 'wh-1', 3, {
    status: 'failed',
    last_error: 'dropped: pending delivery limit reached',
  });
  seedDelivery(store, 'wh-1', 4);
  seedDelivery(store, 'wh-1', 5);
  assert.equal(store.cancelPendingDeliveriesForWebhook('wh-1', 'cancelled: test'), 2);
  assert.deepEqual(store.deliveryCounters(), {
    deliveries_created_total: 5,
    deliveries_delivered_total: 1,
    deliveries_failed_total: 3,
    deliveries_dropped_total: 1,
  });

  // Pruning the retained log and deleting the subscription
  // do not move the cumulative counters backwards.
  store.pruneDeliveries('wh-1', 0);
  assert.equal(store.listDeliveries('wh-1', 10, 0).total, 0);
  store.deleteWebhook('wh-1');
  assert.equal(store.deliveryCounters().deliveries_created_total, 5);
  assert.equal(store.deliveryCounters().deliveries_dropped_total, 1);

  // A rolled-back enqueue rolls its counter bump back too.
  addHook(store, 'wh-2');
  assert.throws(() => store.transaction(() => {
    seedDelivery(store, 'wh-2', 1, { status: 'delivered' });
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.deliveryCounters().deliveries_created_total, 5);
  assert.equal(store.deliveryCounters().deliveries_delivered_total, 1);
});

test('v11 migration seeds the counters from the retained log', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const seed = new Store(dbPath, { logger: silent });
  addHook(seed);
  seedDelivery(seed, 'wh-1', 1, { status: 'delivered', attempts: 1 });
  seedDelivery(seed, 'wh-1', 2, { status: 'failed', attempts: 3 });
  seedDelivery(seed, 'wh-1', 3, { status: 'failed' }); // no error recorded
  seedDelivery(seed, 'wh-1', 4, {
    status: 'failed',
    last_error: 'dropped: pending delivery limit reached',
  });
  seedDelivery(seed, 'wh-1', 5);
  // Rewind to a pre-counter database: no counter keys, v10.
  seed.db.exec(
    "DELETE FROM meta WHERE key LIKE 'deliveries_%_total'",
  );
  seed.db.exec('PRAGMA user_version = 10');
  seed.close();

  const migrated = new Store(dbPath, { logger: silent });
  t.after(() => migrated.close());
  assert.equal(migrated.schemaVersion, Store.SCHEMA_VERSION);
  assert.deepEqual(migrated.deliveryCounters(), {
    deliveries_created_total: 5,
    deliveries_delivered_total: 1,
    deliveries_failed_total: 2,
    deliveries_dropped_total: 1,
  });
  // And counting continues from the seed, not from zero.
  seedDelivery(migrated, 'wh-1', 6, { status: 'delivered', attempts: 1 });
  assert.equal(migrated.deliveryCounters().deliveries_created_total, 6);
  assert.equal(migrated.deliveryCounters().deliveries_delivered_total, 2);
});

// ------------------------------------------------------------------
// /metrics domain block
// ------------------------------------------------------------------

test('GET /metrics reports queue depth, oldest pending, counters and sync lag', async (t) => {
  const { app, base } = await startApp(t);
  const now = Math.floor(Date.now() / 1000);
  addHook(app.store);
  seedDelivery(app.store, 'wh-1', 1, { created_at: now - 120 });
  seedDelivery(app.store, 'wh-1', 2, {
    status: 'delivering', attempts: 1, created_at: now - 60,
  });
  seedDelivery(app.store, 'wh-1', 3, {
    status: 'delivered', attempts: 1, created_at: now - 300,
  });
  seedDelivery(app.store, 'wh-1', 4, {
    status: 'failed',
    created_at: now - 200,
    last_error: 'dropped: pending delivery limit reached',
  });

  const json = await (await fetch(`${base}/metrics`, {
    headers: { accept: 'application/json' },
  })).json();
  const domain = json.domain;
  assert.equal(domain.webhook_queue_depth, 2);
  assert.equal(domain.webhook_pending, 1);
  assert.equal(domain.webhook_delivering, 1);
  assert.equal(domain.webhook_queued, 0);
  assert.equal(domain.webhook_in_flight, 0);
  assert.equal(domain.webhook_delayed, 0);
  assert.ok(domain.webhook_oldest_pending_age_seconds >= 120);
  assert.ok(domain.webhook_oldest_pending_age_seconds < 140);
  assert.equal(domain.deliveries_created_total, 4);
  assert.equal(domain.deliveries_delivered_total, 1);
  assert.equal(domain.deliveries_failed_total, 0);
  assert.equal(domain.deliveries_dropped_total, 1);
  // The mock sync already succeeded: lag is a small
  // non-negative age, and the activity lag is a count.
  assert.ok(Number.isInteger(domain.sync_lag_seconds));
  assert.ok(domain.sync_lag_seconds >= 0 && domain.sync_lag_seconds < 60);
  assert.ok(domain.activity_lag_entries === null
    || (Number.isInteger(domain.activity_lag_entries)
      && domain.activity_lag_entries >= 0));
  assert.ok(Number.isInteger(domain.last_success_at));
  assert.equal(domain.consecutive_poll_failures, 0);

  const text = await (await fetch(`${base}/metrics`)).text();
  assert.match(text, /# TYPE agent_escrow_webhook_queue_depth gauge/);
  assert.match(text, /agent_escrow_webhook_queue_depth 2/);
  assert.match(text, /agent_escrow_webhook_oldest_pending_age_seconds 1\d\d/);
  assert.match(text, /# TYPE agent_escrow_deliveries_created_total counter/);
  assert.match(text, /agent_escrow_deliveries_created_total 4/);
  assert.match(text, /agent_escrow_deliveries_delivered_total 1/);
  assert.match(text, /agent_escrow_deliveries_failed_total 0/);
  assert.match(text, /agent_escrow_deliveries_dropped_total 1/);
  assert.match(text, /agent_escrow_sync_lag_seconds \d+/);
  assert.match(text, /agent_escrow_poll_consecutive_failures 0/);

  // An empty queue omits the oldest-pending series instead
  // of reporting a misleading zero age.
  app.store.deleteDelivery('delivery-wh-1-1');
  app.store.deleteDelivery('delivery-wh-1-2');
  const drained = await (await fetch(`${base}/metrics`)).text();
  assert.match(drained, /agent_escrow_webhook_queue_depth 0/);
  assert.doesNotMatch(drained, /agent_escrow_webhook_oldest_pending_age_seconds/);
  const drainedJson = await (await fetch(`${base}/metrics`, {
    headers: { accept: 'application/json' },
  })).json();
  assert.equal(drainedJson.domain.webhook_oldest_pending_age_seconds, null);
  // Counters are cumulative: deleting rows does not rewind them.
  assert.equal(drainedJson.domain.deliveries_created_total, 4);

  // The OpenAPI document describes the domain block.
  const openapi = await (await fetch(`${base}/api/openapi.json`)).json();
  const metricsSchema = openapi.components.schemas.Metrics;
  assert.ok(metricsSchema.required.includes('domain'));
  assert.ok(metricsSchema.properties.domain.required
    .includes('deliveries_dropped_total'));
  assert.ok(metricsSchema.properties.domain.required
    .includes('sync_lag_seconds'));
});

test('GET /metrics stays up with null domain values before any sync', async (t) => {
  const server = createServer({
    store: { dealCount: () => 0 },
    indexer: {
      status: () => ({
        source: 'mock',
        last_poll_at: null,
        last_success_at: null,
        last_error: null,
        consecutive_failures: 0,
        poll_interval_ms: 60000,
        next_poll_delay_ms: null,
        last_chain_reset_at: null,
        last_chain_reset_reason: null,
        skipped: { deals: 0, activity: 0 },
        dropped_deliveries: 0,
        activity: {
          cursor: -1, max_seq: null, chain_count: null,
          missing: 0, skipped_total: 0, gap: false,
        },
      }),
    },
    dispatcher: {},
    config: config(),
    source: { kind: 'mock' },
    logger: silent,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = await (await fetch(`${base}/metrics`, {
    headers: { accept: 'application/json' },
  })).json();
  assert.equal(json.domain.webhook_queue_depth, null);
  assert.equal(json.domain.deliveries_created_total, null);
  assert.equal(json.domain.sync_lag_seconds, null);
  assert.equal(json.domain.activity_lag_entries, null);
  const text = await (await fetch(`${base}/metrics`)).text();
  assert.doesNotMatch(text, /agent_escrow_sync_lag_seconds/);
  assert.doesNotMatch(text, /agent_escrow_webhook_queue_depth/);
  assert.match(text, /process_uptime_seconds \d+/);
});

test('docs describe the hour-scale schedule, dropped redelivery and domain metrics', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /WEBHOOK_RETRY_MAX_MS.*3600000/);
  assert.match(readme, /agent_escrow_deliveries_dropped_total/);
  assert.match(readme, /agent_escrow_sync_lag_seconds/);
  assert.match(readme, /p41\.test\.js/);
  const api = fs.readFileSync(
    path.join(__dirname, '..', '..', 'docs', 'api.md'), 'utf8',
  );
  assert.match(api, /10 attempts by default/);
  assert.match(api, /deliveries_dropped_total/);
});
