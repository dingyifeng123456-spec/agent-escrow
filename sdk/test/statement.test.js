// Round 42: statement export -- buildStatement /
// statementToCsv offline, statement() against the on-chain
// ledger view, exportStatement() paging the per-user deals,
// and the CLI statement command.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildStatement,
  statementToCsv,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const GEN = 10n ** 18n;

function settledDeal() {
  return dealFixture(3, {
    title: '=HYPERLINK("x")',
    state: 'SETTLED',
    amount_wei: GEN.toString(),
    total_amount_wei: GEN.toString(),
    locked_amount_wei: '0',
    paid_out_amount_wei: GEN.toString(),
    active_milestone_index: -1,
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
  });
}

test('buildStatement splits paid, refunded and locked', () => {
  const open = dealFixture(4);
  const statement = buildStatement([open, settledDeal()], BUYER);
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
  assert.equal(statement.totals.buyer.milestone_count, 2);
  assert.equal(statement.totals.seller.milestone_count, 0);
  // Interface 27: a won budget range names the funded
  // top above the winning price in the buyer totals --
  // original plus excess is what was escrowed.
  const ranged = dealFixture(5, {
    state: 'OPEN',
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
  // Filters keep totals matching the kept rows; bad filters
  // are usage errors naming the field.
  const sellerOnly = buildStatement([open, settledDeal()], SELLER, {
    role: 'seller',
  });
  assert.equal(sellerOnly.total_rows, 2);
  assert.throws(
    () => buildStatement([], BUYER, { role: 'judge' }),
    (error) => error.code === 'bad_input' && error.param === 'role',
  );
  assert.throws(
    () => buildStatement([], BUYER, { createdFrom: 9, createdTo: 1 }),
    (error) => error.param === 'createdFrom',
  );
  assert.throws(
    () => buildStatement('nope', BUYER),
    (error) => error.param === 'deals',
  );
});

test('statementToCsv is spreadsheet-safe', () => {
  const csv = statementToCsv(buildStatement([settledDeal()], BUYER));
  assert.ok(csv.startsWith('\uFEFFdeal_id,deal_title,'));
  assert.ok(csv.includes('"\'=HYPERLINK(""x"")"'));
  assert.ok(csv.includes(',0.7,0.3,0,'));
  assert.ok(csv.endsWith('\r\n'));
  assert.throws(
    () => statementToCsv({ rows: 'nope' }),
    (error) => error.param === 'statement',
  );
});

function fakeClient(pages, statementPage) {
  const calls = [];
  const client = new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        calls.push(call);
        if (call.functionName === 'get_user_statement') {
          return JSON.stringify(statementPage);
        }
        const offset = Number(call.args[1]);
        const page = pages[Math.floor(offset / 100)] || [];
        return JSON.stringify(page);
      },
    },
  });
  return { client, calls };
}

test('exportStatement walks every user-deal page', async () => {
  const first = Array.from({ length: 100 }, (_, i) => dealFixture(100 + i));
  const second = [settledDeal()];
  const { client, calls } = fakeClient([first, second]);
  const statement = await client.exportStatement(BUYER);
  assert.equal(statement.total_rows, 101);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(
    (call) => call.functionName === 'get_deals_by_user_page',
  ));
  // A bad filter fails before any page is read.
  const before = calls.length;
  await assert.rejects(
    client.exportStatement(BUYER, { role: 'judge' }),
    (error) => error.param === 'role',
  );
  assert.equal(calls.length, before);
});

test('statement() validates the on-chain ledger shape', async () => {
  const good = {
    address: BUYER,
    total_rows: 1,
    offset: 0,
    limit: 50,
    rows: buildStatement([settledDeal()], BUYER).rows,
    totals: buildStatement([settledDeal()], BUYER).totals,
  };
  const { client } = fakeClient([], good);
  const page = await client.statement(BUYER);
  assert.equal(page.total_rows, 1);

  const broken = structuredClone(good);
  broken.rows[0].locked_wei = '1';
  const { client: badClient } = fakeClient([], broken);
  await assert.rejects(
    badClient.statement(BUYER),
    (error) => error.code === 'read_failed'
      && /does not add up/.test(error.message),
  );
});

test('cli statement prints csv, writes --out, refuses bad flags', async () => {
  const deals = [settledDeal()];
  const clientFactory = async () => ({
    exportStatement: async (address, options) => buildStatement(
      deals, address, options,
    ),
  });
  let out = '';
  let err = '';
  const io = {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory,
  };
  assert.equal(await run(
    ['statement', '--address', BUYER, '--format', 'csv'], io,
  ), 0);
  assert.ok(out.startsWith('\uFEFFdeal_id,'));
  assert.equal(err, '');

  const dir = mkdtempSync(join(tmpdir(), 'agent-escrow-statement-'));
  const file = join(dir, 'statement.csv');
  out = '';
  assert.equal(await run(
    ['statement', '--address', BUYER, '--format', 'csv',
      '--out', file], io,
  ), 0);
  const summary = JSON.parse(out);
  assert.equal(summary.written, file);
  assert.equal(summary.rows, 1);
  assert.ok(readFileSync(file, 'utf8').includes('paid_to_seller_gen'));

  out = ''; err = '';
  assert.equal(await run(
    ['statement', '--address', BUYER, '--format', 'xlsx'], io,
  ), 2);
  assert.equal(JSON.parse(err).param, 'format');

  out = ''; err = '';
  assert.equal(await run(['statement', '--help'], io), 0);
  assert.match(out, /--created-from/);
});
