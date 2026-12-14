import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  LIMITS,
  genToWei,
  normalizeMilestones,
  resolveNetwork,
  weiToGen,
} from '../src/index.js';
import { parseArgs, run } from '../src/cli.js';
import { STATS } from './fixtures.mjs';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const SELLER = '0x1111111111111111111111111111111111111111';
const BUYER = '0x2222222222222222222222222222222222222222';

function fakeClient({ readContract, writeContract } = {}) {
  const readClient = {
    readContract: readContract || (async () => '{}'),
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
    writeContract: writeContract || (async () => '0xabababababababababababababababababababababababababababababababab'),
  };
  return new AgentEscrowClient({
    contractAddress: CONTRACT,
    account: { address: BUYER },
    readClient,
    writeClient,
  });
}

test('writeContract throw / missing hash is unconfirmed + noRetry', async () => {
  // A throw after submission looks exactly like one before
  // it; the caller must not read it as safe to resend.
  const throwing = fakeClient({
    writeContract: async () => { throw new Error('socket reset'); },
  });
  const thrown = await throwing.acceptOpenDeal(0).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(thrown instanceof AgentEscrowError);
  assert.equal(thrown.code, 'write_failed');
  assert.equal(thrown.broadcast, false);
  assert.equal(thrown.unconfirmed, true);
  assert.equal(thrown.noRetry, true);
  assert.equal(thrown.hash, undefined);

  for (const missing of [undefined, null, '', 42]) {
    const client = fakeClient({ writeContract: async () => missing });
    const error = await client.acceptOpenDeal(0).then(
      () => null,
      (caught) => caught,
    );
    assert.ok(error instanceof AgentEscrowError, String(missing));
    assert.equal(error.code, 'write_failed');
    assert.equal(error.broadcast, false);
    assert.equal(error.unconfirmed, true);
    assert.equal(error.noRetry, true);
  }
});

test('reads retry transient failures a bounded number of times', async () => {
  let attempts = 0;
  const flaky = fakeClient({
    readContract: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('fetch failed: socket reset');
      return JSON.stringify(STATS);
    },
  });
  assert.deepEqual(await flaky.stats(), STATS);
  assert.equal(attempts, 3);

  // Bounded: a persistently failing read stops after the
  // first attempt plus the retry budget.
  attempts = 0;
  const down = fakeClient({
    readContract: async () => {
      attempts += 1;
      throw new Error('RPC down');
    },
  });
  await assert.rejects(
    () => down.stats(),
    (error) => error.code === 'read_failed' && /RPC down/.test(error.message),
  );
  assert.equal(attempts, 3);

  // Deterministic rejections are not retried.
  attempts = 0;
  const deterministic = fakeClient({
    readContract: async () => {
      attempts += 1;
      throw new Error('execution failed: unknown function');
    },
  });
  await assert.rejects(
    () => deterministic.stats(),
    (error) => error.code === 'read_failed',
  );
  assert.equal(attempts, 1);
});

test('reads pass the caller signal through to the read client', async () => {
  const seen = [];
  const client = fakeClient({
    readContract: async (call) => {
      seen.push(call);
      return JSON.stringify(STATS);
    },
  });
  const controller = new AbortController();
  await client.stats({ signal: controller.signal });
  // The read client receives the operation's internal signal
  // (fired by the caller's abort and by timeout alike), not
  // the caller's own signal object.
  assert.ok(seen.at(-1).signal instanceof AbortSignal);
  assert.notEqual(seen.at(-1).signal, controller.signal);
  assert.equal(seen.at(-1).signal.aborted, false);

  // No signal given: no signal key is invented.
  await client.stats();
  assert.equal(Object.hasOwn(seen.at(-1), 'signal'), false);

  // Abort during the retry backoff ends the call instead of
  // firing another attempt.
  let attempts = 0;
  const flaky = fakeClient({
    readContract: async () => {
      attempts += 1;
      throw new Error('fetch failed');
    },
  });
  const aborting = new AbortController();
  const pending = flaky.stats({ signal: aborting.signal }).then(
    () => null,
    (caught) => caught,
  );
  setTimeout(() => aborting.abort(), 20);
  const error = await pending;
  assert.equal(error.code, 'aborted');
  assert.equal(attempts, 1);
});

test('scalar counters enforce bigint within uint256', async () => {
  for (const bad of [7, '7', -1n, null, undefined, {}, 1n << 256n]) {
    const client = fakeClient({ readContract: async () => bad });
    for (const read of ['activityCount', 'dealCount', 'totalLocked']) {
      await assert.rejects(
        () => client[read](),
        (error) => error instanceof AgentEscrowError
          && error.code === 'read_failed',
        `${read} ${String(bad)}`,
      );
    }
  }
  const ok = fakeClient({ readContract: async () => LIMITS.maxWei });
  assert.equal(await ok.totalLocked(), LIMITS.maxWei);
});

