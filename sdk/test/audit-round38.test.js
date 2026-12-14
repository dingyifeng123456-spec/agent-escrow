// Gaps found by benchmarking the SDK's offline guards
// against what a production client owes its caller: the
// error sanitizer leaked Digest responses, PEM keys, JWTs
// and bare private keys the backend redacts; an RPC URL
// with whitespace inside it (silently rewritten by the URL
// parser) or port 0 passed validation; an all-zero or
// past-curve-order private key passed the offline shape
// check; a legacy deal read mutated the transport's
// payload (throwing on a frozen one) and list reads
// discarded the normalization; read shapes accepted
// milestones out of index order, an active index naming
// no milestone, and seller percentages past 100; and
// auto-pagination collected a page longer than the limit
// and a full page repeated by an offset-ignoring source.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  checkRpcUrl,
  createAgentEscrowClient,
  genToWei,
  sanitizeErrorMessage,
  weiToGen,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { dealFixture, sellerStatsFixture } from './fixtures.mjs';

const SELLER = '0x1111111111111111111111111111111111111111';

test('sanitizer strips Digest, PEM, JWT and bare-hex secrets', () => {
  const cases = [
    'Authorization: Digest username="u", response="abc123secretvalue" failed',
    '-----BEGIN PRIVATE KEY-----\nMIIBsecretmaterial\n-----END PRIVATE KEY-----',
    'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart rejected',
    `key ${'ab'.repeat(32)} rejected`,
    'sig=deadbeefsecretvalue',
    'x-agent-escrow-signature: sha256=deadbeefsecretvalue',
    'Cookie: session=deadbeefsecretvalue; other=1',
  ];
  for (const input of cases) {
    const cleaned = sanitizeErrorMessage(input);
    assert.doesNotMatch(cleaned, /secret/, input);
    assert.doesNotMatch(cleaned, /deadbeef/, input);
  }
  // Control characters cannot forge a second log line.
  const flattened = sanitizeErrorMessage('boom\nFAKE log line\r\ttab');
  assert.doesNotMatch(flattened, /[\n\r\t]/);
  // A runaway transport message is capped.
  assert.ok(sanitizeErrorMessage('x'.repeat(5000)).length <= 512);
  // The 0x transaction hash stays: SDK messages carry it
  // deliberately so a broadcast can be tracked from the
  // message alone. Innocent lookalikes stay too.
  const hash = `0x${'ab'.repeat(32)}`;
  assert.match(sanitizeErrorMessage(`tx ${hash} pending`), new RegExp(hash));
  assert.equal(sanitizeErrorMessage('monkey=banana'), 'monkey=banana');
});

test('checkRpcUrl refuses whitespace inside and port 0', () => {
  for (const bad of [
    'https://rpc.example.com/pa th',
    'https://rpc.example.com/pa\tth',
    'https://rpc.example.com:0/rpc',
    'http://127.0.0.1:0',
  ]) {
    assert.throws(
      () => checkRpcUrl(bad),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_rpc_url'
        && error.param === 'rpcUrl',
      bad,
    );
  }
  // A keyed endpoint and surrounding whitespace (an env
  // value's trailing newline) still pass untouched.
  assert.equal(
    checkRpcUrl(' https://rpc.example.com/v1?key=abc\n'),
    'https://rpc.example.com/v1?key=abc',
  );
});

test('private keys at or past the curve order fail offline', async () => {
  const order = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';
  for (const privateKey of ['00'.repeat(32), order, 'ff'.repeat(32)]) {
    await assert.rejects(
      () => createAgentEscrowClient({ privateKey }),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_key'
        && error.param === 'privateKey',
      privateKey.slice(0, 8),
    );
  }
});

test('oversized numeric strings are refused before conversion', () => {
  assert.throws(
    () => genToWei('9'.repeat(201)),
    (error) => error.code === 'bad_amount',
  );
  assert.throws(
    () => weiToGen('9'.repeat(201)),
    (error) => error.code === 'bad_amount',
  );
  const client = new AgentEscrowClient({});
  assert.throws(
    () => client.planWrite('acceptDeal', { dealId: '9'.repeat(201) }),
    (error) => error.code === 'bad_id' && error.param === 'dealId',
  );
  // A full uint256 still converts.
  assert.equal(
    weiToGen(((1n << 256n) - 1n).toString()),
    '115792089237316195423570985008687907853269984665640564039457.584007913129639935',
  );
});

function readClientReturning(payloadByFunction) {
  return new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName }) => JSON.stringify(
        payloadByFunction(functionName),
      ),
    },
  });
}

