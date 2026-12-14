'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const {
  Indexer,
  detectChainReset,
  pollBackoffDelayMs,
  POLL_BACKOFF_MAX_MS,
} = require('../src/indexer');
const { WebhookDispatcher } = require('../src/webhooks');
const {
  sanitizeErrorMessage,
  MAX_ERROR_MESSAGE_CHARS,
} = require('../src/errors');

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

function deal(dealId, state = 'OPEN', extra = {}) {
  return Object.assign(
    {
      deal_id: dealId,
      buyer: BUYER,
      seller: SELLER,
      seller_assigned: true,
      state,
      title: `deal ${dealId}`,
      total_amount_wei: '1000',
      milestones: [{ index: 0, amount_wei: '1000', state: 'OPEN' }],
    },
    extra,
  );
}

function activityEntry(seq, dealId = 0, extra = {}) {
  return Object.assign(
    {
      seq,
      ts: 1700000000 + seq,
      deal_id: dealId,
      milestone_index: -1,
      action: 'deal_created',
      actor: BUYER,
      detail: '',
    },
    extra,
  );
}

function snapshot(deals, activity = [], activityTotal) {
  return {
    stats: { deal_count: deals.length },
    deals,
    activity,
    activity_total: activityTotal === undefined ? activity.length : activityTotal,
    activity_floor: 0,
  };
}

