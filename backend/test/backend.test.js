'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { signPayload, verifyPayload, validateWebhookUrl } = require('../src/webhooks');
const { normalizeDeal, normalizeStats } = require('../src/normalize');
const { Store } = require('../src/db');

const SELLER_A = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const BUYER_A = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';

async function startApp(overrides = {}) {
  const config = loadConfig(
    Object.assign(
      {
        dataSource: 'mock',
        host: '127.0.0.1',
        port: 0,
        dbPath: ':memory:',
        pollIntervalMs: 60000,
        webhookAllowPrivate: true,
        webhookRetryBaseMs: 10,
        webhookTimeoutMs: 2000,
      },
      overrides,
    ),
  );
  const app = await createApp(config, { log() {}, warn() {}, error() {} });
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function getJson(base, path) {
  const response = await fetch(base + path);
  return { status: response.status, body: await response.json() };
}

async function postJson(base, path, payload, headers = {}) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

test('mock mode serves health, stats, deals, open board, users, sellers, activity', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const health = await getJson(base, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
  assert.equal(health.body.source, 'mock');
  assert.equal(health.body.cached_deals, 8);
  assert.equal(health.body.chain_id, 61997);

  const stats = await getJson(base, '/api/stats');
  assert.equal(stats.status, 200);
  assert.equal(stats.body.deal_count, 8);
  assert.equal(stats.body.open_count, 6);
  assert.equal(stats.body.settled_count, 2);
  assert.equal(stats.body.listed_count, 1);
  assert.equal(stats.body.cancelled_count, 0);
  assert.equal(stats.body.pending_seller_accept_count, 1);
  assert.equal(stats.body.paused_count, 1);
  assert.equal(stats.body.min_escrow_amount_wei, '10000000000000000');
  // Locked: 0.5 + 0.3 + 0.8 + 2.0 + 0.4 + 0.5 GEN.
  // Released: 1.0 + 0.6 + 0.5 GEN.
  assert.equal(stats.body.total_locked_wei, '4500000000000000000');
  assert.equal(stats.body.total_released_wei, '2100000000000000000');

  const deals = await getJson(base, '/api/deals?limit=2&offset=0');
  assert.equal(deals.body.total, 8);
  assert.equal(deals.body.deals.length, 2);
  assert.equal(deals.body.deals[0].deal_id, 7); // newest first
  assert.equal(typeof deals.body.deals[0].amount_wei, 'string');

  const pendingAccept = await getJson(
    base, '/api/deals?state=PENDING_SELLER_ACCEPT',
  );
  assert.equal(pendingAccept.body.total, 1);
  assert.equal(pendingAccept.body.deals[0].deal_id, 6);
  const paused = await getJson(base, '/api/deals?state=PAUSED');
  assert.equal(paused.body.total, 1);
  assert.equal(paused.body.deals[0].deal_id, 7);

  const disputed = await getJson(base, '/api/deals?state=DISPUTED');
  assert.equal(disputed.body.total, 1);
  assert.equal(disputed.body.deals[0].deal_id, 4);

  const one = await getJson(base, '/api/deals/3');
  assert.equal(one.status, 200);
  assert.equal(one.body.deal.state, 'DELIVERED');
  assert.equal(one.body.deal.milestones[0].amount_wei, '800000000000000000');

  const missing = await getJson(base, '/api/deals/999');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'not_found');

  const open = await getJson(base, '/api/open');
  assert.equal(open.body.total, 1);
  assert.equal(open.body.deals[0].state, 'LISTED');
  assert.equal(open.body.deals[0].seller_assigned, false);
  assert.ok(open.body.deals[0].listing_deadline > Math.floor(Date.now() / 1000));
  assert.equal(open.body.deals[0].listing_expired, false);

  const mine = await getJson(base, `/api/users/${BUYER_A}/deals`);
  assert.equal(mine.body.total, 4);

  const seller = await getJson(base, `/api/sellers/${SELLER_A}`);
  assert.equal(seller.status, 200);
  // Two accepted milestones at 100% (0.5 GEN each), one judged
  // milestone at 75% of 0.6 GEN, one judged at 0% of 0.5 GEN.
  assert.equal(seller.body.completed, 4);
  assert.equal(seller.body.disputed, 2);
  assert.equal(seller.body.avg_seller_percent, 68);
  assert.equal(seller.body.weighted_avg_seller_percent, 69);
  assert.equal(seller.body.distinct_buyers, 2);
  assert.equal(seller.body.scored_amount_wei, '2100000000000000000');
  assert.equal(seller.body.accepted_count, 2);
  assert.equal(seller.body.judged_count, 2);
  assert.equal(seller.body.earned_wei, '1450000000000000000');

  const unknownSeller = await getJson(
    base,
    '/api/sellers/0x3333333333333333333333333333333333333333',
  );
  assert.equal(unknownSeller.body.completed, 0);
  assert.equal(unknownSeller.body.earned_wei, '0');

  const activity = await getJson(base, '/api/activity?limit=5');
  assert.equal(activity.body.activity.length, 5);
  assert.ok(activity.body.total >= 14);
  const forDeal = await getJson(base, '/api/activity?deal_id=0');
  assert.ok(forDeal.body.activity.every((entry) => entry.deal_id === 0));
});

