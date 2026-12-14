// Round 49: budget-range listings -- the bid book helpers
// (normalization, standing-bid summary, who may bid /
// withdraw / accept), template re-post rescaling, copy in
// both languages, and the app wiring (create variant, bid
// form, accept/withdraw flows, capability gate, labels).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const SELLER_B = '0x4444444444444444444444444444444444444444';
const GEN = 10n ** 18n;
const wei = (n) => (BigInt(n) * GEN / 100n).toString(); // hundredths

function budgetDeal(over = {}) {
  return F.normDeal({
    id: 7, state: 'LISTED', buyer: BUYER, seller: F.ZERO,
    title: 'Summarize proposals', criteria: 'cited',
    amount_wei: wei(100), budget_min_wei: wei(50),
    budget_max_wei: wei(100), is_budget_range: true,
    listing_deadline: 2_000_000_000, created_at: 1_700_000_000,
    milestones: [{ index: 0, title: 't', criteria: 'c',
      amount_wei: wei(100), state: 'PENDING' }],
    bids: [
      { seller: SELLER, amount_wei: wei(80), note: 'fast',
        status: 'active', placed_at: 100, updated_at: 100,
        revisions: 0 },
      { seller: SELLER_B, amount_wei: wei(70), note: '',
        status: 'active', placed_at: 200, updated_at: 200,
        revisions: 0 },
    ],
    bid_count: 2, active_bid_count: 2,
    ...over,
  });
}

test('normDeal carries the range and book; legacy reads fixed', () => {
  const deal = budgetDeal();
  assert.equal(deal.isBudgetRange, true);
  assert.equal(deal.budgetMinWei, wei(50));
  assert.equal(deal.budgetMaxWei, wei(100));
  assert.equal(deal.bidCount, 2);
  assert.equal(deal.activeBidCount, 2);
  assert.equal(deal.bids[0].note, 'fast');
  assert.equal(deal.budgetExcessRefundedWei, '0');
  // Interface 27: once a bid has won, the funded top
  // above the winning price is named on the deal.
  const won = budgetDeal({
    state: 'OPEN', seller: SELLER_B, seller_assigned: true,
    amount_wei: wei(70),
  });
  assert.equal(won.budgetExcessRefundedWei, wei(30));
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.budgetExcessRefunded, 27);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.listingClosedBidStamp,
    27);
  const legacy = F.normDeal({ id: 1, state: 'LISTED',
    buyer: BUYER, amount_wei: wei(100), milestones: [] });
  assert.equal(legacy.isBudgetRange, false);
  assert.equal(legacy.budgetMinWei, '0');
  assert.deepEqual(legacy.bids, []);
  assert.equal(legacy.activeBidCount, 0);
});

test('normBids drops what the contract would never write', () => {
  const bids = F.normBids([
    { seller: SELLER, amount_wei: wei(80), status: 'active' },
    { seller: SELLER, amount_wei: wei(70), status: 'active' },
    { seller: F.ZERO, amount_wei: wei(70), status: 'active' },
    { seller: SELLER_B, amount_wei: '0', status: 'active' },
    { seller: SELLER_B, amount_wei: wei(70), status: 'bogus' },
    'junk', null,
    { seller: SELLER_B, amount_wei: wei(70), status: 'withdrawn',
      note: 42, revisions: 'x' },
  ]);
  assert.equal(bids.length, 2);
  assert.equal(bids[0].amountWei, wei(80)); // first entry wins
  assert.equal(bids[1].status, 'withdrawn');
  // Text as written (round 67): a numeric note is not text.
  assert.equal(bids[1].note, '');
  assert.deepEqual(F.normBids('not json'), []);
  assert.deepEqual(F.BID_STATUSES, ['active', 'withdrawn',
    'rejected', 'accepted', 'not_selected',
    'listing_closed']);
  assert.equal(F.MAX_ACTIVE_BIDS, 50);
  assert.equal(F.MAX_BID_ENTRIES, 200);
});