function addWebhook(store, id = 'wh-1', events = ['*'], url = 'https://hooks.example.com/hook') {
  return store.createWebhook({
    id,
    url,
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

function captureLogger() {
  const lines = { log: [], warn: [], error: [] };
  return {
    lines,
    log: (msg) => lines.log.push(String(msg)),
    warn: (msg) => lines.warn.push(String(msg)),
    error: (msg) => lines.error.push(String(msg)),
  };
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
// Chain reset / reorg detection (unit)
// ------------------------------------------------------------------

test('detectChainReset: activity head and deal count regressions', () => {
  const base = {
    activityTotal: 10,
    activityCursor: 9,
    previousActivityTotal: 10,
    cachedDealCount: 4,
    snapshotDealCount: 4,
  };
  // Steady state and growth are not resets; a total exactly at
  // cursor + 1 means "no new activity", not a regression.
  assert.equal(detectChainReset(base), null);
  assert.equal(detectChainReset({ ...base, activityTotal: 25 }), null);
  assert.equal(
    detectChainReset({ ...base, activityTotal: null, previousActivityTotal: null }),
    null,
  );

  // activity_total < cursor + 1: the head moved below seqs the
  // cache already covers.
  assert.match(
    detectChainReset({ ...base, activityTotal: 9 }),
    /activity_total regressed to 9, below the covered cursor 9/,
  );
  assert.match(
    detectChainReset({ ...base, activityTotal: 0 }),
    /activity_total regressed/,
  );

  // Head regression while a backfill is still catching up: the
  // cursor has not reached the old head yet, but the recorded
  // head itself went backwards.
  assert.match(
    detectChainReset({
      ...base, activityCursor: 3, previousActivityTotal: 250, activityTotal: 100,
    }),
    /activity_total regressed 250 -> 100/,
  );

  // Deal count: only a large collapse counts. Half or more of
  // the cache gone, and at least five deals.
  assert.match(
    detectChainReset({ ...base, cachedDealCount: 20, snapshotDealCount: 10 }),
    /deal_count collapsed 20 -> 10/,
  );
  assert.match(
    detectChainReset({ ...base, cachedDealCount: 9, snapshotDealCount: 4 }),
    /deal_count collapsed/,
  );
  // Small disappearances are ghost deals, not a reset.
  assert.equal(
    detectChainReset({ ...base, cachedDealCount: 8, snapshotDealCount: 4 }),
    null,
  );
  assert.equal(
    detectChainReset({ ...base, cachedDealCount: 2, snapshotDealCount: 1 }),
    null,
  );
  // A large absolute drop that keeps most deals is not a reset
  // either (the ghost path removes the missing ones).
  assert.equal(
    detectChainReset({ ...base, cachedDealCount: 100, snapshotDealCount: 90 }),
    null,
  );
  assert.equal(
    detectChainReset({ ...base, cachedDealCount: 20, snapshotDealCount: 11 }),
    null,
  );
});

test('activity regression rebuilds the cache from a fresh baseline', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  const cfg = config();
  let sent = 0;
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => {
      sent += 1;
      return okResponse;
    },
  });
  t.after(() => dispatcher.stop(1000));
  const logger = captureLogger();

  let phase = 'before';
  const cursors = [];
  const source = {
    kind: 'chain',
    fetchSnapshot: async ({ activityCursor }) => {
      cursors.push(activityCursor);
      if (phase === 'before') {
        return snapshot(
          [deal(0), deal(1)],
          [activityEntry(0, 0, { detail: 'old chain' }), activityEntry(1, 1)],
          2,
        );
      }
      // After the reset the new chain has one deal and one
      // activity entry. A fetch windowed by the old cursor (1)
      // sees no activity; only a from-scratch fetch sees seq 0.
      return snapshot(
        [deal(0, 'LISTED', { title: 'new chain deal' })],
        activityCursor < 0
          ? [activityEntry(0, 0, { detail: 'new chain' })]
          : [],
        1,
      );
    },
  };
  const indexer = new Indexer({
    source, store, dispatcher, config: cfg, logger,
  });
  const first = await indexer.syncOnce();
  assert.equal(first.ok, true);
  assert.equal(first.chain_reset, false);
  assert.equal(store.dealCount(), 2);
  assert.equal(store.activityStatus().cursor, 1);

  // A notification queued against the old chain state.
  const [stale] = dispatcher.enqueue('deal.created', { deal: deal(1) }, { kick: false });
  const staleWaiter = dispatcher.whenDelivered(stale.id);

  phase = 'after';
  cursors.length = 0;
  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.equal(result.chain_reset, true);
  assert.match(result.chain_reset_reason, /activity_total regressed to 1/);
  assert.equal(result.baseline, true);
  assert.equal(result.events, 0);
  // Detected on the cursor-windowed fetch, rebuilt from a
  // from-scratch refetch in the same round.
  assert.deepEqual(cursors, [1, -1]);
  // Prominent log line.
  assert.ok(
    logger.lines.error.some((line) => /CHAIN RESET \/ REORG DETECTED/.test(line)),
    logger.lines.error.join('\n'),
  );
  // Cache now describes only the new chain: old deal and old
  // activity are gone, the reused seq 0 holds the new entry.
  assert.equal(store.dealCount(), 1);
  assert.equal(store.getDeal(0).title, 'new chain deal');
  assert.equal(store.getDeal(1), null);
  const activity = store.listActivity({ limit: 10 });
  assert.equal(activity.total, 1);
  assert.equal(activity.activity[0].detail, 'new chain');
  assert.equal(store.activityStatus().cursor, 0);
  assert.equal(store.activityStatus().chain_count, 1);
  // Queued notification for the old chain was cancelled, not sent.
  assert.equal(result.cancelled_deliveries, 1);
  assert.equal(store.getDelivery(stale.id).status, 'failed');
  assert.match(store.getDelivery(stale.id).last_error, /chain reset/);
  assert.equal((await staleWaiter).status, 'failed');
  assert.equal(sent, 0);
  // Reset is recorded for health, across restarts.
  assert.ok(store.getMeta('last_chain_reset_at'));
  assert.match(store.getMeta('last_chain_reset_reason'), /activity_total/);
  assert.match(indexer.status().last_chain_reset_reason, /activity_total/);

  // The next poll is an ordinary one again: no repeated reset.
  const third = await indexer.syncOnce();
  assert.equal(third.chain_reset, false);
  assert.equal(third.baseline, false);
});

test('deal_count collapse rebuilds even when activity_total holds', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const logger = captureLogger();
  let phase = 'before';
  const source = {
    kind: 'chain',
    fetchSnapshot: async ({ activityCursor }) => {
      if (phase === 'before') {
        return snapshot(
          Array.from({ length: 10 }, (_, i) => deal(i)),
          Array.from({ length: 10 }, (_, seq) => activityEntry(seq, 0)),
          10,
        );
      }
      return snapshot(
        [deal(0), deal(1)],
        activityCursor < 0
          ? Array.from({ length: 10 }, (_, seq) => activityEntry(seq, 0))
          : [],
        10,
      );
    },
  };
  const indexer = new Indexer({
    source,
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger,
  });
  await indexer.syncOnce();
  assert.equal(store.dealCount(), 10);

  phase = 'after';
  const result = await indexer.syncOnce();
  assert.equal(result.chain_reset, true);
  assert.match(result.chain_reset_reason, /deal_count collapsed 10 -> 2/);
  assert.equal(result.baseline, true);
  assert.equal(store.dealCount(), 2);
  assert.equal(store.listActivity({ limit: 20 }).total, 10);
  assert.ok(logger.lines.error.some((line) => /CHAIN RESET/.test(line)));
});

