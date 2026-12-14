import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  createAgentEscrowClient,
} from '../src/index.js';
import {
  STATS,
  buyerStatsFixture,
  dealFixture,
  sellerStatsFixture,
} from './fixtures.mjs';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const HASH = `0x${'ab'.repeat(32)}`;

function writeClientWith(account, calls = { writes: 0 }) {
  return {
    ...(account !== undefined ? { account } : {}),
    async estimateTransactionFeesForWrite() {
      return { distribution: 'd', messageAllocations: [], feeValue: 7n };
    },
    async estimateTransactionFees() {
      return { distribution: 'g', feeValue: 3n };
    },
    async writeContract() {
      calls.writes += 1;
      return HASH;
    },
  };
}

function clientWith({ account = { address: BUYER }, writeClient, readContract } = {}) {
  return new AgentEscrowClient({
    contractAddress: CONTRACT,
    account,
    readClient: {
      readContract: readContract || (async () => JSON.stringify(STATS)),
      waitForTransactionReceipt: async () => ({
        statusName: 'FINALIZED',
        resultName: 'MAJORITY_AGREE',
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      }),
    },
    writeClient: writeClient || writeClientWith(undefined),
  });
}

test('writeClient signer differing from account is bad_client', async () => {
  // Object signer and bare-address signer alike: plans would
  // name BUYER while the wallet signs as SELLER.
  for (const signer of [{ address: SELLER }, SELLER]) {
    assert.throws(
      () => clientWith({ writeClient: writeClientWith(signer) }),
      (error) => error.code === 'bad_client'
        && error.broadcast === false
        && /does not match account/.test(error.message),
    );
  }
  // A signer with no readable address fails closed too.
  for (const signer of [{}, { address: 'nope' }, 42]) {
    assert.throws(
      () => clientWith({ writeClient: writeClientWith(signer) }),
      (error) => error.code === 'bad_client',
    );
  }
  // The factory path refuses the same mismatch.
  await assert.rejects(
    createAgentEscrowClient({
      contractAddress: CONTRACT,
      account: { address: BUYER },
      readClient: { readContract: async () => '{}' },
      writeClient: writeClientWith({ address: SELLER }),
    }),
    (error) => error.code === 'bad_client',
  );

  // Same signer in another casing is the same account, and a
  // client exposing no signer is left to per-call account.
  const checksummed = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
  assert.ok(clientWith({
    account: { address: checksummed },
    writeClient: writeClientWith({ address: checksummed.toLowerCase() }),
  }));
  assert.ok(clientWith({
    account: { address: checksummed.toLowerCase() },
    writeClient: writeClientWith(checksummed),
  }));
  assert.ok(clientWith({ writeClient: writeClientWith(undefined) }));
  assert.ok(clientWith({ writeClient: writeClientWith(null) }));
});

test('signer is re-checked before execution, nothing sent', async () => {
  const calls = { writes: 0 };
  const writeClient = writeClientWith({ address: BUYER }, calls);
  const client = clientWith({ writeClient });
  const plan = client.planWrite('acceptDeal', { dealId: 1 });

  // Swapping the signer after construction is caught before
  // any estimate or broadcast.
  writeClient.account = { address: SELLER };
  await assert.rejects(
    client.executePlan(plan, { wait: false }),
    (error) => error.code === 'bad_client' && error.broadcast === false,
  );
  assert.equal(calls.writes, 0);

  // Swapping the account instead is the same mismatch.
  writeClient.account = { address: BUYER };
  client.account = { address: SELLER };
  await assert.rejects(
    client.executePlan(plan, { wait: false }),
    (error) => error.code === 'bad_client',
  );
  assert.equal(calls.writes, 0);
});

const badShape = (error) => error.code === 'read_failed'
  && error.retryable === false
  && error.attempts === 1
  && /malformed payload/.test(error.message);

