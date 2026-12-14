import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  LIMITS,
  WRITE_METHODS,
} from '../src/index.js';
import { HELP, commandHelp, run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const SELLER = '0x1111111111111111111111111111111111111111';
const HASH = `0x${'ab'.repeat(32)}`;

function fakeClient(dealView) {
  const calls = { reads: [], writes: [] };
  const readClient = {
    async readContract(call) {
      calls.reads.push(call);
      if (call.functionName === 'get_deal') {
        return JSON.stringify(dealView);
      }
      return '{}';
    },
    async waitForTransactionReceipt() {
      return {
        status: 7,
        statusName: 'FINALIZED',
        resultName: 'MAJORITY_AGREE',
        txExecutionResult: 1,
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      };
    },
  };
  const writeClient = {
    async estimateTransactionFeesForWrite() {
      return { distribution: 'd', messageAllocations: [], feeValue: 7n };
    },
    async estimateTransactionFees() {
      return { distribution: 'g', feeValue: 3n };
    },
    async writeContract(call) {
      calls.writes.push(call);
      return HASH;
    },
  };
  const client = new AgentEscrowClient({
    contractAddress: CONTRACT,
    account: { address: SELLER },
    readClient,
    writeClient,
  });
  return { client, calls };
}

test('extendReviewDeadline plans the exact contract call', () => {
  const { client } = fakeClient();
  assert.ok(WRITE_METHODS.includes('extendReviewDeadline'));
  assert.deepEqual(LIMITS.reviewExtensionWindow, [3600, 2_592_000]);
  assert.ok(Object.isFrozen(LIMITS.reviewExtensionWindow));

  const plan = client.planWrite('extendReviewDeadline', {
    dealId: 3,
    milestoneIndex: 1,
    extension: '1d',
  });
  assert.equal(plan.functionName, 'extend_review_deadline');
  assert.deepEqual(plan.args, ['3', '1', '86400']);
  assert.deepEqual(plan.argTypes, ['bigint', 'bigint', 'bigint']);
  assert.equal(plan.valueWei, '0');
  client.checkPlan(plan);

  // Milestone index defaults to 0 and extensionSeconds is the
  // other spelling, as on extendDeliveryDeadline.
  assert.deepEqual(
    client.planWrite('extendReviewDeadline', {
      dealId: 3, extensionSeconds: 3600,
    }).args,
    ['3', '0', '3600'],
  );
  // The 30-day argument ceiling itself is allowed; the
  // cumulative cap is state-dependent and stays on chain.
  assert.deepEqual(
    client.planWrite('extendReviewDeadline', {
      dealId: 3, extension: '30d',
    }).args,
    ['3', '0', '2592000'],
  );
});

test('extendReviewDeadline inputs fail closed before signing', () => {
  const { client } = fakeClient();
  const plan = (input) => () => client.planWrite(
    'extendReviewDeadline',
    { dealId: 3, ...input },
  );
  // Below the 1-hour floor and past the 30-day argument
  // ceiling both revert on chain, so both refuse here -- the
  // delivery extension's 90-day ceiling must not leak across.
  for (const extension of ['59m', 3599, '31d', '90d', 0, -3600]) {
    assert.throws(
      plan({ extension }),
      (error) => error.code === 'bad_window'
        && (/between 3600 and 2592000/.test(error.message)
          || /whole number of seconds/.test(error.message)),
      String(extension),
    );
  }
  assert.throws(plan({}), /exactly one of extension/);
  assert.throws(
    plan({ extension: '1d', extensionSeconds: 86400 }),
    /exactly one of extension/,
  );
  assert.throws(plan({ extension: null }), AgentEscrowError);
  assert.throws(
    plan({ extension: '1d', amountGen: '0.1' }),
    /unknown field/,
  );
  // The delivery extension keeps its own wider range.
  assert.deepEqual(
    client.planWrite('extendDeliveryDeadline', {
      dealId: 3, extension: '90d',
    }).args,
    ['3', '0', '7776000'],
  );
});

test('checkPlan re-validates tampered extendReviewDeadline plans', () => {
  const { client } = fakeClient();
  const plan = client.planWrite('extendReviewDeadline', {
    dealId: 3, extension: '1d',
  });
  client.checkPlan(plan);
  const withArg = (value) => ({
    ...plan,
    args: plan.args.map((arg, i) => (i === 2 ? value : arg)),
  });
  for (const value of ['0', '3599', '2592001', '7776000']) {
    assert.throws(
      () => client.checkPlan(withArg(value)),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_plan'
        && /1 hour to 30 day/.test(error.message),
      value,
    );
  }
  client.checkPlan(withArg('2592000'));
});

test('extendReviewDeadline sends the planned call', async () => {
  const { client, calls } = fakeClient();
  await client.extendReviewDeadline({ dealId: 3, extension: '12h' });
  assert.equal(calls.writes.at(-1).functionName, 'extend_review_deadline');
  assert.deepEqual(calls.writes.at(-1).args, [3n, 0n, 43200n]);
  assert.equal(calls.writes.at(-1).value, 0n);
});

test('deal views carry locked and paid-out amounts untouched', async () => {
  // 0.6 GEN still locked of 1 GEN funded: decimal strings
  // must survive the read exactly, never as JSON numbers.
  const view = dealFixture(3, {
    amount_wei: '1000000000000000000',
    total_amount_wei: '1000000000000000000',
    locked_amount_wei: '600000000000000000',
    paid_out_amount_wei: '400000000000000000',
    milestones: [{
      index: 0,
      title: 'Only milestone',
      amount_wei: '600000000000000000',
      state: 'DELIVERED',
      review_extension_count: 1,
      review_extended_seconds: 86400,
    }],
  });
  const { client, calls } = fakeClient(view);
  const deal = await client.deal(3);
  assert.equal(calls.reads.at(-1).functionName, 'get_deal');
  assert.equal(deal.locked_amount_wei, '600000000000000000');
  assert.equal(deal.paid_out_amount_wei, '400000000000000000');
  assert.equal(
    BigInt(deal.locked_amount_wei) + BigInt(deal.paid_out_amount_wei),
    BigInt(deal.total_amount_wei),
  );
  assert.equal(deal.milestones[0].review_extension_count, 1);
  assert.equal(deal.milestones[0].review_extended_seconds, 86400);
});

async function runCli(argv) {
  let out = '';
  let err = '';
  const code = await run(argv, {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory: async () => {
      throw new Error('plan-only path must not build a client');
    },
  });
  return { code, out, err };
}

test('CLI extend-review prints a plan and sends nothing', async () => {
  const { code, out, err } = await runCli([
    'extend-review', '--deal-id', '3', '--milestone-index', '1',
    '--extension', '1d',
  ]);
  assert.equal(code, 0);
  assert.equal(err, '');
  const parsed = JSON.parse(out);
  assert.equal(parsed.sent, false);
  assert.equal(parsed.plan.method, 'extendReviewDeadline');
  assert.equal(parsed.plan.functionName, 'extend_review_deadline');
  assert.deepEqual(parsed.plan.args, ['3', '1', '86400']);
  assert.equal(parsed.plan.valueWei, '0');

  // Usage errors, not plans: past the 30-day ceiling, and no
  // extension at all.
  const tooLong = await runCli([
    'extend-review', '--deal-id', '3', '--extension', '31d',
  ]);
  assert.equal(tooLong.code, 2);
  assert.equal(JSON.parse(tooLong.err).error, 'bad_window');
  const missing = await runCli(['extend-review', '--deal-id', '3']);
  assert.equal(missing.code, 2);
  assert.match(JSON.parse(missing.err).message, /--extension is required/);

  // A mistyped command suggests the new one.
  const typo = await runCli([
    'extend-reveiw', '--deal-id', '3', '--extension', '1d',
  ]);
  assert.equal(typo.code, 2);
  assert.equal(JSON.parse(typo.err).suggestion, 'extend-review');
});

test('help and types cover the interface v4 surface', () => {
  assert.ok(HELP.includes('extend-review'), 'top-level help lists it');
  assert.match(
    commandHelp('extend-review'),
    /^agent-escrow extend-review — Seller extends/,
  );
  assert.match(
    commandHelp('extend-review'),
    /--extension DUR\s+required\./,
  );

  const types = readFileSync(
    new URL('../src/index.d.ts', import.meta.url),
    'utf8',
  );
  for (const name of [
    'type ExtendReviewDeadlineInput',
    'extendReviewDeadline: ExtendReviewDeadlineInput',
    'extendReviewDeadline(',
    'reviewExtensionWindow',
    'locked_amount_wei',
    'paid_out_amount_wei',
    'review_extension_count',
    'review_extended_seconds',
    'interface_version 31',
  ]) {
    assert.ok(types.includes(name), `index.d.ts mentions ${name}`);
  }
});
