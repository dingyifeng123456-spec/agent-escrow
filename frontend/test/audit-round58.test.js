import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend } from './support.mjs';

const F = loadFrontend();

// t() substituted with replaceAll(pattern, value), so a
// value was read as a replacement pattern: "$'" in a file
// name spliced the rest of the message into itself, "$$"
// collapsed to "$", and a "{max}" inside an earlier value
// was filled by a later variable. Values are data: one
// literal pass, placeholders in values stay literal.
test('t substitutes values literally in one pass', () => {
  assert.equal(
    F.t('fileVerifyHashing', { name: "$'.png" }),
    "Hashing $'.png…");
  assert.equal(
    F.t('fileVerifyHashing', { name: '$$&$`x' }),
    'Hashing $$&$`x…');
  assert.equal(
    F.t('errBidRange', { min: '{max}', max: '5' }),
    'Your bid must be between {max} and 5 GEN. '
      + 'Nothing was sent.');
  // Unknown placeholders and ordinary values are untouched.
  assert.equal(F.t('errBidRange', { min: '1' }),
    'Your bid must be between 1 and {max} GEN. '
      + 'Nothing was sent.');
  F.__setLang('zh');
  assert.equal(
    F.t('fileVerifyHashing', { name: "$'.png" }),
    "正在计算 $'.png 的哈希…");
  F.__setLang('en');
});

// The exporters assumed builder-shaped rows: a null entry
// or a timestamp past the Date range threw a raw
// TypeError/RangeError instead of exporting what stands,
// and remindersIcs interpolated deal_id into the UID
// unescaped, so a crafted id carrying CRLF injected a
// second VEVENT into the imported calendar.
test('exporters survive malformed rows without injecting', () => {
  const audit = F.auditLogCsv({ entries: [
    null,
    { seq: 1, ts: 1e20, deal_id: 1, milestone_index: -1,
      action: 'created', actor: '0xabc', detail: '' },
    { seq: 2, ts: 1700000000, deal_id: 1, milestone_index: -1,
      action: 'funded', actor: '0xabc', detail: '' },
  ] });
  assert.ok(audit.includes('2023-11-14T22:13:20.000Z'));
  assert.equal(audit.trim().split('\r\n').length, 3);

  const statement = F.statementCsv({ rows: [
    null,
    { deal_id: 1, deal_title: 'x', milestone_index: 0,
      original_amount_wei: 'not-wei',
      paid_to_seller_wei: '1000000000000000000',
      refunded_to_buyer_wei: '0', locked_wei: '0',
      created_at: 1e20, closed_at: 0 },
  ] });
  assert.ok(statement.includes(',0,1,0,0,'));
  assert.equal(statement.trim().split('\r\n').length, 2);

  const ics = F.remindersIcs({ reminders: [
    { deal_id: '1\r\nBEGIN:VEVENT\r\nSUMMARY:pwn',
      milestone_index: 0, kind: 'delivery_due',
      deadline: 1800000000, action: 'a', role: 'buyer',
      amount_wei: '1' },
    { deal_id: 2, milestone_index: 0, kind: 'delivery_due',
      deadline: 9007199254740991, action: 'a', role: 'buyer',
      amount_wei: '1' },
    { deal_id: 3, milestone_index: -1, kind: 'listing_expiry',
      deadline: 1800000000, deal_title: 'ok\u0001title',
      action: 'cancel_deal', role: 'buyer', amount_wei: '1' },
    null,
    { deadline: 1800000000 },
  ] }, 1700000000);
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, 1);
  assert.ok(!ics.includes('pwn'));
  assert.ok(!ics.includes('\u0001'));
  assert.ok(ics.includes('UID:agent-escrow-3--1-listing_expiry-'));
});

// Formula defence only saw a bare leading = + - @: a BOM
// or zero-width prefix, a | / % DDE opener, or a full-width
// spelling still opened as a formula in some spreadsheets.
test('statementCsvCell disarms prefixed formula openers', () => {
  for (const cell of [
    '\ufeff=HYPERLINK("x")', '\u200b=2+2', '\u0001@SUM(A1)',
    '|calc', '%1|5|', '＝2+2', '＋2+2', '＠SUM(A1)',
  ]) {
    assert.ok(F.statementCsvCell(cell).includes("'" + cell[0]),
      JSON.stringify(cell));
  }
  // Plain text and pure numbers stay bare.
  assert.equal(F.statementCsvCell('Logo design'), 'Logo design');
  assert.equal(F.statementCsvCell('-5'), '-5');
  assert.equal(F.statementCsvCell('50% deposit'), '50% deposit');
});

// Builders over normalized deals still meet null entries
// when a payload page is spliced by hand; one bad row must
// not take the whole panel down.
test('review and bid builders skip malformed entries', () => {
  const seller = '0x' + '1'.repeat(40);
  const reviews = F.buildSellerReviews([null, {
    sellerAssigned: true, seller, id: 1, title: 'x',
    buyer: '0x' + '2'.repeat(40),
    milestones: [null],
  }], seller);
  assert.equal(reviews.total, 0);
  const book = F.buildBids({ bids: [
    { status: 'active', amountWei: 'x', placedAt: 2 },
    { status: 'active', amountWei: '5', placedAt: 1 },
  ] });
  assert.equal(book.activeCount, 2);
});