test('stats/deal/seller/buyer reads validate key fields', async () => {
  const withPayload = (payload) => clientWith({
    readContract: async () => payload,
  });

  // Top level must be the promised object, not an array,
  // number or bare string that JSON-parses.
  for (const payload of ['[]', '42', '"stats"', 'null', 'not json']) {
    await assert.rejects(withPayload(payload).stats(), badShape, payload);
  }
  // Missing or mistyped key fields: a counter as a string and
  // a wei amount as a precision-losing number both refuse.
  const { deal_count: _dropped, ...missingCount } = STATS;
  await assert.rejects(
    withPayload(JSON.stringify(missingCount)).stats(), badShape);
  await assert.rejects(
    withPayload(JSON.stringify({ ...STATS, deal_count: '3' })).stats(),
    badShape);
  await assert.rejects(
    withPayload(JSON.stringify({ ...STATS, total_locked_wei: 15 })).stats(),
    badShape);
  // An optional field that is present must still be typed.
  await assert.rejects(
    withPayload(JSON.stringify({ ...STATS, interface_version: '5' })).stats(),
    badShape);
  // The older deployment shape (optional fields absent) passes.
  const {
    total_paid_to_sellers_wei: _a,
    total_refunded_to_buyers_wei: _b,
    total_claimable_wei: _c,
    interface_version: _d,
    ...olderStats
  } = STATS;
  assert.deepEqual(
    await withPayload(JSON.stringify(olderStats)).stats(), olderStats);

  // Deal: identity, parties, money, state and milestones.
  await assert.rejects(withPayload('null').deal(1), badShape);
  await assert.rejects(
    withPayload(JSON.stringify(dealFixture(1, { deal_id: '1' }))).deal(1),
    badShape);
  await assert.rejects(
    withPayload(JSON.stringify(dealFixture(1, { buyer: 'nope' }))).deal(1),
    badShape);
  // A numeric amount_wei with no exact total_amount_wei
  // string to normalize from (the v3 spelling carries both)
  // is still a malformed shape.
  await assert.rejects(
    withPayload(JSON.stringify(
      dealFixture(1, { amount_wei: 100, total_amount_wei: 100 }))).deal(1),
    badShape);
  await assert.rejects(
    withPayload(JSON.stringify(
      dealFixture(1, { milestone_count: 2 }))).deal(1),
    badShape);
  await assert.rejects(
    withPayload(JSON.stringify(dealFixture(1, {
      milestones: [{ index: 0, title: 't', amount_wei: 5, state: 'OPEN' }],
    }))).deal(1),
    badShape);
  assert.deepEqual(
    await withPayload(JSON.stringify(dealFixture(1))).deal(1),
    dealFixture(1));

  // Seller / buyer stats: address plus counters.
  const seller = sellerStatsFixture(SELLER);
  assert.deepEqual(
    await withPayload(JSON.stringify(seller)).sellerStats(SELLER), seller);
  const { earned_wei: _e, ...sellerMissing } = seller;
  await assert.rejects(
    withPayload(JSON.stringify(sellerMissing)).sellerStats(SELLER),
    badShape);
  const buyer = buyerStatsFixture(BUYER);
  assert.deepEqual(
    await withPayload(JSON.stringify(buyer)).buyerStats(BUYER), buyer);
  await assert.rejects(
    withPayload(JSON.stringify(
      { ...buyer, cancellation_count: -1 })).buyerStats(BUYER),
    badShape);

  // A malformed shape is not retried: one read, one refusal.
  let reads = 0;
  const counting = clientWith({
    readContract: async () => { reads += 1; return '{}'; },
  });
  await assert.rejects(counting.stats(), badShape);
  assert.equal(reads, 1);

  // The raw read() escape hatch stays unvalidated.
  assert.deepEqual(await withPayload('{}').read('get_stats'), {});
});

test('list reads validate the array and each entry', async () => {
  const withPayload = (payload) => clientWith({
    readContract: async () => payload,
  });

  await assert.rejects(withPayload('{}').deals(), badShape);
  await assert.rejects(withPayload('[1,2]').openDeals(), badShape);
  await assert.rejects(
    withPayload(JSON.stringify([dealFixture(1), { deal_id: 2 }]))
      .dealsByUser(BUYER),
    badShape);
  assert.deepEqual(
    await withPayload(JSON.stringify([dealFixture(1)])).deals(),
    [dealFixture(1)]);

  await assert.rejects(withPayload('{}').activity(), badShape);
  await assert.rejects(
    withPayload(JSON.stringify([{
      seq: 0, ts: 1, deal_id: -1, milestone_index: -1,
      action: '', actor: BUYER, detail: '',
    }])).activity(),
    badShape);
  const entry = {
    seq: 0, ts: 1_700_000_000, deal_id: -1, milestone_index: -1,
    action: 'payment_credited', actor: BUYER, detail: 'payee=x',
  };
  assert.deepEqual(
    await withPayload(JSON.stringify([entry])).activity(), [entry]);
});
