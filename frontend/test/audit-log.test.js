// Round 47: deal audit trail export -- the audit helpers
// (scoping the activity log to one deal, oldest first, CSV
// form), copy in both languages, and the app wiring
// (capability-gated get_deal_activity paging with a global
// log fallback, buttons on every deal card).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';

function entry(seq, dealId, action, detail = '') {
  return {
    seq, ts: 1_700_000_000 + seq, deal_id: dealId,
    milestone_index: 0, action, actor: BUYER, detail,
  };
}

test('buildAuditLog scopes and orders one deal trail', () => {
  const log = [
    entry(4, 7, 'delivery_accepted', 'seller_percent=100'),
    entry(0, 7, 'deal_created', 'milestones=1'),
    entry(1, 8, 'deal_created'),
    entry(3, -1, 'seller_followed', `seller=${SELLER}`),
    entry(2, 7, 'delivery_submitted', 'https://example.com'),
    entry(4, 7, 'delivery_accepted', 'duplicate seq'),
  ];
  const audit = F.buildAuditLog(log, 7);
  assert.equal(audit.deal_id, 7);
  assert.equal(audit.total, 3);
  assert.equal(audit.complete, true);
  assert.equal(audit.first_seq, 0);
  assert.equal(audit.last_seq, 4);
  assert.deepEqual(
    audit.entries.map((row) => row.action),
    ['deal_created', 'delivery_submitted', 'delivery_accepted'],
  );
  assert.equal(audit.entries[2].detail, 'seller_percent=100');
  assert.equal(F.buildAuditLog(log, 7, false).complete, false);
  const empty = F.buildAuditLog(log, 99);
  assert.equal(empty.total, 0);
  assert.equal(empty.first_seq, null);
  assert.equal(empty.last_seq, null);
  // normDeal carries the trail length; older payloads read 0.
  const deal = F.normDeal({
    deal_id: 7, buyer: BUYER, seller: SELLER,
    seller_assigned: true, state: 'OPEN',
    total_amount_wei: '10000000000000000', milestones: [],
    activity_count: 3,
  });
  assert.equal(deal.activityCount, 3);
});

test('auditLogCsv is spreadsheet-safe with ISO dates', () => {
  const audit = F.buildAuditLog([
    entry(0, 7, 'deal_created', '=HYPERLINK("x")'),
    entry(1, 7, 'delivery_disputed', 'missing, "quoted" part'),
  ], 7);
  const csv = F.auditLogCsv(audit);
  assert.ok(csv.startsWith('\uFEFF'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines[0].slice(1), F.AUDIT_LOG_CSV_COLUMNS.join(','));
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes("'=HYPERLINK"));
  assert.ok(lines[2].includes('"missing, ""quoted"" part"'));
  assert.ok(lines[1].includes('2023-11-14T22:13:20.000Z'));
});

test('audit capability gates on interface 11', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.dealAuditLog, 11);
  assert.equal(F.featureAvailable(11, 'dealAuditLog'), true);
  assert.equal(F.featureAvailable(10, 'dealAuditLog'), false);
  assert.equal(F.featureAvailable(null, 'dealAuditLog'), null);
});

test('audit copy exists in both languages', () => {
  for (const key of [
    'auditCsv', 'auditJson', 'auditCsvAria', 'auditJsonAria',
    'auditPreparing', 'auditDone', 'auditPartial',
    'auditFailed',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
    assert.notEqual(F.I18N.en[key], F.I18N.zh[key], `${key} translated`);
  }
});

test('audit wiring is in the app', () => {
  const app = readSource('app.js');
  // Capability-gated on-chain paging, global-log fallback,
  // buttons beside share/repeat on every card, delegated
  // click, dated download name.
  assert.match(app, /get_deal_activity/);
  assert.match(app, /"dealAuditLog"/);
  assert.match(app, /get_activity_page/);
  assert.match(app, /data-audit-deal=/);
  assert.match(app, /auditBtns\(d\)/);
  assert.match(app, /auditBtns\(deal\)/);
  assert.match(app, /exportDealAuditLog/);
  assert.match(app, /-audit-log-/);
  assert.match(app, /auditLogCsv\(audit\)/);
});
