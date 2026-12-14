'use strict';

// Stripe/GitHub API conventions the earlier rounds had not
// covered: the operator key as Authorization: Bearer (not only
// x-api-key), coded request bodies (Content-Encoding gzip /
// deflate / br, decoded under the same size cap), Link
// rel="prev"/"first" beside rel="next", an ETag on subscription
// create/PATCH answers so read-modify-write needs no extra GET,
// and If-None-Match as a write precondition beside If-Match.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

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

async function createWebhook(port, headers = {}, body) {
  const created = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json', ...headers,
  }, body ?? JSON.stringify({ url: 'http://127.0.0.1:9/hook' }));
  assert.equal(created.status, 201, created.body.toString('utf8'));
  return { res: created, body: json(created) };
}

function linkRels(header) {
  const rels = {};
  for (const part of String(header || '').split(', ')) {
    const match = part.match(/^<([^>]+)>; rel="([^"]+)"$/);
    if (match) rels[match[2]] = match[1];
  }
  return rels;
}

test('operator key works as Bearer; conflicting spellings are refused', async (t) => {
  const { port } = await startApp(t, {
    webhookApiKey: API_KEY,
    corsOrigin: 'https://app.example.com',
  });

  const bearer = await raw(port, 'GET', '/api/webhooks',
    { authorization: `Bearer ${API_KEY}` });
  assert.equal(bearer.status, 200);
  // Scheme spelling is case-insensitive, per RFC 9110.
  const lower = await raw(port, 'GET', '/api/webhooks',
    { authorization: `bearer ${API_KEY}` });
  assert.equal(lower.status, 200);
  // Both spellings, agreeing, are fine.
  const both = await raw(port, 'GET', '/api/webhooks', {
    'x-api-key': API_KEY, authorization: `Bearer ${API_KEY}`,
  });
  assert.equal(both.status, 200);

  const wrongBearer = await raw(port, 'GET', '/api/webhooks',
    { authorization: 'Bearer wrong-key-entirely' });
  assert.equal(wrongBearer.status, 401);
  assert.equal(json(wrongBearer).error.param, 'authorization');
  // Both challenges ride the 401, one per spelling (the HTTP
  // client coalesces the two header lines into one string).
  const challenges = wrongBearer.headers['www-authenticate'];
  assert.match(challenges, /^ApiKey realm="agent-escrow-backend"/);
  assert.match(challenges, /Bearer realm="agent-escrow-backend"/);

  // A correct x-api-key does not rescue a wrong Bearer: which
  // credential the caller meant is ambiguous.
  const conflict = await raw(port, 'GET', '/api/webhooks', {
    'x-api-key': API_KEY, authorization: 'Bearer wrong-key-entirely',
  });
  assert.equal(conflict.status, 401);
  const conflictReverse = await raw(port, 'GET', '/api/webhooks', {
    'x-api-key': 'wrong-key-entirely',
    authorization: `Bearer ${API_KEY}`,
  });
  assert.equal(conflictReverse.status, 401);

  // A non-Bearer Authorization is not a credential attempt for
  // this API; alone it still answers 401 naming x-api-key.
  const basic = await raw(port, 'GET', '/api/webhooks',
    { authorization: 'Basic dXNlcjpwYXNz' });
  assert.equal(basic.status, 401);
  assert.equal(json(basic).error.param, 'x-api-key');
  const basicWithKey = await raw(port, 'GET', '/api/webhooks', {
    'x-api-key': API_KEY, authorization: 'Basic dXNlcjpwYXNz',
  });
  assert.equal(basicWithKey.status, 200);

  // Bearer also authenticates writes, and CORS preflight allows
  // a browser client to send the header at all.
  const { body: hook } = await createWebhook(port,
    { authorization: `Bearer ${API_KEY}` });
  assert.ok(hook.id);
  const preflight = await raw(port, 'OPTIONS', '/api/webhooks', {
    origin: 'https://app.example.com',
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'authorization',
  });
  assert.equal(preflight.status, 204);
  assert.match(
    preflight.headers['access-control-allow-headers'], /authorization/);
});

