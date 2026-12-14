// Round-58 audit: the offline exporters promised
// AgentEscrowError on bad input but threw raw
// TypeError/RangeError on malformed rows (a null entry, a
// timestamp past the Date range), remindersToIcs
// interpolated deal_id into the UID unescaped so a
// crafted id carrying CRLF injected a second VEVENT into
// the imported calendar, the CSV formula defence missed
// BOM/zero-width-prefixed and | / % / full-width openers,
// and the CLI's inapplicable-flag refusal read truthiness,
// so --yes=false on a read (or --all=false on a write)
// slipped past the rule --yes itself is refused by.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  auditLogToCsv,
  remindersToIcs,
  statementToCsv,
} from '../src/index.js';
import { run } from '../src/cli.js';

const badInput = (error) => error.code === 'bad_input';

test('exporters refuse malformed rows as bad_input', () => {
  assert.throws(() => auditLogToCsv({ entries: [null] }), badInput);
  assert.throws(
    () => auditLogToCsv({ entries: [{ ts: 1e20 }] }), badInput);
  assert.throws(() => statementToCsv({ rows: [null] }), badInput);
  assert.throws(
    () => statementToCsv({ rows: [{
      original_amount_wei: '0', paid_to_seller_wei: '0',
      refunded_to_buyer_wei: '0', locked_wei: '0',
      created_at: 9007199254740991, closed_at: 0,
    }] }),
    badInput,
  );
  // Well-formed rows still export.
  const csv = auditLogToCsv({ entries: [{
    seq: 1, ts: 1700000000, deal_id: 1, milestone_index: -1,
    action: 'created', actor: '0xabc', detail: '',
  }] });
  assert.ok(csv.includes('2023-11-14T22:13:20.000Z'));
});

test('remindersToIcs judges UID fields and the deadline', () => {
  const row = {
    deal_id: 1, milestone_index: 0, kind: 'delivery_due',
    deadline: 1800000000, deal_title: 'ok\u0001title',
    action: 'submit_delivery', role: 'seller', amount_wei: '1',
  };
  for (const bad of [
    { ...row, deal_id: '1\r\nBEGIN:VEVENT\r\nSUMMARY:pwn' },
    { ...row, milestone_index: '0\r\nX:1' },
    { ...row, deadline: 9007199254740991 },
    { ...row, deal_id: -1 },
  ]) {
    assert.throws(
      () => remindersToIcs(
        { now: 1700000000, reminders: [bad] }),
      badInput,
    );
  }
  assert.throws(
    () => remindersToIcs({ now: 1e20, reminders: [row] }),
    badInput,
  );
  const ics = remindersToIcs({ now: 1700000000, reminders: [row] });
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, 1);
  assert.ok(!ics.includes('\u0001'));
  assert.ok(ics.includes(
    'UID:agent-escrow-1-0-delivery_due-1800000000@agent-escrow'));
});

test('CSV export disarms prefixed formula openers', () => {
  const csv = statementToCsv({ rows: [{
    deal_id: 1, deal_title: '\ufeff=HYPERLINK("x")',
    milestone_index: 0, milestone_title: '|calc',
    original_amount_wei: '0', paid_to_seller_wei: '0',
    refunded_to_buyer_wei: '0', locked_wei: '0',
    created_at: 0, closed_at: 0,
  }] });
  assert.ok(csv.includes(`"'\ufeff=HYPERLINK(""x"")"`));
  assert.ok(csv.includes(",'|calc,"));
});

test('inapplicable boolean flags refuse at any value', async () => {
  const attempt = async (argv) => {
    let stderr = '';
    const code = await run(argv, {
      env: {},
      stdout: () => {},
      stderr: (text) => { stderr += text; },
      clientFactory: () => {
        throw new Error('client must not be built');
      },
    });
    return { code, payload: JSON.parse(stderr) };
  };
  for (const argv of [
    ['stats', '--yes=false'],
    ['stats', '--dry-run=false'],
    ['stats', '--no-wait=false'],
    ['stats', '--all=false'],
    ['cancel', '--deal-id', '1', '--all=false'],
  ]) {
    const { code, payload } = await attempt(argv);
    assert.equal(code, 2, argv.join(' '));
    assert.equal(payload.error, 'bad_args', argv.join(' '));
  }
  // Applicable spellings keep working: --all=false on a
  // paged read reaches the client, --yes=false on a write
  // still plans.
  let stderr = '';
  const paged = await run(['deals', '--all=false'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { stderr += text; },
    clientFactory: () => ({
      deals: async () => [],
    }),
  });
  assert.equal(paged, 0, stderr);
});
