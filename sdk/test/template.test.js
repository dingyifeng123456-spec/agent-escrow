// Round 43: deal template / repeat deal -- buildDealTemplate
// offline, dealTemplate() against the on-chain view,
// templateCreateInput into planWrite, and the CLI template
// command.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildDealTemplate,
  capabilitiesFromStats,
  templateCreateInput,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const ZERO = '0x0000000000000000000000000000000000000000';
const GEN = 10n ** 18n;
const DAY = 86400;

function milestoneDeal() {
  return dealFixture(7, {
    title: 'Two-part build',
    criteria: 'Both parts must ship.',
    amount_wei: GEN.toString(),
    total_amount_wei: GEN.toString(),
    locked_amount_wei: (7n * GEN / 10n).toString(),
    paid_out_amount_wei: (3n * GEN / 10n).toString(),
    milestone_count: 2,
    delivery_window_seconds: 7 * DAY,
    review_window_seconds: 3 * DAY,
    listing_deadline: 0,
    milestones: [
      {
        index: 0,
        title: 'Part 1',
        criteria: 'Part 1 must be visible.',
        state: 'DELIVERED',
        amount_wei: (3n * GEN / 10n).toString(),
        original_amount_wei: (4n * GEN / 10n).toString(),
        partial_released_wei: (GEN / 10n).toString(),
      },
      {
        index: 1,
        title: 'Part 2',
        criteria: 'Part 2 must be visible.',
        state: 'PENDING',
        amount_wei: (6n * GEN / 10n).toString(),
        original_amount_wei: (6n * GEN / 10n).toString(),
        partial_released_wei: '0',
      },
    ],
  });
}

function openDeal() {
  const created = 1_700_000_000;
  return dealFixture(8, {
    seller: ZERO,
    seller_assigned: false,
    state: 'LISTED',
    title: 'Open job',
    criteria: 'Work must be visible.',
    created_at: created,
    listing_deadline: created + 30 * DAY,
    delivery_window_seconds: 14 * DAY,
    review_window_seconds: 5 * DAY,
    min_completed: 2,
    min_weighted_avg: 75,
    min_distinct_buyers: 1,
    min_successful_scored_amount_wei: (2n * GEN).toString(),
    milestones: [{
      index: 0,
      title: 'Open job',
      criteria: 'Work must be visible.',
      state: 'PENDING',
      amount_wei: '100000000000000000',
      original_amount_wei: '100000000000000000',
      partial_released_wei: '0',
    }],
  });
}

test('buildDealTemplate carries original terms only', () => {
  const template = buildDealTemplate(milestoneDeal());
  assert.equal(template.source_deal_id, 7);
  assert.equal(template.kind, 'assigned');
  assert.equal(template.seller, SELLER);
  assert.equal(template.total_amount_wei, GEN.toString());
  assert.deepEqual(
    template.milestones.map((m) => m.amount_wei),
    [(4n * GEN / 10n).toString(), (6n * GEN / 10n).toString()],
  );
  assert.equal(template.delivery_window_seconds, 7 * DAY);
  assert.equal(template.listing_window_seconds, 0);
  for (const leaked of ['state', 'buyer', 'created_at', 'verdict']) {
    assert.equal(template[leaked], undefined, leaked);
  }
  assert.throws(
    () => buildDealTemplate({ milestones: [] }),
    (error) => error.code === 'bad_input' && error.param === 'deal',
  );
  assert.throws(
    () => buildDealTemplate(dealFixture(1, {
      milestones: [{ index: 0, title: 'x', amount_wei: 5 }],
    })),
    (error) => error.param === 'deal',
  );
});

