'use strict';

// Round 66 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - The q keyword search folded case on both sides but
//    not Unicode canonical form, so a title stored composed
//    ("cafe" + U+00E9) never matched the same word queried
//    decomposed ("cafe" + U+0301), or the other way round:
//    one word, two spellings, disjoint result sets -- and
//    disjoint cursor fingerprints for the same search.
//  - Deleting a subscription cascade-deleted its still-owed
//    delivery rows without settling them in the cumulative
//    counters, and deleting one orphaned row did the same,
//    so created stopped equalling delivered + failed +
//    dropped + still-owed at the next metrics scrape.
//  - A webhook row stored with a padded or checksummed
//    address filter served that spelling back (the URL and
//    event set already canonicalise on read) and matched
//    no deal at all, because the padded spelling never
//    equals a deal party; a whitespace-only filter, which
//    registration reads as no filter, matched nothing too.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { matchesSubscription } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = `0x${'a'.repeat(40)}`;
const SELLER = `0x${'b'.repeat(40)}`;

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

async function json(port, route, { method = 'GET', body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    json: await res.json(),
  };
}

function deal(id, title) {
  return {
    deal_id: id,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title,
    criteria: '',
    state: 'OPEN',
    amount_wei: '1000',
    created_at: 1000 + id,
    milestones: [],
  };
}

test('q search matches across Unicode canonical forms', (t) => {
  const composed = 'Caf\u00e9 logo';
  const decomposed = 'Cafe\u0301 logo';
  const store = new Store(':memory:', { logger: silent });
  t.after(() => store.close());
  // One title stored each way, plus a third for paging.
  store.upsertDeal(deal(1, composed), 2000);
  store.upsertDeal(deal(2, decomposed), 2000);
  store.upsertDeal(deal(3, `${decomposed} again`), 2000);

  for (const q of [composed, decomposed]) {
    assert.equal(store.listDeals({ q }).total, 3, JSON.stringify(q));
  }
  // The two spellings are one search, so a cursor issued
  // under one pages under the other.
  const first = store.listDeals({ q: composed, limit: 2 });
  assert.equal(first.deals.length, 2);
  const second = store.listDeals({
    q: decomposed, limit: 2, cursor: first.next_cursor,
  });
  assert.equal(second.deals.length, 1);
  assert.equal(second.total, 3);

  // A database written before the fold carries decomposed
  // search_text; the v12 migration rebuilds it, because an
  // unchanged deal is never rewritten by the next sync.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const seed = new Store(dbPath, { logger: silent });
  seed.upsertDeal(deal(1, decomposed), 2000);
  seed.db.prepare(
    'UPDATE deals SET search_text = ? WHERE deal_id = 1',
  ).run(decomposed.toLowerCase());
  seed.db.exec('PRAGMA user_version = 11');
  seed.close();

  const migrated = new Store(dbPath, { logger: silent });
  t.after(() => migrated.close());
  assert.equal(migrated.schemaVersion, Store.SCHEMA_VERSION);
  assert.equal(migrated.listDeals({ q: composed }).total, 1);
});

test('deleting owed deliveries settles the counters', (t) => {
  const store = new Store(':memory:', { logger: silent });
  t.after(() => store.close());
  const hook = (id) => store.createWebhook({
    id,
    url: 'https://hooks.example.com/hook',
    secret: 'counter-secret-0123456789',
    events: ['*'],
    address: null,
    createdAt: 1000,
  });
  const delivery = (id, webhookId, seq, overrides = {}) => {
    store.recordDelivery(Object.assign({
      id,
      webhook_id: webhookId,
      event: 'deal.created',
      deal_id: 1,
      status: 'pending',
      attempts: 0,
      last_status_code: null,
      last_error: null,
      payload: '{}',
      created_at: 1000,
      delivered_at: null,
      seq,
      next_attempt_at: null,
    }, overrides));
  };
  const owed = () => store.deliveryStats(1002).queue_depth;
  const equation = () => {
    const c = store.deliveryCounters();
    return c.deliveries_created_total === c.deliveries_delivered_total
      + c.deliveries_failed_total + c.deliveries_dropped_total + owed();
  };

  hook('wh-1');
  delivery('d-pending', 'wh-1', 1);
  delivery('d-delivering', 'wh-1', 2, { status: 'delivering', attempts: 1 });
  delivery('d-delivered', 'wh-1', 3, {
    status: 'delivered', attempts: 1, delivered_at: 1001,
  });
  delivery('d-dropped', 'wh-1', 4, {
    status: 'failed',
    last_error: 'dropped: pending delivery limit reached',
  });
  assert.equal(equation(), true);

  // The cascade settles the two still-owed rows as failed
  // and does not recount the terminal ones.
  assert.equal(store.deleteWebhook('wh-1'), true);
  assert.deepEqual(store.deliveryCounters(), {
    deliveries_created_total: 4,
    deliveries_delivered_total: 1,
    deliveries_failed_total: 2,
    deliveries_dropped_total: 1,
  });
  assert.equal(owed(), 0);
  assert.equal(equation(), true);

  // Deleting one orphaned owed row settles it the same
  // way; deleting a terminal row, or no row, moves nothing.
  hook('wh-2');
  delivery('d-orphan', 'wh-2', 1);
  delivery('d-done', 'wh-2', 2, {
    status: 'delivered', attempts: 1, delivered_at: 1001,
  });
  assert.equal(store.deleteDelivery('d-orphan'), true);
  assert.equal(store.deliveryCounters().deliveries_failed_total, 3);
  assert.equal(store.deleteDelivery('d-done'), true);
  assert.equal(store.deleteDelivery('d-missing'), false);
  assert.equal(store.deliveryCounters().deliveries_failed_total, 3);
  assert.equal(equation(), true);
});

test('legacy webhook address filters canonicalise on read', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  app.store.createWebhook({
    id: 'legacy-address-row',
    url: 'http://127.0.0.1:9/hook',
    secret: 'legacy-secret-0123456789',
    events: ['deal.created'],
    address: ` 0x${'A'.repeat(40)} `,
    createdAt: 1700000000,
  });
  const read = await json(port, '/api/webhooks/legacy-address-row');
  assert.equal(read.status, 200);
  assert.equal(read.json.address, BUYER);

  // The filter now names the buyer it always named, and an
  // equivalent PATCH is the no-op it looks like.
  const subscription = app.store.getWebhook('legacy-address-row');
  assert.equal(matchesSubscription(subscription, 'deal.created', {
    buyer: BUYER, seller: SELLER, seller_assigned: true,
  }), true);
  const patched = await json(port, '/api/webhooks/legacy-address-row', {
    method: 'PATCH',
    body: { address: BUYER },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.address, BUYER);
  assert.equal(patched.headers.get('etag'), read.headers.get('etag'));

  // A whitespace-only filter is the no-filter registration
  // would have stored, not a filter nothing can match.
  app.store.createWebhook({
    id: 'legacy-blank-row',
    url: 'http://127.0.0.1:9/hook',
    secret: 'legacy-secret-0123456789',
    events: ['deal.created'],
    address: '   ',
    createdAt: 1700000000,
  });
  const blank = await json(port, '/api/webhooks/legacy-blank-row');
  assert.equal(blank.status, 200);
  assert.equal(blank.json.address, null);
  assert.equal(matchesSubscription(
    app.store.getWebhook('legacy-blank-row'), 'deal.created',
    { buyer: BUYER, seller: SELLER, seller_assigned: true },
  ), true);
});
