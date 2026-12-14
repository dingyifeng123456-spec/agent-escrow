'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { loadConfig } = require('../src/config');
const { Store } = require('../src/db');
const { ChainSource } = require('../src/chain');
const { Indexer, detectChainReset, validateSnapshot } = require('../src/indexer');
const { createServer } = require('../src/server');
const { WebhookDispatcher, MAX_TIMER_DELAY_MS } = require('../src/webhooks');
const {
  weiString, normalizeDeal, ACTIVITY_ACTIONS,
} = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';

function config(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 5000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 10,
    webhookTimeoutMs: 1000,
  }, overrides));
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
    milestones: [{ index: 0, title: 'm', criteria: 'c', amount_wei: '1000', state: 'OPEN' }],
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

function snapshot(deals, activity, activityTotal, authoritative) {
  return {
    stats: { deal_count: deals.length },
    deals,
    activity,
    activity_total: activityTotal,
    activity_total_authoritative: authoritative,
    activity_floor: 0,
  };
}

// ------------------------------------------------------------------
// Legacy inferred activity total must not trigger a chain reset
// ------------------------------------------------------------------

test('detectChainReset ignores non-authoritative activity totals', () => {
  const base = {
    activityCursor: 9,
    previousActivityTotal: 10,
    cachedDealCount: 2,
    snapshotDealCount: 2,
  };
  // Inferred total below cursor and previous head: page
  // artifact, not a reset.
  assert.equal(detectChainReset({
    ...base, activityTotal: 3, activityTotalAuthoritative: false,
  }), null);
  // The same regression from an authoritative count resets.
  assert.match(detectChainReset({
    ...base, activityTotal: 3, activityTotalAuthoritative: true,
  }), /activity_total regressed/);
  // Absent flag keeps the declared-total behaviour.
  assert.match(detectChainReset({ ...base, activityTotal: 3 }),
    /activity_total regressed/);
});

test('chain source marks legacy totals inferred, count totals authoritative', async () => {
  const cfg = config({ dataSource: 'chain', rpcMaxRetries: 0 });
  const legacy = new ChainSource(cfg);
  legacy.client = {
    readContract: async ({ functionName }) => {
      if (functionName === 'get_activity') {
        return JSON.stringify([activityEntry(5), activityEntry(4)]);
      }
      throw new Error('execution failed: unknown function');
    },
  };
  const inferred = await legacy.fetchActivity(-1);
  assert.equal(inferred.total, 6);
  assert.equal(inferred.authoritative, false);

  const counted = new ChainSource(cfg);
  counted.client = {
    readContract: async ({ functionName }) => {
      if (functionName === 'get_activity_count') return 6;
      if (functionName === 'get_activity_page') return '[]';
      throw new Error(`unexpected ${functionName}`);
    },
  };
  const authoritative = await counted.fetchActivity(5);
  assert.equal(authoritative.total, 6);
  assert.equal(authoritative.authoritative, true);
});

test('inferred total regression does not wipe the cache; authoritative does', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let phase = 'before';
  const source = {
    kind: 'chain',
    fetchSnapshot: async () => {
      if (phase === 'before') {
        return snapshot([deal(0)], [activityEntry(0), activityEntry(1)], 2, true);
      }
      if (phase === 'legacy') {
        // Legacy page whose newest readable seq is 0: inferred
        // total 1, below the covered cursor (1) and the
        // recorded head (2). Not a reset.
        return snapshot([deal(0)], [], 1, false);
      }
      return snapshot([deal(0)], [activityEntry(0)], 1, true);
    },
  };
  const dispatcher = { enqueue: () => [], kick() {} };
  const indexer = new Indexer({
    source, store, dispatcher, config: config(), logger: silent,
  });

  const first = await indexer.syncOnce();
  assert.equal(first.chain_reset, false);
  assert.equal(store.getMeta('activity_chain_count'), '2');

  phase = 'legacy';
  const legacy = await indexer.syncOnce();
  assert.equal(legacy.ok, true);
  assert.equal(legacy.chain_reset, false);
  assert.equal(store.dealCount(), 1);
  assert.equal(store.listActivity({ limit: 10 }).total, 2);
  // The inferred total is not recorded over the real head.
  assert.equal(store.getMeta('activity_chain_count'), '2');

  phase = 'reset';
  const reset = await indexer.syncOnce();
  assert.equal(reset.chain_reset, true);
  assert.match(reset.chain_reset_reason, /activity_total regressed/);
});

