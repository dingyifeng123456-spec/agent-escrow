'use strict';

// Round 62 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - Price guidance documented an empty tag as the whole
//    board (endpoint listing, README, OpenAPI pattern), but
//    the strict empty-query refusal answered "?tag=" with
//    a 400, so the documented spelling never served.
//  - Duplicate singleton headers were silently resolved:
//    Node keeps the first Authorization / Content-Type line
//    and drops the second, so a correct first credential
//    authenticated whatever followed it and a JSON first
//    media type overrode a disowning second line; two
//    x-api-key lines comma-joined into neither key.
//  - The derived offset-only lists (bid book, following,
//    saved searches, reminders, reviews, recommendations)
//    carried no Link header, so a header-following client
//    could not page them while every store list named its
//    next page, against the documented list contract.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const silent = { log() {}, warn() {}, error() {} };
const API_KEY = 'aB3!xY9zQwErTy78UiOp';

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

// One raw request, exactly as written: http.request cannot
// send a header name twice with two values kept apart.
function socket(port, lines, body = '') {
  return new Promise((resolve, reject) => {
    const conn = net.connect(port, '127.0.0.1', () => conn.end(
      `${lines.join('\r\n')}\r\nConnection: close\r\n\r\n${body}`,
    ));
    const chunks = [];
    conn.on('data', (chunk) => chunks.push(chunk));
    conn.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const [head, ...rest] = text.split('\r\n\r\n');
      resolve({
        status: Number(head.split('\r\n')[0].split(' ')[1]),
        body: rest.join('\r\n\r\n'),
      });
    });
    conn.on('error', reject);
  });
}

test('price guidance serves the documented empty tag as the whole board', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const absent = await raw(port, '/api/price-guidance');
  assert.equal(absent.status, 200);
  const board = JSON.parse(absent.body);
  assert.equal(board.tag, '');

  for (const route of [
    '/api/price-guidance?tag=',
    '/api/price-guidance?tag',
    '/api/price-guidance?tag=%20',
  ]) {
    const res = await raw(port, route);
    assert.equal(res.status, 200, route);
    const body = JSON.parse(res.body);
    assert.equal(body.tag, '', route);
    assert.equal(body.scanned_deals, board.scanned_deals, route);
    assert.equal(body.sample_count, board.sample_count, route);
  }

  const tagged = await raw(port, '/api/price-guidance?tag=research');
  assert.equal(tagged.status, 200);
  assert.equal(JSON.parse(tagged.body).tag, 'research');

  // The exception is the one documented parameter: a
  // repeated tag and every other empty value still refuse.
  const duplicate = await raw(
    port, '/api/price-guidance?tag=&tag=research',
  );
  assert.equal(duplicate.status, 400);
  assert.equal(JSON.parse(duplicate.body).error.param, 'tag');

  const emptyLimit = await raw(port, '/api/deals?limit=');
  assert.equal(emptyLimit.status, 400);
  assert.equal(JSON.parse(emptyLimit.body).error.param, 'limit');
});

test('duplicate credential and media-type headers are refused, not resolved', async (t) => {
  const app = await createApp(config({ webhookApiKey: API_KEY }), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  for (const [lines, param] of [
    [[
      'GET /api/webhooks HTTP/1.1',
      'Host: 127.0.0.1',
      `Authorization: Bearer ${API_KEY}`,
      'Authorization: Bearer wrongwrongwrong',
    ], 'authorization'],
    [[
      'GET /api/webhooks HTTP/1.1',
      'Host: 127.0.0.1',
      `Authorization: Bearer ${API_KEY}`,
      `Authorization: Bearer ${API_KEY}`,
    ], 'authorization'],
    [[
      'GET /api/webhooks HTTP/1.1',
      'Host: 127.0.0.1',
      `x-api-key: ${API_KEY}`,
      `x-api-key: ${API_KEY}`,
    ], 'x-api-key'],
  ]) {
    const res = await socket(port, lines);
    assert.equal(res.status, 401, lines.join(' | '));
    assert.equal(JSON.parse(res.body).error.param, param);
  }

  // Each spelling sent once still authenticates.
  for (const headers of [
    { authorization: `Bearer ${API_KEY}` },
    { 'x-api-key': API_KEY },
  ]) {
    const res = await raw(port, '/api/webhooks', { headers });
    assert.equal(res.status, 200);
  }

  const body = JSON.stringify({ url: 'http://127.0.0.1:9/hook' });
  for (const types of [
    ['application/json', 'text/plain'],
    ['text/plain', 'application/json'],
  ]) {
    const res = await socket(port, [
      'POST /api/webhooks HTTP/1.1',
      'Host: 127.0.0.1',
      `x-api-key: ${API_KEY}`,
      ...types.map((type) => `Content-Type: ${type}`),
      `Content-Length: ${Buffer.byteLength(body)}`,
    ], body);
    assert.equal(res.status, 415, types.join(' then '));
    assert.equal(JSON.parse(res.body).error.param, 'content-type');
  }

  const created = await raw(port, '/api/webhooks', {
    method: 'POST',
    headers: {
      'x-api-key': API_KEY,
      'content-type': 'application/json',
    },
    body,
  });
  assert.equal(created.status, 201);
});

test('derived offset lists carry GitHub-style Link headers', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const deals = JSON.parse(
    (await raw(port, '/api/deals?limit=5')).body,
  ).deals;
  const buyer = deals[0].buyer;
  const seller = deals.find((deal) => deal.seller_assigned).seller;
  const lists = [
    `/api/deals/${deals[0].deal_id}/bids`,
    `/api/users/${buyer}/following`,
    `/api/users/${buyer}/saved-searches`,
    `/api/users/${buyer}/reminders`,
    `/api/sellers/${seller}/reviews`,
    `/api/users/${seller}/recommendations`,
  ];

  // Past the first page every derived list names prev and
  // first, whatever its total, with the filters carried.
  for (const list of lists) {
    const res = await raw(port, `${list}?limit=1&offset=1`);
    assert.equal(res.status, 200, list);
    assert.match(
      res.headers.link || '',
      new RegExp(`<${list.replaceAll('/', '\\/')}\\?limit=1&offset=0>; rel="prev"`),
      list,
    );
    assert.match(res.headers.link || '', /rel="first"/, list);
  }

  // Where the mock board holds more than one row, the first
  // page names next and following it lands on page two.
  for (const list of [
    `/api/users/${buyer}/reminders`,
    `/api/sellers/${seller}/reviews`,
  ]) {
    const first = await raw(port, `${list}?limit=1`);
    assert.equal(first.status, 200, list);
    assert.ok(JSON.parse(first.body).total > 1, list);
    const next = (first.headers.link || '')
      .match(/<([^>]+)>; rel="next"/);
    assert.ok(next, `${list} link: ${first.headers.link}`);
    assert.equal(next[1], `${list}?limit=1&offset=1`);
    const second = await raw(port, next[1]);
    assert.equal(second.status, 200, list);
    assert.equal(JSON.parse(second.body).offset, 1, list);
  }

  // The machine-readable contract declares the header on
  // the same six operations.
  const document = JSON.parse(
    (await raw(port, '/api/openapi.json')).body,
  );
  for (const path of [
    '/api/deals/{id}/bids',
    '/api/users/{address}/following',
    '/api/users/{address}/saved-searches',
    '/api/users/{address}/reminders',
    '/api/sellers/{address}/reviews',
    '/api/users/{address}/recommendations',
  ]) {
    const headers = document.paths[path].get.responses[200].headers;
    assert.ok(headers && headers.Link, path);
  }
});
