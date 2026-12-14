// Round-65 audit: the bare-credential redaction still
// missed the issuers an agent stack quotes back (npm,
// Hugging Face, Shopify, SendGrid, DigitalOcean, Groq,
// xAI, Perplexity, Linear, Supabase, Square, a Google
// OAuth access token), so an upstream failure naming the
// key it rejected rode into caller logs verbatim; and
// buildBatchActions read counts/deadlines/amounts through
// Number()/BigInt() coercion, so a malformed deal row
// (true, ["10"], "0x10") could name a deadline, delivery
// version or refundable amount the contract never wrote
// and the batch chunks were built on those invented terms.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildBatchActions,
  sanitizeErrorMessage,
} from '../src/index.js';

test('sanitizer redacts more bare provider credentials', () => {
  const secrets = [
    'npm_' + 'A1'.repeat(18),
    'hf_' + 'B2'.repeat(17),
    'shpat_' + 'c3'.repeat(16),
    'shpss_' + 'd4'.repeat(16),
    'SG.' + 'E5'.repeat(11) + '.' + 'F6'.repeat(21) + 'x',
    'dop_v1_' + 'a7'.repeat(32),
    'gsk_' + 'G8'.repeat(20),
    'xai-' + 'H9'.repeat(20),
    'pplx-' + 'I1'.repeat(20),
    'lin_api_' + 'J2'.repeat(20),
    'sbp_' + 'b3'.repeat(20),
    'sq0atp-' + 'K4'.repeat(11),
    'ya29.' + 'L5'.repeat(20),
  ];
  for (const secret of secrets) {
    const out = sanitizeErrorMessage(
      `upstream rejected ${secret} retrying`);
    assert.ok(!out.includes(secret), out);
    assert.ok(out.includes('[redacted]'), out);
  }
  for (const text of [
    'the npm_ prefix is documented',
    'hf_ tokens start with hf_',
    'a lin_api_ key is required',
  ]) {
    assert.equal(sanitizeErrorMessage(text), text);
  }
});

const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const DAY = 86400;
const NOW = 1_800_000_000;

function deal(id, state, milestoneExtra = {}, extra = {}) {
  return {
    deal_id: id, title: `Deal ${id}`, buyer: BUYER,
    seller: SELLER, seller_assigned: true,
    seller_accepted: true, state, paused: false,
    listing_deadline: 0, accept_deadline: 0, pause_deadline: 0,
    delivery_window_seconds: 7 * DAY,
    milestones: [{
      index: 0, title: 'Part 1', state: 'OPEN',
      amount_wei: '1000', delivery_version: 0,
      activated_at: NOW - DAY, first_activated_at: NOW - DAY,
      review_deadline: 0, judge_deadline: 0, ...milestoneExtra,
    }],
    ...extra,
  };
}

test('buildBatchActions judges counts and wei as written', () => {
  // A hex amount is not 16 wei of refundable escrow; the
  // cancel row stands (eligibility is state-based) at 0.
  const hexAmount = buildBatchActions(
    [deal(1, 'OPEN', { amount_wei: '0x10' })],
    BUYER, { nowSeconds: NOW });
  const cancel = hexAmount.groups
    .find((g) => g.action === 'cancel');
  assert.equal(cancel.items[0].amount_wei, '0');
  assert.equal(cancel.total_amount_wei, '0');
  // A boolean/array/string deadline is not a lapsed one:
  // no expire row is invented from a coerced instant.
  for (const bad of [true, [NOW - 1], String(NOW - 1),
    '0x' + (NOW - 1).toString(16)]) {
    const out = buildBatchActions(
      [deal(2, 'LISTED', { state: 'PENDING' }, {
        seller_assigned: false, seller_accepted: false,
        listing_deadline: bad,
      })],
      BUYER, { nowSeconds: NOW });
    const expire = out.groups.find((g) => g.action === 'expire');
    assert.equal(expire.total, 0, JSON.stringify(bad));
  }
  // A coerced delivery version never names the version an
  // accept_delivery chunk confirms against.
  const badVersion = buildBatchActions(
    [deal(3, 'DELIVERED', {
      state: 'DELIVERED', delivery_version: '2',
      review_deadline: NOW + DAY,
    })],
    BUYER, { nowSeconds: NOW });
  const accept = badVersion.groups
    .find((g) => g.action === 'accept_delivery');
  assert.equal(accept.items[0].expected_delivery_version, 0);
  // A coerced deal id names no deal the batch may act on.
  for (const badId of ['1', true, [1]]) {
    const out = buildBatchActions(
      [{ ...deal(1, 'OPEN'), deal_id: badId }],
      BUYER, { nowSeconds: NOW });
    assert.equal(
      out.groups.find((g) => g.action === 'cancel').total, 0,
      JSON.stringify(badId));
  }
  // The spellings the deal view does write still read.
  const good = buildBatchActions(
    [deal(4, 'DELIVERED', {
      state: 'DELIVERED', delivery_version: 2,
      review_deadline: NOW + DAY, amount_wei: ' 1000 ',
    })],
    BUYER, { nowSeconds: NOW });
  const goodAccept = good.groups
    .find((g) => g.action === 'accept_delivery');
  assert.equal(goodAccept.items[0].expected_delivery_version, 2);
  assert.equal(goodAccept.items[0].amount_wei, '1000');
});
