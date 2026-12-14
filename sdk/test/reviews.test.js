// Round 44: written seller reviews -- buildSellerReviews
// offline, sellerReviews() against the on-chain view,
// leaveReview / replyToReview planning, and the CLI
// reviews / leave-review / reply-review commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildSellerReviews,
  capabilitiesFromStats,
  milestoneResultRecorded,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { dealFixture, sellerStatsFixture } from './fixtures.mjs';

const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const GEN = 10n ** 18n;

function reviewedDeal(dealId = 7, milestone = {}) {
  return dealFixture(dealId, {
    title: 'Landing page',
    state: 'RELEASED',
    active_milestone_index: -1,
    milestones: [Object.assign({
      index: 0,
      title: 'Final',
      state: 'RELEASED',
      outcome: 'accepted',
      overall_seller_percent: 100,
      amount_wei: (GEN / 2n).toString(),
      original_amount_wei: (GEN / 2n).toString(),
      partial_released_wei: '0',
      closed_at: 1_700_000_000,
      result_recorded: true,
      review_text: 'Clean work, on time.',
      review_at: 1_700_100_000,
      review_reply_text: 'Thank you.',
      review_reply_at: 1_700_200_000,
    }, milestone)],
  });
}

test('buildSellerReviews derives newest first with the result', () => {
  const older = reviewedDeal(1, {
    review_text: 'Earlier review.', review_at: 1_700_050_000,
  });
  const page = buildSellerReviews([older, reviewedDeal()], SELLER);
  assert.equal(page.seller, SELLER);
  assert.equal(page.total, 2);
  assert.deepEqual(
    page.reviews.map((row) => row.review_text),
    ['Clean work, on time.', 'Earlier review.'],
  );
  const row = page.reviews[0];
  assert.equal(row.deal_id, 7);
  assert.equal(row.buyer, BUYER);
  assert.equal(row.outcome, 'accepted');
  assert.equal(row.overall_seller_percent, 100);
  assert.equal(row.original_amount_wei, (GEN / 2n).toString());
  assert.equal(row.review_reply_text, 'Thank you.');
  const second = buildSellerReviews(
    [older, reviewedDeal()], SELLER, { offset: 1, limit: 1 },
  );
  assert.equal(second.reviews[0].deal_id, 1);
  // Only recorded results of that seller are served.
  const unrecorded = reviewedDeal(2, {
    state: 'CANCELLED', outcome: 'abandoned',
    result_recorded: false, first_activated_at: 0,
  });
  const unassigned = reviewedDeal(3);
  unassigned.seller_assigned = false;
  assert.equal(
    buildSellerReviews([unrecorded, unassigned], SELLER).total, 0,
  );
  assert.throws(
    () => buildSellerReviews('nope', SELLER),
    (error) => error.param === 'deals',
  );
  assert.throws(
    () => buildSellerReviews([], SELLER, { limit: 101 }),
    (error) => error.param === 'limit',
  );
  assert.throws(
    () => buildSellerReviews(
      [reviewedDeal(4, { review_text: 5 })], SELLER,
    ),
    (error) => error.param === 'deals',
  );
});

test('milestoneResultRecorded derives for older views', () => {
  assert.equal(milestoneResultRecorded({ state: 'RELEASED' }), true);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'timeout',
  }), true);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'abandoned',
    first_activated_at: 0,
  }), false);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'abandoned',
    first_activated_at: 123,
  }), true);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: '',
  }), false);
  assert.equal(milestoneResultRecorded({
    state: 'RELEASED', result_recorded: false,
  }), false);
});

test('sellerReviews() validates the on-chain feed shape', async () => {
  const good = buildSellerReviews([reviewedDeal()], SELLER);
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_seller_reviews');
        return JSON.stringify(payload);
      },
    },
  });
  const page = await fake(good).sellerReviews(SELLER);
  assert.equal(page.total, 1);
  assert.equal(page.reviews[0].review_text, 'Clean work, on time.');

  for (const mutate of [
    (p) => { p.reviews[0].outcome = 'praised'; },
    (p) => { p.reviews[0].overall_seller_percent = 101; },
    (p) => { p.reviews[0].seller = BUYER; },
    (p) => { p.reviews[0].review_text = ''; },
    (p) => { p.reviews[0].review_reply_at = 1; },
    (p) => { p.total = 0; },
  ]) {
    const broken = structuredClone(good);
    mutate(broken);
    await assert.rejects(
      fake(broken).sellerReviews(SELLER),
      (error) => error.code === 'read_failed',
    );
  }

  // Capability gate: interface 8 carries the feed, 7 does not.
  assert.equal(
    capabilitiesFromStats({ interface_version: 8 })
      .features.sellerReviews,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 7 })
      .features.sellerReviews,
    false,
  );
});

