// Round 49: budget-range listings -- buildBids offline,
// bids() against the on-chain view, budget-range create /
// placeBid / withdrawBid / acceptBid / rejectBid
// planning, template re-post scaling, and the CLI bids /
// bid / accept-bid / reject-bid commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildBids,
  buildDealTemplate,
  capabilitiesFromStats,
  LIMITS,
  SUPPORTED_INTERFACE_VERSION,
  templateCreateInput,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const SELLER_B = '0x4444444444444444444444444444444444444444';
const OTHER = '0x3333333333333333333333333333333333333333';
const GEN = 10n ** 18n;
const wei = (percent) => ((GEN * BigInt(percent)) / 100n).toString();

function bid(seller, percent, status = 'active') {
  return {
    seller,
    amount_wei: wei(percent),
    note: 'Pitch.',
    status,
    placed_at: 100,
    updated_at: 100,
    revisions: 1,
  };
}

function rangeDeal() {
  return {
    deal_id: 7,
    buyer: BUYER,
    seller: '0x0000000000000000000000000000000000000000',
    seller_assigned: false,
    state: 'LISTED',
    budget_min_wei: wei(30),
    budget_max_wei: wei(50),
    is_budget_range: true,
    bids: [bid(SELLER, 42), bid(SELLER_B, 38), bid(OTHER, 35, 'withdrawn')],
    milestones: [{
      index: 0, title: 'Summary', criteria: 'One page.',
      amount_wei: wei(50), original_amount_wei: wei(50),
    }],
  };
}

test('buildBids derives the book and standing bounds', () => {
  const book = buildBids(rangeDeal());
  assert.equal(book.total, 3);
  assert.equal(book.active_count, 2);
  assert.equal(book.lowest_active_wei, wei(38));
  assert.equal(book.highest_active_wei, wei(42));
  assert.equal(book.is_budget_range, true);
  const page = buildBids(rangeDeal(), { offset: 2, limit: 1 });
  assert.equal(page.bids[0].seller, OTHER);
  // Entries the contract would never write drop out.
  const poisoned = rangeDeal();
  poisoned.bids = [
    bid(SELLER, 42),
    bid(SELLER, 40),
    { ...bid(SELLER_B, 40), amount_wei: '0' },
    { ...bid(OTHER, 40), status: 'pending' },
  ];
  assert.equal(buildBids(poisoned).total, 1);
  // A legacy deal view reads as an empty fixed-price book.
  const legacy = buildBids({ deal_id: 1, state: 'OPEN' });
  assert.equal(legacy.is_budget_range, false);
  assert.equal(legacy.total, 0);
  assert.equal(legacy.lowest_active_wei, null);
  assert.equal(LIMITS.maxActiveBids, 50);
  assert.equal(LIMITS.bidNoteChars, 500);
  // Interface 25: a buyer-rejected bid stays in the book,
  // bounds no standing price and frees its active slot.
  const declinedDeal = rangeDeal();
  declinedDeal.bids = [
    bid(SELLER, 42), bid(SELLER_B, 35, 'rejected'),
  ];
  const declined = buildBids(declinedDeal);
  assert.equal(declined.total, 2);
  assert.equal(declined.active_count, 1);
  assert.equal(declined.lowest_active_wei, wei(42));
  assert.equal(declined.bids[1].status, 'rejected');
  // Interface 27: the book names the funded top above
  // the winning price once a bid has won; while listed
  // it reads zero.
  assert.equal(book.budget_excess_refunded_wei, '0');
  const won = rangeDeal();
  won.seller = SELLER_B;
  won.seller_assigned = true;
  won.state = 'OPEN';
  won.total_amount_wei = wei(38);
  won.amount_wei = wei(38);
  assert.equal(buildBids(won).budget_excess_refunded_wei,
    wei(12));
});

test('bids() validates the on-chain shape', async () => {
  const good = buildBids(rangeDeal());
  delete good.lowest_active_wei;
  delete good.highest_active_wei;
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_bids');
        return JSON.stringify(payload);
      },
    },
  });
  const page = await fake(good).bids(7);
  assert.equal(page.total, 3);
  assert.equal(page.active_count, 2);
  for (const mutate of [
    (p) => { p.bids[1].seller = SELLER; },
    (p) => { p.bids[0].amount_wei = wei(60); },
    (p) => { p.bids[0].status = 'pending'; },
    (p) => { p.active_count = 1; },
    (p) => { p.is_budget_range = false; },
    (p) => { p.total = 201; },
  ]) {
    const broken = structuredClone(good);
    mutate(broken);
    await assert.rejects(
      fake(broken).bids(7),
      (error) => error.code === 'read_failed',
    );
  }
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    capabilitiesFromStats({ interface_version: 13 })
      .features.budgetRangeBids,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 12 })
      .features.budgetRangeBids,
    false,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 23 })
      .features.boundBidAcceptance,
    false,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 24 })
      .features.boundBidAcceptance,
    true,
  );
  // Rejecting a bid and withdrawing one from an expired
  // listing are interface 25.
  for (const feature of ['bidRejection',
    'expiredBidWithdrawal']) {
    assert.equal(
      capabilitiesFromStats({ interface_version: 24 })
        .features[feature],
      false,
    );
    assert.equal(
      capabilitiesFromStats({ interface_version: 25 })
        .features[feature],
      true,
    );
  }
});

