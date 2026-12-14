'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const silent = { log() {}, warn() {}, error() {} };
const API_KEY = 'a-long-enough-key';

async function startApp(t, overrides = {}) {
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
  const app = await createApp(config, silent);
  const address = await app.listen();
  t.after(() => app.close());
  return { app, port: address.port, base: `http://127.0.0.1:${address.port}` };
}

async function request(base, method, route, payload, headers = {}) {
  const response = await fetch(base + route, {
    method,
    headers: payload === undefined
      ? headers
      : { 'content-type': 'application/json', ...headers },
    body: payload === undefined
      ? undefined
      : typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
  };
}

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.end(text));
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
    setTimeout(() => {
      socket.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    }, 2000).unref();
  });
}

async function createWebhook(base, headers = {}) {
  const created = await request(
    base, 'POST', '/api/webhooks', { url: 'http://127.0.0.1:9/hook' }, headers,
  );
  assert.equal(created.status, 201);
  return created.body;
}

// ------------------------------------------------------------------
// Pre-routing refusals are metered and carry the rate-limit trio
// ------------------------------------------------------------------

test('bad Host and malformed paths draw from the rate-limit bucket', async (t) => {
  const { port } = await startApp(t, {
    rateLimitCapacity: 2,
    rateLimitRefillPerSecond: 1,
    corsOrigin: 'https://app.example.com',
  });
  const badHost = (route) => rawRequest(port,
    `GET ${route} HTTP/1.1\r\nHost: evil.example.com\r\n` +
    'Origin: https://app.example.com\r\nConnection: close\r\n\r\n');

  const first = await badHost('/api/stats');
  assert.match(first, /^HTTP\/1\.1 421 /);
  assert.match(first, /x-ratelimit-limit: 2/);
  assert.match(first, /x-ratelimit-remaining: 1/);
  assert.match(first, /x-ratelimit-reset: \d+/);
  // An allowlisted browser origin can read the refusal.
  assert.match(first, /access-control-allow-origin: https:\/\/app\.example\.com/);

  const second = await badHost('/api/deals/%zz');
  assert.match(second, /^HTTP\/1\.1 421 /);
  assert.match(second, /x-ratelimit-remaining: 0/);

  // The bucket is spent by refusals alone: the next request is
  // the usual 429, not another unmetered 421.
  const third = await badHost('/api/stats');
  assert.match(third, /^HTTP\/1\.1 429 /);
  assert.match(third, /retry-after: \d+/);
  assert.match(third, /"code":"rate_limited"/);
});

test('a refused probe path spends the health bucket, not the API bucket', async (t) => {
  const { port, base } = await startApp(t, {
    rateLimitCapacity: 1,
    rateLimitRefillPerSecond: 1,
  });
  const refused = await rawRequest(port,
    'GET /health/live HTTP/1.1\r\nHost: evil.example.com\r\n' +
    'Connection: close\r\n\r\n');
  assert.match(refused, /^HTTP\/1\.1 421 /);
  assert.match(refused, /x-ratelimit-remaining: 0/);

  const live = await request(base, 'GET', '/health/live');
  assert.equal(live.status, 429);
  const stats = await request(base, 'GET', '/api/stats');
  assert.equal(stats.status, 200);
});

test('requests too malformed to route are metered too', async (t) => {
  const { port } = await startApp(t, {
    rateLimitCapacity: 1,
    rateLimitRefillPerSecond: 1,
  });
  const first = await rawRequest(port, 'GARBAGE\r\n\r\n');
  assert.match(first, /^HTTP\/1\.1 400 /);
  assert.match(first, /x-ratelimit-limit: 1/);
  assert.match(first, /x-ratelimit-remaining: 0/);

  const second = await rawRequest(port, 'GARBAGE\r\n\r\n');
  assert.match(second, /^HTTP\/1\.1 429 /);
  assert.match(second, /retry-after: \d+/);
  assert.match(second, /"code":"rate_limited"/);
});

// ------------------------------------------------------------------
// PATCH / DELETE idempotency
// ------------------------------------------------------------------

