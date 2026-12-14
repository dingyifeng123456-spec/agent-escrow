'use strict';

// Round 57 backend audit: three defects a deep webhook
// backlog or a racing activity page could reach.
//  - Cancelling one subscription (or a cache clear, or the
//    phantom prune) re-filtered the whole delivery queue
//    per dropped id and re-read every queued row, and
//    kick()'s fairness scan walked the whole queue per
//    delivery started whenever every queued owner was
//    already in flight: draining or cancelling a backlog
//    at the configured bounds was quadratic in its size
//    and blocked the event loop. drain() also re-pruned
//    (a row read per queued id) every 10 ms poll.
//  - A duplicate activity seq whose copies disagreed on
//    actor/detail/ts/milestone was silently deduped to
//    whichever copy came first, although the detail is
//    what address-filtered webhooks route on.
//  - Every store query prepared its statement from
//    scratch on each call, roughly 20x the cost of
//    executing a cached point query on the hot paths.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { Store } = require('../src/db');
const { validateSnapshot } = require('../src/indexer');
const { WebhookDispatcher } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const okResponse = { status: 200, headers: { get: () => null }, body: null };

function config(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 1,
    webhookTimeoutMs: 1000,
  }, overrides));
}

function dispatcher(store, overrides = {}) {
  return new WebhookDispatcher(store, config(overrides), {
    logger: silent,
    fetchImpl: async () => okResponse,
  });
}

test('a duplicate activity seq conflicting on actor/detail is counted, not silently deduped', () => {
  const payee = (digit) => `0x${digit.repeat(40)}`;
  const entry = (digit, ts) => ({
    seq: 0,
    ts,
    deal_id: -1,
    milestone_index: -1,
    action: 'payment_withdrawn',
    actor: payee(digit),
    detail: `payee=${payee(digit)}`,
  });
  const snapshot = (activity) => ({
    stats: { deal_count: 0 },
    deals: [],
    activity_total: 1,
    activity,
  });

  // Same seq, same deal/action, different payee: the copy
  // that loses must be reported as a conflicting duplicate
  // (no tombstone, so the cursor does not leapfrog it),
  // not vanish into the dedupe.
  const conflict = validateSnapshot(snapshot([entry('1', 10), entry('2', 10)]));
  assert.equal(conflict.activity.length, 1);
  assert.equal(conflict.activity[0].actor, payee('1'));
  assert.deepEqual(conflict.skipped.activity, [{
    seq: 0, reason: 'conflicting duplicate seq', tombstone: false,
  }]);

  // A timestamp-only disagreement conflicts the same way.
  const tsConflict = validateSnapshot(snapshot([entry('1', 10), entry('1', 11)]));
  assert.equal(tsConflict.skipped.activity.length, 1);
  assert.equal(tsConflict.skipped.activity[0].reason, 'conflicting duplicate seq');

  // Identical copies (the overlapping-page case) still
  // dedupe without a skip.
  const identical = validateSnapshot(snapshot([entry('1', 10), entry('1', 10)]));
  assert.equal(identical.activity.length, 1);
  assert.deepEqual(identical.skipped.activity, []);
});

test('cancelSubscription partitions a deep queue in one pass without row reads', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const d = dispatcher(store);
  d.held = true;
  for (let w = 0; w < 10; w += 1) {
    for (let i = 0; i < 200; i += 1) d._queue(`id-${w}-${i}`, `wh-${w}`);
  }
  const waiter = d.whenDelivered('id-3-7');
  let reads = 0;
  const original = store.getDelivery.bind(store);
  store.getDelivery = (id) => { reads += 1; return original(id); };
  const cancelled = d.cancelSubscription('wh-3');
  store.getDelivery = original;

  assert.equal(cancelled, 200);
  // Known owners are judged from the queue map: cancelling
  // must not re-read every other subscription's rows.
  assert.equal(reads, 0);
  assert.equal(d.queue.length, 1800);
  assert.ok(d.queue.every((id) => !id.startsWith('id-3-')));
  assert.equal(await waiter, null);
  // Owner counts stay exact after the partition.
  assert.equal(d.queuedOwnerCounts.get('wh-3'), undefined);
  assert.equal(d.queuedOwnerCounts.get('wh-4'), 200);
  assert.equal(
    [...d.queuedOwnerCounts.values()].reduce((sum, n) => sum + n, 0)
      + d.queuedUnknownOwners,
    d.queue.length,
  );
});

