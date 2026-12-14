'use strict';

// Saved sellers: the following list behind follow_seller /
// unfollow_seller (interface 10), derived from the indexed
// activity log -- the contract's get_following rows, newest
// follow first. A follow is a public bookmark only: it moves
// no reputation number, clears no rating floor and reserves
// nothing, so this derivation feeds no average either.
//
// Entries apply in seq order (the order they landed
// on-chain). Anything the contract would have refused -- a
// self-follow, a duplicate follow, an unfollow of a seller
// not followed, a follow past the 200 cap, a malformed
// seller -- is ignored rather than repaired, so a poisoned
// or legacy entry cannot invent a bookmark nobody made.

const { isAddress, ZERO_ADDRESS } = require('./normalize');

const MAX_FOLLOWING = 200;

function followedSeller(entry) {
  const detail = String((entry && entry.detail) || '');
  const match = /(?:^|\s)seller=(0x[0-9a-fA-F]{40})(?:\s|$)/.exec(detail);
  return match ? match[1].toLowerCase() : null;
}

// The standing follow state after replaying entries:
// follower -> Map(seller -> {seller, followed_at, seq}).
function replayFollows(entries) {
  const byFollower = new Map();
  const ordered = [...(entries || [])]
    .filter((entry) => entry && typeof entry === 'object')
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  for (const entry of ordered) {
    if (entry.action !== 'seller_followed'
      && entry.action !== 'seller_unfollowed') continue;
    const follower = typeof entry.actor === 'string'
      && isAddress(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    const seller = followedSeller(entry);
    if (!follower || !seller) continue;
    if (follower === ZERO_ADDRESS || seller === ZERO_ADDRESS) continue;
    if (follower === seller) continue;
    let follows = byFollower.get(follower);
    if (!follows) {
      follows = new Map();
      byFollower.set(follower, follows);
    }
    if (entry.action === 'seller_followed') {
      if (follows.has(seller)) continue;
      if (follows.size >= MAX_FOLLOWING) continue;
      follows.set(seller, {
        seller,
        followed_at: Number.isSafeInteger(entry.ts) && entry.ts > 0
          ? entry.ts
          : 0,
        seq: Number.isSafeInteger(entry.seq) ? entry.seq : 0,
      });
    } else {
      follows.delete(seller);
    }
  }
  return byFollower;
}

// One follower's saved sellers, newest follow first, paged
// the way get_following pages them (total counts every
// active follow).
function buildFollowing(entries, address, { offset = 0, limit = 50 } = {}) {
  const follower = String(address || '').toLowerCase();
  const follows = replayFollows(entries).get(follower);
  const rows = follows
    ? [...follows.values()]
      .sort((a, b) => b.seq - a.seq || b.followed_at - a.followed_at)
      .map(({ seller, followed_at }) => ({ seller, followed_at }))
    : [];
  const start = Math.max(0, offset);
  return {
    follower,
    total: rows.length,
    offset: start,
    limit,
    following: rows.slice(start, start + limit),
  };
}

// How many followers currently save this seller -- the
// follower_count get_seller_stats serves, derived the same
// way. A bookmark count only.
function buildFollowerCount(entries, address) {
  const seller = String(address || '').toLowerCase();
  let count = 0;
  for (const follows of replayFollows(entries).values()) {
    if (follows.has(seller)) count += 1;
  }
  return count;
}

module.exports = {
  buildFollowing,
  buildFollowerCount,
  replayFollows,
  MAX_FOLLOWING,
};