test('CLI prints the broadcast hash to stderr immediately', async () => {
  let err = '';
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const client = {
    async write(method, input, options) {
      options.onBroadcast('0xdededededededededededededededededededededededededededededededede');
      await gate; // finalization wait: hash must already be out
      return {
        hash: '0xdededededededededededededededededededededededededededededededede',
        broadcast: true,
        finalized: true,
        succeeded: true,
        executionResult: 'FINISHED_WITH_RETURN',
        receipt: {},
      };
    },
  };
  const running = run(['accept-open', '--deal-id', '0', '--yes'], {
    env: { AGENT_ESCROW_PRIVATE_KEY: '11'.repeat(32) },
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => client,
  });
  // Let run() reach the write and fire onBroadcast.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(err, 'broadcast: 0xdededededededededededededededededededededededededededededededede\n');
  release();
  assert.equal(await running, 0);
});

test('prototype names fail as structured errors in SDK and CLI', async () => {
  const client = fakeClient();
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.throws(
      () => client.planWrite(name, {}),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_method',
      `planWrite ${name}`,
    );
    assert.throws(
      () => resolveNetwork(name),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_network',
      `resolveNetwork ${name}`,
    );
    // CLI: unknown command, JSON error on stderr, exit 2 --
    // never a crash on an inherited member.
    let err = '';
    const code = await run([name], {
      env: {},
      stdout: () => {},
      stderr: (text) => { err += text; },
      clientFactory: async () => { throw new Error('must not be called'); },
    });
    assert.equal(code, 2, `CLI ${name}`);
    assert.equal(JSON.parse(err).error, 'bad_args', `CLI ${name}`);
  }

  // A plan naming a prototype member as its function is a
  // bad_plan, not a crash.
  const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
  assert.throws(
    () => client.checkPlan({ ...plan, method: 'constructor' }),
    (error) => error.code === 'bad_plan',
  );
  assert.throws(
    () => client.checkPlan({ ...plan, functionName: 'constructor' }),
    (error) => error.code === 'bad_plan',
  );

  // Prototype-named flags are ordinary unknown options.
  const { options } = parseArgs(['stats', '--constructor', 'x']);
  assert.equal(options.constructor, 'x');
  assert.equal(Object.getPrototypeOf(options), null);
  let err = '';
  const code = await run(['stats', '--constructor', 'x'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => { throw new Error('must not be called'); },
  });
  assert.equal(code, 2);
  assert.match(err, /--constructor is not an option/);
  const proto = parseArgs(['stats', '--__proto__', 'x']);
  assert.equal(proto.options['__proto__'], 'x');
});

test('genToWei expands number exponents and caps at uint256', () => {
  assert.equal(genToWei(1e-7), 100_000_000_000n);
  assert.equal(genToWei(1.5e3), genToWei('1500'));
  assert.equal(genToWei(2.5e-3), genToWei('0.0025'));
  assert.equal(genToWei(1e21), 10n ** 39n);
  // String exponent spelling stays rejected (plain decimal).
  assert.throws(() => genToWei('1e-7'), /decimal GEN/);
  // Below one wei / non-finite / non-positive numbers refuse.
  assert.throws(() => genToWei(1e-19), /18 decimal/);
  assert.throws(() => genToWei(Number.NaN), /decimal GEN/);
  assert.throws(() => genToWei(Number.POSITIVE_INFINITY), /decimal GEN/);
  assert.throws(() => genToWei(0), /greater than zero/);
  assert.throws(() => genToWei(-1e-7), /decimal GEN/);

  // uint256 ceiling on every amount spelling.
  const maxGen = weiToGen(LIMITS.maxWei);
  assert.equal(genToWei(maxGen), LIMITS.maxWei);
  assert.throws(
    () => genToWei((LIMITS.maxWei + 1n).toString()),
    /decimal GEN|uint256/,
  );
  const client = fakeClient();
  assert.throws(
    () => client.planWrite('createDeal', {
      seller: SELLER, title: 'T', criteria: 'C',
      amountWei: LIMITS.maxWei + 1n,
    }),
    /uint256/,
  );
  assert.throws(
    () => normalizeMilestones([
      { title: 'A', criteria: 'C', amountWei: LIMITS.maxWei },
      { title: 'B', criteria: 'C', amountWei: LIMITS.minMilestoneWei },
    ]),
    /uint256/,
  );
  assert.throws(() => weiToGen(LIMITS.maxWei + 1n), /uint256/);
  // A tampered plan past the ceiling is refused pre-signing.
  const plan = client.planWrite('createDeal', {
    seller: SELLER, title: 'T', criteria: 'C', amountGen: '0.1',
  });
  const over = (LIMITS.maxWei + 1n).toString();
  assert.throws(
    () => client.checkPlan({ ...plan, valueWei: over, valueGen: '1' }),
    (error) => error.code === 'bad_plan' && /uint256/.test(error.message),
  );
});

