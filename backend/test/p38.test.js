'use strict';

// Gaps found by benchmarking against production API
// behaviour (Stripe/GitHub retry and precondition shapes):
// the RPC retry classifier read only the outermost error
// and ignored Retry-After, so a wrapped 429 was retried
// after ~250ms however long the endpoint asked for;
// test ping / redeliver queued deliveries without judging
// the If-Match guard every other subscription write
// honours (the header only fed the idempotency hash), and
// a write 412 did not carry the current ETag the OpenAPI
// document promised; a bare "+json" suffix passed as a
// media type; the webhook signature verifier waved a
// NaN tolerance through and threw on malformed inputs;
// and a forged amount cursor naming a padded wei spelling
// paged from a position no issued cursor can name.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  ChainSource, isRetryableRpcError, rpcRetryAfterMs,
} = require('../src/chain');
const {
  signPayload, verifyPayload, parseRetryAfterMs, retryDelayMs,
} = require('../src/webhooks');
const { cursorFingerprint, encodeCursor } = require('../src/cursor');

const silent = { log() {}, warn() {}, error() {} };
const API_KEY = 'p38-operator-key-0123456789-abcdef';

function config(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 1,
    webhookRetryMaxMs: 5,
    webhookMaxAttempts: 2,
    webhookTimeoutMs: 1000,
    webhookApiKey: API_KEY,
  }, overrides));
}

async function startApp(t, overrides = {}) {
  const app = await createApp(config(overrides), silent);
  const address = await app.listen();
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function request(base, method, route, body, headers = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      'x-api-key': API_KEY,
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
  };
}

async function createWebhook(base) {
  const created = await request(base, 'POST', '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook',
  });
  assert.equal(created.status, 201);
  return created.body;
}

test('RPC retry classification walks the wrapped cause chain', () => {
  const wrap = (inner, message = 'request failed') => {
    const outer = new Error(message);
    outer.cause = inner;
    return outer;
  };
  const throttled = new Error('slow down');
  throttled.status = 429;
  assert.equal(isRetryableRpcError(wrap(wrap(throttled))), true);

  const reset = new Error('socket reset');
  reset.code = 'ECONNRESET';
  assert.equal(isRetryableRpcError(wrap(reset)), true);

  const early = new Error('too early');
  early.status = 425;
  assert.equal(isRetryableRpcError(early), true);

  // A deterministic outer rejection still never retries,
  // however transient the wrapped cause sounds.
  assert.equal(
    isRetryableRpcError(wrap(reset, 'execution failed: revert')),
    false,
  );
  // A non-retryable status on the outer error decides,
  // even with a retryable cause underneath.
  const badRequest = wrap(throttled, 'bad request');
  badRequest.status = 400;
  assert.equal(isRetryableRpcError(badRequest), false);
});

test('rpcRetryAfterMs reads every spelling, capped', () => {
  const now = Date.parse('2027-01-15T08:00:00Z');
  assert.equal(rpcRetryAfterMs({ retryAfterMs: 1500 }, now), 1500);
  assert.equal(rpcRetryAfterMs({ retryAfter: '2' }, now), 2000);
  assert.equal(
    rpcRetryAfterMs({ headers: { 'retry-after': '3600' } }, now),
    30000,
    'capped at 30s',
  );
  assert.equal(
    rpcRetryAfterMs(
      { headers: { get: (name) => (name === 'retry-after' ? '3' : null) } },
      now,
    ),
    3000,
  );
  const dated = new Error('slow down');
  dated.cause = {
    headers: { 'Retry-After': 'Fri, 15 Jan 2027 08:00:10 GMT' },
  };
  assert.equal(rpcRetryAfterMs(dated, now), 10000);
  assert.equal(rpcRetryAfterMs({ retryAfter: 'soon' }, now), null);
  assert.equal(rpcRetryAfterMs({ retryAfter: '0' }, now), null);
  assert.equal(rpcRetryAfterMs(null, now), null);
});

test('RPC read retries wait out Retry-After, not just backoff', async () => {
  const delays = [];
  const source = new ChainSource(
    {
      contractAddress: '0x1111111111111111111111111111111111111111',
      rpcTimeoutMs: 1000,
      rpcMaxRetries: 2,
      rpcRetryBaseMs: 250,
    },
    {
      sleepImpl: async (ms) => { delays.push(ms); },
      randomImpl: () => 0,
    },
  );
  let calls = 0;
  source.client = {
    readContract: async () => {
      calls += 1;
      if (calls < 3) {
        const inner = new Error('slow down');
        inner.status = 429;
        inner.headers = { 'retry-after': '2' };
        const outer = new Error('request failed');
        outer.cause = inner;
        throw outer;
      }
      return '"ok"';
    },
  };
  assert.equal(await source.read('get_stats'), '"ok"');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2000, 2000]);
});

