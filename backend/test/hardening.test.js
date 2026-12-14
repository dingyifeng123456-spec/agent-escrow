'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { Indexer, validateSnapshot } = require('../src/indexer');
const { ChainSource } = require('../src/chain');
const {
  WebhookDispatcher,
  validateWebhookUrl,
  isBlockedIp,
  resolveAndValidate,
  postWebhook,
} = require('../src/webhooks');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const ZERO = '0x0000000000000000000000000000000000000000';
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
  return fetch(base + path, {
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

function snapshot(deals, activity = []) {
  return { stats: { deal_count: deals.length }, deals, activity };
}

function makeIndexer(store, source, cfg = config(), dispatcher) {
  return new Indexer({
    source,
    store,
    dispatcher: dispatcher || { enqueue: () => [], kick() {} },
    config: cfg,
    logger: silent,
  });
}

test('config defaults are loopback, no CORS, https webhooks', () => {
  const cfg = loadConfig();
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.corsOrigin, '');
  assert.equal(cfg.webhookRequireHttps, true);
  assert.equal(cfg.webhookAllowPrivate, false);
});

test('non-loopback bind requires an API key', () => {
  assert.throws(() => loadConfig({ host: '0.0.0.0' }), /not loopback/);
  assert.throws(() => loadConfig({ host: '192.168.1.10' }), /WEBHOOK_API_KEY/);
  assert.equal(
    loadConfig({ host: '0.0.0.0', webhookApiKey: 'a-long-enough-key' }).host,
    '0.0.0.0',
  );
  assert.equal(loadConfig({ host: '::1' }).host, '::1');
});

test('production invariants cannot be configured away', () => {
  assert.throws(
    () => loadConfig({ production: true, dataSource: 'chain', webhookAllowPrivate: true }),
    /WEBHOOK_ALLOW_PRIVATE/,
  );
  assert.throws(
    () => loadConfig({ production: true, dataSource: 'chain', allowInsecurePublic: true }),
    /ALLOW_INSECURE_PUBLIC/,
  );
  assert.throws(
    () => loadConfig({ production: true, dataSource: 'chain', webhookApiKey: 'short' }),
    /at least 16/,
  );
  const cfg = loadConfig({
    production: true,
    dataSource: 'chain',
    webhookRequireHttps: false,
    webhookApiKey: 'a-long-enough-key',
  });
  assert.equal(cfg.webhookRequireHttps, true);
});

test('SSRF: reserved and translation ranges are blocked as literals', () => {
  const blocked = [
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://172.16.0.5/hook',
    'https://192.168.1.5/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.5/hook',
    'https://198.18.0.5/hook',
    'https://198.51.100.5/hook',
    'https://224.0.0.1/hook',
    'https://255.255.255.255/hook',
    'https://0.0.0.0/hook',
    'https://instance-data/hook',
    'https://metadata.google.internal/hook',
    'https://foo.internal/hook',
    'https://[::1]/hook',
    'https://[fe80::1]/hook',
    'https://[fd00::1]/hook',
    'https://[ff02::1]/hook',
    'https://[64:ff9b::a9fe:a9fe]/hook',
    'https://[64:ff9b:1::1]/hook',
    'https://[2002:7f00:1::1]/hook',
    'https://[2001:db8::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
  ];
  for (const url of blocked) {
    assert.equal(validateWebhookUrl(url, false).ok, false, url);
  }
  assert.equal(validateWebhookUrl('https://hooks.example.com/hook', false).ok, true);
  assert.equal(validateWebhookUrl('https://[2606:4700:4700::1111]/hook', false).ok, true);
  assert.equal(isBlockedIp('8.8.8.8'), false);
  assert.equal(isBlockedIp('2001:4860:4860::8888'), false);
});

test('SSRF: public receivers must be https on an allowed port', () => {
  const http = validateWebhookUrl('http://hooks.example.com/hook', false);
  assert.equal(http.ok, false);
  assert.match(http.message, /https/);
  assert.equal(validateWebhookUrl('https://hooks.example.com:22/hook', false).ok, false);
  assert.equal(validateWebhookUrl('https://hooks.example.com:8443/hook', false).ok, true);
  // Local development opt-in still allows a loopback http receiver.
  assert.equal(validateWebhookUrl('http://127.0.0.1:9999/hook', true).ok, true);
});

test('SSRF: DNS answers are validated before delivery', async () => {
  await assert.rejects(
    () =>
      resolveAndValidate('hooks.example.com', {
        lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    /private or reserved/,
  );
  // One private answer among public ones still refuses the name.
  await assert.rejects(
    () =>
      resolveAndValidate('hooks.example.com', {
        lookupImpl: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ],
      }),
    /private or reserved/,
  );
  const ok = await resolveAndValidate('hooks.example.com', {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(ok[0].address, '93.184.216.34');
});

test('SSRF: a rebinding name is caught at connect time', async () => {
  // First answer public (the dispatcher's pre-check), second
  // private (the pinned connect lookup) must block the delivery.
  const sequence = [
    [{ address: '93.184.216.34', family: 4 }],
    [{ address: '127.0.0.1', family: 4 }],
  ];
  const lookupImpl = async () => sequence.shift();
  await resolveAndValidate('hooks.example.com', { lookupImpl });
  await assert.rejects(
    () =>
      postWebhook('https://hooks.example.com/hook', {
        headers: {},
        body: '{}',
        timeoutMs: 1000,
        allowPrivate: false,
        lookupImpl,
        signal: AbortSignal.timeout(2000),
      }),
    /private or reserved/,
  );
});

function dispatcherSetup(deps, cfgOverrides = {}) {
  const store = new Store(':memory:');
  const cfg = config(Object.assign({ webhookAllowPrivate: false }, cfgOverrides));
  const dispatcher = new WebhookDispatcher(store, cfg, { logger: silent, ...deps });
  const webhook = store.createWebhook({
    id: 'wh-1',
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  return { store, cfg, dispatcher, webhook };
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const okResponse = { status: 200, headers: { get: () => null }, body: null };

test('delivery to a name resolving private never reaches the receiver', async (t) => {
  let fetched = 0;
  const { store, dispatcher, webhook } = dispatcherSetup({
    lookupImpl: async () => [{ address: '10.0.0.5', family: 4 }],
    fetchImpl: async () => {
      fetched += 1;
      return okResponse;
    },
  });
  t.after(() => store.close());
  const record = await dispatcher.deliver(webhook, 'webhook.test', {});
  assert.equal(fetched, 0);
  assert.equal(record.status, 'failed');
  assert.equal(record.attempts, 1); // SSRF blocks are not retried
  assert.match(record.last_error, /private or reserved/);
});

test('delivery carries sequence and timestamped signature headers', async (t) => {
  const seen = [];
  const { store, dispatcher, webhook } = dispatcherSetup({
    lookupImpl: publicLookup,
    fetchImpl: async (url, init) => {
      seen.push(init);
      return okResponse;
    },
  });
  t.after(() => store.close());
  await dispatcher.deliver(webhook, 'webhook.test', { n: 1 });
  await dispatcher.deliver(webhook, 'webhook.test', { n: 2 });
  assert.equal(seen[0].headers['x-agent-escrow-sequence'], '1');
  assert.equal(seen[1].headers['x-agent-escrow-sequence'], '2');
  assert.ok(Number(seen[0].headers['x-agent-escrow-timestamp']) > 0);
  assert.equal(JSON.parse(seen[1].body).sequence, 2);
  const { deliveries } = store.listDeliveries(webhook.id);
  assert.deepEqual(deliveries.map((d) => d.seq), [2, 1]);
});

test('delivery concurrency is bounded by the semaphore', async (t) => {
  let active = 0;
  let maxActive = 0;
  const { store, dispatcher, webhook } = dispatcherSetup(
    {
      lookupImpl: publicLookup,
      fetchImpl: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return okResponse;
      },
    },
    { webhookConcurrency: 2 },
  );
  t.after(() => store.close());
  const records = [];
  for (let i = 0; i < 6; i += 1) {
    records.push(dispatcher.enqueue('webhook.test', { i })[0]);
  }
  await dispatcher.drain(5000);
  assert.ok(maxActive <= 2, `maxActive=${maxActive}`);
  assert.deepEqual(records.map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
  assert.ok(records.every((r) => store.getDelivery(r.id).status === 'delivered'));
});

test('one failing receiver does not affect other deliveries', async (t) => {
  const { store, dispatcher, webhook } = dispatcherSetup({
    lookupImpl: publicLookup,
    fetchImpl: async (url) => {
      if (url.includes('hooks.example.com')) throw new Error('connection reset');
      return okResponse;
    },
  }, { webhookMaxAttempts: 1 });
  t.after(() => store.close());
  const other = store.createWebhook({
    id: 'wh-2',
    url: 'https://other.example.com/hook',
    secret: 'test-secret-456789',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const results = await dispatcher.dispatch('webhook.test', {});
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.status === 'fulfilled'));
  assert.equal(store.listDeliveries(webhook.id).deliveries[0].status, 'failed');
  assert.equal(store.listDeliveries(other.id).deliveries[0].status, 'delivered');
});

test('outbox rows survive a restart and are recovered', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({ webhookAllowPrivate: false });
  const webhook = store.createWebhook({
    id: 'wh-1',
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  // First process queues but never sends (crash before kick).
  const first = new WebhookDispatcher(store, cfg, { logger: silent });
  const [queued] = first.enqueue('deal.created', { deal: deal(0) }, { kick: false });
  assert.equal(store.getDelivery(queued.id).status, 'pending');
  // A second row was mid-attempt when the process died.
  const [interrupted] = first.enqueue('deal.updated', { deal: deal(0) }, { kick: false });
  const row = store.getDelivery(interrupted.id);
  row.status = 'delivering';
  row.attempts = 1;
  store.recordDelivery(row);

  let delivered = 0;
  const second = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => {
      delivered += 1;
      return okResponse;
    },
  });
  assert.equal(second.recover(), 2);
  await second.drain(5000);
  assert.equal(delivered, 2);
  assert.equal(store.getDelivery(queued.id).status, 'delivered');
  assert.equal(store.getDelivery(interrupted.id).status, 'delivered');
  assert.equal(webhook.id, 'wh-1');
});

test('shutdown deadline leaves undelivered rows pending for recovery', async (t) => {
  const { store, dispatcher, webhook } = dispatcherSetup({
    lookupImpl: publicLookup,
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      }),
  });
  t.after(() => store.close());
  const [record] = dispatcher.enqueue('webhook.test', {});
  const started = Date.now();
  const finished = await dispatcher.stop(50);
  assert.equal(finished, false);
  assert.ok(Date.now() - started < 3000, 'stop respected its deadline');
  assert.equal(store.getDelivery(record.id).status, 'pending');

  dispatcher.fetchImpl = async () => okResponse;
  assert.equal(dispatcher.recover(), 1);
  await dispatcher.drain(5000);
  assert.equal(store.getDelivery(record.id).status, 'delivered');
  assert.equal(webhook.id, 'wh-1');
});

test('snapshot integrity: truncated snapshots are rejected, poison records skipped', () => {
  // Structural damage still fails the whole poll: a truncated
  // sweep would make the diff treat missing deals as deletions.
  assert.throws(
    () => validateSnapshot({ stats: { deal_count: 2 }, deals: [deal(0)], activity: [] }),
    /deal_count is 2/,
  );
  assert.throws(
    () => validateSnapshot({ stats: { deal_count: 'x' }, deals: [], activity: [] }),
    /not a count/,
  );
  // Individual poison records are skipped and counted instead of
  // freezing the cache: they will be invalid on every poll.
  const duplicate = validateSnapshot(snapshot([deal(0), deal(0)]));
  assert.equal(duplicate.deals.length, 1);
  assert.equal(duplicate.skipped.deals.length, 1);
  assert.match(duplicate.skipped.deals[0].reason, /duplicate/);

  const badSum = validateSnapshot(
    snapshot([deal(0, 'OPEN', { total_amount_wei: '999' }), deal(1)]),
  );
  assert.deepEqual(badSum.deals.map((d) => d.deal_id), [1]);
  assert.match(badSum.skipped.deals[0].reason, /milestone amounts sum/);

  const orphanActivity = validateSnapshot(
    snapshot([deal(0)], [
      { seq: 0, ts: 1, deal_id: 7, milestone_index: -1, action: 'x', actor: BUYER, detail: '' },
    ]),
  );
  assert.equal(orphanActivity.activity.length, 0);
  assert.equal(orphanActivity.skipped.activity.length, 1);

  const bogusState = validateSnapshot(snapshot([deal(0, 'BOGUS')]));
  assert.equal(bogusState.deals.length, 0);
  assert.match(bogusState.skipped.deals[0].reason, /unknown state/);

  const zeroSeller = validateSnapshot(snapshot([deal(0, 'OPEN', { seller: ZERO })]));
  assert.equal(zeroSeller.deals.length, 0);
  assert.match(zeroSeller.skipped.deals[0].reason, /zero address/);
});

test('a failed integrity check keeps the last good cache', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = snapshot([deal(0), deal(1)]);
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = makeIndexer(store, source);
  assert.equal((await indexer.syncOnce()).ok, true);
  current = { stats: { deal_count: 2 }, deals: [deal(0)], activity: [] };
  const failed = await indexer.syncOnce();
  assert.equal(failed.ok, false);
  assert.equal(store.dealCount(), 2);
});

test('ghost deals and their activity are deleted from a complete snapshot', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = snapshot(
    [deal(0), deal(1)],
    [
      { seq: 0, ts: 1, deal_id: 1, milestone_index: -1, action: 'deal_created', actor: BUYER, detail: '' },
      { seq: 1, ts: 1, deal_id: 0, milestone_index: -1, action: 'deal_created', actor: BUYER, detail: '' },
    ],
  );
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = makeIndexer(store, source);
  await indexer.syncOnce();
  current = snapshot(
    [deal(0)],
    [{ seq: 1, ts: 1, deal_id: 0, milestone_index: -1, action: 'deal_created', actor: BUYER, detail: '' }],
  );
  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.equal(result.removed_deals, 1);
  assert.equal(store.getDeal(1), null);
  assert.equal(store.listActivity({ dealId: 1 }).total, 0);
});

test('changing source, chain or contract clears the cache', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let current = snapshot([deal(0), deal(1)]);
  const mock = { kind: 'mock', fetchSnapshot: async () => current };
  await makeIndexer(store, mock).syncOnce();
  assert.equal(store.dealCount(), 2);

  // Same contract, different source kind: mock deals must not be
  // served as chain deals.
  current = snapshot([deal(0)]);
  const chain = { kind: 'chain', fetchSnapshot: async () => current };
  const afterSource = await makeIndexer(store, chain).syncOnce();
  assert.equal(afterSource.baseline, true);
  assert.equal(store.dealCount(), 1);
  assert.equal(store.getMeta('cache_identity'), `chain:61997:${config().contractAddress.toLowerCase()}`);

  // Same source, different chain id.
  current = snapshot([]);
  const otherChain = await makeIndexer(
    store,
    chain,
    config({ chainId: 1 }),
  ).syncOnce();
  assert.equal(otherChain.baseline, true);
  assert.equal(store.dealCount(), 0);

  // Same source and chain, different contract.
  current = snapshot([deal(0)]);
  await makeIndexer(store, chain, config({ chainId: 1 })).syncOnce();
  current = snapshot([]);
  const otherContract = await makeIndexer(
    store,
    chain,
    config({ chainId: 1, contractAddress: '0x1111111111111111111111111111111111111111' }),
  ).syncOnce();
  assert.equal(otherContract.baseline, true);
  assert.equal(store.dealCount(), 0);
});

test('outbox rows commit or roll back with the snapshot diff', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({ webhookAllowPrivate: false });
  store.createWebhook({
    id: 'wh-1',
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events: ['deal.state_changed'],
    address: null,
    createdAt: 1,
  });
  const dispatcher = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => okResponse,
  });
  let current = snapshot([deal(0, 'OPEN')]);
  const source = { kind: 'mock', fetchSnapshot: async () => current };
  const indexer = makeIndexer(store, source, cfg, dispatcher);
  await indexer.syncOnce(); // baseline

  current = snapshot([deal(0, 'DELIVERED')]);
  const original = store.recordDelivery.bind(store);
  store.recordDelivery = () => {
    throw new Error('disk full');
  };
  const failed = await indexer.syncOnce();
  assert.equal(failed.ok, false);
  // The whole diff rolled back: cache still shows the old state
  // and no delivery row exists.
  assert.equal(store.getDeal(0).state, 'OPEN');
  assert.equal(store.pendingDeliveries().length, 0);

  store.recordDelivery = original;
  const ok = await indexer.syncOnce();
  assert.equal(ok.ok, true);
  assert.equal(ok.queued_deliveries, 1);
  await dispatcher.drain(5000);
  assert.equal(store.listDeliveries('wh-1').deliveries[0].status, 'delivered');
});

