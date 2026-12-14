// Round 43: deal template / repeat deal -- the template
// helpers (original milestone amounts, exact windows and
// floors), the form values a reuse prefills, copy in both
// languages, and the app wiring (button on deal cards,
// delegated click, draft-overwrite confirmation).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const ZERO = '0x0000000000000000000000000000000000000000';
const GEN = 10n ** 18n;
const DAY = 86400;

function rawMilestoneDeal() {
  return {
    deal_id: 7,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: 'Two-part build',
    criteria: 'Both parts must ship.',
    state: 'OPEN',
    total_amount_wei: GEN.toString(),
    amount_wei: GEN.toString(),
    created_at: 1_700_000_000,
    delivery_window_seconds: 129600, // 36 hours: no preset
    review_window_seconds: 3 * DAY,
    listing_deadline: 0,
    active_milestone_index: 0,
    milestones: [
      {
        index: 0, title: 'Part 1', criteria: 'Part 1 visible.',
        state: 'DELIVERED',
        amount_wei: (3n * GEN / 10n).toString(),
        original_amount_wei: (4n * GEN / 10n).toString(),
        partial_released_wei: (GEN / 10n).toString(),
      },
      {
        index: 1, title: 'Part 2', criteria: 'Part 2 visible.',
        state: 'PENDING',
        amount_wei: (6n * GEN / 10n).toString(),
        original_amount_wei: (6n * GEN / 10n).toString(),
        partial_released_wei: '0',
      },
    ],
  };
}

function rawOpenDeal() {
  const created = 1_700_000_000;
  return {
    deal_id: 8,
    buyer: BUYER,
    seller: ZERO,
    seller_assigned: false,
    title: 'Open job',
    criteria: 'Work must be visible.',
    state: 'LISTED',
    total_amount_wei: (GEN / 10n).toString(),
    amount_wei: (GEN / 10n).toString(),
    created_at: created,
    delivery_window_seconds: 14 * DAY,
    review_window_seconds: 5 * DAY,
    listing_deadline: created + 30 * DAY,
    min_completed: 2,
    min_weighted_avg: 75,
    min_distinct_buyers: 1,
    min_successful_scored_amount_wei: (2n * GEN).toString(),
    active_milestone_index: -1,
    milestones: [{
      index: 0, title: 'Open job', criteria: 'Work must be visible.',
      state: 'PENDING',
      amount_wei: (GEN / 10n).toString(),
      original_amount_wei: (GEN / 10n).toString(),
      partial_released_wei: '0',
    }],
  };
}

test('buildDealTemplate carries original terms only', () => {
  const deal = F.normDeal(rawMilestoneDeal());
  const template = F.buildDealTemplate(deal);
  assert.equal(template.source_deal_id, 7);
  assert.equal(template.kind, 'assigned');
  assert.equal(template.seller, SELLER);
  assert.equal(template.total_amount_wei, GEN.toString());
  assert.deepEqual(
    template.milestones.map((m) => m.amount_wei),
    [(4n * GEN / 10n).toString(), (6n * GEN / 10n).toString()],
  );
  assert.equal(template.delivery_window_seconds, 129600);
  for (const leaked of ['state', 'buyer', 'created_at', 'verdict']) {
    assert.equal(template[leaked], undefined, leaked);
  }

  const open = F.buildDealTemplate(F.normDeal(rawOpenDeal()));
  assert.equal(open.kind, 'open');
  assert.equal(open.seller_assigned, false);
  assert.equal(open.listing_window_seconds, 30 * DAY);
  assert.equal(open.min_completed, 2);
  assert.equal(open.min_weighted_avg, 75);
  assert.equal(open.min_distinct_buyers, 1);
  assert.equal(open.min_successful_scored_amount_wei, (2n * GEN).toString());
});

test('templateFormValues rehires, re-posts, never self-hires', () => {
  const template = F.buildDealTemplate(F.normDeal(rawMilestoneDeal()));
  const rehire = F.templateFormValues(template, BUYER);
  assert.equal(rehire.mode, 'seller');
  assert.equal(rehire.seller, SELLER);
  assert.equal(rehire.payMode, 'milestones');
  assert.equal(rehire.amount, '1');
  assert.deepEqual(
    rehire.milestones.map((m) => m.amount), ['0.4', '0.6'],
  );
  // Exact non-preset window survives as its own value.
  assert.equal(rehire.deliveryWindow, '129600');
  assert.equal(rehire.selfSeller, false);

  // The seller reusing their own deal re-posts open instead.
  const own = F.templateFormValues(template, SELLER);
  assert.equal(own.mode, 'open');
  assert.equal(own.seller, '');
  assert.equal(own.selfSeller, true);

  const open = F.buildDealTemplate(F.normDeal(rawOpenDeal()));
  const repost = F.templateFormValues(open, BUYER);
  assert.equal(repost.mode, 'open');
  assert.equal(repost.payMode, 'single');
  assert.equal(repost.amount, '0.1');
  assert.equal(repost.listingWindow, String(30 * DAY));
  assert.equal(repost.minCompleted, '2');
  assert.equal(repost.minWeighted, '75');
  assert.equal(repost.minDistinctBuyers, '1');
  assert.equal(repost.minSuccessfulAmount, '2');
});

test('reuse button, copy and wiring exist', () => {
  for (const key of [
    'reuseTerms', 'hireAgain', 'templateApplied',
    'templateSelfSeller', 'templateConfirmTitle',
    'templateConfirm', 'templateNotFound',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  const app = readSource('app.js');
  assert.match(app, /data-repeat-deal/);
  assert.match(app, /applyDealTemplate/);
  assert.match(app, /buildDealTemplate\(deal\)/);
  assert.match(app, /templateFormValues\(/);
  // Exact select values are inserted, never snapped.
  assert.match(app, /function ensureSelectValue/);
  // A meaningful draft is confirmed before replacement.
  assert.match(app, /draftMeaningful\(createDraftData\(\)\)/);
  // The button fills the form only: no write marker on it.
  const button = app.match(/function repeatBtn[\s\S]*?\n\}/)[0];
  assert.doesNotMatch(button, /data-write/);
});