test('coded request bodies decode under the decoded-size cap', async (t) => {
  const { port } = await startApp(t);
  const payload = JSON.stringify({ url: 'http://127.0.0.1:9/hook' });

  for (const [coding, encode] of [
    ['gzip', (bytes) => zlib.gzipSync(bytes)],
    ['x-gzip', (bytes) => zlib.gzipSync(bytes)],
    ['deflate', (bytes) => zlib.deflateSync(bytes)],
    ['deflate', (bytes) => zlib.deflateRawSync(bytes)],
    ['br', (bytes) => zlib.brotliCompressSync(bytes)],
    ['identity', (bytes) => bytes],
    // Codings listed in application order are removed in
    // reverse: gzip applied first, then br.
    ['gzip, br', (bytes) => zlib.brotliCompressSync(zlib.gzipSync(bytes))],
  ]) {
    const { body: hook } = await createWebhook(port,
      { 'content-encoding': coding }, encode(Buffer.from(payload)));
    assert.ok(hook.id, coding);
  }

  // An unknown coding is a 415 naming the header, not a JSON
  // parse failure against compressed bytes.
  const unknown = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json', 'content-encoding': 'zstd',
  }, Buffer.from(payload));
  assert.equal(unknown.status, 415);
  assert.equal(json(unknown).error.code, 'unsupported_media_type');
  assert.equal(json(unknown).error.param, 'content-encoding');

  // Bytes that are not the coding they claim are a 400.
  const corrupt = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json', 'content-encoding': 'gzip',
  }, Buffer.from('this is not gzip data'));
  assert.equal(corrupt.status, 400);
  assert.equal(json(corrupt).error.param, 'content-encoding');

  // The cap binds the decoded body: a few hundred wire bytes
  // expanding past 64 KiB are a 413, not a parsed body.
  const bomb = zlib.gzipSync(Buffer.from(JSON.stringify({
    url: 'http://127.0.0.1:9/hook', pad: 'a'.repeat(200 * 1024),
  })));
  assert.ok(bomb.length < 64 * 1024);
  const tooLarge = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json', 'content-encoding': 'gzip',
  }, bomb);
  assert.equal(tooLarge.status, 413);
  assert.equal(json(tooLarge).error.code, 'payload_too_large');

  // Optional-body routes decode too: a gzipped empty object
  // queues a test delivery, and gzip of nothing is the absent
  // body.
  const { body: hook } = await createWebhook(port);
  const queued = await raw(port, 'POST', `/api/webhooks/${hook.id}/test`, {
    'content-type': 'application/json', 'content-encoding': 'gzip',
  }, zlib.gzipSync(Buffer.from('{}')));
  assert.equal(queued.status, 202);
  const emptyCoded = await raw(port, 'POST',
    `/api/webhooks/${hook.id}/test`, {
      'content-type': 'application/json', 'content-encoding': 'gzip',
    }, zlib.gzipSync(Buffer.alloc(0)));
  assert.equal(emptyCoded.status, 202);
});

test('Link carries prev and first beside next', async (t) => {
  const { port } = await startApp(t);

  // Offset paging: page two links back and to the start, with
  // the caller's filters carried over.
  const second = await raw(port, 'GET',
    '/api/deals?limit=2&offset=2&sort=amount_desc');
  assert.equal(second.status, 200);
  const rels = linkRels(second.headers.link);
  assert.ok(rels.next && rels.prev && rels.first, second.headers.link);
  const prev = new URL(rels.prev, 'http://localhost');
  assert.equal(prev.searchParams.get('offset'), '0');
  assert.equal(prev.searchParams.get('sort'), 'amount_desc');
  assert.equal(prev.searchParams.get('limit'), '2');
  const first = new URL(rels.first, 'http://localhost');
  assert.equal(first.searchParams.get('offset'), null);
  assert.equal(first.searchParams.get('cursor'), null);
  assert.equal(first.searchParams.get('sort'), 'amount_desc');

  // Following prev returns the first page's rows.
  const firstPage = await raw(port, 'GET', '/api/deals?limit=2');
  const back = await raw(port, 'GET', rels.prev.replace(
    'sort=amount_desc', 'sort=newest'));
  assert.deepEqual(
    json(back).deals.map((deal) => deal.deal_id),
    json(firstPage).deals.map((deal) => deal.deal_id));

  // The last offset page still links prev/first, just no next.
  const total = json(firstPage).total;
  const last = await raw(port, 'GET',
    `/api/deals?limit=2&offset=${total - 1}`);
  const lastRels = linkRels(last.headers.link);
  assert.equal(lastRels.next, undefined);
  assert.ok(lastRels.prev && lastRels.first, last.headers.link);

  // Cursor paging: first is nameable, prev is not.
  const pageOne = await raw(port, 'GET', '/api/deals?limit=2');
  const next = linkRels(pageOne.headers.link).next;
  const pageTwo = await raw(port, 'GET', next);
  const cursorRels = linkRels(pageTwo.headers.link);
  assert.ok(cursorRels.first, pageTwo.headers.link);
  assert.equal(cursorRels.prev, undefined);
  const cursorFirst = new URL(cursorRels.first, 'http://localhost');
  assert.equal(cursorFirst.searchParams.get('cursor'), null);
  assert.equal(cursorFirst.searchParams.get('limit'), '2');
});

