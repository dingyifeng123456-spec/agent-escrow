'use strict';

// Round 59 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - Header list/parameter splitting was quote-blind: a
//    media-type parameter value may legally carry the
//    delimiter inside a quoted-string (foo="a,b"), and
//    splitting on every comma/semicolon shredded it into
//    phantom ranges -- the q=0 after it belonged to a
//    garbled range and was dropped, so an explicit
//    Accept refusal was served anyway (likewise an
//    Accept-Encoding refusal), while a charset spelling
//    inside another Content-Type parameter's quoted
//    value was judged as the body's own charset and a
//    correctly labelled UTF-8 body was refused 415.
//  - Error-message redaction only recognised http(s)
//    URLs and unquoted credential pairs: an upstream
//    failure naming a wss:// RPC endpoint or a
//    postgres:// / redis:// DSN, or carrying the JSON
//    spelling {"apiKey":"..."}, served the credential
//    verbatim -- including from unauthenticated /health.
//  - The rate limiter pruned its bucket map by scanning
//    every bucket for each new client key at the cap:
//    a rotating-address flood paid O(maxBuckets) of pure
//    scan per request (~150us at the 10000 default), so
//    the limiter amplified the flood it exists to bound.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  mediaQuality, encodingVerdict, TokenBucketLimiter,
} = require('../src/server');
const { sanitizeErrorMessage } = require('../src/errors');

const silent = { log() {}, warn() {}, error() {} };

function config(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 10,
    webhookTimeoutMs: 1000,
  }, overrides));
}

function raw(port, route, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: route, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('quoted-string delimiters do not shred Accept ranges', async (t) => {
  // The q=0 after a quoted comma/semicolon still refuses.
  assert.equal(
    mediaQuality('application/json;foo="a,b";q=0', 'application/json'), 0);
  assert.equal(
    mediaQuality('application/json;foo="a;b";q=0', 'application/json'), 0);
  assert.equal(
    mediaQuality('application/*;foo="x,y";q=0, */*;q=1',
      'application/json'), 0);
  // An escaped quote does not end the string early.
  assert.equal(
    mediaQuality('application/json;foo="a\\"b,c";q=0',
      'application/json'), 0);
  // A charset spelling inside another parameter's quoted
  // value is that value's text, not a charset claim; a
  // top-level one still judges by value (round 58).
  assert.equal(
    mediaQuality('application/json;foo="a;charset=iso-8859-1"',
      'application/json'), 1);
  assert.equal(
    mediaQuality('application/json;foo="a";charset=iso-8859-1',
      'application/json'), 0);
  assert.equal(
    mediaQuality('application/json;charset="utf-8"', 'application/json'),
    1);
  // Same for content codings: the refusal after a quoted
  // comma stands, in both directions.
  assert.deepEqual(
    encodingVerdict('gzip;foo="a,b";q=0'),
    { gzip: false, identityRefused: false });
  assert.deepEqual(
    encodingVerdict('identity;foo="a,b";q=0, gzip'),
    { gzip: true, identityRefused: true });

  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());
  const refused = await raw(port, '/api/stats', {
    headers: { accept: 'application/json;foo="a,b";q=0' },
  });
  assert.equal(refused.status, 406);
  const metrics = await raw(port, '/metrics', {
    headers: {
      accept: 'application/json;foo="a,b";q=0, text/plain;q=0',
    },
  });
  assert.equal(metrics.status, 406);
});

test('Content-Type charset is read at the top level only', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());
  const create = (contentType) => raw(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: JSON.stringify({ url: 'http://127.0.0.1:9/hook' }),
  });
  // A charset spelling inside another parameter's quoted
  // value does not refuse a correctly labelled body.
  assert.equal(
    (await create('application/json;foo="a;charset=iso-8859-1"')).status,
    201);
  assert.equal(
    (await create('application/json;foo="a;b";charset=utf-8')).status,
    201);
  assert.equal(
    (await create('application/json;charset="utf-8"')).status, 201);
  // A real top-level non-UTF-8 charset, a repeated one and
  // a malformed quoted value still refuse.
  assert.equal(
    (await create('application/json;foo="a";charset=iso-8859-1')).status,
    415);
  assert.equal(
    (await create(
      'application/json;charset=utf-8;charset="utf-8"')).status,
    415);
  assert.equal(
    (await create('application/json;charset="utf-8')).status, 415);
});

test('error redaction covers non-http URLs and JSON credentials', () => {
  const secret = 'SECRETKEY123';
  for (const input of [
    `connect wss://rpc.example.com/v3/${secret} failed`,
    `connect postgres://user:${secret}@db.example.com:5432/app failed`,
    `connect redis://:${secret}@cache.example.com:6379 failed`,
    `amqp://guest:${secret}@mq.example.com/vhost`,
    `mongodb+srv://user:${secret}@cluster.example.com/db?x=1`,
    `upstream {"apiKey":"${secret}","code":401}`,
    `upstream {'secret': '${secret}'}`,
    `upstream {"x-api-key": "${secret}"}`,
    `upstream {"api key": "${secret}"}`,
    `upstream {"password":"a\\"${secret}"}`,
  ]) {
    const output = sanitizeErrorMessage(input);
    assert.ok(!output.includes(secret), `${input} -> ${output}`);
  }
  // The host stays for diagnosis; prose that merely names
  // a scheme or a field is untouched.
  assert.match(
    sanitizeErrorMessage('connect wss://rpc.example.com/v3/x failed'),
    /^connect wss:\/\/rpc\.example\.com\/\[redacted\] failed$/);
  assert.equal(
    sanitizeErrorMessage('url must start with http:// or https://'),
    'url must start with http:// or https://');
  assert.equal(
    sanitizeErrorMessage('secret must be a string of 16 to 256 characters'),
    'secret must be a string of 16 to 256 characters');
  assert.equal(
    sanitizeErrorMessage('{"deal_id":3,"state":"OPEN"}'),
    '{"deal_id":3,"state":"OPEN"}');
});

test('rate limiter prunes a bounded slice per new key at the cap', () => {
  const now = 1_700_000_000_000;
  const limiter = new TokenBucketLimiter(2, 0.001, 200);
  let scanned = 0;
  for (let i = 0; i < 200; i += 1) {
    limiter.buckets.set(`client-${i}`, {
      get tokens() { scanned += 1; return 0; },
      updatedAt: now,
    });
  }
  // A new key at the cap shares the overflow bucket, and
  // judging that costs a bounded slice of the map, not a
  // scan of every bucket a rotating flood can re-trigger
  // per request.
  assert.equal(limiter.take('new-client', now).ok, true);
  assert.equal(limiter.buckets.size, 200);
  assert.ok(!limiter.buckets.has('new-client'));
  assert.ok(scanned <= 64, `scanned ${scanned} buckets for one new key`);

  // Slots still free up: a refilled bucket inside the
  // slice is pruned and the new key gets its own bucket,
  // and successive new keys walk the rest of the map to
  // one sitting past the first slice.
  const freeing = new TokenBucketLimiter(1, 1000, 200);
  for (let i = 0; i < 200; i += 1) {
    freeing.buckets.set(`client-${i}`, { tokens: 0, updatedAt: now });
  }
  freeing.buckets.get('client-100').updatedAt = now - 10000;
  assert.equal(freeing.take('first-new', now).ok, true);
  assert.ok(!freeing.buckets.has('first-new'));
  assert.equal(freeing.take('second-new', now).ok, true);
  assert.ok(freeing.buckets.has('second-new'));
  assert.ok(!freeing.buckets.has('client-100'));
  assert.equal(freeing.buckets.size, 200);
});
