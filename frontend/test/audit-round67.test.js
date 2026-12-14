import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const NOW = 1_700_000_000;

function rawDeal(over = {}) {
  return {
    deal_id: 7, buyer: BUYER, seller: SELLER,
    seller_assigned: true, seller_accepted: true,
    state: 'OPEN', title: 'Work',
    delivery_window_seconds: 604800,
    milestones: [{
      title: 'M', state: 'OPEN', amount_wei: '1000',
      original_amount_wei: '1000',
      activated_at: NOW, first_activated_at: NOW,
      delivery_deadline: NOW + 3600,
    }],
    ...over,
  };
}

// A repeated page (offset ignored upstream, pages spliced
// by hand) rendered the card twice and fed the duplicate
// into every derivation: the statement double-counted the
// ledger, the batch dialog chunked the deal twice at
// twice the amount, reminders duplicated the calendar
// UID and reviews served twice. Price guidance already
// deduped by deal id; the board read and the remaining
// derivations now judge identity the same way.
test('a repeated deal contributes once everywhere', () => {
  const page = F.normDeals([
    rawDeal(), rawDeal({ title: 'Stale copy' }),
    rawDeal({ deal_id: 8 }),
  ]);
  assert.deepEqual(page.map((d) => d.id), [8, 7]);
  assert.equal(page[1].title, 'Work');

  const deal = F.normDeal(rawDeal());
  const statement = F.buildStatement([deal, deal], BUYER);
  assert.equal(statement.total_rows, 1);
  assert.equal(
    statement.totals.buyer.original_amount_wei, '1000');

  const batch = F.buildBatchActions([deal, deal], BUYER, NOW);
  const cancel = batch.groups.find((g) => g.action === 'cancel');
  assert.equal(cancel.total, 1);
  assert.equal(cancel.totalAmountWei, '1000');
  assert.equal(cancel.chunks[0].itemsJson,
    JSON.stringify([{ deal_id: 7 }]));

  assert.equal(F.buildReminders([deal, deal], SELLER, NOW).total, 1);

  const reviewed = F.normDeal(rawDeal({
    milestones: [{
      title: 'M', state: 'RELEASED', amount_wei: '1000',
      original_amount_wei: '1000', result_recorded: true,
      review_text: 'Great', review_at: NOW + 100,
      closed_at: NOW, overall_seller_percent: 100,
    }],
  }));
  assert.equal(
    F.buildSellerReviews([reviewed, reviewed], SELLER).total, 1);

  // A fractional or negative id names no deal.
  assert.equal(F.normDeal(rawDeal({ deal_id: 7.5 })).id, 0);
  assert.equal(F.normDeal(rawDeal({ deal_id: -1 })).id, 0);
  assert.equal(F.buildStatement(
    [{ ...deal, id: 7.5 }], BUYER).total_rows, 0);
});

