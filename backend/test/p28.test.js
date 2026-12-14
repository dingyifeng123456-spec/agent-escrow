'use strict';

// Reliability and validation gaps found by benchmarking the
// service against production webhook/indexer behaviour: a
// receiver answering 101 Switching Protocols used to hang a
// delivery (and its concurrency slot) forever because the
// abort signal no longer reaches an upgraded socket; config
// shapes no client or resolver can honour (a malformed
// loopback spelling claiming the loopback exemptions, the
// zero contract address, a CORS origin on port 0, an API key
// with spaces) started happily; RPC retry classification
// missed the HTTP status riding on the error object while
// retrying prose that merely contained a three-digit number;
// sync freshness was dated to the poll start instead of its
// completion; and a write refusing the identity coding was
// answered with the identity body it said it cannot read.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { loadConfig, isLoopbackHost } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { Indexer } = require('../src/indexer');
const { isRetryableRpcError } = require('../src/chain');
const {
  WebhookDispatcher, postWebhook, isBlockedIp,
} = require('../src/webhooks');
const { normalizeDeal } = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const API_KEY = 'p28-operator-key-0123456789-abcdef';

function config(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 1,
    webhookTimeoutMs: 1000,
  }, overrides));
}

async function startApp(t, overrides = {}) {
  const app = await createApp(config(overrides), silent);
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

test('a 101 protocol upgrade settles the delivery instead of hanging it', async (t) => {
  let hits = 0;
  const receiver = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(101, { upgrade: 'websocket', connection: 'Upgrade' });
    res.end();
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    receiver.closeAllConnections();
    receiver.close();
  });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const dispatcher = new WebhookDispatcher(store, config(), { logger: silent });
  const webhook = store.createWebhook({
    id: 'wh-upgrade',
    url: `http://127.0.0.1:${receiver.address().port}/hook`,
    secret: 'p28-signing-secret-0123456789',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const started = Date.now();
  const record = await dispatcher.deliver(webhook, 'webhook.test', {});
  assert.ok(Date.now() - started < 5000, 'delivery settled promptly');
  assert.equal(record.status, 'failed');
  assert.equal(record.attempts, 1, 'a 1xx answer is not retried');
  assert.equal(record.last_status_code, 101);
  assert.equal(hits, 1);
  await dispatcher.drain(1000);
  assert.equal(dispatcher.active.size, 0, 'concurrency slot released');
});

test('postWebhook enforces its own deadline without a caller signal', async (t) => {
  const receiver = http.createServer(() => {
    // Accept and never answer.
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    receiver.closeAllConnections();
    receiver.close();
  });
  const started = Date.now();
  await assert.rejects(
    () => postWebhook(`http://127.0.0.1:${receiver.address().port}/hook`, {
      headers: {},
      body: '{}',
      timeoutMs: 150,
      allowPrivate: true,
    }),
    /timed out after 150ms/,
  );
  assert.ok(Date.now() - started < 3000);
});

test('config refuses shapes no client or resolver can honour', () => {
  // A malformed loopback spelling is not loopback, and is
  // refused as a bind host instead of claiming exemptions.
  assert.equal(isLoopbackHost('127.999.1.1'), false);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
  for (const host of [
    '127.999.1.1', '999.1.1.1', '127.0.0.1:8787',
    'http://127.0.0.1', 'not a host',
  ]) {
    assert.throws(() => config({ host }), /HOST must be/, host);
  }
  // Bracketed IPv6 normalises to the form listen() takes;
  // wildcards and hostnames stay valid.
  assert.equal(config({ host: '[::1]' }).host, '::1');
  assert.equal(config({ host: '0.0.0.0', webhookApiKey: API_KEY }).host, '0.0.0.0');
  assert.equal(config({ host: 'localhost' }).host, 'localhost');

  assert.throws(
    () => config({ contractAddress: `0x${'0'.repeat(40)}` }),
    /zero address/,
  );
  assert.throws(
    () => config({ corsOrigin: 'https://app.example.com:0' }),
    /CORS_ORIGIN/,
  );
  assert.throws(
    () => config({ rpcUrl: 'https://rpc.example.com/api#fragment' }),
    /rpcUrl must be a valid URL/,
  );
  for (const key of [
    'abcd efgh ijkl mnop qrst uvwx',
    'abcd\nefgh-ijkl-mnop-qrst-uvwx',
    'abcdéfgh-ijkl-mnop-qrst-uvwx',
  ]) {
    assert.throws(
      () => config({ webhookApiKey: key }),
      /printable ASCII without spaces/,
    );
  }
  assert.equal(config({ webhookApiKey: API_KEY }).webhookApiKey, API_KEY);
});

test('SSRF ranges cover documentation and protocol-assignment prefixes', () => {
  assert.equal(isBlockedIp('3fff::1'), true);
  assert.equal(isBlockedIp('2001:1::1'), true);
  assert.equal(isBlockedIp('2001:3::1'), true);
  assert.equal(isBlockedIp('2606:4700:4700::1111'), false);
});

test('RPC retry classification reads the status on the error', () => {
  const withStatus = (status, message) => Object.assign(
    new Error(message), { status },
  );
  assert.equal(isRetryableRpcError(withStatus(503, 'Service Unavailable')), true);
  assert.equal(isRetryableRpcError(withStatus(429, 'slow down')), true);
  assert.equal(isRetryableRpcError(withStatus(408, 'request timeout')), true);
  assert.equal(isRetryableRpcError(withStatus(400, 'bad request')), false);
  assert.equal(
    isRetryableRpcError(Object.assign(new Error('limit exceeded'), { code: -32005 })),
    true,
  );
  assert.equal(
    isRetryableRpcError(Object.assign(new Error('internal error'), { code: -32603 })),
    true,
  );
  assert.equal(
    isRetryableRpcError(Object.assign(new Error('invalid params'), { code: -32602 })),
    false,
  );
  // Deterministic execution errors stay deterministic even
  // when a gateway wrapped them in a 5xx.
  assert.equal(
    isRetryableRpcError(withStatus(500, 'execution failed: revert')),
    false,
  );
  // Prose containing a three-digit number is not a status.
  assert.equal(isRetryableRpcError(new Error('deal 500 not found')), false);
  assert.equal(isRetryableRpcError(new Error('HTTP 502 from gateway')), true);
  assert.equal(isRetryableRpcError(new Error('fetch failed')), true);
});

test('401 message survives redaction; identity refusal negotiates writes', async (t) => {
  const { app, port } = await startApp(t, { webhookApiKey: API_KEY });

  const unauthenticated = await raw(port, 'GET', '/api/webhooks');
  assert.equal(unauthenticated.status, 401);
  assert.match(
    json(unauthenticated).error.message,
    /x-api-key header or the Authorization header/,
  );
  assert.doesNotMatch(json(unauthenticated).error.message, /redacted/);

  // A write refusing the identity coding is a 406 before the
  // write lands: mutation answers are identity-only, so
  // there is no coding this service can answer in -- and no
  // subscription may be created behind the refusal.
  const refused = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json',
    'x-api-key': API_KEY,
    'accept-encoding': 'identity;q=0, gzip',
  }, JSON.stringify({ url: 'http://127.0.0.1:9/hook' }));
  assert.equal(refused.status, 406);
  assert.equal(json(refused).error.code, 'not_acceptable');
  assert.equal(json(refused).error.param, 'accept-encoding');
  assert.equal(app.store.webhookCount(), 0);

  // The same write without the refusal lands normally.
  const created = await raw(port, 'POST', '/api/webhooks', {
    'content-type': 'application/json',
    'x-api-key': API_KEY,
  }, JSON.stringify({ url: 'http://127.0.0.1:9/hook' }));
  assert.equal(created.status, 201);

  // A read refusing identity but accepting gzip gets even
  // its error body gzipped, not the identity body it refused.
  const missing = await raw(port, 'GET', '/api/deals/999', {
    'accept-encoding': 'identity;q=0, gzip',
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['content-encoding'], 'gzip');
  const decoded = JSON.parse(zlib.gunzipSync(missing.body).toString('utf8'));
  assert.equal(decoded.error.code, 'not_found');
});