test('budget-range and bid writes plan exactly', () => {
  const client = new AgentEscrowClient({});
  const create = client.planWrite('createOpenDeal', {
    title: 'Summary',
    criteria: 'One page.',
    amountGen: '0.5',
    budgetMinGen: '0.3',
  });
  assert.equal(create.functionName, 'create_open_deal_with_budget_range');
  assert.equal(create.valueWei, wei(50));
  assert.equal(create.args[10], wei(30));
  // checkPlan revalidates the range against the funded top.
  const tampered = structuredClone(create);
  tampered.args[10] = wei(50);
  assert.throws(
    () => client.checkPlan({ ...tampered, from: BUYER }),
    (error) => error.code === 'bad_plan',
  );
  for (const input of [
    { amountGen: '0.5', budgetMinGen: '0.5' },
    { amountGen: '0.5', budgetMinGen: '0.001' },
    { amountGen: '0.5', budgetMinGen: '0.3', budgetMinWei: wei(30) },
  ]) {
    assert.throws(
      () => client.planWrite('createOpenDeal', {
        title: 'Summary', criteria: 'One page.', ...input,
      }),
      (error) => error.code === 'bad_amount',
    );
  }
  // A split that breaks the milestone minimum at the bottom
  // of the range is refused while planning.
  assert.throws(
    () => client.planWrite('createOpenDeal', {
      title: 'Build',
      criteria: 'Both parts.',
      milestones: [
        { title: 'A', criteria: 'A.', amountGen: '0.001' },
        { title: 'B', criteria: 'B.', amountGen: '0.999' },
      ],
      budgetMinGen: '0.5',
    }),
    (error) => error.code === 'bad_amount',
  );
  const placed = client.planWrite('placeBid', {
    dealId: 7, amountGen: '0.42', note: 'Same-day draft.',
  });
  assert.equal(placed.functionName, 'place_bid');
  assert.deepEqual(placed.args, ['7', wei(42), 'Same-day draft.']);
  assert.equal(placed.valueWei, '0');
  assert.throws(
    () => client.planWrite('placeBid', { dealId: 7 }),
    (error) => error.param === 'amountGen',
  );
  const withdrawn = client.planWrite('withdrawBid', { dealId: 7 });
  assert.equal(withdrawn.functionName, 'withdraw_bid');
  // Interface 24 binds the exact bid read: price and
  // revision are required, exactly one amount spelling.
  const accepted = client.planWrite('acceptBid', {
    dealId: 7, seller: SELLER,
    expectedAmountWei: wei(42), expectedBidRevision: 1,
  });
  assert.equal(accepted.functionName, 'accept_bid');
  assert.deepEqual(accepted.args, ['7', SELLER, wei(42), '1']);
  assert.deepEqual(
    client.planWrite('acceptBid', {
      dealId: 7, seller: SELLER,
      expectedAmountGen: '0.42', expectedBidRevision: 1,
    }).args,
    accepted.args,
  );
  for (const input of [
    { dealId: 7, seller: SELLER },
    { dealId: 7, seller: SELLER, expectedAmountWei: wei(42) },
    {
      dealId: 7, seller: SELLER,
      expectedAmountWei: wei(42),
      expectedAmountGen: '0.42', expectedBidRevision: 1,
    },
    {
      dealId: 7, seller: SELLER,
      expectedAmountWei: '1', expectedBidRevision: 1,
    },
  ]) {
    assert.throws(
      () => client.planWrite('acceptBid', input),
      (error) => error.code === 'bad_amount'
        || error.code === 'bad_id',
    );
  }
  // Interface 25 binds the decline the same way: price
  // and revision are required, exactly one amount
  // spelling, and checkPlan refuses the buyer's own bid
  // and a sub-minimum bound price.
  const rejected = client.planWrite('rejectBid', {
    dealId: 7, seller: SELLER,
    expectedAmountWei: wei(42), expectedBidRevision: 1,
  });
  assert.equal(rejected.functionName, 'reject_bid');
  assert.deepEqual(rejected.args, ['7', SELLER, wei(42), '1']);
  assert.equal(rejected.valueWei, '0');
  assert.deepEqual(
    client.planWrite('rejectBid', {
      dealId: 7, seller: SELLER,
      expectedAmountGen: '0.42', expectedBidRevision: 1,
    }).args,
    rejected.args,
  );
  for (const input of [
    { dealId: 7, seller: SELLER },
    { dealId: 7, seller: SELLER, expectedAmountWei: wei(42) },
    {
      dealId: 7, seller: SELLER,
      expectedAmountWei: wei(42),
      expectedAmountGen: '0.42', expectedBidRevision: 1,
    },
    {
      dealId: 7, seller: SELLER,
      expectedAmountWei: '1', expectedBidRevision: 1,
    },
  ]) {
    assert.throws(
      () => client.planWrite('rejectBid', input),
      (error) => error.code === 'bad_amount'
        || error.code === 'bad_id',
    );
  }
  assert.throws(
    () => client.checkPlan({ ...rejected, from: SELLER }),
    (error) => error.code === 'bad_plan',
  );
  const subMinimum = structuredClone(rejected);
  subMinimum.args[2] = '1';
  assert.throws(
    () => client.checkPlan({ ...subMinimum, from: BUYER }),
    (error) => error.code === 'bad_plan',
  );
  // Fingerprints fold seller casing, never the range away.
  const upper = client.planWrite('acceptBid', {
    dealId: 7, seller: SELLER.toUpperCase().replace('0X', '0x'),
    expectedAmountWei: wei(42), expectedBidRevision: 1,
  });
  assert.equal(
    client.planFingerprint(accepted),
    client.planFingerprint(upper),
  );
  assert.equal(
    client.planFingerprint(rejected),
    client.planFingerprint(client.planWrite('rejectBid', {
      dealId: 7,
      seller: SELLER.toUpperCase().replace('0X', '0x'),
      expectedAmountWei: wei(42), expectedBidRevision: 1,
    })),
  );
  assert.notEqual(
    client.planFingerprint(accepted),
    client.planFingerprint(rejected),
  );
  assert.notEqual(
    client.planFingerprint(create),
    client.planFingerprint(client.planWrite('createOpenDeal', {
      title: 'Summary', criteria: 'One page.', amountGen: '0.5',
    })),
  );
});

