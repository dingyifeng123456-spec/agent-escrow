'use strict';

// Round 42: statement export. One milestone ledger per
// address (paid / refunded / locked split, role totals) as
// JSON or a CSV download, derived from the mirrored deals
// with the contract get_user_statement semantics.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildStatement, statementCsv, csvCell, weiToGen,
} = require('../src/statement');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const GEN = 10n ** 18n;

function deal(overrides = {}) {
  return Object.assign({
    deal_id: 7,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: 'Landing page',
    state: 'SETTLED',
    created_at: 1_700_000_000,
    milestones: [{
      index: 0,
      title: 'Draft',
      state: 'SETTLED',
      outcome: 'settlement',
      amount_wei: (6n * GEN / 10n).toString(),
      original_amount_wei: GEN.toString(),
      partial_released_wei: (4n * GEN / 10n).toString(),
      seller_percent: 50,
      overall_seller_percent: 70,
      closed_at: 1_700_100_000,
    }],
  }, overrides);
}

test('statement split mirrors the contract ledger', () => {
  const open = deal({
    deal_id: 8, state: 'OPEN', created_at: 1_700_200_000,
    milestones: [{
      index: 0, title: 'Build', state: 'OPEN', outcome: '',
      amount_wei: (2n * GEN).toString(),
      original_amount_wei: (2n * GEN).toString(),
      partial_released_wei: '0', seller_percent: 0,
      overall_seller_percent: 0, closed_at: 0,
    }],
  });
  const cancelled = deal({
    deal_id: 9, buyer: SELLER, seller: BUYER, state: 'CANCELLED',
    created_at: 1_700_300_000,
    milestones: [{
      index: 0, title: 'Logo', state: 'CANCELLED', outcome: 'cancelled',
      amount_wei: (GEN / 2n).toString(),
      original_amount_wei: (GEN / 2n).toString(),
      partial_released_wei: '0', seller_percent: 0,
      overall_seller_percent: 0, closed_at: 1_700_300_100,
    }],
  });
  const statement = buildStatement([cancelled, open, deal()], BUYER);
  assert.equal(statement.total_rows, 3);
  for (const row of statement.rows) {
    assert.equal(
      BigInt(row.paid_to_seller_wei)
        + BigInt(row.refunded_to_buyer_wei)
        + BigInt(row.locked_wei),
      BigInt(row.original_amount_wei),
      'paid + refunded + locked is the original amount',
    );
  }
  const settled = statement.rows.find((row) => row.deal_id === 7);
  // 0.4 partial + half of the 0.6 remainder paid, 0.3 back.
  assert.equal(settled.paid_to_seller_wei, (7n * GEN / 10n).toString());
  assert.equal(settled.refunded_to_buyer_wei, (3n * GEN / 10n).toString());
  assert.equal(settled.locked_wei, '0');
  assert.equal(statement.totals.buyer.milestone_count, 2);
  assert.equal(statement.totals.buyer.locked_wei, (2n * GEN).toString());
  assert.equal(statement.totals.seller.milestone_count, 1);
  assert.equal(
    statement.totals.seller.refunded_to_buyer_wei,
    (GEN / 2n).toString(),
  );
  // Role and date filters keep totals matching the kept rows.
  const sellerOnly = buildStatement(
    [cancelled, open, deal()], BUYER, { role: 'seller' },
  );
  assert.equal(sellerOnly.total_rows, 1);
  assert.equal(sellerOnly.totals.buyer.milestone_count, 0);
  const dated = buildStatement(
    [cancelled, open, deal()], BUYER,
    { createdFrom: 1_700_150_000, createdTo: 1_700_250_000 },
  );
  assert.deepEqual(dated.rows.map((row) => row.deal_id), [8]);
  // Interface 27: a won budget range names the funded
  // top above the winning price in the buyer totals --
  // original plus excess is what was escrowed; the
  // seller bucket stays zero.
  const ranged = deal({
    deal_id: 10, state: 'OPEN',
    amount_wei: (75n * GEN / 100n).toString(),
    total_amount_wei: (75n * GEN / 100n).toString(),
    budget_min_wei: (GEN / 2n).toString(),
    budget_max_wei: GEN.toString(),
    milestones: [{
      index: 0, title: 'Build', state: 'OPEN', outcome: '',
      amount_wei: (75n * GEN / 100n).toString(),
      original_amount_wei: (75n * GEN / 100n).toString(),
      partial_released_wei: '0', seller_percent: 0,
      overall_seller_percent: 0, closed_at: 0,
    }],
  });
  const rangedStatement = buildStatement([ranged], BUYER);
  assert.equal(
    rangedStatement.totals.buyer.budget_excess_refunded_wei,
    (GEN / 4n).toString());
  assert.equal(
    rangedStatement.totals.seller.budget_excess_refunded_wei,
    '0');
  assert.equal(
    buildStatement([ranged], SELLER)
      .totals.seller.budget_excess_refunded_wei,
    '0');
});

