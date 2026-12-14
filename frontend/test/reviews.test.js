// Round 44: written seller reviews -- the review helpers
// (recorded-result derivation, leave/reply windows, the
// profile feed), copy in both languages, and the app wiring
// (milestone card, capability-gated actions, modal sends,
// seller profile read with history fallback).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const GEN = 10n ** 18n;
const DAY = 86400;
const CLOSED = 1_700_000_000;

function rawDeal(milestone = {}, overrides = {}) {
  return Object.assign({
    deal_id: 7,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: 'Landing page',
    criteria: 'Page must show a headline.',
    state: 'RELEASED',
    total_amount_wei: (GEN / 2n).toString(),
    amount_wei: (GEN / 2n).toString(),
    created_at: CLOSED - 7 * DAY,
    active_milestone_index: -1,
    milestones: [Object.assign({
      index: 0,
      title: 'Final',
      criteria: 'Final page visible.',
      state: 'RELEASED',
      outcome: 'accepted',
      overall_seller_percent: 100,
      amount_wei: (GEN / 2n).toString(),
      original_amount_wei: (GEN / 2n).toString(),
      partial_released_wei: '0',
      closed_at: CLOSED,
      result_recorded: true,
      review_text: '',
      review_at: 0,
      review_reply_text: '',
      review_reply_at: 0,
    }, milestone)],
  }, overrides);
}

test('review fields normalize, legacy payloads derive', () => {
  const deal = F.normDeal(rawDeal({
    review_text: 'Clean work, on time.',
    review_at: CLOSED + DAY,
    review_reply_text: 'Thank you.',
    review_reply_at: CLOSED + 2 * DAY,
  }));
  const m = deal.milestones[0];
  assert.equal(m.resultRecorded, true);
  assert.equal(m.reviewText, 'Clean work, on time.');
  assert.equal(m.reviewAt, CLOSED + DAY);
  assert.equal(m.reviewReplyText, 'Thank you.');
  assert.equal(m.reviewReplyAt, CLOSED + 2 * DAY);
  // Older payloads omit every field; the flag derives.
  const legacy = rawDeal();
  for (const key of [
    'result_recorded', 'review_text', 'review_at',
    'review_reply_text', 'review_reply_at',
  ]) delete legacy.milestones[0][key];
  const lm = F.normDeal(legacy).milestones[0];
  assert.equal(lm.resultRecorded, true);
  assert.equal(lm.reviewText, '');
  assert.equal(lm.reviewAt, 0);
  assert.equal(F.milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'abandoned',
    first_activated_at: 0,
  }), false);
  assert.equal(F.milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'abandoned',
    first_activated_at: 123,
  }), true);
  assert.equal(F.milestoneResultRecorded({
    state: 'CANCELLED', outcome: '',
  }), false);
  assert.equal(F.MAX_REVIEW_CHARS, 1000);
  assert.equal(F.REVIEW_WINDOW_SECONDS, 90 * DAY);
});

test('canLeaveReview and canReplyToReview mirror the contract', () => {
  const deal = F.normDeal(rawDeal());
  const m = deal.milestones[0];
  assert.equal(F.canLeaveReview(deal, m, BUYER, CLOSED), true);
  assert.equal(
    F.canLeaveReview(deal, m, BUYER, CLOSED + 90 * DAY), true,
  );
  assert.equal(
    F.canLeaveReview(deal, m, BUYER, CLOSED + 90 * DAY + 1), false,
  );
  assert.equal(F.canLeaveReview(deal, m, SELLER, CLOSED), false);
  assert.equal(F.canReplyToReview(deal, m, SELLER, CLOSED), false);
  const reviewed = F.normDeal(rawDeal({
    review_text: 'Clean work.', review_at: CLOSED + DAY,
  }));
  const rm = reviewed.milestones[0];
  assert.equal(F.canLeaveReview(reviewed, rm, BUYER, CLOSED), false);
  assert.equal(
    F.canReplyToReview(reviewed, rm, SELLER, CLOSED + 91 * DAY),
    true,
  );
  assert.equal(
    F.canReplyToReview(
      reviewed, rm, SELLER, CLOSED + 91 * DAY + 1,
    ),
    false,
  );
  assert.equal(
    F.canReplyToReview(reviewed, rm, BUYER, CLOSED + DAY), false,
  );
  // An unstarted abandoned milestone recorded nothing.
  const abandoned = F.normDeal(rawDeal({
    state: 'CANCELLED', outcome: 'abandoned',
    result_recorded: false, first_activated_at: 0,
  }, { state: 'CANCELLED' }));
  assert.equal(
    F.canLeaveReview(
      abandoned, abandoned.milestones[0], BUYER, CLOSED,
    ),
    false,
  );
});

