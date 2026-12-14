'use strict';

// Round 63 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - A PATCH naming the standing webhook secret dropped
//    the stored creation idempotency record as if the
//    secret had rotated, so the creation retry the key
//    exists for created a second subscription instead of
//    replaying the first.
//  - The idempotency hash judged the body as written, so
//    a retry re-serialised in a spelling registration
//    itself normalises away (events reordered or repeated,
//    address re-cased, url canonicalised, creation
//    defaults spelled out, a precondition tag list
//    reordered) answered 409 instead of replaying the
//    identical write.
//  - Error-message redaction only saw credentials with a
//    key name or a URL around them: a bare provider-format
//    key quoted by an upstream failure (and this service's
//    own 48-hex generated webhook secret) served verbatim
//    from /health, while a Bearer/Basic realm challenge --
//    not a credential -- was mangled.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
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

function json(port, route, { method = 'GET', headers = {}, body } = {}) {
  return raw(port, route, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((res) => ({ ...res, json: JSON.parse(res.body) }));
}

test('patching the standing secret keeps the creation replay', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const secret = 'aB3!xY9zQwErTy78UiOp99';
  const createBody = { url: 'http://127.0.0.1:9/hook', secret };
  const created = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'create-same-secret' },
    body: createBody,
  });
  assert.equal(created.status, 201);

  const patched = await json(port, `/api/webhooks/${created.json.id}`, {
    method: 'PATCH',
    body: { secret },
  });
  assert.equal(patched.status, 200);

  // Nothing rotated, so the creation retry still replays
  // the one subscription instead of minting a second.
  const replay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'create-same-secret' },
    body: createBody,
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers['idempotent-replay'], 'true');
  assert.equal(replay.json.id, created.json.id);
  const list = await json(port, '/api/webhooks');
  assert.equal(list.json.total, 1);

  // A real rotation still invalidates the stored creation
  // response: its secret is retired and must never replay.
  const rotated = await json(port, `/api/webhooks/${created.json.id}`, {
    method: 'PATCH',
    body: { secret: 'zX9!qW8eRtYuIoP12345' },
  });
  assert.equal(rotated.status, 200);
  const fresh = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'create-same-secret' },
    body: createBody,
  });
  assert.equal(fresh.status, 201);
  assert.equal(fresh.headers['idempotent-replay'], undefined);
  assert.notEqual(fresh.json.id, created.json.id);

  // The machine-readable contract says the same: omission
  // on PATCH leaves the standing secret/events alone,
  // where registration generates/defaults them.
  const document = await json(port, '/api/openapi.json');
  const patch = document.json.components.schemas.WebhookPatch.properties;
  const create = document.json.components.schemas.WebhookCreate.properties;
  assert.match(patch.secret.description, /leave the standing secret/);
  assert.match(create.secret.description, /strong one generated/);
  assert.equal(patch.events.default, undefined);
  assert.deepEqual(create.events.default, [
    'deal.created', 'deal.state_changed', 'deal.updated',
  ]);
});

