'use strict';

// Request-target, body-encoding and SSRF edges found by
// benchmarking against production HTTP behaviour: the URL
// parser routed absolute-form targets under whatever Host
// accompanied them (ftp:// and userinfo included), resolved
// dot segments and backslashes into route aliases a front
// proxy's path ACL may judge differently, and dropped
// fragments; OPTIONS * was a 404 and CONNECT a silently
// destroyed socket; an unknown Expect drew Node's bare 417;
// a charset parameter naming a non-UTF-8 encoding was
// honoured in name while the body was decoded as UTF-8 with
// replacement characters; and the SSRF blocklist judged
// unallocated IPv6 space and single-label intranet names
// public receivers.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  isBlockedIp, validateWebhookUrl, resolveAndValidate,
} = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const API_KEY = 'p37-operator-key-0123456789-abcdef';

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
    webhookApiKey: API_KEY,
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

// One raw request line, exactly as written: http.request
// would normalise several of the spellings under test.
function socket(port, text) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(port, '127.0.0.1', () => conn.end(text));
    const chunks = [];
    conn.on('data', (chunk) => chunks.push(chunk));
    conn.on('end', () => {
      const text2 = Buffer.concat(chunks).toString('utf8');
      const [head, ...rest] = text2.split('\r\n\r\n');
      const lines = head.split('\r\n');
      const headers = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          headers[line.slice(0, colon).trim().toLowerCase()] =
            line.slice(colon + 1).trim();
        }
      }
      resolve({
        status: Number(lines[0].split(' ')[1]),
        headers,
        body: rest.join('\r\n\r\n'),
      });
    });
    conn.on('error', reject);
  });
}

const json = (res) => JSON.parse(res.body.toString('utf8'));

test('absolute-form authority must match the Host header', async (t) => {
  const { port } = await startApp(t);
  const get = (target, host = '127.0.0.1') => socket(
    port,
    `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
  );

  assert.equal((await get('http://127.0.0.1/api/stats')).status, 200);
  assert.equal(
    (await get(`http://127.0.0.1:${port}/api/stats`, '127.0.0.1')).status,
    200,
    'a port on one side only is the same host',
  );
  const mismatch = await get('http://evil.example/api/stats');
  assert.equal(mismatch.status, 400);
  assert.equal(JSON.parse(mismatch.body).error.param, 'host');
  assert.equal(
    (await get('http://127.0.0.1:9999/api/stats', `127.0.0.1:${port}`)).status,
    400,
    'ports present on both sides must agree',
  );
  assert.equal((await get('ftp://127.0.0.1/api/stats')).status, 400);
  assert.equal(
    (await get('http://user@127.0.0.1/api/stats')).status,
    400,
    'userinfo in the authority is refused',
  );
  assert.equal(
    (await get('http://127.0.0.1/x/../api/stats')).status,
    400,
    'the absolute path is judged as written too',
  );
});

