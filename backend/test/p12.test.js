'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { loadConfig, isTrustedProxyPeer } = require('../src/config');
const { createApp, resolveSource } = require('../src/app');
const { Store } = require('../src/db');
const { ChainSource, isGenlayerJsMissing } = require('../src/chain');
const { clientKeyFor } = require('../src/server');
const { WebhookDispatcher, retryDelayMs } = require('../src/webhooks');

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

function withEnv(values, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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
// TRUST_PROXY: forwarded headers only from loopback/trusted peers
// ------------------------------------------------------------------

test('TRUST_PROXY on a routable bind requires named trusted proxies', () => {
  // The forgery shape: directly exposed, header believed from
  // anyone. Refused at startup, in and out of production.
  assert.throws(
    () => loadConfig({
      host: '0.0.0.0', trustProxy: true, webhookApiKey: 'a-long-enough-key',
    }),
    /TRUST_PROXY=1 requires a loopback HOST or TRUSTED_PROXIES/,
  );
  // Loopback bind: the proxy is on this host.
  assert.equal(loadConfig({ host: '127.0.0.1', trustProxy: true }).trustProxy, true);
  // Routable bind with the proxy named: allowed, and the list
  // is normalised from either spelling.
  const named = loadConfig({
    host: '0.0.0.0',
    trustProxy: true,
    trustedProxies: '192.0.2.1, 198.51.100.0/24',
    webhookApiKey: 'a-long-enough-key',
  });
  assert.deepEqual(named.trustedProxies, ['192.0.2.1', '198.51.100.0/24']);
  assert.deepEqual(
    loadConfig({
      host: '0.0.0.0',
      trustProxy: true,
      trustedProxies: ['2001:db8::/32'],
      webhookApiKey: 'a-long-enough-key',
    }).trustedProxies,
    ['2001:db8::/32'],
  );
  // A trusted list without TRUST_PROXY is a silent no-op.
  assert.throws(
    () => loadConfig({ trustedProxies: ['192.0.2.1'] }),
    /TRUSTED_PROXIES requires TRUST_PROXY=1/,
  );
  // Trust-everyone ranges and non-IP entries are refused.
  assert.throws(
    () => loadConfig({ trustProxy: true, trustedProxies: ['0.0.0.0/0'] }),
    /invalid prefix/,
  );
  assert.throws(
    () => loadConfig({ trustProxy: true, trustedProxies: ['proxy.example.com'] }),
    /must be an IP address or CIDR/,
  );
  withEnv(
    { HOST: '0.0.0.0', TRUST_PROXY: '1', TRUSTED_PROXIES: undefined,
      WEBHOOK_API_KEY: 'a-long-enough-key' },
    () => {
      assert.throws(() => loadConfig(), /TRUSTED_PROXIES/);
      process.env.TRUSTED_PROXIES = '192.0.2.1';
      assert.deepEqual(loadConfig().trustedProxies, ['192.0.2.1']);
    },
  );
});

test('forwarded header is ignored from an untrusted peer', () => {
  const req = (peer, forwarded) => ({
    socket: { remoteAddress: peer },
    headers: { 'x-forwarded-for': forwarded },
  });
  const cfg = { trustProxy: true, trustedProxies: ['192.0.2.0/24'] };
  // Directly exposed client forging the header: keyed on its
  // own address, however the header rotates.
  assert.equal(clientKeyFor(req('203.0.113.7', '198.51.100.1'), cfg), '203.0.113.7');
  assert.equal(clientKeyFor(req('203.0.113.7', '198.51.100.2'), cfg), '203.0.113.7');
  // Named proxy and loopback proxy: last hop is the client.
  assert.equal(
    clientKeyFor(req('192.0.2.9', '198.51.100.1, 203.0.113.7'), cfg),
    '203.0.113.7',
  );
  assert.equal(clientKeyFor(req('127.0.0.1', '203.0.113.7'), cfg), '203.0.113.7');
  assert.equal(clientKeyFor(req('::ffff:127.0.0.1', '203.0.113.7'), cfg), '203.0.113.7');
  assert.equal(clientKeyFor(req('::1', '203.0.113.7'), cfg), '203.0.113.7');
  // Without TRUST_PROXY even a loopback peer cannot forward.
  assert.equal(
    clientKeyFor(req('127.0.0.1', '203.0.113.7'), { trustProxy: false }),
    '127.0.0.1',
  );
  assert.equal(isTrustedProxyPeer('2001:db8::5', ['2001:db8::/32']), true);
  assert.equal(isTrustedProxyPeer('2001:db9::5', ['2001:db8::/32']), false);
  assert.equal(isTrustedProxyPeer('::ffff:192.0.2.9', ['192.0.2.0/24']), true);
});

// ------------------------------------------------------------------
// NODE_ENV whitelist and cross-field config validation
// ------------------------------------------------------------------

test('NODE_ENV typo fails fast instead of reading as non-production', () => {
  for (const typo of ['prodution', 'prod', 'Productionn', 'staging']) {
    withEnv({ NODE_ENV: typo }, () => {
      assert.throws(() => loadConfig(), /NODE_ENV must be development, test or production/);
    });
  }
  for (const known of [undefined, '', 'development', 'test']) {
    withEnv({ NODE_ENV: known }, () => {
      assert.equal(loadConfig().production, false);
    });
  }
  withEnv(
    {
      NODE_ENV: 'production',
      DATA_SOURCE: 'chain',
      HOST: '127.0.0.1',
      PORT: '8787',
      RPC_URL: 'https://rpc.example.com/api',
      WEBHOOK_API_KEY: 'kX9$mQ2!vR7#zL4&pW8',
      PROXY_AUTHENTICATED: undefined,
      WEBHOOK_ALLOW_PRIVATE: undefined,
      ALLOW_INSECURE_PUBLIC: undefined,
    },
    () => {
      assert.equal(loadConfig().production, true);
    },
  );
});

test('cross-field config pairs are validated together', () => {
  // Retry ceiling below the base delay.
  assert.throws(
    () => loadConfig({ webhookRetryBaseMs: 5000, webhookRetryMaxMs: 4999 }),
    /WEBHOOK_RETRY_MAX_MS .* must be at least WEBHOOK_RETRY_BASE_MS/,
  );
  assert.equal(
    loadConfig({ webhookRetryBaseMs: 5000, webhookRetryMaxMs: 5000 })
      .webhookRetryMaxMs,
    5000,
  );
  // Freshness budget at or below the poll interval.
  assert.throws(
    () => loadConfig({ pollIntervalMs: 15000, healthStaleAfterMs: 15000 }),
    /HEALTH_STALE_AFTER_MS .* must exceed POLL_INTERVAL_MS/,
  );
  assert.throws(
    () => loadConfig({ pollIntervalMs: 15000, healthStaleAfterMs: 5000 }),
    /must exceed POLL_INTERVAL_MS/,
  );
  assert.equal(
    loadConfig({ pollIntervalMs: 15000, healthStaleAfterMs: 15001 })
      .healthStaleAfterMs,
    15001,
  );
  assert.equal(
    loadConfig({ pollIntervalMs: 15000, healthStaleAfterMs: 0 }).healthStaleAfterMs,
    0,
  );
  // Ephemeral port in production.
  const prod = {
    production: true,
    dataSource: 'chain',
    host: '127.0.0.1',
    rpcUrl: 'https://rpc.example.com/api',
    webhookApiKey: 'kX9$mQ2!vR7#zL4&pW8',
  };
  assert.throws(() => loadConfig({ ...prod, port: 0 }), /PORT must not be 0 in production/);
  assert.equal(loadConfig({ ...prod, port: 8787 }).port, 8787);
  // Port 0 stays available outside production (tests, local dev).
  assert.equal(loadConfig({ port: 0 }).port, 0);
});

test('API key must carry minimum entropy where it guards access', () => {
  const prod = {
    production: true,
    dataSource: 'chain',
    host: '127.0.0.1',
    port: 8787,
    rpcUrl: 'https://rpc.example.com/api',
  };
  // Long enough, but guessable: repetition, sequence, period.
  for (const weak of [
    'aaaaaaaaaaaaaaaa',
    '1234567890123456',
    'abcd1234abcd1234',
    'passwordpassword',
    'qwertyqwertyqwerty',
  ]) {
    assert.throws(
      () => loadConfig({ ...prod, webhookApiKey: weak }),
      /too weak/,
      weak,
    );
    assert.throws(
      () => loadConfig({ host: '0.0.0.0', webhookApiKey: weak }),
      /too weak/,
      weak,
    );
  }
  // Randomly generated shape passes in both contexts.
  assert.equal(
    loadConfig({ ...prod, webhookApiKey: 'kX9$mQ2!vR7#zL4&pW8' }).webhookApiKey,
    'kX9$mQ2!vR7#zL4&pW8',
  );
  assert.equal(
    loadConfig({ host: '0.0.0.0', webhookApiKey: 'a-long-enough-key' }).host,
    '0.0.0.0',
  );
  // Short is still short, with the length message.
  assert.throws(
    () => loadConfig({ ...prod, webhookApiKey: 'short' }),
    /at least 16 characters/,
  );
});

// ------------------------------------------------------------------
// genlayer-js: only the package itself missing degrades to mock
// ------------------------------------------------------------------

test('only a missing genlayer-js package degrades auto to mock', async () => {
  const missingPackage = Object.assign(
    new Error("Cannot find package 'genlayer-js' imported from /srv/backend/src/chain.js"),
    { code: 'ERR_MODULE_NOT_FOUND' },
  );
  const missingTransitive = Object.assign(
    new Error("Cannot find package 'viem' imported from /srv/backend/node_modules/genlayer-js/dist/index.js"),
    { code: 'ERR_MODULE_NOT_FOUND' },
  );
  assert.equal(isGenlayerJsMissing(missingPackage), true);
  assert.equal(isGenlayerJsMissing(missingTransitive), false);
  assert.equal(isGenlayerJsMissing(new SyntaxError('Unexpected token')), false);

  const chainConfig = { chainId: 61997, rpcUrl: 'https://rpc.example.com/api' };
  const missing = new ChainSource(chainConfig, {
    importImpl: async () => { throw missingPackage; },
  });
  await assert.rejects(missing.init(), (error) => error.code === 'GENLAYER_JS_MISSING');

  // Installed but broken: the original error surfaces, whatever
  // its shape, instead of a mock fallback.
  for (const broken of [
    missingTransitive,
    new SyntaxError('Unexpected token'),
    Object.assign(new Error('No "exports" main defined'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    }),
  ]) {
    const chain = new ChainSource(chainConfig, {
      importImpl: async () => { throw broken; },
    });
    await assert.rejects(chain.init(), (error) => error === broken);
  }

  // Through resolveSource: missing package serves mock in auto,
  // a broken install fails startup.
  const autoConfig = config({ dataSource: 'auto' });
  const mock = await resolveSource(autoConfig, silent, {
    importImpl: async () => { throw missingPackage; },
  });
  assert.equal(mock.kind, 'mock');
  await assert.rejects(
    resolveSource(autoConfig, silent, {
      importImpl: async () => { throw missingTransitive; },
    }),
    (error) => error === missingTransitive,
  );
});

test('chain preset follows CHAIN_ID: Clarke default, Studio historical', async () => {
  const seen = [];
  const fakeSdk = {
    chains: {
      testnetClarke: { id: 4221 },
      studioDevnet: { id: 61997 },
    },
    createClient: (options) => { seen.push(options.chain); return {}; },
  };
  const importImpl = async () => fakeSdk;
  // Default config is the current Clarke deployment.
  const clarke = new ChainSource(config({ dataSource: 'chain' }), { importImpl });
  assert.equal(clarke.config.chainId, 4221);
  assert.equal(clarke.config.contractAddress, '0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5');
  // Config normalizes the RPC URL (trailing slash).
  assert.equal(clarke.config.rpcUrl, 'https://rpc.clarke.genlayer.com/');
  await clarke.init();
  assert.equal(seen[0].id, 4221);
  assert.deepEqual(seen[0].rpcUrls.default.http, ['https://rpc.clarke.genlayer.com/']);
  // Historical Studio Next stays readable with the trio set together;
  // a custom RPC endpoint is honoured under either preset.
  const studio = new ChainSource(
    config({
      dataSource: 'chain',
      chainId: 61997,
      contractAddress: '0x59BB504e70Aa0042B98463A7749bddCBE6D78c96',
      rpcUrl: 'https://rpc.example.com/api',
    }),
    { importImpl },
  );
  await studio.init();
  assert.equal(seen[1].id, 61997);
  assert.deepEqual(seen[1].rpcUrls.default.http, ['https://rpc.example.com/api']);
  // Any other chain id is refused, never relabelled onto a preset.
  const other = new ChainSource(
    config({ dataSource: 'chain', chainId: 1 }),
    { importImpl },
  );
  await assert.rejects(other.init(), /CHAIN_ID=1 is not a supported preset/);
});

// ------------------------------------------------------------------
// Optional-body routes and empty query parameters
// ------------------------------------------------------------------

test('optional-body routes validate a present body as JSON', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const created = await (await fetch(`${base}/api/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:9/hook' }),
  })).json();
  const pingPath = `/api/webhooks/${created.id}/test`;

  // No body at all: fine, as before.
  const empty = await fetch(base + pingPath, { method: 'POST' });
  assert.equal(empty.status, 202);
  await empty.json();
  // Empty JSON object: fine.
  const emptyObject = await fetch(base + pingPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(emptyObject.status, 202);
  await emptyObject.json();
  // A body with no Content-Type is not silently ignored.
  const noType = await fetch(base + pingPath, {
    method: 'POST',
    body: new TextEncoder().encode('{"force":true}'),
  });
  assert.equal(noType.status, 415);
  await noType.json();
  // A non-JSON body is refused the same way.
  const textBody = await fetch(base + pingPath, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'force=true',
  });
  assert.equal(textBody.status, 415);
  await textBody.json();
  // Chunked with no Content-Type and no Content-Length to
  // consult: the bytes themselves decide.
  const chunkedStatus = await new Promise((resolve, reject) => {
    const request = http.request(base + pingPath, { method: 'POST' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    request.on('error', reject);
    request.write('{"force":true}');
    request.end();
  });
  assert.equal(chunkedStatus, 415);
  // Malformed JSON and unknown fields still fail as before.
  const malformed = await fetch(base + pingPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{nope',
  });
  assert.equal(malformed.status, 400);
  await malformed.json();
  const withField = await fetch(base + pingPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"force":true}',
  });
  assert.equal(withField.status, 400);
  await withField.json();
  // Redeliver shares the rule.
  const redeliver = await fetch(
    `${base}/api/webhooks/${created.id}/deliveries/nope/redeliver`,
    { method: 'POST', body: new TextEncoder().encode('{}') },
  );
  assert.equal(redeliver.status, 415);
  await redeliver.json();
});

test('empty query parameter values are refused, not defaulted', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const created = await (await fetch(`${base}/api/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:9/hook' }),
  })).json();
  for (const pathName of [
    '/api/deals?limit=',
    '/api/deals?offset=',
    '/api/deals?state=',
    '/api/deals?buyer=',
    '/api/deals?q=',
    '/api/deals?q=%20%20',
    '/api/deals?sort=',
    '/api/deals?min_amount_wei=',
    '/api/open?deadline_before=',
    '/api/activity?deal_id=',
    '/api/activity?action=',
    '/api/webhooks?active=',
    `/api/webhooks/${created.id}/deliveries?status=`,
  ]) {
    const res = await fetch(base + pathName);
    assert.equal(res.status, 400, pathName);
    const body = await res.json();
    assert.match(body.error.message, /must not be empty/, pathName);
  }
  // Filled-in values keep working.
  const ok = await fetch(`${base}/api/deals?limit=1&state=OPEN`);
  assert.equal(ok.status, 200);
  await ok.json();
});

