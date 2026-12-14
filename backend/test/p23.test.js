'use strict';

// HTTP content negotiation and resource addressing, benchmarked
// against the Stripe/GitHub API conventions: Accept q-values
// decide the representation (406 when every form is refused,
// including the metrics text/JSON choice), large successful
// reads gzip when Accept-Encoding allows it with a per-coding
// ETag, list pages carry a Link rel="next" header, 201/202
// answers carry Location, and one delivery is directly
// readable at the URL the 202 names.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { mediaQuality, encodingVerdict } = require('../src/server');

const silent = { log() {}, warn() {}, error() {} };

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

// Raw http, not fetch: fetch advertises gzip and decompresses
// transparently, which would hide the wire headers under test.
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

async function createWebhook(port, headers = {}) {
  const created = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json', ...headers,
  }, JSON.stringify({ url: 'http://127.0.0.1:9/hook' }));
  assert.equal(created.status, 201);
  return { res: created, body: json(created) };
}

test('mediaQuality and encodingVerdict follow q-value rules', () => {
  assert.equal(mediaQuality(undefined, 'application/json'), null);
  assert.equal(mediaQuality('*/*', 'application/json'), 1);
  assert.equal(mediaQuality('application/*', 'application/json'), 1);
  assert.equal(mediaQuality('application/json;q=0', 'application/json'), 0);
  // Most specific range wins over a permissive wildcard.
  assert.equal(
    mediaQuality('*/*;q=0.5, application/json;q=0', 'application/json'), 0);
  assert.equal(
    mediaQuality('text/html, application/json;q=0.8', 'application/json'), 0.8);
  assert.equal(mediaQuality('text/html', 'application/json'), 0);
  // A substring lookalike is a different media type.
  assert.equal(mediaQuality('application/json-patch+json', 'application/json'), 0);
  // Garbled ranges are ignored, not a refusal.
  assert.equal(mediaQuality('garbage', 'application/json'), null);

  assert.deepEqual(encodingVerdict(undefined),
    { gzip: false, identityRefused: false });
  assert.deepEqual(encodingVerdict('gzip, deflate'),
    { gzip: true, identityRefused: false });
  assert.deepEqual(encodingVerdict('gzip;q=0, *;q=0.5'),
    { gzip: false, identityRefused: false });
  assert.deepEqual(encodingVerdict('*;q=0'),
    { gzip: false, identityRefused: true });
  assert.deepEqual(encodingVerdict('*;q=0, identity'),
    { gzip: false, identityRefused: false });
  assert.deepEqual(encodingVerdict('identity;q=0, gzip'),
    { gzip: true, identityRefused: true });
});

test('Accept refusing JSON is a 406; unknown paths and methods keep 404/405', async (t) => {
  const { port } = await startApp(t);

  const refused = await raw(port, 'GET', '/api/stats',
    { accept: 'text/html' });
  assert.equal(refused.status, 406);
  assert.equal(json(refused).error.code, 'not_acceptable');
  assert.equal(json(refused).error.type, 'not_acceptable_error');
  assert.equal(json(refused).error.param, 'accept');

  const zeroed = await raw(port, 'GET', '/api/stats',
    { accept: 'application/json;q=0, */*;q=0.5' });
  assert.equal(zeroed.status, 406);

  for (const accept of [undefined, '*/*', 'application/*',
    'text/html, application/json;q=0.1']) {
    const ok = await raw(port, 'GET', '/api/stats',
      accept ? { accept } : {});
    assert.equal(ok.status, 200, String(accept));
  }

  const missing = await raw(port, 'GET', '/nope', { accept: 'text/html' });
  assert.equal(missing.status, 404);
  const wrongMethod = await raw(port, 'POST', '/api/stats',
    { accept: 'text/html' });
  assert.equal(wrongMethod.status, 405);
});

test('metrics format follows Accept q-values, 406 when both refused', async (t) => {
  const { port } = await startApp(t);

  const text = await raw(port, 'GET', '/metrics',
    { accept: 'text/plain, application/json;q=0.1' });
  assert.equal(text.status, 200);
  assert.match(text.headers['content-type'], /^text\/plain/);
  assert.match(text.headers.vary, /Accept/);

  // The old substring test served JSON for exactly this header.
  const refusedJson = await raw(port, 'GET', '/metrics',
    { accept: 'application/json;q=0' });
  assert.equal(refusedJson.status, 406);
  assert.equal(json(refusedJson).error.param, 'accept');

  const jsonForm = await raw(port, 'GET', '/metrics',
    { accept: 'application/json' });
  assert.equal(jsonForm.status, 200);
  assert.match(jsonForm.headers['content-type'], /^application\/json/);
  assert.ok(json(jsonForm).requests_total >= 1);

  // A tie keeps the documented text default.
  const tie = await raw(port, 'GET', '/metrics', { accept: '*/*' });
  assert.match(tie.headers['content-type'], /^text\/plain/);
});

