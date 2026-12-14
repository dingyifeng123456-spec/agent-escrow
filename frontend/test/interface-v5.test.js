import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const STRANGER = '0x3333333333333333333333333333333333333333';
const NOW = 1_900_000;

function dealWith(overrides = {}) {
  return F.normDeal({
    deal_id: 9,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    seller_accepted: true,
    title: 'Job',
    criteria: 'Done means done',
    state: 'OPEN',
    total_amount_wei: '1000',
    delivery_deadline: 2_000_000,
    milestones: [
      {
        title: 'a', amount_wei: '1000', state: 'OPEN',
        delivery_deadline: 2_000_000,
      },
    ],
    ...overrides,
  });
}

test('cancel proposer and role follow cancel_requested_by', () => {
  // Seller-filed request: the seller withdraws, the buyer
  // approves -- the reverse of the buyer-filed case. Reading
  // the buyer as proposer unconditionally offered each side
  // the other's (reverting) button here.
  const sellerFiled = dealWith({
    cancel_requested: true,
    cancel_requested_by: SELLER.toLowerCase(),
    cancel_request_expires_at: 1_950_000,
  });
  assert.equal(F.cancelRequestProposer(sellerFiled),
    SELLER.toLowerCase());
  assert.equal(F.cancelRequestRole(sellerFiled, SELLER), 'proposer');
  assert.equal(F.cancelRequestRole(sellerFiled, BUYER), 'approver');
  assert.equal(F.cancelRequestRole(sellerFiled, STRANGER), '');
  assert.equal(F.cancelRequestRole(sellerFiled, ''), '');

  const buyerFiled = dealWith({
    cancel_requested: true,
    cancel_requested_by: BUYER,
    cancel_request_expires_at: 1_950_000,
  });
  assert.equal(F.cancelRequestRole(buyerFiled, BUYER), 'proposer');
  assert.equal(F.cancelRequestRole(buyerFiled, SELLER), 'approver');

  // A pending request with no proposer on file predates
  // either-side proposals, when only the buyer could file:
  // it reads as the buyer's, as the contract reads it.
  const legacy = dealWith({ cancel_requested: true });
  assert.equal(F.cancelRequestProposer(legacy), BUYER);
  assert.equal(F.cancelRequestRole(legacy, BUYER), 'proposer');
  assert.equal(F.cancelRequestRole(legacy, SELLER), 'approver');

  // No request pending: nobody holds either role, even if a
  // stale proposer field rides along in the payload.
  const none = dealWith({ cancel_requested_by: SELLER });
  assert.equal(F.cancelRequestProposer(none), '');
  assert.equal(F.cancelRequestRole(none, SELLER), '');
});

test('either party may request cancellation, within the caps', () => {
  const deal = dealWith();
  const active = deal.milestones[0];
  assert.equal(F.canRequestCancel(deal, active, BUYER, NOW), true);
  // The seller proposing is the interface-v5 addition: without
  // it their only exits were abandonment or the deadline.
  assert.equal(F.canRequestCancel(deal, active, SELLER, NOW), true);
  assert.equal(F.canRequestCancel(deal, active, STRANGER, NOW), false);
  assert.equal(F.canRequestCancel(deal, active, '', NOW), false);

  // Past the delivery deadline the timeout path decides.
  assert.equal(
    F.canRequestCancel(deal, active, SELLER, 2_000_001), false);
  assert.equal(
    F.canRequestCancel(deal, active, SELLER, 2_000_000), true);

  // A live request already pending blocks a second filing;
  // a lapsed one may be filed again by either side.
  const live = dealWith({
    cancel_requested: true,
    cancel_requested_by: BUYER,
    cancel_request_expires_at: 1_950_000,
  });
  assert.equal(
    F.canRequestCancel(live, live.milestones[0], SELLER, NOW), false);
  assert.equal(
    F.canRequestCancel(live, live.milestones[0], SELLER, 1_950_001),
    true);

  // Blocked while a delivery waits, while paused, and on a
  // listing (which cancels directly instead).
  const waiting = dealWith({
    milestones: [
      { title: 'a', amount_wei: '1000', state: 'DELIVERED',
        delivery_deadline: 2_000_000 },
    ],
  });
  assert.equal(F.canRequestCancel(
    waiting, { ...waiting.milestones[0], state: 'OPEN' },
    SELLER, NOW), false);
  const paused = dealWith({ paused: true });
  assert.equal(
    F.canRequestCancel(paused, paused.milestones[0], SELLER, NOW),
    false);
  const listed = dealWith({
    state: 'LISTED', seller_assigned: false, seller: F.ZERO,
  });
  assert.equal(
    F.canRequestCancel(listed, listed.milestones[0], BUYER, NOW),
    false);
});

