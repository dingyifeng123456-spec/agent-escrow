import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend } from './support.mjs';

const F = loadFrontend();

// The backend's round-63 bare-credential redaction had not
// been mirrored into the banner/toast sanitiser: an RPC or
// wallet failure quoting a provider-format key with no key
// name or URL around it was displayed exactly as received
// -- the text a user screenshots for support.
test('sanitizeErrorText redacts bare provider credentials', () => {
  const secrets = [
    'sk_live_' + 'A1'.repeat(12),
    'rk_test_' + 'B2'.repeat(12),
    'whsec_' + 'C3'.repeat(16),
    'ghp_' + 'D4'.repeat(18),
    'github_pat_' + 'E5'.repeat(20),
    'AKIA' + 'IOSFODNN7EXAMPLE',
    'xoxb-123456789012-' + 'F6'.repeat(12),
    'AIza' + 'G7'.repeat(17) + 'x',
    'glpat-' + 'H8'.repeat(10),
    'sk-proj-' + 'I9'.repeat(24),
    'ab'.repeat(24), // bare 48-hex webhook-secret shape
  ];
  for (const secret of secrets) {
    const out = F.sanitizeErrorText(
      `upstream rejected ${secret} retrying`);
    assert.ok(!out.includes(secret), out);
    assert.ok(out.includes('[redacted]'), out);
  }
  // A publishable key is not a secret, and the 0x-prefixed
  // transaction hash still rides along for tracking.
  const publishable = 'pk_live_' + 'A1'.repeat(12);
  assert.ok(F.sanitizeErrorText(`key ${publishable} ok`)
    .includes(publishable));
  const hash = `0x${'cd'.repeat(32)}`;
  assert.ok(F.sanitizeErrorText(`tx ${hash} failed`)
    .includes(hash));
  assert.equal(
    F.sanitizeErrorText('The wallet rejected the request.'),
    'The wallet rejected the request.',
  );
});

// t() read the table with a plain property access, so a
// key naming an inherited Object.prototype member returned
// the member itself -- a function or object where every
// caller expects text, and a TypeError once vars were
// substituted into it.
test('t treats prototype member names as missing keys', () => {
  for (const key of ['constructor', 'toString', '__proto__',
    'hasOwnProperty', 'valueOf']) {
    assert.equal(F.t(key), key);
    assert.equal(F.t(key, { n: 1 }), key);
  }
  // Real entries still resolve in both languages, and a
  // genuinely missing key still falls back to itself.
  assert.equal(F.t('brandTag'), 'Pay on proof');
  F.__setLang('zh');
  try {
    assert.equal(F.t('brandTag'), '交付才付款');
    assert.equal(F.t('constructor'), 'constructor');
  } finally {
    F.__setLang('en');
  }
  assert.equal(F.t('noSuchKey'), 'noSuchKey');
});
