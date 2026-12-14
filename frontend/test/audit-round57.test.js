import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const app = readSource('app.js');

// acceptJob built its confirmation summary with a bare
// `floor` -- a variable that exists in floorGate and the
// create flow, but not in acceptJob. Every attempt to
// accept a fixed-price listing threw a ReferenceError
// before the dialog opened, so the accept path was dead
// while the button beside it looked live.
test('acceptJob summary reads the deal floor, not a bare floor', () => {
  const start = app.indexOf('async function acceptJob');
  const body = app.slice(
    start, app.indexOf('$("boardRefresh")', start));
  assert.ok(body.includes('...floorSummaryRows(floorOf(deal))'));
  assert.ok(!body.includes('floorSummaryRows(floor)'));
});

// Amount parsing was unbounded: a pasted (or shared-URL)
// 100k-digit fraction froze the tab for seconds in the
// scan, and a huge wei string from a malformed payload
// rendered as a hundred-thousand-digit amount. The SDK
// already bounds both; the web app now holds the same line
// without truncating the field (a silent maxlength cut
// would change the amount being signed instead of
// refusing it).
test('amount parsing and wei formatting bound their input', () => {
  assert.equal(F.parseGen(`0.${'0'.repeat(100_000)}1`), null);
  assert.equal(F.parseGen('9'.repeat(100_000)), null);
  assert.equal(F.parseGenOrZero(`0.${'0'.repeat(100_000)}`), null);
  assert.equal(F.parseGenOrZero('0'.repeat(100_000)), null);
  // Real amounts, grouped and exponent spellings included,
  // are untouched by the bound.
  assert.equal(F.parseGen('1,000.5'), 10005n * 10n ** 17n);
  assert.equal(F.parseGen('1.5e3'), 1500n * 10n ** 18n);
  assert.equal(F.parseGenOrZero('0,000.00'), 0n);
  assert.equal(F.fmtWei('9'.repeat(100_000)), '0');
  assert.equal(F.fmtWei(10n ** 100n), '0');
  assert.equal(F.weiString('9'.repeat(100_000)), '0');
  assert.equal(F.weiToInput('9'.repeat(100_000)), '0');
  assert.equal(F.fmtWei('1500000000000000000'), '1.5');
  assert.equal(F.weiString('1500000000000000000'),
    '1500000000000000000');
});

// The batch dialog confirms a named set at named amounts,
// but the flow sent the pre-dialog grouping unchecked: a
// deal that moved while the dialog stood open settled at
// terms the dialog never showed. The confirmed set is now
// re-judged against a fresh grouping before sending.
test('batchConfirmedStillEligible re-judges the confirmed set', () => {
  const group = (items, action = 'cancel') => ({ action, items });
  const item = (dealId, amountWei, extra = {}) => ({
    dealId, amountWei, ...extra,
  });
  const confirmed = group([item(1, '100'), item(2, '200')]);
  assert.equal(F.batchConfirmedStillEligible(
    confirmed, group([item(1, '100'), item(2, '200')])), true);
  // A newly eligible deal does not block the confirmed set.
  assert.equal(F.batchConfirmedStillEligible(
    confirmed,
    group([item(1, '100'), item(2, '200'), item(3, '300')])), true);
  // A confirmed deal that closed, moved or changed amount does.
  assert.equal(F.batchConfirmedStillEligible(
    confirmed, group([item(1, '100')])), false);
  assert.equal(F.batchConfirmedStillEligible(
    confirmed, group([item(1, '100'), item(2, '201')])), false);
  assert.equal(F.batchConfirmedStillEligible(
    confirmed, group([item(1, '100'), item(2, '200')], 'expire')),
  false);
  assert.equal(F.batchConfirmedStillEligible(confirmed, null), false);
  // accept_delivery also pins milestone and delivery version.
  const accept = group([item(1, '100', {
    milestoneIndex: 0, expectedDeliveryVersion: 2,
  })], 'accept_delivery');
  assert.equal(F.batchConfirmedStillEligible(accept, group([
    item(1, '100', { milestoneIndex: 0, expectedDeliveryVersion: 2 }),
  ], 'accept_delivery')), true);
  assert.equal(F.batchConfirmedStillEligible(accept, group([
    item(1, '100', { milestoneIndex: 0, expectedDeliveryVersion: 3 }),
  ], 'accept_delivery')), false);
  // The flow actually re-reads and applies the check.
  const start = app.indexOf('async function batchActionFlow');
  const body = app.slice(
    start, app.indexOf('function renderMine()', start));
  assert.ok(body.includes('await loadMine()'));
  assert.ok(body.includes(
    'batchConfirmedStillEligible(group,freshGroup)'));
});

// acceptBid re-checked the bid price after the dialog but
// not its note: a seller could revise the pitch under the
// open dialog and be accepted on the old pitch's say-so.
test('acceptBid re-checks the bid note after the dialog', () => {
  const start = app.indexOf('async function acceptBidFlow');
  const body = app.slice(
    start, app.indexOf('async function acceptJob', start));
  assert.ok(body.includes(
    '(freshBid.note||"")!==(bid.note||"")'));
});

// The spending-limits dialog labelled the connected
// account "Seller" in both languages; the caps constrain
// the buyer, and the signer row must say so.
test('spending-limits dialog names the employer', () => {
  const start = app.indexOf('async function spendingWriteFlow');
  const body = app.slice(
    start, app.indexOf('function clearingMethod', start));
  assert.ok(body.includes('{k:t("sumBuyer"),v:account'));
  assert.ok(!body.includes('{k:t("sumSeller"),v:account'));
  assert.equal(F.I18N.en.sumBuyer, 'Employer');
  assert.equal(F.I18N.zh.sumBuyer, '雇主');
});