test('keyed PATCH replays instead of re-applying the edit', async (t) => {
  const { base } = await startApp(t);
  const webhook = await createWebhook(base);
  const route = `/api/webhooks/${webhook.id}`;

  const disabled = await request(base, 'PATCH', route,
    { active: false }, { 'idempotency-key': 'patch-1' });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.active, false);
  assert.equal(disabled.headers.get('idempotent-replay'), null);

  const enabled = await request(base, 'PATCH', route, { active: true });
  assert.equal(enabled.body.active, true);

  // The retry replays the stored answer; it does not disable
  // the subscription a second time over the re-enable.
  const replay = await request(base, 'PATCH', route,
    { active: false }, { 'idempotency-key': 'patch-1' });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  assert.equal(replay.body.active, false);
  const current = await request(base, 'GET', route);
  assert.equal(current.body.active, true);

  const conflict = await request(base, 'PATCH', route,
    { active: true }, { 'idempotency-key': 'patch-1' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'idempotency_conflict');
  assert.equal(conflict.body.error.param, 'idempotency-key');

  const malformed = await request(base, 'PATCH', route,
    { active: true }, { 'idempotency-key': 'has space' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.param, 'idempotency-key');
});

test('keyed PATCH still replays after the subscription is deleted', async (t) => {
  const { base } = await startApp(t);
  const webhook = await createWebhook(base);
  const route = `/api/webhooks/${webhook.id}`;

  const patched = await request(base, 'PATCH', route,
    { events: ['activity'] }, { 'idempotency-key': 'patch-gone' });
  assert.equal(patched.status, 200);
  const deleted = await request(base, 'DELETE', route);
  assert.equal(deleted.status, 200);

  const replay = await request(base, 'PATCH', route,
    { events: ['activity'] }, { 'idempotency-key': 'patch-gone' });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  assert.deepEqual(replay.body.events, ['activity']);

  const gone = await request(base, 'GET', route);
  assert.equal(gone.status, 404);
});

test('keyed DELETE replays its receipt; unkeyed repeat stays 404', async (t) => {
  const { base } = await startApp(t);
  const webhook = await createWebhook(base);
  const route = `/api/webhooks/${webhook.id}`;

  const deleted = await request(base, 'DELETE', route, undefined,
    { 'idempotency-key': 'delete-1' });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);

  const replay = await request(base, 'DELETE', route, undefined,
    { 'idempotency-key': 'delete-1' });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  assert.deepEqual(replay.body, deleted.body);

  const unkeyed = await request(base, 'DELETE', route);
  assert.equal(unkeyed.status, 404);

  // The key is bound to the body sent with it.
  const other = await createWebhook(base);
  const otherRoute = `/api/webhooks/${other.id}`;
  const first = await request(base, 'DELETE', otherRoute, {},
    { 'idempotency-key': 'delete-2' });
  assert.equal(first.status, 200);
  const conflict = await request(base, 'DELETE', otherRoute, { x: 1 },
    { 'idempotency-key': 'delete-2' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'idempotency_conflict');

  const third = await createWebhook(base);
  const notJson = await fetch(`${base}/api/webhooks/${third.id}`, {
    method: 'DELETE',
    headers: {
      'content-type': 'text/plain',
      'idempotency-key': 'delete-3',
    },
    body: 'not json',
  });
  assert.equal(notJson.status, 415);
  await notJson.json();
});

// ------------------------------------------------------------------
// If-Match optimistic concurrency
// ------------------------------------------------------------------

test('If-Match guards PATCH and DELETE against stale reads', async (t) => {
  const { base } = await startApp(t);
  const webhook = await createWebhook(base);
  const route = `/api/webhooks/${webhook.id}`;

  const read = await request(base, 'GET', route);
  const etag = read.headers.get('etag');
  assert.ok(etag);

  const stale = await request(base, 'PATCH', route,
    { events: ['activity'] }, { 'if-match': '"stale"' });
  assert.equal(stale.status, 412);
  assert.equal(stale.body.error.code, 'precondition_failed');
  assert.equal(stale.body.error.type, 'precondition_failed_error');
  assert.equal(stale.body.error.param, 'if-match');
  const unchanged = await request(base, 'GET', route);
  assert.deepEqual(unchanged.body.events, webhook.events);

  // Weak tags never satisfy a strong comparison.
  const weak = await request(base, 'PATCH', route,
    { events: ['activity'] }, { 'if-match': `W/${etag}` });
  assert.equal(weak.status, 412);

  const malformed = await request(base, 'PATCH', route,
    { events: ['activity'] }, { 'if-match': 'not-an-etag' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.param, 'if-match');

  const patched = await request(base, 'PATCH', route,
    { events: ['activity'] }, { 'if-match': etag });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.events, ['activity']);

  // The pre-patch ETag is stale now, for DELETE as well.
  const staleDelete = await request(base, 'DELETE', route, undefined,
    { 'if-match': etag });
  assert.equal(staleDelete.status, 412);
  assert.equal((await request(base, 'GET', route)).status, 200);

  const star = await request(base, 'PATCH', route,
    { active: true }, { 'if-match': '*' });
  assert.equal(star.status, 200);

  const fresh = await request(base, 'GET', route);
  const deleted = await request(base, 'DELETE', route, undefined,
    { 'if-match': fresh.headers.get('etag') });
  assert.equal(deleted.status, 200);
});

// ------------------------------------------------------------------
// Method verdicts do not depend on existence
// ------------------------------------------------------------------

test('wrong method and unknown shape answer alike for any webhook id', async (t) => {
  const { base } = await startApp(t, { webhookApiKey: API_KEY });
  const auth = { 'x-api-key': API_KEY };
  const webhook = await createWebhook(base, auth);

  for (const id of [webhook.id, 'no-such-id']) {
    const put = await request(base, 'PUT', `/api/webhooks/${id}`, {}, auth);
    assert.equal(put.status, 405, id);
    assert.match(put.headers.get('allow'), /PATCH/);
    const bogus = await request(base, 'GET', `/api/webhooks/${id}/bogus`,
      undefined, auth);
    assert.equal(bogus.status, 404, id);
    assert.match(bogus.body.error.message, /no route/);
  }

  // Like the collection route, a wrong method is a 405 even
  // without the API key; valid methods still auth first.
  const unauthPut = await request(base, 'PUT', `/api/webhooks/${webhook.id}`, {});
  assert.equal(unauthPut.status, 405);
  const unauthGet = await request(base, 'GET', `/api/webhooks/${webhook.id}`);
  assert.equal(unauthGet.status, 401);
});

// ------------------------------------------------------------------
// Duplicate JSON fields
// ------------------------------------------------------------------

test('duplicate top-level JSON fields are a 400 naming the field', async (t) => {
  const { base } = await startApp(t);

  const plain = await request(base, 'POST', '/api/webhooks',
    '{"url":"http://127.0.0.1:9/a","url":"http://127.0.0.1:9/b"}');
  assert.equal(plain.status, 400);
  assert.equal(plain.body.error.param, 'url');
  assert.match(plain.body.error.message, /duplicate field "url"/);

  // A unicode-escaped spelling is the same field.
  const escaped = await request(base, 'POST', '/api/webhooks',
    '{"url":"http://127.0.0.1:9/a","\\u0075rl":"http://127.0.0.1:9/b"}');
  assert.equal(escaped.status, 400);
  assert.equal(escaped.body.error.param, 'url');

  // Braces and quotes inside a string value are not fields.
  const inString = await request(base, 'POST', '/api/webhooks',
    '{"url":"http://127.0.0.1:9/hook","secret":' +
    '"a{b}\\"url\\":1cdefghijklmnopqrstuvwxyz"}');
  assert.notEqual(inString.body.error?.param, 'url');
});

// ------------------------------------------------------------------
// Delivery attempt header
// ------------------------------------------------------------------

test('deliveries carry a 1-based attempt header across retries', async (t) => {
  const attempts = [];
  const receiver = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      attempts.push(req.headers);
      res.writeHead(attempts.length === 1 ? 500 : 200);
      res.end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());

  const { base } = await startApp(t);
  const created = await request(base, 'POST', '/api/webhooks', {
    url: `http://127.0.0.1:${receiver.address().port}/hook`,
  });
  assert.equal(created.status, 201);
  const ping = await request(
    base, 'POST', `/api/webhooks/${created.body.id}/test`, {},
  );
  assert.equal(ping.status, 202);

  const deadline = Date.now() + 5000;
  while (attempts.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]['x-agent-escrow-attempt'], '1');
  assert.equal(attempts[1]['x-agent-escrow-attempt'], '2');
  assert.equal(
    attempts[0]['x-agent-escrow-delivery'],
    attempts[1]['x-agent-escrow-delivery'],
  );
});

// ------------------------------------------------------------------
// Documentation stays in step
// ------------------------------------------------------------------

test('OpenAPI and README describe PATCH/DELETE idempotency and If-Match', async (t) => {
  const { base } = await startApp(t);
  const doc = (await request(base, 'GET', '/api/openapi.json')).body;
  for (const method of ['patch', 'delete']) {
    const op = doc.paths['/api/webhooks/{id}'][method];
    const params = op.parameters.map((param) => param.$ref || param.name);
    assert.ok(params.some((name) => name.endsWith('IdempotencyKey')), method);
    assert.ok(params.some((name) => name.endsWith('IfMatch')), method);
    assert.ok(op.responses['412'], method);
  }
  const types = doc.components.schemas.Error.properties.error
    .properties.type.enum;
  assert.ok(types.includes('precondition_failed_error'));

  const readme = fs.readFileSync(
    path.join(__dirname, '..', 'README.md'), 'utf8',
  );
  assert.match(readme, /If-Match/);
  assert.match(readme, /x-agent-escrow-attempt/);
  assert.match(readme, /p21\.test\.js/);
});
