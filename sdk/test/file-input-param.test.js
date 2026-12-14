import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgentEscrowClient } from '../src/index.js';
import { run } from '../src/cli.js';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const SELLER = '0x1111111111111111111111111111111111111111';

async function capture(argv) {
  let out = '';
  let err = '';
  const code = await run(argv, {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  });
  return { code, out, err };
}

test('validation errors carry a structured param', () => {
  const client = new AgentEscrowClient({ contractAddress: CONTRACT });
  assert.throws(
    () => client.planWrite('createDeal', {
      seller: 'not-an-address',
      title: 'T',
      criteria: 'C',
      amountGen: '0.1',
    }),
    (error) => {
      assert.equal(error.code, 'bad_address');
      assert.equal(error.param, 'seller');
      return true;
    },
  );
});

test('long text and milestones read from files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-escrow-'));
  const criteriaPath = join(dir, 'criteria.txt');
  writeFileSync(criteriaPath, 'Ship the page.\n');
  const milestonesPath = join(dir, 'milestones.json');
  writeFileSync(milestonesPath, JSON.stringify([
    { title: 'Draft', criteria: 'Draft criteria', amountGen: '0.05' },
  ]));

  const created = await capture([
    'create', '--seller', SELLER, '--title', 'T',
    '--criteria-file', criteriaPath,
    '--amount-gen', '0.1', '--dry-run',
  ]);
  assert.equal(created.code, 0, created.err);
  assert.match(created.out, /Ship the page\./);

  const staged = await capture([
    'create-milestones', '--seller', SELLER, '--title', 'T',
    '--criteria-file', criteriaPath,
    '--milestones-file', milestonesPath,
    '--dry-run',
  ]);
  assert.equal(staged.code, 0, staged.err);
  assert.match(staged.out, /Draft/);

  // Inline and file spellings together are refused, with param.
  const both = await capture([
    'create', '--seller', SELLER, '--title', 'T',
    '--criteria', 'C', '--criteria-file', criteriaPath,
    '--amount-gen', '0.1', '--dry-run',
  ]);
  assert.equal(both.code, 2);
  assert.equal(JSON.parse(both.err).param, 'criteria');

  // A missing file names the flag, not a stack trace.
  const missing = await capture([
    'create', '--seller', SELLER, '--title', 'T',
    '--criteria-file', join(dir, 'nope.txt'),
    '--amount-gen', '0.1', '--dry-run',
  ]);
  assert.equal(missing.code, 2);
  assert.equal(JSON.parse(missing.err).param, 'criteria-file');

  // Malformed milestones JSON reports the error position.
  const bad = await capture([
    'create-milestones', '--seller', SELLER, '--title', 'T',
    '--criteria', 'C', '--milestones', '[{"title":}]', '--dry-run',
  ]);
  assert.equal(bad.code, 2);
  const payload = JSON.parse(bad.err);
  assert.equal(payload.param, 'milestones');
  assert.match(payload.message, /character \d+|unexpected token/);
});

test('text files strip a leading UTF-8 BOM', async () => {
  // Windows editors write a BOM by default: it is an encoding
  // marker, not content. Left in, it breaks milestones JSON
  // parsing and rides into stored criteria as a format
  // control the contract rejects.
  const dir = mkdtempSync(join(tmpdir(), 'agent-escrow-'));
  const criteriaPath = join(dir, 'criteria.txt');
  writeFileSync(criteriaPath, '\uFEFFShip the page.\n');
  const milestonesPath = join(dir, 'milestones.json');
  writeFileSync(milestonesPath, '\uFEFF' + JSON.stringify([
    { title: 'Draft', criteria: 'Draft criteria', amountGen: '0.05' },
  ]));

  const created = await capture([
    'create', '--seller', SELLER, '--title', 'T',
    '--criteria-file', criteriaPath,
    '--amount-gen', '0.1', '--dry-run',
  ]);
  assert.equal(created.code, 0, created.err);
  assert.match(created.out, /Ship the page\./);
  assert.ok(!created.out.includes('\uFEFF'), 'BOM must not reach the plan');

  const staged = await capture([
    'create-milestones', '--seller', SELLER, '--title', 'T',
    '--criteria-file', criteriaPath,
    '--milestones-file', milestonesPath,
    '--dry-run',
  ]);
  assert.equal(staged.code, 0, staged.err);
  assert.match(staged.out, /Draft/);
  assert.ok(!staged.out.includes('\uFEFF'), 'BOM must not reach the plan');
});
