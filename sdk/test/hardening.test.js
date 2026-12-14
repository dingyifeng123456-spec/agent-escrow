import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  LIMITS,
  checkRpcUrl,
  sanitizeErrorMessage,
} from '../src/index.js';
import { parseArgs, run } from '../src/cli.js';
import { STATS } from './fixtures.mjs';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const BUYER = '0x2222222222222222222222222222222222222222';
const HASH = `0x${'ab'.repeat(32)}`;
const HASH2 = `0x${'cd'.repeat(32)}`;

function fakeClient({ readContract, writeContract, waitForTransactionReceipt } = {}) {
  const calls = { reads: [], writes: [], waits: [], estimates: 0 };
  const readClient = {
    readContract: readContract || (async (call) => {
      calls.reads.push(call);
      return '{}';
    }),
    waitForTransactionReceipt: waitForTransactionReceipt || (async (call) => {
      calls.waits.push(call);
      return {
        status: 7,
        statusName: 'FINALIZED',
        resultName: 'MAJORITY_AGREE',
        txExecutionResult: 1,
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      };
    }),
  };
  const writeClient = {
    async estimateTransactionFeesForWrite() {
      calls.estimates += 1;
      return { distribution: 'd', messageAllocations: [], feeValue: 7n };
    },
    async estimateTransactionFees() {
      return { distribution: 'g', feeValue: 3n };
    },
    writeContract: writeContract || (async (call) => {
      calls.writes.push(call);
      return HASH;
    }),
  };
  const client = new AgentEscrowClient({
    contractAddress: CONTRACT,
    account: { address: BUYER },
    readClient,
    writeClient,
  });
  return { client, calls, readClient, writeClient };
}

const tick = (ms = 10) => new Promise((resolve) => { setTimeout(resolve, ms); });

// ------------------------------------------------------------------
// executePlan duplicate guard and write serialization
// ------------------------------------------------------------------

test('identical in-flight plans merge into one broadcast', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let writes = 0;
  const { client } = fakeClient({
    writeContract: async () => {
      writes += 1;
      await gate;
      return HASH;
    },
  });
  const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
  const seen = [];
  const first = client.executePlan(plan);
  const second = client.executePlan(plan, {
    onBroadcast: (hash) => seen.push(hash),
  });
  await tick();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(writes, 1, 'one broadcast for two identical plans');
  assert.equal(a.hash, HASH);
  assert.equal(b.hash, HASH);
  assert.deepEqual(seen, [HASH], 'merged caller still learns the hash');
});

test('already-broadcast plan is refused; force repeats deliberately', async () => {
  const { client, calls } = fakeClient();
  const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
  assert.equal((await client.executePlan(plan)).hash, HASH);
  const refused = await client.executePlan(plan).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(refused instanceof AgentEscrowError);
  assert.equal(refused.code, 'duplicate_plan');
  assert.equal(refused.hash, HASH);
  assert.equal(refused.broadcast, true);
  assert.equal(refused.noRetry, true);
  assert.equal(calls.writes.length, 1);
  // A JSON round-tripped copy is the same plan.
  await assert.rejects(
    () => client.executePlan(JSON.parse(JSON.stringify(plan))),
    (error) => error.code === 'duplicate_plan',
  );
  const forced = await client.executePlan(plan, { force: true });
  assert.equal(forced.hash, HASH);
  assert.equal(calls.writes.length, 2);
  await assert.rejects(
    () => client.executePlan(plan, { force: 'yes' }),
    /force must be a boolean/,
  );
});

test('unconfirmed broadcast registers the plan against blind retries', async () => {
  let writes = 0;
  const { client } = fakeClient({
    writeContract: async () => {
      writes += 1;
      throw new Error('socket reset after submission');
    },
  });
  const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
  await assert.rejects(
    () => client.executePlan(plan),
    (error) => error.code === 'write_failed' && error.unconfirmed,
  );
  await assert.rejects(
    () => client.executePlan(plan),
    (error) => error.code === 'duplicate_plan' && error.unconfirmed,
  );
  assert.equal(writes, 1);
  await assert.rejects(
    () => client.executePlan(plan, { force: true }),
    (error) => error.code === 'write_failed',
  );
  assert.equal(writes, 2);
});