test('templateCreateInput rehires, re-posts and plans', () => {
  const template = buildDealTemplate(milestoneDeal());
  const rehire = templateCreateInput(template);
  assert.equal(rehire.method, 'createMilestoneDeal');
  assert.equal(rehire.input.seller, SELLER);
  assert.equal(rehire.input.amountWei, GEN.toString());
  assert.equal(rehire.input.deliveryWindow, 7 * DAY);
  assert.equal(rehire.input.milestones.length, 2);
  // The input plans as-is: exact contract call, exact value.
  const client = new AgentEscrowClient({});
  const plan = client.planWrite(rehire.method, rehire.input);
  assert.equal(plan.functionName, 'create_milestone_deal');
  assert.equal(plan.valueWei, GEN.toString());

  // Same terms as an open re-post keep no seller.
  const repost = templateCreateInput(template, { mode: 'open' });
  assert.equal(repost.method, 'createOpenDeal');
  assert.equal(repost.input.seller, undefined);
  assert.equal(
    client.planWrite(repost.method, repost.input).functionName,
    'create_open_deal',
  );

  // An open listing templates with its floor, and the
  // re-post plans the requirements variant.
  const open = buildDealTemplate(openDeal());
  assert.equal(open.kind, 'open');
  assert.equal(open.listing_window_seconds, 30 * DAY);
  const openInput = templateCreateInput(open);
  assert.equal(openInput.method, 'createOpenDeal');
  assert.equal(openInput.input.listingWindow, 30 * DAY);
  assert.deepEqual(openInput.input.requirements, {
    minCompleted: 2,
    minWeightedAvg: 75,
    minDistinctBuyers: 1,
    minSuccessfulScoredAmountWei: (2n * GEN).toString(),
  });
  assert.equal(
    client.planWrite(openInput.method, openInput.input).functionName,
    'create_open_deal_with_requirements',
  );

  // Assigned mode without a seller is a usage error naming
  // the field, until one is supplied.
  assert.throws(
    () => templateCreateInput(open, { mode: 'assigned' }),
    (error) => error.param === 'seller',
  );
  const named = templateCreateInput(open, {
    mode: 'assigned', seller: SELLER,
  });
  assert.equal(named.method, 'createDeal');
  assert.equal(named.input.seller, SELLER);

  // A split that does not add up never prefills a price.
  const broken = structuredClone(template);
  broken.milestones[0].amount_wei = '1';
  assert.throws(
    () => templateCreateInput(broken),
    (error) => error.param === 'template',
  );
  assert.throws(
    () => templateCreateInput(template, { mode: 'judge' }),
    (error) => error.param === 'mode',
  );
});

test('dealTemplate() validates the on-chain template shape', async () => {
  const good = buildDealTemplate(milestoneDeal());
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_deal_template');
        return JSON.stringify(payload);
      },
    },
  });
  const template = await fake(good).dealTemplate(7);
  assert.equal(template.total_amount_wei, GEN.toString());

  const broken = structuredClone(good);
  broken.milestones[1].amount_wei = '1';
  await assert.rejects(
    fake(broken).dealTemplate(7),
    (error) => error.code === 'read_failed'
      && /do not add up/.test(error.message),
  );
  const badKind = structuredClone(good);
  badKind.kind = 'judged';
  await assert.rejects(
    fake(badKind).dealTemplate(7),
    (error) => error.code === 'read_failed',
  );

  // Capability gate: interface 7 carries the view, 6 does not.
  assert.equal(
    capabilitiesFromStats({ interface_version: 7 })
      .features.dealTemplate,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 6 })
      .features.dealTemplate,
    false,
  );
});

test('cli template prints terms and create input', async () => {
  const clientFactory = async () => ({
    deal: async () => milestoneDeal(),
  });
  let out = '';
  let err = '';
  const io = {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory,
  };
  assert.equal(await run(['template', '--deal-id', '7'], io), 0);
  const body = JSON.parse(out);
  assert.equal(body.template.source_deal_id, 7);
  assert.equal(body.create.method, 'createMilestoneDeal');
  assert.equal(body.create.input.seller, SELLER);
  assert.equal(err, '');

  out = '';
  assert.equal(await run(
    ['template', '--deal-id', '7', '--mode', 'open'], io,
  ), 0);
  assert.equal(JSON.parse(out).create.method, 'createOpenDeal');

  out = ''; err = '';
  assert.equal(await run(
    ['template', '--deal-id', '7', '--mode', 'judge'], io,
  ), 2);
  assert.equal(JSON.parse(err).param, 'mode');

  out = ''; err = '';
  assert.equal(await run(['template', '--help'], io), 0);
  assert.match(out, /--mode/);
  assert.equal(BUYER.length, 42);
});
