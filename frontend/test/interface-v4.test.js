import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const DAY = 86400;

function dealWith(overrides = {}) {
  return F.normDeal({
    deal_id: 9,
    buyer: BUYER,
    seller: SELLER,
    title: 'Job',
    criteria: 'Done means done',
    state: 'DELIVERED',
    total_amount_wei: '1000',
    review_window_seconds: 3 * DAY,
    review_deadline: 2_000_000,
    milestones: [
      { title: 'a', amount_wei: '400', state: 'RELEASED' },
      {
        title: 'b', amount_wei: '600', state: 'DELIVERED',
        review_deadline: 2_000_000,
        review_extension_count: 1,
        review_extended_seconds: DAY,
      },
    ],
    ...overrides,
  });
}

test('locked / paid-out normalize from the contract fields', () => {
  const deal = dealWith({
    locked_amount_wei: '600',
    paid_out_amount_wei: '400',
  });
  assert.equal(deal.lockedAmountWei, '600');
  assert.equal(deal.paidOutAmountWei, '400');
  // The review-extension milestone fields ride along.
  assert.equal(deal.milestones[1].reviewExtensionCount, 1);
  assert.equal(deal.milestones[1].reviewExtendedSeconds, DAY);
  assert.equal(deal.milestones[0].reviewExtensionCount, 0);
});

test('locked / paid-out derive when the fields are absent', () => {
  // Older deployment: unclosed remainders are still locked,
  // the rest of the funded total has paid out.
  const deal = dealWith();
  assert.equal(deal.lockedAmountWei, '600');
  assert.equal(deal.paidOutAmountWei, '400');

  const fresh = dealWith({
    state: 'LISTED',
    milestones: [
      { title: 'a', amount_wei: '1000', state: 'PENDING' },
    ],
  });
  assert.equal(fresh.lockedAmountWei, '1000');
  assert.equal(fresh.paidOutAmountWei, '0');

  const done = dealWith({
    state: 'RELEASED',
    milestones: [
      { title: 'a', amount_wei: '1000', state: 'RELEASED' },
    ],
  });
  assert.equal(done.lockedAmountWei, '0');
  assert.equal(done.paidOutAmountWei, '1000');
});

test('malformed locked / paid-out payloads fall back to derived', () => {
  // A pair that does not sum to the funded total is not money
  // movement; neither is a field past the total.
  const badPair = dealWith({
    locked_amount_wei: '999',
    paid_out_amount_wei: '999',
  });
  assert.equal(badPair.lockedAmountWei, '600');
  assert.equal(badPair.paidOutAmountWei, '400');

  const pastTotal = dealWith({ locked_amount_wei: '1001' });
  assert.equal(pastTotal.lockedAmountWei, '600');
  assert.equal(pastTotal.paidOutAmountWei, '400');

  // One field within the total is trusted; the other is its
  // remainder.
  const lockedOnly = dealWith({ locked_amount_wei: '250' });
  assert.equal(lockedOnly.lockedAmountWei, '250');
  assert.equal(lockedOnly.paidOutAmountWei, '750');
  const paidOnly = dealWith({ paid_out_amount_wei: '250' });
  assert.equal(paidOnly.lockedAmountWei, '750');
  assert.equal(paidOnly.paidOutAmountWei, '250');
});

test('extension round cap mirrors the contract allowance', () => {
  // At most double the round window, never past the kind's
  // maximum plus min(14d, window/4).
  assert.equal(F.extensionRoundCapSeconds(3600, 90 * DAY), 7200);
  assert.equal(F.extensionRoundCapSeconds(7 * DAY, 90 * DAY), 14 * DAY);
  assert.equal(F.extensionRoundCapSeconds(60 * DAY, 90 * DAY), 104 * DAY);
  // A round starting at the maximum can still extend.
  assert.equal(F.extensionRoundCapSeconds(90 * DAY, 90 * DAY), 104 * DAY);
  assert.equal(F.extensionRoundCapSeconds(14 * DAY, 14 * DAY),
    17.5 * DAY);
  assert.equal(F.extensionRoundCapSeconds(0, 90 * DAY), 90 * DAY);
});

