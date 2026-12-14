import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  LIMITS,
  WRITE_METHODS,
  genToWei,
  toChecksumAddress,
} from '../src/index.js';
import { HELP, commandHelp, run } from '../src/cli.js';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const SELLER = '0x1111111111111111111111111111111111111111';
const BUYER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const HASH = `0x${'ab'.repeat(32)}`;

function fakeClient(options = {}) {
  // hasOwn, not a destructuring default: a test passing
  // claimableRaw: undefined means the transport returned
  // undefined, not "use the default".
  const claimableRaw = Object.hasOwn(options, 'claimableRaw')
    ? options.claimableRaw
    : '0';
  const calls = { reads: [], writes: [] };
  const readClient = {
    async readContract(call) {
      calls.reads.push(call);
      if (call.functionName === 'get_claimable') return claimableRaw;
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
    account: { address: BUYER },
    readClient,
    writeClient,
  });
  return { client, calls };
}

function badChecksum(address) {
  const checksummed = toChecksumAddress(address);
  const at = checksummed.search(/[A-F]/);
  return checksummed.slice(0, at)
    + checksummed[at].toLowerCase()
    + checksummed.slice(at + 1);
}

test('interface v3 write plans carry the exact contract calls', () => {
  const { client } = fakeClient();
  for (const method of [
    'releasePartial', 'replyToDisputeResponse', 'withdrawPayments',
  ]) {
    assert.ok(WRITE_METHODS.includes(method), method);
  }

  const partial = client.planWrite('releasePartial', {
    dealId: 3,
    milestoneIndex: 1,
    sellerPercent: 40,
    expectedDeliveryVersion: 2,
  });
  assert.equal(partial.functionName, 'release_partial');
  assert.deepEqual(partial.args, ['3', '1', '40', '2']);
  assert.deepEqual(
    partial.argTypes,
    ['bigint', 'bigint', 'bigint', 'bigint'],
  );
  assert.equal(partial.valueWei, '0');
  client.checkPlan(partial);
  // Milestone index defaults to 0, as on the other milestone writes.
  assert.deepEqual(
    client.planWrite('releasePartial', {
      dealId: 3, sellerPercent: 1, expectedDeliveryVersion: 1,
    }).args,
    ['3', '0', '1', '1'],
  );
  assert.deepEqual(
    client.planWrite('releasePartial', {
      dealId: 3, sellerPercent: 99, expectedDeliveryVersion: 1,
    }).args,
    ['3', '0', '99', '1'],
  );

  const reply = client.planWrite('replyToDisputeResponse', {
    dealId: 3,
    reply: 'The waiver was for the draft, not the final.',
  });
  assert.equal(reply.functionName, 'reply_to_dispute_response');
  assert.deepEqual(reply.args, [
    '3', '0', 'The waiver was for the draft, not the final.',
  ]);
  assert.deepEqual(reply.argTypes, ['bigint', 'bigint', 'string']);
  assert.equal(reply.valueWei, '0');
  client.checkPlan(reply);

  const withdraw = client.planWrite('withdrawPayments', { payee: SELLER });
  assert.equal(withdraw.functionName, 'withdraw_payments');
  assert.deepEqual(withdraw.args, [SELLER]);
  assert.deepEqual(withdraw.argTypes, ['string']);
  assert.equal(withdraw.valueWei, '0');
  client.checkPlan(withdraw);
});

test('interface v3 inputs fail closed before signing', () => {
  const { client } = fakeClient();
  const partial = (input) => () => client.planWrite('releasePartial', {
    dealId: 3, expectedDeliveryVersion: 1, ...input,
  });
  // 0 releases nothing and 100 is acceptDelivery; both revert
  // on chain, so both are refused while planning.
  for (const sellerPercent of [0, 100, 101, -1, 1.5, true, null, '']) {
    assert.throws(
      partial({ sellerPercent }),
      (error) => error.code === 'bad_percent',
      String(sellerPercent),
    );
  }
  assert.throws(partial({}), /sellerPercent/);
  assert.throws(
    () => client.planWrite('releasePartial', {
      dealId: 3, sellerPercent: 40,
    }),
    /expectedDeliveryVersion/,
  );
  assert.throws(
    partial({ sellerPercent: 40, amountGen: '0.1' }),
    /unknown field/,
  );

  const reply = (input) => () => client.planWrite(
    'replyToDisputeResponse',
    { dealId: 3, ...input },
  );
  for (const text of ['', '   ', '\u200B', 'x'.repeat(1001), 42]) {
    assert.throws(
      reply({ reply: text }),
      (error) => error.code === 'bad_text',
      String(text).slice(0, 20),
    );
  }
  assert.throws(reply({ reply: 'see \u202Ethis' }), /format control/);
  assert.throws(reply({}), /reply/);

  const withdraw = (input) => () => client.planWrite(
    'withdrawPayments',
    input,
  );
  for (const payee of [ZERO, '0x123', '', null, 42, badChecksum('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd')]) {
    assert.throws(
      withdraw({ payee }),
      (error) => error.code === 'bad_address',
      String(payee),
    );
  }
  assert.throws(withdraw({}), /payee/);
  assert.throws(
    withdraw({ payee: SELLER, amountWei: '1' }),
    /unknown field/,
  );
});

