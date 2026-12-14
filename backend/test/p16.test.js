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
const { Indexer } = require('../src/indexer');
const {
  TokenBucketLimiter, clientKeyFor, normalizeClientKey,
} = require('../src/server');
const { WebhookDispatcher, matchesSubscription } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const SECRET = 'kX9$mQ2!vR7#zL4&pW8';
const okResponse = { status: 200, headers: { get: () => null }, body: null };
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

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

function addWebhook(store, id = 'wh-1', extra = {}) {
  store.createWebhook({
    id,
    url: 'https://hooks.example.com/hook',
    secret: SECRET,
    events: ['*'],
    address: null,
    createdAt: 1000,
    ...extra,
  });
  return store.getWebhook(id);
}

function seedDelivery(store, id, extra = {}) {
  const record = {
    id,
    webhook_id: 'wh-1',
    event: 'deal.created',
    deal_id: 0,
    status: 'pending',
    attempts: 0,
    last_status_code: null,
    last_error: null,
    payload: JSON.stringify({ id, event: 'deal.created', sequence: 1 }),
    created_at: 1000,
    delivered_at: null,
    seq: 1,
    next_attempt_at: null,
    ...extra,
  };
  store.recordDelivery(record);
  return record;
}

function deal(dealId, extra = {}) {
  return Object.assign({
    deal_id: dealId,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'OPEN',
    title: `deal ${dealId}`,
    criteria: 'criteria',
    total_amount_wei: '1000',
    amount_wei: '1000',
    created_at: 1700000000,
    milestones: [{
      index: 0, title: 'm', criteria: 'c', amount_wei: '1000', state: 'OPEN',
    }],
  }, extra);
}

function activityEntry(seq, dealId = 0, extra = {}) {
  return Object.assign({
    seq,
    ts: 1700000000 + seq,
    deal_id: dealId,
    milestone_index: -1,
    action: 'deal_created',
    actor: BUYER,
    detail: '',
  }, extra);
}

function snapshot(deals, activity, activityTotal) {
  return {
    stats: { deal_count: deals.length },
    deals,
    activity,
    activity_total: activityTotal,
    activity_floor: 0,
  };
}

// ------------------------------------------------------------------
// PATCH/DELETE webhook races
// ------------------------------------------------------------------