test('writes serialize through broadcast; the wait runs outside the queue', async () => {
  const order = [];
  let releaseFirstBroadcast;
  let releaseFirstWait;
  const broadcastGate = new Promise((resolve) => { releaseFirstBroadcast = resolve; });
  const waitGate = new Promise((resolve) => { releaseFirstWait = resolve; });
  let writeCount = 0;
  const { client } = fakeClient({
    writeContract: async (call) => {
      writeCount += 1;
      order.push(`broadcast-${call.args[0]}`);
      if (writeCount === 1) await broadcastGate;
      return writeCount === 1 ? HASH : HASH2;
    },
    waitForTransactionReceipt: async (call) => {
      order.push(`wait-${call.hash.slice(2, 4)}`);
      if (call.hash === HASH) await waitGate;
      return {
        status: 7,
        statusName: 'FINALIZED',
        resultName: 'MAJORITY_AGREE',
        txExecutionResult: 1,
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      };
    },
  });
  const first = client.acceptOpenDeal(0);
  const second = client.acceptOpenDeal(1);
  await tick(20);
  assert.deepEqual(order, ['broadcast-0'], 'second broadcast waits its turn');
  releaseFirstBroadcast();
  // First write is now waiting for finalization; the second
  // broadcast proceeds without waiting for that receipt.
  await tick(20);
  assert.deepEqual(order, ['broadcast-0', 'wait-ab', 'broadcast-1', 'wait-cd']);
  assert.equal((await second).hash, HASH2);
  releaseFirstWait();
  assert.equal((await first).hash, HASH);
});

test('a write timing out in the queue is never sent', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let writes = 0;
  const { client } = fakeClient({
    writeContract: async () => {
      writes += 1;
      if (writes === 1) await gate;
      return HASH;
    },
  });
  const first = client.acceptOpenDeal(0);
  const queued = await client.acceptOpenDeal(1, { timeoutMs: 30 }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(queued.code, 'timeout');
  assert.equal(queued.broadcast, false);
  release();
  assert.equal((await first).hash, HASH);
  await tick(20);
  assert.equal(writes, 1, 'the timed-out queued write never broadcast');
});

// ------------------------------------------------------------------
// Client method completeness and hash format
// ------------------------------------------------------------------

test('missing client methods are refused before broadcast', async () => {
  const { client, calls, readClient, writeClient } = fakeClient();
  delete writeClient.writeContract;
  await assert.rejects(
    () => client.acceptOpenDeal(0),
    (error) => error.code === 'bad_client'
      && error.broadcast === false
      && /writeClient\.writeContract/.test(error.message),
  );
  assert.equal(calls.estimates, 0, 'nothing estimated, nothing sent');

  const second = fakeClient();
  delete second.readClient.waitForTransactionReceipt;
  await assert.rejects(
    () => second.client.acceptOpenDeal(0),
    (error) => error.code === 'bad_client'
      && /waitForTransactionReceipt/.test(error.message),
  );
  assert.equal(second.calls.writes.length, 0);
  // wait:false does not need the receipt method.
  const broadcastOnly = await second.client.acceptOpenDeal(0, { wait: false });
  assert.equal(broadcastOnly.hash, HASH);
  void readClient;
});

test('malformed transaction hash is unconfirmed and registered', async () => {
  let writes = 0;
  const { client } = fakeClient({
    writeContract: async () => {
      writes += 1;
      return '0xabc';
    },
  });
  const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
  const error = await client.executePlan(plan).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(error.code, 'write_failed');
  assert.equal(error.broadcast, false);
  assert.equal(error.unconfirmed, true);
  assert.equal(error.noRetry, true);
  assert.equal(error.hash, undefined);
  assert.match(error.message, /64 hex/);
  await assert.rejects(
    () => client.executePlan(plan),
    (caught) => caught.code === 'duplicate_plan',
  );
  assert.equal(writes, 1);
});

// ------------------------------------------------------------------
// Read retry allowlist, jitter, Retry-After, cancellation
// ------------------------------------------------------------------

