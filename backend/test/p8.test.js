'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { createServer } = require('../src/server');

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

async function waitFor(check, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Run fn with the named environment variables set (or deleted
// when the value is undefined), restoring them afterwards.
function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(values)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function deliveryRow(overrides = {}) {
  return Object.assign(
    {
      id: 'd-1',
      webhook_id: 'wh-1',
      event: 'activity',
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
}

function createWebhook(store, id = 'wh-1', url = 'https://hooks.example.com/hook') {
  return store.createWebhook({
    id,
    url,
    secret: 'test-secret-123456',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
}

// A counting webhook receiver on loopback. `hold` optionally
// gates the response so a delivery stays in flight.
async function startReceiver({ hold = null } = {}) {
  const received = [];
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      received.push(Buffer.concat(chunks).toString('utf8'));
      markStarted();
      if (hold) await hold;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    port: server.address().port,
    received,
    started,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Seed a file database with one pending delivery, as a
// previous process would have left it.
function seedPendingDelivery(dbPath, receiverPort) {
  const store = new Store(dbPath, { logger: silent });
  createWebhook(store, 'wh-seed', `http://127.0.0.1:${receiverPort}/hook`);
  const now = Math.floor(Date.now() / 1000);
  store.recordDelivery(deliveryRow({
    id: 'seed-1',
    webhook_id: 'wh-seed',
    payload: JSON.stringify({
      id: 'seed-1', event: 'activity', sequence: 1, created_at: now, data: {},
    }),
    created_at: now,
    seq: 1,
  }));
  store.close();
}

// ------------------------------------------------------------------
// Production webhook authentication: key by default, explicit
// proxy declaration as the only alternative
// ------------------------------------------------------------------

test('production requires WEBHOOK_API_KEY even on loopback, unless proxy auth is declared', () => {
  const prod = {
    production: true,
    dataSource: 'chain',
    host: '127.0.0.1',
    webhookAllowPrivate: false,
    allowInsecurePublic: false,
    webhookApiKey: '',
    proxyAuthenticated: false,
    rpcUrl: 'https://rpc.example.com/api',
  };
  // The loopback-plus-reverse-proxy shape no longer implies
  // authentication: without a key or an explicit declaration
  // the management API would be as open as the proxy routing.
  assert.throws(
    () => loadConfig({ ...prod }),
    /WEBHOOK_API_KEY is required in production/,
  );
  assert.throws(
    () => loadConfig({ ...prod, host: '::1' }),
    /WEBHOOK_API_KEY is required in production/,
  );
  // A key satisfies production on loopback, as before.
  assert.equal(
    loadConfig({ ...prod, webhookApiKey: 'a-long-enough-key' }).webhookApiKey,
    'a-long-enough-key',
  );
  // So does the explicit proxy declaration, with no key.
  const proxied = loadConfig({ ...prod, proxyAuthenticated: true });
  assert.equal(proxied.proxyAuthenticated, true);
  assert.equal(proxied.webhookApiKey, '');
  // Both together is belt and braces, not ambiguity: the key
  // is still enforced by the server.
  assert.equal(
    loadConfig({
      ...prod, proxyAuthenticated: true, webhookApiKey: 'a-long-enough-key',
    }).proxyAuthenticated,
    true,
  );
  // A short key is refused even with the declaration, and the
  // trusted-network escape hatch stays refused in production.
  assert.throws(
    () => loadConfig({ ...prod, proxyAuthenticated: true, webhookApiKey: 'short' }),
    /at least 16/,
  );
  assert.throws(
    () => loadConfig({ ...prod, proxyAuthenticated: true, allowInsecurePublic: true }),
    /ALLOW_INSECURE_PUBLIC/,
  );
  // Outside production, loopback without a key stays the
  // local-development shape.
  assert.equal(loadConfig({ host: '127.0.0.1', webhookApiKey: '' }).host, '127.0.0.1');

  // The same rule through the real environment variables.
  withEnv(
    {
      NODE_ENV: 'production',
      DATA_SOURCE: 'chain',
      HOST: '127.0.0.1',
      RPC_URL: 'https://rpc.example.com/api',
      WEBHOOK_API_KEY: undefined,
      PROXY_AUTHENTICATED: undefined,
      WEBHOOK_ALLOW_PRIVATE: undefined,
      ALLOW_INSECURE_PUBLIC: undefined,
    },
    () => {
      assert.throws(() => loadConfig(), /WEBHOOK_API_KEY is required in production/);
      process.env.PROXY_AUTHENTICATED = '1';
      assert.equal(loadConfig().proxyAuthenticated, true);
    },
  );
});

test('PROXY_AUTHENTICATED only declares a loopback proxy and parses strictly', () => {
  // A routable bind can be reached directly, bypassing the
  // proxy, so the declaration is refused there -- with or
  // without a key, in or out of production.
  assert.throws(
    () => loadConfig({ host: '0.0.0.0', proxyAuthenticated: true }),
    /PROXY_AUTHENTICATED=1 requires a loopback HOST/,
  );
  assert.throws(
    () => loadConfig({
      host: '192.168.1.10',
      proxyAuthenticated: true,
      webhookApiKey: 'a-long-enough-key',
    }),
    /requires a loopback HOST/,
  );
  assert.throws(
    () => loadConfig({
      production: true,
      dataSource: 'chain',
      host: '0.0.0.0',
      proxyAuthenticated: true,
      rpcUrl: 'https://rpc.example.com/api',
    }),
    /requires a loopback HOST/,
  );
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    assert.equal(loadConfig({ host, proxyAuthenticated: true }).host, host);
  }
  // The override is held to the same boolean shape as the
  // other switches; a truthy string must not enable it.
  assert.throws(
    () => loadConfig({ proxyAuthenticated: '1' }),
    /proxyAuthenticated must be a boolean/,
  );
  withEnv({ HOST: undefined, PROXY_AUTHENTICATED: 'yes' }, () => {
    assert.equal(loadConfig().proxyAuthenticated, true);
  });
  withEnv({ HOST: undefined, PROXY_AUTHENTICATED: 'maybe' }, () => {
    assert.throws(() => loadConfig(), /PROXY_AUTHENTICATED must be a boolean/);
  });
});

// ------------------------------------------------------------------
// Single instance: exclusive lock file per DB_PATH
// ------------------------------------------------------------------

test('a second instance on the same DB_PATH is refused until the first closes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');

  const first = new Store(dbPath, { logger: silent });
  assert.equal(fs.existsSync(`${dbPath}.lock`), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(`${dbPath}.lock`).mode & 0o777, 0o600);
  }
  assert.throws(
    () => new Store(dbPath, { logger: silent }),
    (error) => {
      assert.equal(error.code, 'INSTANCE_LOCKED');
      assert.match(error.message, /another instance is already running/);
      return true;
    },
  );
  // A different spelling of the same file contends on the
  // same lock, as does a symlinked directory.
  assert.throws(
    () => new Store(path.join(dir, 'sub', '..', 'escrow.db'), { logger: silent }),
    /another instance/,
  );
  if (process.platform !== 'win32') {
    const linkDir = path.join(dir, 'link');
    fs.symlinkSync(dir, linkDir, 'dir');
    assert.throws(
      () => new Store(path.join(linkDir, 'escrow.db'), { logger: silent }),
      /another instance/,
    );
  }
  // A different database file is a different instance, and
  // in-memory databases are private by construction.
  const other = new Store(path.join(dir, 'other.db'), { logger: silent });
  other.close();
  const memoryA = new Store(':memory:');
  const memoryB = new Store(':memory:');
  memoryA.close();
  memoryB.close();

  first.close();
  assert.equal(fs.existsSync(`${dbPath}.lock`), false);
  first.close(); // idempotent
  const reopened = new Store(dbPath, { logger: silent });
  reopened.close();
  assert.equal(fs.existsSync(`${dbPath}.lock`), false);
});

test('a live lock refuses startup; a dead owner lock is reclaimed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const lockPath = `${dbPath}.lock`;

  const child = spawn(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 30000)'],
    { stdio: 'ignore' },
  );
  const childExited = new Promise((resolve) => child.once('exit', resolve));
  fs.writeFileSync(lockPath, `${JSON.stringify({
    pid: child.pid, hostname: os.hostname(), token: 'other-instance',
  })}\n`);
  assert.throws(
    () => new Store(dbPath, { logger: silent }),
    /another instance is already running/,
  );
  // Once the owner is gone, the same lock is stale and the
  // next start reclaims it instead of bricking the service.
  child.kill();
  await childExited;
  const warnings = [];
  const store = new Store(dbPath, {
    logger: { log() {}, warn: (m) => warnings.push(m), error() {} },
  });
  assert.ok(warnings.some((m) => /reclaimed stale instance lock/.test(m)));
  store.close();

  // An unreadable lock may belong to a starter that has not
  // written its pid yet: fresh refuses, long-abandoned is
  // reclaimed.
  fs.writeFileSync(lockPath, 'not json');
  assert.throws(
    () => new Store(dbPath, { logger: silent }),
    /another instance is already running/,
  );
  const longAgo = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, longAgo, longAgo);
  const reclaimed = new Store(dbPath, { logger: silent });
  reclaimed.close();
});