test('cancelSubscription still judges unknown-owner ids by their row', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.createWebhook({
    id: 'wh-a',
    url: 'https://hooks.example.com/a',
    secret: 'x'.repeat(32),
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  store.createWebhook({
    id: 'wh-b',
    url: 'https://hooks.example.com/b',
    secret: 'x'.repeat(32),
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const d = dispatcher(store);
  d.held = true;
  const mine = d._enqueueOne(store.getWebhook('wh-a'), 'webhook.test', {});
  const theirs = d._enqueueOne(store.getWebhook('wh-b'), 'webhook.test', {});
  // Forget the owners, as a queue rebuilt without them would.
  d.queuedWebhooks.clear();
  d.queuedOwnerCounts.clear();
  d.queuedUnknownOwners = d.queue.length;
  d._queue('phantom-id');
  const cancelled = d.cancelSubscription('wh-a');
  assert.equal(cancelled, 1);
  assert.deepEqual(d.queue, [theirs.id]);
  assert.equal(d.queuedUnknownOwners, 1);
  assert.ok(mine.id !== theirs.id);
});

test('cancelInMemory partitions a deep queue in one pass', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const d = dispatcher(store);
  d.held = true;
  const wanted = [];
  for (let i = 0; i < 2000; i += 1) {
    d._queue(`id-${i}`, i % 2 ? 'wh-a' : 'wh-b');
    if (i % 2) wanted.push(`id-${i}`);
  }
  assert.equal(d.cancelInMemory(wanted), 1000);
  assert.equal(d.queue.length, 1000);
  assert.ok(d.queue.every((id) => Number(id.slice(3)) % 2 === 0));
  assert.equal(d.queuedOwnerCounts.get('wh-a'), undefined);
  assert.equal(d.queuedOwnerCounts.get('wh-b'), 1000);
});

test('kick fairness still prefers a non-busy subscription, then the head', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const d = dispatcher(store, { webhookConcurrency: 3 });
  const started = [];
  // _dequeue forgets the owner before _run starts, so the
  // stub records owners separately for the assertion.
  const owners = new Map();
  const queueAs = (id, owner) => { owners.set(id, owner); d._queue(id, owner); };
  d._run = (id) => {
    started.push(id);
    d.activeWebhooks.set(id, owners.get(id));
    return new Promise(() => {});
  };
  queueAs('a1', 'wh-a');
  queueAs('a2', 'wh-a');
  queueAs('a3', 'wh-a');
  queueAs('b1', 'wh-b');
  d.kick();
  // a1 first, then b1 jumps the a-backlog (fairness), then
  // the head a2 fills the last slot.
  assert.deepEqual(started, ['a1', 'b1', 'a2']);
  assert.deepEqual(d.queue, ['a3']);
  assert.equal(d.queuedOwnerCounts.get('wh-a'), 1);
  assert.equal(d.queuedOwnerCounts.get('wh-b'), undefined);
});

test('drain does not re-prune the queue on every poll while attempts run', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const d = dispatcher(store);
  d.held = true;
  for (let i = 0; i < 50; i += 1) d._queue(`phantom-${i}`, 'wh-a');
  let reads = 0;
  const original = store.getDelivery.bind(store);
  store.getDelivery = (id) => { reads += 1; return original(id); };
  // One attempt in flight for ~150 ms of drain polling.
  d.active.set('in-flight', new Promise((resolve) => {
    setTimeout(() => { d.active.delete('in-flight'); resolve(); }, 150);
  }));
  assert.equal(await d.drain(5000), true);
  store.getDelivery = original;
  assert.equal(d.queue.length, 0);
  // One prune pass over the 50 phantoms, not one per 10 ms
  // poll for the whole in-flight window.
  assert.equal(reads, 50);
});

test('phantom prune keeps the unjudged tail queued when the store fails', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const d = dispatcher(store);
  d.held = true;
  for (let i = 0; i < 5; i += 1) d._queue(`id-${i}`, 'wh-a');
  let calls = 0;
  const original = store.getDelivery.bind(store);
  store.getDelivery = (id) => {
    calls += 1;
    if (calls > 2) throw new Error('store closed');
    return original(id);
  };
  assert.equal(d._prunePhantomQueue(), 2);
  store.getDelivery = original;
  assert.deepEqual(d.queue, ['id-2', 'id-3', 'id-4']);
  assert.equal(d.queuedOwnerCounts.get('wh-a'), 3);
});

test('store statements are cached by SQL and the cache is bounded', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const first = store._stmt('SELECT value FROM meta WHERE key = ?');
  assert.equal(store._stmt('SELECT value FROM meta WHERE key = ?'), first);
  assert.notEqual(store._stmt('SELECT COUNT(*) AS n FROM deals'), first);
  // Hot paths keep answering through the cache, including
  // the dynamically built filter combinations.
  store.setMeta('probe', '1');
  assert.equal(store.getMeta('probe'), '1');
  assert.equal(store.listDeals({ limit: 5 }).total, 0);
  assert.equal(store.listDeals({ limit: 5, state: 'LISTED', q: 'logo' }).total, 0);
  assert.equal(store.listDeals({ limit: 5 }).total, 0);
  // Distinct SQL texts cannot grow the cache without bound.
  for (let i = 0; i < 600; i += 1) store._stmt(`SELECT ${i} AS n`);
  assert.ok(store._stmtCache.size <= 512);
});