test('idempotency replays equivalent spellings of one write', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const mixedAddress = `0x${'aB'.repeat(20)}`;
  const created = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'eq-1' },
    body: {
      url: 'http://127.0.0.1:9',
      events: ['activity', 'deal.created', 'activity'],
      address: mixedAddress,
    },
  });
  assert.equal(created.status, 201);
  const replay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'eq-1' },
    body: {
      url: 'http://127.0.0.1:9/',
      events: ['deal.created', 'activity'],
      address: mixedAddress.toLowerCase(),
    },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers['idempotent-replay'], 'true');
  assert.equal(replay.json.id, created.json.id);

  // A genuinely different write under the key still conflicts.
  const conflict = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'eq-1' },
    body: {
      url: 'http://127.0.0.1:9/',
      events: ['activity'],
      address: mixedAddress.toLowerCase(),
    },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, 'idempotency_conflict');

  // Creation defaults spelled out are the omitted defaults.
  const defaulted = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'eq-2' },
    body: { url: 'http://127.0.0.1:9/defaults' },
  });
  assert.equal(defaulted.status, 201);
  const defaultedReplay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'eq-2' },
    body: {
      url: 'http://127.0.0.1:9/defaults',
      events: ['deal.updated', 'deal.created', 'deal.state_changed'],
      address: null,
    },
  });
  assert.equal(defaultedReplay.status, 201);
  assert.equal(defaultedReplay.json.id, defaulted.json.id);

  // '*' already names every event written beside it.
  const starred = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'eq-3' },
    body: { url: 'http://127.0.0.1:9/star', events: ['*', 'activity'] },
  });
  assert.equal(starred.status, 201);
  const starredReplay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'eq-3' },
    body: { url: 'http://127.0.0.1:9/star', events: ['*'] },
  });
  assert.equal(starredReplay.status, 201);
  assert.equal(starredReplay.json.id, starred.json.id);

  // PATCH: '' and null both clear the address filter, and
  // a precondition tag list is a set (order and repeats
  // name the same guard; If-None-Match compares weakly).
  const route = `/api/webhooks/${created.json.id}`;
  const read = await json(port, route);
  const etag = read.headers.etag;
  const otherTag = `"${'1'.repeat(64)}"`;
  const patched = await json(port, route, {
    method: 'PATCH',
    headers: {
      'idempotency-key': 'eq-patch',
      'if-match': `${etag}, ${otherTag}`,
      'if-none-match': `W/${otherTag}`,
    },
    body: { address: '', events: ['activity', 'deal.created'] },
  });
  assert.equal(patched.status, 200);
  const patchedReplay = await json(port, route, {
    method: 'PATCH',
    headers: {
      'idempotency-key': 'eq-patch',
      'if-match': `${otherTag}, ${etag}, ${etag}`,
      'if-none-match': otherTag,
    },
    body: { address: null, events: ['deal.created', 'activity'] },
  });
  assert.equal(patchedReplay.status, 200);
  assert.equal(patchedReplay.headers['idempotent-replay'], 'true');
  assert.deepEqual(patchedReplay.json, patched.json);

  // A record stored under the pre-canonicalisation
  // as-written hash still replays its identical retry.
  const legacyBody = {
    url: 'http://127.0.0.1:9/legacy',
    events: ['activity', 'deal.created'],
  };
  // The as-written hash: stable (key-sorted) JSON of the
  // body and the two precondition headers.
  const legacyHash = crypto.createHash('sha256')
    .update(
      '{"body":{"events":["activity","deal.created"],'
      + '"url":"http://127.0.0.1:9/legacy"},'
      + '"preconditions":{"if-match":null,"if-none-match":null}}',
    )
    .digest('hex');
  app.store.putIdempotencyKey({
    route: 'POST /api/webhooks',
    key: 'legacy-1',
    requestHash: legacyHash,
    responseStatus: 201,
    responseBody: JSON.stringify({
      id: 'legacy-webhook',
      url: legacyBody.url,
      events: legacyBody.events,
      address: null,
      active: true,
      created_at: 1,
      secret: 'legacy-secret-value',
    }),
    resourceId: 'legacy-webhook',
    createdAt: Math.floor(Date.now() / 1000),
  });
  const legacyReplay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'legacy-1' },
    body: legacyBody,
  });
  assert.equal(legacyReplay.status, 201);
  assert.equal(legacyReplay.headers['idempotent-replay'], 'true');
  assert.equal(legacyReplay.json.id, 'legacy-webhook');
});

test('error redaction covers bare provider-format credentials', () => {
  const bare = [
    `sk_live_${'A1'.repeat(12)}`,
    `rk_test_${'B2'.repeat(12)}`,
    `whsec_${'C3'.repeat(12)}`,
    `ghp_${'d4'.repeat(18)}`,
    `github_pat_${'E5_'.repeat(10)}`,
    `AKIA${'F6'.repeat(8)}`,
    `xoxb-${'1234567890-'.repeat(2)}abcdef`,
    `AIza${'G7-_'.repeat(8)}hIj`,
    `glpat-${'H8'.repeat(12)}`,
    `sk-proj-${'I9'.repeat(12)}`,
    // The issuers an agent stack quotes back, mirrored
    // from the frontend/SDK sanitisers.
    `npm_${'A1'.repeat(18)}`,
    `hf_${'B2'.repeat(17)}`,
    `shpat_${'c3'.repeat(16)}`,
    `shpss_${'d4'.repeat(16)}`,
    `SG.${'E5'.repeat(11)}.${'F6'.repeat(21)}x`,
    `dop_v1_${'a7'.repeat(32)}`,
    `gsk_${'G8'.repeat(20)}`,
    `xai-${'H9'.repeat(20)}`,
    `pplx-${'I1'.repeat(20)}`,
    `lin_api_${'J2'.repeat(20)}`,
    `sbp_${'b3'.repeat(20)}`,
    `sq0atp-${'K4'.repeat(11)}`,
    `ya29.${'L5'.repeat(20)}`,
    // This service's generated webhook secret shape.
    '0123456789abcdef'.repeat(3),
  ];
  for (const token of bare) {
    const output = sanitizeErrorMessage(`upstream rejected ${token} outright`);
    assert.ok(!output.includes(token), token.slice(0, 12));
    assert.ok(output.includes('[redacted]'), token.slice(0, 12));
  }

  // Not credentials: a publishable key, a public address,
  // and a realm challenge stay readable.
  const publishable = `pk_live_${'A1'.repeat(12)}`;
  assert.ok(
    sanitizeErrorMessage(`key ${publishable} is publishable`)
      .includes(publishable),
  );
  const address = `0x${'ab'.repeat(20)}`;
  assert.ok(
    sanitizeErrorMessage(`deal for ${address} failed`).includes(address),
  );
  assert.equal(
    sanitizeErrorMessage('Bearer realm="agent-escrow-backend"'),
    'Bearer realm="agent-escrow-backend"',
  );
  assert.equal(
    sanitizeErrorMessage('Basic realm="agent-escrow-backend"'),
    'Basic realm="agent-escrow-backend"',
  );
  // A real bearer credential still goes.
  assert.ok(
    !sanitizeErrorMessage('Bearer abcdefghijklmnopqrstuvwxyz')
      .includes('abcdefghijklmnopqrstuvwxyz'),
  );
});