test('a small deal disappearance stays on the ghost path, no reset', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = snapshot(
    Array.from({ length: 8 }, (_, i) => deal(i)),
    Array.from({ length: 8 }, (_, seq) => activityEntry(seq, 0)),
    8,
  );
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = new Indexer({
    source,
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
  await indexer.syncOnce();
  // Half the deals vanish but only four of them: ghost cleanup,
  // not a chain reset, and no baseline suppression.
  current = snapshot(
    [deal(0), deal(1), deal(2), deal(3)],
    [],
    8,
  );
  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.equal(result.chain_reset, false);
  assert.equal(result.baseline, false);
  assert.equal(result.removed_deals, 4);
  assert.equal(store.dealCount(), 4);
});

test('a failed reset refetch keeps the old cache and pending rows', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  addDelivery(store, 'pending-1');
  let phase = 'before';
  const source = {
    kind: 'chain',
    fetchSnapshot: async ({ activityCursor }) => {
      if (phase === 'before') {
        return snapshot([deal(0)], [activityEntry(0), activityEntry(1)], 2);
      }
      if (activityCursor < 0) throw new Error('RPC unavailable during refetch');
      return snapshot([deal(0)], [], 1);
    },
  };
  const indexer = new Indexer({
    source,
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
  await indexer.syncOnce();
  phase = 'after';
  const result = await indexer.syncOnce();
  assert.equal(result.ok, false);
  // Nothing was cleared or cancelled on a guess: the next poll
  // re-detects the reset against the intact cache.
  assert.equal(store.dealCount(), 1);
  assert.equal(store.listActivity({ limit: 10 }).total, 2);
  assert.equal(store.getDelivery('pending-1').status, 'pending');
  assert.equal(store.getMeta('last_chain_reset_at'), null);
});

// ------------------------------------------------------------------
// Startup ordering and full cancellation
// ------------------------------------------------------------------

test('identity mismatch cancels pending before recovery; match recovers', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  addDelivery(store, 'stale-1');
  const cfg = config();
  let sent = 0;
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => {
      sent += 1;
      return okResponse;
    },
  });
  t.after(() => dispatcher.stop(1000));
  const source = { kind: 'mock', fetchSnapshot: async () => snapshot([]) };
  const indexer = new Indexer({
    source, store, dispatcher, config: cfg, logger: silent,
  });

  // Cache recorded under another identity: pending rows are
  // cancelled first, so recovery has nothing stale to send.
  store.setMeta('cache_identity', 'chain:61997:0x0000000000000000000000000000000000000001');
  assert.equal(indexer.cancelPendingOnIdentityMismatch(), 1);
  assert.equal(store.getDelivery('stale-1').status, 'failed');
  assert.match(store.getDelivery('stale-1').last_error, /identity changed/);
  assert.equal(dispatcher.recover(), 0);
  assert.equal(sent, 0);

  // Same identity: nothing is cancelled and recovery sends.
  store.setMeta('cache_identity', indexer.identity());
  addDelivery(store, 'fresh-1', { seq: 2 });
  assert.equal(indexer.cancelPendingOnIdentityMismatch(), 0);
  assert.equal(dispatcher.recover(), 1);
  await dispatcher.drain(5000);
  assert.equal(sent, 1);
  assert.equal(store.getDelivery('fresh-1').status, 'delivered');
});

