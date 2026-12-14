'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'none'",
  'permissions-policy':
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), ' +
    'magnetometer=(), microphone=(), payment=(), usb=()',
  'cross-origin-resource-policy': 'same-origin',
};

function capturingLogger() {
  const lines = [];
  return {
    lines,
    log(line) { lines.push(String(line)); },
    warn() {},
    error() {},
    access() {
      return lines
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.event === 'access');
    },
  };
}

const silent = { log() {}, warn() {}, error() {} };

async function startApp(overrides = {}, logger = silent) {
  const config = loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 10,
    webhookTimeoutMs: 1000,
  }, overrides));
  const app = await createApp(config, logger);
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

function assertSecurityHeaders(headers, label) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(headers.get(name), value, `${label}: ${name}`);
  }
}

// ------------------------------------------------------------------
// Structured access log and server-generated request ids
// ------------------------------------------------------------------

test('access log is structured; request_id is server-generated', async (t) => {
  const logger = capturingLogger();
  const { app, base } = await startApp({}, logger);
  t.after(() => app.close());

  const first = await fetch(`${base}/api/deals?limit=1&q=secret-term`, {
    headers: { 'x-request-id': 'client-abc' },
  });
  assert.equal(first.status, 200);
  await first.json();
  const second = await fetch(`${base}/api/deals/999999`, {
    headers: { 'x-request-id': 'client-abc' },
  });
  assert.equal(second.status, 404);
  await second.json();
  const anonymous = await fetch(`${base}/health/live`);
  await anonymous.json();
  const unusable = await fetch(`${base}/health/live`, {
    headers: { 'x-request-id': 'bad id with spaces' },
  });
  await unusable.json();

  // Same caller id, distinct server ids; caller id echoed apart.
  assert.match(first.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.match(second.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.notEqual(
    first.headers.get('x-request-id'),
    second.headers.get('x-request-id'),
  );
  assert.equal(first.headers.get('x-client-request-id'), 'client-abc');
  assert.equal(anonymous.headers.get('x-client-request-id'), null);
  assert.equal(unusable.headers.get('x-client-request-id'), null);

  const entries = logger.access();
  assert.equal(entries.length, 4);
  const [deals, missing, live, dropped] = entries;
  assert.equal(deals.method, 'GET');
  // Pathname only: the query string never reaches the log.
  assert.equal(deals.path, '/api/deals');
  assert.ok(!JSON.stringify(entries).includes('secret-term'));
  assert.equal(deals.status, 200);
  assert.equal(typeof deals.duration_ms, 'number');
  assert.ok(deals.duration_ms >= 0);
  assert.equal(deals.request_id, first.headers.get('x-request-id'));
  assert.equal(deals.client_request_id, 'client-abc');
  assert.ok(deals.ts);
  assert.equal(missing.path, '/api/deals/999999');
  assert.equal(missing.status, 404);
  assert.equal(missing.request_id, second.headers.get('x-request-id'));
  assert.equal(missing.client_request_id, 'client-abc');
  assert.equal(live.client_request_id, null);
  // An unusable caller id is recorded as absent, not reflected.
  assert.equal(dropped.client_request_id, null);
});

// ------------------------------------------------------------------
// /metrics counters
// ------------------------------------------------------------------

test('GET /metrics serves counters as JSON and Prometheus text', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  assert.equal((await fetch(`${base}/api/deals?limit=1`)).status, 200);
  assert.equal((await fetch(`${base}/api/deals/999998`)).status, 404);
  assert.equal((await fetch(`${base}/api/deals/999999`)).status, 404);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal(
    (await fetch(`${base}/api/stats`, { method: 'POST' })).status, 405,
  );

  const json = await fetch(`${base}/metrics`, {
    headers: { accept: 'application/json' },
  });
  assert.equal(json.status, 200);
  assertSecurityHeaders(json.headers, 'metrics json');
  assert.ok(json.headers.get('x-ratelimit-limit'));
  const body = await json.json();
  // The scrape itself is not counted yet; the next one counts it.
  assert.equal(body.requests_total, 5);
  assert.equal(body.client_errors_total, 4);
  assert.equal(body.server_errors_total, 0);
  assert.equal(body.rate_limited_total, 0);
  assert.deepEqual(body.requests_by_status, { 200: 1, 404: 3, 405: 1 });
  assert.equal(body.requests_by_method.GET, 4);
  assert.equal(body.requests_by_method.POST, 1);
  // Per-id paths aggregate into one route template series.
  assert.equal(body.requests_by_route['/api/deals/:id'], 2);
  assert.equal(body.requests_by_route.unknown, 1);
  assert.equal(body.request_duration_ms.count, 5);
  assert.ok(body.request_duration_ms.sum >= 0);
  assert.ok(body.request_duration_ms.max >= 0);
  assert.ok(body.uptime_seconds >= 0);
  const dealSeries = body.series.find(
    (entry) => entry.route === '/api/deals/:id' && entry.status === 404,
  );
  assert.deepEqual(dealSeries, {
    method: 'GET', route: '/api/deals/:id', status: 404, count: 2,
  });

  const text = await fetch(`${base}/metrics`);
  assert.equal(text.status, 200);
  assert.match(text.headers.get('content-type'), /^text\/plain/);
  assert.equal(text.headers.get('cache-control'), 'no-store');
  const rendered = await text.text();
  assert.match(rendered, /# TYPE http_requests_total counter/);
  assert.match(
    rendered,
    /http_requests_total\{method="GET",route="\/api\/deals\/:id",status="404"\} 2/,
  );
  // The JSON scrape above is counted by now.
  assert.match(
    rendered,
    /http_requests_total\{method="GET",route="\/metrics",status="200"\} 1/,
  );
  assert.match(rendered, /http_request_duration_ms_count 6/);
  assert.match(rendered, /process_uptime_seconds \d+/);

  const head = await fetch(`${base}/metrics`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get('content-length')) > 0);
  assert.equal(await head.text(), '');

  const unknownQuery = await fetch(`${base}/metrics?verbose=1`);
  assert.equal(unknownQuery.status, 400);
  assert.equal((await unknownQuery.json()).error.param, 'verbose');

  const wrongMethod = await fetch(`${base}/metrics`, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow'), /GET, HEAD, OPTIONS/);
  await wrongMethod.json();

  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes('GET /metrics'));
});

// ------------------------------------------------------------------
// Offset cap
// ------------------------------------------------------------------

test('offset is capped at 10000 on every list route', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const atCap = await fetch(`${base}/api/deals?limit=1&offset=10000`);
  assert.equal(atCap.status, 200);
  const atCapBody = await atCap.json();
  assert.equal(atCapBody.offset, 10000);
  assert.deepEqual(atCapBody.deals, []);

  const buyer = '0x1111111111111111111111111111111111111111';
  const overCap = [
    '/api/deals?offset=10001',
    '/api/open?offset=10001',
    '/api/activity?offset=10001',
    '/api/actionable?offset=10001',
    '/api/webhooks?offset=10001',
    `/api/users/${buyer}/deals?offset=10001`,
    '/api/deals?offset=99999999999999999999999',
  ];
  for (const route of overCap) {
    const response = await fetch(base + route);
    assert.equal(response.status, 400, route);
    const body = await response.json();
    assert.equal(body.error.param, 'offset', route);
    assert.match(body.error.message, /at most 10000/, route);
    assertSecurityHeaders(response.headers, route);
  }

  // Deliveries paging shares the cap.
  const created = await fetch(`${base}/api/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/hook' }),
  });
  assert.equal(created.status, 201);
  const webhook = await created.json();
  const deliveries = await fetch(
    `${base}/api/webhooks/${webhook.id}/deliveries?offset=10001`,
  );
  assert.equal(deliveries.status, 400);
  assert.equal((await deliveries.json()).error.param, 'offset');
});

// ------------------------------------------------------------------
// Security headers on every response
// ------------------------------------------------------------------

test('security headers ride success, error, 204, 304 and early 400', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const ok = await fetch(`${base}/api/stats`);
  assert.equal(ok.status, 200);
  assertSecurityHeaders(ok.headers, '200');
  const etag = ok.headers.get('etag');
  await ok.json();

  const notModified = await fetch(`${base}/api/stats`, {
    headers: { 'if-none-match': etag },
  });
  assert.equal(notModified.status, 304);
  assertSecurityHeaders(notModified.headers, '304');
  await notModified.text();

  // Refused before routing (bad percent-encoding): still headed.
  const early = await fetch(`${base}/api/deals/%zz`);
  assert.equal(early.status, 400);
  assertSecurityHeaders(early.headers, 'early 400');
  assert.match(early.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  await early.json();

  const missing = await fetch(`${base}/nope`);
  assert.equal(missing.status, 404);
  assertSecurityHeaders(missing.headers, '404');
  await missing.json();

  const wrongMethod = await fetch(`${base}/api/stats`, { method: 'PUT' });
  assert.equal(wrongMethod.status, 405);
  assertSecurityHeaders(wrongMethod.headers, '405');
  await wrongMethod.json();

  const options = await fetch(`${base}/api/deals`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assertSecurityHeaders(options.headers, 'OPTIONS 204');
  await options.text();

  const head = await fetch(`${base}/health/live`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assertSecurityHeaders(head.headers, 'HEAD');
  await head.text();
});

test('a request too malformed to route still gets security headers', async (t) => {
  const logger = capturingLogger();
  const { app, base } = await startApp({}, logger);
  t.after(() => app.close());
  const port = app.server.address().port;

  const raw = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.end('GARBAGE\r\n\r\n');
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
  const [head, body] = raw.split('\r\n\r\n');
  assert.match(head, /^HTTP\/1\.1 400 /);
  const headers = new Map(
    head.split('\r\n').slice(1).map((line) => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
    }),
  );
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(headers.get(name), value, name);
  }
  assert.match(headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  const parsed = JSON.parse(body);
  assert.equal(parsed.request_id, headers.get('x-request-id'));
  assert.equal(parsed.error.code, 'bad_request');

  // Counted and logged like any other request.
  const entries = logger.access();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 400);
  assert.equal(entries[0].request_id, headers.get('x-request-id'));
  const metrics = await (await fetch(`${base}/metrics`, {
    headers: { accept: 'application/json' },
  })).json();
  assert.equal(metrics.requests_total, 1);
  assert.equal(metrics.requests_by_route.unknown, 1);
});

// ------------------------------------------------------------------
// x-ratelimit-* on success
// ------------------------------------------------------------------

test('successful responses carry x-ratelimit-* headers', async (t) => {
  const { app, base } = await startApp({
    rateLimitCapacity: 3,
    rateLimitRefillPerSecond: 1,
  });
  t.after(() => app.close());

  const first = await fetch(`${base}/api/stats`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-ratelimit-limit'), '3');
  assert.equal(first.headers.get('x-ratelimit-remaining'), '2');
  assert.ok(
    Number(first.headers.get('x-ratelimit-reset'))
      >= Math.floor(Date.now() / 1000),
  );
  const etag = first.headers.get('etag');
  await first.json();

  const second = await fetch(`${base}/api/stats`, {
    headers: { 'if-none-match': etag },
  });
  assert.equal(second.status, 304);
  assert.equal(second.headers.get('x-ratelimit-remaining'), '1');
  await second.text();

  // Errors after the limiter carry the same trio.
  const missing = await fetch(`${base}/api/deals/999999`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('x-ratelimit-limit'), '3');
  assert.equal(missing.headers.get('x-ratelimit-remaining'), '0');
  await missing.json();

  const limited = await fetch(`${base}/api/stats`);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('x-ratelimit-limit'), '3');
  assert.equal(limited.headers.get('x-ratelimit-remaining'), '0');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  await limited.json();

  // The probe bucket is untouched by the spent API bucket, and
  // its successes report their own allowance.
  const live = await fetch(`${base}/health/live`);
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('x-ratelimit-limit'), '3');
  assert.equal(live.headers.get('x-ratelimit-remaining'), '2');
  await live.json();

  const options = await fetch(`${base}/health/live`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('x-ratelimit-remaining'), '1');
  await options.text();
});

// ------------------------------------------------------------------
// Documentation stays in step
// ------------------------------------------------------------------

test('docs describe metrics, access log, offset cap and headers', () => {
  const readme = fs.readFileSync(
    path.join(__dirname, '..', 'README.md'),
    'utf8',
  );
  assert.match(readme, /GET \/metrics/);
  assert.match(readme, /client_request_id/);
  assert.match(readme, /offset[^.\n]*10000/i);
  assert.match(readme, /content-security-policy/i);
  assert.match(readme, /permissions-policy/i);
  assert.match(readme, /cross-origin-resource-policy/i);
  assert.match(readme, /p18\.test\.js/);
});