test('sync freshness dates to completion and reports its duration', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.setMeta('last_skipped_deals', 2);
  store.setMeta('last_skipped_activity', 3);
  const source = {
    kind: 'mock',
    async fetchSnapshot() {
      await new Promise((resolve) => { setTimeout(resolve, 1100); });
      return {
        stats: { deal_count: 0 },
        deals: [],
        activity: [],
        activity_total: 0,
        activity_total_authoritative: true,
        activity_floor: null,
      };
    },
  };
  const indexer = new Indexer({
    source,
    store,
    dispatcher: { enqueue: () => [], kick() {} },
    config: config(),
    logger: silent,
  });
  // Skipped counts from before the restart are reported
  // before the first poll of this process lands.
  assert.deepEqual(indexer.status().skipped, { deals: 2, activity: 3 });

  const startedAt = Math.floor(Date.now() / 1000);
  const result = await indexer.syncOnce();
  assert.equal(result.ok, true);
  assert.ok(result.duration_ms >= 1000, `duration ${result.duration_ms}`);
  assert.ok(
    result.at >= startedAt + 1,
    'completion second, not the poll start',
  );
  assert.equal(store.getStats().updated_at, result.at);
  assert.equal(indexer.status().last_success_at, result.at);
  assert.equal(indexer.status().last_sync_duration_ms, result.duration_ms);
});