test('cancel request cap is per side per milestone', () => {
  const capped = (counts) => dealWith({
    milestones: [
      { title: 'a', amount_wei: '1000', state: 'OPEN',
        delivery_deadline: 2_000_000, ...counts },
    ],
  });
  assert.equal(F.MAX_CANCEL_REQUESTS, 10);

  // The buyer spending their allowance does not spend the
  // seller's, and the reverse.
  const buyerSpent = capped({ cancel_request_count: 10 });
  assert.equal(buyerSpent.milestones[0].cancelRequestCount, 10);
  assert.equal(F.canRequestCancel(
    buyerSpent, buyerSpent.milestones[0], BUYER, NOW), false);
  assert.equal(F.canRequestCancel(
    buyerSpent, buyerSpent.milestones[0], SELLER, NOW), true);

  const sellerSpent = capped({ seller_cancel_request_count: 10 });
  assert.equal(sellerSpent.milestones[0].sellerCancelRequestCount, 10);
  assert.equal(F.canRequestCancel(
    sellerSpent, sellerSpent.milestones[0], SELLER, NOW), false);
  assert.equal(F.canRequestCancel(
    sellerSpent, sellerSpent.milestones[0], BUYER, NOW), true);

  const oneLeft = capped({ seller_cancel_request_count: 9 });
  assert.equal(F.canRequestCancel(
    oneLeft, oneLeft.milestones[0], SELLER, NOW), true);
});

test('mutual cancel is wired through the app and both languages', () => {
  const app = readSource('app.js');
  for (const needle of [
    'cancelRequestRole(deal,me)==="proposer"',
    'canRequestCancel(deal,active,me,nowSec())',
    't("cancelSellerCanRequest")',
    'kind:"requestCancel"',
    'kind:"approveCancel"',
    'kind:"withdrawCancel"',
  ]) {
    assert.ok(app.includes(needle), `app.js wires ${needle}`);
  }
  // The old buyer-is-always-proposer branch must not return.
  assert.ok(!app.includes('if(isBuyer){\n      note=t("cancelRequestedByYou")'),
    'app.js does not assume the buyer proposed');

  for (const key of [
    'cancelRequestedByYou', 'cancelRequestedByThem',
    'modalReqCancelDesc', 'cancelRequestExpired',
    'cancelSellerCanRequest', 'cancelAfterDelivery',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  // The copy no longer names a fixed side as proposer/approver.
  assert.match(F.I18N.en.cancelRequestedByYou, /other party/);
  assert.match(F.I18N.en.cancelRequestedByThem, /other party/);
  assert.match(F.I18N.en.cancelRequestExpired, /Either party/);
  assert.match(F.I18N.zh.cancelRequestedByYou, /对方/);
  assert.match(F.I18N.zh.cancelRequestExpired, /任一方/);
  F.__setLang('zh');
  assert.match(F.t('cancelSellerCanRequest'), /你也可以自己申请取消/);
  F.__setLang('en');
  assert.match(F.t('cancelSellerCanRequest'),
    /request cancellation yourself/);
});