test('review extension remaining seconds follow the cumulative cap', () => {
  const remaining = (windowDays, extendedSeconds = 0) =>
    F.reviewExtensionRemainingSeconds(
      { reviewWindow: windowDays * DAY },
      { reviewExtendedSeconds: extendedSeconds },
    );
  // Short windows may at most double.
  assert.equal(remaining(1), DAY);
  assert.equal(remaining(3), 3 * DAY);
  // Longer windows meet the 30-day maximum plus allowance.
  assert.equal(remaining(20), 15 * DAY);
  assert.equal(remaining(30), 7.5 * DAY);
  // Already-granted seconds spend the allowance.
  assert.equal(remaining(3, DAY), 2 * DAY);
  assert.equal(remaining(3, 3 * DAY), 0);
  // No window in the payload: only the contract can judge.
  assert.equal(
    F.reviewExtensionRemainingSeconds({ reviewWindow: 0 }, {}),
    null,
  );
  assert.equal(F.MAX_REVIEW_EXTENSIONS, 3);
});

test('canExtendReviewDeadline is seller-only and bounded', () => {
  const deal = dealWith();
  const m = deal.milestones[1];
  const now = 1_900_000;
  assert.equal(F.canExtendReviewDeadline(deal, m, SELLER, now), true);
  // The buyer granting their own review more time is exactly
  // what the contract forbids; strangers neither.
  assert.equal(F.canExtendReviewDeadline(deal, m, BUYER, now), false);
  assert.equal(F.canExtendReviewDeadline(deal, m, '', now), false);
  // A passed review deadline releases in full; no revival.
  assert.equal(
    F.canExtendReviewDeadline(deal, m, SELLER, 2_000_001), false);
  assert.equal(
    F.canExtendReviewDeadline(deal, m, SELLER, 2_000_000), true);
  // Only a delivered milestone, at most 3 extensions, and
  // only while the 1-hour minimum fits the cumulative cap.
  assert.equal(F.canExtendReviewDeadline(
    deal, { ...m, state: 'OPEN' }, SELLER, now), false);
  assert.equal(F.canExtendReviewDeadline(
    deal, { ...m, reviewExtensionCount: 3 }, SELLER, now), false);
  assert.equal(F.canExtendReviewDeadline(
    deal, { ...m, reviewExtendedSeconds: 3 * DAY }, SELLER, now),
    false);
  assert.equal(F.canExtendReviewDeadline(
    deal, { ...m, reviewExtendedSeconds: 3 * DAY - 3599 },
    SELLER, now), false);
  assert.equal(F.canExtendReviewDeadline(
    deal, { ...m, reviewExtendedSeconds: 3 * DAY - 3600 },
    SELLER, now), true);
});

test('review extension is wired through the app and both languages', () => {
  const app = readSource('app.js');
  for (const needle of [
    'extend_review_deadline:"methodExtendReview"',
    'kind:"extendReviewDeadline"',
    'sendChecked("extend_review_deadline"',
    'review_deadline_extended:"evReviewDeadlineExtended"',
    'canExtendReviewDeadline(deal,m,me,nowSec())',
    't("lockedPaidLine"',
    'deal.lockedAmountWei',
    'deal.paidOutAmountWei',
  ]) {
    assert.ok(app.includes(needle), `app.js wires ${needle}`);
  }
  for (const key of [
    'actExtendReview', 'modalExtendReviewTitle',
    'modalExtendReviewDesc', 'reviewExtensionNote',
    'reviewExtensionLimitReached', 'receiptReviewExtended',
    'evReviewDeadlineExtended', 'errReviewExtensionLimit',
    'errReviewExtensionTooLong', 'reviewExtensionPreview',
    'methodExtendReview', 'lockedPaidLine',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  F.__setLang('zh');
  assert.match(F.t('actExtendReview'), /延长验收/);
  assert.match(
    F.t('lockedPaidLine', { locked: '0.6', paid: '0.4' }),
    /仍锁定 0\.6 GEN · 已付出 0\.4 GEN/,
  );
  F.__setLang('en');
  assert.match(
    F.t('lockedPaidLine', { locked: '0.6', paid: '0.4' }),
    /Still locked 0\.6 GEN · Paid out 0\.4 GEN/,
  );
});
