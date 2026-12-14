// Round-67 audit: a repeated deal page (offset ignored
// upstream) fed the offline derivations twice -- the
// statement double-counted the ledger, reviews and
// reminders duplicated their rows, and buildBatchActions
// chunked the same deal twice and then threw its own
// duplicate-plan refusal instead of offering the action
// once. Price guidance already deduped by deal id; the
// remaining derivations now judge identity the same way,
// and the identity/text fields they carry are validated
// as written instead of riding through unchecked.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildBatchActions,
  buildDealTemplate,
  buildReminders,
  buildSellerReviews,
  buildStatement,
} from '../src/index.js';

const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const NOW = 1_700_000_000;

function deal(over = {}) {
  return {
    deal_id: 7, buyer: BUYER, seller: SELLER,
    seller_assigned: true, seller_accepted: true,
    state: 'OPEN', title: 'Work', created_at: NOW,
    delivery_window_seconds: 604800,
    milestones: [{
      index: 0, title: 'M', state: 'OPEN',
      amount_wei: '1000', original_amount_wei: '1000',
      activated_at: NOW, first_activated_at: NOW,
      delivery_deadline: NOW + 3600,
    }],
    ...over,
  };
}

test('a repeated deal contributes once everywhere', () => {
  const d = deal();
  const statement = buildStatement([d, d], BUYER);
  assert.equal(statement.total_rows, 1);
  assert.equal(
    statement.totals.buyer.original_amount_wei, '1000');

  // Used to throw "items lists deal 7 twice".
  const batch = buildBatchActions([d, d], BUYER,
    { nowSeconds: NOW });
  const cancel = batch.groups.find((g) => g.action === 'cancel');
  assert.equal(cancel.total, 1);
  assert.equal(cancel.total_amount_wei, '1000');
  assert.equal(cancel.chunks[0].items_json,
    JSON.stringify([{ deal_id: 7 }]));

  assert.equal(buildReminders([d, d], SELLER,
    { nowSeconds: NOW }).total, 1);

  const reviewed = deal({
    milestones: [{
      index: 0, title: 'M', state: 'RELEASED',
      amount_wei: '1000', original_amount_wei: '1000',
      result_recorded: true, review_text: 'Great',
      review_at: NOW + 100, closed_at: NOW,
      overall_seller_percent: 100,
    }],
  });
  assert.equal(
    buildSellerReviews([reviewed, reviewed], SELLER).total, 1);
});

test('identity fields are judged as written', () => {
  assert.throws(
    () => buildStatement([deal({ deal_id: '7' })], BUYER),
    /deal_id/);
  assert.throws(
    () => buildStatement([deal({
      milestones: [{ ...deal().milestones[0], index: '0' }],
    })], BUYER),
    /index/);
  assert.throws(
    () => buildSellerReviews([deal({
      deal_id: [7],
      milestones: [{
        index: 0, title: 'M', state: 'RELEASED',
        amount_wei: '1000', result_recorded: true,
        review_text: 'Great', review_at: NOW,
        closed_at: NOW, overall_seller_percent: 100,
      }],
    })], SELLER),
    /deal_id/);
  assert.equal(buildReminders([deal({ deal_id: '7' })],
    SELLER, { nowSeconds: NOW }).total, 0);

  // A negative milestone index names no milestone; the
  // batch item falls back to the position instead of
  // chunking an item the plan builder would refuse.
  const delivered = deal({
    milestones: [{
      index: -1, title: 'M', state: 'DELIVERED',
      amount_wei: '1000', delivery_version: 1,
      review_deadline: NOW + 3600,
    }],
  });
  const batch = buildBatchActions([delivered], BUYER,
    { nowSeconds: NOW });
  const accept = batch.groups.find(
    (g) => g.action === 'accept_delivery');
  assert.equal(accept.items[0].milestone_index, 0);
});

test('template and review text is text only as written', () => {
  assert.throws(
    () => buildDealTemplate(deal({ title: ['Work'] })),
    /title/);
  assert.throws(
    () => buildDealTemplate(deal({
      milestones: [{ ...deal().milestones[0], index: '0' }],
    })),
    /index/);
  assert.throws(
    () => buildDealTemplate(deal({ deal_id: '7' })),
    /deal_id/);
  const unnamed = deal();
  delete unnamed.deal_id;
  assert.equal(buildDealTemplate(unnamed).source_deal_id, -1);

  assert.throws(
    () => buildSellerReviews([deal({
      title: ['Work'],
      milestones: [{
        index: 0, title: 'M', state: 'RELEASED',
        amount_wei: '1000', result_recorded: true,
        review_text: 'Great', review_at: NOW,
        closed_at: NOW, overall_seller_percent: 100,
      }],
    })], SELLER),
    /title/);

  // A malformed dispute_response does not suppress the
  // seller's response row, and a malformed state names
  // no listing.
  const disputed = deal({
    milestones: [{
      index: 0, title: 'M', state: 'DISPUTED',
      amount_wei: '1000', dispute_response: ['filed'],
      judge_deadline: NOW + 86400, judge_next_at: NOW + 3600,
    }],
  });
  const kinds = buildReminders([disputed], SELLER,
    { nowSeconds: NOW }).reminders.map((r) => r.kind);
  assert.ok(kinds.includes('dispute_response_due'));
  assert.equal(buildReminders([deal({
    state: ['LISTED'], seller_assigned: false,
    listing_deadline: NOW + 3600,
  })], BUYER, { nowSeconds: NOW }).total, 0);
});
