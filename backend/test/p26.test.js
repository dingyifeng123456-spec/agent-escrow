'use strict';

// An idempotency key names one request, preconditions
// included: the same key and body retried under a different
// If-Match used to replay the first response, silently
// bypassing the optimistic lock declared on the retry. The
// request hash now covers If-Match / If-None-Match, so that
// retry is a 409 conflict, while an identical retry still
// replays.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const silent = { log() {}, warn() {}, error() {} };

async function startApp(t) {
  const config = loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 10,
    webhookTimeoutMs: 1000,
  });
  const app = await createApp(config, silent);
  const address = await app.listen();
  t.after(() => app.close());
  return address.port;
}

function raw(port, method, route, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: route, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('idempotency hash covers If-Match preconditions', async (t) => {
  const port = await startApp(t);
  const created = await raw(
    port, 'POST', '/api/webhooks',
    { 'content-type': 'application/json' },
    JSON.stringify({ url: 'https://example.com/hook', events: ['activity'] }),
  );
  assert.equal(created.status, 201);
  const id = created.json.id;
  const etag = created.headers.etag;
  assert.ok(etag, 'creation returns an etag to precondition on');

  const patchBody = JSON.stringify({ active: false });
  const first = await raw(
    port, 'PATCH', `/api/webhooks/${id}`,
    {
      'content-type': 'application/json',
      'idempotency-key': 'patch-1',
      'if-match': etag,
    },
    patchBody,
  );
  assert.equal(first.status, 200);

  // Identical retry replays.
  const replay = await raw(
    port, 'PATCH', `/api/webhooks/${id}`,
    {
      'content-type': 'application/json',
      'idempotency-key': 'patch-1',
      'if-match': etag,
    },
    patchBody,
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['idempotent-replay'], 'true');

  // Same key and body, different precondition: conflict, not
  // a replay that bypasses the declared lock.
  const conflict = await raw(
    port, 'PATCH', `/api/webhooks/${id}`,
    {
      'content-type': 'application/json',
      'idempotency-key': 'patch-1',
      'if-match': `"${'0'.repeat(64)}"`,
    },
    patchBody,
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, 'idempotency_conflict');
});
