'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { Indexer, validateSnapshot } = require('../src/indexer');
const { ChainSource } = require('../src/chain');
const { WebhookDispatcher } = require('../src/webhooks');
const {
  normalizeDeal,
  normalizeStats,
  normalizeActivity,
} = require('../src/normalize');
const { TokenBucketLimiter } = require('../src/server');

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

function postJson(base, path, payload, headers = {}) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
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

function makeIndexer(store, source, dispatcher) {
  return new Indexer({
    source,
    store,
    dispatcher: dispatcher || { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
}

function chainSource(handler, overrides = {}) {
  const src = new ChainSource(config({ dataSource: 'chain', ...overrides }));
  src.client = {
    readContract: async ({ functionName, args }) => handler(functionName, args),
  };
  return src;
}

// ------------------------------------------------------------------
// Activity for an unknown deal: no tombstone, cursor stops
// ------------------------------------------------------------------

test('activity for an unknown deal is not tombstoned and the cursor does not pass it', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = {
    stats: { deal_count: 1 },
    deals: [deal(0)],
    activity: [activityEntry(0, 0), activityEntry(1, 7), activityEntry(2, 0)],
    activity_total: 3,
    activity_floor: 0,
  };
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = makeIndexer(store, source);

  const first = await indexer.syncOnce();
  assert.equal(first.ok, true);
  assert.equal(first.skipped_activity, 1);
  // Seq 2 is cached but the cursor stops below the unknown
  // seq 1 instead of leapfrogging it, and no tombstone was
  // written for it.
  assert.equal(first.activity_cursor, 0);
  assert.equal(first.activity_gap, true);
  assert.equal(indexer.status().activity.skipped_total, 0);
  assert.equal(store.listActivity({ limit: 10 }).total, 2);

  // The deal lands in the next sweep (it was created between
  // the deal sweep and the activity fetch): the held entry is
  // refetched, stored, and the cursor closes over it.
  current = {
    stats: { deal_count: 8 },
    deals: Array.from({ length: 8 }, (_, id) => deal(id)),
    activity: [activityEntry(1, 7), activityEntry(2, 0)],
    activity_total: 3,
    activity_floor: 0,
  };
  const second = await indexer.syncOnce();
  assert.equal(second.ok, true);
  assert.equal(second.activity_cursor, 2);
  assert.equal(second.activity_gap, false);
  assert.equal(store.listActivity({ limit: 10 }).total, 3);
});

test('activity for a present-but-unreadable deal still tombstones', () => {
  // Poison deal in the snapshot: unreadable every poll, so its
  // activity is tombstoned rather than stalling the cursor.
  const poison = validateSnapshot({
    stats: { deal_count: 2 },
    deals: [deal(0), deal(1, 'BOGUS')],
    activity: [activityEntry(0, 1)],
  });
  assert.equal(poison.skipped.activity.length, 1);
  assert.notEqual(poison.skipped.activity[0].tombstone, false);

  // Bad-deal_id record: the unclaimed id in range is the one it
  // belongs to, so activity for that id tombstones too.
  const unidentified = validateSnapshot({
    stats: { deal_count: 2 },
    deals: [deal(0), deal('x')],
    activity: [activityEntry(0, 1)],
  });
  assert.equal(unidentified.skipped.deals[0].deal_id, null);
  assert.equal(unidentified.skipped.activity.length, 1);
  assert.notEqual(unidentified.skipped.activity[0].tombstone, false);

  // Absent deal: no tombstone.
  const absent = validateSnapshot({
    stats: { deal_count: 1 },
    deals: [deal(0)],
    activity: [activityEntry(0, 7)],
  });
  assert.equal(absent.skipped.activity[0].tombstone, false);
});

// ------------------------------------------------------------------
// Deal sweep consistency: re-read stats, validate the id set
// ------------------------------------------------------------------

test('sweep fails whole when stats move during the read', async () => {
  let statsReads = 0;
  const src = chainSource((functionName) => {
    if (functionName === 'get_stats') {
      statsReads += 1;
      // A deal is created while the sweep pages.
      return JSON.stringify({ deal_count: statsReads === 1 ? 1 : 2 });
    }
    if (functionName === 'get_deals') return JSON.stringify([deal(0)]);
    throw new Error(`unexpected ${functionName}`);
  });
  await assert.rejects(() => src.fetchSnapshot(), /changed during the deal sweep/);
  assert.equal(statsReads, 2);

  // A counter move without a creation is also an inconsistent
  // snapshot: records and stats describe different states.
  statsReads = 0;
  const counterMove = chainSource((functionName) => {
    if (functionName === 'get_stats') {
      statsReads += 1;
      return JSON.stringify({
        deal_count: 1,
        open_count: statsReads === 1 ? 1 : 0,
        settled_count: statsReads === 1 ? 0 : 1,
      });
    }
    if (functionName === 'get_deals') return JSON.stringify([deal(0)]);
    throw new Error(`unexpected ${functionName}`);
  });
  await assert.rejects(
    () => counterMove.fetchSnapshot(),
    /changed during the deal sweep \(.*open_count: 1 -> 0/,
  );
});

test('sweep validates the deal id set, not just the count', async () => {
  const sweep = (deals, total = 2) => chainSource((functionName) => {
    if (functionName === 'get_stats') return JSON.stringify({ deal_count: total });
    if (functionName === 'get_deals') return JSON.stringify(deals);
    if (functionName === 'get_activity_count') return 0;
    throw new Error(`unexpected ${functionName}`);
  });

  // Single-page swap: the new deal pushed the oldest out, the
  // count still matches, the id set does not.
  await assert.rejects(
    () => sweep([deal(2), deal(1)]).fetchSnapshot(),
    /deal_id 2 is outside/,
  );
  // Page shift duplicate: one id twice, another missing.
  await assert.rejects(
    () => sweep([deal(1), deal(1)]).fetchSnapshot(),
    /appeared twice/,
  );
  // More records than declared.
  await assert.rejects(
    () => sweep([deal(0), deal(1), deal(2)]).fetchSnapshot(),
    /incomplete snapshot/,
  );
  // A settled sweep passes, including the stats re-read.
  const ok = await sweep([deal(1), deal(0)]).fetchSnapshot();
  assert.deepEqual(ok.deals.map((d) => d.deal_id), [1, 0]);
});

// ------------------------------------------------------------------
// Bad deal_id records go to the indexer as poison
// ------------------------------------------------------------------

test('bad deal_id is passed through as poison and keeps the cached copy', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let deals = [deal(0), deal(1)];
  let activity = [activityEntry(0, 1)];
  const src = chainSource((functionName, args) => {
    if (functionName === 'get_stats') return JSON.stringify({ deal_count: 2 });
    if (functionName === 'get_deals') return JSON.stringify(deals);
    if (functionName === 'get_activity_count') return activity.length;
    if (functionName === 'get_activity_page') {
      const [offset, limit] = args.map(Number);
      return JSON.stringify([...activity].reverse().slice(offset, offset + limit));
    }
    throw new Error(`unexpected ${functionName}`);
  });
  const indexer = makeIndexer(store, src);
  assert.equal((await indexer.syncOnce()).ok, true);
  assert.equal(store.getDeal(1).state, 'OPEN');

  // Deal 1's record loses its id. The poll applies (poison,
  // counted), the cached copy is not ghost-deleted, and its
  // new activity is stored against that cached copy.
  deals = [deal(0, 'DELIVERED'), { ...deal(1), deal_id: 'not-an-id' }];
  activity = [activityEntry(0, 1), activityEntry(1, 1)];
  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.equal(result.skipped_deals, 1);
  assert.equal(result.skipped_activity, 0);
  assert.equal(store.getDeal(0).state, 'DELIVERED');
  assert.equal(store.getDeal(1).state, 'OPEN');
  assert.equal(result.activity_cursor, 1);
  assert.equal(store.listActivity({ limit: 10 }).total, 2);
});

test('deal_id must be a strict integer', () => {
  for (const bad of [null, true, '', [], {}, 1.5, -1, '1.5', 'x']) {
    assert.equal(normalizeDeal({ ...deal(0), deal_id: bad }), null, String(bad));
  }
  assert.equal(normalizeDeal({ ...deal(0), deal_id: '3' }).deal_id, 3);
  assert.equal(normalizeDeal(deal(0)).deal_id, 0);
});

// ------------------------------------------------------------------
// Webhook enqueue: one lookup per round, pending backpressure
// ------------------------------------------------------------------

test('enqueueMany reads subscriptions once and caps pending per webhook', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({ webhookMaxPendingPerWebhook: 2 });
  const dispatcher = new WebhookDispatcher(store, cfg, { logger: silent });
  store.createWebhook({
    id: 'wh-1',
    url: 'http://127.0.0.1:9/hook',
    secret: 's'.repeat(24),
    events: ['*'],
    address: null,
    createdAt: 1,
  });

  let lookups = 0;
  const original = store.activeWebhooks.bind(store);
  store.activeWebhooks = () => {
    lookups += 1;
    return original();
  };
  const events = Array.from({ length: 5 }, () => [
    'deal.state_changed',
    { deal: { deal_id: 0, buyer: BUYER, seller: SELLER } },
  ]);
  const outcome = dispatcher.enqueueMany(events, { kick: false });
  assert.equal(lookups, 1);
  assert.equal(outcome.records.length, 2);
  assert.equal(outcome.dropped, 3);
  assert.equal(store.pendingDeliveryCount('wh-1'), 2);

  // Direct enqueues past the cap are refused, not queued.
  await assert.rejects(
    () => dispatcher.deliver(store.getWebhook('wh-1'), 'webhook.test', {}),
    (error) => error.code === 'WEBHOOK_PENDING_LIMIT',
  );
  assert.equal(store.pendingDeliveryCount('wh-1'), 2);
});

test('one sync round enqueues all events with one subscription lookup', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config();
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    fetchImpl: async () => ({
      status: 200,
      headers: { get: () => null },
      body: null,
    }),
  });
  t.after(() => dispatcher.stop(1000));
  store.createWebhook({
    id: 'wh-1',
    url: 'http://127.0.0.1:9/hook',
    secret: 's'.repeat(24),
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  let current = {
    stats: { deal_count: 3 },
    deals: [deal(0), deal(1), deal(2)],
    activity: [],
    activity_total: 0,
    activity_floor: 0,
  };
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = new Indexer({
    source, store, dispatcher, config: cfg, logger: silent,
  });
  await indexer.syncOnce(); // baseline

  let lookups = 0;
  const original = store.activeWebhooks.bind(store);
  store.activeWebhooks = () => {
    lookups += 1;
    return original();
  };
  current = {
    stats: { deal_count: 3 },
    deals: [deal(0, 'DELIVERED'), deal(1, 'DELIVERED'), deal(2, 'DELIVERED')],
    activity: [],
    activity_total: 0,
    activity_floor: 0,
  };
  const result = await indexer.syncOnce();
  assert.equal(result.events, 3);
  assert.equal(result.queued_deliveries, 3);
  assert.equal(result.dropped_deliveries, 0);
  assert.equal(lookups, 1);
  await dispatcher.drain(5000);
});