test('buildBids sorts standing bids lowest first', () => {
  const deal = budgetDeal({ bids: [
    { seller: SELLER, amount_wei: wei(80), status: 'active',
      placed_at: 100, updated_at: 100 },
    { seller: SELLER_B, amount_wei: wei(70), status: 'withdrawn',
      placed_at: 50, updated_at: 60 },
    { seller: BUYER, amount_wei: wei(60), status: 'active',
      placed_at: 300, updated_at: 300 },
  ] });
  const book = F.buildBids(deal);
  assert.equal(book.total, 3);
  assert.equal(book.activeCount, 2);
  assert.equal(book.lowestActiveWei, wei(60));
  assert.equal(book.highestActiveWei, wei(80));
  assert.deepEqual(book.bids.map((b) => b.amountWei),
    [wei(60), wei(80), wei(70)]);
  const empty = F.buildBids(budgetDeal({ bids: [] }));
  assert.equal(empty.lowestActiveWei, null);
  assert.equal(empty.highestActiveWei, null);
  // Interface 25: a buyer-rejected bid stays in the book,
  // bounds no standing price and frees its active slot.
  const declined = F.buildBids(budgetDeal({ bids: [
    { seller: SELLER, amount_wei: wei(80), status: 'active',
      placed_at: 100, updated_at: 100 },
    { seller: SELLER_B, amount_wei: wei(60),
      status: 'rejected', placed_at: 50, updated_at: 60 },
  ] }));
  assert.equal(declined.total, 2);
  assert.equal(declined.activeCount, 1);
  assert.equal(declined.lowestActiveWei, wei(80));
  assert.deepEqual(declined.bids.map((b) => b.status),
    ['active', 'rejected']);
});

test('who may bid, withdraw and accept', () => {
  const deal = budgetDeal();
  const now = 1_800_000_000;
  assert.equal(F.canPlaceBid(deal, SELLER, now), true);
  assert.equal(F.canPlaceBid(deal, BUYER, now), false);
  assert.equal(F.canPlaceBid(deal, null, now), false);
  assert.equal(F.canPlaceBid(deal, SELLER, 2_000_000_001), false);
  assert.equal(F.canWithdrawBid(deal, SELLER, now), true);
  assert.equal(F.canWithdrawBid(deal, BUYER, now), false);
  assert.equal(F.canAcceptBid(deal, BUYER, now), true);
  assert.equal(F.canAcceptBid(deal, SELLER, now), false);
  // Interface 25: the buyer may decline a standing bid on
  // the live listing; nobody else may, and not once the
  // listing deadline has passed.
  assert.equal(F.canRejectBid(deal, BUYER, now), true);
  assert.equal(F.canRejectBid(deal, SELLER, now), false);
  assert.equal(F.canRejectBid(deal, BUYER, 2_000_000_001),
    false);
  // Withdrawing still lands after the listing deadline
  // while the listing stands unrefunded (interface 25),
  // even though placing / accepting no longer do.
  assert.equal(F.canWithdrawBid(deal, SELLER, 2_000_000_001),
    true);
  assert.equal(F.canAcceptBid(deal, BUYER, 2_000_000_001),
    false);
  assert.equal(F.myBid(deal, SELLER_B).amountWei, wei(70));
  assert.equal(F.myBid(deal, BUYER), null);
  const fixed = budgetDeal({ budget_min_wei: '0',
    budget_max_wei: '0', bids: [] });
  assert.equal(F.canPlaceBid(fixed, SELLER, now), false);
  const awarded = budgetDeal({ state: 'OPEN' });
  assert.equal(F.canPlaceBid(awarded, SELLER, now), false);
  assert.equal(F.canAcceptBid(awarded, BUYER, now), false);
});

test('template re-post rescales to the top; rehire keeps price', () => {
  const awarded = budgetDeal({
    state: 'OPEN', seller: SELLER, seller_assigned: true,
    amount_wei: wei(75),
    milestones: [
      { index: 0, title: 'a', criteria: 'c', state: 'PENDING',
        amount_wei: wei(30), original_amount_wei: wei(30) },
      { index: 1, title: 'b', criteria: 'c', state: 'PENDING',
        amount_wei: wei(45), original_amount_wei: wei(45) },
    ],
  });
  const template = F.buildDealTemplate(awarded);
  assert.equal(template.budget_min_wei, wei(50));
  assert.equal(template.budget_max_wei, wei(100));
  assert.equal(template.total_amount_wei, wei(75));
  // The buyer rehires at the agreed price, no range.
  const rehire = F.templateFormValues(template, BUYER);
  assert.equal(rehire.mode, 'seller');
  assert.equal(rehire.amount, '0.75');
  assert.equal(rehire.budgetMin, '');
  // The seller reusing their own deal re-posts open (they
  // cannot hire themselves): fund the top again, split
  // rescaled 30/45 of 75 back to 40/60 of 100.
  const repost = F.templateFormValues(template, SELLER);
  assert.equal(repost.mode, 'open');
  assert.equal(repost.amount, '1');
  assert.equal(repost.budgetMin, '0.5');
  assert.deepEqual(repost.milestones.map((m) => m.amount),
    ['0.4', '0.6']);
});