test('sellerStats() accepts review_count, bounded by recorded', async () => {
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_seller_stats');
        return JSON.stringify(payload);
      },
    },
  });
  const stats = sellerStatsFixture(SELLER);
  stats.recorded_count = 2;
  stats.completed = 2;
  stats.review_count = 1;
  assert.equal((await fake(stats).sellerStats(SELLER)).review_count, 1);
  const broken = { ...stats, review_count: 3 };
  await assert.rejects(
    fake(broken).sellerStats(SELLER),
    (error) => error.code === 'read_failed',
  );
});

test('leaveReview and replyToReview plan and revalidate', () => {
  const client = new AgentEscrowClient({});
  const plan = client.planWrite('leaveReview', {
    dealId: 7, milestoneIndex: 1, text: 'Clean work, on time.',
  });
  assert.equal(plan.functionName, 'leave_review');
  assert.deepEqual(plan.args, ['7', '1', 'Clean work, on time.']);
  assert.equal(plan.valueWei, '0');
  const reply = client.planWrite('replyToReview', {
    dealId: 7, reply: 'Thank you.',
  });
  assert.equal(reply.functionName, 'reply_to_review');
  assert.deepEqual(reply.args, ['7', '0', 'Thank you.']);
  // Text rules mirror the contract: required, capped, and a
  // tampered plan arg is refused at checkPlan.
  assert.throws(
    () => client.planWrite('leaveReview', { dealId: 7, text: '  ' }),
    (error) => error.param === 'text',
  );
  assert.throws(
    () => client.planWrite('leaveReview', {
      dealId: 7, text: 'x'.repeat(1001),
    }),
    (error) => error.param === 'text',
  );
  assert.throws(
    () => client.planWrite('replyToReview', { dealId: 7, reply: '' }),
    (error) => error.param === 'reply',
  );
  assert.throws(
    () => client.planWrite('leaveReview', {
      dealId: 7, text: 'ok', stars: 5,
    }),
    (error) => /stars/.test(error.message),
  );
  const tampered = { ...plan, args: ['7', '1', 'x'.repeat(1001)] };
  assert.throws(
    () => client.checkPlan(tampered),
    (error) => error.code === 'bad_plan',
  );
});

test('cli reviews, leave-review and reply-review', async () => {
  const clientFactory = async () => ({
    exportSellerReviews: async (address, options) => buildSellerReviews(
      [reviewedDeal()], address, options,
    ),
  });
  let out = '';
  let err = '';
  const io = {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory,
  };
  assert.equal(
    await run(['reviews', '--address', SELLER], io), 0,
  );
  const body = JSON.parse(out);
  assert.equal(body.total, 1);
  assert.equal(body.reviews[0].outcome, 'accepted');
  assert.equal(err, '');

  out = ''; err = '';
  assert.equal(await run(['reviews'], io), 2);
  assert.equal(JSON.parse(err).param, 'address');
  out = ''; err = '';
  assert.equal(
    await run(['reviews', '--address', SELLER, '--limit', '101'], io),
    2,
  );
  assert.equal(JSON.parse(err).param, 'limit');

  // Writes plan only without --yes.
  out = ''; err = '';
  assert.equal(await run(
    ['leave-review', '--deal-id', '7', '--text', 'Clean work.'], io,
  ), 0);
  const planned = JSON.parse(out);
  assert.equal(planned.sent, false);
  assert.equal(planned.plan.functionName, 'leave_review');
  out = '';
  assert.equal(await run(
    ['reply-review', '--deal-id', '7', '--reply', 'Thanks.'], io,
  ), 0);
  assert.equal(JSON.parse(out).plan.functionName, 'reply_to_review');
  out = ''; err = '';
  assert.equal(await run(['leave-review', '--deal-id', '7'], io), 2);
  out = ''; err = '';
  assert.equal(await run(['reviews', '--help'], io), 0);
  assert.match(out, /--address/);
});
