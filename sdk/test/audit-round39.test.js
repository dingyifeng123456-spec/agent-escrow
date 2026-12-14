// Gaps found by benchmarking the SDK's error and read
// paths against what a production client owes its caller:
// the error sanitizer backtracked quadratically on a long
// transport message and crashed on a throwing message
// getter; error props could rewrite the prototype and
// stack, and an enumerable cause leaked into
// JSON.stringify(error); the leader-receipt error detail
// rode into execution_failed unsanitized; auto-pagination
// collected overlapping pages twice; deal reads accepted
// money fields that do not add up; an RPC URL spelled
// without "//" or with backslashes was silently rewritten
// by the URL parser; and a signal whose cleanup throws
// masked the call's own outcome.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  assertExecutionSucceeded,
  checkRpcUrl,
  parseDuration,
  sanitizeErrorMessage,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { buyerStatsFixture, dealFixture } from './fixtures.mjs';

const BUYER = '0x2222222222222222222222222222222222222222';

function readClientReturning(payload) {
  return new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify(payload),
    },
  });
}

test('sanitizer bounds long input and survives evil getters', () => {
  // A long unbroken token used to take seconds (quadratic
  // backtracking in the redaction passes); bounded input
  // makes it a redaction, not a hang.
  assert.equal(sanitizeErrorMessage('a'.repeat(200_000)), '[redacted]');
  assert.ok(sanitizeErrorMessage('word '.repeat(50_000)).length <= 512);
  // A partial JWT (truncated by the transport or by the
  // input bound) is still a credential fragment.
  assert.equal(
    sanitizeErrorMessage('tok eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0'),
    'tok [redacted]',
  );
  const filler = 'word '.repeat(80);
  const straddling = sanitizeErrorMessage(
    `${filler}eyJ${'a'.repeat(5000)}.payload.signature`,
  );
  assert.doesNotMatch(straddling, /eyJ|payload|signature/);
  // A throwing message getter is an unprintable error, not
  // a crash in the error handler.
  const evil = new Error('x');
  Object.defineProperty(evil, 'message', {
    get() { throw new Error('getter boom'); },
  });
  assert.equal(sanitizeErrorMessage(evil), '');
});

test('error props cannot rewrite prototype, stack or leak cause', () => {
  const cause = Object.assign(new Error('inner'), {
    apiKey: 'secretvalue',
  });
  const error = new AgentEscrowError('boom', 'write_failed', {
    cause, hash: '0xabc', broadcast: true,
  });
  assert.equal(error.cause, cause);
  assert.equal(
    Object.prototype.propertyIsEnumerable.call(error, 'cause'),
    false,
  );
  assert.doesNotMatch(JSON.stringify(error), /secretvalue|cause/);
  assert.match(JSON.stringify(error), /0xabc/);

  const forged = new AgentEscrowError(
    'boom',
    'write_failed',
    JSON.parse('{"__proto__":{"polluted":1},"stack":"fake",'
      + '"constructor":1,"hash":"0xdef"}'),
  );
  assert.equal(
    Object.getPrototypeOf(forged), AgentEscrowError.prototype,
  );
  assert.ok(forged instanceof Error);
  assert.notEqual(forged.stack, 'fake');
  assert.equal(forged.hash, '0xdef');
  assert.equal({}.polluted, undefined);
});

test('receipt error detail is sanitized before it rides the error', () => {
  assert.throws(
    () => assertExecutionSucceeded(
      {
        txExecutionResultName: 'FINISHED_WITH_ERROR',
        statusName: 'FINALIZED',
        consensus_data: {
          leader_receipt: [{
            genvm_result: 'fetch https://rpc.example.com/v3/'
              + 'secretvalue failed',
          }],
        },
      },
      { hash: `0x${'ab'.repeat(32)}` },
    ),
    (error) => error.code === 'execution_failed'
      && !error.message.includes('secretvalue')
      && error.message.includes('https://rpc.example.com/[redacted]'),
  );
});

test('auto-pagination refuses overlapping and duplicate pages', async () => {
  const paging = (pages) => {
    let index = 0;
    return new AgentEscrowClient({
      readClient: {
        readContract: async () => JSON.stringify(
          pages[Math.min(index++, pages.length - 1)]
            .map((id) => dealFixture(id)),
        ),
      },
    });
  };
  // The list shifted under the walk: entry 1 arrives twice
  // and whatever shifted out would be silently missed.
  await assert.rejects(
    () => paging([[0, 1], [1, 2], [3]]).allDeals({ limit: 2 }),
    (error) => error.code === 'read_failed'
      && /repeats entry 1/.test(error.message)
      && /not advancing/.test(error.message),
  );
  // A duplicate inside one page is the same broken source.
  await assert.rejects(
    () => paging([[0, 0]]).allDeals({ limit: 2 }),
    (error) => error.code === 'read_failed'
      && /repeats entry 0/.test(error.message),
  );
  // A clean walk still collects every page.
  const deals = await paging([[0, 1], [2]]).allDeals({ limit: 2 });
  assert.deepEqual(deals.map((deal) => deal.deal_id), [0, 1, 2]);
});

