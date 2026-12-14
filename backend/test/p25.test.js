'use strict';

// Conditional reads were half-implemented: If-None-Match
// revalidated with 304, but If-Match on a GET/HEAD was ignored
// entirely -- a stale tag, a weak tag and a malformed header
// all answered 200 with the new body, and a stale If-Match
// beside a matching If-None-Match answered 304. RFC 9110
// section 13.2.2 requires If-Match to be evaluated first, so
// a client that asked for the body only while it is still the
// version it read now gets 412 when it has moved on, with the
// same strict header parsing the subscription writes already
// had. The OpenAPI document likewise declared neither the
// conditional parameters nor 304/412 on any read operation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const silent = { log() {}, warn() {}, error() {} };
const STALE = `"${'0'.repeat(64)}"`;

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
  return { app, port: address.port };
}

function raw(port, method, route, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: route, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const json = (res) => JSON.parse(res.body.toString('utf8'));

test('If-Match guards reads against a moved-on representation', async (t) => {
  const { port } = await startApp(t);
  const created = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json',
  }, JSON.stringify({ url: 'http://127.0.0.1:9/hook' }));
  assert.equal(created.status, 201);
  const hook = json(created);
  const read = await raw(port, 'GET', `/api/webhooks/${hook.id}`);
  const etag = read.headers.etag;
  assert.match(etag, /^"[0-9a-f]{64}"$/);

  // The version read, `*`, and a list naming it all serve.
  for (const header of [etag, '*', `${STALE}, ${etag}`]) {
    const served = await raw(port, 'GET', `/api/webhooks/${hook.id}`,
      { 'if-match': header });
    assert.equal(served.status, 200, header);
    assert.equal(served.headers.etag, etag);
  }

  // Someone else edits the subscription: the held tag is now
  // stale, and the read is refused with the current validator
  // instead of silently serving the new body.
  const patched = await raw(port, 'PATCH', `/api/webhooks/${hook.id}`, {
    'content-type': 'application/json',
  }, JSON.stringify({ active: false }));
  assert.equal(patched.status, 200);
  const current = patched.headers.etag;
  assert.notEqual(current, etag);

  const refused = await raw(port, 'GET', `/api/webhooks/${hook.id}`,
    { 'if-match': etag });
  assert.equal(refused.status, 412);
  assert.equal(json(refused).error.code, 'precondition_failed');
  assert.equal(json(refused).error.param, 'if-match');
  assert.equal(refused.headers.etag, current);
  assert.equal(refused.headers['cache-control'], 'no-store');

  // Strong comparison: the weak spelling of the current tag
  // never matches, on reads as on writes.
  const weak = await raw(port, 'GET', `/api/webhooks/${hook.id}`,
    { 'if-match': `W/${current}` });
  assert.equal(weak.status, 412);

  // HEAD is guarded the same way, with no body either way.
  const head = await raw(port, 'HEAD', `/api/webhooks/${hook.id}`,
    { 'if-match': etag });
  assert.equal(head.status, 412);
  assert.equal(head.body.length, 0);

  // If-Match is evaluated before If-None-Match: a stale
  // If-Match beside a matching If-None-Match is 412, not the
  // 304 the revalidation alone would have answered; a
  // matching pair still revalidates to 304.
  const precedence = await raw(port, 'GET', `/api/webhooks/${hook.id}`, {
    'if-match': etag, 'if-none-match': current,
  });
  assert.equal(precedence.status, 412);
  const revalidated = await raw(port, 'GET', `/api/webhooks/${hook.id}`, {
    'if-match': current, 'if-none-match': current,
  });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.body.length, 0);

  // A refused list page carries no paging links for a page
  // the caller was not given.
  const page = await raw(port, 'GET', '/api/deals?limit=1',
    { 'if-match': STALE });
  assert.equal(page.status, 412);
  assert.equal(page.headers.link, undefined);
  assert.match(page.headers.etag, /^"[0-9a-f]{64}"$/);
});