// ------------------------------------------------------------------
// Key unique constraints: UNIQUE(webhook_id, seq)
// ------------------------------------------------------------------

test('delivery sequences are unique per subscription', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  createWebhook(store, 'wh-1');
  createWebhook(store, 'wh-2');

  store.recordDelivery(deliveryRow({ id: 'd-1', webhook_id: 'wh-1', seq: 1 }));
  assert.throws(
    () => store.recordDelivery(deliveryRow({ id: 'd-2', webhook_id: 'wh-1', seq: 1 })),
    /UNIQUE constraint failed/,
  );
  // The same sequence under another subscription is its own
  // stream and stays allowed.
  store.recordDelivery(deliveryRow({ id: 'd-3', webhook_id: 'wh-2', seq: 1 }));
  // Updating the row that owns the sequence still works.
  const row = store.getDelivery('d-1');
  row.status = 'delivered';
  assert.equal(store.recordDelivery(row), true);
  // A sequence-less row would slip past the unique index
  // (NULLs never collide), so it is refused at the boundary.
  assert.throws(
    () => store.recordDelivery(deliveryRow({ id: 'd-4', seq: null })),
    /delivery seq must be a non-negative integer/,
  );
  assert.throws(
    () => store.recordDelivery(deliveryRow({ id: 'd-5', seq: 1.5 })),
    /delivery seq must be a non-negative integer/,
  );
});