test('non-authoritative total does not bound valid activity seqs', () => {
  const inferred = validateSnapshot(
    snapshot([deal(0)], [activityEntry(5)], 3, false),
  );
  assert.equal(inferred.activity.length, 1);
  assert.equal(inferred.skipped.activity.length, 0);

  const authoritative = validateSnapshot(
    snapshot([deal(0)], [activityEntry(5)], 3, true),
  );
  assert.equal(authoritative.activity.length, 0);
  assert.equal(authoritative.skipped.activity.length, 1);
});

// ------------------------------------------------------------------
// Webhook delayed timers must not overflow setTimeout
// ------------------------------------------------------------------

test('far-future next_attempt_at is not sent immediately on recovery', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.createWebhook({
    id: 'wh-1',
    url: 'http://127.0.0.1:9/hook',
    secret: 'test-secret-0123456789abcdef',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  let sent = 0;
  const dispatcher = new WebhookDispatcher(store, config(), {
    logger: silent,
    fetchImpl: async () => {
      sent += 1;
      return { status: 200, headers: { get: () => null }, body: null };
    },
  });
  t.after(() => dispatcher.stop(100));

  // Due in 40 days: the wait exceeds the 32-bit setTimeout
  // range, which used to overflow and fire after ~1 ms.
  const due = Math.floor(Date.now() / 1000) + 40 * 24 * 3600;
  store.recordDelivery({
    id: 'd-far',
    webhook_id: 'wh-1',
    event: 'deal.created',
    deal_id: 0,
    status: 'pending',
    attempts: 1,
    last_status_code: 500,
    last_error: 'receiver responded 500',
    payload: '{}',
    created_at: 1,
    delivered_at: null,
    seq: 1,
    next_attempt_at: due,
  });
  dispatcher.recover();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sent, 0);
  assert.equal(store.getDelivery('d-far').status, 'pending');
  const entry = dispatcher.delayed.get('d-far');
  assert.ok(entry, 'delivery is armed as delayed');
  if (typeof entry.timer._idleTimeout === 'number') {
    assert.ok(entry.timer._idleTimeout <= MAX_TIMER_DELAY_MS);
    assert.ok(entry.timer._idleTimeout > 0);
  }

  // Direct scheduling past the timer range clamps the same way.
  dispatcher._scheduleDelayed(
    store.getDelivery('d-far'), MAX_TIMER_DELAY_MS + 60_000,
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sent, 0);
  assert.ok(dispatcher.delayed.has('d-far'));
});

// ------------------------------------------------------------------
// Unindexed data routes: uniform 503 not_indexed + Retry-After
// ------------------------------------------------------------------

