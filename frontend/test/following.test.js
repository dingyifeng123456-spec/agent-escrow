// Round 46: saved sellers -- the following helpers
// (activity replay, standing-state check), copy in both
// languages, and the app wiring (capability-gated follow
// button on the seller profile, own following list, modal
// sends, activity labels).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const BUYER_B = '0x3333333333333333333333333333333333333333';
const SELLER = '0x1111111111111111111111111111111111111111';
const SELLER_B = '0x4444444444444444444444444444444444444444';
const ZERO = '0x0000000000000000000000000000000000000000';

let seq = 0;
function entry(action, actor, seller, ts = 1_700_000_000) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action, actor, detail: `seller=${seller}`,
  };
}

test('buildFollowing replays newest first, unfollow removes', () => {
  seq = 0;
  const log = [
    entry('seller_followed', BUYER, SELLER, 100),
    entry('seller_followed', BUYER, SELLER_B, 200),
    entry('seller_followed', BUYER_B, SELLER, 300),
    entry('seller_unfollowed', BUYER, SELLER, 400),
    entry('seller_followed', BUYER, SELLER, 500),
  ];
  const page = F.buildFollowing(log, BUYER);
  assert.equal(page.follower, BUYER);
  assert.equal(page.total, 2);
  assert.deepEqual(page.following, [
    { seller: SELLER, followed_at: 500 },
    { seller: SELLER_B, followed_at: 200 },
  ]);
  assert.equal(F.isFollowingSeller(page, SELLER), true);
  assert.equal(F.isFollowingSeller(page, BUYER_B), false);
  assert.equal(F.isFollowingSeller(null, SELLER), false);
  assert.equal(F.buildFollowing([], BUYER).total, 0);
  // Interface 27: a checksum-cased seller spelling is
  // the same identity -- no duplicate follow, no
  // stranded unfollow, rows read lowercase.
  seq = 0;
  const casedSeller = '0xF58cCa1cC3eAa6643D0eCd471fCdC30a014C2623';
  const cased = [
    entry('seller_followed', BUYER, casedSeller, 100),
    entry('seller_followed', BUYER,
      casedSeller.toLowerCase(), 200),
  ];
  assert.deepEqual(F.buildFollowing(cased, BUYER).following, [
    { seller: casedSeller.toLowerCase(), followed_at: 100 },
  ]);
  cased.push(
    entry('seller_unfollowed', BUYER, casedSeller, 300));
  assert.equal(F.buildFollowing(cased, BUYER).total, 0);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.canonicalFollowIdentity,
    27);
  // What the contract would refuse is ignored, not repaired.
  seq = 0;
  const poisoned = [
    entry('seller_followed', BUYER, BUYER),
    entry('seller_followed', BUYER, ZERO),
    entry('seller_followed', BUYER, SELLER, 100),
    entry('seller_followed', BUYER, SELLER, 200),
    entry('seller_unfollowed', BUYER, SELLER_B),
    entry('deal_created', BUYER, SELLER_B),
  ];
  assert.deepEqual(F.buildFollowing(poisoned, BUYER).following, [
    { seller: SELLER, followed_at: 100 },
  ]);
  assert.equal(F.MAX_FOLLOWING, 200);
});

test('following capability gates on interface 10', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.sellerFollowing, 10);
  assert.equal(F.featureAvailable(10, 'sellerFollowing'), true);
  assert.equal(F.featureAvailable(9, 'sellerFollowing'), false);
  assert.equal(F.featureAvailable(null, 'sellerFollowing'), null);
});

test('following copy exists in both languages', () => {
  for (const key of [
    'sellerFollowers', 'followSeller', 'unfollowSeller',
    'followNote', 'followingTitle', 'followingEmpty',
    'followingFail', 'followingSince', 'modalFollowTitle',
    'modalFollowDesc', 'modalUnfollowTitle',
    'modalUnfollowDesc', 'receiptFollowed',
    'receiptUnfollowed', 'evSellerFollowed',
    'evSellerUnfollowed', 'methodFollowSeller',
    'methodUnfollowSeller',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
    assert.notEqual(F.I18N.en[key], F.I18N.zh[key], `${key} translated`);
  }
});

test('following wiring is in the app', () => {
  const app = readSource('app.js');
  // Profile reads the standing list beside stats/history,
  // capability-gated, both pages of the 200 cap.
  assert.match(app, /get_following/);
  assert.match(app, /"sellerFollowing"/);
  assert.match(app, /isFollowingSeller\(followingPage,s\.address\)/);
  // Button state, follower tile and own list render.
  assert.match(app, /id="followSellerBtn"/);
  assert.match(app, /aria-pressed=/);
  assert.match(app, /"follower_count"/);
  assert.match(app, /seller-following/);
  assert.match(app, /followingTitle/);
  // Modal sends the exact contract methods; activity and
  // pending labels name them in plain language.
  assert.match(app, /"unfollow_seller":"follow_seller"/);
  assert.match(app, /followSellerAction\(s\.address,followingThis\)/);
  assert.match(app, /seller_followed:"evSellerFollowed"/);
  assert.match(app, /seller_unfollowed:"evSellerUnfollowed"/);
  assert.match(app, /follow_seller:"methodFollowSeller"/);
  const styles = readSource('styles.css');
  assert.match(styles, /\.seller-following/);
});