test('checkPlan re-validates tampered interface v3 plans', () => {
  const { client } = fakeClient();
  const badPlan = (plan, pattern) => assert.throws(
    () => client.checkPlan(plan),
    (error) => error instanceof AgentEscrowError
      && error.code === 'bad_plan'
      && pattern.test(error.message),
    JSON.stringify(plan.args),
  );
  const withArg = (plan, index, value) => ({
    ...plan,
    args: plan.args.map((arg, i) => (i === index ? value : arg)),
  });

  const partial = client.planWrite('releasePartial', {
    dealId: 3, sellerPercent: 40, expectedDeliveryVersion: 1,
  });
  client.checkPlan(partial);
  badPlan(withArg(partial, 2, '0'), /between 1 and 99/);
  badPlan(withArg(partial, 2, '100'), /between 1 and 99/);

  const reply = client.planWrite('replyToDisputeResponse', {
    dealId: 3, reply: 'as agreed',
  });
  client.checkPlan(reply);
  badPlan(withArg(reply, 2, '  '), /reply is required/);
  badPlan(withArg(reply, 2, 'x'.repeat(1001)), /at most 1000/);
  badPlan(withArg(reply, 2, ' as agreed '), /canonical/);

  const withdraw = client.planWrite('withdrawPayments', { payee: SELLER });
  client.checkPlan(withdraw);
  badPlan(withArg(withdraw, 0, ZERO), /zero address/);
  badPlan(withArg(withdraw, 0, '0x123'), /40 hex/);
  badPlan(withArg(withdraw, 0, badChecksum('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd')), /checksum/);

  // The duplicate-write fingerprint folds payee case, like the
  // seller argument on creation: the same withdrawal spelled
  // checksummed or lowercase is one plan, not two broadcasts.
  const checksummed = client.planWrite('withdrawPayments', {
    payee: toChecksumAddress(CONTRACT),
  });
  const lowercase = client.planWrite('withdrawPayments', {
    payee: CONTRACT.toLowerCase(),
  });
  assert.equal(
    client.planFingerprint(checksummed),
    client.planFingerprint(lowercase),
  );
});

test('claimable reads the decimal wei string without precision loss', async () => {
  const { client, calls } = fakeClient({
    claimableRaw: '1500000000000000001',
  });
  // 1.5 GEN + 1 wei: JSON.parse would round this to a number
  // and lose the wei, so the raw string must be what is read.
  assert.equal(await client.claimable(SELLER), genToWei('1.5') + 1n);
  assert.equal(calls.reads.at(-1).functionName, 'get_claimable');
  assert.deepEqual(calls.reads.at(-1).args, [SELLER]);

  // The zero address is tolerated and reports zero, as on chain.
  const zeroClient = fakeClient({ claimableRaw: '0' });
  assert.equal(await zeroClient.client.claimable(ZERO), 0n);
  assert.deepEqual(zeroClient.calls.reads.at(-1).args, [ZERO]);

  // A malformed address refuses before any read is sent.
  const before = calls.reads.length;
  assert.throws(() => client.claimable('0x123'), /40 hex/);
  assert.equal(calls.reads.length, before);
});

test('claimable enforces the promised decimal-string shape', async () => {
  for (const raw of [
    1500000000000000000, // a number: precision already lost
    1500000000000000000n, // the view returns str, not u256
    '01', '-1', '1.5', '1e18', '', null, undefined,
    (LIMITS.maxWei + 1n).toString(),
  ]) {
    const { client } = fakeClient({ claimableRaw: raw });
    await assert.rejects(
      () => client.claimable(SELLER),
      (error) => error.code === 'read_failed'
        && error.retryable === false
        && error.attempts === 1,
      String(raw),
    );
  }
  const { client } = fakeClient({
    claimableRaw: LIMITS.maxWei.toString(),
  });
  assert.equal(await client.claimable(SELLER), LIMITS.maxWei);
});

