import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  createAgentEscrowClient,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { STATS, dealFixture } from './fixtures.mjs';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const BUYER = '0x2222222222222222222222222222222222222222';
const tick = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function clientWith(readContract, extra = {}) {
  return new AgentEscrowClient({
    contractAddress: CONTRACT,
    readClient: { readContract },
    ...extra,
  });
}

test('client timeoutMs/maxReadRetries are defaults a call can override', async () => {
  // Client deadline bounds a read that sets none of its own.
  const hanging = clientWith(() => new Promise(() => {}), { timeoutMs: 20 });
  await assert.rejects(hanging.stats(), (error) => error.code === 'timeout');

  // Per-call timeout wins over the client default.
  const slow = clientWith(
    async () => { await tick(40); return JSON.stringify(STATS); },
    { timeoutMs: 5 },
  );
  assert.deepEqual(await slow.stats({ timeoutMs: 1_000 }), STATS);

  // Client maxReadRetries: 0 disables retrying; a per-call
  // budget re-enables it for that call only.
  let attempts = 0;
  const flaky = clientWith(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('fetch failed');
    return JSON.stringify(STATS);
  }, { maxReadRetries: 0 });
  await assert.rejects(flaky.stats(), (error) => {
    assert.equal(error.code, 'read_failed');
    assert.equal(error.retryable, true);
    assert.equal(error.attempts, 1);
    return true;
  });
  assert.equal(attempts, 1);
  attempts = 0;
  assert.deepEqual(await flaky.stats({ maxReadRetries: 1 }), STATS);
  assert.equal(attempts, 2);

  // Invalid defaults fail closed at construction, and the
  // factory validates before loading anything.
  for (const extra of [
    { timeoutMs: 0 }, { timeoutMs: 1.5 },
    { maxReadRetries: -1 }, { maxReadRetries: 11 },
    { maxReadRetries: '2' },
  ]) {
    assert.throws(
      () => clientWith(async () => '{}', extra),
      (error) => error.code === 'bad_input',
      JSON.stringify(extra),
    );
  }
  await assert.rejects(
    createAgentEscrowClient({ maxReadRetries: 99 }),
    (error) => error.code === 'bad_input',
  );
  const built = await createAgentEscrowClient({
    contractAddress: CONTRACT,
    timeoutMs: 1234,
    maxReadRetries: 0,
    readClient: { readContract: async () => '{}' },
  });
  assert.equal(built.timeoutMs, 1234);
  assert.equal(built.maxReadRetries, 0);
});

test('client timeout bounds writes; writes reject maxReadRetries', async () => {
  let broadcasts = 0;
  const client = new AgentEscrowClient({
    contractAddress: CONTRACT,
    account: { address: BUYER },
    timeoutMs: 20,
    readClient: {
      readContract: async () => '{}',
      waitForTransactionReceipt: async () => ({}),
    },
    writeClient: {
      estimateTransactionFeesForWrite: () => new Promise(() => {}),
      estimateTransactionFees: async () => ({}),
      writeContract: async () => { broadcasts += 1; return `0x${'ab'.repeat(32)}`; },
    },
  });
  await assert.rejects(client.acceptDeal(1), (error) => {
    assert.equal(error.code, 'timeout');
    assert.equal(error.broadcast, false);
    return true;
  });
  assert.equal(broadcasts, 0);
  // A broadcast is never retried automatically, so the read
  // retry budget is an unknown field on writes, not ignored.
  await assert.rejects(
    client.acceptDeal(1, { maxReadRetries: 3 }),
    (error) => error.code === 'bad_input' && /unknown field/.test(error.message),
  );
});

test('read_failed carries retryable and attempts', async () => {
  let attempts = 0;
  const transient = clientWith(async () => {
    attempts += 1;
    throw Object.assign(new Error('service unavailable'), { status: 503 });
  });
  await assert.rejects(transient.stats({ maxReadRetries: 1 }), (error) => {
    assert.equal(error.code, 'read_failed');
    assert.equal(error.retryable, true);
    assert.equal(error.attempts, 2);
    return true;
  });
  assert.equal(attempts, 2);

  const deterministic = clientWith(async () => {
    throw new Error('execution failed: unknown function');
  });
  await assert.rejects(deterministic.stats(), (error) => {
    assert.equal(error.retryable, false);
    assert.equal(error.attempts, 1);
    return true;
  });
});

