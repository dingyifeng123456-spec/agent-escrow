import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const VALUE = 'VALUE12345XYZ';

// Transport error text reached the banner/toast raw: an RPC
// or wallet failure naming its endpoint key, a credential
// pair or a labelled mnemonic was displayed exactly as
// received -- the text a user screenshots for support. The
// SDK sanitizer's rules now mirror here.
test('sanitizeErrorText redacts transport credentials', () => {
  const cases = [
    `rpc https://rpc.example.com/v3/${VALUE} down`,
    `upstream {\\"apiKey\\":\\"${VALUE}\\"} retry`,
    `{"password":"correct \\"horse\\" battery"}`,
    'mnemonic: alpha bravo charlie delta echo foxtrot golf '
      + 'hotel india juliet kilo lima',
    `private key: 0x${'ab'.repeat(32)}`,
    `Authorization: Bearer ${VALUE}`,
    `cookie: session=${VALUE}; theme=dark`,
  ];
  for (const input of cases) {
    const out = F.sanitizeErrorText(input);
    assert.ok(!out.includes(VALUE), out);
    assert.ok(!out.includes('alpha bravo'), out);
    assert.ok(!out.includes('horse'), out);
    assert.ok(!out.includes('abab'), out);
    assert.ok(out.includes('[redacted]'), out);
    assert.ok(!out.includes('[redacted]]'), out);
  }
  // Scheme and host stay; a bare hash stays for tracking;
  // ordinary prose is untouched.
  assert.equal(
    F.sanitizeErrorText(
      `rpc https://rpc.example.com/v3/${VALUE} down`),
    'rpc https://rpc.example.com/[redacted] down',
  );
  const hash = `0x${'cd'.repeat(32)}`;
  assert.ok(F.sanitizeErrorText(`tx ${hash} failed`)
    .includes(hash));
  assert.equal(
    F.sanitizeErrorText('The wallet rejected the request.'),
    'The wallet rejected the request.',
  );
  const app = readSource('app.js');
  assert.match(app, /sanitizeErrorText\(raw\)/);
  assert.match(app, /sanitizeErrorText\(first\)/);
  assert.match(app, /sanitizeErrorText\(text\)/);
  assert.match(app, /sanitizeErrorText\(data\.error\.message\)/);
  assert.match(app, /sanitizeErrorText\(row\.last_error\)/);
});

// The webhook form accepted empty userinfo, an empty
// fragment marker, port 0 and host spellings no DNS name
// can stand behind, and the URL parser silently rewrote
// whitespace/backslash spellings into a different endpoint.
test('checkNotifyUrl refuses parser-rewritten spellings', () => {
  for (const bad of [
    'https://@hooks.example.com/x',
    'https://user:pass@hooks.example.com/x',
    'https://hooks.example.com/x#frag',
    'https://hooks.example.com/x#',
    'https://hooks.example.com:0/x',
    'https://hooks_example.com/x',
    'https://-hooks.example.com/x',
    'https://hooks..example.com/x',
    'https://*.example.com/x',
    'https://hooks.example.com/a b',
    'https:\\\\hooks.example.com\\x',
    'ftp://hooks.example.com/x',
    '',
  ]) {
    assert.equal(F.checkNotifyUrl(bad), null, bad);
  }
  // A receiver query token is legitimate; a backend base
  // query is not, since /api/webhooks appends to it.
  assert.equal(
    F.checkNotifyUrl(`https://hooks.example.com/x?token=${VALUE}`),
    `https://hooks.example.com/x?token=${VALUE}`,
  );
  assert.equal(
    F.checkNotifyUrl('http://localhost:8787/?x=1', true), null);
  assert.equal(
    F.checkNotifyUrl('http://localhost:8787', true),
    'http://localhost:8787/');
  assert.equal(
    F.checkNotifyUrl('https://[::1]:8787/x'),
    'https://[::1]:8787/x');
  const app = readSource('app.js');
  assert.match(app, /return checkNotifyUrl\(raw,base\);/);
});

// A typed receiver URL rested in localStorage whole, query
// token and pasted userinfo included, while the signing
// secret and API key beside it were never stored.
test('notify URLs rest only in credential-free form', () => {
  assert.equal(
    F.notifyUrlForStorage(
      `https://hooks.example.com/x?token=${VALUE}`), '');
  assert.equal(
    F.notifyUrlForStorage(
      `https://user:pass@hooks.example.com/x`), '');
  assert.equal(
    F.notifyUrlForStorage('https://hooks.example.com/x#frag'),
    '');
  assert.equal(
    F.notifyUrlForStorage('https://hooks.example.com/x'),
    'https://hooks.example.com/x');
  // A still-being-typed plain URL keeps its draft.
  assert.equal(
    F.notifyUrlForStorage('https://hooks.exa'),
    'https://hooks.exa');
  assert.equal(
    F.notifyDisplayUrlForStorage(
      `https://user:pass@hooks.example.com/x?token=${VALUE}`),
    'https://hooks.example.com/x');
  assert.equal(F.notifyDisplayUrlForStorage('not a url'), '');
  const app = readSource('app.js');
  assert.match(app, /draft\.url=notifyUrlForStorage\(draft\.url\);/);
  assert.match(app, /notifyDisplayUrlForStorage\(prev\.subscriptionUrl\)/);
  assert.match(app, /notifyUrlForStorage\(saved\.url\)/);
});

// Joining missing text fields raw spliced the literal words
// "undefined" / "null" into the search haystack.
test('board search does not match missing-field spellings', () => {
  assert.equal(F.dealMatchesQuery({ id: 1 }, 'undefined'),
    false);
  assert.equal(
    F.dealMatchesQuery(
      { id: 1, title: null, criteria: {}, tags: [null, 42],
        milestones: [{ title: undefined, criteria: null }] },
      'null'),
    false);
  assert.equal(
    F.dealMatchesQuery({ id: 1, title: 'Logo design' }, 'logo'),
    true);
  assert.equal(F.dealMatchesQuery({ id: 12 }, '#12'), true);
});