test('large reads gzip with a per-coding ETag; small and mutation bodies do not', async (t) => {
  const { port } = await startApp(t);

  const identity = await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'identity' });
  assert.equal(identity.status, 200);
  assert.equal(identity.headers['content-encoding'], undefined);
  const identityEtag = identity.headers.etag;
  assert.match(identityEtag, /^"[0-9a-f]{64}"$/);

  const gzipped = await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'gzip' });
  assert.equal(gzipped.status, 200);
  assert.equal(gzipped.headers['content-encoding'], 'gzip');
  assert.match(gzipped.headers.vary, /Accept-Encoding/);
  assert.ok(gzipped.body.length < identity.body.length / 2);
  assert.equal(
    zlib.gunzipSync(gzipped.body).toString('utf8'),
    identity.body.toString('utf8'),
  );
  const gzipEtag = gzipped.headers.etag;
  assert.match(gzipEtag, /^"[0-9a-f]{64}"$/);
  assert.notEqual(gzipEtag, identityEtag);
  assert.equal(Number(gzipped.headers['content-length']), gzipped.body.length);

  // Revalidation is per coding: the gzip tag 304s a gzip
  // request (carrying the coding), the identity tag does not.
  const revalidated = await raw(port, 'GET', '/api/openapi.json', {
    'accept-encoding': 'gzip', 'if-none-match': gzipEtag,
  });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers['content-encoding'], 'gzip');
  assert.equal(revalidated.body.length, 0);
  const crossCoding = await raw(port, 'GET', '/api/openapi.json', {
    'accept-encoding': 'gzip', 'if-none-match': identityEtag,
  });
  assert.equal(crossCoding.status, 200);

  // HEAD mirrors the gzip GET headers with no body.
  const head = await raw(port, 'HEAD', '/api/openapi.json',
    { 'accept-encoding': 'gzip' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-encoding'], 'gzip');
  assert.equal(head.headers['content-length'],
    gzipped.headers['content-length']);
  assert.equal(head.headers.etag, gzipEtag);
  assert.equal(head.body.length, 0);

  // Below the threshold the identity body is served as-is.
  const small = await raw(port, 'GET', '/health/live',
    { 'accept-encoding': 'gzip' });
  assert.equal(small.headers['content-encoding'], undefined);

  // Refusing gzip by q-value keeps identity; refusing both
  // codings on a read is a 406 naming accept-encoding.
  const noGzip = await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'gzip;q=0' });
  assert.equal(noGzip.headers['content-encoding'], undefined);
  const neither = await raw(port, 'GET', '/api/stats',
    { 'accept-encoding': 'identity;q=0, gzip;q=0' });
  assert.equal(neither.status, 406);
  assert.equal(json(neither).error.param, 'accept-encoding');

  // A mutation answer carrying the fresh secret never
  // compresses, whatever the caller advertised.
  const { res: created } = await createWebhook(port,
    { 'accept-encoding': 'gzip' });
  assert.equal(created.headers['content-encoding'], undefined);
});

test('If-Match accepts the gzip-variant ETag a gzip read issued', async (t) => {
  const { port } = await startApp(t);
  const { body: hook } = await createWebhook(port);

  // identity;q=0 forces the gzip coding even for this small
  // body, so the read issues the variant validator.
  const read = await raw(port, 'GET', `/api/webhooks/${hook.id}`,
    { 'accept-encoding': 'identity;q=0, gzip' });
  assert.equal(read.status, 200);
  assert.equal(read.headers['content-encoding'], 'gzip');
  const patched = await raw(port, 'PATCH', `/api/webhooks/${hook.id}`, {
    'content-type': 'application/json',
    'if-match': read.headers.etag,
  }, JSON.stringify({ active: false }));
  assert.equal(patched.status, 200);
  assert.equal(json(patched).active, false);
});

test('list pages carry Link rel="next" with filters preserved', async (t) => {
  const { port } = await startApp(t);

  const first = await raw(port, 'GET', '/api/deals?limit=2&sort=amount_desc');
  assert.equal(first.status, 200);
  const firstBody = json(first);
  assert.equal(firstBody.has_more, true);
  const link = first.headers.link;
  assert.ok(link, 'link header present');
  const match = link.match(/^<([^>]+)>; rel="next"$/);
  assert.ok(match, link);
  const next = new URL(match[1], 'http://localhost');
  assert.equal(next.pathname, '/api/deals');
  assert.equal(next.searchParams.get('sort'), 'amount_desc');
  assert.equal(next.searchParams.get('limit'), '2');
  assert.equal(next.searchParams.get('cursor'), firstBody.next_cursor);
  assert.equal(next.searchParams.get('offset'), null);

  // Following the header pages to different rows.
  const second = await raw(port, 'GET', match[1]);
  assert.equal(second.status, 200);
  const firstIds = firstBody.deals.map((deal) => deal.deal_id);
  const secondIds = json(second).deals.map((deal) => deal.deal_id);
  assert.ok(secondIds.every((id) => !firstIds.includes(id)));

  // A 304 revalidation of the page keeps the Link header.
  const revalidated = await raw(port, 'GET',
    '/api/deals?limit=2&sort=amount_desc',
    { 'if-none-match': first.headers.etag });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.link, link);

  // The last page has no next link.
  const all = await raw(port, 'GET', '/api/deals?limit=200');
  assert.equal(json(all).has_more, false);
  assert.equal(all.headers.link, undefined);
});

