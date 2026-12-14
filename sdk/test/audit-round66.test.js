// Round-66 audit: the activity derivations that rebuild
// standing state from the log (saved searches, following,
// availability, spending limits) sorted by Number(seq),
// so a malformed seq -- true, ["2"], "2", "0x2" -- named
// a replay position the contract never wrote (an
// unfollow landing before the follow it removes, a
// cleared mark reviving), and a page-overlap duplicate
// applied twice, spending a rolling change cap again.
// Seq is the log's identity: the safe integer the
// activity view carries, deduped, as the audit log
// already judges its trail.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildBuyerSpendingLimits,
  buildFollowerCount,
  buildFollowing,
  buildSavedSearches,
  buildSellerAvailability,
} from '../src/index.js';

const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
const DAY = 86400;
const NOW = 1_800_000_000;

test('following replay judges and dedupes seq', () => {
  const follow = (seq, ts) => ({
    seq, ts, action: 'seller_followed', actor: BUYER,
    detail: `seller=${SELLER}`,
  });
  const unfollow = (seq, ts) => ({
    seq, ts, action: 'seller_unfollowed', actor: BUYER,
    detail: `seller=${SELLER}`,
  });
  for (const bad of [['2'], '2', true, '0x2', 2.5, -1]) {
    const log = [follow(bad, 500), unfollow(1, 400)];
    assert.equal(buildFollowing(log, BUYER).total, 0,
      JSON.stringify(bad));
    assert.equal(buildFollowerCount(log, SELLER), 0,
      JSON.stringify(bad));
  }
  // A duplicated entry applies once, at its first spelling.
  assert.deepEqual(
    buildFollowing([follow(1, 100), unfollow(1, 200)],
      BUYER).following,
    [{ seller: SELLER, followed_at: 100 }]);
  // Well-formed seq still replays in log order.
  assert.equal(
    buildFollowing([follow(2, 500), unfollow(1, 400)],
      BUYER).total,
    1);
  // A non-object entry is still the caller's error.
  assert.throws(() => buildFollowing([null], BUYER),
    /activity entries must be objects/);
});

test('availability and spending replays judge seq', () => {
  const setMark = (seq) => ({
    seq, ts: NOW, action: 'seller_availability_set',
    actor: SELLER,
    detail: `seller=${SELLER} `
      + `unavailable_until=${NOW + 7 * DAY} note_hex=`,
  });
  for (const bad of [['1'], '1', true]) {
    assert.equal(
      buildSellerAvailability([setMark(bad)], SELLER,
        { nowSeconds: NOW }).available,
      true, JSON.stringify(bad));
  }
  assert.equal(
    buildSellerAvailability([setMark(1)], SELLER,
      { nowSeconds: NOW }).available,
    false);

  const GEN = 10n ** 18n;
  const setCaps = (seq) => ({
    seq, ts: NOW, action: 'buyer_spending_limits_set',
    actor: BUYER,
    detail: `buyer=${BUYER} per_deal_max_wei=${GEN} `
      + `window_max_wei=${GEN * 2n} pending_effective_at=0`,
  });
  for (const bad of [['1'], '1', true]) {
    assert.equal(
      buildBuyerSpendingLimits([setCaps(bad)], BUYER,
        { nowSeconds: NOW }).limited,
      false, JSON.stringify(bad));
  }
  assert.equal(
    buildBuyerSpendingLimits([setCaps(1)], BUYER,
      { nowSeconds: NOW }).limited,
    true);
  // A duplicated creation counts its spend once.
  const create = {
    seq: 2, ts: NOW, action: 'open_deal_created',
    actor: BUYER, detail: `milestones=1 amount_wei=${GEN}`,
  };
  const view = buildBuyerSpendingLimits(
    [setCaps(1), create, { ...create }], BUYER,
    { nowSeconds: NOW });
  assert.equal(view.window_used_wei, GEN.toString());
});

test('saved-search replay judges seq', () => {
  const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
  const saved = (seq) => ({
    seq, ts: NOW, action: 'search_saved', actor: BUYER,
    detail: `owner=${BUYER} name_hex=${hex('Logo work')} `
      + `query_hex=${hex('logo')} tag=none state=any `
      + 'sort=newest min_amount_wei=0 max_amount_wei=0',
  });
  for (const bad of [['1'], '1', true]) {
    assert.equal(buildSavedSearches([saved(bad)], BUYER).total,
      0, JSON.stringify(bad));
  }
  assert.equal(buildSavedSearches([saved(1)], BUYER).total, 1);
});