test('malformed precondition headers are a 400 on reads too', async (t) => {
  const { port } = await startApp(t);
  const read = await raw(port, 'GET', '/api/deals?limit=1');
  const etag = read.headers.etag;

  for (const name of ['if-match', 'if-none-match']) {
    const refused = await raw(port, 'GET', '/api/deals?limit=1',
      { [name]: 'not-an-etag' });
    assert.equal(refused.status, 400, name);
    assert.equal(json(refused).error.param, name);
  }
  // The malformed If-Match is judged first: it is a 400 even
  // beside an If-None-Match that would have answered 304.
  const precedence = await raw(port, 'GET', '/api/deals?limit=1', {
    'if-match': 'not-an-etag', 'if-none-match': etag,
  });
  assert.equal(precedence.status, 400);
  assert.equal(json(precedence).error.param, 'if-match');

  // Existence is answered before any validator exists: a
  // missing deal stays 404 whatever If-Match says.
  for (const header of ['*', STALE]) {
    const missing = await raw(port, 'GET', '/api/deals/999999',
      { 'if-match': header });
    assert.equal(missing.status, 404, header);
  }

  // /metrics is never conditional -- its counters move with
  // every request -- so a precondition there changes nothing.
  const metrics = await raw(port, 'GET', '/metrics',
    { 'if-match': STALE, accept: 'application/json' });
  assert.equal(metrics.status, 200);
  assert.equal(metrics.headers.etag, undefined);
});

test('either coding variant of the validator satisfies If-Match', async (t) => {
  const { port } = await startApp(t);
  // The OpenAPI document is large enough to gzip, so it has
  // both variants of the validator in play.
  const identity = await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'identity' });
  const gzipped = await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'gzip' });
  assert.equal(gzipped.headers['content-encoding'], 'gzip');
  assert.notEqual(gzipped.headers.etag, identity.headers.etag);

  // A client that read the identity form can guard a gzip
  // read with it, and the other way round: both tags name
  // the same body, as on the subscription writes.
  const crossGzip = await raw(port, 'GET', '/api/openapi.json', {
    'accept-encoding': 'gzip', 'if-match': identity.headers.etag,
  });
  assert.equal(crossGzip.status, 200);
  const crossIdentity = await raw(port, 'GET', '/api/openapi.json', {
    'accept-encoding': 'identity', 'if-match': gzipped.headers.etag,
  });
  assert.equal(crossIdentity.status, 200);

  // A tag for some other body still refuses under either
  // coding.
  const refused = await raw(port, 'GET', '/api/openapi.json', {
    'accept-encoding': 'gzip', 'if-match': STALE,
  });
  assert.equal(refused.status, 412);
  assert.equal(refused.headers.etag, gzipped.headers.etag);
});

test('OpenAPI and README describe conditional reads', async (t) => {
  const { port } = await startApp(t);
  const doc = json(await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'identity' }));

  assert.match(doc.info.description, /412 to an If-Match/);
  assert.match(
    doc.components.parameters.IfMatch.description, /on a read/);
  assert.match(
    doc.components.parameters.IfNoneMatch.description, /bodyless 304/);

  // Every read operation but /metrics declares both
  // precondition parameters and the 304/412 answers; metrics
  // declares neither, matching the server.
  for (const [route, operations] of Object.entries(doc.paths)) {
    if (!operations.get) continue;
    const params = (operations.get.parameters || [])
      .map((param) => param.$ref).filter(Boolean);
    if (route === '/metrics') {
      assert.ok(!params.includes('#/components/parameters/IfMatch'));
      assert.equal(operations.get.responses[304], undefined);
      assert.equal(operations.get.responses[412], undefined);
      continue;
    }
    assert.ok(
      params.includes('#/components/parameters/IfMatch'), route);
    assert.ok(
      params.includes('#/components/parameters/IfNoneMatch'), route);
    assert.ok(operations.get.responses[304], route);
    assert.deepEqual(operations.get.responses[412],
      { $ref: '#/components/responses/PreconditionFailed' }, route);
  }

  const readme = fs.readFileSync(
    path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /`If-Match` is evaluated on reads/);
  assert.match(readme, /412 precondition_failed/);
});