test('chain snapshot refuses a short deal sweep', async () => {
  const src = new ChainSource(config({ dataSource: 'chain' }));
  src.client = {
    readContract: async ({ functionName }) => {
      if (functionName === 'get_stats') return JSON.stringify({ deal_count: 2 });
      if (functionName === 'get_deals') return JSON.stringify([deal(0)]);
      return JSON.stringify([]);
    },
  };
  await assert.rejects(() => src.fetchSnapshot(), /incomplete snapshot/);
});

test('subscription cap, zero-address filter and content-type are enforced', async (t) => {
  const { app, base } = await startApp({ maxWebhooks: 1 });
  t.after(() => app.close());

  const zero = await postJson(base, '/api/webhooks', {
    url: 'https://hooks.example.com/hook',
    address: ZERO,
  });
  assert.equal(zero.status, 400);
  assert.match((await zero.json()).error.message, /zero address/);

  const first = await postJson(base, '/api/webhooks', {
    url: 'https://hooks.example.com/hook',
  });
  assert.equal(first.status, 201);
  const second = await postJson(base, '/api/webhooks', {
    url: 'https://other.example.com/hook',
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error.code, 'subscription_limit');

  const wrongType = await fetch(`${base}/api/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ url: 'https://hooks.example.com/hook' }),
  });
  assert.equal(wrongType.status, 415);

  const zeroUser = await fetch(`${base}/api/users/${ZERO}/deals`);
  assert.equal(zeroUser.status, 400);
});

test('CORS is off by default and echoes only allowlisted origins', async (t) => {
  const plain = await startApp();
  t.after(() => plain.app.close());
  const noCors = await fetch(`${plain.base}/api/deals`, {
    headers: { origin: 'https://frontend.example.com' },
  });
  assert.equal(noCors.headers.get('access-control-allow-origin'), null);

  const allowed = await startApp({ corsOrigin: 'https://frontend.example.com' });
  t.after(() => allowed.app.close());
  const yes = await fetch(`${allowed.base}/api/deals`, {
    headers: { origin: 'https://frontend.example.com' },
  });
  assert.equal(
    yes.headers.get('access-control-allow-origin'),
    'https://frontend.example.com',
  );
  const no = await fetch(`${allowed.base}/api/deals`, {
    headers: { origin: 'https://evil.example.com' },
  });
  assert.equal(no.headers.get('access-control-allow-origin'), null);
});

test('rate limiter returns 429 with retry-after; health has its own bucket', async (t) => {
  const { app, base } = await startApp({
    rateLimitCapacity: 3,
    rateLimitRefillPerSecond: 1,
  });
  t.after(() => app.close());
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await fetch(`${base}/api/deals`)).status, 200);
  }
  const limited = await fetch(`${base}/api/deals`);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal((await limited.json()).error.code, 'rate_limited');
  assert.equal((await fetch(`${base}/health`)).status, 200);
});
