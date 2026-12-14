'use strict';

// Data freshness on chain-data answers (Age / X-Snapshot-At,
// Warning 110 past the readiness budget), API-key strength
// whenever a key is configured (loopback development
// included, not only production or a routable bind), and a
// two-layer cap on stacked Content-Encoding codings.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const silent = { log() {}, warn() {}, error() {} };
const ADDRESS = '0x1111111111111111111111111111111111111111';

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

test('chain-data answers carry Age and X-Snapshot-At, no Warning while fresh', async (t) => {
  const { port } = await startApp(t, {
    corsOrigin: 'https://app.example.com',
  });
  const routes = [
    '/api/stats',
    '/api/actionable',
    '/api/deals?limit=2',
    '/api/deals/3',
    '/api/open',
    `/api/users/${ADDRESS}/deals`,
    `/api/sellers/${ADDRESS}`,
    `/api/buyers/${ADDRESS}`,
    '/api/activity?limit=2',
  ];
  let snapshotAt = null;
  for (const route of routes) {
    const res = await raw(port, 'GET', route, {
      origin: 'https://app.example.com',
    });
    assert.equal(res.status, 200, route);
    assert.match(res.headers.age, /^\d+$/, route);
    assert.ok(Number(res.headers.age) <= 60, `${route} age ${res.headers.age}`);
    assert.match(res.headers['x-snapshot-at'], /^\d+$/, route);
    // One snapshot behind every answer in the same round.
    if (snapshotAt === null) snapshotAt = res.headers['x-snapshot-at'];
    assert.equal(res.headers['x-snapshot-at'], snapshotAt, route);
    assert.equal(res.headers.warning, undefined, route);
    // A browser client can read the headers cross-origin.
    assert.match(
      res.headers['access-control-expose-headers'],
      /age, warning, x-snapshot-at/,
      route,
    );
  }
  // The stamp is the stats updated_at, not a second clock.
  const stats = await raw(port, 'GET', '/api/stats');
  assert.equal(Number(stats.headers['x-snapshot-at']), json(stats).updated_at);

  // A deal 404 is a statement about the snapshot too.
  const missing = await raw(port, 'GET', '/api/deals/999');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['x-snapshot-at'], snapshotAt);
  assert.match(missing.headers.age, /^\d+$/);

  // Non-chain answers do not claim a snapshot age: health
  // reports freshness in its body, webhooks are not chain data.
  const health = await raw(port, 'GET', '/health');
  assert.equal(health.headers.age, undefined);
  const hooks = await raw(port, 'GET', '/api/webhooks');
  assert.equal(hooks.headers['x-snapshot-at'], undefined);

  // Revalidation still works and the 304 carries the age:
  // the headers move without churning the ETag.
  const deals = await raw(port, 'GET', '/api/deals?limit=2');
  const revalidated = await raw(port, 'GET', '/api/deals?limit=2', {
    'if-none-match': deals.headers.etag,
  });
  assert.equal(revalidated.status, 304);
  assert.match(revalidated.headers.age, /^\d+$/);
  assert.equal(revalidated.headers['x-snapshot-at'], snapshotAt);
});

test('a snapshot past the freshness budget answers Warning 110', async (t) => {
  const { app, port } = await startApp(t);
  // Backdate the snapshot an hour, well past the derived
  // budget for a 60s poll interval, as a failing poll loop
  // would leave it.
  const cached = app.store.getStats();
  const backdated = Math.floor(Date.now() / 1000) - 3600;
  app.store.saveStats(cached.stats, backdated);

  for (const route of ['/api/deals?limit=1', '/api/stats', '/api/activity?limit=1']) {
    const res = await raw(port, 'GET', route);
    assert.equal(res.status, 200, route);
    assert.equal(Number(res.headers['x-snapshot-at']), backdated, route);
    assert.ok(Number(res.headers.age) >= 3600, `${route} age ${res.headers.age}`);
    assert.equal(res.headers.warning, '110 - "Response is stale"', route);
  }
});