test('recovery queues only the pending cap and refills from the outbox', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({ webhookMaxPendingPerWebhook: 2 });
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    fetchImpl: async () => ({
      status: 200,
      headers: { get: () => null },
      body: null,
    }),
  });
  t.after(() => dispatcher.stop(1000));
  store.createWebhook({
    id: 'wh-1',
    url: 'http://127.0.0.1:9/hook',
    secret: 's'.repeat(24),
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  // A backlog written before the cap existed.
  for (let i = 0; i < 5; i += 1) {
    store.recordDelivery({
      id: `d-${i}`,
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
      seq: i + 1,
    });
  }
  assert.equal(dispatcher.recover(), 2);
  assert.equal(dispatcher.queue.length + dispatcher.active.size, 2);
  assert.equal(await dispatcher.drain(5000), true);
  assert.equal(store.pendingDeliveryCount('wh-1'), 0);
  const { deliveries } = store.listDeliveries('wh-1', 10, 0);
  assert.equal(deliveries.filter((d) => d.status === 'delivered').length, 5);
});

// ------------------------------------------------------------------
// Rate limiter hard cap, health throttling, maxConnections
// ------------------------------------------------------------------

test('rate limiter map has a hard cap with a shared overflow bucket', () => {
  const limiter = new TokenBucketLimiter(2, 0.001, 3);
  const now = 1000000;
  assert.equal(limiter.take('a', now).ok, true);
  assert.equal(limiter.take('b', now).ok, true);
  assert.equal(limiter.take('c', now).ok, true);
  assert.equal(limiter.buckets.size, 3);
  // New keys share the overflow bucket (capacity 2) instead of
  // growing the map or flushing an existing bucket.
  assert.equal(limiter.take('d', now).ok, true);
  assert.equal(limiter.take('e', now).ok, true);
  assert.equal(limiter.take('f', now).ok, false);
  assert.equal(limiter.buckets.size, 3);
  // Existing clients keep their own allowance.
  assert.equal(limiter.take('a', now).ok, true);
  assert.equal(limiter.take('a', now).ok, false);

  // A bucket that has refilled to full is pruned to make room.
  const small = new TokenBucketLimiter(1, 1000, 1);
  assert.equal(small.take('a', now).ok, true);
  assert.equal(small.take('b', now + 2000).ok, true);
  assert.equal(small.buckets.size, 1);
  assert.ok(small.buckets.has('b'));
});

