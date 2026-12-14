import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();

// Round 58/59 hardened the builders and exporters against
// malformed rows; board search and the ending-soon sort
// still threw on a null milestone (or milestones/tags
// spliced in as a string), taking the whole board render
// down on every keystroke. A string tags value also spread
// into single letters and matched queries no tag carried.
test('search and sort skip malformed milestone/tag rows', () => {
  const deal = { title: 'Logo work', milestones: [null] };
  assert.equal(F.dealMatchesQuery(deal, 'logo'), true);
  assert.equal(F.dealMatchesQuery(
    { title: 'x', milestones: 'abc' }, 'x'), true);
  assert.equal(F.dealMatchesQuery(
    { title: 'x', tags: 'web' }, 'web'), false);
  assert.equal(F.dealMatchesQuery(
    { title: 'x', tags: ['web'] }, 'web'), true);
  assert.equal(F.dealSortDeadline(
    { state: 'OPEN', milestones: [null] }),
  Number.MAX_SAFE_INTEGER);
  assert.equal(F.dealSortDeadline(
    { state: 'OPEN', milestones: 'abc' }),
  Number.MAX_SAFE_INTEGER);
});

// fmtWei/weiString bound malformed money payloads, but
// fmtCount grouped a hundred-thousand-digit counter into
// the stat cell, splitWei rendered a negative seller share
// (converting at whatever length the payload chose), and
// feeEstimateWei accepted a fee past uint256, making every
// escrow look unaffordable.
test('count, split and fee reads bound malformed numbers', () => {
  assert.equal(F.fmtCount('9'.repeat(100_000)), '—');
  assert.equal(F.fmtCount(1234567), '1,234,567');
  assert.deepEqual(F.splitWei('-100', 50),
    { sellerWei: '0', buyerWei: '0', percent: 50 });
  assert.deepEqual(F.splitWei('9'.repeat(100_000), 50),
    { sellerWei: '0', buyerWei: '0', percent: 50 });
  assert.deepEqual(F.splitWei('1000', 33),
    { sellerWei: '330', buyerWei: '670', percent: 33 });
  const maxFee = (1n << 256n) - 1n;
  assert.equal(F.feeEstimateWei(
    { distribution: {}, feeValue: maxFee.toString() }), maxFee);
  assert.equal(F.feeEstimateWei(
    { distribution: {}, feeValue: (maxFee + 1n).toString() }),
  null);
  assert.equal(F.feeEstimateWei(
    { distribution: {}, feeValue: '9'.repeat(100_000) }), null);
  assert.equal(F.feeEstimateWei(
    { distribution: {}, feeValue: maxFee + 1n }), null);
});

// EIP-6963 announcements are page/extension-supplied: a
// throwing getter crashed the announce handler (and every
// wallet after it), an object rdns stringifying to a real
// wallet's rdns shadowed it, and distinct rdns accumulated
// without bound, each carrying up to a 256k icon.
test('normWalletInfo survives hostile announcement info', () => {
  assert.equal(F.normWalletInfo(
    { get rdns() { throw new Error('boom'); } }), null);
  assert.equal(F.normWalletInfo(
    { rdns: { toString: () => 'io.metamask' } }), null);
  assert.deepEqual(
    F.normWalletInfo({ rdns: 'io.x', name: 42, icon: 42 }),
    { name: 'io.x', rdns: 'io.x', icon: '' });
  assert.match(readSource('app.js'),
    /isNew&&announcedWallets\.size>=32/);
});

// The guidance/recommendation builders deduped inside the
// scan slice: a repeated page crowded unique deals out of
// the newest-500 window and scanned_deals reported 500 for
// a scan that saw far fewer distinct deals. The app's page
// walk also re-read a non-advancing offset until the
// window filled with duplicates.
test('scan builders dedupe before the scan window', () => {
  const copies = Array.from({ length: 500 }, () => ({ id: 9999 }));
  const unique = Array.from(
    { length: 100 }, (_, i) => ({ id: i + 1 }));
  assert.equal(
    F.buildPriceGuidance([...copies, ...unique], '')
      .scanned_deals,
    101,
  );
  assert.equal(
    F.buildRecommendedDeals(
      [...copies, ...unique], '0x' + '0'.repeat(40),
      { now: 1_700_000_000 },
    ).scanned_deals,
    101,
  );
  const app = readSource('app.js');
  // Round 67: normDeals dedupes, so the walk judges the
  // raw page length, not the deduped row count.
  assert.equal(
    app.match(/if\(rawCount<100\|\|!fresh\.length\) break;/g)
      .length,
    2,
  );
});
