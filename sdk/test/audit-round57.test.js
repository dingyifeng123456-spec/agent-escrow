// Round-57 audit: wei strings from a read layer were
// converted with BigInt before their length was judged
// (a 200k-digit amount_wei is malformed payload, not work
// proportional to its length), and caller-supplied names
// -- unknown field, method, network, CLI command/option --
// were echoed unbounded into error messages and `param`,
// so a huge key rode verbatim into the error JSON a caller
// logs. Both now bound before they convert or republish,
// with plausible typos passing through unchanged.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildBatchActions,
  buildBids,
  buildStatement,
  resolveNetwork,
} from '../src/index.js';
import { parseArgs, run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

const BUYER = '0x2222222222222222222222222222222222222222';
const HUGE_WEI = '9'.repeat(200_000);

test('deal reads refuse a huge wei string by length', async () => {
  const deal = dealFixture(1, {
    amount_wei: HUGE_WEI,
    total_amount_wei: HUGE_WEI,
  });
  const client = new AgentEscrowClient({
    readClient: { readContract: async () => JSON.stringify(deal) },
  });
  await assert.rejects(client.deal(1), (error) => {
    assert.equal(error.code, 'read_failed');
    assert.equal(error.retryable, false);
    return true;
  });
});

test('claimable refuses a huge wei string by length', async () => {
  const client = new AgentEscrowClient({
    readClient: { readContract: async () => HUGE_WEI },
  });
  await assert.rejects(client.claimable(BUYER), (error) => {
    assert.equal(error.code, 'read_failed');
    return true;
  });
  const ok = new AgentEscrowClient({
    readClient: { readContract: async () => '1500000000000000000' },
  });
  assert.equal(await ok.claimable(BUYER), 1500000000000000000n);
});

test('offline builders bound wei strings before BigInt', () => {
  const deal = dealFixture(1, {
    buyer: BUYER,
    milestones: [{
      index: 0, title: 'Only', amount_wei: HUGE_WEI, state: 'OPEN',
    }],
  });
  assert.throws(
    () => buildStatement([deal], BUYER),
    (error) => error.code === 'bad_input',
  );
  assert.throws(
    () => buildBids({
      ...dealFixture(1),
      budget_min_wei: HUGE_WEI,
      budget_max_wei: HUGE_WEI,
      bids: [],
    }),
    (error) => error.code === 'bad_input',
  );
  // Batch grouping treats a huge amount as malformed (0),
  // never as a hundred-thousand-digit total.
  const grouped = buildBatchActions([{
    deal_id: 1, title: 'Deal 1', buyer: BUYER,
    seller: '0x0000000000000000000000000000000000000000',
    seller_assigned: false, seller_accepted: false,
    state: 'LISTED', paused: false,
    listing_deadline: 1_800_000_000 + 86400,
    accept_deadline: 0, pause_deadline: 0,
    delivery_window_seconds: 7 * 86400,
    milestones: [{
      index: 0, title: 'Part 1', state: 'PENDING',
      amount_wei: HUGE_WEI, delivery_version: 0,
      activated_at: 1_800_000_000 - 86400,
      first_activated_at: 1_800_000_000 - 86400,
      review_deadline: 0, judge_deadline: 0,
    }],
  }], BUYER, { nowSeconds: 1_800_000_000 });
  const cancel = grouped.groups.find((g) => g.action === 'cancel');
  assert.equal(cancel.total_amount_wei, '0');
});

test('unknown field echo is bounded in message and param', () => {
  const client = new AgentEscrowClient({
    readClient: { readContract: async () => '{}' },
  });
  const key = 'x'.repeat(5000);
  assert.throws(
    () => client.planWrite('createDeal', { [key]: 1 }),
    (error) => {
      assert.equal(error.code, 'bad_input');
      assert.ok(error.message.length < 400, error.message.length);
      assert.ok(error.param.length <= 64, error.param.length);
      assert.ok(error.param.endsWith('...'));
      return true;
    },
  );
  // A plausible typo still names itself exactly, with its
  // suggestion, in both message and param.
  assert.throws(
    () => client.planWrite('createDeal', { amoutGen: '0.1' }),
    (error) => {
      assert.equal(error.param, 'amoutGen');
      assert.match(error.message, /unknown field "amoutGen"/);
      return true;
    },
  );
});

test('unknown method and network echoes are bounded', () => {
  const client = new AgentEscrowClient({
    readClient: { readContract: async () => '{}' },
  });
  const name = `bad\nname${'y'.repeat(5000)}`;
  assert.throws(
    () => client.planWrite(name, {}),
    (error) => {
      assert.equal(error.code, 'bad_method');
      assert.ok(error.message.length < 200, error.message.length);
      assert.ok(!error.message.includes('\n'));
      return true;
    },
  );
  assert.throws(
    () => resolveNetwork(name),
    (error) => {
      assert.equal(error.code, 'bad_network');
      assert.ok(error.message.length < 200, error.message.length);
      assert.ok(!error.message.includes('\n'));
      return true;
    },
  );
  assert.throws(
    () => resolveNetwork('clark'),
    (error) => {
      assert.match(error.message, /unknown network "clark"/);
      assert.equal(error.suggestion, 'clarke');
      return true;
    },
  );
});

test('CLI usage errors bound the echoed token', async () => {
  const token = 'z'.repeat(5000);
  assert.throws(
    () => parseArgs(['stats', token]),
    (error) => {
      assert.equal(error.code, 'bad_args');
      assert.ok(error.message.length < 200, error.message.length);
      return true;
    },
  );
  assert.throws(
    () => parseArgs(['stats', `--${token}`, '--x']),
    (error) => error.message.length < 200,
  );
  let stderr = '';
  const code = await run([token], {
    env: {},
    stdout: () => {},
    stderr: (text) => { stderr += text; },
  });
  assert.equal(code, 2);
  const payload = JSON.parse(stderr);
  assert.equal(payload.error, 'bad_args');
  assert.ok(payload.message.length < 200, payload.message.length);
  // A plausible mistyped command still suggests its fix.
  stderr = '';
  await run(['stat'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { stderr += text; },
  });
  assert.equal(JSON.parse(stderr).suggestion, 'stats');
});
