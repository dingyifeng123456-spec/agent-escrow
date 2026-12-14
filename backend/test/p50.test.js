'use strict';

// Round 64 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - A subscription's event set was stored and served in
//    the spelling it arrived in, so a PATCH that only
//    reordered the list, repeated an entry, or spelled
//    out the events '*' already names moved the
//    representation and its ETag -- a read-modify-write
//    client holding the previous validator lost to an
//    edit that changed nothing it subscribed to. The
//    idempotency hash already judged the set; the stored
//    representation now is the set.
//  - Two Idempotency-Key header lines were comma-joined
//    by Node into a value that is neither key and refused
//    for the embedded space, naming the wrong fault: a
//    proxy appending its own key beside the caller's
//    turned the retry the key exists for into a
//    misleading 400 instead of the duplicate-singleton
//    refusal the credential and media-type lines get.
//  - Error-message redaction missed the double-encoded
//    JSON credential pair ({\"apiKey\":\"...\"}, an
//    upstream error body quoted inside another JSON
//    string) and a labelled mnemonic / seed phrase,
//    serving both verbatim from /health and the delivery
//    log, while ordinary prose about a seed phrase must
//    stay readable.

const test = require('node:test');
const assert = require('node:assert/strict');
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

test('the event set is stored and served in canonical form', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const created = await json(port, '/api/webhooks', {
    method: 'POST',
    body: {
      url: 'http://127.0.0.1:9/hook',
      events: ['deal.updated', 'activity', 'deal.updated'],
    },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.events, ['activity', 'deal.updated']);
  const etag = created.headers.etag;
  assert.ok(etag);

  // The same set reordered is the same subscription: the
  // PATCH lands under the validator the create issued and
  // the representation (and validator) does not move.
  const route = `/api/webhooks/${created.json.id}`;
  const reordered = await json(port, route, {
    method: 'PATCH',
    headers: { 'if-match': etag },
    body: { events: ['activity', 'deal.updated'] },
  });
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.json.events, ['activity', 'deal.updated']);
  assert.equal(reordered.headers.etag, etag);

  // '*' absorbs the events written beside it, on the way
  // in and on every later spelling of the same set.
  const starred = await json(port, route, {
    method: 'PATCH',
    headers: { 'if-match': etag },
    body: { events: ['activity', '*'] },
  });
  assert.equal(starred.status, 200);
  assert.deepEqual(starred.json.events, ['*']);
  const restarred = await json(port, route, {
    method: 'PATCH',
    headers: { 'if-match': starred.headers.etag },
    body: { events: ['*'] },
  });
  assert.equal(restarred.status, 200);
  assert.equal(restarred.headers.etag, starred.headers.etag);

  // A row stored before the canonical spelling serves as
  // the set it is, not the spelling it was written in.
  app.store.createWebhook({
    id: 'legacy-events',
    url: 'http://127.0.0.1:9/legacy',
    secret: 'aB3!xY9zQwErTy78UiOp99',
    events: ['deal.updated', '*', 'activity'],
    address: null,
    createdAt: 1,
  });
  const legacy = await json(port, '/api/webhooks/legacy-events');
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.json.events, ['*']);

  // The machine-readable contract says the same.
  const document = await json(port, '/api/openapi.json');
  const served = document.json.components.schemas.Webhook
    .properties.events;
  assert.equal(served.uniqueItems, true);
  assert.match(served.description, /canonical/);
  const written = document.json.components.schemas.WebhookCreate
    .properties.events;
  assert.match(written.description, /as a set/);
});

test('a duplicated Idempotency-Key header is refused by name', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const body = { url: 'http://127.0.0.1:9/hook' };
  for (const keys of [['dup-key', 'dup-key'], ['key-one', 'key-two']]) {
    const refused = await json(port, '/api/webhooks', {
      method: 'POST',
      headers: { 'idempotency-key': keys },
      body,
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error.param, 'idempotency-key');
    assert.match(refused.json.error.message, /sent twice/);
  }
  // Neither ambiguous request created anything.
  const empty = await json(port, '/api/webhooks');
  assert.equal(empty.json.total, 0);

  // One key, sent once, still creates and replays.
  const created = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'single-key' },
    body,
  });
  assert.equal(created.status, 201);
  const replay = await json(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'idempotency-key': 'single-key' },
    body,
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers['idempotent-replay'], 'true');
  assert.equal(replay.json.id, created.json.id);

  // A duplicated key on DELETE deletes nothing.
  const refusedDelete = await json(
    port, `/api/webhooks/${created.json.id}`,
    {
      method: 'DELETE',
      headers: { 'idempotency-key': ['del-key', 'del-key'] },
    },
  );
  assert.equal(refusedDelete.status, 400);
  assert.equal(refusedDelete.json.error.param, 'idempotency-key');
  const stillThere = await json(port, `/api/webhooks/${created.json.id}`);
  assert.equal(stillThere.status, 200);
});

test('error redaction covers double-encoded pairs and seed phrases', () => {
  const doubleEncoded = [
    String.raw`upstream {\"apiKey\":\"hunter2secretvalue\"} rejected`,
    String.raw`upstream {\"password\":\"a\\\"bsecretvalue\"} rejected`,
  ];
  for (const input of doubleEncoded) {
    const output = sanitizeErrorMessage(input);
    assert.ok(!output.includes('secretvalue'), output);
    assert.ok(output.includes('[redacted]'), output);
  }
  // A double-encoded non-credential pair stays readable.
  assert.equal(
    sanitizeErrorMessage(String.raw`{\"deal_id\":3,\"state\":\"OPEN\"}`),
    String.raw`{\"deal_id\":3,\"state\":\"OPEN\"}`,
  );

  const phrase = 'abandon ability able about above absent absorb '
    + 'abstract absurd abuse access accident';
  for (const input of [
    `mnemonic: ${phrase}`,
    `seed phrase is ${phrase}`,
    `recovery phrase = ${phrase.split(' ').join(', ')}`,
  ]) {
    const output = sanitizeErrorMessage(input);
    assert.ok(!output.includes('abandon'), output);
    assert.ok(output.includes('[redacted]'), output);
  }
  // Prose about a phrase is not the phrase.
  assert.equal(
    sanitizeErrorMessage('seed phrase is required for recovery'),
    'seed phrase is required for recovery',
  );
  assert.equal(
    sanitizeErrorMessage('mnemonic phrase must be backed up offline'),
    'mnemonic phrase must be backed up offline',
  );
});
