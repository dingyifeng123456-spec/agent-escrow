import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x' + '2'.repeat(40);
const SELLER = '0x' + '1'.repeat(40);
const NOW = 1_700_000_000;

// Round 58 hardened the review/bid builders and the
// exporters against malformed rows; the statement,
// reminder, batch and template builders still threw on a
// null milestone (or a non-wei amount / out-of-range
// percent spliced into a cached page), taking the whole
// export or dialog down with one bad entry.
test('statement/reminder/batch/template builders skip bad rows', () => {
  const deal = {
    id: 1, title: 'x', buyer: BUYER, seller: SELLER,
    sellerAssigned: true, sellerAccepted: true,
    state: 'FUNDED', createdAt: NOW, deliveryWindow: 86400,
    milestones: [
      null,
      { index: 1, title: 'm', state: 'SETTLED',
        amountWei: '100', partialReleasedWei: '0',
        originalAmountWei: '100', sellerPercent: 150 },
      { index: 2, title: 'n', state: 'OPEN',
        amountWei: 'not-wei', deliveryDeadline: NOW + 3600,
        firstActivatedAt: NOW, activatedAt: NOW },
    ],
  };
  const statement = F.buildStatement([null, deal], BUYER);
  assert.equal(statement.total_rows, 2);
  // 150% clamps to the whole remainder, never a negative refund.
  assert.equal(statement.rows[0].paid_to_seller_wei, '100');
  assert.equal(statement.rows[0].refunded_to_buyer_wei, '0');
  assert.equal(statement.rows[1].locked_wei, '0');

  const reminders = F.buildReminders([null, deal], SELLER, NOW);
  assert.equal(reminders.total, 1);
  assert.equal(reminders.reminders[0].amount_wei, '0');

  const batch = F.buildBatchActions([null, deal], BUYER, NOW);
  assert.ok(batch.groups.every(
    (group) => group.totalAmountWei === '0'));

  const template = F.buildDealTemplate(deal);
  assert.equal(template.milestones.length, 2);
  assert.equal(template.total_amount_wei, '100');
  assert.deepEqual(F.buildDealTemplate(null).milestones, []);
  const values = F.templateFormValues(
    { milestones: [null, { title: 'a', criteria: 'b',
        amount_wei: 'x' }],
      total_amount_wei: 'x', budget_min_wei: 'x' },
    BUYER);
  assert.equal(values.milestones.length, 1);
  assert.equal(values.amount, '0');
});

// EIP-6963 info is extension-supplied: an unbounded name,
// rdns or icon rode straight into the picker render and
// (rdns) into localStorage. Bound all three at announce.
test('normWalletInfo bounds announced wallet info', () => {
  assert.equal(F.normWalletInfo(null), null);
  assert.equal(F.normWalletInfo({ rdns: '  ' }), null);
  assert.equal(F.normWalletInfo({ rdns: 'io.example wallet' }), null);
  assert.equal(
    F.normWalletInfo({ rdns: 'a'.repeat(129) }), null);
  const info = F.normWalletInfo({
    rdns: ' io.metamask ',
    name: 'M'.repeat(200),
    icon: 'data:image/png;base64,' + 'A'.repeat(300_000),
  });
  assert.equal(info.rdns, 'io.metamask');
  assert.equal([...info.name].length, 64);
  assert.equal(info.icon, '');
  const ok = F.normWalletInfo({
    rdns: 'io.metamask', name: 'MetaMask',
    icon: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
  });
  assert.equal(ok.name, 'MetaMask');
  assert.ok(ok.icon.startsWith('data:image/'));
  // A non-data icon never renders, and an empty name falls
  // back to the rdns instead of a blank picker row.
  assert.equal(F.normWalletInfo(
    { rdns: 'io.x', icon: 'https://evil.example/i.png' }).icon, '');
  assert.equal(F.normWalletInfo(
    { rdns: 'io.x', name: '  ' }).name, 'io.x');
  // The announce handler actually routes through it.
  assert.match(readSource('app.js'),
    /const info=normWalletInfo\(detail\.info\)/);
});