test('interface v3 write methods send the planned calls', async () => {
  const { client, calls } = fakeClient();
  await client.releasePartial({
    dealId: 3, sellerPercent: 40, expectedDeliveryVersion: 2,
  });
  assert.equal(calls.writes.at(-1).functionName, 'release_partial');
  assert.deepEqual(calls.writes.at(-1).args, [3n, 0n, 40n, 2n]);
  assert.equal(calls.writes.at(-1).value, 0n);

  await client.replyToDisputeResponse({ dealId: 3, reply: 'as agreed' });
  assert.equal(
    calls.writes.at(-1).functionName,
    'reply_to_dispute_response',
  );
  assert.deepEqual(calls.writes.at(-1).args, [3n, 0n, 'as agreed']);

  await client.withdrawPayments(SELLER);
  assert.equal(calls.writes.at(-1).functionName, 'withdraw_payments');
  assert.deepEqual(calls.writes.at(-1).args, [SELLER]);
  assert.equal(calls.writes.at(-1).value, 0n);
});

async function runCli(argv, { client, env = {} } = {}) {
  let out = '';
  let err = '';
  const code = await run(argv, {
    env,
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory: async () => {
      if (!client) throw new Error('plan-only path must not build a client');
      return client;
    },
  });
  return { code, out, err };
}

test('CLI interface v3 writes print plans and send nothing', async () => {
  const cases = [
    [
      ['release-partial', '--deal-id', '3', '--seller-percent', '40',
        '--delivery-version', '2'],
      'release_partial',
      ['3', '0', '40', '2'],
    ],
    [
      ['reply-dispute', '--deal-id', '3', '--reply', 'as agreed'],
      'reply_to_dispute_response',
      ['3', '0', 'as agreed'],
    ],
    [
      ['withdraw-payments', '--payee', SELLER],
      'withdraw_payments',
      [SELLER],
    ],
  ];
  for (const [argv, functionName, args] of cases) {
    const { code, out, err } = await runCli(argv);
    assert.equal(code, 0, argv.join(' '));
    assert.equal(err, '');
    const parsed = JSON.parse(out);
    assert.equal(parsed.sent, false);
    assert.equal(parsed.plan.functionName, functionName);
    assert.deepEqual(parsed.plan.args, args);
    assert.equal(parsed.plan.valueWei, '0');
  }

  // Usage errors, not plans: a full release spelled as a
  // partial one, and a withdrawal with no payee.
  const full = await runCli([
    'release-partial', '--deal-id', '3', '--seller-percent', '100',
    '--delivery-version', '2',
  ]);
  assert.equal(full.code, 2);
  assert.equal(JSON.parse(full.err).error, 'bad_percent');
  const noPayee = await runCli(['withdraw-payments']);
  assert.equal(noPayee.code, 2);
  assert.match(JSON.parse(noPayee.err).message, /--payee is required/);
});

test('CLI claimable prints wei and GEN; --all refuses', async () => {
  const { client, calls } = fakeClient({
    claimableRaw: '1500000000000000000',
  });
  const { code, out, err } = await runCli(
    ['claimable', '--address', SELLER],
    { client },
  );
  assert.equal(code, 0);
  assert.equal(err, '');
  assert.deepEqual(JSON.parse(out), {
    address: SELLER,
    claimable_wei: '1500000000000000000',
    claimable_gen: '1.5',
  });
  assert.equal(calls.reads.at(-1).functionName, 'get_claimable');

  const paged = await runCli(
    ['claimable', '--address', SELLER, '--all'],
    { client },
  );
  assert.equal(paged.code, 2);
  assert.match(JSON.parse(paged.err).message, /--all only applies/);
});

test('help and types cover the interface v3 surface', () => {
  for (const command of [
    'claimable', 'release-partial', 'reply-dispute',
    'withdraw-payments',
  ]) {
    assert.ok(HELP.includes(command), `top-level help lists ${command}`);
    assert.match(commandHelp(command), new RegExp(`^agent-escrow ${command} — `));
  }
  assert.match(commandHelp('release-partial'), /--seller-percent N\s+required\./);
  assert.match(commandHelp('reply-dispute'), /--reply T\s+required\./);
  assert.match(commandHelp('withdraw-payments'), /--payee 0x\.\.\.\s+required\./);
  assert.match(commandHelp('claimable'), /Read commands need no key\./);

  const types = readFileSync(
    new URL('../src/index.d.ts', import.meta.url),
    'utf8',
  );
  for (const name of [
    'interface ReleasePartialInput',
    'interface ReplyToDisputeResponseInput',
    'interface WithdrawPaymentsInput',
    'releasePartial: ReleasePartialInput',
    'replyToDisputeResponse: ReplyToDisputeResponseInput',
    'withdrawPayments: WithdrawPaymentsInput',
    'claimable(address: Address',
    'total_claimable_wei',
    'original_amount_wei',
    'partial_released_wei',
    'dispute_reply',
  ]) {
    assert.ok(types.includes(name), `index.d.ts mentions ${name}`);
  }
});