test('pending rows on a fresh database survive the identity check', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  // Queued before the first sync ever ran (a test ping): no
  // cache identity and no cached chain state, so there is no
  // stale identity to cancel against.
  addDelivery(store, 'ping-1', { event: 'webhook.test' });
  const indexer = new Indexer({
    source: { kind: 'mock', fetchSnapshot: async () => snapshot([]) },
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
  assert.equal(indexer.cancelPendingOnIdentityMismatch(), 0);
  assert.equal(store.getDelivery('ping-1').status, 'pending');
});

test('legacy provenance mismatch also cancels pending before recovery', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store);
  addDelivery(store, 'stale-legacy');
  // Cache from before cache_identity existed, recorded as
  // chain data; this process is configured for mock.
  store.saveStats({ deal_count: 1 }, 1);
  store.setMeta('last_source', 'chain');
  store.setMeta('contract_address', config().contractAddress.toLowerCase());
  const indexer = new Indexer({
    source: { kind: 'mock', fetchSnapshot: async () => snapshot([]) },
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
  assert.equal(indexer.cancelPendingOnIdentityMismatch(), 1);
  assert.equal(store.getDelivery('stale-legacy').status, 'failed');
  // The cache itself waits for the first successful sync.
  assert.ok(store.getStats());
});

test('app listen cancels stale-identity pending instead of recovering it', async (t) => {
  const app = await createApp(config(), silent);
  t.after(() => app.close());
  // Previous process ran against another identity and left a
  // delivery pending; this process is configured for mock.
  app.store.setMeta('cache_identity', 'chain:61997:0x0000000000000000000000000000000000000001');
  addWebhook(app.store);
  addDelivery(app.store, 'stale-1');

  const address = await app.listen();
  assert.ok(address.port > 0);
  // Cancelled before recovery, so it was never sent, and the
  // first sync then cleared the cache and baselined mock data.
  assert.equal(app.store.getDelivery('stale-1').status, 'failed');
  assert.match(app.store.getDelivery('stale-1').last_error, /identity changed/);
  assert.equal(app.store.getMeta('cache_identity'), app.indexer.identity());
  assert.equal(app.store.dealCount(), 8);
});

test('app listen does not send recovered rows when the chain reset while down', async (t) => {
  const app = await createApp(config(), silent);
  t.after(() => app.close());
  // Same identity as configured, but the cached activity head
  // is far beyond what the source now reports: the chain was
  // reset while the process was down. The pending delivery
  // describes the pre-reset chain and must be cancelled by
  // the first sync, not sent by recovery before it.
  app.store.setMeta('cache_identity', app.indexer.identity());
  app.store.setMeta('baseline_done', '1');
  app.store.setMeta('activity_chain_count', 100);
  app.store.saveStats({ deal_count: 1 }, 1);
  app.store.upsertDeal(
    {
      deal_id: 0, buyer: BUYER, seller: SELLER, seller_assigned: true,
      state: 'OPEN', title: 'pre-reset', amount_wei: '1000',
      created_at: 1, milestones: [],
    },
    1,
  );
  app.store.insertActivity(
    Array.from({ length: 100 }, (_, seq) => activityEntry(seq, 0)),
  );
  addWebhook(app.store);
  addDelivery(app.store, 'pre-reset-1');

  await app.listen();
  assert.equal(app.store.getDelivery('pre-reset-1').status, 'failed');
  assert.match(app.store.getDelivery('pre-reset-1').last_error, /chain reset/);
  assert.ok(app.store.getMeta('last_chain_reset_at'));
  // Cache rebuilt from the source baseline.
  assert.equal(app.store.dealCount(), 8);
});

test('cache clear cancels queued, backoff and in-flight deliveries', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  addWebhook(store, 'wh-active', ['deal.created'], 'https://active.example.com/hook');
  addWebhook(store, 'wh-delayed', ['deal.updated'], 'https://delayed.example.com/hook');
  addWebhook(store, 'wh-queued', ['deal.state_changed'], 'https://queued.example.com/hook');
  const cfg = config({
    webhookConcurrency: 2,
    webhookRetryBaseMs: 60000,
    webhookRetryMaxMs: 60000,
  });
  const attempts = [];
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: (url, init) => {
      attempts.push(url);
      if (url.includes('active')) {
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      if (url.includes('delayed')) {
        return Promise.resolve({ status: 500, headers: { get: () => null }, body: null });
      }
      return Promise.resolve(okResponse);
    },
  });
  t.after(() => dispatcher.stop(1000));

  const [active] = dispatcher.enqueue('deal.created', { deal: deal(0) });
  const [delayed] = dispatcher.enqueue('deal.updated', { deal: deal(0) });
  await waitFor(() => dispatcher.delayed.size === 1, 'backoff to start');
  await waitFor(() => dispatcher.active.size === 1, 'attempt to be in flight');
  const [queued] = dispatcher.enqueue(
    'deal.state_changed', { deal: deal(0) }, { kick: false },
  );
  const waiters = [active, delayed, queued].map((r) => dispatcher.whenDelivered(r.id));

  // Identity change on the next sync clears the cache; the
  // dispatcher must be told to cancel everything it holds.
  store.setMeta('cache_identity', 'chain:61997:0x0000000000000000000000000000000000000001');
  const indexer = new Indexer({
    source: { kind: 'mock', fetchSnapshot: async () => snapshot([deal(0)]) },
    store,
    dispatcher,
    config: cfg,
    logger: silent,
  });
  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.equal(result.cancelled_deliveries, 3);

  const settled = await Promise.all(waiters);
  // Queued and backoff waiters settle with the failed record;
  // the aborted in-flight attempt settles with null.
  assert.equal(settled[0], null);
  assert.equal(settled[1].status, 'failed');
  assert.equal(settled[2].status, 'failed');
  for (const record of [active, delayed, queued]) {
    assert.equal(store.getDelivery(record.id).status, 'failed');
    assert.match(store.getDelivery(record.id).last_error, /identity changed/);
  }
  assert.equal(dispatcher.queue.length, 0);
  assert.equal(dispatcher.delayed.size, 0);
  await dispatcher.drain(5000);
  assert.equal(dispatcher.cancelled.size, 0);
  // The queued delivery was never attempted; the other two were
  // attempted once each and not retried after cancellation.
  assert.equal(attempts.filter((url) => url.includes('queued')).length, 0);
  assert.equal(attempts.filter((url) => url.includes('active')).length, 1);
  assert.equal(attempts.filter((url) => url.includes('delayed')).length, 1);
});

