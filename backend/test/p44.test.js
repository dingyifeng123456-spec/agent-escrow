'use strict';

// Round 58 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - Accept charset parameters were counted for specificity
//    but never judged by value, although every
//    representation served is UTF-8: a range naming only a
//    non-UTF-8 charset was served UTF-8 anyway, and a
//    refusal of a non-UTF-8 charset outvoted a bare range
//    that accepted the representation actually sent.
//  - A zero-delay webhook retry looped inside _process
//    with the subscription object captured before the
//    first attempt, so a url/secret rotation landing
//    during that attempt was ignored: the retry went to
//    the old url signed with the retired secret. (The
//    delayed path re-read by re-entering _process.)
//  - The statement/audit-log CSV ISO columns converted
//    epoch seconds with an unbounded Date: a poison
//    record's huge created_at/closed_at/ts (carried by
//    normalization, served as an epoch number in JSON)
//    threw RangeError and 500ed the whole export.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const { mediaQuality } = require('../src/server');
const { WebhookDispatcher, verifyPayload } = require('../src/webhooks');
const { buildStatement, statementCsv, isoOf } = require('../src/statement');
const { buildAuditLog, auditLogCsv } = require('../src/audit-log');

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

function raw(port, route, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: route, headers },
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
    req.end();
  });
}

test('Accept charset is judged by value against the UTF-8 representation', async (t) => {
  // A range naming only another charset matches nothing
  // this service sends.
  assert.equal(
    mediaQuality('application/json;charset=iso-8859-1', 'application/json'),
    0);
  assert.equal(
    mediaQuality('*/*;charset=iso-8859-1', 'application/json'),
    0);
  assert.equal(
    mediaQuality('text/*;charset=utf-16', 'text/csv'),
    0);
  // Refusing another charset refuses nothing sent here;
  // the bare range still decides.
  assert.equal(
    mediaQuality(
      'application/json;charset=iso-8859-1;q=0, application/json;q=1',
      'application/json'),
    1);
  // Refusing the charset actually sent still refuses,
  // quoted and utf8 spellings included.
  assert.equal(
    mediaQuality(
      'application/json;charset=utf-8;q=0, application/json;q=1',
      'application/json'),
    0);
  assert.equal(
    mediaQuality('application/json;charset="UTF-8"', 'application/json'),
    1);
  assert.equal(
    mediaQuality('application/json;charset=utf8;q=0.5', 'application/json'),
    0.5);
  // A charset after the q is an accept-extension, not a
  // media-type parameter, and does not narrow the range.
  assert.equal(
    mediaQuality('application/json;q=1;charset=iso-8859-1', 'application/json'),
    1);

  const app = await createApp(config(), silent);
  const address = await app.listen();
  t.after(() => app.close());

  const refused = await raw(address.port, '/api/stats',
    { accept: 'application/json;charset=iso-8859-1' });
  assert.equal(refused.status, 406);
  assert.equal(JSON.parse(refused.body).error.param, 'accept');

  const served = await raw(address.port, '/api/stats', {
    accept: 'application/json;charset=iso-8859-1;q=0, application/json;q=1',
  });
  assert.equal(served.status, 200);
  assert.match(served.headers['content-type'], /charset=utf-8/);
});

test('a zero-delay retry uses the rotated url and secret', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.createWebhook({
    id: 'wh-rotate',
    url: 'http://127.0.0.1:9/old',
    secret: 'old-secret-0123456789abcd',
    events: ['*'],
    address: null,
    createdAt: 1,
  });
  const calls = [];
  const dispatcher = new WebhookDispatcher(store, config({
    webhookRetryBaseMs: 0,
    webhookRetryMaxMs: 0,
    webhookMaxAttempts: 3,
  }), {
    logger: silent,
    fetchImpl: async (url, options) => {
      calls.push({ url, headers: options.headers, body: options.body });
      if (calls.length === 1) {
        // Rotation lands while the first attempt is in
        // flight; its 500 schedules the immediate retry.
        store.updateWebhook('wh-rotate', {
          url: 'http://127.0.0.1:9/new',
          secret: 'new-secret-0123456789abcd',
        });
        return { status: 500, headers: { get: () => null }, body: null };
      }
      return { status: 200, headers: { get: () => null }, body: null };
    },
  });

  const record = await dispatcher.deliver(
    store.getWebhook('wh-rotate'), 'webhook.test', { x: 1 });
  assert.equal(record.status, 'delivered');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:9/old');
  assert.equal(calls[1].url, 'http://127.0.0.1:9/new');
  const second = calls[1];
  assert.equal(verifyPayload(
    'new-secret-0123456789abcd', second.body,
    second.headers['x-agent-escrow-timestamp'],
    second.headers['x-agent-escrow-signature']), true);
  assert.equal(verifyPayload(
    'old-secret-0123456789abcd', second.body,
    second.headers['x-agent-escrow-timestamp'],
    second.headers['x-agent-escrow-signature']), false);
});

test('CSV exports survive timestamps past the ISO range', () => {
  const address = `0x${'1'.repeat(40)}`;
  const huge = Number.MAX_SAFE_INTEGER;
  const deal = {
    deal_id: 0,
    buyer: address,
    seller: address,
    seller_assigned: true,
    title: 't',
    state: 'OPEN',
    created_at: huge,
    milestones: [{
      index: 0,
      title: 'm',
      state: 'OPEN',
      amount_wei: '1',
      closed_at: huge,
    }],
  };
  const statement = statementCsv(buildStatement([deal], address));
  // The epoch columns still state the values exactly; only
  // the unnameable ISO twins are empty.
  assert.ok(statement.includes(String(huge)));
  assert.ok(!statement.includes('Invalid'));

  const audit = auditLogCsv(buildAuditLog([{
    seq: 0,
    ts: huge,
    deal_id: 0,
    milestone_index: -1,
    action: 'deal_created',
    actor: address,
    detail: '',
  }], 0));
  assert.ok(audit.includes(String(huge)));

  // Ordinary instants still spell, and the boundary is the
  // last four-digit-year second.
  assert.equal(isoOf(0), '');
  assert.equal(isoOf(1700000000), '2023-11-14T22:13:20.000Z');
  assert.equal(isoOf(253402300799), '9999-12-31T23:59:59.000Z');
  assert.equal(isoOf(253402300800), '');
  assert.equal(isoOf(huge), '');
});