test('recovery pages the outbox without skipping rows behind orphans', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = config({ webhookMaxPendingPerWebhook: 10 });
  const dispatcher = new WebhookDispatcher(store, cfg, { logger: silent });
  store.createWebhook({
    id: 'wh-a',
    url: 'http://127.0.0.1:9/hook',
    secret: 'p28-signing-secret-0123456789',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const row = (id, webhookId, seq, extra = {}) => store.recordDelivery({
    id,
    webhook_id: webhookId,
    event: 'deal.created',
    deal_id: 1,
    status: 'pending',
    attempts: 0,
    last_status_code: null,
    last_error: null,
    payload: JSON.stringify({ id, event: 'deal.created', sequence: seq }),
    created_at: 1000 + seq,
    delivered_at: null,
    seq,
    next_attempt_at: null,
    ...extra,
  }, { webhookKnown: true });
  // Orphan and exhausted rows sit in the first page; the
  // rows behind them (past one 1000-row page) must still be
  // reached. Settling either mid-scan would shift the
  // offset pages and skip them.
  row('orphan', 'wh-ghost', 1, { created_at: 1 });
  row('exhausted', 'wh-a', 1, { created_at: 2, attempts: 99 });
  for (let seq = 2; seq <= 1005; seq += 1) row(`d-${seq}`, 'wh-a', seq);

  const recovered = dispatcher.recover({ kick: false });
  assert.equal(recovered, 10, 'pending cap recovered');
  assert.equal(dispatcher.queue.length, 10);
  assert.equal(dispatcher.outboxBacklog, true);
  assert.equal(store.getDelivery('orphan'), null);
  assert.equal(store.getDelivery('exhausted').status, 'failed');
  // The tail of the outbox was scanned, not skipped: the
  // newest rows are still pending for refill.
  assert.equal(store.getDelivery('d-1005').status, 'pending');
});

test('actionable and seller stats keep their answers on narrowed scans', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Math.floor(Date.now() / 1000);
  const deal = (id, state, extra = {}) => normalizeDeal({
    deal_id: id,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state,
    total_amount_wei: '1000',
    milestones: [{
      index: 0, amount_wei: '1000', state: 'OPEN',
      delivery_deadline: now - 60,
    }],
    ...extra,
  });
  store.upsertDeal(deal(1, 'OPEN'), now);
  store.upsertDeal(deal(2, 'RELEASED'), now);
  store.upsertDeal(deal(3, 'CANCELLED'), now);
  const page = store.listActionable({ limit: 50, offset: 0, nowSeconds: now });
  assert.deepEqual(page.actionable.map((item) => item.deal_id), [1]);
  const mine = store.listActionable({
    limit: 50, offset: 0, nowSeconds: now, address: SELLER,
  });
  assert.deepEqual(mine.actionable.map((item) => item.deal_id), [1]);

  // Legacy timeout scoring still finds its activity entry
  // through the seller-scoped join.
  store.insertActivity([{
    seq: 0, ts: now, deal_id: 3, milestone_index: 0,
    action: 'timeout_refunded', actor: BUYER, detail: '',
  }]);
  const stats = store.sellerStats(SELLER);
  assert.equal(stats.timeout_count, 1);
});

test('docs and OpenAPI describe the p28 behaviour', async (t) => {
  const { port } = await startApp(t);
  const health = await raw(port, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(typeof json(health).last_sync_duration_ms, 'number');

  const doc = json(await raw(port, 'GET', '/api/openapi.json'));
  const healthSchema = doc.components.schemas.HealthReport;
  assert.ok(healthSchema.required.includes('last_sync_duration_ms'));
  assert.ok(healthSchema.properties.last_sync_duration_ms);
  assert.match(doc.info.description, /Mutation responses are identity-coded only/);

  const readme = fs.readFileSync(
    path.join(__dirname, '..', 'README.md'), 'utf8',
  );
  assert.match(readme, /101.*protocol/);
  assert.match(readme, /last_sync_duration_ms/);
  assert.match(readme, /zero address is refused/);
  assert.match(readme, /p28\.test\.js/);
});