test('template re-post rescales milestones to the range top', () => {
  const deal = rangeDeal();
  deal.state = 'OPEN';
  deal.seller = SELLER;
  deal.seller_assigned = true;
  deal.listing_deadline = 2_000_000_000;
  deal.created_at = 1_900_000_000;
  // Accepted at 0.42 of the 0.3-0.5 range.
  deal.milestones = [
    {
      index: 0, title: 'Draft', criteria: 'Draft.',
      amount_wei: wei(168), original_amount_wei: wei(168),
    },
    {
      index: 1, title: 'Final', criteria: 'Final.',
      amount_wei: wei(252), original_amount_wei: wei(252),
    },
  ];
  deal.budget_max_wei = wei(500);
  deal.budget_min_wei = wei(300);
  const template = buildDealTemplate(deal);
  assert.equal(template.budget_min_wei, wei(300));
  assert.equal(template.budget_max_wei, wei(500));
  assert.equal(template.total_amount_wei, wei(420));
  const { method, input } = templateCreateInput(template, {
    mode: 'open',
  });
  assert.equal(method, 'createOpenDeal');
  assert.equal(input.amountWei, wei(500));
  assert.equal(input.budgetMinWei, wei(300));
  assert.deepEqual(
    input.milestones.map((m) => m.amountWei),
    [wei(200), wei(300)],
  );
  // Rehire keeps the agreed price, no range.
  const rehire = templateCreateInput(template, { mode: 'assigned' });
  assert.equal(rehire.input.amountWei, wei(420));
  assert.equal(rehire.input.budgetMinWei, undefined);
});

test('CLI bids, bid, accept-bid and reject-bid commands', async () => {
  const out = [];
  const err = [];
  const io = {
    env: {},
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
  assert.equal(await run([
    'create-open', '--title', 'Summary', '--criteria', 'One page.',
    '--amount-gen', '0.5', '--budget-min-gen', '0.3', '--dry-run',
  ], io), 0);
  let body = JSON.parse(out.join(''));
  assert.equal(body.plan.functionName, 'create_open_deal_with_budget_range');
  out.length = 0;
  assert.equal(await run([
    'bid', '--deal-id', '7', '--amount-gen', '0.42',
    '--note', 'Same-day draft.', '--dry-run',
  ], io), 0);
  body = JSON.parse(out.join(''));
  assert.equal(body.plan.functionName, 'place_bid');
  out.length = 0;
  assert.equal(await run([
    'accept-bid', '--deal-id', '7', '--seller', SELLER,
    '--expected-amount-gen', '0.42',
    '--expected-bid-revision', '1', '--dry-run',
  ], io), 0);
  body = JSON.parse(out.join(''));
  assert.equal(body.plan.functionName, 'accept_bid');
  assert.deepEqual(body.plan.args, ['7', SELLER, wei(42), '1']);
  out.length = 0;
  assert.equal(await run([
    'reject-bid', '--deal-id', '7', '--seller', SELLER,
    '--expected-amount-gen', '0.42',
    '--expected-bid-revision', '1', '--dry-run',
  ], io), 0);
  body = JSON.parse(out.join(''));
  assert.equal(body.plan.functionName, 'reject_bid');
  assert.deepEqual(body.plan.args, ['7', SELLER, wei(42), '1']);
  out.length = 0;
  assert.equal(await run(['reject-bid', '--help'], io), 0);
  assert.match(out.join(''), /declines one seller/);
  out.length = 0;
  assert.equal(await run(['bids', '--help'], io), 0);
  assert.match(out.join(''), /Bid book/);
  assert.equal(err.join(''), '');
});
