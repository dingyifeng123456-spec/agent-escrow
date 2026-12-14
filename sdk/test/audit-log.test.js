// Round 47: deal audit trail export -- buildAuditLog /
// auditLogToCsv offline, dealActivity() against the
// on-chain view, exportAuditLog() deriving the same trail
// from the activity log, and the CLI audit-log command.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AgentEscrowClient,
  buildAuditLog,
  auditLogToCsv,
  AUDIT_LOG_CSV_COLUMNS,
  capabilitiesFromStats,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';

function entry(seq, dealId, action, detail = '') {
  return {
    seq, ts: 1_700_000_000 + seq, deal_id: dealId,
    milestone_index: 0, action, actor: BUYER, detail,
  };
}

function trailLog() {
  return [
    entry(0, 7, 'deal_created', 'milestones=1'),
    entry(1, 8, 'deal_created', 'milestones=1'),
    entry(2, 7, 'delivery_submitted', 'https://example.com'),
    entry(3, -1, 'seller_followed', `seller=${SELLER}`),
    entry(4, 7, 'delivery_accepted', 'seller_percent=100'),
  ];
}

test('buildAuditLog scopes and orders one deal trail', () => {
  const log = buildAuditLog([...trailLog()].reverse(), 7);
  assert.equal(log.deal_id, 7);
  assert.equal(log.total, 3);
  assert.equal(log.complete, true);
  assert.equal(log.first_seq, 0);
  assert.equal(log.last_seq, 4);
  assert.deepEqual(
    log.entries.map((row) => row.action),
    ['deal_created', 'delivery_submitted', 'delivery_accepted'],
  );
  // A repeated seq keeps its first copy; malformed rows drop.
  const poisoned = buildAuditLog([
    ...trailLog(),
    entry(4, 7, 'delivery_accepted', 'duplicate'),
    { seq: 'x', deal_id: 7, action: 'deal_created' },
  ], 7, { complete: false });
  assert.equal(poisoned.total, 3);
  assert.equal(poisoned.complete, false);
  assert.equal(poisoned.entries[2].detail, 'seller_percent=100');
  const empty = buildAuditLog(trailLog(), 99);
  assert.equal(empty.total, 0);
  assert.equal(empty.first_seq, null);
  assert.equal(empty.last_seq, null);
  assert.throws(
    () => buildAuditLog('nope', 7),
    (error) => error.param === 'activity',
  );
  assert.throws(
    () => buildAuditLog([], 7, { complete: 'yes' }),
    (error) => error.param === 'complete',
  );
  assert.throws(
    () => buildAuditLog([], -1),
    (error) => error.code === 'bad_id',
  );
});

test('auditLogToCsv is spreadsheet-safe with ISO dates', () => {
  const log = buildAuditLog([
    entry(0, 7, 'deal_created', '=HYPERLINK("x")'),
    entry(1, 7, 'delivery_disputed', 'missing, "quoted" part'),
  ], 7);
  const csv = auditLogToCsv(log);
  assert.ok(csv.startsWith('\uFEFF'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines[0].slice(1), AUDIT_LOG_CSV_COLUMNS.join(','));
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes("'=HYPERLINK"));
  assert.ok(lines[2].includes('"missing, ""quoted"" part"'));
  assert.ok(lines[1].includes('2023-11-14T22:13:20.000Z'));
  assert.throws(
    () => auditLogToCsv({}),
    (error) => error.param === 'auditLog',
  );
});

test('dealActivity() validates the on-chain shape', async () => {
  const good = {
    deal_id: 7, total: 3, offset: 0, limit: 50, complete: true,
    entries: buildAuditLog(trailLog(), 7).entries,
  };
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_deal_activity');
        assert.deepEqual(call.args.map(Number), [7, 0, 50]);
        return JSON.stringify(payload);
      },
    },
  });
  const page = await fake(good).dealActivity(7);
  assert.equal(page.total, 3);
  assert.equal(page.entries[0].action, 'deal_created');
  for (const mutate of [
    (p) => { p.entries[1].deal_id = 8; },
    (p) => { p.entries.reverse(); },
    (p) => { p.total = 1; },
    (p) => { p.complete = false; },
    (p) => { p.entries[0].actor = 'nope'; },
  ]) {
    const broken = structuredClone(good);
    mutate(broken);
    await assert.rejects(
      fake(broken).dealActivity(7),
      (error) => error.code === 'read_failed',
    );
  }
  // Capability gate: interface 11 carries the trail, 10 does not.
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    capabilitiesFromStats({ interface_version: 11 })
      .features.dealAuditLog,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 10 })
      .features.dealAuditLog,
    false,
  );
});

test('exportAuditLog derives the trail from the activity log',
  async () => {
    const log = trailLog();
    const client = new AgentEscrowClient({
      readClient: {
        async readContract(call) {
          assert.equal(call.functionName, 'get_activity_page');
          const [offset, limit] = call.args.map(Number);
          return JSON.stringify(
            [...log].reverse().slice(offset, offset + limit),
          );
        },
      },
    });
    const audit = await client.exportAuditLog(7);
    assert.equal(audit.total, 3);
    assert.equal(audit.first_seq, 0);
    assert.equal(audit.last_seq, 4);
  });

test('cli audit-log json, csv, out and bad input', async (t) => {
  const clientFactory = async () => ({
    exportAuditLog: async (dealId) => buildAuditLog(
      trailLog(), Number(dealId),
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
  assert.equal(await run(['audit-log', '--deal-id', '7'], io), 0);
  const body = JSON.parse(out);
  assert.equal(body.deal_id, 7);
  assert.equal(body.total, 3);

  out = '';
  assert.equal(
    await run(
      ['audit-log', '--deal-id', '7', '--format', 'csv'], io,
    ),
    0,
  );
  assert.ok(out.startsWith('\uFEFFseq,ts,ts_iso,'));
  assert.ok(out.includes('delivery_accepted'));

  const dir = mkdtempSync(join(tmpdir(), 'audit-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trail.csv');
  out = '';
  assert.equal(
    await run(
      ['audit-log', '--deal-id', '7', '--format', 'csv',
        '--out', path],
      io,
    ),
    0,
  );
  const summary = JSON.parse(out);
  assert.equal(summary.entries, 3);
  assert.equal(summary.written, path);
  assert.ok(readFileSync(path, 'utf8').includes('deal_created'));

  out = ''; err = '';
  assert.equal(
    await run(
      ['audit-log', '--deal-id', '7', '--format', 'xml'], io,
    ),
    2,
  );
  assert.match(err, /--format must be json or csv/);
  out = ''; err = '';
  assert.equal(await run(['audit-log'], io), 2);
  assert.match(err, /deal-id/);
});