test('migration to v5 repairs duplicate and null delivery sequences', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');

  const seed = new Store(dbPath, { logger: silent });
  createWebhook(seed, 'wh-1');
  seed.close();

  // Simulate a pre-v5 database that two writers raced:
  // duplicate sequences and a NULL, across finished and
  // still-owed rows.
  const raw = new DatabaseSync(dbPath);
  raw.exec('DROP INDEX idx_deliveries_webhook_seq');
  const insert = raw.prepare(
    'INSERT INTO webhook_deliveries(id, webhook_id, event, deal_id, status, ' +
      'attempts, payload, created_at, seq) VALUES(?, ?, ?, 0, ?, 0, ?, ?, ?)',
  );
  const payload = (id, sequence) => JSON.stringify({ id, event: 'activity', sequence });
  insert.run('d1', 'wh-1', 'activity', 'delivered', payload('d1', 1), 1, 1);
  insert.run('d2', 'wh-1', 'activity', 'pending', payload('d2', 1), 2, 1);
  insert.run('d3', 'wh-1', 'activity', 'pending', payload('d3', 3), 3, 3);
  insert.run('d4', 'wh-1', 'activity', 'pending', payload('d4', 99), 4, null);
  insert.run('d5', 'wh-1', 'activity', 'failed', payload('d5', 3), 5, 3);
  raw.exec('PRAGMA user_version = 4');
  raw.close();

  const store = new Store(dbPath, { logger: silent });
  t.after(() => store.close());
  assert.equal(store.schemaVersion, Store.SCHEMA_VERSION);
  // Earliest rows keep their sequence; later duplicates and
  // the NULL are reassigned above the old maximum (3), in
  // rowid order.
  assert.deepEqual(
    ['d1', 'd2', 'd3', 'd4', 'd5'].map((id) => store.getDelivery(id).seq),
    [1, 4, 3, 5, 6],
  );
  // Still-owed rows get their payload sequence rewritten to
  // match; the finished row's payload is left as sent.
  assert.equal(JSON.parse(store.getDelivery('d2').payload).sequence, 4);
  assert.equal(JSON.parse(store.getDelivery('d4').payload).sequence, 5);
  assert.equal(JSON.parse(store.getDelivery('d5').payload).sequence, 3);
  const index = store.db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' " +
        "AND name = 'idx_deliveries_webhook_seq'",
    )
    .get();
  assert.match(index.sql, /CREATE UNIQUE INDEX/);
  assert.throws(
    () => store.recordDelivery(deliveryRow({ id: 'd6', seq: 4 })),
    /UNIQUE constraint failed/,
  );
  // Allocation continues above the repaired maximum.
  assert.equal(store.nextDeliverySequence('wh-1'), 7);
});

// ------------------------------------------------------------------
// Lifecycle: bind before first sync, readiness gate, drain order
// ------------------------------------------------------------------

