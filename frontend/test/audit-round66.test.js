import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';

// Round 65 judged wei amounts as written; counts,
// deadlines and percents still read through Number(),
// which coerces true to 1, ["1800000000"] to a deadline,
// "0x15180" to a delivery window and an object through
// its valueOf -- a malformed payload invented the deal
// id, listing deadline and delivery version the page
// then acted on.
test('num judges counts and deadlines as written', () => {
  for (const bad of [true, false, ['42'], '0x2a', '0b101',
    '1e3', '+42', '', '  ', null, undefined, NaN, Infinity,
    { valueOf: () => 42 }]) {
    assert.equal(F.num(bad, 7), 7, JSON.stringify(bad));
  }
  // The spellings payloads and dataset attributes carry.
  assert.equal(F.num(42), 42);
  assert.equal(F.num('42'), 42);
  assert.equal(F.num(' 42 '), 42);
  assert.equal(F.num('-1', 7), -1);
  assert.equal(F.num(4.5), 4.5);
  assert.equal(F.num('4.5'), 4.5);
  assert.equal(F.num(42n), 42);

  const deal = F.normDeal({
    deal_id: true, state: 'LISTED', buyer: BUYER,
    seller: SELLER, listing_deadline: ['1800000000'],
    delivery_window_seconds: '0x15180',
    created_at: { valueOf: () => 1700000000 },
    milestones: [{
      state: 'DELIVERED', amount_wei: '1000',
      delivery_version: ['2'],
      review_deadline: '0x6b49d200',
      seller_percent: [50], confidence: true,
    }],
  });
  assert.equal(deal.id, 0);
  assert.equal(deal.listingDeadline, 0);
  assert.equal(deal.deliveryWindow, 0);
  assert.equal(deal.createdAt, 0);
  assert.equal(deal.milestones[0].deliveryVersion, 0);
  assert.equal(deal.milestones[0].reviewDeadline, 0);
  assert.equal(deal.milestones[0].confidence, 0);

  // The time and count renderers judge the same way.
  assert.equal(F.fmtTs(['1800000000']), '—');
  assert.equal(F.isoTs(true), '');
  assert.equal(F.leftText(['1800000000']), '');
  assert.equal(F.windowText(true), '');
  assert.equal(F.windowText(['604800']), '');
  assert.deepEqual(F.splitWei('1000', [50]),
    { sellerWei: '0', buyerWei: '1000', percent: 0 });
  assert.equal(F.fmtCount(true), '—');
  assert.equal(F.fmtCount(1e21), '1,000,000,000,000,000,000,000');
  assert.equal(F.fmtCount('1234567'), '1,234,567');
});

// Payload booleans read through !!, and "false", "0" and
// [] are all truthy: a malformed paused / disputed /
// seller_accepted stood as true and switched on the
// buttons it gates, while seller_available: "false"
// read as available through !== false.
test('payload booleans are true only as written', () => {
  const deal = F.normDeal({
    deal_id: 1, state: 'LISTED', buyer: BUYER,
    seller: SELLER, seller_assigned: 'false',
    seller_accepted: 'false', paused: 'false',
    cancel_requested: [], accept_expired: '0',
    seller_available: 'false',
    milestones: [{
      state: 'OPEN', amount_wei: '1', disputed: 'false',
      ever_disputed: 'false',
      review_timeout_released: 'false',
    }],
  });
  assert.equal(deal.sellerAssigned, false);
  assert.equal(deal.sellerAccepted, false);
  assert.equal(deal.paused, false);
  assert.equal(deal.cancelRequested, false);
  assert.equal(deal.acceptExpired, false);
  assert.equal(deal.sellerAvailable, false);
  assert.equal(deal.milestones[0].disputed, false);
  assert.equal(deal.milestones[0].everDisputed, false);
  assert.equal(deal.milestones[0].reviewTimeoutReleased, false);

  const standing = F.normDeal({
    deal_id: 1, state: 'OPEN', buyer: BUYER, seller: SELLER,
    seller_assigned: true, seller_accepted: true,
    paused: true, seller_available: true,
    milestones: [{ state: 'OPEN', amount_wei: '1' }],
  });
  assert.equal(standing.sellerAssigned, true);
  assert.equal(standing.sellerAccepted, true);
  assert.equal(standing.paused, true);
  assert.equal(standing.sellerAvailable, true);
  // Absent seller_available still reads available, as on
  // the deployments that predate the field.
  const older = F.normDeal({
    deal_id: 1, state: 'OPEN', buyer: BUYER, seller: SELLER,
    milestones: [{ state: 'OPEN', amount_wei: '1' }],
  });
  assert.equal(older.sellerAvailable, true);
});

// Activity replays sorted by Number(seq): a follow at
// seq ["2"] landed after the unfollow at seq 1 and stood
// as a bookmark nobody kept, and a page-overlap duplicate
// applied twice. Seq is the log's identity, judged as
// written and deduped, as the audit log already does.
test('activity replay judges and dedupes seq', () => {
  const follow = (seq, ts) => ({
    seq, ts, action: 'seller_followed', actor: BUYER,
    detail: `seller=${SELLER}`,
  });
  const unfollow = (seq, ts) => ({
    seq, ts, action: 'seller_unfollowed', actor: BUYER,
    detail: `seller=${SELLER}`,
  });
  for (const bad of [['2'], true, '0x2', 2.5, -1]) {
    assert.equal(
      F.buildFollowing([follow(bad, 500), unfollow(1, 400)],
        BUYER).total,
      0, JSON.stringify(bad));
  }
  // A duplicated entry applies once, at its first spelling.
  assert.deepEqual(
    F.buildFollowing([follow(1, 100), unfollow(1, 200)],
      BUYER).following,
    [{ seller: SELLER, followed_at: 100 }]);
  // The decimal-string spelling num() accepts still reads.
  assert.equal(
    F.buildFollowing([follow('2', 500), unfollow(1, 400)],
      BUYER).total,
    1);
});