test('a configured API key must be strong on loopback outside production too', () => {
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    for (const weak of [
      'short',
      's3cret-key',
      'aaaaaaaaaaaaaaaa',
      '1234567890123456',
      'passwordpassword',
    ]) {
      assert.throws(
        () => loadConfig({ host, webhookApiKey: weak }),
        /WEBHOOK_API_KEY (must be at least 16 characters|-- too weak)/,
        `${host} ${weak}`,
      );
    }
  }
  // Padding does not carry a short key past the check here
  // either.
  assert.throws(
    () => loadConfig({ host: '127.0.0.1', webhookApiKey: '  short  ' }),
    /at least 16/,
  );
  // The escape hatches waive the key requirement, not the
  // strength of a key that is present and enforced.
  assert.throws(
    () => loadConfig({
      host: '127.0.0.1', proxyAuthenticated: true, webhookApiKey: 'short',
    }),
    /at least 16/,
  );
  assert.throws(
    () => loadConfig({
      host: '0.0.0.0', allowInsecurePublic: true,
      webhookApiKey: 'aaaaaaaaaaaaaaaa',
    }),
    /too weak/,
  );
  // No key stays the local-development shape, and a strong
  // key is accepted on loopback as everywhere else.
  assert.equal(
    loadConfig({ host: '127.0.0.1', webhookApiKey: '' }).webhookApiKey, '',
  );
  assert.equal(
    loadConfig({ host: '127.0.0.1', webhookApiKey: 'a-long-enough-key' })
      .webhookApiKey,
    'a-long-enough-key',
  );
});

test('content codings stack at most two deep', async (t) => {
  const { port } = await startApp(t);
  const payload = Buffer.from(
    JSON.stringify({ url: 'http://127.0.0.1:9/hook' }),
  );
  const post = (coding, body) => raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json', 'content-encoding': coding,
  }, body);

  // Two layers decode, in reverse order of application.
  const two = await post(
    'gzip, gzip', zlib.gzipSync(zlib.gzipSync(payload)),
  );
  assert.equal(two.status, 201, two.body.toString('utf8'));
  // Identity decodes nothing, so it is not a layer.
  const withIdentity = await post(
    'identity, gzip, br',
    zlib.brotliCompressSync(zlib.gzipSync(payload)),
  );
  assert.equal(withIdentity.status, 201, withIdentity.body.toString('utf8'));

  // Three layers are refused before any decoding runs: a
  // correctly stacked body and outright garbage get the same
  // 415 naming the header, not a 201 or a decode 400.
  for (const [coding, body] of [
    ['gzip, gzip, gzip',
      zlib.gzipSync(zlib.gzipSync(zlib.gzipSync(payload)))],
    ['br, gzip, deflate',
      zlib.deflateSync(zlib.gzipSync(zlib.brotliCompressSync(payload)))],
    ['gzip, gzip, gzip', Buffer.from('not coded data at all')],
  ]) {
    const res = await post(coding, body);
    assert.equal(res.status, 415, coding);
    assert.equal(json(res).error.code, 'unsupported_media_type');
    assert.equal(json(res).error.param, 'content-encoding');
    assert.match(json(res).error.message, /at most 2/);
  }

  // Optional-body routes hold the same cap.
  const created = await post('identity', payload);
  assert.equal(created.status, 201);
  const queued = await raw(
    port, 'POST', `/api/webhooks/${json(created).id}/test`,
    {
      'content-type': 'application/json',
      'content-encoding': 'gzip, gzip, gzip',
    },
    zlib.gzipSync(zlib.gzipSync(zlib.gzipSync(Buffer.from('{}')))),
  );
  assert.equal(queued.status, 415);
  assert.equal(json(queued).error.param, 'content-encoding');
});

test('OpenAPI declares the freshness headers and the coding cap', async (t) => {
  const { port } = await startApp(t);
  const res = await raw(port, 'GET', '/api/openapi.json');
  assert.equal(res.status, 200);
  const doc = json(res);
  for (const path of [
    '/api/stats', '/api/actionable', '/api/deals', '/api/deals/{id}',
    '/api/open', '/api/users/{address}/deals',
    '/api/users/{address}/statement',
    '/api/sellers/{address}', '/api/buyers/{address}', '/api/activity',
  ]) {
    const headers = doc.paths[path].get.responses[200].headers;
    assert.ok(headers.Age, path);
    assert.ok(headers['X-Snapshot-At'], path);
    assert.ok(headers.Warning, path);
  }
  assert.match(doc.info.description, /Age and X-Snapshot-At/);
  assert.match(doc.info.description, /Warning 110/);
  assert.match(doc.info.description, /at most two codings stacked/);
  assert.match(doc.info.description, /loopback development included/);
});