test('deal reads refuse money fields that do not add up', async () => {
  for (const overrides of [
    { amount_wei: '1' },
    { locked_amount_wei: '1', paid_out_amount_wei: '1' },
    { locked_amount_wei: '200000000000000000' },
    { seller_percent: 101 },
    {
      milestones: [{
        index: 0,
        title: 'Only milestone',
        amount_wei: '100000000000000000',
        state: 'OPEN',
        original_amount_wei: '50000000000000000',
      }],
    },
    {
      milestones: [{
        index: 0,
        title: 'Only milestone',
        amount_wei: '100000000000000000',
        state: 'OPEN',
        partial_release_percent: 101,
      }],
    },
    {
      milestones: [{
        index: 0,
        title: 'Only milestone',
        amount_wei: '100000000000000000',
        state: 'OPEN',
        partial_released_wei: 5,
      }],
    },
  ]) {
    const client = readClientReturning(dealFixture(0, overrides));
    await assert.rejects(
      () => client.deal(0),
      (error) => error.code === 'read_failed'
        && error.retryable === false,
      JSON.stringify(overrides),
    );
  }
  // The documented split still reads.
  const client = readClientReturning(dealFixture(0, {
    locked_amount_wei: '60000000000000000',
    paid_out_amount_wei: '40000000000000000',
    seller_percent: 60,
  }));
  assert.equal((await client.deal(0)).seller_percent, 60);
});

test('buyer stats refuse more dispute outcomes than openings', async () => {
  const client = readClientReturning({
    ...buyerStatsFixture(BUYER),
    dispute_initiated_count: 1,
    dispute_lost_count: 1,
    dispute_withdrawn_count: 1,
  });
  await assert.rejects(
    () => client.buyerStats(BUYER),
    (error) => error.code === 'read_failed',
  );
  const ok = readClientReturning({
    ...buyerStatsFixture(BUYER),
    dispute_initiated_count: 2,
    dispute_lost_count: 1,
    dispute_withdrawn_count: 1,
  });
  assert.equal((await ok.buyerStats(BUYER)).dispute_lost_count, 1);
});

test('checkRpcUrl refuses spellings the parser would rewrite', () => {
  for (const bad of [
    'https:rpc.example.com',
    'https:/rpc.example.com',
    'https://rpc.example.com\\v1',
    'https:\\\\rpc.example.com',
  ]) {
    assert.throws(
      () => checkRpcUrl(bad),
      (error) => error.code === 'bad_rpc_url'
        && error.param === 'rpcUrl',
      bad,
    );
  }
  assert.equal(
    checkRpcUrl('https://rpc.example.com/v1?key=abc'),
    'https://rpc.example.com/v1?key=abc',
  );
});

test('numeric and text bounds refuse before scanning', () => {
  assert.throws(
    () => parseDuration(`${'9'.repeat(100)}d`),
    (error) => error.code === 'bad_window',
  );
  // Leading zeros are spelling, not magnitude.
  assert.equal(parseDuration('00000000000000000007d'), 604_800);

  const client = new AgentEscrowClient({});
  const input = (title) => ({
    seller: '0x1111111111111111111111111111111111111111',
    title,
    criteria: 'criteria',
    amountGen: '0.1',
  });
  // Astral characters are one code point in two UTF-16
  // units: exactly at the cap still plans, past it refuses.
  client.planWrite('createDeal', input('\u{1F600}'.repeat(200)));
  assert.throws(
    () => client.planWrite('createDeal', input('\u{1F600}'.repeat(201))),
    (error) => error.code === 'bad_text',
  );
  assert.throws(
    () => client.planWrite('createDeal', input('x'.repeat(1_000_000))),
    (error) => error.code === 'bad_text',
  );
});

test('a throwing signal cleanup cannot mask the outcome', async () => {
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify({ ok: 1 }),
    },
  });
  const signal = {
    aborted: false,
    addEventListener() {},
    removeEventListener() { throw new Error('remove boom'); },
  };
  assert.deepEqual(
    await client.read('get_stats', [], { signal }),
    { ok: 1 },
  );
  // A signal that cannot register fails closed instead of
  // running behind a deadline that can never fire.
  const deaf = {
    aborted: false,
    addEventListener() { throw new Error('add boom'); },
    removeEventListener() {},
  };
  await assert.rejects(
    () => client.read('get_stats', [], { signal: deaf }),
    (error) => error.code === 'bad_input' && error.param === 'signal',
  );
});

test('CLI reports a hostile transport error instead of crashing', async () => {
  let err = '';
  const code = await run(['stats'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => {
      const evil = new Error('rpc failed');
      Object.defineProperty(evil, 'code', {
        get() { throw new Error('code getter'); },
      });
      Object.defineProperty(evil, 'hash', {
        get() { throw new Error('hash getter'); },
      });
      throw evil;
    },
  });
  assert.equal(code, 1);
  const payload = JSON.parse(err);
  assert.equal(payload.error, 'error');
  assert.equal(payload.message, 'rpc failed');
  assert.equal(payload.hash, undefined);

  // The rewritten RPC spelling is a usage error on the CLI.
  let rpcErr = '';
  const rpcCode = await run(
    ['deal', '--deal-id', '1', '--rpc', 'https:rpc.example.com'],
    {
      env: {},
      stdout: () => {},
      stderr: (text) => { rpcErr += text; },
    },
  );
  assert.equal(rpcCode, 2);
  assert.equal(JSON.parse(rpcErr).param, 'rpc');
});
