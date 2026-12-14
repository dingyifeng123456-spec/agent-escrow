'use strict';

// Buyer spending limits: the per-deal and rolling-24-hour
// caps behind set_buyer_spending_limits /
// clear_buyer_spending_limits (interface 16), replayed from
// the indexed activity log -- the contract's
// get_buyer_spending_limits row. Lowering a cap lands at the
// entry's instant; raising or clearing one lands 24 hours
// later as a pending pair, so a compromised agent key cannot
// lift its own ceiling and spend in the same session. The
// window counts gross funded amounts (the amount_wei the
// creation entries carry) in hourly buckets; a refund never
// hands allowance back.
//
// Entries apply in seq order (the order they landed
// on-chain). Anything the contract would have refused -- a
// cap set by someone else, a pending instant that does not
// match the raise rule, an identical re-set, a clear with
// nothing standing, a change past the rolling
// 20-per-30-days cap, a creation past the standing caps, a
// malformed detail -- is ignored rather than repaired, so
// a poisoned or legacy entry cannot invent a ceiling (or a
// spend) nobody made. Two safe-direction changes are exempt
// from that cap (interface 22): cancelling a pending raise
// by naming the standing caps again, and entering the
// emergency freeze (a per-deal cap below the minimum
// escrow, no dimension raised, not already frozen). Each
// still records a change instant, so neither can cycle. Creations from deployments that did
// not carry amount_wei in the detail contribute no usage:
// the mirror states what the log proves.

const { isAddress, ZERO_ADDRESS } = require('./normalize');

const SPENDING_WINDOW_SECONDS = 24 * 60 * 60;
const SPEND_BUCKET_SECONDS = 60 * 60;
const SPENDING_LIMIT_INCREASE_DELAY_SECONDS = 24 * 60 * 60;
const MAX_SPENDING_LIMIT_CHANGES = 20;
const SPENDING_LIMIT_CHANGE_WINDOW_SECONDS = 30 * 24 * 60 * 60;
// Contract MIN_ESCROW_AMOUNT_WEI: a per-deal cap below it
// freezes new deals (the emergency stop).
const MIN_ESCROW_AMOUNT_WEI = 10_000_000_000_000_000n;

function detailField(detail, name) {
  const match = new RegExp(
    `(?:^|\\s)${name}=([^\\s]*)(?:\\s|$)`,
  ).exec(String(detail || ''));
  return match ? match[1] : null;
}

function weiField(detail, name) {
  const raw = detailField(detail, name);
  if (raw === null || !/^\d+$/.test(raw)) return null;
  return BigInt(raw);
}

function isRaise(current, next) {
  // Zero is no cap: from a cap, zero (or anything above it)
  // raises; from no cap, any finite cap lowers.
  return current > 0n && (next === 0n || next > current);
}