test('health is rate limited on its own bucket; maxConnections is set', async (t) => {
  const { app, base } = await startApp({
    rateLimitCapacity: 2,
    rateLimitRefillPerSecond: 1,
    maxConnections: 7,
  });
  t.after(() => app.close());
  assert.equal(app.server.maxConnections, 7);
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  const limited = await fetch(`${base}/health/live`);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  // The API bucket is separate: probes did not spend it.
  assert.equal((await fetch(`${base}/api/deals`)).status, 200);
});

test('new limit config values fail fast out of range', () => {
  assert.throws(() => config({ maxConnections: 0 }), /maxConnections/);
  assert.throws(() => config({ rateLimitMaxBuckets: 0 }), /rateLimitMaxBuckets/);
  assert.throws(
    () => config({ webhookMaxPendingPerWebhook: 0 }),
    /webhookMaxPendingPerWebhook/,
  );
});

// ------------------------------------------------------------------
// Payload field whitelist and length caps
// ------------------------------------------------------------------

test('normalize rebuilds payloads from a whitelist with length caps', () => {
  const normalized = normalizeDeal({
    ...deal(0),
    title: 't'.repeat(5000),
    criteria: 'c'.repeat(9000),
    evil: { nested: 'x'.repeat(100000) },
    milestones: [{
      index: 0,
      amount_wei: '1000',
      state: 'OPEN',
      title: 'm'.repeat(5000),
      evil: 'drop me',
      revision_history: Array.from({ length: 50 }, () => ({
        revision_count: 1,
        requested_at: 1,
        note: 'n'.repeat(5000),
        evil: true,
      })),
      deadlines: { delivery_deadline: 5, evil: 6 },
    }],
  });
  assert.equal(normalized.title.length, 512);
  assert.equal(normalized.criteria.length, 4096);
  assert.equal('evil' in normalized, false);
  assert.equal(normalized.milestones[0].title.length, 512);
  assert.equal('evil' in normalized.milestones[0], false);
  assert.equal(normalized.milestones[0].revision_history.length, 8);
  assert.equal(normalized.milestones[0].revision_history[0].note.length, 2048);
  assert.deepEqual(normalized.milestones[0].deadlines, {
    delivery_deadline: 5,
    review_deadline: 0,
    judge_deadline: 0,
  });

  const stats = normalizeStats(
    { deal_count: 1, evil: 'drop', total_locked_wei: '5' },
    null,
  );
  assert.equal('evil' in stats, false);
  assert.equal(stats.total_locked_wei, '5');
  assert.equal(stats.min_milestone_amount_wei, '0');

  const entry = normalizeActivity({
    ...activityEntry(0),
    detail: 'd'.repeat(5000),
    evil: 'drop',
  });
  assert.equal(entry.detail.length, 4096);
  assert.equal('evil' in entry, false);
});