test('read retry is an allowlist of transient failures', async () => {
  const attemptWith = async (makeError) => {
    let attempts = 0;
    const { client } = fakeClient({
      readContract: async () => {
        attempts += 1;
        if (attempts === 1) throw makeError();
        return JSON.stringify(STATS);
      },
    });
    const result = await client.stats().then(
      (value) => value,
      (caught) => caught,
    );
    return { attempts, result };
  };

  for (const makeError of [
    () => Object.assign(new Error('bad gateway'), { status: 502 }),
    () => Object.assign(new Error('slow down'), { status: 429 }),
    () => Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    () => new Error('fetch failed'),
  ]) {
    const { attempts, result } = await attemptWith(makeError);
    assert.equal(attempts, 2);
    assert.deepEqual(result, STATS);
  }
  for (const makeError of [
    () => Object.assign(new Error('bad request'), { status: 400 }),
    () => Object.assign(new Error('unauthorized'), { status: 401 }),
    () => new Error('execution failed: timeout'),
    () => new Error('invalid argument: deal_id'),
    () => new Error('something entirely unexpected'),
  ]) {
    const { attempts, result } = await attemptWith(makeError);
    assert.equal(attempts, 1, result.message);
    assert.equal(result.code, 'read_failed');
  }
});

test('read retry honours Retry-After and waits a jittered backoff', async () => {
  let attempts = 0;
  const { client } = fakeClient({
    readContract: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('too many requests'), {
          status: 429,
          headers: { get: (name) => (name === 'retry-after' ? '1' : null) },
        });
      }
      return JSON.stringify(STATS);
    },
  });
  const started = Date.now();
  await client.stats();
  const elapsed = Date.now() - started;
  assert.equal(attempts, 2);
  assert.ok(elapsed >= 900, `Retry-After honoured, waited ${elapsed}ms`);

  // Without Retry-After the first backoff is equal-jittered
  // into [50, 100] ms: never an immediate hammering retry.
  attempts = 0;
  const flaky = fakeClient({
    readContract: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('fetch failed');
      return JSON.stringify(STATS);
    },
  });
  const start2 = Date.now();
  await flaky.client.stats();
  assert.ok(Date.now() - start2 >= 40, 'backoff waited');
});

