'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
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
        webhookRetryBaseMs: 10,
        webhookTimeoutMs: 2000,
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

function postJson(base, pathName, payload, headers = {}) {
  return fetch(base + pathName, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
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
// HEAD on GET routes: same headers, no body
// ------------------------------------------------------------------

test('HEAD answers GET routes with headers only', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const get = await fetch(`${base}/api/deals?limit=1`, {
    headers: { 'accept-encoding': 'identity' },
  });
  const getBody = await get.text();
  const head = await fetch(`${base}/api/deals?limit=1`, {
    method: 'HEAD',
    headers: { 'accept-encoding': 'identity' },
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal(
    Number(head.headers.get('content-length')),
    Buffer.byteLength(getBody),
  );
  assert.equal(await head.text(), '');
  assert.ok(head.headers.get('x-request-id'));

  for (const route of ['/', '/health', '/health/live', '/health/ready',
    '/api/stats', '/api/open', '/api/deals/0', '/api/activity',
    '/api/webhooks']) {
    const res = await fetch(base + route, { method: 'HEAD' });
    assert.equal(res.status, 200, `HEAD ${route}`);
    assert.ok(Number(res.headers.get('content-length')) > 0, `HEAD ${route}`);
    assert.equal(await res.text(), '', `HEAD ${route}`);
  }

  // Errors are headers-only too, with the GET content-length.
  const missing = await fetch(`${base}/nope`, { method: 'HEAD' });
  assert.equal(missing.status, 404);
  assert.ok(Number(missing.headers.get('content-length')) > 0);
  assert.equal(await missing.text(), '');

  const badQuery = await fetch(`${base}/api/deals?bogus=1`, { method: 'HEAD' });
  assert.equal(badQuery.status, 400);
  assert.equal(await badQuery.text(), '');

  // HEAD on a POST-only route is a 405 naming HEAD, and a wrong
  // method on a GET route advertises HEAD in Allow.
  const created = await (
    await postJson(base, '/api/webhooks', { url: 'https://example.com/hook' })
  ).json();
  const postOnly = await fetch(`${base}/api/webhooks/${created.id}/test`, {
    method: 'HEAD',
  });
  assert.equal(postOnly.status, 405);
  assert.match(postOnly.headers.get('allow'), /POST/);
  assert.equal(await postOnly.text(), '');

  const put = await fetch(`${base}/api/deals`, { method: 'PUT' });
  assert.equal(put.status, 405);
  assert.match(put.headers.get('allow'), /GET/);
  assert.match(put.headers.get('allow'), /HEAD/);

  // Raw socket: no body bytes follow the header terminator.
  const port = app.server.address().port;
  const raw = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.end(
        'HEAD /api/stats HTTP/1.1\r\nhost: 127.0.0.1\r\n' +
          'connection: close\r\n\r\n',
      );
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
  const headerEnd = raw.indexOf('\r\n\r\n');
  assert.ok(headerEnd > 0);
  assert.match(raw.slice(0, headerEnd), /^HTTP\/1\.1 200 /);
  assert.equal(raw.slice(headerEnd + 4), '');
});

// ------------------------------------------------------------------
// 401 carries WWW-Authenticate; every 429 carries Retry-After
// ------------------------------------------------------------------

test('401 responses carry WWW-Authenticate naming the api-key header', async (t) => {
  const { app, base } = await startApp({
    webhookApiKey: 'operator-key-0123456789',
  });
  t.after(() => app.close());

  for (const attempt of [
    () => fetch(`${base}/api/webhooks`),
    () => fetch(`${base}/api/webhooks`, {
      headers: { 'x-api-key': 'wrong-key-0123456789' },
    }),
    () => postJson(base, '/api/webhooks', { url: 'https://example.com/hook' }),
    // Auth precedes query validation and existence checks.
    () => fetch(`${base}/api/webhooks?bogus=1`),
    () => fetch(`${base}/api/webhooks/no-such-id/deliveries`),
  ]) {
    const res = await attempt();
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /^ApiKey /);
    assert.match(res.headers.get('www-authenticate'), /x-api-key/);
    assert.equal((await res.json()).error.code, 'unauthorized');
  }

  const ok = await fetch(`${base}/api/webhooks`, {
    headers: { 'x-api-key': 'operator-key-0123456789' },
  });
  assert.equal(ok.status, 200);
});

test('rate-limit 429s carry Retry-After, including OPTIONS', async (t) => {
  const { app, base } = await startApp({
    rateLimitCapacity: 1,
    rateLimitRefillPerSecond: 1,
  });
  t.after(() => app.close());

  const preflight = await fetch(`${base}/api/deals`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  const limitedPreflight = await fetch(`${base}/api/deals`, {
    method: 'OPTIONS',
  });
  assert.equal(limitedPreflight.status, 429);
  assert.ok(Number(limitedPreflight.headers.get('retry-after')) >= 1);
  assert.equal((await limitedPreflight.json()).error.code, 'rate_limited');
});

test('pending-cap 429s carry Retry-After on test ping and redeliver', async (t) => {
  let mode = 'fail';
  const hanging = [];
  const receiver = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'hang') {
        hanging.push(res);
        return;
      }
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const res of hanging) {
      if (!res.writableEnded) {
        res.writeHead(200);
        res.end();
      }
    }
    receiver.closeAllConnections();
    receiver.close();
  });

  const { app, base } = await startApp({
    webhookMaxPendingPerWebhook: 1,
    webhookMaxAttempts: 1,
  });
  t.after(() => app.close());

  const created = await (
    await postJson(base, '/api/webhooks', {
      url: `http://127.0.0.1:${receiver.address().port}/hook`,
    })
  ).json();

  // One delivery settles as failed; the next hangs and holds
  // the single pending slot.
  const first = await (
    await postJson(base, `/api/webhooks/${created.id}/test`, {})
  ).json();
  await waitFor(
    () => app.store.getDelivery(first.delivery_id)?.status === 'failed',
    'first delivery to fail',
  );
  mode = 'hang';
  const second = await postJson(base, `/api/webhooks/${created.id}/test`, {});
  assert.equal(second.status, 202);
  await second.json();
  await waitFor(
    () => app.store.pendingDeliveryCount(created.id) === 1,
    'pending slot to fill',
  );

  const pingLimited = await postJson(
    base, `/api/webhooks/${created.id}/test`, {},
  );
  assert.equal(pingLimited.status, 429);
  assert.ok(Number(pingLimited.headers.get('retry-after')) >= 1);
  assert.equal((await pingLimited.json()).error.code, 'pending_limit');

  const redeliverLimited = await postJson(
    base,
    `/api/webhooks/${created.id}/deliveries/${first.delivery_id}/redeliver`,
    {},
  );
  assert.equal(redeliverLimited.status, 429);
  assert.ok(Number(redeliverLimited.headers.get('retry-after')) >= 1);
  assert.equal((await redeliverLimited.json()).error.code, 'pending_limit');
});