// ------------------------------------------------------------------
// Poller backoff
// ------------------------------------------------------------------

test('pollBackoffDelayMs doubles with jitter and caps at five minutes', () => {
  const interval = 15000;
  // Success (no failure streak) polls at the plain interval.
  assert.equal(pollBackoffDelayMs(0, interval, () => 0.5), interval);
  // First failure: cap doubles to 30s, jitter in [cap/2, cap],
  // never below the configured interval.
  assert.equal(pollBackoffDelayMs(1, interval, () => 0), interval);
  assert.equal(pollBackoffDelayMs(1, interval, () => 0.5), 22500);
  assert.equal(pollBackoffDelayMs(1, interval, () => 1), 30000);
  assert.equal(pollBackoffDelayMs(2, interval, () => 1), 60000);
  assert.equal(pollBackoffDelayMs(3, interval, () => 1), 120000);
  // Cap: five minutes however long the outage lasts.
  assert.equal(POLL_BACKOFF_MAX_MS, 300000);
  assert.equal(pollBackoffDelayMs(5, interval, () => 1), 300000);
  assert.equal(pollBackoffDelayMs(50, interval, () => 1), 300000);
  assert.equal(pollBackoffDelayMs(50, interval, () => 0), 150000);
  // Jitter stays inside [interval, cap] for every roll.
  for (const roll of [0, 0.1, 0.37, 0.9, 1]) {
    const delay = pollBackoffDelayMs(4, interval, () => roll);
    assert.ok(delay >= interval && delay <= 240000, `${roll} -> ${delay}`);
  }
  // An operator interval longer than the cap is kept, not
  // shortened by the backoff.
  assert.equal(pollBackoffDelayMs(1, 600000, () => 0), 600000);
  assert.equal(pollBackoffDelayMs(3, 600000, () => 1), 600000);
});