test('a frozen legacy deal read normalizes a copy', async () => {
  const legacy = Object.freeze(dealFixture(0, {
    amount_wei: 100000000000000000,
  }));
  const client = new AgentEscrowClient({
    readClient: {
      // The transport hands back the object itself, frozen.
      readContract: async () => legacy,
    },
  });
  const deal = await client.deal(0);
  assert.equal(deal.amount_wei, '100000000000000000');
  assert.equal(
    legacy.amount_wei, 100000000000000000,
    'the transport payload is not mutated',
  );
});

test('deal reads refuse milestones that do not name their stages', async () => {
  const twoMilestones = (milestones, active) => dealFixture(0, {
    milestone_count: milestones.length,
    active_milestone_index: active,
    milestones,
  });
  const milestone = (index) => ({
    index,
    title: `Stage ${index}`,
    amount_wei: '50000000000000000',
    state: 'OPEN',
  });
  for (const payload of [
    twoMilestones([milestone(1), milestone(0)], 0),
    twoMilestones([milestone(0), milestone(0)], 0),
    twoMilestones([milestone(0)], 1),
    twoMilestones([], 0),
  ]) {
    const client = readClientReturning(() => payload);
    await assert.rejects(
      () => client.deal(0),
      (error) => error.code === 'read_failed' && error.retryable === false,
    );
  }
  const client = readClientReturning(
    () => twoMilestones([milestone(0), milestone(1)], -1),
  );
  assert.equal((await client.deal(0)).milestone_count, 2);
});

test('seller stats refuse counters no deployment produced', async () => {
  for (const overrides of [
    { avg_seller_percent: 101 },
    { weighted_avg_seller_percent: 250 },
    { recorded_count: 1, successful_count: 2 },
    { recorded_count: 1, completed: 2 },
    { distinct_buyers: 1, successful_distinct_buyers: 2 },
  ]) {
    const client = readClientReturning(() => ({
      ...sellerStatsFixture(SELLER),
      ...overrides,
    }));
    await assert.rejects(
      () => client.sellerStats(SELLER),
      (error) => error.code === 'read_failed',
      JSON.stringify(overrides),
    );
  }
  const client = readClientReturning(() => ({
    ...sellerStatsFixture(SELLER),
    completed: 2,
    recorded_count: 3,
    successful_count: 2,
    successful_distinct_buyers: 1,
    distinct_buyers: 2,
    avg_seller_percent: 100,
    weighted_avg_seller_percent: 99,
  }));
  assert.equal((await client.sellerStats(SELLER)).avg_seller_percent, 100);
});

test('auto-pagination refuses over-long and repeated pages', async () => {
  const page = (ids) => ids.map((id) => dealFixture(id));
  const overLong = readClientReturning(() => page([0, 1]));
  await assert.rejects(
    () => overLong.allDeals({ limit: 1 }),
    (error) => error.code === 'read_failed'
      && /more than the limit/.test(error.message),
  );

  // A source ignoring offset serves the same full page
  // forever; that is a broken page source, not a maxItems
  // overflow and not data to collect twice.
  let calls = 0;
  const stuck = new AgentEscrowClient({
    readClient: {
      readContract: async () => {
        calls += 1;
        return JSON.stringify(page([0, 1]));
      },
    },
  });
  await assert.rejects(
    () => stuck.allDeals({ limit: 2 }),
    (error) => error.code === 'read_failed'
      && /not advancing/.test(error.message),
  );
  assert.equal(calls, 2);
});

test('CLI names a zero key and a port-0 rpc as usage errors', async () => {
  const capture = async (argv, env = {}) => {
    let out = '';
    let err = '';
    const code = await run(argv, {
      env,
      stdout: (text) => { out += text; },
      stderr: (text) => { err += text; },
    });
    return { code, out, err };
  };
  const zeroKey = await capture(
    ['accept-open', '--deal-id', '1', '--yes'],
    { AGENT_ESCROW_PRIVATE_KEY: '00'.repeat(32) },
  );
  assert.equal(zeroKey.code, 2);
  assert.equal(JSON.parse(zeroKey.err).error, 'bad_key');

  const portZero = await capture([
    'deal', '--deal-id', '1', '--rpc', 'https://rpc.example.com:0',
  ]);
  assert.equal(portZero.code, 2);
  const payload = JSON.parse(portZero.err);
  assert.equal(payload.error, 'bad_rpc_url');
  assert.equal(payload.param, 'rpc');
});
