// Round 42: statement export in My Deals -- the ledger
// helpers (paid / refunded / locked split, spreadsheet-safe
// CSV), the export buttons and their copy in both languages,
// and the app wiring that pages in the full history first.

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const GEN = 10n ** 18n;

function rawDeal(overrides = {}) {
  return {
    deal_id: 3,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: '=HYPERLINK("x")',
    criteria: 'Page must show pricing.',
    state: 'SETTLED',
    total_amount_wei: GEN.toString(),
    amount_wei: GEN.toString(),
    created_at: 1_700_000_000,
    active_milestone_index: -1,
    milestones: [{
      index: 0,
      title: 'Draft',
      criteria: 'Draft visible.',
      state: 'SETTLED',
      outcome: 'settlement',
      amount_wei: (6n * GEN / 10n).toString(),
      original_amount_wei: GEN.toString(),
      partial_released_wei: (4n * GEN / 10n).toString(),
      seller_percent: 50,
      overall_seller_percent: 70,
      closed_at: 1_700_100_000,
    }],
    ...overrides,
  };
}

test('buildStatement splits paid, refunded and locked', () => {
  const open = rawDeal({
    deal_id: 4, title: 'Build', state: 'OPEN',
    active_milestone_index: 0,
    milestones: [{
      index: 0, title: 'Build', criteria: 'Visible.', state: 'OPEN',
      outcome: '', amount_wei: (2n * GEN).toString(),
      original_amount_wei: (2n * GEN).toString(),
      partial_released_wei: '0', seller_percent: 0,
      overall_seller_percent: 0, closed_at: 0,
    }],
  });
  const deals = F.normDeals([rawDeal(), open]);
  const statement = F.buildStatement(deals, BUYER);
  assert.equal(statement.total_rows, 2);
  const settled = statement.rows.find((row) => row.deal_id === 3);
  assert.equal(settled.role, 'buyer');
  assert.equal(settled.paid_to_seller_wei, (7n * GEN / 10n).toString());
  assert.equal(settled.refunded_to_buyer_wei, (3n * GEN / 10n).toString());
  assert.equal(settled.locked_wei, '0');
  for (const row of statement.rows) {
    assert.equal(
      BigInt(row.paid_to_seller_wei)
        + BigInt(row.refunded_to_buyer_wei)
        + BigInt(row.locked_wei),
      BigInt(row.original_amount_wei),
    );
  }
  assert.equal(statement.totals.buyer.locked_wei, (2n * GEN).toString());
  assert.equal(statement.totals.seller.milestone_count, 0);
  // The seller side reads the same rows in the other role.
  const sellerSide = F.buildStatement(deals, SELLER);
  assert.equal(sellerSide.totals.seller.milestone_count, 2);
  // Interface 27: a won budget range names the funded
  // top above the winning price in the buyer totals.
  const ranged = F.normDeals([rawDeal({
    deal_id: 5, state: 'OPEN',
    total_amount_wei: (75n * GEN / 100n).toString(),
    amount_wei: (75n * GEN / 100n).toString(),
    budget_min_wei: (GEN / 2n).toString(),
    budget_max_wei: GEN.toString(),
    milestones: [{
      index: 0, title: 'Build', criteria: 'Visible.',
      state: 'OPEN', outcome: '',
      amount_wei: (75n * GEN / 100n).toString(),
      original_amount_wei: (75n * GEN / 100n).toString(),
      partial_released_wei: '0', seller_percent: 0,
      overall_seller_percent: 0, closed_at: 0,
    }],
  })]);
  assert.equal(ranged[0].budgetExcessRefundedWei,
    (GEN / 4n).toString());
  const rangedStatement = F.buildStatement(ranged, BUYER);
  assert.equal(
    rangedStatement.totals.buyer.budget_excess_refunded_wei,
    (GEN / 4n).toString());
  assert.equal(
    rangedStatement.totals.seller.budget_excess_refunded_wei,
    '0');
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.budgetExcessRefunded, 27);
  assert.equal(
    sellerSide.totals.seller.paid_to_seller_wei,
    (7n * GEN / 10n).toString(),
  );
});

test('statementCsv is spreadsheet-safe with GEN columns', () => {
  const statement = F.buildStatement(F.normDeals([rawDeal()]), BUYER);
  const csv = F.statementCsv(statement);
  assert.ok(csv.startsWith('\uFEFFdeal_id,deal_title,'));
  assert.ok(csv.includes('"\'=HYPERLINK(""x"")"'));
  assert.ok(csv.includes(',0.7,0.3,0,'));
  assert.ok(csv.endsWith('\r\n'));
  assert.equal(F.statementCsvCell('-5'), '-5');
  assert.equal(F.statementCsvCell(' @SUM(A1)'), "' @SUM(A1)");
});

test('export buttons, copy and wiring exist', () => {
  const template = readSource('index.template.html');
  assert.match(template, /id="mineExportCsv"/);
  assert.match(template, /id="mineExportJson"/);
  assert.match(template, /data-i18n="exportHint"/);
  for (const key of [
    'exportCsv', 'exportJson', 'exportCsvAria', 'exportJsonAria',
    'exportHint', 'exportPreparing', 'exportDone',
    'exportPartial', 'exportFailed',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  const app = readSource('app.js');
  // The export pages in the rest of the history before
  // building, and warns when it could only use loaded deals.
  assert.match(app, /async function exportMineStatement\(format\)/);
  assert.match(app, /get_deals_by_user_page/);
  assert.match(app, /exportPartial/);
  assert.match(app, /updateMineExport\(\)/);
  assert.match(app, /mineExportCsv.*addEventListener/s);
});