test('alias spellings of a route are refused, canonical ones serve', async (t) => {
  const { port } = await startApp(t);
  const get = (target) => socket(
    port,
    `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
  );
  for (const target of [
    '/./api/stats',
    '/api/./stats',
    '/x/../api/stats',
    '/api/%2e/stats',
    '/api/%2E%2e/api/stats',
    '/api//stats',
    '//127.0.0.1/api/stats',
    '/api\\stats',
    '/api/stats#frag',
    '/api/stats//',
    'api/stats',
  ]) {
    const res = await get(target);
    assert.equal(res.status, 400, target);
    assert.equal(JSON.parse(res.body).error.code, 'bad_request', target);
  }
  assert.equal((await get('/api/stats')).status, 200);
  assert.equal((await get('/api/stats/')).status, 200, 'one trailing slash');
  assert.equal(
    (await get('/api/%73tats')).status,
    200,
    'percent-encoded unreserved characters still decode',
  );
  assert.equal((await get('/')).status, 200);
});

test('a refused probe spelling still draws from the health bucket', async (t) => {
  const { port } = await startApp(t);
  const api = await raw(port, 'GET', '/api/stats');
  assert.equal(api.headers['x-ratelimit-remaining'], '119');
  const refused = await socket(
    port,
    'GET /./health/live HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
  );
  assert.equal(refused.status, 400);
  assert.equal(
    refused.headers['x-ratelimit-remaining'],
    '119',
    'first draw on the health bucket, not the API bucket',
  );
  const live = await raw(port, 'GET', '/health/live');
  assert.equal(live.headers['x-ratelimit-remaining'], '118');
});

test('asterisk-form answers server-wide OPTIONS only', async (t) => {
  const { port } = await startApp(t);
  const options = await socket(
    port,
    'OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
  );
  assert.equal(options.status, 204);
  assert.equal(
    options.headers.allow,
    'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
  );
  const get = await socket(
    port,
    'GET * HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
  );
  assert.equal(get.status, 400);
});

test('an unknown Expect is a 417 in the error envelope', async (t) => {
  const { port } = await startApp(t);
  const res = await socket(
    port,
    'POST /api/webhooks HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
      'Content-Type: application/json\r\nContent-Length: 2\r\n' +
      'Expect: banana\r\nConnection: close\r\n\r\n{}',
  );
  assert.equal(res.status, 417);
  const body = JSON.parse(res.body);
  assert.equal(body.error.code, 'expectation_failed');
  assert.equal(body.error.param, 'expect');
  assert.equal(body.error.request_id, res.headers['x-request-id']);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.ok(res.headers['x-ratelimit-limit']);
  assert.equal(res.headers.connection, 'close');
});

test('Expect 100-continue still reaches the route', async (t) => {
  const { port } = await startApp(t);
  const body = JSON.stringify({ url: 'http://127.0.0.1:9/hook' });
  const res = await new Promise((resolve, reject) => {
    const conn = net.connect(port, '127.0.0.1', () => {
      conn.write(
        'POST /api/webhooks HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
          `x-api-key: ${API_KEY}\r\n` +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Expect: 100-continue\r\nConnection: close\r\n\r\n',
      );
    });
    let text = '';
    let sent = false;
    conn.on('data', (chunk) => {
      text += chunk;
      if (!sent && text.includes('100 Continue')) {
        sent = true;
        conn.end(body);
      }
    });
    conn.on('end', () => resolve(text));
    conn.on('error', reject);
  });
  assert.match(res, /HTTP\/1\.1 100 Continue/);
  assert.match(res, /HTTP\/1\.1 201 Created/);
});

test('CONNECT is refused as a method, never tunnelled or dropped', async (t) => {
  const { port } = await startApp(t);
  const res = await socket(
    port,
    'CONNECT example.com:443 HTTP/1.1\r\n' +
      'Host: example.com:443\r\n\r\n',
  );
  assert.equal(res.status, 405);
  assert.equal(
    res.headers.allow,
    'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
  );
  const body = JSON.parse(res.body);
  assert.equal(body.error.code, 'method_not_allowed');
  assert.equal(body.error.type, 'method_not_allowed_error');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.ok(res.headers['x-ratelimit-limit']);
});

test('a non-UTF-8 charset is a 415, UTF-8 spellings serve', async (t) => {
  const { port } = await startApp(t);
  const body = JSON.stringify({ url: 'http://127.0.0.1:9/hook' });
  const post = (contentType) => raw(port, 'POST', '/api/webhooks', {
    'x-api-key': API_KEY,
    'content-type': contentType,
  }, body);

  for (const contentType of [
    'application/json; charset=iso-8859-1',
    'application/json; charset=utf-16',
    'application/json; charset=utf-8; charset=utf-8',
  ]) {
    const res = await post(contentType);
    assert.equal(res.status, 415, contentType);
    assert.equal(json(res).error.param, 'content-type', contentType);
  }
  for (const contentType of [
    'application/json',
    'application/json; charset=utf-8',
    'application/json; charset="UTF-8"',
    'application/json; charset=utf8',
    'application/vnd.example+json; charset=utf-8',
  ]) {
    const res = await post(contentType);
    assert.equal(res.status, 201, contentType);
  }
});

test('bytes that are not UTF-8 are a 400, never stored rewritten', async (t) => {
  const { port } = await startApp(t);
  const post = (body) => raw(port, 'POST', '/api/webhooks', {
    'x-api-key': API_KEY,
    'content-type': 'application/json',
  }, body);

  // A latin-1 byte inside the secret: decoding with
  // replacement characters would store a different secret
  // from the one sent and sign with it.
  const latin1 = Buffer.concat([
    Buffer.from('{"url":"http://127.0.0.1:9/hook","secret":"p37-secret-'),
    Buffer.from([0xe9]),
    Buffer.from('-0123456789"}'),
  ]);
  const res = await post(latin1);
  assert.equal(res.status, 400);
  assert.equal(json(res).error.param, 'content-type');

  const bom = await post(
    Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"url":"http://127.0.0.1:9/hook"}'),
    ]),
  );
  assert.equal(bom.status, 400, 'a byte-order mark is still refused');

  const list = await raw(port, 'GET', '/api/webhooks', {
    'x-api-key': API_KEY,
  });
  assert.equal(json(list).total, 0, 'nothing was created');
});

test('SSRF: only global-unicast IPv6 names a public receiver', async () => {
  for (const ip of [
    '4000::1', // unallocated
    '6000::1', // unallocated
    '200::1',
    '1000::1',
    '::ffff:0:7f00:1', // IPv4-translated loopback
    '64:ff9b::a9fe:a9fe', // NAT64 metadata
    '2001:db8::1', // documentation, inside 2000::/3
    '3fff::1', // documentation
    'fd00::1',
    'fe80::1',
  ]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2001:db9::5']) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
  assert.equal(
    validateWebhookUrl('https://[4000::1]/hook', false).ok,
    false,
  );
  assert.equal(
    validateWebhookUrl('https://[2606:4700:4700::1111]/hook', false).ok,
    true,
  );
  // A DNS answer in unallocated space is refused at
  // delivery, exactly like a private answer.
  await assert.rejects(
    resolveAndValidate('hooks.example.com', {
      lookupImpl: async () => [{ address: '4000::1', family: 6 }],
    }),
    /private or reserved/,
  );
});

test('SSRF: a public receiver needs an FQDN or a public IP', () => {
  for (const url of [
    'https://intranet/hook',
    'https://hooks/hook',
  ]) {
    const checked = validateWebhookUrl(url, false);
    assert.equal(checked.ok, false, url);
    assert.match(checked.message, /fully qualified/);
  }
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/hook', false).ok,
    true,
  );
  assert.equal(
    validateWebhookUrl('http://intranet/hook', true).ok,
    true,
    'single-label names stay available for local testing',
  );
});

test('docs and OpenAPI describe the p37 behaviour', async (t) => {
  const { port } = await startApp(t);
  const doc = json(await raw(port, 'GET', '/api/openapi.json'));
  assert.match(doc.info.description, /Request targets are judged as written/);
  assert.match(doc.info.description, /JSON bodies must be UTF-8/);
  const readme = fs.readFileSync(
    path.join(__dirname, '..', 'README.md'),
    'utf8',
  );
  assert.match(readme, /Request targets are judged as written/);
  assert.match(readme, /global unicast \(`2000::\/3`\)/);
  assert.match(readme, /not_acceptable_error/);
});