test('test ping and redeliver honour If-Match / If-None-Match', async (t) => {
  const { base } = await startApp(t);
  const webhook = await createWebhook(base);
  const route = `/api/webhooks/${webhook.id}`;
  const read = await request(base, 'GET', route);
  const etag = read.headers.get('etag');
  assert.ok(etag);
  const stale = '"0000000000000000000000000000000000000000000000000000000000000000"';

  const refused = await request(base, 'POST', `${route}/test`, undefined, {
    'if-match': stale,
  });
  assert.equal(refused.status, 412);
  assert.equal(refused.body.error.code, 'precondition_failed');
  assert.equal(refused.body.error.param, 'if-match');
  assert.equal(
    refused.headers.get('etag'), etag,
    'the refusal carries the current validator',
  );
  const deliveries = await request(base, 'GET', `${route}/deliveries`);
  assert.equal(deliveries.body.total, 0, 'nothing was queued');

  const malformed = await request(base, 'POST', `${route}/test`, undefined, {
    'if-match': 'garbage',
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.param, 'if-match');

  const noneMatch = await request(base, 'POST', `${route}/test`, undefined, {
    'if-none-match': etag,
  });
  assert.equal(noneMatch.status, 412);
  assert.equal(noneMatch.body.error.param, 'if-none-match');
  assert.equal(noneMatch.headers.get('etag'), etag);

  const queued = await request(base, 'POST', `${route}/test`, undefined, {
    'if-match': etag,
  });
  assert.equal(queued.status, 202);

  // Let the ping settle as failed (port 9 refuses), then
  // redeliver under the same guard.
  const deliveryId = queued.body.delivery_id;
  let settled = null;
  for (let i = 0; i < 100; i += 1) {
    const one = await request(
      base, 'GET', `${route}/deliveries/${deliveryId}`,
    );
    if (one.body.status === 'failed' || one.body.status === 'delivered') {
      settled = one.body;
      break;
    }
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  assert.equal(settled?.status, 'failed');

  const refusedAgain = await request(
    base, 'POST', `${route}/deliveries/${deliveryId}/redeliver`,
    undefined, { 'if-match': stale },
  );
  assert.equal(refusedAgain.status, 412);
  assert.equal(refusedAgain.headers.get('etag'), etag);

  const redelivered = await request(
    base, 'POST', `${route}/deliveries/${deliveryId}/redeliver`,
    undefined, { 'if-match': etag },
  );
  assert.equal(redelivered.status, 202);
  assert.notEqual(redelivered.body.delivery_id, deliveryId);
});

test('a PATCH 412 carries the current ETag', async (t) => {
  const { base } = await startApp(t);
  const webhook = await createWebhook(base);
  const route = `/api/webhooks/${webhook.id}`;
  const read = await request(base, 'GET', route);
  const refused = await request(base, 'PATCH', route, { active: false }, {
    'if-match': '"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"',
  });
  assert.equal(refused.status, 412);
  assert.equal(refused.headers.get('etag'), read.headers.get('etag'));
  const after = await request(base, 'GET', route);
  assert.equal(after.body.active, true, 'the write did not land');
});

test('a bare +json suffix is not a media type', async (t) => {
  const { base } = await startApp(t);
  const post = (contentType) => fetch(`${base}/api/webhooks`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': contentType },
    body: JSON.stringify({ url: 'http://127.0.0.1:9/hook' }),
  });
  for (const contentType of [
    'application/+json',
    '+json',
    'application/++json',
    'application/json;',
  ]) {
    const response = await post(contentType);
    // The trailing-semicolon spelling is a parameter list
    // with an empty entry; only the suffix shapes are 415.
    if (contentType.endsWith(';')) {
      assert.equal(response.status, 201, contentType);
    } else {
      assert.equal(response.status, 415, contentType);
      assert.equal(
        (await response.json()).error.param, 'content-type', contentType,
      );
      continue;
    }
    await response.json();
  }
  const vendor = await post('application/vnd.example+json');
  assert.equal(vendor.status, 201);
  await vendor.json();
});

test('verifyPayload fails closed on malformed inputs', () => {
  const secret = 'p38-secret-0123456789';
  const body = '{"id":"d1","event":"deal.created"}';
  const now = 1_800_000_000;
  const signature = signPayload(secret, body, now);
  assert.equal(
    verifyPayload(secret, body, String(now), signature, { nowSeconds: now }),
    true,
  );
  assert.equal(
    verifyPayload(secret, Buffer.from(body), now, signature, { nowSeconds: now }),
    true,
  );
  // A NaN tolerance once made the freshness check pass for
  // every timestamp: a captured delivery replayable forever.
  assert.equal(
    verifyPayload(secret, body, now - 86400, signPayload(secret, body, now - 86400), {
      nowSeconds: now, toleranceSeconds: NaN,
    }),
    false,
  );
  for (const options of [
    { nowSeconds: NaN },
    { nowSeconds: now, toleranceSeconds: -1 },
    { nowSeconds: now, toleranceSeconds: Infinity },
    null,
  ]) {
    assert.equal(
      verifyPayload(secret, body, now, signature, options), false,
    );
  }
  for (const [s, b, ts, sig] of [
    ['', body, now, signature],
    [null, body, now, signature],
    [secret, { id: 'd1' }, now, signature],
    [secret, body, `0x${now.toString(16)}`, signature],
    [secret, body, `${now}.5`, signature],
    [secret, body, ` ${now} `, signature],
    [secret, body, now, null],
    [secret, body, now, 42],
  ]) {
    assert.equal(
      verifyPayload(s, b, ts, sig, { nowSeconds: now }), false,
    );
  }
});

test('retry helpers never produce a NaN schedule', () => {
  assert.equal(parseRetryAfterMs('30', Date.now(), NaN), null);
  assert.equal(parseRetryAfterMs('30', NaN), null);
  assert.equal(parseRetryAfterMs('30', Date.now(), -5), null);
  for (const args of [
    [NaN, NaN, NaN, NaN, () => NaN],
    [0, 1000, 300000, null, () => 2],
    [1, -5, -5, -5, null],
    [3, 1000, 2500, Infinity, () => -1],
  ]) {
    const delay = retryDelayMs(...args);
    assert.ok(Number.isFinite(delay) && delay >= 0, String(args));
  }
  assert.equal(retryDelayMs(1, 1000, 300000, 100, () => 1), 1000);
});

test('an amount cursor must name a canonical wei position', async (t) => {
  const { base } = await startApp(t);
  const fingerprint = cursorFingerprint({
    state: null,
    buyer: null,
    seller: null,
    address: null,
    openOnly: false,
    q: null,
    minAmountWei: null,
    maxAmountWei: null,
    deadlineBefore: null,
    sort: 'amount_desc',
  });
  const page = (position) => request(
    base, 'GET',
    `/api/deals?sort=amount_desc&limit=2&cursor=${
      encodeCursor('deals', fingerprint, position)}`,
  );
  for (const position of [
    { len: 4, amt: '0005', id: 1 },
    { len: 79, amt: '9'.repeat(79), id: 1 },
  ]) {
    const refused = await page(position);
    assert.equal(refused.status, 400, JSON.stringify(position));
    assert.equal(refused.body.error.param, 'cursor');
  }
  // A canonical position pages normally.
  const first = await request(
    base, 'GET', '/api/deals?sort=amount_desc&limit=2',
  );
  assert.equal(first.status, 200);
  assert.ok(first.body.next_cursor);
  const second = await request(
    base, 'GET',
    `/api/deals?sort=amount_desc&limit=2&cursor=${first.body.next_cursor}`,
  );
  assert.equal(second.status, 200);
});

test('docs and OpenAPI describe the p38 behaviour', async (t) => {
  const { base } = await startApp(t);
  const doc = (await request(base, 'GET', '/api/openapi.json')).body;
  assert.match(doc.info.description, /Subscription writes \(PATCH, DELETE, /);
  for (const route of [
    '/api/webhooks/{id}/test',
    '/api/webhooks/{id}/deliveries/{delivery_id}/redeliver',
  ]) {
    const operation = doc.paths[route].post;
    const names = operation.parameters.map((param) => param.$ref || param.name);
    assert.ok(
      names.some((name) => name.endsWith('/IfMatch')), route,
    );
    assert.ok(operation.responses['412'], route);
  }
  const readme = fs.readFileSync(
    path.join(__dirname, '..', 'README.md'),
    'utf8',
  );
  assert.match(readme, /never sooner than a `Retry-After`/);
  assert.match(readme, /Subscription writes \(`PATCH`, `DELETE`, test ping/);
  assert.match(readme, /bare `\+json`/);
});
