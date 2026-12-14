'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  loadConfig, parseAllowedHosts, hostHeaderVerdict,
} = require('../src/config');
const { createApp } = require('../src/app');
const { Store, MAX_Q_WORDS } = require('../src/db');
const { actionableForDeal } = require('../src/actionable');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const NOW = 1800000000;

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

// Raw request with a caller-chosen Host header (fetch would
// derive Host from the URL and cannot spell a rebinding name).
function requestWithHost(port, hostHeader, {
  method = 'GET', path: requestPath = '/health/live', headers = {},
} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers: { host: hostHeader, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: text ? JSON.parse(text) : null,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.end(text));
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

// ------------------------------------------------------------------
// Host allowlist: config parsing
// ------------------------------------------------------------------

test('ALLOWED_HOSTS parses exact hosts and refuses malformed entries', () => {
  const saved = process.env.ALLOWED_HOSTS;
  try {
    delete process.env.ALLOWED_HOSTS;
    assert.deepEqual(loadConfig({}).allowedHosts, []);
    process.env.ALLOWED_HOSTS = 'api.example.com, [2001:db8::2]';
    assert.deepEqual(
      loadConfig({}).allowedHosts,
      ['api.example.com', '[2001:db8:0:0:0:0:0:2]'],
    );
  } finally {
    if (saved === undefined) delete process.env.ALLOWED_HOSTS;
    else process.env.ALLOWED_HOSTS = saved;
  }
  assert.deepEqual(
    loadConfig({
      allowedHosts: 'API.Example.com., api.example.com:8443, '
        + '[2001:db8::1]:8787, 192.0.2.10',
    }).allowedHosts,
    [
      'api.example.com',
      'api.example.com:8443',
      '[2001:db8:0:0:0:0:0:1]:8787',
      '192.0.2.10',
    ],
  );
  // Array overrides and duplicates normalise the same way.
  assert.deepEqual(
    parseAllowedHosts(['Example.COM', 'example.com.', 'example.com']),
    ['example.com'],
  );
  for (const bad of [
    '*.example.com',
    'https://api.example.com',
    'api.example.com/path',
    'user@api.example.com',
    'api.example.com:0',
    'api.example.com:65536',
    'api.example.com:https',
    '999.1.1.1',
    '127.000.0.1',
    '[127.0.0.1]',
    'bad host.example.com',
    '-bad.example.com',
  ]) {
    assert.throws(
      () => loadConfig({ allowedHosts: bad }),
      /ALLOWED_HOSTS/,
      bad,
    );
  }
  assert.throws(
    () => loadConfig({
      allowedHosts: Array.from({ length: 65 }, (_, i) => `h${i}.example.com`),
    }),
    /at most 64/,
  );
  assert.throws(
    () => loadConfig({ allowedHosts: 42 }),
    /allowedHosts must be a string or an array/,
  );
});

test('hostHeaderVerdict: loopback, bind host and configured names only', () => {
  const allowed = parseAllowedHosts(
    'api.example.com, pinned.example.com:8443',
  );
  for (const host of [
    'localhost',
    'localhost:8787',
    'app.localhost:8787',
    '127.0.0.1:8787',
    '127.0.0.2',
    '[::1]:8787',
    '[0:0::1]',
    '[::ffff:127.0.0.1]:8787',
    'api.example.com',
    'API.example.com.:443',
    'pinned.example.com:8443',
  ]) {
    assert.equal(hostHeaderVerdict(host, allowed, '127.0.0.1'), 'ok', host);
  }
  for (const host of [
    'evil.example.com',
    'api.example.com.evil.com',
    'pinned.example.com',
    'pinned.example.com:443',
    '192.168.1.10:8787',
    '0.0.0.0:8787',
  ]) {
    assert.equal(
      hostHeaderVerdict(host, allowed, '127.0.0.1'),
      'not_allowed',
      host,
    );
  }
  // A specific bind host is an implicit entry; a wildcard
  // bind names no host and allows nothing by itself.
  assert.equal(
    hostHeaderVerdict('192.168.1.10:8787', [], '192.168.1.10'), 'ok',
  );
  assert.equal(
    hostHeaderVerdict('192.168.1.10:8787', [], '0.0.0.0'), 'not_allowed',
  );
  assert.equal(hostHeaderVerdict('[::]:8787', [], '::'), 'not_allowed');
  for (const host of [
    '', '  ', 'bad host', 'user@api.example.com', 'api.example.com/x',
    'api.example.com:0', '[127.0.0.1]', '999.1.1.1', '*.example.com',
    undefined, null,
  ]) {
    assert.equal(hostHeaderVerdict(host, allowed, '127.0.0.1'), 'invalid', String(host));
  }
});

test('Host check runs before routing; proxy name must be configured', async (t) => {
  const { port } = await startApp(t);
  const rebound = await requestWithHost(port, 'evil.example.com', {
    path: '/api/deals',
  });
  assert.equal(rebound.status, 421);
  assert.equal(rebound.body.error.code, 'misdirected_request');
  assert.equal(rebound.body.error.param, 'host');
  assert.equal(rebound.headers['x-content-type-options'], 'nosniff');
  // Even OPTIONS and unknown paths are refused first.
  const options = await requestWithHost(port, 'evil.example.com', {
    method: 'OPTIONS', path: '/api/deals',
  });
  assert.equal(options.status, 421);
  const unknown = await requestWithHost(port, 'evil.example.com', {
    path: '/no-such-route',
  });
  assert.equal(unknown.status, 421);
  // X-Forwarded-Host neither condemns a loopback Host nor
  // rescues a foreign one.
  const forwarded = await requestWithHost(port, '127.0.0.1', {
    headers: { 'x-forwarded-host': 'evil.example.com' },
  });
  assert.equal(forwarded.status, 200);
  const rescued = await requestWithHost(port, 'evil.example.com', {
    headers: { 'x-forwarded-host': '127.0.0.1' },
  });
  assert.equal(rescued.status, 421);
  // A missing Host (HTTP/1.0) is a 400, not a route answer.
  const missing = await rawRequest(
    port, 'GET /health/live HTTP/1.0\r\n\r\n',
  );
  assert.match(missing, /^HTTP\/1\.1 400 /);
  assert.match(missing, /"param":"host"/);
});

test('configured proxy Host passes; other names still refused', async (t) => {
  const { port } = await startApp(t, {
    allowedHosts: 'api.example.com',
    trustProxy: true,
    proxyAuthenticated: true,
  });
  const proxied = await requestWithHost(port, 'api.example.com', {
    path: '/api/stats',
    headers: { 'x-forwarded-for': '198.51.100.7' },
  });
  assert.equal(proxied.status, 200);
  const other = await requestWithHost(port, 'other.example.com', {
    path: '/api/stats',
  });
  assert.equal(other.status, 421);
  const local = await requestWithHost(port, `localhost:${port}`);
  assert.equal(local.status, 200);
});

// ------------------------------------------------------------------
// Actionable restricted marking
// ------------------------------------------------------------------

function actionableDeal(milestoneExtra = {}) {
  return {
    deal_id: 1,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'OPEN',
    amount_wei: '1000',
    active_milestone_index: 0,
    milestones: [{
      index: 0,
      state: 'OPEN',
      amount_wei: '1000',
      delivery_deadline: 0,
      review_deadline: 0,
      judge_deadline: 0,
      judge_next_at: 0,
      judge_failures: 0,
      settlement_proposer: '',
      settlement_expires_at: 0,
      ...milestoneExtra,
    }],
  };
}

test('live settlement offer restricts review-timeout and judge-deadline actions', () => {
  const live = {
    settlement_proposer: BUYER, settlement_expires_at: NOW + 100,
  };
  const review = actionableForDeal(actionableDeal({
    state: 'DELIVERED', review_deadline: NOW - 5, ...live,
  }), NOW);
  assert.equal(review[0].kind, 'review_timeout_release');
  assert.equal(review[0].restricted_to_parties, true);

  // Both judge-deadline outcomes: forced first attempt and
  // the 50/50 fallback after the hard backstop.
  const forced = actionableForDeal(actionableDeal({
    state: 'DISPUTED', judge_deadline: NOW - 5, judge_failures: 0, ...live,
  }), NOW);
  assert.equal(forced[0].kind, 'judge_first_attempt');
  assert.equal(forced[0].restricted_to_parties, true);
  const fallback = actionableForDeal(actionableDeal({
    state: 'DISPUTED',
    judge_deadline: NOW - 4 * 24 * 3600,
    judge_failures: 1,
    ...live,
  }), NOW);
  assert.equal(fallback[0].kind, 'judge_fallback');
  assert.equal(fallback[0].restricted_to_parties, true);

  // Lapsed offer, expiry exactly now (still live), and an
  // expiry with no proposer.
  const lapsed = actionableForDeal(actionableDeal({
    state: 'DELIVERED',
    review_deadline: NOW - 5,
    settlement_proposer: BUYER,
    settlement_expires_at: NOW - 1,
  }), NOW);
  assert.equal(lapsed[0].restricted_to_parties, false);
  const boundary = actionableForDeal(actionableDeal({
    state: 'DISPUTED',
    judge_deadline: NOW - 5,
    settlement_proposer: SELLER,
    settlement_expires_at: NOW,
  }), NOW);
  assert.equal(boundary[0].restricted_to_parties, true);
  const noProposer = actionableForDeal(actionableDeal({
    state: 'DELIVERED',
    review_deadline: NOW - 5,
    settlement_expires_at: NOW + 100,
  }), NOW);
  assert.equal(noProposer[0].restricted_to_parties, false);
});

// ------------------------------------------------------------------
// Buyer stats past the bound-variable limit
// ------------------------------------------------------------------

test('buyerStats answers for a buyer past the SQLite variable limit', (t) => {
  const store = new Store(':memory:', { logger: silent });
  t.after(() => store.close());
  // Past the current 32766 bound-variable ceiling (and far
  // past the older 999): the old IN (?, ?, ...) form threw
  // here instead of answering.
  const dealCount = 40000;
  const insert = store.db.prepare(
    'INSERT INTO deals(deal_id, buyer, seller, seller_assigned, state, '
      + 'amount_wei, title, created_at, payload, payload_hash, '
      + 'updated_at, search_text) '
      + "VALUES(?, ?, ?, 1, 'OPEN', '1000', '', 0, '{}', '', 0, '')",
  );
  store.transaction(() => {
    for (let id = 0; id < dealCount; id += 1) {
      insert.run(id, BUYER, SELLER);
    }
    // One deal of another buyer, whose activity must not leak in.
    insert.run(dealCount, SELLER, BUYER);
  });
  store.insertActivity([
    {
      seq: 0, ts: 1, deal_id: 0, milestone_index: -1,
      action: 'deal_cancelled', actor: BUYER, detail: '',
    },
    {
      seq: 1, ts: 1, deal_id: dealCount - 1, milestone_index: 0,
      action: 'delivery_disputed', actor: BUYER, detail: '',
    },
    {
      seq: 2, ts: 1, deal_id: dealCount - 1, milestone_index: 0,
      action: 'delivery_judged', actor: BUYER,
      detail: 'seller_percent=80',
    },
    {
      seq: 3, ts: 1, deal_id: dealCount, milestone_index: -1,
      action: 'deal_cancelled', actor: SELLER, detail: '',
    },
  ]);
  const stats = store.buyerStats(BUYER);
  assert.equal(stats.total_deals, dealCount);
  assert.equal(stats.cancellation_count, 1);
  assert.equal(stats.dispute_initiated_count, 1);
  assert.equal(stats.dispute_lost_count, 1);
});

// ------------------------------------------------------------------
// q search: whitelist, deduplication, word cap
// ------------------------------------------------------------------

function searchableDeal(dealId, extra = {}) {
  return Object.assign({
    deal_id: dealId,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'DISPUTED',
    title: 'Alpha report',
    criteria: 'Beta sources',
    total_amount_wei: '1000',
    amount_wei: '1000',
    created_at: 1700000000,
    milestones: [{
      index: 0,
      title: 'Gamma draft',
      criteria: 'Delta tables',
      amount_wei: '1000',
      state: 'DISPUTED',
      delivery_note: 'noteonlytoken',
      dispute_reason: 'reasononlytoken',
      verdict_reason: 'verdictonlytoken',
      settlement_proposer: BUYER,
      judge_failures: 2,
      delivery_files: [{
        name: 'epsilon-ledger.csv',
        sha256: 'a'.repeat(64),
      }],
      evidence_items: [{
        url: 'https://example.com/zetaonlytoken',
        evidence_hash: 'b'.repeat(64),
        evidence_excerpt: '',
      }],
    }],
  }, extra);
}

test('q matches whitelisted text only, never JSON keys or other values', (t) => {
  const store = new Store(':memory:', { logger: silent });
  t.after(() => store.close());
  store.upsertDeal(searchableDeal(0), 1700000000);
  const total = (q) => store.listDeals({ q }).total;
  for (const q of [
    'alpha', 'beta', 'gamma', 'delta', 'epsilon-ledger.csv', 'ledger',
  ]) {
    assert.equal(total(q), 1, q);
  }
  for (const q of [
    'settlement_proposer',
    'judge_failures',
    'delivery_note',
    'delivery_files',
    'noteonlytoken',
    'reasononlytoken',
    'verdictonlytoken',
    'zetaonlytoken',
    'disputed',
    BUYER,
    'a'.repeat(64),
  ]) {
    assert.equal(total(q), 0, q);
  }
});

test('v10 migration rebuilds search_text without the JSON blob', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escrow-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'escrow.db');
  const seed = new Store(dbPath, { logger: silent });
  seed.upsertDeal(searchableDeal(0), 1700000000);
  seed.close();

  // Simulate a v9 row whose search_text still joins the
  // whole milestones JSON, key names included.
  const raw = new DatabaseSync(dbPath);
  raw.prepare('UPDATE deals SET search_text = ? WHERE deal_id = 0')
    .run('alpha report\n[{"settlement_proposer":"x","judge_failures":2}]');
  raw.exec('PRAGMA user_version = 9');
  raw.close();

  const store = new Store(dbPath, { logger: silent });
  t.after(() => store.close());
  assert.equal(store.schemaVersion, Store.SCHEMA_VERSION);
  assert.equal(store.listDeals({ q: 'settlement_proposer' }).total, 0);
  assert.equal(store.listDeals({ q: 'judge_failures' }).total, 0);
  assert.equal(store.listDeals({ q: 'alpha' }).total, 1);
  assert.equal(store.listDeals({ q: 'epsilon-ledger.csv' }).total, 1);
});