// Round 65/66 judged amounts, counts and booleans as
// written; text still read through String(), which coerces
// true to "true", ["LISTED"] to the state and [buyer] to
// the party -- a malformed payload invented the title,
// state and counterparty the page then acted on.
test('payload text is text only as written', () => {
  const deal = F.normDeal({
    deal_id: 8, buyer: [BUYER], seller: SELLER,
    seller_assigned: true, state: ['LISTED'], title: true,
    criteria: ['Do it'],
    milestones: [{
      title: ['M'], state: ['OPEN'], amount_wei: '1',
      delivery_url: ['https://example.com/x'],
      evidence_hash: ['abc'], review_text: ['Great'],
    }],
    bids: [{ seller: [SELLER], amount_wei: '5',
      status: ['active'], note: ['cheap'] }],
  });
  assert.equal(deal.buyer, '');
  assert.equal(deal.state, 'OPEN');
  assert.equal(deal.title, '');
  assert.equal(deal.criteria, '');
  assert.equal(deal.milestones[0].title, '');
  assert.equal(deal.milestones[0].state, 'OPEN');
  assert.equal(deal.milestones[0].deliveryUrl, '');
  assert.equal(deal.milestones[0].evidenceHash, '');
  assert.equal(deal.milestones[0].reviewText, '');
  assert.deepEqual(deal.bids, []);
  assert.equal(F.isAddr([BUYER]), false);
  assert.equal(F.sameAddr([BUYER], BUYER), false);
  assert.equal(F.stateLabel(['OPEN']), '');
  assert.equal(F.verdictLabel(['seller']), '');

  // A malformed primary spelling cannot shadow the
  // well-formed older alias beside it.
  const aliased = F.normDeal(rawDeal({
    milestones: [{
      title: true, name: 'Real', criteria: 123,
      description: 'Desc', state: 'OPEN', amount_wei: '1',
    }],
  }));
  assert.equal(aliased.milestones[0].title, 'Real');
  assert.equal(aliased.milestones[0].criteria, 'Desc');

  // Activity identity text judges the same way: an array
  // actor/detail names no follow.
  const follow = {
    seq: 1, ts: NOW, action: 'seller_followed',
    actor: [BUYER], detail: [`seller=${SELLER}`],
  };
  assert.equal(F.buildFollowing([follow], BUYER).total, 0);
  const audit = F.buildAuditLog([{
    seq: 1, ts: NOW, deal_id: 7, milestone_index: 0,
    action: ['deal_created'], actor: [BUYER],
    detail: ['amount_wei=1'],
  }], 7);
  assert.equal(audit.entries[0].action, '');
  assert.equal(audit.entries[0].actor, '');
  assert.equal(audit.entries[0].detail, '');
});

// result_recorded read through !!, so "false" recorded a
// result and switched the review action on; only a boolean
// flag stands, anything else derives from state/outcome
// the way the SDK already judges it.
test('result_recorded is a boolean only as written', () => {
  assert.equal(F.milestoneResultRecorded({
    state: 'OPEN', result_recorded: 'false',
  }), false);
  assert.equal(F.milestoneResultRecorded({
    state: 'RELEASED', result_recorded: 'false',
  }), true);
  assert.equal(F.milestoneResultRecorded({
    state: 'RELEASED', result_recorded: false,
  }), false);
});

// Milestone rows name the position in the deal, not a
// spliced index field: a batch accept against index 99
// (or a statement row naming it) signs/exports against a
// milestone the deal does not carry.
test('milestone rows name their position', () => {
  const deal = {
    id: 1, buyer: BUYER, seller: SELLER, sellerAssigned: true,
    sellerAccepted: true, state: 'OPEN', title: 'Work',
    createdAt: NOW, deliveryWindow: 604800,
    milestones: [
      { index: 99, title: 'A', state: 'RELEASED',
        amountWei: '5', partialReleasedWei: '0',
        originalAmountWei: '5', sellerPercent: 100,
        overallSellerPercent: 100, closedAt: NOW },
      { index: 99, title: 'B', state: 'DELIVERED',
        amountWei: '6', partialReleasedWei: '0',
        originalAmountWei: '6', deliveryVersion: 1,
        reviewDeadline: NOW + 3600 },
    ],
  };
  const statement = F.buildStatement([deal], BUYER);
  assert.deepEqual(
    statement.rows.map((r) => r.milestone_index), [0, 1]);
  const batch = F.buildBatchActions([deal], BUYER, NOW);
  const accept = batch.groups.find(
    (g) => g.action === 'accept_delivery');
  assert.equal(accept.items[0].milestoneIndex, 1);
  assert.equal(accept.chunks[0].itemsJson, JSON.stringify([{
    deal_id: 1, milestone_index: 1,
    expected_delivery_version: 1,
  }]));

  const values = F.templateFormValues({
    title: ['Work'], criteria: true,
    delivery_window_seconds: [604800],
    milestones: [{ title: 'M', criteria: 'C',
      amount_wei: '1000' }],
    total_amount_wei: '1000',
  }, BUYER);
  assert.equal(values.title, '');
  assert.equal(values.criteria, '');
  assert.equal(values.deliveryWindow, '0');
});