test('all* collectors walk every page and refuse silent truncation', async () => {
  const offsets = [];
  const pages = new Map([
    [0n, [dealFixture(1), dealFixture(2)]],
    [2n, [dealFixture(3), dealFixture(4)]],
    [4n, [dealFixture(5)]],
  ]);
  const client = clientWith(async (call) => {
    offsets.push(call.args[0]);
    return JSON.stringify(pages.get(call.args[0]) || []);
  });
  assert.deepEqual(
    (await client.allOpenDeals({ limit: 2 })).map((d) => d.deal_id),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(offsets, [0n, 2n, 4n]);

  // An exact multiple of the page size ends on an empty page.
  const exact = clientWith(async (call) => (
    call.args[0] === 0n
      ? JSON.stringify([dealFixture(1), dealFixture(2)])
      : '[]'
  ));
  assert.deepEqual(
    (await exact.allDeals({ limit: 2 })).map((d) => d.deal_id),
    [1, 2],
  );

  // maxItems is a bound with an error, never a truncated array.
  await assert.rejects(
    client.allOpenDeals({ limit: 2 }, { maxItems: 3 }),
    (error) => error.code === 'bad_input' && /maxItems/.test(error.message),
  );
  await assert.rejects(
    client.allOpenDeals({ limit: 2 }, { maxItems: 0 }),
    (error) => error.code === 'bad_input',
  );

  // A non-array page is a read failure, not an empty result;
  // a bad address fails before any page is fetched.
  const broken = clientWith(async () => '{"not":"a page"}');
  await assert.rejects(
    broken.allActivity(),
    (error) => error.code === 'read_failed' && error.retryable === false,
  );
  let reads = 0;
  const counting = clientWith(async () => { reads += 1; return '[]'; });
  await assert.rejects(
    counting.allDealsByUser('0x123'),
    (error) => error.code === 'bad_address',
  );
  assert.equal(reads, 0);
});

test('CLI --all, --read-retries and env defaults', async () => {
  let seen;
  let out = '';
  let err = '';
  const io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  };
  const factory = async () => ({
    allOpenDeals: async (page, options) => {
      seen = { page, options };
      return [{ id: 1 }, { id: 2 }];
    },
    stats: async (options) => { seen = { options }; return { ok: true }; },
  });

  let code = await run(['open', '--all', '--limit=2', '--read-retries=0'], {
    env: {}, ...io, clientFactory: factory,
  });
  assert.equal(code, 0, err);
  assert.deepEqual(JSON.parse(out), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(seen.options, { maxReadRetries: 0 });

  // Environment supplies defaults; the flag beats it.
  out = ''; err = '';
  code = await run(['stats'], {
    env: { AGENT_ESCROW_TIMEOUT_MS: '321', AGENT_ESCROW_READ_RETRIES: '1' },
    ...io, clientFactory: factory,
  });
  assert.equal(code, 0, err);
  assert.deepEqual(seen.options, { timeoutMs: 321, maxReadRetries: 1 });
  code = await run(['stats', '--timeout-ms=9'], {
    env: { AGENT_ESCROW_TIMEOUT_MS: '321' },
    ...io, clientFactory: factory,
  });
  assert.equal(code, 0, err);
  assert.equal(seen.options.timeoutMs, 9);

  // Misapplied flags and malformed env values are bad_args,
  // and the factory is never reached.
  for (const [argv, env] of [
    [['stats', '--all'], {}],
    [['accept', '--deal-id=1', '--read-retries=1'], {}],
    [['accept', '--deal-id=1', '--all'], {}],
    [['open', '--read-retries=11'], {}],
    [['open', '--read-retries=-1'], {}],
    [['stats'], { AGENT_ESCROW_TIMEOUT_MS: 'soon' }],
    [['stats'], { AGENT_ESCROW_READ_RETRIES: '' }],
  ]) {
    err = '';
    code = await run(argv, {
      env, ...io,
      clientFactory: async () => { throw new Error('must not be called'); },
    });
    assert.equal(code, 2, argv.join(' '));
    assert.equal(JSON.parse(err).error, 'bad_args', argv.join(' '));
  }

  // The env read-retry default does not block write commands.
  out = ''; err = '';
  code = await run(['accept', '--deal-id=1'], {
    env: { AGENT_ESCROW_READ_RETRIES: '1' }, ...io, clientFactory: factory,
  });
  assert.equal(code, 0, err);
  assert.equal(JSON.parse(out).sent, false);
});