test('q words deduplicate and cap at the distinct-word limit', (t) => {
  const store = new Store(':memory:', { logger: silent });
  t.after(() => store.close());
  store.upsertDeal(searchableDeal(0), 1700000000);
  store.upsertDeal(searchableDeal(1, { title: 'Alpha second' }), 1700000000);

  // Repeats (any case) are one word, however many arrive.
  assert.equal(
    store.listDeals({ q: 'alpha '.repeat(50) }).total, 2,
  );
  assert.equal(
    store.listDeals({ q: 'Alpha ALPHA alpha beta BETA' }).total, 2,
  );
  // The cursor fingerprint judges the same deduplicated set:
  // a cursor minted under a repeated spelling replays under
  // the plain one.
  const first = store.listDeals({ q: 'alpha alpha', limit: 1 });
  assert.ok(first.next_cursor);
  const second = store.listDeals({
    q: 'alpha', limit: 1, cursor: first.next_cursor,
  });
  assert.equal(second.deals.length, 1);
  assert.notEqual(second.deals[0].deal_id, first.deals[0].deal_id);

  const words = (count) => Array.from(
    { length: count }, (_, i) => `word${i}`,
  ).join(' ');
  assert.equal(store.listDeals({ q: words(MAX_Q_WORDS) }).total, 0);
  assert.throws(
    () => store.listDeals({ q: words(MAX_Q_WORDS + 1) }),
    (error) => error.code === 'Q_TOO_MANY_WORDS',
  );
});

test('over-cap q is a 400 naming q; repeated words still search', async (t) => {
  const { port } = await startApp(t);
  const many = Array.from(
    { length: MAX_Q_WORDS + 1 }, (_, i) => `word${i}`,
  ).join('%20');
  const refused = await requestWithHost(port, '127.0.0.1', {
    path: `/api/deals?q=${many}`,
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.param, 'q');
  const repeated = await requestWithHost(port, '127.0.0.1', {
    path: `/api/deals?q=${'landing%20'.repeat(20)}landing`,
  });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.total, 1);
});
