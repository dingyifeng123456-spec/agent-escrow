'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { validateSnapshot } = require('../src/indexer');
const { ChainSource } = require('../src/chain');
const { sanitizeErrorMessage } = require('../src/errors');
const {
  validateWebhookUrl,
  resolveAndValidate,
  postWebhook,
} = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';

function config(overrides = {}) {
  return loadConfig(
    Object.assign(
      {
        dataSource: 'mock',
        host: '127.0.0.1',
        port: 0,
        dbPath: ':memory:',
        pollIntervalMs: 60000,
        webhookAllowPrivate: true,
        webhookRetryBaseMs: 1,
        webhookTimeoutMs: 1000,
      },
      overrides,
    ),
  );
}

async function startApp(overrides = {}) {
  const app = await createApp(config(overrides), silent);
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

function postJson(base, pathName, payload, headers = {}) {
  return fetch(base + pathName, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

function patchJson(base, pathName, payload, headers = {}) {
  return fetch(base + pathName, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

// ------------------------------------------------------------------
// Local-development receivers addressed by hostname
// ------------------------------------------------------------------

test('allowPrivate delivery reaches a hostname receiver, not only IP literals', async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // resolveAndValidate still resolves with allowPrivate: the
  // answers are what the connection pins to. Returning none
  // made http://localhost:PORT/... fail at connect time while
  // http://127.0.0.1:PORT/... worked.
  const answers = await resolveAndValidate('hooks.local', {
    allowPrivate: true,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.deepEqual(answers, [{ address: '127.0.0.1', family: 4 }]);

  const result = await postWebhook(`http://localhost:${port}/hook`, {
    headers: { 'content-type': 'application/json' },
    body: '{"hello":1}',
    timeoutMs: 2000,
    allowPrivate: true,
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(received, ['{"hello":1}']);
});

test('webhook URLs and RPC/CORS hosts reject impossible hostnames and port 0', () => {
  for (const url of [
    'https://./hook',
    'https://../hook',
    'https://a..b/hook',
    `https://${'a'.repeat(64)}.example.com/hook`,
    `https://${(`${'a'.repeat(63)}.`).repeat(5)}com/hook`,
    'http://localhost:0/hook',
  ]) {
    assert.equal(validateWebhookUrl(url, true).ok, false, url);
    assert.equal(validateWebhookUrl(url, false).ok, false, url);
  }
  // Ordinary spellings keep working, including a single-label
  // local name and a trailing dot.
  assert.equal(validateWebhookUrl('http://localhost:8787/hook', true).ok, true);
  assert.equal(validateWebhookUrl('https://example.com./hook', false).ok, true);

  assert.throws(
    () => loadConfig({ rpcUrl: 'https://./api' }),
    /rpcUrl must be a valid URL/,
  );
  assert.throws(
    () => loadConfig({ rpcUrl: 'https://rpc.example.com:0/api' }),
    /rpcUrl must be a valid URL/,
  );
  assert.throws(
    () => loadConfig({ corsOrigin: 'https://.' }),
    /CORS_ORIGIN entries must be origins/,
  );
});

// ------------------------------------------------------------------
// Nested transactions compose via savepoints
// ------------------------------------------------------------------

test('nested transactions roll back to their savepoint, not the outer work', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());

  store.transaction(() => {
    store.setMeta('a', '1');
    store.transaction(() => store.setMeta('b', '2'));
    // An inner failure the caller handles undoes only the
    // inner writes; the outer transaction still commits.
    assert.throws(
      () => store.transaction(() => {
        store.setMeta('c', '3');
        throw new Error('inner failure');
      }),
      /inner failure/,
    );
    store.setMeta('d', '4');
  });
  assert.equal(store.getMeta('a'), '1');
  assert.equal(store.getMeta('b'), '2');
  assert.equal(store.getMeta('c'), null);
  assert.equal(store.getMeta('d'), '4');

  // Helpers that open their own transaction compose inside a
  // caller's: deleteWebhook inside an outer transaction, and
  // an outer rollback undoes the delete too.
  store.createWebhook({
    id: 'wh-nested',
    url: 'https://hooks.example.com/hook',
    secret: 'nested-secret-0123456789',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  assert.throws(
    () => store.transaction(() => {
      assert.equal(store.deleteWebhook('wh-nested'), true);
      throw new Error('outer failure');
    }),
    /outer failure/,
  );
  assert.ok(store.getWebhook('wh-nested'), 'outer rollback restored the subscription');
  store.transaction(() => store.deleteWebhook('wh-nested'));
  assert.equal(store.getWebhook('wh-nested'), null);
});

// ------------------------------------------------------------------
// Rate limiting behind a proxy keys on the last X-Forwarded-For hop
// ------------------------------------------------------------------

test('TRUST_PROXY rate-limits by the last X-Forwarded-For hop', async (t) => {
  const { app, base } = await startApp({
    trustProxy: true,
    rateLimitCapacity: 3,
    rateLimitRefillPerSecond: 1,
  });
  t.after(() => app.close());

  // A proxy that appends puts the address it saw last; the
  // first entry is client-claimed. Rotating the forged first
  // entry must not mint a fresh bucket per request.
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(`${base}/api/stats`, {
      headers: { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.9` },
    });
    assert.equal(res.status, 200);
    await res.json();
  }
  const throttled = await fetch(`${base}/api/stats`, {
    headers: { 'x-forwarded-for': '198.51.100.99, 203.0.113.9' },
  });
  assert.equal(throttled.status, 429);
  await throttled.json();

  // A different last hop is a different client, and a header
  // that is not an IP literal falls back to the socket bucket
  // instead of becoming a bucket key of its own.
  const other = await fetch(`${base}/api/stats`, {
    headers: { 'x-forwarded-for': '203.0.113.10' },
  });
  assert.equal(other.status, 200);
  await other.json();
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(`${base}/api/stats`, {
      headers: { 'x-forwarded-for': `not-an-ip-${i}` },
    });
    assert.equal(res.status, 200);
    await res.json();
  }
  const garbageThrottled = await fetch(`${base}/api/stats`, {
    headers: { 'x-forwarded-for': 'not-an-ip-99' },
  });
  assert.equal(garbageThrottled.status, 429);
  await garbageThrottled.json();
});

// ------------------------------------------------------------------
// Log/error redaction covers PEM blocks and compound key names
// ------------------------------------------------------------------

test('sanitizeErrorMessage redacts PEM blocks, Digest params and compound keys', () => {
  const cases = [
    '-----BEGIN PRIVATE KEY----- MIIEvQIBADANBgkqhkiG9w0BAQEFAASC -----END PRIVATE KEY-----',
    'load failed -----BEGIN RSA PRIVATE KEY----- MIIEowIBAAKCAQEA7',
    'Authorization: Digest username="u", response="0123456789abcdef0123456789abcdef"',
    'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'x-agent-escrow-signature=sha256=abcdef0123456789',
    'password is hunter2secret',
    'api key is abcdef123456',
  ];
  for (const input of cases) {
    const output = sanitizeErrorMessage(input);
    assert.ok(output.includes('[redacted]'), `${input} -> ${output}`);
    for (const leaked of [
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'MIIEowIBAAKCAQEA7',
      '0123456789abcdef0123456789abcdef',
      'wJalrXUtnFEMI',
      'abcdef0123456789',
      'hunter2secret',
      'abcdef123456',
    ]) {
      assert.ok(!output.includes(leaked), `${input} -> ${output}`);
    }
  }
  // Ordinary diagnostic text passes through untouched,
  // including served validation messages that name a secret.
  assert.equal(
    sanitizeErrorMessage('secret must be a string of 16 to 256 characters'),
    'secret must be a string of 16 to 256 characters',
  );
  assert.equal(
    sanitizeErrorMessage('x-api-key header is missing or wrong'),
    'x-api-key header is missing or wrong',
  );
});

// ------------------------------------------------------------------
// Snapshot consistency: stats subsets, milestone shape, size ceiling
// ------------------------------------------------------------------

function snapshotDeal(overrides = {}) {
  return Object.assign(
    {
      deal_id: 0,
      buyer: BUYER,
      seller: SELLER,
      seller_assigned: true,
      state: 'OPEN',
      total_amount_wei: '1000',
      milestone_count: 1,
      milestones: [{ index: 0, amount_wei: '1000', state: 'OPEN' }],
    },
    overrides,
  );
}

test('snapshot stats must be strict counts bounded by deal_count', () => {
  const base = { deals: [snapshotDeal()], activity: [], activity_total: 0 };
  assert.throws(
    () => validateSnapshot({ ...base, stats: { deal_count: 1, open_count: 2 } }),
    /open_count is 2, more than deal_count 1/,
  );
  assert.throws(
    () => validateSnapshot({ ...base, stats: { deal_count: true } }),
    /deal_count is not a count/,
  );
  assert.throws(
    () => validateSnapshot({ ...base, stats: { deal_count: 1, settled_count: '' } }),
    /settled_count is not a count/,
  );
  assert.throws(
    () => validateSnapshot({
      ...base,
      stats: { deal_count: 1, total_locked_wei: ['1000'] },
    }),
    /total_locked_wei is not a wei integer/,
  );
  const ok = validateSnapshot({
    ...base,
    stats: { deal_count: 1, open_count: 1, total_locked_wei: '1000' },
  });
  assert.equal(ok.deals.length, 1);
});

test('milestone_count and milestone index mismatches are poison', () => {
  const stats = { deal_count: 1 };
  const mismatch = validateSnapshot({
    deals: [snapshotDeal({ milestone_count: 2 })],
    activity: [],
    activity_total: 0,
    stats,
  });
  assert.equal(mismatch.deals.length, 0);
  assert.match(mismatch.skipped.deals[0].reason, /milestone_count is 2/);

  const shuffled = validateSnapshot({
    deals: [snapshotDeal({
      milestones: [{ index: 1, amount_wei: '1000', state: 'OPEN' }],
    })],
    activity: [],
    activity_total: 0,
    stats,
  });
  assert.equal(shuffled.deals.length, 0);
  assert.match(shuffled.skipped.deals[0].reason, /index out of position/);

  // A legacy payload without milestone_count or indexes still
  // indexes: absence is not a mismatch.
  const legacyDeal = snapshotDeal();
  delete legacyDeal.milestone_count;
  delete legacyDeal.milestones[0].index;
  const legacy = validateSnapshot({
    deals: [legacyDeal],
    activity: [],
    activity_total: 0,
    stats,
  });
  assert.equal(legacy.deals.length, 1);
});

test('an over-ceiling snapshot is refused before the sweep', async () => {
  assert.throws(
    () => validateSnapshot({
      deals: new Array(100001).fill(null),
      activity: [],
      stats: {},
    }),
    /over the 100000 sanity ceiling/,
  );

  const calls = [];
  const source = new ChainSource(config({ dataSource: 'chain' }));
  source.client = {
    readContract: async ({ functionName }) => {
      calls.push(functionName);
      return { deal_count: 100001 };
    },
  };
  await assert.rejects(
    () => source.fetchSnapshot({ activityCursor: -1 }),
    /over the 100000 sanity ceiling/,
  );
  assert.deepEqual(calls, ['get_stats'], 'no deal pages were fetched');
});

// ------------------------------------------------------------------
// Subscription read/update surface
// ------------------------------------------------------------------

test('GET one, PATCH update/disable/enable, and list/delivery filters', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const created = await (
    await postJson(base, '/api/webhooks', {
      url: 'http://127.0.0.1:9/hook',
      events: ['*'],
    })
  ).json();
  assert.ok(created.secret);

  const one = await fetch(`${base}/api/webhooks/${created.id}`);
  assert.equal(one.status, 200);
  const oneBody = await one.json();
  assert.equal(oneBody.id, created.id);
  assert.equal(oneBody.active, true);
  assert.equal(oneBody.secret, undefined, 'secret is never read back');

  // Validation mirrors registration.
  for (const [body, pattern] of [
    [{}, /at least one field/],
    [{ bogus: 1 }, /unknown field/],
    [{ active: 'yes' }, /active must be a boolean/],
    [{ url: 'https://./hook' }, /not a valid hostname/],
    [{ events: ['deal.exploded'] }, /unknown event/],
    [{ secret: 'short' }, /secret must be a string/],
    [{ address: '0x0000000000000000000000000000000000000000' }, /zero address/],
  ]) {
    const res = await patchJson(base, `/api/webhooks/${created.id}`, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error.message, pattern);
  }

  // Queue a delivery without sending, then disable: the row
  // settles failed instead of stranding pending, and the
  // subscription survives for re-enabling.
  const [record] = app.dispatcher.enqueue(
    'deal.created',
    { deal: { deal_id: 0, buyer: BUYER, seller: SELLER } },
    { kick: false },
  );
  assert.equal(app.store.getDelivery(record.id).status, 'pending');

  const disabled = await patchJson(base, `/api/webhooks/${created.id}`, {
    active: false,
  });
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).active, false);
  const settled = app.store.getDelivery(record.id);
  assert.equal(settled.status, 'failed');
  assert.match(settled.last_error, /subscription disabled/);

  // Test ping and redeliver refuse while disabled instead of
  // queueing rows that can never send.
  const ping = await postJson(base, `/api/webhooks/${created.id}/test`, {});
  assert.equal(ping.status, 409);
  assert.equal((await ping.json()).error.code, 'subscription_disabled');
  const redeliver = await postJson(
    base,
    `/api/webhooks/${created.id}/deliveries/${record.id}/redeliver`,
    {},
  );
  assert.equal(redeliver.status, 409);
  assert.equal((await redeliver.json()).error.code, 'subscription_disabled');

  // Filters: subscriptions by active, deliveries by status.
  const inactive = await (await fetch(`${base}/api/webhooks?active=false`)).json();
  assert.deepEqual(inactive.webhooks.map((w) => w.id), [created.id]);
  const active = await (await fetch(`${base}/api/webhooks?active=true`)).json();
  assert.equal(active.total, 0);
  const badActive = await fetch(`${base}/api/webhooks?active=yes`);
  assert.equal(badActive.status, 400);
  await badActive.json();

  const failed = await (
    await fetch(`${base}/api/webhooks/${created.id}/deliveries?status=failed`)
  ).json();
  assert.deepEqual(failed.deliveries.map((d) => d.id), [record.id]);
  const pending = await (
    await fetch(`${base}/api/webhooks/${created.id}/deliveries?status=pending`)
  ).json();
  assert.equal(pending.total, 0);
  const badStatus = await fetch(
    `${base}/api/webhooks/${created.id}/deliveries?status=exploded`,
  );
  assert.equal(badStatus.status, 400);
  await badStatus.json();

  // Update url/events/address/secret and re-enable in one PATCH.
  const updated = await patchJson(base, `/api/webhooks/${created.id}`, {
    url: 'http://127.0.0.1:10/other',
    events: ['deal.created'],
    address: BUYER,
    active: true,
    secret: 'rotated-secret-0123456789',
  });
  assert.equal(updated.status, 200);
  const updatedBody = await updated.json();
  assert.equal(updatedBody.url, 'http://127.0.0.1:10/other');
  assert.deepEqual(updatedBody.events, ['deal.created']);
  assert.equal(updatedBody.address, BUYER);
  assert.equal(updatedBody.active, true);
  assert.equal(updatedBody.secret, undefined);
  assert.equal(
    app.store.getWebhook(created.id).secret,
    'rotated-secret-0123456789',
  );

  // Clearing the address filter with null.
  const cleared = await patchJson(base, `/api/webhooks/${created.id}`, {
    address: null,
  });
  assert.equal((await cleared.json()).address, null);
});

test('PATCH and GET one require auth before revealing existence', async (t) => {
  const { app, base } = await startApp({
    webhookApiKey: 'a-long-enough-key',
  });
  t.after(() => app.close());

  const getMissing = await fetch(`${base}/api/webhooks/no-such-id`);
  assert.equal(getMissing.status, 401);
  await getMissing.json();
  const patchMissing = await patchJson(base, '/api/webhooks/no-such-id', {
    active: false,
  });
  assert.equal(patchMissing.status, 401);
  await patchMissing.json();

  const headers = { 'x-api-key': 'a-long-enough-key' };
  const getAuthed = await fetch(`${base}/api/webhooks/no-such-id`, { headers });
  assert.equal(getAuthed.status, 404);
  await getAuthed.json();
  const patchAuthed = await patchJson(
    base,
    '/api/webhooks/no-such-id',
    { active: false },
    headers,
  );
  assert.equal(patchAuthed.status, 404);
  await patchAuthed.json();
});

// ------------------------------------------------------------------
// Client disconnects are not server faults
// ------------------------------------------------------------------

test('a client aborting mid-body is not logged as an unhandled error', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());
  const { port } = new URL(base);

  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await new Promise((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/webhooks',
          headers: {
            'content-type': 'application/json',
            'content-length': 1000,
          },
        },
        (res) => res.resume(),
      );
      req.on('error', () => {});
      req.write('{"url":');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 50);
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(
    logged.filter((line) => line.includes('[server] unhandled error')),
    [],
  );
  const health = await fetch(`${base}/health/live`);
  assert.equal(health.status, 200);
  await health.json();
});

test('docs describe PATCH, filters and the last-hop proxy rule', () => {
  const root = path.join(__dirname, '..', '..');
  const api = fs.readFileSync(path.join(root, 'docs', 'api.md'), 'utf8');
  const readme = fs.readFileSync(
    path.join(root, 'backend', 'README.md'),
    'utf8',
  );
  const envExample = fs.readFileSync(
    path.join(root, 'backend', '.env.example'),
    'utf8',
  );
  for (const text of [api, readme]) {
    assert.match(text, /PATCH \/api\/webhooks\/:id/);
    assert.match(text, /subscription_disabled/);
    assert.match(text, /deliveries\?status=/);
  }
  assert.match(readme, /last `X-Forwarded-For` hop/);
  assert.match(envExample, /keyed by its last/);
});
