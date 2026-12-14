import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x' + '1'.repeat(40);
const SELLER = '0x' + '2'.repeat(40);
const HASH = 'a'.repeat(64);

// The contract judges extra-evidence duplicates on a
// canonical spelling (host case, trailing dot, default
// port, empty path, fragment); exact-string comparison
// here waved a respelled repeat of the primary through
// to a signing that could only revert.
test('extra evidence duplicates use the canonical spelling', () => {
  for (const [extra, primary] of [
    ['https://EXAMPLE.com./work#top', 'https://example.com:443/work'],
    ['https://example.com', 'https://example.com/'],
    ['https://example.com?x=1', 'https://example.com/?x=1'],
    ['https://example.com:0443/work', 'https://example.com/work'],
    // Interface 26: spellings a fetcher normalises --
    // dot segments, a percent-encoded unreserved
    // character (an encoded dot included), an empty
    // query marker and IPv6 compression.
    ['https://example.com/a/../work', 'https://example.com/work'],
    ['https://example.com/a/./../work',
      'https://example.com/work'],
    ['https://example.com/%77ork', 'https://example.com/work'],
    ['https://example.com/%2e%2e/work',
      'https://example.com/work'],
    ['https://example.com/work?', 'https://example.com/work'],
    ['https://[2001:4860:4860:0:0:0:0:8888]/work',
      'https://[2001:4860:4860::8888]/work'],
  ]) {
    const result = F.parseExtraEvidenceUrls(extra, primary);
    assert.equal(result.ok, false, extra);
    assert.equal(result.code, 'errExtraUrlDuplicate', extra);
  }
  // A repeat among the extras themselves, respelled.
  assert.equal(
    F.parseExtraEvidenceUrls(
      'https://example.com/a\nhttps://EXAMPLE.com/a#part',
      'https://example.com/primary',
    ).code,
    'errExtraUrlDuplicate',
  );
  // Genuinely different pages still pass: non-default
  // port, path case and query all name another document.
  for (const extra of [
    'https://example.com:8443/work',
    'https://example.com/Work',
    'https://example.com/work?x=2',
    // An encoded slash is not a separator and a doubled
    // slash is not collapsed (interface 26).
    'https://example.com/a%2fwork',
    'https://example.com//work',
  ]) {
    assert.equal(
      F.parseExtraEvidenceUrls(extra, 'https://example.com/work').ok,
      true,
      extra,
    );
  }
});

// A file name is a one-line label on-chain: tab/newline
// and other C0/C1 controls are refused even though prose
// may carry tab. The format-control check lets tab
// through, so an internal tab reached signing.
test('file commitment names refuse tab and controls', () => {
  for (const name of ['a\tb', 'a\u000bb', 'a\u0085b']) {
    const result = F.parseFileCommitments(`${name} | ${HASH}`);
    assert.equal(result.ok, false, JSON.stringify(name));
    assert.equal(result.code, 'errFileNameControl');
  }
  assert.equal(
    F.parseFileCommitments(`market report.csv | ${HASH}`).ok,
    true,
  );
  assert.ok(F.I18N.en.errFileNameControl);
  assert.ok(F.I18N.zh.errFileNameControl);
});

// Statement rows must reconcile: paid + refunded + locked
// is the original. A stated original below remainder +
// partial printed beside columns it did not sum to; one
// above it is a partial release whose field was omitted.
test('statement rows reconcile to the original amount', () => {
  const deal = (originalAmountWei) => ({
    id: 1, buyer: BUYER, seller: SELLER, sellerAssigned: true,
    state: 'SETTLED', createdAt: 1,
    milestones: [{
      index: 0, title: 'm', state: 'SETTLED', amountWei: '100',
      partialReleasedWei: '0', originalAmountWei,
      sellerPercent: 50, overallSellerPercent: 50, closedAt: 2,
    }],
  });
  const below = F.buildStatement([deal('1')], BUYER).rows[0];
  assert.equal(below.original_amount_wei, '100');
  assert.equal(below.paid_to_seller_wei, '50');
  assert.equal(below.refunded_to_buyer_wei, '50');

  const above = F.buildStatement([deal('150')], BUYER);
  assert.equal(above.rows[0].original_amount_wei, '150');
  assert.equal(above.rows[0].partial_released_wei, '50');
  assert.equal(above.rows[0].paid_to_seller_wei, '100');
  assert.equal(above.rows[0].refunded_to_buyer_wei, '50');
  assert.equal(above.totals.buyer.original_amount_wei, '150');
  assert.equal(above.totals.buyer.paid_to_seller_wei, '100');
});

// The filter URL must read back as written: query text
// was written uncapped but parsed at 200 code points, so
// a long search silently changed on reload/share, and an
// invalid enum written here fell back to the default.
test('filter query writes only what it reads back', () => {
  const long = 'x'.repeat(500);
  const written = F.filterStateToQuery({ boardQuery: long });
  assert.equal(F.parseFilterQuery(written).boardQuery.length, 200);
  assert.equal(
    F.filterStateToQuery({ boardQuery: 'y'.repeat(200) }),
    written.replace(/x/g, 'y'),
  );
  // Surrogate pairs are capped whole, never split.
  const emoji = F.filterStateToQuery({
    mineQuery: '😀'.repeat(250),
  });
  assert.equal(
    [...F.parseFilterQuery(emoji).mineQuery].length, 200);
  const invalid = F.filterStateToQuery({
    boardState: 'NOPE', boardSort: 'random',
    mineRole: 'ADMIN', mineState: 'GONE',
  });
  assert.equal(invalid, '');
  const valid = F.filterStateToQuery({
    boardState: 'OPEN', boardSort: 'oldest',
    mineRole: 'SELLER', mineState: 'TERMINAL',
  });
  const back = F.parseFilterQuery(valid);
  assert.equal(back.boardState, 'OPEN');
  assert.equal(back.boardSort, 'oldest');
  assert.equal(back.mineRole, 'SELLER');
  assert.equal(back.mineState, 'TERMINAL');
});