// The standing caps and window usage after replaying
// entries, judged at nowSeconds the way
// get_buyer_spending_limits judges them: a pending raise
// whose delay has lapsed reads as the standing caps, and
// buckets count until their whole hour leaves the window.
function buildBuyerSpendingLimits(entries, address, nowSeconds) {
  const buyer = String(address || '').toLowerCase();
  const now = Number.isSafeInteger(nowSeconds) && nowSeconds > 0
    ? nowSeconds
    : Math.floor(Date.now() / 1000);
  const ordered = [...(entries || [])]
    .filter((entry) => entry && typeof entry === 'object')
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  let perDeal = 0n;
  let window = 0n;
  let pending = null;
  let pendingAt = 0;
  let setAt = 0;
  const changes = [];
  const buckets = new Map(); // bucket start -> wei funded

  const promote = (at) => {
    if (pending && pendingAt > 0 && pendingAt <= at) {
      perDeal = pending[0];
      window = pending[1];
      pending = null;
      pendingAt = 0;
    }
  };
  const usedAt = (at) => {
    let used = 0n;
    for (const [start, amount] of buckets) {
      if (start + SPEND_BUCKET_SECONDS
        > at - SPENDING_WINDOW_SECONDS) {
        used += amount;
      }
    }
    return used;
  };

  for (const entry of ordered) {
    const isLimit = entry.action === 'buyer_spending_limits_set'
      || entry.action === 'buyer_spending_limits_cleared';
    const isCreate = entry.action === 'deal_created'
      || entry.action === 'open_deal_created';
    if (!isLimit && !isCreate) continue;
    const actor = typeof entry.actor === 'string'
      && isAddress(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    if (!actor || actor === ZERO_ADDRESS || actor !== buyer) continue;
    const ts = Number.isSafeInteger(entry.ts) && entry.ts > 0
      ? entry.ts
      : 0;
    if (!ts) continue;
    promote(ts);
    if (isCreate) {
      const amount = weiField(entry.detail, 'amount_wei');
      if (amount === null || amount === 0n) continue;
      // A creation past the standing caps never landed
      // on-chain; it proves no spend here either.
      if (perDeal > 0n && amount > perDeal) continue;
      if (window > 0n && usedAt(ts) + amount > window) continue;
      const start = Math.floor(ts / SPEND_BUCKET_SECONDS)
        * SPEND_BUCKET_SECONDS;
      buckets.set(start, (buckets.get(start) || 0n) + amount);
      continue;
    }
    const named = detailField(entry.detail, 'buyer');
    if (!named || !isAddress(named)
      || named.toLowerCase() !== buyer) continue;
    const nextPerDeal = weiField(entry.detail, 'per_deal_max_wei');
    const nextWindow = weiField(entry.detail, 'window_max_wei');
    const nextPendingAt = detailField(
      entry.detail, 'pending_effective_at',
    );
    if (nextPerDeal === null || nextWindow === null
      || !/^\d+$/.test(nextPendingAt || '')) continue;
    if (entry.action === 'buyer_spending_limits_cleared'
      && (nextPerDeal !== 0n || nextWindow !== 0n)) continue;
    if (entry.action === 'buyer_spending_limits_cleared'
      && perDeal === 0n && window === 0n && !pending) continue;
    if (pending && nextPerDeal === pending[0]
      && nextWindow === pending[1]) continue;
    if (!pending && nextPerDeal === perDeal
      && nextWindow === window) continue;
    const raisePerDeal = isRaise(perDeal, nextPerDeal);
    const raiseWindow = isRaise(window, nextWindow);
    const raise = raisePerDeal || raiseWindow;
    const expectedPendingAt = raise
      ? ts + SPENDING_LIMIT_INCREASE_DELAY_SECONDS
      : 0;
    if (Number(nextPendingAt) !== expectedPendingAt) continue;
    // Safe-direction exemptions (interface 22), mirroring
    // the contract: cancelling a pending raise, or entering
    // the emergency freeze from a state not already frozen.
    const cancelsPending = Boolean(pending)
      && nextPerDeal === perDeal && nextWindow === window;
    const entersFreeze = !raisePerDeal && !raiseWindow
      && nextPerDeal > 0n && nextPerDeal < MIN_ESCROW_AMOUNT_WEI
      && !(perDeal > 0n && perDeal < MIN_ESCROW_AMOUNT_WEI);
    while (changes.length
      && changes[0] <= ts - SPENDING_LIMIT_CHANGE_WINDOW_SECONDS) {
      changes.shift();
    }
    if (!cancelsPending && !entersFreeze
      && changes.length >= MAX_SPENDING_LIMIT_CHANGES) continue;
    perDeal = isRaise(perDeal, nextPerDeal) ? perDeal : nextPerDeal;
    window = isRaise(window, nextWindow) ? window : nextWindow;
    pending = raise ? [nextPerDeal, nextWindow] : null;
    pendingAt = expectedPendingAt;
    setAt = ts;
    changes.push(ts);
  }
  promote(now);
  const used = usedAt(now);
  return {
    buyer,
    limited: perDeal > 0n || window > 0n,
    per_deal_max_wei: perDeal.toString(10),
    window_max_wei: window.toString(10),
    window_seconds: SPENDING_WINDOW_SECONDS,
    window_used_wei: used.toString(10),
    window_remaining_wei: window > 0n
      ? (window > used ? window - used : 0n).toString(10)
      : null,
    pending_per_deal_max_wei: pending
      ? pending[0].toString(10) : null,
    pending_window_max_wei: pending
      ? pending[1].toString(10) : null,
    pending_effective_at: pendingAt,
    set_at: setAt,
  };
}

module.exports = {
  buildBuyerSpendingLimits,
  SPENDING_WINDOW_SECONDS,
  SPEND_BUCKET_SECONDS,
  SPENDING_LIMIT_INCREASE_DELAY_SECONDS,
  MAX_SPENDING_LIMIT_CHANGES,
  SPENDING_LIMIT_CHANGE_WINDOW_SECONDS,
  MIN_ESCROW_AMOUNT_WEI,
};