test('budget capability gates on interface 13', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.budgetRangeBids, 13);
  assert.equal(F.featureAvailable(13, 'budgetRangeBids'), true);
  assert.equal(F.featureAvailable(12, 'budgetRangeBids'), false);
  assert.equal(F.featureAvailable(null, 'budgetRangeBids'), null);
  // The bound accept signature is interface 24.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.boundBidAcceptance, 24);
  assert.equal(
    F.featureAvailable(23, 'boundBidAcceptance'), false);
  assert.equal(
    F.featureAvailable(24, 'boundBidAcceptance'), true);
  // Rejecting a bid and withdrawing one from an expired
  // listing are interface 25.
  for (const feature of ['bidRejection',
    'expiredBidWithdrawal']) {
    assert.equal(F.FEATURE_MIN_INTERFACE_VERSION[feature], 25);
    assert.equal(F.featureAvailable(24, feature), false);
    assert.equal(F.featureAvailable(25, feature), true);
  }
});

test('bid copy exists in both languages', () => {
  for (const key of [
    'budgetRangeChip', 'budgetMinLabel', 'budgetMinHint',
    'bidsTitle', 'bidsEmpty', 'bidCountChip', 'lowestBid',
    'placeBid', 'updateBid', 'withdrawBid', 'acceptBid',
    'rejectBid',
    'bidAmountLabel', 'bidNoteLabel', 'bidNoteHint', 'yourBid',
    'bidStatusActive', 'bidStatusWithdrawn',
    'bidStatusRejected', 'bidStatusAccepted',
    'bidStatusNotSelected', 'bidStatusListingClosed',
    'agreedPrice', 'errBidRange', 'errBudgetMin', 'errBudgetScale',
    'modalPlaceBidTitle', 'modalWithdrawBidTitle',
    'modalAcceptBidTitle', 'modalRejectBidTitle',
    'modalRejectBidDesc', 'receiptBidPlaced',
    'receiptBidWithdrawn', 'receiptBidAccepted',
    'receiptBidRejected',
    'evBidPlaced', 'evBidWithdrawn', 'evBidRejected',
    'evBidAccepted',
    'methodCreateBudgetRange', 'methodPlaceBid',
    'methodWithdrawBid', 'methodAcceptBid',
    'methodRejectBid',
  ]) {
    assert.ok(F.I18N.en[key], `en ${key}`);
    assert.ok(F.I18N.zh[key], `zh ${key}`);
  }
});

test('app wiring: create variant, bid flows, gate, labels', () => {
  const app = readSource('app.js');
  const template = readSource('index.template.html');
  assert.match(template, /id="fBudgetMin"/);
  assert.match(template, /id="budgetMinField"/);
  assert.match(app, /create_open_deal_with_budget_range/);
  assert.match(app, /send\("place_bid"/);
  assert.match(app, /send\("withdraw_bid"/);
  assert.match(app, /send\("accept_bid"/);
  assert.match(app, /send\("reject_bid"/);
  assert.match(app, /data-place-bid/);
  assert.match(app, /data-withdraw-bid/);
  assert.match(app, /data-accept-bid/);
  assert.match(app, /data-reject-bid/);
  assert.match(app, /budgetRangeBids/);
  assert.match(app, /boundBidAcceptance/);
  assert.match(app, /bidRejection/);
  assert.match(app, /expiredBidWithdrawal/);
  assert.match(app, /bid_rejected:"evBidRejected"/);
  assert.match(app, /reject_bid:"methodRejectBid"/);
  // The acceptance sends the bound amount and revision.
  assert.match(app, /BigInt\(bid\.amountWei\),\s*\n\s*BigInt\(bid\.revisions\)/);
  assert.match(app, /freshBid\.revisions!==bid\.revisions/);
  assert.match(app, /bid_placed:"evBidPlaced"/);
  assert.match(app, /place_bid:"methodPlaceBid"/);
  // A budget listing never offers the plain accept.
  assert.match(app, /listed&&d\.isBudgetRange/);
  assert.match(app, /deal\.isBudgetRange\)\{\s*\n\s*toast\(t\("budgetRangeChip"/);
});