test('201 and 202 carry Location; one delivery reads directly', async (t) => {
  const { port } = await startApp(t, { webhookApiKey: 'a-long-enough-key' });
  const auth = { 'x-api-key': 'a-long-enough-key' };

  const { res: created, body: hook } = await createWebhook(port, {
    ...auth, 'idempotency-key': 'create-1',
  });
  assert.equal(created.headers.location, `/api/webhooks/${hook.id}`);

  // The idempotent replay carries the same Location.
  const replay = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json', ...auth,
    'idempotency-key': 'create-1',
  }, JSON.stringify({ url: 'http://127.0.0.1:9/hook' }));
  assert.equal(replay.status, 201);
  assert.equal(replay.headers['idempotent-replay'], 'true');
  assert.equal(replay.headers.location, `/api/webhooks/${hook.id}`);

  const queued = await raw(port, 'POST', `/api/webhooks/${hook.id}/test`,
    auth);
  assert.equal(queued.status, 202);
  const queuedBody = json(queued);
  assert.equal(queued.headers.location,
    `/api/webhooks/${hook.id}/deliveries/${queuedBody.delivery_id}`);

  // The Location resource is the delivery, in the log's shape
  // and without the stored payload.
  const delivery = await raw(port, 'GET', queued.headers.location, auth);
  assert.equal(delivery.status, 200);
  const deliveryBody = json(delivery);
  assert.equal(deliveryBody.id, queuedBody.delivery_id);
  assert.equal(deliveryBody.webhook_id, hook.id);
  assert.equal(deliveryBody.event, 'webhook.test');
  assert.equal('payload' in deliveryBody, false);
  const log = await raw(port, 'GET', `/api/webhooks/${hook.id}/deliveries`,
    auth);
  assert.deepEqual(
    Object.keys(deliveryBody).sort(),
    Object.keys(json(log).deliveries[0]).sort(),
  );

  // Auth precedes existence, and another subscription's
  // delivery reads exactly like a missing one.
  const unauthenticated = await raw(port, 'GET', queued.headers.location);
  assert.equal(unauthenticated.status, 401);
  const { body: other } = await createWebhook(port, auth);
  const cross = await raw(port, 'GET',
    `/api/webhooks/${other.id}/deliveries/${queuedBody.delivery_id}`, auth);
  assert.equal(cross.status, 404);
  const missing = await raw(port, 'GET',
    `/api/webhooks/${hook.id}/deliveries/nope`, auth);
  assert.equal(missing.status, 404);
  assert.equal(json(missing).error.message, json(cross).error.message);

  // Wrong method on the new route is a 405 naming GET/HEAD.
  const wrongMethod = await raw(port, 'DELETE', queued.headers.location,
    auth);
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.allow, /GET, HEAD, OPTIONS/);
});

test('OpenAPI describes negotiation, Link, Location and the delivery route', async (t) => {
  const { port } = await startApp(t);
  const res = await raw(port, 'GET', '/api/openapi.json',
    { 'accept-encoding': 'identity' });
  const doc = json(res);

  assert.ok(doc.paths['/api/webhooks/{id}/deliveries/{delivery_id}'].get);
  assert.ok(doc.components.responses.NotAcceptable);
  assert.ok(doc.components.schemas.Error.properties.error
    .properties.type.enum.includes('not_acceptable_error'));
  assert.equal(doc.paths['/api/deals'].get.responses[406].$ref,
    '#/components/responses/NotAcceptable');
  assert.ok(doc.paths['/api/deals'].get.responses[200].headers.Link);
  assert.ok(doc.paths['/api/webhooks'].post.responses[201].headers.Location);
  assert.ok(doc.paths['/api/webhooks/{id}/test'].post
    .responses[202].headers.Location);
  assert.match(doc.info.description, /406/);
  assert.match(doc.info.description, /gzip/);

  const info = json(await raw(port, 'GET', '/'));
  assert.ok(info.endpoints.includes(
    'GET /api/webhooks/:id/deliveries/:delivery_id'));
});