test('poller backs off on failure and resets after success', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let calls = 0;
  const callTimes = [];
  const source = {
    kind: 'chain',
    fetchSnapshot: async () => {
      calls += 1;
      callTimes.push(Date.now());
      if (calls <= 2) throw new Error('RPC down');
      return snapshot([]);
    },
  };
  const indexer = new Indexer({
    source,
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config({ pollIntervalMs: 100 }),
    logger: silent,
    // Deterministic jitter: always the top of the window, so
    // delays are 200ms then 400ms at a 100ms interval.
    randomImpl: () => 1,
  });
  t.after(() => indexer.stop());

  indexer.start(true);
  await waitFor(() => calls >= 3, 'third poll after two failures');
  // Gaps honour the backoff (timers may fire late, not early).
  assert.ok(callTimes[1] - callTimes[0] >= 180, `gap1 ${callTimes[1] - callTimes[0]}`);
  assert.ok(callTimes[2] - callTimes[1] >= 360, `gap2 ${callTimes[2] - callTimes[1]}`);
  // Success reset the streak and the scheduled delay.
  await waitFor(() => indexer.nextPollDelayMs === 100, 'delay reset to interval');
  assert.equal(indexer.status().consecutive_failures, 0);
  assert.equal(indexer.status().next_poll_delay_ms, 100);

  indexer.stop();
  const stoppedAt = calls;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(calls, stoppedAt);
  assert.equal(indexer.status().next_poll_delay_ms, null);
});

test('start(false) after a failed startup sync schedules the backoff', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const indexer = new Indexer({
    source: {
      kind: 'chain',
      fetchSnapshot: async () => {
        throw new Error('RPC down');
      },
    },
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config({ pollIntervalMs: 100 }),
    logger: silent,
    randomImpl: () => 1,
  });
  t.after(() => indexer.stop());
  const result = await indexer.syncOnce();
  assert.equal(result.ok, false);
  indexer.start(false);
  assert.equal(indexer.nextPollDelayMs, 200);
  indexer.stop();
  assert.equal(indexer.nextPollDelayMs, null);
});

// ------------------------------------------------------------------
// Error redaction and caps
// ------------------------------------------------------------------

test('sanitizeErrorMessage redacts URLs and credentials, caps length', () => {
  const secret = 'sk-live-1234567890abcdef';
  const cases = [
    `fetch failed https://rpc.example.com/v3/${secret}?apiKey=${secret}`,
    `POST https://user:${secret}@rpc.example.com:8545/${secret} timed out`,
    `request to http://127.0.0.1:8545/${secret} refused`,
    `Authorization: Bearer ${secret}`,
    `bearer ${secret} rejected`,
    `api_key=${secret} token: ${secret} password=${secret}`,
    `upstream said key=${secret}&other=1`,
  ];
  for (const input of cases) {
    const output = sanitizeErrorMessage(input);
    assert.ok(!output.includes(secret), `${input} -> ${output}`);
    assert.ok(output.includes('[redacted]'), output);
  }
  // Host stays for diagnosis; path and query do not.
  assert.equal(
    sanitizeErrorMessage(`fetch https://rpc.example.com/v3/${secret} failed`),
    'fetch https://rpc.example.com/[redacted] failed',
  );
  assert.equal(
    sanitizeErrorMessage('connect https://rpc.example.com failed'),
    'connect https://rpc.example.com failed',
  );
  // Ordinary messages pass through untouched.
  assert.equal(
    sanitizeErrorMessage('url must start with http:// or https://'),
    'url must start with http:// or https://',
  );
  assert.equal(
    sanitizeErrorMessage('RPC read get_stats timed out after 30000ms'),
    'RPC read get_stats timed out after 30000ms',
  );
  // Long hex (private key shape) and JWTs are redacted.
  assert.ok(!sanitizeErrorMessage(`key 0x${'ab'.repeat(32)}`).includes('abab'));
  assert.ok(
    !sanitizeErrorMessage('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart')
      .includes('eyJ'),
  );
  // Cap: bounded, ellipsis-terminated, control chars flattened.
  const long = sanitizeErrorMessage(`boom\n${'x'.repeat(5000)}`);
  assert.equal(long.length, MAX_ERROR_MESSAGE_CHARS);
  assert.ok(long.endsWith('...'));
  assert.ok(!long.includes('\n'));
  assert.equal(sanitizeErrorMessage(null), '');
  assert.equal(sanitizeErrorMessage(undefined), '');
  assert.equal(sanitizeErrorMessage(new Error('plain failure')), 'plain failure');
});

