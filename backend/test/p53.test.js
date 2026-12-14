'use strict';

// Round 67 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - Canonical spellings were judged by their padding:
//    a blank webhook address filter refused as a malformed
//    address while '' cleared it (and the idempotency hash
//    and a stored blank row both read it as no filter), and
//    the discovery caps measured q before trimming and a
//    wei bound before stripping its leading zeros.
//  - A CORS preflight named every method the service
//    speaks, so a DELETE preflight against a read-only
//    route passed CORS and only then met the 405 the
//    preflight exists to predict.
//  - An absent optional body under "identity, identity"
//    (the comma-joined shape of a duplicated identity
//    Content-Encoding line) demanded a JSON Content-Type
//    for bytes that never arrived, while identity alone
//    was the absent body it is.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = `0x${'a'.repeat(40)}`;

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
  }).then((res) => ({
    ...res,
    json: res.body ? JSON.parse(res.body) : null,
  }));
}

test('canonical spellings are judged by value, not padding', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  // A blank address filter is the no-filter '' already was,
  // at registration and as a PATCH clearing a standing one.
  const created = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'blank-address' },
    body: { url: 'http://127.0.0.1:9/hook', address: '   ' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.address, null);

  // The same write with the other blank spelling replays.
  const replay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'blank-address' },
    body: { url: 'http://127.0.0.1:9/hook', address: '' },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.json.id, created.json.id);
  assert.equal(replay.headers['idempotent-replay'], 'true');

  const filtered = await json(port, `/api/webhooks/${created.json.id}`, {
    method: 'PATCH',
    body: { address: BUYER },
  });
  assert.equal(filtered.json.address, BUYER);
  const cleared = await json(port, `/api/webhooks/${created.json.id}`, {
    method: 'PATCH',
    body: { address: ' \t ' },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.address, null);

  // The discovery caps judge the trimmed search and the
  // canonical bound; a bound past 78 significant digits
  // still refuses.
  const plain = await json(port, '/api/deals?q=logo&min_amount_wei=1');
  assert.equal(plain.status, 200);
  const padded = await json(
    port,
    `/api/deals?q=${'%20'.repeat(210)}logo`
      + `&min_amount_wei=${'0'.repeat(100)}1`,
  );
  assert.equal(padded.status, 200);
  assert.equal(padded.json.total, plain.json.total);
  const overCap = await json(
    port,
    `/api/deals?min_amount_wei=${'0'.repeat(10)}${'1'.repeat(79)}`,
  );
  assert.equal(overCap.status, 400);
  assert.equal(overCap.json.error.param, 'min_amount_wei');
});

test('CORS preflight names only the route methods', async (t) => {
  const app = await createApp(
    config({ corsOrigin: 'https://app.example.com' }),
    silent,
  );
  const { port } = await app.listen();
  t.after(() => app.close());
  const origin = { origin: 'https://app.example.com' };

  const readOnly = await raw(port, '/api/deals', {
    method: 'OPTIONS',
    headers: { ...origin, 'access-control-request-method': 'DELETE' },
  });
  assert.equal(readOnly.status, 204);
  assert.equal(
    readOnly.headers['access-control-allow-origin'],
    'https://app.example.com',
  );
  assert.equal(
    readOnly.headers['access-control-allow-methods'],
    'GET, HEAD, OPTIONS',
  );
  assert.equal(readOnly.headers.allow, 'GET, HEAD, OPTIONS');

  const collection = await raw(port, '/api/webhooks', {
    method: 'OPTIONS',
    headers: { ...origin, 'access-control-request-method': 'POST' },
  });
  assert.equal(
    collection.headers['access-control-allow-methods'],
    'GET, HEAD, POST, OPTIONS',
  );

  const item = await raw(port, '/api/webhooks/some-id', {
    method: 'OPTIONS',
    headers: { ...origin, 'access-control-request-method': 'PATCH' },
  });
  assert.equal(
    item.headers['access-control-allow-methods'],
    'GET, HEAD, PATCH, DELETE, OPTIONS',
  );

  // Without an allowlisted origin no CORS grant is made.
  const bare = await raw(port, '/api/deals', { method: 'OPTIONS' });
  assert.equal(bare.status, 204);
  assert.equal(bare.headers['access-control-allow-origin'], undefined);
  assert.equal(bare.headers['access-control-allow-methods'], undefined);
});

test('absent optional body under identity codings', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const created = await json(port, '/api/webhooks', {
    method: 'POST',
    body: { url: 'http://127.0.0.1:9/hook' },
  });
  assert.equal(created.status, 201);
  const id = created.json.id;

  // No body, no Content-Type, identity listed twice: the
  // absent body the test route accepts.
  const ping = await raw(port, `/api/webhooks/${id}/test`, {
    method: 'POST',
    headers: { 'content-encoding': 'identity, identity' },
  });
  assert.equal(ping.status, 202);

  // A malformed coding list is still refused by name, and
  // a real coding on an empty body is a truncated stream.
  const malformed = await raw(port, `/api/webhooks/${id}/test`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-encoding': 'identity,',
    },
  });
  assert.equal(malformed.status, 415);
  assert.equal(
    JSON.parse(malformed.body).error.param,
    'content-encoding',
  );
  const truncated = await raw(port, `/api/webhooks/${id}/test`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
    },
  });
  assert.equal(truncated.status, 400);
  assert.equal(
    JSON.parse(truncated.body).error.param,
    'content-encoding',
  );

  // The keyed DELETE reads its optional body the same way.
  const deleted = await raw(port, `/api/webhooks/${id}`, {
    method: 'DELETE',
    headers: {
      'content-encoding': 'identity,identity',
      'idempotency-key': 'delete-identity',
    },
  });
  assert.equal(deleted.status, 200);
  assert.equal(JSON.parse(deleted.body).deleted, true);
});