test('PATCH disabling is judged on fresh state and cancels after commit', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const webhook = addWebhook(app.store, 'wh-race');
  const [queued] = app.dispatcher.enqueue(
    'deal.created', { deal: deal(0) }, { kick: false },
  );
  assert.equal(app.store.getDelivery(queued.id).status, 'pending');

  // The copy read before the body arrives says inactive (a
  // concurrent PATCH re-enabled it in the meantime); the row
  // in the database is active. Disabling must still cancel.
  const originalGet = app.store.getWebhook.bind(app.store);
  let reads = 0;
  app.store.getWebhook = (id) => {
    reads += 1;
    const row = originalGet(id);
    return reads === 1 && row ? { ...row, active: false } : row;
  };
  // Memory cancellation must observe the committed state.
  let activeAtCancel = null;
  const originalCancel = app.dispatcher.cancelSubscription.bind(app.dispatcher);
  app.dispatcher.cancelSubscription = (id) => {
    activeAtCancel = originalGet(id)?.active;
    return originalCancel(id);
  };

  const response = await fetch(`${base}/api/webhooks/${webhook.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: false }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).active, false);
  assert.equal(activeAtCancel, false, 'DB committed before memory cancel');
  const row = app.store.getDelivery(queued.id);
  assert.equal(row.status, 'failed');
  assert.match(row.last_error, /subscription disabled/);
  assert.equal(app.dispatcher.queue.includes(queued.id), false);
});

test('DELETE commits before cancelling in memory', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const webhook = addWebhook(app.store, 'wh-del');
  const [queued] = app.dispatcher.enqueue(
    'deal.created', { deal: deal(0) }, { kick: false },
  );
  let presentAtCancel = null;
  const originalCancel = app.dispatcher.cancelSubscription.bind(app.dispatcher);
  app.dispatcher.cancelSubscription = (id) => {
    presentAtCancel = app.store.getWebhook(id) !== null;
    return originalCancel(id);
  };
  const response = await fetch(`${base}/api/webhooks/${webhook.id}`, {
    method: 'DELETE',
  });
  assert.equal(response.status, 200);
  assert.equal(presentAtCancel, false, 'row gone before memory cancel');
  assert.equal(app.store.getDelivery(queued.id), null);
  assert.equal(app.dispatcher.queue.includes(queued.id), false);
  // A second DELETE is a 404, not a second success.
  const again = await fetch(`${base}/api/webhooks/${webhook.id}`, {
    method: 'DELETE',
  });
  assert.equal(again.status, 404);
});

test('_process does not record a result over a disabled subscription', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  let release;
  let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const attemptStarted = new Promise((resolve) => { started = resolve; });
  const dispatcher = new WebhookDispatcher(store, config(), {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => {
      started();
      await gate;
      return okResponse;
    },
  });
  t.after(() => dispatcher.stop(1000));
  const [record] = dispatcher.enqueue('deal.created', { deal: deal(0) });
  await attemptStarted;
  // Disable lands while the send is in flight, settling the
  // row as cancelled in its transaction.
  store.transaction(() => {
    store.cancelPendingDeliveriesForWebhook(
      'wh-1', 'cancelled: subscription disabled',
    );
    store.updateWebhook('wh-1', { active: false });
  });
  release();
  assert.equal(await dispatcher.drain(5000), true);
  const row = store.getDelivery(record.id);
  assert.equal(row.status, 'failed', 'late 2xx must not resurrect the row');
  assert.match(row.last_error, /subscription disabled/);
  assert.equal(row.delivered_at, null);
});

// ------------------------------------------------------------------
// Interrupted attempt keeps its last chance
// ------------------------------------------------------------------

test('recover hands back an interrupted final attempt', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  // Mid-send when the process died: attempts already at the
  // cap, no outcome recorded.
  seedDelivery(store, 'interrupted', { status: 'delivering', attempts: 2, seq: 1 });
  // A pending row at the cap has a recorded outcome for every
  // attempt: it is exhausted, not owed another send.
  seedDelivery(store, 'exhausted', { status: 'pending', attempts: 2, seq: 2 });
  let sends = 0;
  const dispatcher = new WebhookDispatcher(
    store,
    config({ webhookMaxAttempts: 2 }),
    {
      logger: silent,
      lookupImpl: publicLookup,
      fetchImpl: async () => { sends += 1; return okResponse; },
    },
  );
  t.after(() => dispatcher.stop(1000));
  dispatcher.recover();
  assert.equal(await dispatcher.drain(5000), true);
  assert.equal(sends, 1, 'only the interrupted row is sent again');
  const interrupted = store.getDelivery('interrupted');
  assert.equal(interrupted.status, 'delivered');
  assert.equal(interrupted.attempts, 2, 'retry reuses the interrupted number');
  const exhausted = store.getDelivery('exhausted');
  assert.equal(exhausted.status, 'failed');
  assert.match(exhausted.last_error, /attempts exhausted/);
});

// ------------------------------------------------------------------
// Indexer cache clear inside the apply transaction
// ------------------------------------------------------------------

test('a failed apply rolls the cache clear back; memory cancel waits for commit', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  const cfg = config();
  let sent = 0;
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => { sent += 1; return okResponse; },
  });
  t.after(() => dispatcher.stop(1000));
  let phase = 'before';
  const source = {
    kind: 'chain',
    fetchSnapshot: async ({ activityCursor }) => {
      if (phase === 'before') {
        return snapshot(
          [deal(0), deal(1)],
          [activityEntry(0, 0), activityEntry(1, 1)],
          2,
        );
      }
      return snapshot(
        [deal(0, { title: 'new chain deal' })],
        activityCursor < 0 ? [activityEntry(0, 0, { detail: 'new' })] : [],
        1,
      );
    },
  };
  const indexer = new Indexer({
    source, store, dispatcher, config: cfg, logger: silent,
  });
  assert.equal((await indexer.syncOnce()).ok, true);
  const [stale] = dispatcher.enqueue(
    'deal.created', { deal: deal(1) }, { kick: false },
  );

  // Fail inside the apply transaction, after the clear.
  phase = 'after';
  const originalSaveStats = store.saveStats.bind(store);
  let failOnce = true;
  store.saveStats = (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('disk full mid-apply');
    }
    return originalSaveStats(...args);
  };
  const failed = await indexer.syncOnce();
  assert.equal(failed.ok, false);
  // Nothing was cleared or cancelled: the old cache and its
  // queued notification survive for the next round.
  assert.equal(store.dealCount(), 2);
  assert.equal(store.listActivity({ limit: 10 }).total, 2);
  assert.equal(store.getDelivery(stale.id).status, 'pending');
  assert.ok(dispatcher.queue.includes(stale.id));
  assert.equal(sent, 0);

  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.equal(result.chain_reset, true);
  assert.equal(result.cancelled_deliveries, 1);
  assert.equal(store.dealCount(), 1);
  assert.equal(store.getDeal(0).title, 'new chain deal');
  assert.equal(store.getDelivery(stale.id).status, 'failed');
  assert.equal(dispatcher.queue.includes(stale.id), false);
});

// ------------------------------------------------------------------
// drain phantom pruning
// ------------------------------------------------------------------

test('drain prunes phantom ids and kicks the real queue', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const webhook = addWebhook(store);
  let sends = 0;
  const dispatcher = new WebhookDispatcher(store, config(), {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => { sends += 1; return okResponse; },
  });
  t.after(() => dispatcher.stop(1000));
  const record = dispatcher.queueDelivery(
    webhook, 'webhook.test', {}, { kick: false },
  );
  // A rolled-back enqueue left its id at the head of the queue.
  dispatcher.queue.unshift('phantom-id');
  dispatcher.queued.add('phantom-id');
  const phantomWaiter = dispatcher.whenDelivered('phantom-id');
  assert.equal(await dispatcher.drain(5000), true);
  assert.equal(await phantomWaiter, null);
  assert.equal(sends, 1, 'drain kicked the real delivery');
  assert.equal(store.getDelivery(record.id).status, 'delivered');
  assert.deepEqual(dispatcher.queue, []);
  assert.equal(dispatcher.queued.size, 0);
});

// ------------------------------------------------------------------
// 413 connection: close
// ------------------------------------------------------------------

test('413 answers connection: close', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const { port } = new URL(base);
  const body = JSON.stringify({ url: 'https://example.com/', pad: 'x'.repeat(70 * 1024) });
  const response = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: Number(port),
      path: '/api/webhooks',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(response.status, 413);
  assert.equal(response.headers.connection, 'close');
  assert.equal(JSON.parse(response.body).error.code, 'payload_too_large');
});

// ------------------------------------------------------------------
// Stable cursor keys and persisted delivery sequences
// ------------------------------------------------------------------

test('webhook and delivery cursors page by stable id/seq keys', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (const id of ['wh-c', 'wh-a', 'wh-b']) addWebhook(store, id);
  const page1 = store.listWebhooks({ limit: 2 });
  assert.deepEqual(page1.webhooks.map((w) => w.id), ['wh-c', 'wh-b']);
  store.deleteWebhook('wh-b');
  const page2 = store.listWebhooks({ limit: 2, cursor: page1.next_cursor });
  assert.deepEqual(page2.webhooks.map((w) => w.id), ['wh-a']);

  addWebhook(store, 'wh-1');
  for (let seq = 1; seq <= 5; seq += 1) {
    seedDelivery(store, `d-${seq}`, { seq, status: 'delivered' });
  }
  const first = store.listDeliveries('wh-1', 2, 0);
  assert.deepEqual(first.deliveries.map((d) => d.seq), [5, 4]);
  store.deleteDelivery('d-4');
  const second = store.listDeliveries('wh-1', 2, 0, undefined, {
    cursor: first.next_cursor,
  });
  assert.deepEqual(second.deliveries.map((d) => d.seq), [3, 2]);
});

test('delivery sequence counter survives deletion of the highest row', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-seq-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'index.db');
  let store = new Store(dbPath);
  addWebhook(store);
  seedDelivery(store, 'd-41', { seq: 41, status: 'delivered' });
  assert.equal(store.nextDeliverySequence('wh-1'), 42);
  store.deleteDelivery('d-41');
  assert.equal(
    store.nextDeliverySequence('wh-1'), 42,
    'deleted highest seq is not reissued',
  );
  store.close();

  store = new Store(dbPath);
  t.after(() => store.close());
  assert.equal(store.schemaVersion, Store.SCHEMA_VERSION);
  assert.equal(
    store.nextDeliverySequence('wh-1'), 42,
    'counter persists across restarts',
  );
  seedDelivery(store, 'd-42', { seq: 42, status: 'delivered' });
  store.pruneDeliveries('wh-1', 0);
  assert.equal(store.listDeliveries('wh-1').total, 0);
  assert.equal(store.nextDeliverySequence('wh-1'), 43);
});

// ------------------------------------------------------------------
// Rate-limit headers and client identity
// ------------------------------------------------------------------

test('rate-limit verdict and 429 carry x-ratelimit-* headers', async (t) => {
  const limiter = new TokenBucketLimiter(2, 1, 10);
  const now = 1_700_000_000_000;
  assert.equal(limiter.take('a', now).ok, true);
  const second = limiter.take('a', now);
  assert.equal(second.ok, true);
  assert.equal(second.limit, 2);
  assert.equal(second.remaining, 0);
  const refused = limiter.take('a', now);
  assert.equal(refused.ok, false);
  assert.equal(refused.limit, 2);
  assert.equal(refused.remaining, 0);
  assert.equal(refused.retryAfterSeconds, 1);
  assert.equal(refused.resetAtSeconds, 1_700_000_002);

  const { app, base } = await startApp({
    rateLimitCapacity: 1,
    rateLimitRefillPerSecond: 1,
  });
  t.after(() => app.close());
  assert.equal((await fetch(`${base}/`)).status, 200);
  const limited = await fetch(`${base}/`);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('x-ratelimit-limit'), '1');
  assert.equal(limited.headers.get('x-ratelimit-remaining'), '0');
  const reset = Number(limited.headers.get('x-ratelimit-reset'));
  assert.ok(reset >= Math.floor(Date.now() / 1000));
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
});

test('pending-limit 429 carries x-ratelimit-* headers', async (t) => {
  const { app, base } = await startApp({ webhookMaxPendingPerWebhook: 1 });
  t.after(() => app.close());
  const webhook = addWebhook(app.store, 'wh-cap');
  app.dispatcher.queueDelivery(webhook, 'webhook.test', {}, { kick: false });
  const response = await fetch(`${base}/api/webhooks/${webhook.id}/test`, {
    method: 'POST',
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('x-ratelimit-limit'), '1');
  assert.equal(response.headers.get('x-ratelimit-remaining'), '0');
  assert.ok(Number(response.headers.get('x-ratelimit-reset')) > 0);
});

test('IPv6 clients aggregate to /64 and mapped forms fold to IPv4', () => {
  assert.equal(
    normalizeClientKey('2001:db8:abcd:1234:5678:9abc:def0:1111'),
    '2001:db8:abcd:1234::/64',
  );
  assert.equal(
    normalizeClientKey('2001:0db8:abcd:1234::1'),
    normalizeClientKey('2001:db8:abcd:1234:ffff::99'),
  );
  assert.notEqual(
    normalizeClientKey('2001:db8:abcd:1235::1'),
    normalizeClientKey('2001:db8:abcd:1234::1'),
  );
  assert.equal(normalizeClientKey('::ffff:192.0.2.7'), '192.0.2.7');
  assert.equal(normalizeClientKey('::ffff:c000:207'), '192.0.2.7');
  assert.equal(normalizeClientKey('192.0.2.7'), '192.0.2.7');

  const req = (peer, forwarded) => ({
    socket: { remoteAddress: peer },
    headers: { 'x-forwarded-for': forwarded },
  });
  const cfg = { trustProxy: true, trustedProxies: [] };
  assert.equal(
    clientKeyFor(req('::ffff:127.0.0.1', '2001:db8:1:2::5'), cfg),
    '2001:db8:1:2::/64',
  );
  assert.equal(
    clientKeyFor(req('2001:db8:1:2::5', undefined), { trustProxy: false }),
    clientKeyFor(req('2001:db8:1:2::6', undefined), { trustProxy: false }),
  );
});

// ------------------------------------------------------------------
// Webhook address matching honours seller_assigned
// ------------------------------------------------------------------

test('address-filtered webhooks match the seller only once assigned', async (t) => {
  const webhook = {
    id: 'wh-1', events: ['*'], address: SELLER, active: true,
  };
  const unassigned = deal(0, { seller_assigned: false });
  const assigned = deal(0, { seller_assigned: true });
  assert.equal(matchesSubscription(webhook, 'deal.created', unassigned), false);
  assert.equal(matchesSubscription(webhook, 'deal.created', assigned), true);
  // The buyer is a party from creation, assigned or not.
  assert.equal(
    matchesSubscription(
      { ...webhook, address: BUYER }, 'deal.created', unassigned,
    ),
    true,
  );

  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store, 'wh-1', { address: SELLER });
  const dispatcher = new WebhookDispatcher(store, config(), {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => okResponse,
  });
  t.after(() => dispatcher.stop(1000));
  assert.deepEqual(
    dispatcher.enqueue('deal.created', { deal: unassigned }, { kick: false }),
    [],
  );
  assert.equal(
    dispatcher.enqueue('deal.created', { deal: assigned }, { kick: false }).length,
    1,
  );
});

