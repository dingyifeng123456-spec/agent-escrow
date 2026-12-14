'use strict';

// Round 60 backend audit (Stripe/GitHub API + webhook
// benchmark): three reproducible defects.
//  - The date preconditions were silently dropped: no
//    Last-Modified validator is ever issued, yet a PATCH
//    carrying If-Unmodified-Since at the epoch landed
//    anyway and a GET carrying a future If-Modified-Since
//    served the body -- a guard the caller believed held
//    that never ran, the exact silent-guard-drop the ETag
//    preconditions already refuse on routes that cannot
//    judge them.
//  - Retry-After date parsing was Date.parse: informal
//    zone-less spellings ("12/31/2026", "Dec 31 2026") were
//    honoured up to the cap on a reading taken in the
//    server's local timezone, for webhook retries and RPC
//    retries alike. Only delta-seconds and the three
//    HTTP-date wire spellings name a wait.
//  - Webhook URL validation accepted host labels no
//    receiver can stand behind ("exam!ple.com",
//    "exam~ple.com", and under https "_example.com" /
//    "-example.com", which no CA certificate can match):
//    the subscription registered and every delivery then
//    failed resolution or TLS.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { parseRetryAfterMs, validateWebhookUrl } = require('../src/webhooks');
const { rpcRetryAfterMs } = require('../src/chain');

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

