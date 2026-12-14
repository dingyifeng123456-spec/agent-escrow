'use strict';

// Round 61 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - The request-target parser took the path from the
//    first '/' anywhere after the authority, so an
//    absolute-form target with no path but a slash in its
//    query ("http://host?x=/health/live") routed as the
//    route named in the query -- a spelling a front
//    proxy's path ACL never sees. A fragment after the '?'
//    in origin-form likewise slipped the fragment refusal
//    ("/api/deals?q=foo#bar" searched for "foo#bar"), an
//    empty fragment in absolute-form was dropped by the
//    URL parser, and empty userinfo ("http://@host/...")
//    normalised away instead of meeting the userinfo
//    refusal.
//  - The statement/audit CSV formula defence lagged the
//    web and SDK exporters: a counterparty title opening
//    with a zero-width character before "=", or with the
//    pipe, percent or full-width openers, opened as a
//    formula instead of text.
//  - Webhook canonical spellings: registration accepted
//    empty userinfo in the receiver URL (normalised away
//    in the stored spelling), and the receiver-side
//    verifier accepted a leading-zero timestamp header
//    against a signature made for the canonical spelling,
//    the padded form its own comment says the signer
//    never produces.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { csvCell } = require('../src/statement');
const {
  signPayload, verifyPayload, validateWebhookUrl,
} = require('../src/webhooks');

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

// One raw request line, exactly as written: http.request
// would normalise several of the spellings under test.
function socket(port, target) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(port, '127.0.0.1', () => conn.end(
      `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n` +
        'Connection: close\r\n\r\n',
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

test('request target path is judged as written, query included', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  // No path in the written target: the slash in the query
  // names no route. Before, this answered the liveness
  // body; the root route refuses the unknown parameter.
  const querySlash = await socket(
    port, 'http://127.0.0.1?x=/health/live',
  );
  assert.equal(querySlash.status, 400);
  assert.equal(JSON.parse(querySlash.body).error.param, 'x');

  // A fragment is refused wherever it sits, and empty
  // userinfo meets the userinfo refusal instead of being
  // normalised away by the URL parser.
  for (const target of [
    '/api/deals?q=foo#bar',
    '/api/stats?x=1#frag',
    'http://127.0.0.1/api/stats#',
    'http://@127.0.0.1/api/stats',
    'http://:@127.0.0.1/api/stats',
    'http://127.0.0.1\\api\\stats',
  ]) {
    const refused = await socket(port, target);
    assert.equal(refused.status, 400, target);
    assert.equal(
      JSON.parse(refused.body).error.code, 'bad_request', target,
    );
  }

  // The settled shapes keep serving: absolute-form with a
  // real path (a slash inside a query value included),
  // and an encoded fragment character in a search term.
  assert.equal(
    (await socket(port, 'http://127.0.0.1/api/stats')).status, 200);
  assert.equal(
    (await socket(port, 'http://127.0.0.1/api/deals?q=a/b')).status,
    200);
  assert.equal(
    (await raw(port, '/api/deals?q=foo%23bar')).status, 200);
});

test('csv formula defence covers invisible prefixes and wide openers', () => {
  // Invisible characters a spreadsheet may strip before
  // judging the cell, in front of an ASCII opener.
  for (const prefix of ['\u200b', '\u200c', '\u200d', '\u2060', '\u00ad']) {
    assert.equal(
      csvCell(`${prefix}=HYPERLINK("x")`),
      `"'${prefix}=HYPERLINK(""x"")"`,
      JSON.stringify(prefix),
    );
  }
  assert.equal(csvCell('\ufeff=2+2'), "'\ufeff=2+2");
  // Pipe, percent and full-width openers, and the unicode
  // minus, open as text too.
  for (const opener of ['|', '%', '\uff1d', '\uff0b', '\uff0d',
    '\uff20', '\uff5c', '\uff05', '\u2212']) {
    assert.equal(
      csvCell(`${opener}2+2`), `'${opener}2+2`, JSON.stringify(opener),
    );
  }
  // Plain text, pure numbers and addresses stay bare, and
  // the settled ASCII openers still disarm.
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('-5'), '-5');
  assert.equal(csvCell(' -5.25'), ' -5.25');
  assert.equal(
    csvCell('0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623'),
    '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623');
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('\t=2+2'), "'\t=2+2");
});

test('webhook spellings are canonical: no empty userinfo, no padded timestamp', async (t) => {
  // Empty userinfo is credentials in the authority, judged
  // as written; an '@' in the path or query is data.
  for (const url of [
    'https://@hooks.example.com/hook',
    'https://:@hooks.example.com/hook',
    'http://@127.0.0.1:9/hook',
  ]) {
    assert.equal(validateWebhookUrl(url, false).ok, false, url);
    assert.equal(validateWebhookUrl(url, true).ok, false, url);
  }
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/@team', false).ok,
    true);
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/hook?to=a@b', false).ok,
    true);

  // Registration answers the refusal, not a subscription
  // stored under a different spelling.
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());
  const refused = await raw(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://@127.0.0.1:9/hook' }),
  });
  assert.equal(refused.status, 400);
  assert.equal(JSON.parse(refused.body).error.param, 'url');

  // The verifier insists on the signer's spelling: a
  // leading-zero timestamp does not verify against the
  // canonical signature, the canonical one still does.
  const secret = 'p47-signing-secret-0123456789';
  const body = '{"id":"delivery-1"}';
  const now = 1765684800;
  const signature = signPayload(secret, body, now);
  assert.equal(
    verifyPayload(secret, body, String(now), signature,
      { nowSeconds: now }),
    true);
  assert.equal(
    verifyPayload(secret, body, `00${now}`, signature,
      { nowSeconds: now }),
    false);
  assert.equal(
    verifyPayload(secret, body, '0', signPayload(secret, body, 0),
      { nowSeconds: 0 }),
    true);
});