test('error sanitizer covers JSON bodies, wss and bare endpoints', async () => {
  const { sanitizeErrorMessage } = await import('../src/index.js');
  const cases = [
    '{"apiKey":"SECRET1","url":"wss://rpc.example.com/v3/SECRET2"}',
    '"x-api-key": "SECRET3"',
    'failed rpc.example.com/v3/SECRET4?x=1',
    'failed example.com/v3/SECRET5',
    'password is SECRET6',
    'https://rpc.example.com/v3/SECRET7',
  ];
  for (const input of cases) {
    const out = sanitizeErrorMessage(input);
    assert.ok(!/SECRET\d/.test(out), `${input} -> ${out}`);
    assert.match(out, /\[redacted\]/);
  }
  // Host stays for diagnosis; no double redaction artifacts.
  assert.equal(
    sanitizeErrorMessage('https://rpc.example.com/v3/SECRET7'),
    'https://rpc.example.com/[redacted]',
  );
  assert.equal(
    sanitizeErrorMessage('{"apiKey":"SECRET1"}'),
    '{"apiKey":"[redacted]"}',
  );
});

test('receipt enums normalize case, padding and bigint status', async () => {
  const { assertExecutionSucceeded, executionResultName } =
    await import('../src/index.js');
  const hash = `0x${'ab'.repeat(32)}`;
  assert.equal(
    executionResultName({ txExecutionResultName: ' finished_with_return ' }),
    'FINISHED_WITH_RETURN',
  );
  assert.equal(executionResultName({ txExecutionResult: true }), null);
  const ok = assertExecutionSucceeded(
    { status: 7n, txExecutionResultName: 'finished_with_return' },
    { hash },
  );
  assert.equal(ok.succeeded, true);
  // A lowercase consensus failure is still a failure.
  assert.throws(
    () => assertExecutionSucceeded(
      {
        statusName: ' finalized ',
        resultName: 'majority_disagree',
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      },
      { hash },
    ),
    (error) => error.code === 'execution_failed',
  );
});

test('ids, versions and plan args are bounded by uint256', () => {
  const client = fakeClient();
  const over = (LIMITS.maxWei + 1n).toString();
  assert.throws(
    () => client.planWrite('acceptDeal', { dealId: over }),
    (error) => error.code === 'bad_id' && /uint256/.test(error.message),
  );
  assert.throws(
    () => client.planWrite('acceptDelivery', {
      dealId: 1, expectedDeliveryVersion: over,
    }),
    /uint256/,
  );
  assert.throws(() => client.deal(over), /uint256/);
  const plan = client.planWrite('acceptDeal', { dealId: 1 });
  assert.throws(
    () => client.checkPlan({ ...plan, args: [over] }),
    (error) => error.code === 'bad_plan' && /uint256/.test(error.message),
  );
  // The maximum itself still plans.
  assert.equal(
    client.planWrite('acceptDeal', { dealId: LIMITS.maxWei }).args[0],
    LIMITS.maxWei.toString(),
  );
});

test('read() validates function name and args shape', async () => {
  const client = fakeClient();
  await assert.rejects(
    client.read('', []),
    (error) => error.code === 'bad_input',
  );
  await assert.rejects(
    client.read('get_deal', 'not-an-array'),
    (error) => error.code === 'bad_input',
  );
});

test('exported constants are frozen against caller mutation', async () => {
  const sdk = await import('../src/index.js');
  for (const value of [
    sdk.LIMITS, sdk.LIMITS.deliveryWindow, sdk.NETWORKS,
    sdk.NETWORKS['studio-next'], sdk.KNOWN_DEPLOYMENTS,
    sdk.WRITE_METHODS,
  ]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.throws(() => { sdk.LIMITS.maxMilestones = 99; }, TypeError);
  assert.equal(sdk.LIMITS.maxMilestones, 10);
  // resolveNetwork still hands back a mutable copy.
  const preset = sdk.resolveNetwork('clarke');
  preset.chainId = 1;
  assert.equal(sdk.resolveNetwork('clarke').chainId, 4221);
});

test('CLI create accepts --amount-wei; milestones total is checked', async () => {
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
  const created = await capture([
    'create', '--seller', SELLER, '--title', 'T', '--criteria', 'C',
    '--amount-wei', '100000000000000000',
  ]);
  assert.equal(created.code, 0, created.err);
  assert.equal(JSON.parse(created.out).plan.valueGen, '0.1');
  const both = await capture([
    'create', '--seller', SELLER, '--title', 'T', '--criteria', 'C',
    '--amount-gen', '0.1', '--amount-wei', '100000000000000000',
  ]);
  assert.equal(both.code, 2);
  const mismatch = await capture([
    'create-milestones', '--seller', SELLER, '--title', 'T',
    '--criteria', 'C',
    '--milestones',
    '[{"title":"A","criteria":"C","amountGen":"0.05"}]',
    '--amount-gen', '0.06',
  ]);
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.err, /add up|sum/);
});