// ------------------------------------------------------------------
// Webhook backoff persists across restarts
// ------------------------------------------------------------------

test('retry delay is max(backoff, Retry-After)', () => {
  // Backoff wins over a short Retry-After.
  assert.equal(retryDelayMs(1, 1000, 300000, 100, () => 1), 1000);
  // Retry-After wins over a short backoff.
  assert.equal(retryDelayMs(1, 10, 300000, 60000, () => 1), 60000);
  // No Retry-After: plain jittered backoff, capped.
  assert.equal(retryDelayMs(3, 1000, 2500, null, () => 1), 2500);
  assert.equal(retryDelayMs(1, 0, 300000, null, () => 1), 0);
});

test('backoff due time persists and recovery honours it', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.createWebhook({
    id: 'wh-1',
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const cfg = config({
    webhookRetryBaseMs: 10,
    webhookRetryMaxMs: 5000,
    webhookMaxAttempts: 3,
  });
  let firstCalls = 0;
  const first = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => {
      firstCalls += 1;
      return {
        status: 503,
        headers: { get: (name) => (name === 'retry-after' ? '1' : null) },
        body: null,
      };
    },
  });
  const startedAt = Date.now();
  const [record] = first.enqueue('deal.updated', { deal: { deal_id: 0 } });
  await waitFor(() => first.delayed.size === 1, 'backoff to start');
  assert.equal(firstCalls, 1);
  const waiting = store.getDelivery(record.id);
  assert.equal(waiting.status, 'pending');
  assert.equal(waiting.attempts, 1);
  // Retry-After (1s) dominates the 10ms backoff, and the due
  // time is on the row, not only in the timer. It is epoch
  // seconds like every other *_at (rounded up, so the retry
  // never fires early), not milliseconds.
  assert.ok(
    waiting.next_attempt_at >= Math.floor(startedAt / 1000) + 1,
    `next_attempt_at ${waiting.next_attempt_at} vs start ${startedAt}`,
  );
  assert.ok(waiting.next_attempt_at <= Math.floor(Date.now() / 1000) + 2);
  assert.ok(waiting.next_attempt_at < 100000000000);
  assert.deepEqual(
    store.listDeliveries('wh-1', 10, 0).deliveries[0].next_attempt_at,
    waiting.next_attempt_at,
  );
  // Simulate a restart mid-backoff: timers die with the old
  // dispatcher, the row keeps the schedule.
  await first.stop(1000);
  let secondCalls = 0;
  const second = new WebhookDispatcher(store, cfg, {
    logger: silent,
    lookupImpl: publicLookup,
    fetchImpl: async () => {
      secondCalls += 1;
      return okResponse;
    },
  });
  t.after(() => second.stop(1000));
  assert.equal(second.recover(), 1);
  assert.equal(second.delayed.size, 1);
  assert.equal(second.queue.length, 0);
  // No immediate retry after the restart.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(secondCalls, 0);
  // The retry lands once the persisted due time passes.
  await waitFor(() => secondCalls === 1, 'retry after due time', 3000);
  await waitFor(
    () => store.getDelivery(record.id).status === 'delivered',
    'delivery to settle',
  );
  assert.equal(store.getDelivery(record.id).next_attempt_at, null);
});