async function startServer(t, store) {
  const server = createServer({
    store,
    indexer: {
      status: () => ({
        source: 'mock',
        last_poll_at: null,
        last_success_at: null,
        last_error: null,
        consecutive_failures: 0,
        poll_interval_ms: 5000,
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
  return `http://127.0.0.1:${server.address().port}`;
}

test('data routes answer 503 not_indexed with Retry-After before first snapshot', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const base = await startServer(t, store);

  const routes = [
    '/api/stats',
    '/api/deals',
    '/api/deals/0',
    '/api/open',
    `/api/users/${BUYER}/deals`,
    `/api/sellers/${SELLER}`,
    '/api/activity',
    '/api/activity?action=deal_created',
  ];
  for (const route of routes) {
    const response = await fetch(base + route);
    assert.equal(response.status, 503, route);
    assert.equal(response.headers.get('retry-after'), '5', route);
    const body = await response.json();
    assert.equal(body.error.code, 'not_indexed', route);
  }

  // Health and service info are exempt.
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  assert.equal((await fetch(`${base}/`)).status, 200);
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 503);
  assert.ok((await health.json()).reasons.includes('never_synced'));

  // A typo'd action is a 400 even before indexing: parameter
  // validation comes first.
  const typo = await fetch(`${base}/api/activity?action=deal_creatd`);
  assert.equal(typo.status, 400);
  assert.equal((await typo.json()).error.param, 'action');

  // Once a snapshot lands the same routes serve normally.
  store.upsertDeal(deal(0), 1700000000);
  store.saveStats({ deal_count: 1 }, 1700000000);
  for (const route of routes) {
    const response = await fetch(base + route);
    assert.equal(response.status, 200, route);
    await response.json();
  }
  const missing = await fetch(`${base}/api/deals/99`);
  assert.equal(missing.status, 404);
});

test('activity action filter validates against the contract actions', async (t) => {
  assert.equal(ACTIVITY_ACTIONS.length, 54);
  assert.equal(new Set(ACTIVITY_ACTIONS).size, ACTIVITY_ACTIONS.length);
  for (const action of [
    'deal_created', 'delivery_deadline_extended', 'timeout_refunded',
    'open_deal_created', 'fallback_settled',
    // Both review-timeout spellings stay filterable: the
    // current contract releases, older entries disputed.
    'review_timeout_released', 'review_timeout_disputed',
    'review_left', 'review_replied',
    'bid_placed', 'bid_withdrawn', 'bid_accepted', 'bid_rejected',
    'seller_availability_set', 'seller_availability_cleared',
    'buyer_spending_limits_set', 'buyer_spending_limits_cleared',
  ]) {
    assert.ok(ACTIVITY_ACTIONS.includes(action), action);
  }

  const store = new Store(':memory:');
  t.after(() => store.close());
  store.saveStats({ deal_count: 0 }, 1700000000);
  const base = await startServer(t, store);

  for (const bad of ['deal_creatd', 'DEAL_CREATED', 'constructor', 'x']) {
    const response = await fetch(
      `${base}/api/activity?action=${encodeURIComponent(bad)}`,
    );
    assert.equal(response.status, 400, bad);
    const body = await response.json();
    assert.equal(body.error.param, 'action', bad);
    assert.match(body.error.message, /deal_created/, bad);
  }
  for (const good of ACTIVITY_ACTIONS) {
    const response = await fetch(`${base}/api/activity?action=${good}`);
    assert.equal(response.status, 200, good);
    await response.json();
  }

  // Buyer conduct counters mirror get_buyer_stats from the
  // indexed activity: buyer cancellations once per deal, a
  // lapsed review window released in full (the legacy
  // review_timeout_disputed entry is not a release and its
  // judged outcome is not the buyer's dispute loss), and
  // buyer-opened disputes counted at opening, withdrawal and
  // loss (judged at >= 50 percent, or conceded in full).
  store.upsertDeal(deal(0), 1700000000);
  store.upsertDeal(deal(1), 1700000000);
  const entry = (seq, dealId, milestoneIndex, action, detail = '') => (
    activityEntry(seq, dealId, {
      milestone_index: milestoneIndex, action, detail,
    })
  );
  store.insertActivity([
    entry(0, 0, -1, 'deal_cancelled'),
    entry(1, 1, 0, 'review_timeout_released', 'seller_percent=100'),
    entry(2, 1, 1, 'review_timeout_disputed'),
    entry(3, 1, 1, 'delivery_judged', 'seller_percent=75'),
    entry(4, 1, 2, 'delivery_disputed', 'not as described'),
    entry(5, 1, 2, 'dispute_withdrawn'),
    entry(6, 1, 2, 'delivery_disputed', 'still not as described'),
    entry(7, 1, 2, 'delivery_judged', 'seller_percent=50'),
    entry(8, 1, 3, 'delivery_disputed', 'wrong file'),
    entry(9, 1, 3, 'dispute_accepted', 'seller_percent=100'),
    entry(10, 1, 4, 'delivery_disputed', 'late'),
    entry(11, 1, 4, 'delivery_judged', 'seller_percent=25'),
    // Interface 25: settling at 100 percent from DISPUTED
    // is the same full concession as dispute_accepted;
    // short of 100, or with no dispute standing, is not.
    entry(12, 1, 5, 'delivery_disputed', 'wrong again'),
    entry(13, 1, 5, 'settlement_accepted',
      'seller_percent=100 overall_seller_percent=100'),
    entry(14, 1, 6, 'delivery_disputed', 'nearly'),
    entry(15, 1, 6, 'settlement_accepted',
      'seller_percent=99 overall_seller_percent=99'),
    entry(16, 1, 7, 'settlement_accepted',
      'seller_percent=100 overall_seller_percent=100'),
  ]);
  const buyerResponse = await fetch(`${base}/api/buyers/${BUYER}`);
  assert.equal(buyerResponse.status, 200);
  assert.deepEqual(await buyerResponse.json(), {
    buyer: BUYER,
    cancellation_count: 1,
    review_timeout_count: 1,
    dispute_initiated_count: 6,
    dispute_lost_count: 3,
    dispute_withdrawn_count: 1,
    spending_limited: false,
    spending_per_deal_max_wei: '0',
    spending_window_max_wei: '0',
    spending_window_used_wei: '0',
    spending_window_remaining_wei: null,
    spending_pending_effective_at: 0,
    total_deals: 2,
  });
  const unknownBuyer = await fetch(
    `${base}/api/buyers/0x3333333333333333333333333333333333333333`,
  );
  assert.equal(unknownBuyer.status, 200);
  assert.equal((await unknownBuyer.json()).total_deals, 0);
});

// ------------------------------------------------------------------
// q search: non-ASCII case folding, fingerprint alignment
// ------------------------------------------------------------------

test('q matches non-ASCII case-insensitively in title, criteria, milestones', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.upsertDeal(deal(0, {
    title: 'Änderung des Vertrags',
    criteria: 'Révision Übung',
    milestones: [{
      index: 0, title: 'İstanbul plan', criteria: 'c',
      amount_wei: '1000', state: 'OPEN',
    }],
  }), 1700000000);
  store.upsertDeal(deal(1, { title: 'plain deal' }), 1700000000);

  const ids = (q) => store.listDeals({ q, limit: 10 }).deals
    .map((entry) => entry.deal_id);
  assert.deepEqual(ids('änderung'), [0]);
  assert.deepEqual(ids('ÄNDERUNG'), [0]);
  assert.deepEqual(ids('Änderung'), [0]);
  assert.deepEqual(ids('révision'), [0]);
  assert.deepEqual(ids('übung'), [0]);
  assert.deepEqual(ids('i̇stanbul'), [0]);
  assert.deepEqual(ids('änderung übung'), [0]);
  assert.deepEqual(ids('änderung plain'), []);
  assert.deepEqual(ids('plain'), [1]);
});

test('q cursor fingerprint folds case the same way search does', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (let i = 0; i < 3; i += 1) {
    store.upsertDeal(deal(i, { title: `Änderung ${i}` }), 1700000000);
  }
  const first = store.listDeals({ q: 'Änderung', limit: 1 });
  assert.equal(first.deals.length, 1);
  assert.ok(first.next_cursor);
  // Same words, different case spelling: same result set,
  // same fingerprint, cursor stays valid.
  const second = store.listDeals({
    q: 'änderung', limit: 1, cursor: first.next_cursor,
  });
  assert.equal(second.deals.length, 1);
  assert.notEqual(second.deals[0].deal_id, first.deals[0].deal_id);
  // A different query cannot replay the cursor.
  assert.throws(
    () => store.listDeals({ q: 'vertrag', limit: 1, cursor: first.next_cursor }),
    (error) => error.code === 'INVALID_CURSOR',
  );
});

// ------------------------------------------------------------------
// weiString canonicalisation: sorting and filtering
// ------------------------------------------------------------------

test('weiString strips leading zeros and judges canonical length', () => {
  assert.equal(weiString('0005'), '5');
  assert.equal(weiString('0000'), '0');
  assert.equal(weiString('  001000  '), '1000');
  assert.equal(weiString(`${'0'.repeat(80)}5`), '5');
  assert.equal(weiString('9'.repeat(79)), '0');
  assert.equal(weiString('9'.repeat(78)), '9'.repeat(78));

  const normalized = normalizeDeal(deal(0, {
    total_amount_wei: '0001000',
    milestones: [{
      index: 0, title: 'm', criteria: 'c',
      amount_wei: '0001000', state: 'OPEN',
    }],
  }));
  assert.equal(normalized.amount_wei, '1000');
  assert.equal(normalized.total_amount_wei, '1000');
  assert.equal(normalized.milestones[0].amount_wei, '1000');
});

test('amount sort and bounds are numeric for padded spellings', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.upsertDeal(deal(0, { amount_wei: '0009', total_amount_wei: '0009' }), 1);
  store.upsertDeal(deal(1, { amount_wei: '0010', total_amount_wei: '0010' }), 1);
  store.upsertDeal(deal(2, { amount_wei: '000100', total_amount_wei: '000100' }), 1);

  const asc = store.listDeals({ sort: 'amount_asc', limit: 10 })
    .deals.map((entry) => entry.deal_id);
  assert.deepEqual(asc, [0, 1, 2]);
  const desc = store.listDeals({ sort: 'amount_desc', limit: 10 })
    .deals.map((entry) => entry.deal_id);
  assert.deepEqual(desc, [2, 1, 0]);
  assert.deepEqual(
    store.listDeals({ minAmountWei: '00010', limit: 10 })
      .deals.map((entry) => entry.deal_id).sort(),
    [1, 2],
  );
  assert.deepEqual(
    store.listDeals({ maxAmountWei: '0009', limit: 10 })
      .deals.map((entry) => entry.deal_id),
    [0],
  );

  // A padded snapshot amount is not poison.
  const validated = validateSnapshot({
    stats: { deal_count: 1 },
    deals: [deal(0, {
      total_amount_wei: `${'0'.repeat(80)}1000`,
      milestones: [{
        index: 0, title: 'm', criteria: 'c',
        amount_wei: '0001000', state: 'OPEN',
      }],
    })],
    activity: [],
    activity_total: 0,
    activity_floor: 0,
  });
  assert.equal(validated.deals.length, 1);
  assert.equal(validated.deals[0].amount_wei, '1000');
  assert.equal(validated.skipped.deals.length, 0);
});