// ------------------------------------------------------------------
// Unknown (and duplicate) query parameters are a 400
// ------------------------------------------------------------------

test('unknown query parameters return 400 on every route', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const created = await (
    await postJson(base, '/api/webhooks', { url: 'https://example.com/hook' })
  ).json();
  const id = created.id;

  const cases = [
    ['GET', '/?bogus=1'],
    ['GET', '/health?bogus=1'],
    ['GET', '/health/live?bogus=1'],
    ['GET', '/health/ready?bogus=1'],
    ['GET', '/api/stats?bogus=1'],
    ['GET', '/api/deals?bogus=1'],
    ['GET', '/api/deals?state=OPEN&limt=1'],
    ['GET', '/api/open?state=OPEN'],
    ['GET', '/api/deals/0?bogus=1'],
    ['GET', `/api/users/${BUYER}/deals?bogus=1`],
    ['GET', `/api/sellers/${BUYER}?bogus=1`],
    ['GET', '/api/activity?bogus=1'],
    ['GET', '/api/webhooks?bogus=1'],
    ['POST', '/api/webhooks?bogus=1'],
    ['GET', `/api/webhooks/${id}/deliveries?bogus=1`],
    ['POST', `/api/webhooks/${id}/test?bogus=1`],
    ['POST', `/api/webhooks/${id}/deliveries/nope/redeliver?bogus=1`],
    ['DELETE', `/api/webhooks/${id}?bogus=1`],
    ['POST', '/api/dev/simulate?bogus=1'],
  ];
  for (const [method, route] of cases) {
    const res = method === 'POST'
      ? await postJson(base, route, {})
      : await fetch(base + route, { method });
    assert.equal(res.status, 400, `${method} ${route}`);
    const body = await res.json();
    assert.equal(body.error.code, 'bad_request', `${method} ${route}`);
    assert.match(body.error.message, /unknown query parameter/);
  }
  // The rejected DELETE did not delete.
  assert.ok(app.store.getWebhook(id));

  // Duplicates are rejected instead of silently reading one.
  const duplicate = await fetch(`${base}/api/deals?limit=1&limit=2`);
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).error.message, /duplicate/);

  // The allowed list is named so the caller can fix the typo.
  const named = await fetch(`${base}/api/deals?bogus=1`);
  assert.match(
    (await named.json()).error.message,
    /allowed parameters: state, buyer, seller, limit, offset/,
  );

  // Known parameters keep working on the routes that take them.
  for (const route of [
    '/api/deals?state=OPEN&limit=1&offset=0',
    '/api/open?limit=1&offset=0',
    '/api/activity?deal_id=0&limit=1',
    '/api/webhooks?limit=1&offset=0',
    `/api/webhooks/${id}/deliveries?limit=1&offset=0`,
    `/api/users/${BUYER}/deals?limit=1`,
  ]) {
    const res = await fetch(base + route);
    assert.equal(res.status, 200, route);
    await res.json();
  }
});