test('create and PATCH answers carry the GET ETag for the next write', async (t) => {
  const { port } = await startApp(t);

  const { res: created, body: hook } = await createWebhook(port,
    { 'idempotency-key': 'etag-create-1' });
  const createEtag = created.headers.etag;
  assert.match(createEtag, /^"[0-9a-f]{64}"$/);
  const read = await raw(port, 'GET', `/api/webhooks/${hook.id}`);
  assert.equal(read.headers.etag, createEtag);

  // The idempotent replay carries the same validator.
  const replay = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json',
    'idempotency-key': 'etag-create-1',
  }, JSON.stringify({ url: 'http://127.0.0.1:9/hook' }));
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.etag, createEtag);

  // PATCH chains without a re-read: its answer's ETag is the
  // new representation's, and the next write can If-Match it.
  const patched = await raw(port, 'PATCH', `/api/webhooks/${hook.id}`, {
    'content-type': 'application/json', 'if-match': createEtag,
  }, JSON.stringify({ active: false }));
  assert.equal(patched.status, 200);
  const patchEtag = patched.headers.etag;
  assert.match(patchEtag, /^"[0-9a-f]{64}"$/);
  assert.notEqual(patchEtag, createEtag);
  const reread = await raw(port, 'GET', `/api/webhooks/${hook.id}`);
  assert.equal(reread.headers.etag, patchEtag);

  const deleted = await raw(port, 'DELETE', `/api/webhooks/${hook.id}`,
    { 'if-match': patchEtag });
  assert.equal(deleted.status, 200);
});

test('If-None-Match forbids a write against the held version', async (t) => {
  const { port } = await startApp(t);
  const { res: created, body: hook } = await createWebhook(port);
  const etag = created.headers.etag;
  const patch = (headers) => raw(port, 'PATCH', `/api/webhooks/${hook.id}`, {
    'content-type': 'application/json', ...headers,
  }, JSON.stringify({ active: false }));

  // Matching tag, weak spelling, and * all trip the
  // precondition, and the subscription is untouched.
  for (const header of [etag, `W/${etag}`, '*']) {
    const refused = await patch({ 'if-none-match': header });
    assert.equal(refused.status, 412, header);
    assert.equal(json(refused).error.code, 'precondition_failed');
    assert.equal(json(refused).error.param, 'if-none-match');
  }
  const still = await raw(port, 'GET', `/api/webhooks/${hook.id}`);
  assert.equal(json(still).active, true);
  assert.equal(still.headers.etag, etag);

  // A tag the subscription has moved on from lets the write
  // land; a malformed header is a 400 naming it, like If-Match.
  const stale = `"${'0'.repeat(64)}"`;
  const landed = await patch({ 'if-none-match': stale });
  assert.equal(landed.status, 200);
  assert.equal(json(landed).active, false);
  const malformed = await patch({ 'if-none-match': 'not-an-etag' });
  assert.equal(malformed.status, 400);
  assert.equal(json(malformed).error.param, 'if-none-match');

  // DELETE is guarded the same way: a matching tag keeps the
  // subscription, a stale one lets the deletion through.
  const current = landed.headers.etag;
  const refusedDelete = await raw(port, 'DELETE',
    `/api/webhooks/${hook.id}`, { 'if-none-match': current });
  assert.equal(refusedDelete.status, 412);
  const survivor = await raw(port, 'GET', `/api/webhooks/${hook.id}`);
  assert.equal(survivor.status, 200);
  const deleted = await raw(port, 'DELETE', `/api/webhooks/${hook.id}`,
    { 'if-none-match': stale });
  assert.equal(deleted.status, 200);
});

test('OpenAPI describes Bearer, coded bodies, Link rels and write ETags', async (t) => {
  const { port } = await startApp(t);
  const doc = json(await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'identity' }));

  assert.equal(doc.components.securitySchemes.BearerAuth.scheme, 'bearer');
  assert.deepEqual(doc.paths['/api/webhooks'].post.security,
    [{ ApiKeyAuth: [] }, { BearerAuth: [] }, {}]);
  assert.ok(doc.components.parameters.IfNoneMatch);
  const patchParams = doc.paths['/api/webhooks/{id}'].patch.parameters
    .map((param) => param.$ref);
  assert.ok(patchParams.includes('#/components/parameters/IfNoneMatch'));
  assert.ok(doc.paths['/api/webhooks'].post.responses[201].headers.ETag);
  assert.ok(doc.paths['/api/webhooks/{id}'].patch
    .responses[200].headers.ETag);
  assert.match(
    doc.paths['/api/deals'].get.responses[200].headers.Link.description,
    /prev/);
  assert.match(doc.info.description, /Authorization: Bearer/);
  assert.match(doc.info.description, /Content-Encoding/);
  assert.match(doc.info.description, /If-None-Match/);
});