test('health last_error is redacted and capped, stored copy too', async (t) => {
  const app = await createApp(config(), silent);
  t.after(() => app.close());
  const address = await app.listen();
  const base = `http://127.0.0.1:${address.port}`;
  const secret = 'sk-live-1234567890abcdef';
  app.source.fetchSnapshot = async () => {
    throw new Error(
      `fetch https://rpc.example.com/v3/${secret}?apiKey=${secret} ` +
        `failed ${'detail '.repeat(500)}`,
    );
  };
  const result = await app.indexer.syncOnce();
  assert.equal(result.ok, false);
  assert.ok(!result.error.includes(secret));
  assert.ok(result.error.length <= MAX_ERROR_MESSAGE_CHARS);

  const health = await (await fetch(`${base}/health`)).json();
  assert.ok(health.reasons.includes('last_poll_failed'));
  assert.ok(!health.last_error.includes(secret), health.last_error);
  assert.ok(health.last_error.includes('https://rpc.example.com/[redacted]'));
  assert.ok(health.last_error.length <= MAX_ERROR_MESSAGE_CHARS);
  // The persisted copy is equally clean.
  assert.ok(!app.store.getMeta('last_error').includes(secret));
  assert.ok(app.store.getMeta('last_error').length <= MAX_ERROR_MESSAGE_CHARS);
});

test('a legacy raw last_error in meta is never served back', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const secret = 'sk-live-1234567890abcdef';
  // Bypass setMeta sanitising, as a pre-existing database would.
  store.db
    .prepare('INSERT INTO meta(key, value) VALUES(?, ?)')
    .run('last_error', `fetch https://rpc.example.com/v3/${secret} failed`);
  const indexer = new Indexer({
    source: { kind: 'chain', fetchSnapshot: async () => snapshot([]) },
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
  assert.ok(!indexer.status().last_error.includes(secret));
  assert.ok(indexer.status().last_error.includes('[redacted]'));
});

test('delivery last_error is redacted and capped at the store boundary', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const secret = 'sk-live-1234567890abcdef';
  addWebhook(store, 'wh-1', ['*'], `https://hooks.example.com/${secret}`);
  const dispatcher = new WebhookDispatcher(
    store,
    config({ webhookMaxAttempts: 1 }),
    {
      logger: silent,
      lookupImpl: publicLookup,
      fetchImpl: async () => {
        throw new Error(
          `POST https://hooks.example.com/${secret} failed ` +
            `api_key=${secret} ${'detail '.repeat(500)}`,
        );
      },
    },
  );
  t.after(() => dispatcher.stop(1000));
  const [record] = dispatcher.enqueue('deal.created', { deal: deal(0) });
  const settled = await dispatcher.whenDelivered(record.id);
  assert.equal(settled.status, 'failed');
  assert.ok(!settled.last_error.includes(secret), settled.last_error);
  assert.ok(settled.last_error.length <= MAX_ERROR_MESSAGE_CHARS);
  const stored = store.getDelivery(record.id);
  assert.ok(!stored.last_error.includes(secret));
  assert.ok(stored.last_error.length <= MAX_ERROR_MESSAGE_CHARS);
  const listed = store.listDeliveries('wh-1').deliveries[0];
  assert.ok(!listed.last_error.includes(secret));
});
