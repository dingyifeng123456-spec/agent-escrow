// Round-64 audit: the backend's round-63 bare-credential
// redaction (provider-format keys quoted with no key name
// or URL around them, and the 48-hex webhook-secret shape)
// had not been mirrored into the SDK sanitizer, so an
// upstream failure naming the key it rejected rode into
// caller logs verbatim; and savedSearchApiPath was the one
// offline builder that still threw a raw TypeError on a
// null row and spliced the literal word "undefined" into
// the amount bounds of a partial one.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowError,
  sanitizeErrorMessage,
  savedSearchApiPath,
} from '../src/index.js';

test('sanitizer redacts bare provider-format credentials', () => {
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
    const out = sanitizeErrorMessage(
      `upstream rejected ${secret} retrying`);
    assert.ok(!out.includes(secret), out);
    assert.ok(out.includes('[redacted]'), out);
  }
  // A publishable key is not a secret, and the 0x-prefixed
  // transaction hash still rides along for tracking.
  const publishable = 'pk_live_' + 'A1'.repeat(12);
  assert.ok(sanitizeErrorMessage(`key ${publishable} ok`)
    .includes(publishable));
  const hash = `0x${'cd'.repeat(32)}`;
  assert.ok(sanitizeErrorMessage(`tx ${hash} failed`)
    .includes(hash));
  // Ordinary prose and short lookalikes stay readable.
  assert.equal(
    sanitizeErrorMessage('the sk_live_ prefix is documented'),
    'the sk_live_ prefix is documented',
  );
});

test('savedSearchApiPath judges partial and malformed rows', () => {
  // A filter set in hand: absent bounds are open, not the
  // literal word "undefined" in the query string.
  assert.equal(savedSearchApiPath({}), '/api/deals');
  assert.equal(
    savedSearchApiPath({ query: 'logo' }),
    '/api/deals?q=logo',
  );
  assert.equal(
    savedSearchApiPath({ query: 'logo', min_amount_wei: '5' }),
    '/api/deals?q=logo&min_amount_wei=5',
  );
  // The standing row's own extra fields pass through.
  assert.equal(
    savedSearchApiPath({
      name: 'N', query: 'x', tag: '', state: '',
      sort: 'newest', min_amount_wei: '0',
      max_amount_wei: '0', created_at: 1,
      api_path: '/api/deals?q=x',
    }),
    '/api/deals?q=x',
  );
  const bad = [
    [null, 'savedSearch'],
    ['logo', 'savedSearch'],
    [{ query: 42 }, 'query'],
    [{ tag: 'Bad Tag' }, 'tag'],
    [{ state: 'BOGUS' }, 'state'],
    [{ sort: 'bogus' }, 'sort'],
    [{ min_amount_wei: 'abc' }, 'min_amount_wei'],
    [{ min_amount_wei: '0x10' }, 'min_amount_wei'],
    [{ max_amount_wei: '-1' }, 'max_amount_wei'],
    [{ min_amount_wei: '10', max_amount_wei: '5' },
      'min_amount_wei'],
  ];
  for (const [row, param] of bad) {
    assert.throws(
      () => savedSearchApiPath(row),
      (error) => error instanceof AgentEscrowError
        && error.param === param,
      JSON.stringify(row),
    );
  }
});