test('buildSellerReviews derives the profile feed newest first', () => {
  const older = F.normDeal(rawDeal({
    review_text: 'Earlier review.', review_at: CLOSED + DAY,
  }, { deal_id: 1 }));
  const newer = F.normDeal(rawDeal({
    review_text: 'Clean work, on time.',
    review_at: CLOSED + 2 * DAY,
    review_reply_text: 'Thank you.',
    review_reply_at: CLOSED + 3 * DAY,
  }));
  const feed = F.buildSellerReviews([older, newer], SELLER);
  assert.equal(feed.total, 2);
  assert.deepEqual(
    feed.reviews.map((row) => row.review_text),
    ['Clean work, on time.', 'Earlier review.'],
  );
  const row = feed.reviews[0];
  assert.equal(row.outcome, 'accepted');
  assert.equal(row.overall_seller_percent, 100);
  assert.equal(row.original_amount_wei, (GEN / 2n).toString());
  assert.equal(row.buyer, BUYER);
  assert.equal(
    F.buildSellerReviews([newer], BUYER).total, 0,
  );
});

test('review copy exists in both languages', () => {
  for (const key of [
    'sellerReviews', 'sellerReviewsNote', 'sellerReviewsEmpty',
    'sellerReviewsFail', 'sellerReviewCount', 'reviewByBuyer',
    'reviewReplyLabel', 'actLeaveReview', 'actReplyReview',
    'modalReviewTitle', 'modalReviewDesc', 'fieldReview',
    'modalReviewReplyTitle', 'modalReviewReplyDesc',
    'fieldReviewReply', 'sumOutcome', 'sumReviewBy',
    'sumReplyBy', 'receiptReviewLeft', 'receiptReviewReplied',
    'errReviewExists', 'errReviewWindowClosed', 'errNoReview',
    'errReviewReplyExists', 'errReplyWindowClosed',
    'evReviewLeft', 'evReviewReplied', 'methodLeaveReview',
    'methodReplyReview',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
});

test('review wiring is in the app', () => {
  const app = readSource('app.js');
  // Capability-gated actions on closed milestones, never
  // pending work.
  assert.match(app, /kind:"leaveReview"/);
  assert.match(app, /kind:"replyReview"/);
  assert.match(app, /feature:"sellerReviews"/);
  assert.match(app, /a\.kind!=="leaveReview"&&a\.kind!=="replyReview"/);
  assert.match(app, /leaveReview:"sellerReviews"/);
  // Modal sends the exact contract methods, draft-stashed.
  assert.match(app, /"leave_review"/);
  assert.match(app, /"reply_to_review"/);
  assert.match(app, /draftKey:kind\+":"\+id\+":"\+idx/);
  assert.match(app, /max:MAX_REVIEW_CHARS/);
  // Card and profile render review and reply escaped.
  assert.match(app, /function reviewHtml\(m\)/);
  assert.match(app, /esc\(m\.reviewText\)/);
  assert.match(app, /get_seller_reviews/);
  assert.match(app, /buildSellerReviews\(history,s\.address\)/);
  assert.match(app, /review_left:"evReviewLeft"/);
  const styles = readSource('styles.css');
  assert.match(styles, /\.seller-reviews(?:,\.seller-following)?\{/);
  assert.match(styles, /\.review-reply\{/);
});