test('health gate reports starting and shutting_down while liveness stays up', async (t) => {
  const lifecycle = { startupComplete: false, shuttingDown: false };
  const now = Math.floor(Date.now() / 1000);
  const server = createServer({
    store: { dealCount: () => 0 },
    indexer: {
      status: () => ({
        source: 'mock',
        last_poll_at: now,
        last_success_at: now,
        last_error: null,
        consecutive_failures: 0,
        poll_interval_ms: 60000,
        next_poll_delay_ms: null,
        last_chain_reset_at: null,
        last_chain_reset_reason: null,
        skipped: { deals: 0, activity: 0 },
        dropped_deliveries: 0,
        activity: {
          cursor: 0, max_seq: 0, chain_count: 1,
          missing: 0, skipped_total: 0, gap: false,
        },
      }),
    },
    dispatcher: {},
    config: config(),
    source: { kind: 'mock' },
    lifecycle,
    logger: silent,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // A fresh cache alone does not make a starting process
  // ready; liveness answers throughout.
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  const starting = await fetch(`${base}/health/ready`);
  assert.equal(starting.status, 503);
  assert.ok((await starting.json()).reasons.includes('starting'));

  lifecycle.startupComplete = true;
  assert.equal((await fetch(`${base}/health/ready`)).status, 200);

  lifecycle.shuttingDown = true;
  const shuttingDown = await fetch(`${base}/health/ready`);
  assert.equal(shuttingDown.status, 503);
  assert.ok((await shuttingDown.json()).reasons.includes('shutting_down'));
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
});

test('server binds before the first sync: live 200, ready 503 starting', async (t) => {
  const app = await createApp(config(), silent);
  t.after(() => app.close());
  const snapshot = await app.source.fetchSnapshot({ activityCursor: -1 });
  let releaseSync;
  let markSyncStarted;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSync = resolve; });
  app.source.fetchSnapshot = async () => {
    markSyncStarted();
    await gate;
    return snapshot;
  };

  const listenPromise = app.listen();
  try {
    await syncStarted;
    await waitFor(() => app.server.listening, 'server to bind');
    const base = `http://127.0.0.1:${app.server.address().port}`;
    assert.equal((await fetch(`${base}/health/live`)).status, 200);
    const ready = await fetch(`${base}/health/ready`);
    assert.equal(ready.status, 503);
    assert.ok((await ready.json()).reasons.includes('starting'));
    assert.equal((await fetch(`${base}/health`)).status, 503);
  } finally {
    releaseSync();
  }
  const address = await listenPromise;
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/health/ready`)).status, 200);
  assert.equal(app.lifecycle.startupComplete, true);
});

test('recovered deliveries stay held during the first sync, even if kicked', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-hold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  seedPendingDelivery(dbPath, receiver.port);

  const app = await createApp(config({ dbPath }), silent);
  t.after(() => app.close());
  const snapshot = await app.source.fetchSnapshot({ activityCursor: -1 });
  let releaseSync;
  let markSyncStarted;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSync = resolve; });
  app.source.fetchSnapshot = async () => {
    markSyncStarted();
    await gate;
    return snapshot;
  };

  const listenPromise = app.listen();
  try {
    await syncStarted;
    await waitFor(() => app.server.listening, 'server to bind');
    const base = `http://127.0.0.1:${app.server.address().port}`;
    // A management request in the startup window queues a
    // test ping and kicks the dispatcher; neither it nor the
    // recovered row ahead of it may send before the first
    // sync validates the cache.
    const ping = await fetch(`${base}/api/webhooks/wh-seed/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(ping.status, 202);
    app.dispatcher.kick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(receiver.received.length, 0);
  } finally {
    releaseSync();
  }
  await listenPromise;
  await waitFor(() => receiver.received.length === 2, 'held deliveries to send');
  // Recovered row first, then the ping queued behind it.
  assert.equal(JSON.parse(receiver.received[0]).id, 'seed-1');
  assert.equal(JSON.parse(receiver.received[1]).event, 'webhook.test');
});

test('a bind failure emits no recovered delivery; the next start recovers it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-bind-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  seedPendingDelivery(dbPath, receiver.port);

  // Occupy the port the app will try to bind.
  const blocker = http.createServer((req, res) => res.end('{}'));
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = blocker.address().port;

  const failed = await createApp(config({ dbPath, port }), silent);
  await assert.rejects(
    () => failed.listen(),
    (error) => {
      assert.equal(error.code, 'EADDRINUSE');
      return true;
    },
  );
  // Nothing was recovered, synced or sent, and the row is
  // still owed.
  assert.equal(receiver.received.length, 0);
  assert.equal(failed.store.getDelivery('seed-1').status, 'pending');

  // The same app may retry once the port frees: the bind
  // failure left no half-started state behind.
  await new Promise((resolve) => blocker.close(resolve));
  const address = await failed.listen();
  t.after(() => failed.close());
  const base = `http://127.0.0.1:${address.port}`;
  await waitFor(() => receiver.received.length === 1, 'recovered delivery');
  assert.equal(JSON.parse(receiver.received[0]).id, 'seed-1');
  assert.equal((await fetch(`${base}/health/ready`)).status, 200);
});

test('a failed first sync still completes startup and kicks recovered deliveries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-bind-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  seedPendingDelivery(dbPath, receiver.port);

  const app = await createApp(config({ dbPath }), silent);
  t.after(() => app.close());
  app.source.fetchSnapshot = async () => {
    throw new Error('rpc down');
  };
  const address = await app.listen();
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 503);
  const reasons = (await ready.json()).reasons;
  assert.ok(reasons.includes('last_poll_failed'));
  assert.ok(!reasons.includes('starting'));
  // The old cache is still served, so its notifications are
  // still owed and recovered deliveries go out.
  await waitFor(() => receiver.received.length === 1, 'recovered delivery');
});