test('v8 migration backfills search_text and canonicalises amounts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const seed = new Store(dbPath, { logger: silent });
  seed.upsertDeal(deal(0, { title: 'Änderung' }), 1700000000);
  seed.close();

  // Simulate a v7 database: no search_text column, padded
  // amount spellings in the column and the payload.
  const raw = new DatabaseSync(dbPath);
  raw.exec('ALTER TABLE deals DROP COLUMN search_text');
  const row = raw.prepare('SELECT payload FROM deals WHERE deal_id = 0').get();
  const payload = JSON.parse(row.payload);
  payload.amount_wei = '0001000';
  payload.total_amount_wei = '0001000';
  payload.milestones[0].amount_wei = '0001000';
  raw.prepare('UPDATE deals SET amount_wei = ?, payload = ? WHERE deal_id = 0')
    .run('0001000', JSON.stringify(payload));
  raw.exec('PRAGMA user_version = 7');
  raw.close();

  const store = new Store(dbPath, { logger: silent });
  t.after(() => store.close());
  assert.equal(store.schemaVersion, Store.SCHEMA_VERSION);
  assert.deepEqual(
    store.listDeals({ q: 'änderung', limit: 10 }).deals
      .map((entry) => entry.deal_id),
    [0],
  );
  assert.equal(store.getDeal(0).amount_wei, '1000');
  assert.equal(
    store.db.prepare('SELECT amount_wei FROM deals WHERE deal_id = 0')
      .get().amount_wei,
    '1000',
  );
});
