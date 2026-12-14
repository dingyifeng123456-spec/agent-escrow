// Round-59 audit: buildStatement was the one offline
// builder that still threw raw TypeErrors on malformed
// deal views (a null milestone, a missing/non-string
// counterparty) and let non-string titles / wordy
// timestamps ride into rows its own CSV exporter then
// refused; a mistyped CLI flag at the end of the line
// reported "needs a value" instead of the unknown-option
// error (with suggestion) gh gives; and file paths in
// --*-file / --out errors were echoed untruncated, unlike
// every other caller-supplied name.

import assert from 'node:assert/strict';
import test from 'node:test';

import { buildStatement } from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x' + '2'.repeat(40);
const SELLER = '0x' + '1'.repeat(40);
const badInput = (error) => error.code === 'bad_input';

function deal(overrides = {}) {
  return {
    deal_id: 1, title: 'x', buyer: BUYER, seller: SELLER,
    seller_assigned: true, state: 'FUNDED',
    created_at: 1_700_000_000,
    milestones: [{
      index: 0, title: 'm', state: 'FUNDED',
      amount_wei: '100', original_amount_wei: '100',
      partial_released_wei: '0', seller_percent: 0,
    }],
    ...overrides,
  };
}

test('buildStatement refuses malformed rows as bad_input', () => {
  for (const bad of [
    deal({ milestones: [null] }),
    deal({ seller: undefined }),
    deal({ seller: 42 }),
    deal({ title: 42 }),
    deal({ created_at: 'soon' }),
    deal({ milestones: [{ index: 0, state: 'FUNDED',
      amount_wei: '1', closed_at: 'later' }] }),
    deal({ milestones: [{ index: 0, state: 'SETTLED',
      amount_wei: '1', seller_percent: 50,
      overall_seller_percent: 150 }] }),
  ]) {
    assert.throws(() => buildStatement([bad], BUYER), badInput);
  }
  // The seller-side mirror: buyer missing under a seller role.
  assert.throws(
    () => buildStatement(
      [deal({ buyer: undefined, seller: BUYER })], BUYER),
    badInput,
  );
  // Well-formed rows still build, index defaulting to position.
  const statement = buildStatement([deal({
    milestones: [{ state: 'FUNDED', amount_wei: '5' }],
  })], BUYER);
  assert.equal(statement.rows[0].milestone_index, 0);
  assert.equal(statement.rows[0].counterparty, SELLER);
});

test('mistyped trailing flag reports the unknown option', async () => {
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
  const typo = await attempt(['stats', '--yesx']);
  assert.equal(typo.code, 2);
  assert.match(typo.payload.message, /--yesx is not an option/);
  assert.equal(typo.payload.suggestion, 'yes');

  const beforeFlag = await attempt(
    ['deal', '--deal-idd', '--compact']);
  assert.match(beforeFlag.payload.message,
    /--deal-idd is not an option/);
  assert.equal(beforeFlag.payload.suggestion, 'deal-id');

  // A known flag still reports its missing value.
  const known = await attempt(['deal', '--deal-id']);
  assert.match(known.payload.message, /--deal-id needs a value/);
  const global = await attempt(['stats', '--contract']);
  assert.match(global.payload.message, /--contract needs a value/);
});

test('file paths in errors are truncated like other names', async () => {
  const longPath = `/tmp/${'a'.repeat(5000)}.txt`;
  let stderr = '';
  const code = await run(
    ['create', '--seller', SELLER, '--title', 'T',
      '--criteria-file', longPath, '--amount-gen', '0.1'],
    {
      env: {},
      stdout: () => {},
      stderr: (text) => { stderr += text; },
      clientFactory: () => {
        throw new Error('client must not be built');
      },
    },
  );
  assert.equal(code, 2);
  const payload = JSON.parse(stderr);
  assert.ok(payload.message.length < 200, payload.message);
  assert.ok(!payload.message.includes('a'.repeat(100)));
});