test('oversized or mistyped payload fields are poison, not stored', () => {
  const tooMany = validateSnapshot({
    stats: { deal_count: 1 },
    deals: [deal(0, 'OPEN', {
      milestones: Array.from({ length: 33 }, (_, index) => ({
        index, amount_wei: '0', state: 'OPEN',
      })),
    })],
    activity: [],
  });
  assert.equal(tooMany.deals.length, 0);
  assert.match(tooMany.skipped.deals[0].reason, /too many milestones/);

  const hugeWei = validateSnapshot({
    stats: { deal_count: 1 },
    deals: [deal(0, 'OPEN', { total_amount_wei: '9'.repeat(79) })],
    activity: [],
  });
  assert.equal(hugeWei.deals.length, 0);
  assert.match(hugeWei.skipped.deals[0].reason, /bad amount_wei/);

  const badCriteria = validateSnapshot({
    stats: { deal_count: 1 },
    deals: [deal(0, 'OPEN', { criteria: { nested: true } })],
    activity: [],
  });
  assert.equal(badCriteria.deals.length, 0);
  assert.match(badCriteria.skipped.deals[0].reason, /bad criteria/);
});

test('request payloads are whitelisted with length caps', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const longUrl = await postJson(base, '/api/webhooks', {
    url: `https://example.com/${'a'.repeat(3000)}`,
  });
  assert.equal(longUrl.status, 400);

  const manyEvents = await postJson(base, '/api/webhooks', {
    url: 'https://example.com/hook',
    events: Array.from({ length: 20 }, () => 'deal.created'),
  });
  assert.equal(manyEvents.status, 400);

  const simulateExtra = await postJson(base, '/api/dev/simulate', { evil: 1 });
  assert.equal(simulateExtra.status, 400);
  const simulateBool = await postJson(base, '/api/dev/simulate', { deal_id: true });
  assert.equal(simulateBool.status, 400);

  const created = await postJson(base, '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook',
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const testExtra = await postJson(base, `/api/webhooks/${id}/test`, { evil: 1 });
  assert.equal(testExtra.status, 400);
});