test('csv export is spreadsheet-safe and exact', () => {
  assert.equal(weiToGen(GEN.toString()), '1');
  assert.equal(weiToGen((15n * GEN / 10n).toString()), '1.5');
  assert.equal(weiToGen('1'), '0.000000000000000001');
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell(' +2+2'), "' +2+2");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('-5'), '-5');
  const evil = deal({ title: '=cmd|calc' });
  const csv = statementCsv(buildStatement([evil], BUYER));
  assert.ok(csv.startsWith('\uFEFFdeal_id,deal_title,'));
  assert.ok(csv.includes("'=cmd|calc"));
  assert.ok(csv.includes(',0.7,0.3,0,'), 'GEN columns beside wei');
  assert.ok(csv.endsWith('\r\n'));
  assert.ok(csv.includes('2023-11-14T22:13:20.000Z'));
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

test('statement route serves json and csv downloads', async (t) => {
  const base = await startApp(t);
  const jsonRes = await fetch(`${base}/api/users/${BUYER}/statement`);
  assert.equal(jsonRes.status, 200);
  const statement = await jsonRes.json();
  assert.equal(statement.address, BUYER);
  assert.ok(statement.total_rows > 0);
  assert.equal(statement.rows.length, statement.total_rows);
  assert.ok(statement.totals.buyer.milestone_count > 0);
  for (const row of statement.rows) {
    assert.equal(
      BigInt(row.paid_to_seller_wei)
        + BigInt(row.refunded_to_buyer_wei)
        + BigInt(row.locked_wei),
      BigInt(row.original_amount_wei),
    );
  }

  const csvRes = await fetch(
    `${base}/api/users/${BUYER}/statement?format=csv`,
    { headers: { accept: 'text/csv' } },
  );
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type'), /^text\/csv/);
  assert.match(
    csvRes.headers.get('content-disposition'),
    /attachment; filename="agent-escrow-statement-e90be75a-\d{4}-\d{2}-\d{2}\.csv"/,
  );
  const csvBytes = Buffer.from(await csvRes.arrayBuffer());
  // UTF-8 BOM, so spreadsheet apps read titles as UTF-8.
  assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const csv = csvBytes.toString('utf8');
  assert.ok(csv.startsWith('\uFEFFdeal_id,'));
  assert.equal(
    csv.trimEnd().split('\r\n').length,
    statement.total_rows + 1,
  );

  // Conditional read: the ETag round-trips to a 304.
  const etag = csvRes.headers.get('etag');
  assert.ok(etag);
  const cached = await fetch(
    `${base}/api/users/${BUYER}/statement?format=csv`,
    { headers: { 'if-none-match': etag } },
  );
  assert.equal(cached.status, 304);

  // HEAD carries the headers and no body.
  const head = await fetch(
    `${base}/api/users/${BUYER}/statement?format=csv`,
    { method: 'HEAD' },
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('statement route refuses bad input and bad negotiation', async (t) => {
  const base = await startApp(t);
  const cases = [
    [`/api/users/${BUYER}/statement?format=xlsx`, 400, 'format'],
    [`/api/users/${BUYER}/statement?role=judge`, 400, 'role'],
    [`/api/users/${BUYER}/statement?created_from=-1`, 400, 'created_from'],
    [`/api/users/${BUYER}/statement?created_from=9&created_to=1`, 400, 'created_from'],
    [`/api/users/${BUYER}/statement?limit=5`, 400, 'limit'],
    ['/api/users/0x0000000000000000000000000000000000000000/statement', 400, 'address'],
    ['/api/users/not-an-address/statement', 400, 'address'],
  ];
  for (const [path, status, param] of cases) {
    const res = await fetch(base + path);
    assert.equal(res.status, status, path);
    assert.equal((await res.json()).error.param, param, path);
  }
  // CSV refused by Accept is a 406; JSON refused is fine for CSV.
  const refused = await fetch(
    `${base}/api/users/${BUYER}/statement?format=csv`,
    { headers: { accept: 'application/json, text/csv;q=0' } },
  );
  assert.equal(refused.status, 406);
  const csvOnly = await fetch(
    `${base}/api/users/${BUYER}/statement?format=csv`,
    { headers: { accept: 'text/csv, application/json;q=0' } },
  );
  assert.equal(csvOnly.status, 200);
  const jsonRefused = await fetch(
    `${base}/api/users/${BUYER}/statement`,
    { headers: { accept: 'text/csv, application/json;q=0' } },
  );
  assert.equal(jsonRefused.status, 406);

  // The route is in the OpenAPI document and service info.
  const doc = await (await fetch(`${base}/api/openapi.json`)).json();
  assert.ok(doc.paths['/api/users/{address}/statement'].get);
  assert.ok(doc.components.schemas.Statement);
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.some((line) => line.includes('/statement')));
});