test('date preconditions are refused, never silently dropped', async (t) => {
  const app = await createApp(config(), silent);
  const { port } = await app.listen();
  t.after(() => app.close());

  const created = await raw(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:9/hook' }),
  });
  assert.equal(created.status, 201);
  const { id } = JSON.parse(created.body);

  // A write guarded by an epoch If-Unmodified-Since must
  // not land: the refusal names the header, and the
  // subscription is untouched afterwards.
  const patched = await raw(port, `/api/webhooks/${id}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'if-unmodified-since': 'Thu, 01 Jan 1970 00:00:00 GMT',
    },
    body: JSON.stringify({ active: false }),
  });
  assert.equal(patched.status, 400);
  assert.equal(JSON.parse(patched.body).error.param, 'if-unmodified-since');
  const after = await raw(port, `/api/webhooks/${id}`);
  assert.equal(JSON.parse(after.body).active, true);

  // Reads and creation refuse the same way, either
  // spelling, however the date is written.
  for (const [route, options, param] of [
    ['/api/stats', {
      headers: { 'if-modified-since': 'Wed, 01 Jan 2031 00:00:00 GMT' },
    }, 'if-modified-since'],
    ['/api/webhooks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'if-modified-since': 'not a date',
      },
      body: JSON.stringify({ url: 'http://127.0.0.1:9/other' }),
    }, 'if-modified-since'],
    [`/api/webhooks/${id}`, {
      method: 'DELETE',
      headers: { 'if-unmodified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' },
    }, 'if-unmodified-since'],
  ]) {
    const refused = await raw(port, route, options);
    assert.equal(refused.status, 400, route);
    assert.equal(JSON.parse(refused.body).error.param, param, route);
  }
  // The DELETE above changed nothing.
  assert.equal((await raw(port, `/api/webhooks/${id}`)).status, 200);

  // The settled shapes keep their answers: an unknown path
  // stays 404, a wrong method 405, and the never-conditional
  // surfaces (/metrics, OPTIONS) answer as before.
  assert.equal((await raw(port, '/api/nope', {
    headers: { 'if-modified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' },
  })).status, 404);
  assert.equal((await raw(port, '/api/stats', {
    method: 'POST',
    headers: { 'if-unmodified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' },
  })).status, 405);
  assert.equal((await raw(port, '/metrics', {
    headers: { 'if-modified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' },
  })).status, 200);
  assert.equal((await raw(port, '/api/stats', {
    method: 'OPTIONS',
    headers: { 'if-modified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' },
  })).status, 204);
});

test('Retry-After honours only delta-seconds and HTTP-dates', () => {
  const now = Date.UTC(2026, 11, 14, 0, 0, 0); // Mon, 14 Dec 2026
  // Informal or zone-less dates are no Retry-After at all,
  // on either retry path: the ordinary backoff decides
  // instead of a cap-length park read in local time.
  for (const value of [
    '12/31/2026',
    'Dec 31 2026',
    '2026/12/31',
    '31 Dec 2026 00:00:00 GMT',
    'Thu, 31 Dec 2026 00:00:00 UTC',
    'Thu, 31 Dec 2026 00:00:00 +0000',
    '2026-12-31T00:00:00Z',
    // A weekday the date does not fall on, and a calendar
    // date that does not exist, name no instant either.
    'Wed, 31 Dec 2026 00:00:00 GMT',
    'Tue, 31 Feb 2026 00:00:00 GMT',
    'Thu, 31 Dec 2026 25:00:00 GMT',
  ]) {
    assert.equal(parseRetryAfterMs(value, now), null, value);
    assert.equal(rpcRetryAfterMs({ retryAfter: value }, now), null, value);
  }
  // The three wire spellings still name the same wait,
  // capped the same way.
  const expected = Math.min(
    Date.UTC(2026, 11, 31) - now, 3600000,
  );
  for (const value of [
    'Thu, 31 Dec 2026 00:00:00 GMT',
    'Thursday, 31-Dec-26 00:00:00 GMT',
    'Thu Dec 31 00:00:00 2026',
  ]) {
    assert.equal(parseRetryAfterMs(value, now), expected, value);
  }
  assert.equal(
    parseRetryAfterMs('Mon, 14 Dec 2026 00:00:30 GMT', now), 30000);
  assert.equal(
    rpcRetryAfterMs(
      { retryAfter: 'Mon, 14 Dec 2026 00:00:30 GMT' }, now),
    30000);
  // A two-digit year more than 50 years out is the most
  // recent past year with those digits (RFC 9110 5.6.7):
  // "99" from 2026 is 1999, already past, not 2099.
  assert.equal(
    parseRetryAfterMs('Friday, 31-Dec-99 00:00:00 GMT', now), null);
  // Delta-seconds is unchanged.
  assert.equal(parseRetryAfterMs('30', now), 30000);
  assert.equal(parseRetryAfterMs('0', now), null);
});

test('webhook hosts must be labels a receiver can stand behind', async (t) => {
  // Outside letters/digits/hyphen/underscore there is no
  // DNS name at all, local or public.
  for (const url of [
    'https://exam!ple.com/hook',
    'https://exam~ple.com/hook',
    'http://exam!ple.local/hook',
  ]) {
    assert.equal(validateWebhookUrl(url, false).ok, false, url);
    assert.equal(validateWebhookUrl(url, true).ok, false, url);
  }
  // Under https the LDH rule a CA issues for: underscore
  // and hyphen-edged labels can never carry a matching
  // certificate.
  for (const url of [
    'https://_example.com/hook',
    'https://a_b.example.com/hook',
    'https://-example.com/hook',
    'https://example-.com/hook',
  ]) {
    assert.equal(validateWebhookUrl(url, false).ok, false, url);
  }
  // Plain-http shapes keep the looser rule (a docker
  // service name with an underscore is a real receiver),
  // and ordinary public names, punycode and IP literals
  // are untouched.
  assert.equal(
    validateWebhookUrl('http://my_service:3000/hook', true).ok, true);
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/hook', false).ok, true);
  assert.equal(
    validateWebhookUrl('https://xn--xample-9ua.com/hook', false).ok, true);
  assert.equal(
    validateWebhookUrl('https://8.8.8.8/hook', false).ok, true);
  assert.equal(
    validateWebhookUrl(
      'https://[2606:4700:4700::1111]/hook', false).ok, true);

  // Registration answers the refusal, not a subscription
  // whose every delivery would fail.
  const app = await createApp(
    config({ webhookAllowPrivate: false }), silent,
  );
  const { port } = await app.listen();
  t.after(() => app.close());
  const refused = await raw(port, '/api/webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://exam!ple.com/hook' }),
  });
  assert.equal(refused.status, 400);
  assert.equal(JSON.parse(refused.body).error.param, 'url');
});
