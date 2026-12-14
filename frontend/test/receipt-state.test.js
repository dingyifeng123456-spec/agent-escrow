import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { loadFrontend } from './support.mjs';

const F = loadFrontend();
const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');

// Regression (2026-12-14, deal #6 accept): five receipt rows
// carried a duplicate `v` key —
//   {k:"receiptStateNow", v:after?stateLabel(after.state):"—",
//    v:after?"":t("stateOPEN")}
// so the second value overwrote the first and "State now"
// rendered blank exactly when the read-back succeeded. The
// fallback belongs in vKey, which renderReceipt translates.
test('receipt state rows have no duplicate v key', () => {
  assert.doesNotMatch(app, /v:after\?"":t\("state/);
  const rows = app.match(/\{k:"receiptStateNow"[^}]*\}/g) || [];
  assert.ok(rows.length >= 5, `receipt rows found: ${rows.length}`);
  for (const row of rows) {
    assert.equal((row.match(/\bv:/g) || []).length, 1, row);
  }
  // The read-back state is what shows; vKey is only the
  // no-read-back fallback.
  assert.match(app, /v:after\?stateLabel\(after\.state\):"",\s*\n\s*vKey:after\?null:"stateOPEN"/);
  assert.equal(F.stateLabel('OPEN'), F.t('stateOPEN'));
  assert.notEqual(F.stateLabel('OPEN'), '');
});

// Same incident: the wallet showed the prepaid network fee
// (0.000377 GEN) as a failed send while the transaction
// finalized successfully and most of the fee was refunded.
// The pending banner and the fee note must say so in both
// languages, so a wallet-side "failed" is not read as the
// transaction result.
test('fee copy explains prepay, refund and wallet misreport', () => {
  for (const lang of ['en', 'zh']) {
    const pending = F.I18N[lang].pendingTxText;
    const note = F.I18N[lang].feeEstimateNote;
    assert.ok(pending && note, lang);
    assert.match(pending, /wallet|钱包/i, lang);
    assert.match(pending, /refund|退回/, lang);
    assert.match(note, /refund|退回/, lang);
  }
});

// Switching wallet left the previous account's receipt on
// screen ("you are the seller" for an account that never
// accepted the deal), while My Deals already reloaded for
// the new address. Receipts are tagged with the signing
// account, cleared on every account transition, and hidden
// by renderReceipt whenever the current wallet differs.
test('receipt follows the current wallet', () => {
  assert.match(app, /r\.account=account\|\|null/);
  assert.match(app, /!sameAddr\(lastReceipt\.account,account\)/);
  assert.ok((app.match(/clearReceipt\(\)/g) || []).length >= 4,
    'clearReceipt wired into account transitions');
  // My Deals reloads against the newly installed account.
  assert.match(app, /cache\.mine=null; loadMine\(\); renderAllFromCache\(\);/);
});

test('consensus failure by name or number is not success', () => {
  assert.ok(F.CONSENSUS_FAILURE_NAMES.has('DETERMINISTIC_VIOLATION'));
  assert.equal(F.receiptConsensusName({ result: 4 }),
    'DETERMINISTIC_VIOLATION');
  assert.equal(F.receiptConsensusName(
    { resultName: 'MAJORITY_AGREE', result: 2 }),
    'MAJORITY_DISAGREE');
  assert.equal(F.receiptExecutionName(
    { txExecutionResultName: 'FINISHED_WITH_RETURN',
      txExecutionResult: 2 }),
    'FINISHED_WITH_ERROR');
});