test('validation errors are JSON with a stable shape', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  for (const path of [
    '/api/deals?state=NOPE',
    '/api/deals?limit=0',
    '/api/deals/-1',
    '/api/users/not-an-address/deals',
    '/api/sellers/0x1234',
    '/api/activity?deal_id=abc',
    '/api/nope',
  ]) {
    const result = await getJson(base, path);
    assert.ok(result.status === 400 || result.status === 404, `${path} -> ${result.status}`);
    assert.ok(result.body.error && result.body.error.message, path);
  }
});

test('webhook registration, signed delivery on state change, test ping, delete', async (t) => {
  const received = [];
  const receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        headers: req.headers,
        raw: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());
  const receiverUrl = `http://127.0.0.1:${receiver.address().port}/hook`;

  const { app, base } = await startApp();
  t.after(() => app.close());

  const created = await postJson(base, '/api/webhooks', {
    url: receiverUrl,
    events: ['deal.state_changed'],
    secret: 'test-secret-123456',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.secret, 'test-secret-123456');
  const webhookId = created.body.id;

  const listed = await getJson(base, '/api/webhooks');
  assert.equal(listed.body.webhooks.length, 1);
  assert.equal(listed.body.webhooks[0].secret, undefined);

  // Move the listed deal (id 1) to OPEN through the mock trigger.
  const simulated = await postJson(base, '/api/dev/simulate', { deal_id: 1 });
  assert.equal(simulated.status, 200);
  assert.equal(simulated.body.deal.state, 'OPEN');

  assert.equal(received.length, 1);
  const delivery = received[0];
  assert.equal(delivery.headers['x-agent-escrow-event'], 'deal.state_changed');
  const timestamp = delivery.headers['x-agent-escrow-timestamp'];
  assert.ok(Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) <= 5);
  assert.equal(
    delivery.headers['x-agent-escrow-signature'],
    signPayload('test-secret-123456', delivery.raw, Number(timestamp)),
  );
  // A receiver verifies HMAC-SHA256 over "<timestamp>.<body>" and
  // rejects a stale timestamp even with a valid signature.
  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', 'test-secret-123456')
      .update(`${timestamp}.${delivery.raw}`)
      .digest('hex');
  assert.equal(delivery.headers['x-agent-escrow-signature'], expected);
  assert.equal(
    verifyPayload('test-secret-123456', delivery.raw, timestamp, expected),
    true,
  );
  assert.equal(
    verifyPayload('test-secret-123456', delivery.raw, timestamp, expected, {
      nowSeconds: Number(timestamp) + 3600,
    }),
    false,
  );
  assert.equal(delivery.headers['x-agent-escrow-sequence'], '1');
  const payload = JSON.parse(delivery.raw);
  assert.equal(payload.sequence, 1);
  assert.equal(payload.event, 'deal.state_changed');
  assert.equal(payload.data.previous_state, 'LISTED');
  assert.equal(payload.data.state, 'OPEN');
  assert.equal(payload.data.deal.deal_id, 1);

  const deliveries = await getJson(base, `/api/webhooks/${webhookId}/deliveries`);
  assert.equal(deliveries.body.deliveries.length, 1);
  assert.equal(deliveries.body.deliveries[0].status, 'delivered');

  // Test ping queues like redeliver: 202 with the delivery id,
  // and the delivery itself lands asynchronously.
  const ping = await postJson(base, `/api/webhooks/${webhookId}/test`, {});
  assert.equal(ping.status, 202);
  assert.equal(ping.body.event, 'webhook.test');
  assert.equal(ping.body.sequence, 2);
  assert.ok(ping.body.delivery_id);
  for (let i = 0; i < 100 && received.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(received.length, 2);
  assert.equal(JSON.parse(received[1].raw).event, 'webhook.test');
  assert.equal(JSON.parse(received[1].raw).id, ping.body.delivery_id);

  const removed = await fetch(`${base}/api/webhooks/${webhookId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const afterDelete = await getJson(base, '/api/webhooks');
  assert.equal(afterDelete.body.webhooks.length, 0);
});

test('webhook registration rejects bad input and private targets by default', async (t) => {
  const { app, base } = await startApp({ webhookAllowPrivate: false });
  t.after(() => app.close());

  const cases = [
    [{}, /url is required/],
    [{ url: 'not a url' }, /valid URL/],
    [{ url: 'ftp://example.com/hook' }, /http/],
    [{ url: 'http://127.0.0.1:9999/hook' }, /private or loopback/],
    [{ url: 'http://169.254.169.254/latest/meta-data' }, /private or loopback/],
    [{ url: 'https://example.com/hook', events: ['deal.exploded'] }, /unknown event/],
    [{ url: 'https://example.com/hook', events: [] }, /non-empty/],
    [{ url: 'https://example.com/hook', address: 'nope' }, /address/],
    [{ url: 'https://example.com/hook', secret: 'short' }, /secret/],
    [{ url: 'https://example.com/hook', event: ['activity'] }, /unknown field/],
    [{ url: 'https://example.com/hook', addresses: [] }, /unknown field/],
  ];
  for (const [payload, pattern] of cases) {
    const result = await postJson(base, '/api/webhooks', payload);
    assert.equal(result.status, 400, JSON.stringify(payload));
    assert.match(result.body.error.message, pattern);
  }

  const ok = await postJson(base, '/api/webhooks', { url: 'https://example.com/hook' });
  assert.equal(ok.status, 201);
  assert.ok(ok.body.secret.length >= 32); // generated when not supplied
  assert.deepEqual(ok.body.events, [
    'deal.created',
    'deal.state_changed',
    'deal.updated',
  ]);
});

test('webhook api key is enforced when configured', async (t) => {
  const { app, base } = await startApp({ webhookApiKey: 'a-long-enough-key' });
  t.after(() => app.close());

  const denied = await postJson(base, '/api/webhooks', { url: 'https://example.com/hook' });
  assert.equal(denied.status, 401);
  const allowed = await postJson(
    base,
    '/api/webhooks',
    { url: 'https://example.com/hook' },
    { 'x-api-key': 'a-long-enough-key' },
  );
  assert.equal(allowed.status, 201);
  // Read-only deal endpoints stay public.
  const deals = await getJson(base, '/api/deals');
  assert.equal(deals.status, 200);
});

test('indexer diff: new deal and state change raise the right events', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const events = [];
  const original = app.dispatcher.enqueue.bind(app.dispatcher);
  app.dispatcher.enqueue = (event, data, options) => {
    events.push({ event, data });
    return original(event, data, options);
  };

  // Baseline sync already ran at startup: no events for seeded deals.
  await app.indexer.syncOnce();
  assert.equal(events.length, 0);

  // A buyer extension (extend_delivery_deadline) changes no state:
  // it must surface as deal.updated carrying the new extension
  // fields, plus an activity event whose action names it. There
  // is no per-action webhook whitelist to update -- `activity`
  // and `deal.updated` are the subscription events.
  const mockDeal = app.source.deals.find((d) => d.deal_id === 2);
  const mockMilestone = mockDeal.milestones[0];
  mockMilestone.delivery_extension_count += 1;
  mockMilestone.delivery_extended_seconds += 3 * 24 * 3600;
  mockMilestone.delivery_deadline += 3 * 24 * 3600;
  mockMilestone.deadlines.delivery_deadline = mockMilestone.delivery_deadline;
  mockDeal.delivery_deadline = mockMilestone.delivery_deadline;
  app.source.activity.push({
    seq: app.source.activity.length,
    ts: Math.floor(Date.now() / 1000),
    deal_id: 2,
    milestone_index: 0,
    action: 'delivery_deadline_extended',
    actor: mockDeal.buyer,
    detail: `extension_seconds=${3 * 24 * 3600} `
      + `delivery_deadline=${mockMilestone.delivery_deadline}`,
  });
  await app.indexer.syncOnce();
  const updates = events.filter((e) => e.event === 'deal.updated');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.state, 'OPEN');
  assert.equal(
    updates[0].data.deal.milestones[0].delivery_extension_count, 2,
  );
  assert.equal(
    updates[0].data.deal.milestones[0].delivery_extended_seconds,
    4 * 24 * 3600,
  );
  const extensionEvents = events.filter(
    (e) => e.event === 'activity'
      && e.data.activity.action === 'delivery_deadline_extended',
  );
  assert.equal(extensionEvents.length, 1);
  const filtered = await getJson(
    base, '/api/activity?action=delivery_deadline_extended',
  );
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.total, 2); // seeded one + this one
  assert.ok(filtered.body.activity.every(
    (entry) => entry.action === 'delivery_deadline_extended',
  ));
  events.length = 0;

  app.source.simulate(2); // OPEN -> DELIVERED
  await app.indexer.syncOnce();
  const stateChanges = events.filter((e) => e.event === 'deal.state_changed');
  assert.equal(stateChanges.length, 1);
  assert.equal(stateChanges[0].data.previous_state, 'OPEN');
  assert.equal(stateChanges[0].data.state, 'DELIVERED');
  assert.ok(events.some((e) => e.event === 'activity'));

  const deal = await getJson(base, '/api/deals/2');
  assert.equal(deal.body.deal.state, 'DELIVERED');
});

test('normalizeDeal keeps wei amounts exact as strings', () => {
  const deal = normalizeDeal({
    deal_id: 7,
    buyer: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    seller: '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    seller_assigned: true,
    amount_wei: 1e18, // already lossy as a JSON number
    total_amount_wei: '1234567890123456789',
    state: 'open',
    milestones: [{ index: 0, amount_wei: '1234567890123456789', state: 'OPEN' }],
  });
  assert.equal(deal.amount_wei, '1234567890123456789');
  assert.equal(deal.state, 'OPEN');
  assert.equal(deal.buyer, '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
});

test('sellerStats: delivery timeout scores 0%, review timeout is not disputed', () => {
  const store = new Store(':memory:');
  const deal = (dealId, state, milestones) =>
    normalizeDeal({
      deal_id: dealId,
      buyer: BUYER_A,
      seller: SELLER_A,
      seller_assigned: true,
      state,
      total_amount_wei: '1000000000000000000',
      milestones,
    });
  const milestone = (state, extra = {}) =>
    Object.assign(
      { index: 0, amount_wei: '1000000000000000000', state, seller_percent: 0, disputed: false },
      extra,
    );
  // Accepted at 100%.
  store.upsertDeal(deal(0, 'RELEASED', [milestone('RELEASED', { seller_percent: 100 })]), 1);
  // Missed delivery deadline: milestones close CANCELLED and the
  // contract records one 0% result, keyed by timeout_refunded.
  store.upsertDeal(deal(1, 'CANCELLED', [milestone('CANCELLED'), milestone('CANCELLED')]), 1);
  store.insertActivity([
    { seq: 0, ts: 1, deal_id: 1, milestone_index: -1, action: 'timeout_refunded', actor: BUYER_A, detail: '' },
  ]);
  // Buyer cancellation: also CANCELLED, but records nothing.
  store.upsertDeal(deal(2, 'CANCELLED', [milestone('CANCELLED')]), 1);
  store.insertActivity([
    { seq: 1, ts: 1, deal_id: 2, milestone_index: -1, action: 'deal_cancelled', actor: BUYER_A, detail: '' },
  ]);
  // Review-window timeout adjudication: the milestone is disputed
  // (dispute_source review_timeout) and settles at 50%, but the
  // buyer never disputed, so ever_disputed stays false and the
  // result does not count in the seller's disputed total. At
  // exactly 50% it is still a successful result.
  store.upsertDeal(
    deal(3, 'SETTLED', [milestone('SETTLED', {
      seller_percent: 50,
      disputed: true,
      ever_disputed: false,
      dispute_source: 'review_timeout',
      outcome: 'judged',
    })]),
    1,
  );
  const stats = store.sellerStats(SELLER_A.toUpperCase().replace('0X', '0x'));
  assert.equal(stats.completed, 2); // timeout is recorded, not completed
  assert.equal(stats.recorded_count, 3);
  assert.equal(stats.disputed, 0);
  assert.equal(stats.successful_count, 2);
  assert.equal(stats.successful_scored_amount_wei, '1500000000000000000');
  assert.equal(stats.avg_seller_percent, 50);
  assert.equal(stats.earned_wei, '1500000000000000000');
  store.close();
});

test('validateWebhookUrl accepts public https and rejects credentials', () => {
  assert.equal(validateWebhookUrl('https://example.com/hook', false).ok, true);
  assert.equal(validateWebhookUrl('https://user:pass@example.com/hook', false).ok, false);
  assert.equal(validateWebhookUrl('http://[::1]/hook', false).ok, false);
  assert.equal(validateWebhookUrl('http://localhost:8787/hook', true).ok, true);
});

test('normalize: listing expiry fields and stats counters, legacy payloads', () => {
  const base = {
    deal_id: 7,
    buyer: BUYER_A,
    seller: '0x0000000000000000000000000000000000000000',
    seller_assigned: false,
    state: 'LISTED',
    total_amount_wei: '1000',
    milestones: [],
  };
  // Current contract payload.
  const current = normalizeDeal(
    Object.assign({}, base, { listing_deadline: 1893456000, listing_expired: true }),
  );
  assert.equal(current.listing_deadline, 1893456000);
  assert.equal(current.listing_expired, true);
  // Older deployment without the fields: no deadline, not expired.
  const legacy = normalizeDeal(base);
  assert.equal(legacy.listing_deadline, 0);
  assert.equal(legacy.listing_expired, false);

  const stats = normalizeStats(
    { deal_count: 3, open_count: 2, settled_count: 1, listed_count: 1, cancelled_count: 0 },
    null,
  );
  assert.equal(stats.listed_count, 1);
  assert.equal(stats.cancelled_count, 0);
  const split = normalizeStats(
    {
      deal_count: 1,
      total_released_wei: '1400',
      total_paid_to_sellers_wei: '500',
      total_refunded_to_buyers_wei: '900',
      interface_version: 2,
    },
    null,
  );
  assert.equal(split.total_paid_to_sellers_wei, '500');
  assert.equal(split.total_refunded_to_buyers_wei, '900');
  assert.equal(split.interface_version, 2);
  const legacyStats = normalizeStats({ deal_count: 3, open_count: 2 }, null);
  assert.equal(legacyStats.listed_count, 0);
  assert.equal(legacyStats.cancelled_count, 0);
  assert.equal(legacyStats.pending_seller_accept_count, 0);
  assert.equal(legacyStats.paused_count, 0);
  assert.equal(legacyStats.min_escrow_amount_wei, '0');
  assert.equal(legacyStats.total_paid_to_sellers_wei, '0');
  assert.equal(legacyStats.interface_version, 0);
  // New-state fields default cleanly on legacy payloads.
  assert.equal(legacy.seller_accepted, false);
  assert.equal(legacy.paused, false);
  assert.equal(legacy.min_completed, 0);
});

test('open board excludes listings past their deadline', () => {
  const store = new Store(':memory:');
  const now = Math.floor(Date.now() / 1000);
  const mk = (id, deadline) => normalizeDeal({
    deal_id: id,
    buyer: BUYER_A,
    seller: '0x0000000000000000000000000000000000000000',
    seller_assigned: false,
    state: 'LISTED',
    title: 'Job ' + id,
    total_amount_wei: '1000',
    listing_deadline: deadline,
    milestones: [],
  });
  store.upsertDeal(mk(0, now - 60), now); // expired
  store.upsertDeal(mk(1, now + 3600), now); // live
  store.upsertDeal(mk(2, 0), now); // legacy, no deadline
  const open = store.listDeals({ openOnly: true });
  assert.equal(open.total, 2);
  assert.deepEqual(open.deals.map((d) => d.deal_id), [2, 1]);
  // The expired listing is still reachable by state filter.
  assert.equal(store.listDeals({ state: 'LISTED' }).total, 3);
  store.close();
});

test('config fails fast on invalid explicit values', () => {
  const saved = { ...process.env };
  try {
    process.env.DATA_SOURCE = 'chian';
    assert.throws(() => loadConfig(), /DATA_SOURCE must be/);
    delete process.env.DATA_SOURCE;
    process.env.CONTRACT_ADDRESS = '0x1234';
    assert.throws(() => loadConfig(), /CONTRACT_ADDRESS must be/);
    delete process.env.CONTRACT_ADDRESS;
    process.env.RPC_URL = 'ftp://example.com';
    assert.throws(() => loadConfig(), /RPC_URL must start/);
    delete process.env.RPC_URL;
    process.env.POLL_INTERVAL_MS = '15s';
    assert.throws(() => loadConfig(), /POLL_INTERVAL_MS must be an integer/);
  } finally {
    process.env = saved;
  }
});

test('validateWebhookUrl rejects mapped/localhost loopback spellings', () => {
  for (const url of [
    'http://[::ffff:127.0.0.1]/hook',
    'http://[::ffff:7f00:1]/hook',
    'http://localhost./hook',
    'http://foo.localhost/hook',
    'http://[::ffff:a9fe:a9fe]/hook', // 169.254.169.254
  ]) {
    assert.equal(validateWebhookUrl(url, false).ok, false, url);
  }
  assert.equal(validateWebhookUrl('https://example.com/hook', false).ok, true);
});

test('first deal after an empty-contract baseline still raises deal.created', async (t) => {
  const { Indexer } = require('../src/indexer');
  const store = new Store(':memory:');
  t.after(() => store.close());
  const events = [];
  const dispatcher = { dispatch: (event, data) => events.push({ event, data }) };
  const config = loadConfig({ dataSource: 'mock', dbPath: ':memory:' });
  let snapshot = { stats: { deal_count: 0 }, deals: [], activity: [] };
  const source = { kind: 'mock', fetchSnapshot: async () => snapshot };
  const indexer = new Indexer({
    source, store, dispatcher, config,
    logger: { log() {}, warn() {}, error() {} },
  });
  const first = await indexer.syncOnce();
  assert.equal(first.baseline, true);
  snapshot = {
    stats: { deal_count: 1 },
    deals: [{
      deal_id: 0, buyer: BUYER_A, seller: SELLER_A, seller_assigned: true,
      state: 'OPEN', total_amount_wei: '1000', milestones: [],
    }],
    activity: [],
  };
  const second = await indexer.syncOnce();
  assert.equal(second.baseline, false);
  assert.deepEqual(events.map((e) => e.event), ['deal.created']);
});

test('webhook id routes require auth before revealing existence; deliveries paginate', async (t) => {
  const { app, base } = await startApp({ webhookApiKey: 'a-long-enough-key' });
  t.after(() => app.close());
  const probe = await getJson(base, '/api/webhooks/does-not-exist/deliveries');
  assert.equal(probe.status, 401);
  const created = await postJson(
    base, '/api/webhooks', { url: 'https://example.com/hook' },
    { 'x-api-key': 'a-long-enough-key' },
  );
  assert.equal(created.status, 201);
  const page = await fetch(
    `${base}/api/webhooks/${created.body.id}/deliveries?limit=1&offset=0`,
    { headers: { 'x-api-key': 'a-long-enough-key' } },
  );
  const body = await page.json();
  assert.equal(page.status, 200);
  assert.equal(body.total, 0);
  assert.equal(body.limit, 1);
  assert.equal(body.offset, 0);
  const strict = await getJson(base, '/api/deals?limit=1e2');
  assert.equal(strict.status, 400);
  const wrongMethod = await fetch(`${base}/api/deals`, { method: 'PUT' });
  assert.equal(wrongMethod.status, 405);
});

test('chain source: legacy activity fallback is cached, timeouts do not downgrade', async () => {
  const { ChainSource } = require('../src/chain');
  const config = loadConfig({ dataSource: 'chain', rpcTimeoutMs: 1000 });
  const src = new ChainSource(config);
  const calls = [];
  src.client = {
    readContract: async ({ functionName }) => {
      calls.push(functionName);
      if (functionName === 'get_activity_page') {
        throw new Error('Missing or invalid parameters. Details: execution failed');
      }
      return JSON.stringify([{ seq: 0, ts: 1, deal_id: 0, action: 'deal_created' }]);
    },
  };
  await src.fetchActivity();
  await src.fetchActivity();
  assert.deepEqual(calls, ['get_activity_count', 'get_activity_page', 'get_activity', 'get_activity']);

  const slow = new ChainSource(loadConfig({ dataSource: 'chain', rpcTimeoutMs: 1000 }));
  slow.config.rpcTimeoutMs = 20;
  slow.client = { readContract: () => new Promise(() => {}) };
  await assert.rejects(() => slow.fetchActivity(), /timed out/);
  assert.equal(slow.legacyActivity, false);
});