test('migration adds next_attempt_at to an existing outbox', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const seed = new Store(dbPath, { logger: silent });
  seed.createWebhook({
    id: 'wh-1',
    url: 'https://hooks.example.com/hook',
    secret: 'test-secret-123456',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  seed.close();
  // Simulate a v5 database: no column, version pinned back.
  const raw = new DatabaseSync(dbPath);
  raw.exec('ALTER TABLE webhook_deliveries DROP COLUMN next_attempt_at');
  raw.exec('PRAGMA user_version = 5');
  raw.close();

  const store = new Store(dbPath, { logger: silent });
  t.after(() => store.close());
  assert.equal(store.schemaVersion, Store.SCHEMA_VERSION);
  const columns = store.db
    .prepare('PRAGMA table_info(webhook_deliveries)')
    .all()
    .map((row) => row.name);
  assert.ok(columns.includes('next_attempt_at'));
});

// ------------------------------------------------------------------
// activity_gap degrades readiness instead of pinning it at 503
// ------------------------------------------------------------------

test('activity gap alone is degraded and ready, not 503', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const status = app.indexer.status.bind(app.indexer);
  app.indexer.status = () => {
    const current = status();
    return {
      ...current,
      last_error: null,
      last_success_at: Math.floor(Date.now() / 1000),
      activity: { ...current.activity, gap: true },
    };
  };
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.status, 'degraded');
  assert.equal(healthBody.ready, true);
  assert.ok(healthBody.reasons.includes('activity_gap'));

  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 200);
  const readyBody = await ready.json();
  assert.equal(readyBody.status, 'degraded');
  assert.equal(readyBody.ready, true);

  // A gap on top of a stale cache still fails readiness: only
  // the gap by itself is degraded.
  app.indexer.status = () => {
    const current = status();
    return {
      ...current,
      last_error: null,
      last_success_at: Math.floor(Date.now() / 1000) - 100000,
      activity: { ...current.activity, gap: true },
    };
  };
  const stale = await fetch(`${base}/health/ready`);
  assert.equal(stale.status, 503);
  const staleBody = await stale.json();
  assert.equal(staleBody.status, 'not_ready');
  assert.ok(staleBody.reasons.includes('activity_gap'));
  assert.ok(staleBody.reasons.includes('stale'));
});