// ------------------------------------------------------------------
// Database file/directory permissions
// ------------------------------------------------------------------

const posixOnly = { skip: process.platform === 'win32' };

test('a fresh database is created 0600 in a 0700 directory', posixOnly, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-perm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings = [];
  const logger = { log() {}, warn: (m) => warnings.push(m), error() {} };

  const dbPath = path.join(dir, 'data', 'nested', 'escrow.db');
  const store = new Store(dbPath, { logger });
  t.after(() => store.close());
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(dbPath)).mode & 0o777, 0o700);
  assert.equal(
    fs.statSync(path.join(dir, 'data')).mode & 0o777,
    0o700,
  );
  assert.deepEqual(warnings, []);
});

test('over-broad database permissions warn; the file is tightened', posixOnly, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-perm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');

  const first = new Store(dbPath, { logger: silent });
  first.close();
  fs.chmodSync(dir, 0o755);
  fs.chmodSync(dbPath, 0o644);

  const warnings = [];
  const logger = { log() {}, warn: (m) => warnings.push(m), error() {} };
  const store = new Store(dbPath, { logger });
  t.after(() => store.close());
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  // A pre-existing directory is warned about, not silently
  // re-permissioned: it may be a shared parent.
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  assert.ok(
    warnings.some((m) => /directory/.test(m) && /0755/.test(m) && /0700/.test(m)),
    warnings.join('\n'),
  );
  assert.ok(
    warnings.some((m) => /file/.test(m) && /0644/.test(m) && /0600/.test(m)),
    warnings.join('\n'),
  );

  // An in-memory database has no file to permission or warn about.
  const memoryWarnings = [];
  const memory = new Store(':memory:', {
    logger: { log() {}, warn: (m) => memoryWarnings.push(m), error() {} },
  });
  t.after(() => memory.close());
  assert.deepEqual(memoryWarnings, []);
});

// ------------------------------------------------------------------
// Documentation stays in step with the behaviour above
// ------------------------------------------------------------------

test('docs describe the health bucket, 202 test ping and config', () => {
  const backendDir = path.join(__dirname, '..');
  const readme = fs.readFileSync(path.join(backendDir, 'README.md'), 'utf8');
  const envExample = fs.readFileSync(
    path.join(backendDir, '.env.example'), 'utf8',
  );
  const api = fs.readFileSync(
    path.join(backendDir, '..', 'docs', 'api.md'), 'utf8',
  );
  const deployment = fs.readFileSync(
    path.join(backendDir, '..', 'DEPLOYMENT.md'), 'utf8',
  );

  for (const doc of [readme, api]) {
    assert.doesNotMatch(doc, /health[^\n]*exempt/i);
    assert.match(doc, /health[^\n]*own (token )?bucket/i);
    assert.match(doc, /\/api\/webhooks\/:id\/test[^\n]*202/);
    assert.match(doc, /HEAD/);
    assert.match(doc, /unknown query parameter/i);
    assert.match(doc, /WWW-Authenticate/);
    assert.match(doc, /Retry-After/);
  }
  assert.doesNotMatch(readme, /test-ping endpoint waits/);
  for (const name of [
    'RATE_LIMIT_MAX_BUCKETS',
    'MAX_CONNECTIONS',
    'WEBHOOK_MAX_PENDING_PER_WEBHOOK',
    'WEBHOOK_REQUIRE_HTTPS',
  ]) {
    assert.match(readme, new RegExp(name), `README config table: ${name}`);
    assert.match(envExample, new RegExp(name), `.env.example: ${name}`);
  }
  for (const name of ['p2.test.js', 'p3.test.js', 'p4.test.js',
    'p5.test.js', 'p6.test.js']) {
    assert.match(readme, new RegExp(name.replace('.', '\\.')), `Layout: ${name}`);
  }
  assert.match(deployment, /at deployment time/i);
});