test('timeout aborts the underlying read and write calls', async () => {
  const seenSignals = [];
  const hanging = (call) => {
    seenSignals.push(call.signal);
    return new Promise((resolve, reject) => {
      call.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
  };
  const { client } = fakeClient({ readContract: hanging });
  await assert.rejects(
    () => client.stats({ timeoutMs: 20 }),
    (error) => error.code === 'timeout',
  );
  assert.equal(seenSignals.at(-1).aborted, true);

  const write = fakeClient({ writeContract: hanging });
  const error = await write.client.acceptOpenDeal(0, { timeoutMs: 20 }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(error.code, 'timeout');
  assert.equal(error.unconfirmed, true);
  assert.equal(seenSignals.at(-1).aborted, true);
});

// ------------------------------------------------------------------
// Offset bound and RPC URL redaction
// ------------------------------------------------------------------

test('offset is bounded by uint256', async () => {
  const { client, calls } = fakeClient({
    readContract: async (call) => {
      calls.reads.push(call);
      return '[]';
    },
  });
  await client.deals({ offset: LIMITS.maxWei, limit: 1 });
  assert.equal(calls.reads.at(-1).args[0], LIMITS.maxWei);
  assert.throws(
    () => client.deals({ offset: LIMITS.maxWei + 1n, limit: 1 }),
    (error) => error.code === 'bad_input' && /uint256/.test(error.message),
  );
  assert.throws(
    () => client.deals({ offset: (LIMITS.maxWei + 1n).toString(), limit: 1 }),
    /uint256/,
  );
});

test('RPC URLs are redacted from error messages', async () => {
  const secretUrl = 'https://rpc.example.com/v3/SECRETKEY?apiKey=SECRETKEY';
  assert.throws(
    () => checkRpcUrl('https://user:pass@rpc.example.com/v3/SECRETKEY'),
    (error) => !error.message.includes('SECRETKEY'),
  );
  assert.throws(
    () => checkRpcUrl('not a url with SECRETKEY in it'),
    (error) => error.code === 'bad_rpc_url'
      && !error.message.includes('SECRETKEY'),
  );
  const redacted = sanitizeErrorMessage(
    `request to ${secretUrl} failed: apiKey=SECRETKEY`,
  );
  assert.ok(!redacted.includes('SECRETKEY'), redacted);
  assert.match(redacted, /rpc\.example\.com/);

  const { client } = fakeClient({
    readContract: async () => {
      throw new Error(`fetch failed for ${secretUrl}`);
    },
  });
  const error = await client.stats().then(
    () => null,
    (caught) => caught,
  );
  assert.equal(error.code, 'read_failed');
  assert.ok(!error.message.includes('SECRETKEY'), error.message);
});

// ------------------------------------------------------------------
// CLI: --flag=value, --timeout-ms, --no-wait on reads
// ------------------------------------------------------------------

test('CLI accepts --flag=value spellings', async () => {
  const { options } = parseArgs([
    'create', '--title=--weird title', '--yes=false', '--note=',
  ]);
  assert.equal(options.title, '--weird title');
  assert.equal(options.yes, false);
  assert.equal(options.note, '');
  const repeated = parseArgs([
    'deliver', '--extra-url=https://a.example.com/', '--extra-url', 'https://b.example.com/',
  ]);
  assert.deepEqual(repeated.options['extra-url'], [
    'https://a.example.com/', 'https://b.example.com/',
  ]);
  assert.throws(() => parseArgs(['stats', '--yes=maybe']), /boolean flag/);
  assert.throws(
    () => parseArgs(['deals', '--limit=1', '--limit', '2']),
    /given twice/,
  );

  let seenPage;
  let out = '';
  const code = await run(['deals', '--limit=2', '--offset=1'], {
    env: {},
    stdout: (text) => { out += text; },
    stderr: () => {},
    clientFactory: async () => ({
      deals: async (page) => { seenPage = page; return []; },
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(seenPage, { offset: '1', limit: '2' });
  assert.equal(out.trim(), '[]');
});

test('CLI --timeout-ms reaches reads and writes; --no-wait refuses reads', async () => {
  let readOptions;
  let out = '';
  let err = '';
  const readCode = await run(['stats', '--timeout-ms=123'], {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory: async () => ({
      stats: async (options) => { readOptions = options; return { ok: true }; },
    }),
  });
  assert.equal(readCode, 0, err);
  assert.deepEqual(readOptions, { timeoutMs: 123 });

  let writeOptions;
  const { client } = fakeClient();
  const originalWrite = client.write.bind(client);
  client.write = (method, input, options) => {
    writeOptions = options;
    return originalWrite(method, input, options);
  };
  const writeCode = await run(
    ['accept-open', '--deal-id=0', '--yes', '--timeout-ms', '456', '--no-wait'],
    {
      env: { AGENT_ESCROW_PRIVATE_KEY: '11'.repeat(32) },
      stdout: (text) => { out += text; },
      stderr: (text) => { err += text; },
      clientFactory: async () => client,
    },
  );
  assert.equal(writeCode, 0, err);
  assert.equal(writeOptions.timeoutMs, 456);
  assert.equal(writeOptions.wait, false);

  for (const argv of [
    ['stats', '--no-wait'],
    ['deals', '--no-wait=true'],
    ['stats', '--timeout-ms', '0'],
    ['stats', '--timeout-ms=abc'],
    ['stats', '--timeout-ms', '2147483648'],
  ]) {
    err = '';
    const code = await run(argv, {
      env: {},
      stdout: () => {},
      stderr: (text) => { err += text; },
      clientFactory: async () => { throw new Error('must not be called'); },
    });
    assert.equal(code, 2, argv.join(' '));
    assert.equal(JSON.parse(err).error, 'bad_args', argv.join(' '));
  }
});

// ------------------------------------------------------------------
// Dispute reason, fingerprint canonicalization, merged waits,
// unified error shapes
// ------------------------------------------------------------------

test('dispute reason is required in plan, checkPlan and CLI', async () => {
  const { client } = fakeClient();
  for (const input of [
    { dealId: 0, expectedDeliveryVersion: 1 },
    { dealId: 0, reason: '', expectedDeliveryVersion: 1 },
    { dealId: 0, reason: '  \n ', expectedDeliveryVersion: 1 },
    { dealId: 0, reason: 'x'.repeat(1001), expectedDeliveryVersion: 1 },
  ]) {
    assert.throws(
      () => client.planWrite('disputeDelivery', input),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_text',
    );
  }
  const plan = client.planWrite('disputeDelivery', {
    dealId: 0, reason: 'x'.repeat(1000), expectedDeliveryVersion: 1,
  });
  assert.equal(plan.args[2].length, 1000);
  const tampered = { ...plan, args: [...plan.args] };
  tampered.args[2] = '';
  assert.throws(
    () => client.checkPlan(tampered),
    (error) => error.code === 'bad_plan',
  );

  let out = '';
  let err = '';
  const io = {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory: async () => { throw new Error('must not be called'); },
  };
  const missing = await run(
    ['dispute', '--deal-id', '0', '--delivery-version', '1'], io,
  );
  assert.equal(missing, 2, 'missing --reason is a usage error');
  assert.match(err, /--reason is required/);
  err = '';
  const planned = await run(
    ['dispute', '--deal-id', '0', '--reason', 'not delivered',
      '--delivery-version', '1'],
    io,
  );
  assert.equal(planned, 0, err);
  assert.equal(JSON.parse(out).plan.functionName, 'dispute_delivery');
  assert.equal(JSON.parse(out).plan.args[2], 'not delivered');
});

test('fingerprint folds address case and open-deal variants', async () => {
  const { client, calls } = fakeClient();
  const checksummed = client.planWrite('createDeal', {
    seller: CONTRACT, title: 'T', criteria: 'C', amountGen: '0.1',
  });
  const lowered = client.planWrite('createDeal', {
    seller: CONTRACT.toLowerCase(), title: 'T', criteria: 'C',
    amountGen: '0.1',
  });
  assert.equal(
    client.planFingerprint(checksummed),
    client.planFingerprint(lowered),
  );

  const base = client.planWrite('createOpenDeal', {
    title: 'T', criteria: 'C', amountGen: '0.2',
  });
  const explicitDefault = client.planWrite('createOpenDeal', {
    title: 'T', criteria: 'C', amountGen: '0.2', listingWindow: '30d',
  });
  assert.equal(base.functionName, 'create_open_deal');
  assert.equal(
    explicitDefault.functionName, 'create_open_deal_with_listing_window',
  );
  assert.equal(
    client.planFingerprint(base),
    client.planFingerprint(explicitDefault),
    'explicit 30d listing is the default listing',
  );
  const zeroFloors = {
    ...base,
    functionName: 'create_open_deal_with_requirements',
    args: [...base.args, '2592000', '0', '0', '0', '0'],
    argTypes: [...base.argTypes, 'bigint', 'bigint', 'bigint',
      'bigint', 'bigint'],
  };
  client.checkPlan(zeroFloors);
  assert.equal(
    client.planFingerprint(base),
    client.planFingerprint(zeroFloors),
    'all-zero floors disable the floor',
  );
  const weekListing = client.planWrite('createOpenDeal', {
    title: 'T', criteria: 'C', amountGen: '0.2', listingWindow: '7d',
  });
  const weekZeroFloors = {
    ...zeroFloors,
    args: [...base.args, '604800', '0', '0', '0', '0'],
  };
  assert.equal(
    client.planFingerprint(weekListing),
    client.planFingerprint(weekZeroFloors),
  );
  const floored = client.planWrite('createOpenDeal', {
    title: 'T', criteria: 'C', amountGen: '0.2',
    requirements: { minCompleted: 1 },
  });
  assert.notEqual(
    client.planFingerprint(base),
    client.planFingerprint(floored),
  );

  // The guard acts on the canonical fingerprint: the explicit
  // spelling of an executed listing is a duplicate, not a
  // second listing.
  await client.executePlan(base);
  await assert.rejects(
    () => client.executePlan(explicitDefault),
    (error) => error.code === 'duplicate_plan',
  );
  assert.equal(calls.writes.length, 1);
});

test('merged in-flight callers keep their own wait semantics', async () => {
  // First caller waits, merged caller does not: it returns at
  // broadcast with a broadcast-time snapshot.
  let releaseReceipt;
  const receiptGate = new Promise((resolve) => { releaseReceipt = resolve; });
  const first = fakeClient({
    waitForTransactionReceipt: async () => {
      await receiptGate;
      return {
        status: 7, statusName: 'FINALIZED',
        resultName: 'MAJORITY_AGREE',
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      };
    },
  });
  const plan = first.client.planWrite('acceptOpenDeal', { dealId: 0 });
  const waiting = first.client.executePlan(plan);
  const broadcastOnly = await first.client.executePlan(
    plan, { wait: false },
  );
  assert.equal(broadcastOnly.hash, HASH);
  assert.equal(broadcastOnly.finalized, false);
  releaseReceipt();
  const waited = await waiting;
  assert.equal(waited.finalized, true);
  assert.equal(
    broadcastOnly.finalized, false,
    'the wait:false snapshot does not mutate under it',
  );
  assert.equal(first.calls.writes.length, 1);

  // First caller does not wait, merged caller does: it runs
  // its own finalization wait instead of inheriting the
  // broadcast-only result.
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  let waits = 0;
  const second = fakeClient({
    waitForTransactionReceipt: async () => {
      waits += 1;
      await secondGate;
      return {
        status: 7, statusName: 'FINALIZED',
        resultName: 'MAJORITY_AGREE',
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      };
    },
  });
  const plan2 = second.client.planWrite('acceptOpenDeal', { dealId: 0 });
  const noWait = second.client.executePlan(plan2, { wait: false });
  let mergedSettled = false;
  const mergedWait = second.client.executePlan(plan2).then((result) => {
    mergedSettled = true;
    return result;
  });
  assert.equal((await noWait).finalized, false);
  await tick(20);
  assert.equal(mergedSettled, false, 'merged wait:true still waits');
  assert.equal(waits, 1, 'only the merged caller waits');
  releaseSecond();
  const merged = await mergedWait;
  assert.equal(merged.finalized, true);
  assert.equal(merged.succeeded, true);
  assert.equal(second.calls.writes.length, 1);
});

test('executePlan options and fee estimates fail as AgentEscrowError', async () => {
  const { client, calls, writeClient } = fakeClient();
  const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
  for (const options of [null, [], 'wait', 42, true]) {
    await assert.rejects(
      () => client.executePlan(plan, options),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_input',
      `options ${JSON.stringify(options)}`,
    );
  }
  assert.equal(calls.writes.length, 0);

  // A malformed write estimate falls back to the generic one.
  writeClient.estimateTransactionFeesForWrite = async () => ({});
  const sent = await client.executePlan(plan, { wait: false });
  assert.equal(sent.hash, HASH);
  assert.match(sent.estimateWarning, /malformed fee estimate/);
  assert.equal(calls.writes[0].fees.distribution, 'g');
  assert.equal(calls.writes[0].fees.feeValue, 3n);

  // Both malformed: fee_estimate_failed, nothing sent.
  const second = fakeClient();
  second.writeClient.estimateTransactionFeesForWrite = async () => null;
  second.writeClient.estimateTransactionFees = async () => (
    { distribution: 'g', feeValue: -1n }
  );
  const plan2 = second.client.planWrite('acceptOpenDeal', { dealId: 0 });
  await assert.rejects(
    () => second.client.executePlan(plan2),
    (error) => error instanceof AgentEscrowError
      && error.code === 'fee_estimate_failed'
      && error.broadcast === false,
  );
  assert.equal(second.calls.writes.length, 0);
});

test('scalarCount shape failure carries retryable and attempts', async () => {
  for (const value of [5, '5', -1n, null]) {
    const { client } = fakeClient({
      readContract: async () => value,
    });
    await assert.rejects(
      () => client.dealCount(),
      (error) => error instanceof AgentEscrowError
        && error.code === 'read_failed'
        && error.retryable === false
        && error.attempts === 1,
      `value ${String(value)}`,
    );
  }
});