test('shutdown flips readiness and stops accepting before draining deliveries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-drain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  let releaseReceiver;
  const hold = new Promise((resolve) => { releaseReceiver = resolve; });
  const receiver = await startReceiver({ hold });
  t.after(() => receiver.close());

  const { app, base } = await startApp({ dbPath, webhookTimeoutMs: 5000 });
  const created = await (
    await fetch(`${base}/api/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${receiver.port}/hook` }),
    })
  ).json();
  const ping = await (
    await fetch(`${base}/api/webhooks/${created.id}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  ).json();
  await receiver.started; // delivery in flight, response held

  let closed = false;
  const closePromise = app.close(5000).then(() => { closed = true; });
  // Readiness has flipped and the server no longer accepts,
  // while the drain is still waiting on the held delivery.
  assert.equal(app.lifecycle.shuttingDown, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(closed, false);
  await assert.rejects(() => fetch(`${base}/health/live`));

  releaseReceiver();
  await closePromise;
  assert.equal(closed, true);
  assert.equal(receiver.received.length, 1);
  // The drained delivery landed, and the instance lock was
  // released for a successor.
  const check = new Store(dbPath, { logger: silent });
  assert.equal(check.getDelivery(ping.delivery_id).status, 'delivered');
  check.close();
});

test('close during the first sync settles without starting the poll loop', async (t) => {
  const app = await createApp(config(), silent);
  const snapshot = await app.source.fetchSnapshot({ activityCursor: -1 });
  let releaseSync;
  let markSyncStarted;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSync = resolve; });
  app.source.fetchSnapshot = async () => {
    markSyncStarted();
    await gate;
    return snapshot;
  };

  const listenPromise = app.listen();
  await syncStarted;
  await waitFor(() => app.server.listening, 'server to bind');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  assert.equal((await fetch(`${base}/health/ready`)).status, 503);

  const closePromise = app.close(5000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(() => fetch(`${base}/health/live`));
  releaseSync();
  await Promise.all([listenPromise, closePromise]);
  assert.equal(app.server.listening, false);
  assert.equal(app.indexer.polling, false);
  assert.equal(app.lifecycle.startupComplete, false);
  assert.equal(app.lifecycle.shuttingDown, true);
  // A closed app does not listen again.
  await assert.rejects(() => app.listen(), /app is closed/);
});

// ------------------------------------------------------------------
// Documentation stays in step with the behaviour above
// ------------------------------------------------------------------

test('docs describe proxy authentication, the instance lock and lifecycle order', () => {
  const backendDir = path.join(__dirname, '..');
  const readme = fs.readFileSync(path.join(backendDir, 'README.md'), 'utf8');
  const envExample = fs.readFileSync(
    path.join(backendDir, '.env.example'), 'utf8',
  );
  for (const doc of [readme, envExample]) {
    assert.match(doc, /PROXY_AUTHENTICATED/);
    assert.match(doc, /\/api\/webhooks\*/);
  }
  assert.match(readme, /instance lock/i);
  assert.match(readme, /\.lock/);
  assert.match(readme, /second instance/i);
  assert.match(readme, /UNIQUE\(webhook_id, seq\)/);
  assert.match(readme, /starting/);
  assert.match(readme, /shutting_down/);
  assert.match(readme, /binds before the first sync/i);
  assert.match(readme, /p8\.test\.js/);
});
