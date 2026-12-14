'use strict';

// Round 47: deal audit trail export. get_deal_activity
// (interface 11) serves one deal's activity entries oldest
// first; the backend derives the same trail from the indexed
// log, as JSON or a CSV download, flagging complete: false
// while the indexer still owes entries instead of dressing
// a partial record up as the whole audit.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildAuditLog, auditLogCsv, AUDIT_LOG_CSV_COLUMNS,
} = require('../src/audit-log');
const { normalizeDeal } = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';

function entry(seq, dealId, action, detail = '') {
  return {
    seq, ts: 1_700_000_000 + seq, deal_id: dealId,
    milestone_index: 0, action, actor: BUYER, detail,
  };
}

test('audit log scopes, orders and bounds one deal trail', () => {
  const entries = [
    entry(5, 7, 'delivery_accepted', 'seller_percent=100'),
    entry(2, 7, 'deal_created', 'milestones=1'),
    entry(3, 8, 'deal_created'),
    entry(4, -1, 'seller_followed', `seller=${SELLER}`),
    entry(5, 7, 'delivery_accepted', 'duplicate seq'),
    entry(9, 7, 'review_left', 'outcome=accepted'),
    { seq: 'x', deal_id: 7, action: 'deal_created' },
    null,
  ];
  const log = buildAuditLog(entries, 7);
  assert.equal(log.deal_id, 7);
  assert.equal(log.total, 3);
  assert.equal(log.complete, true);
  assert.equal(log.first_seq, 2);
  assert.equal(log.last_seq, 9);
  assert.deepEqual(
    log.entries.map((row) => row.action),
    ['deal_created', 'delivery_accepted', 'review_left'],
  );
  // The first copy of a repeated seq stands.
  assert.equal(log.entries[1].detail, 'seller_percent=100');
  const partial = buildAuditLog(entries, 7, { complete: false });
  assert.equal(partial.complete, false);
  const empty = buildAuditLog([], 7);
  assert.equal(empty.total, 0);
  assert.equal(empty.first_seq, null);
  assert.equal(empty.last_seq, null);
});

test('audit log CSV is spreadsheet-safe with ISO dates', () => {
  const log = buildAuditLog([
    entry(0, 7, 'deal_created', '=HYPERLINK("x")'),
    entry(1, 7, 'delivery_disputed', 'missing, "quoted" part'),
  ], 7);
  const csv = auditLogCsv(log);
  assert.ok(csv.startsWith('\uFEFF'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines[0].slice(1), AUDIT_LOG_CSV_COLUMNS.join(','));
  assert.equal(lines.length, 3);
  // A counterparty-written detail opens as text, not a formula.
  assert.ok(lines[1].includes("'=HYPERLINK"));
  assert.ok(lines[2].includes('"missing, ""quoted"" part"'));
  assert.ok(lines[1].includes('2023-11-14T22:13:20.000Z'));
});

test('deal payload carries activity_count, older reads as 0', () => {
  const base = {
    deal_id: 1, buyer: BUYER, seller: SELLER,
    seller_assigned: true, state: 'OPEN', milestones: [],
  };
  assert.equal(
    normalizeDeal({ ...base, activity_count: 6 }).activity_count, 6,
  );
  assert.equal(normalizeDeal(base).activity_count, 0);
  assert.equal(
    normalizeDeal({ ...base, activity_count: -3 }).activity_count, 0,
  );
});

async function startApp(t) {
  const app = await createApp(loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
  }), silent);
  const address = await app.listen();
  t.after(() => app.close());
  return `http://127.0.0.1:${address.port}`;
}

test('audit-log route serves JSON and CSV, refuses bad input',
  async (t) => {
    const base = await startApp(t);
    // Mock deal 0: created, two deliveries accepted, review.
    const res = await fetch(`${base}/api/deals/0/audit-log`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.deal_id, 0);
    assert.equal(body.complete, true);
    assert.equal(body.total, body.entries.length);
    assert.ok(body.total >= 5);
    assert.equal(body.first_seq, body.entries[0].seq);
    assert.equal(
      body.last_seq, body.entries[body.entries.length - 1].seq,
    );
    const seqs = body.entries.map((row) => row.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    assert.ok(body.entries.every((row) => row.deal_id === 0));
    assert.equal(body.entries[0].action, 'deal_created');
    assert.ok(body.contract);
    assert.ok(body.chain_id);
    // The deal payload names the trail length.
    const deal = await (await fetch(`${base}/api/deals/0`)).json();
    assert.equal(typeof deal.deal.activity_count, 'number');

    const csvRes = await fetch(
      `${base}/api/deals/0/audit-log?format=csv`,
    );
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type'), /text\/csv/);
    assert.match(
      csvRes.headers.get('content-disposition'),
      /agent-escrow-deal-0-audit-log-\d{4}-\d{2}-\d{2}\.csv/,
    );
    const csv = await csvRes.text();
    assert.equal(
      csv.trimEnd().split('\r\n').length, body.total + 1,
    );
    // A caller refusing CSV is told so, not handed the file.
    const refused = await fetch(
      `${base}/api/deals/0/audit-log?format=csv`,
      { headers: { accept: 'text/csv;q=0' } },
    );
    assert.equal(refused.status, 406);

    const head = await fetch(`${base}/api/deals/0/audit-log`, {
      method: 'HEAD',
    });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const cases = [
      ['/api/deals/999/audit-log', 404, 'id'],
      ['/api/deals/nope/audit-log', 400, 'id'],
      ['/api/deals/0/audit-log?format=xml', 400, 'format'],
      ['/api/deals/0/audit-log?limit=1', 400, 'limit'],
    ];
    for (const [path, status, param] of cases) {
      const bad = await fetch(base + path);
      assert.equal(bad.status, status, path);
      assert.equal((await bad.json()).error.param, param, path);
    }
    const wrongMethod = await fetch(
      `${base}/api/deals/0/audit-log`, { method: 'POST' },
    );
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.get('allow'), /GET/);

    const info = await (await fetch(`${base}/`)).json();
    assert.ok(info.endpoints.includes(
      'GET /api/deals/:id/audit-log?format=json|csv',
    ));
    const openapi = await (await fetch(`${base}/api/openapi.json`))
      .json();
    const path = openapi.paths['/api/deals/{id}/audit-log'];
    assert.ok(path && path.get);
    assert.equal(path.get.operationId, 'getDealAuditLog');
    assert.ok(openapi.components.schemas.AuditLog);
    assert.ok(
      openapi.components.schemas.Deal.required
        .includes('activity_count'),
    );
  });
