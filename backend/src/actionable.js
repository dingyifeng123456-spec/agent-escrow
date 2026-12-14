'use strict';

// Deadline actions a keeper/agent can settle right now, derived
// from cached deal payloads. This mirrors the contract's
// permissionless expiry surface: `claim_timeout` covers every
// lapsed deadline (listing, seller-accept, pause, delivery,
// review, judge), and `judge_delivery` is listed once a dispute's
// evidence period / failure cooldown has elapsed inside its judge
// window. Nothing here signs or sends anything; it only names the
// deal, the milestone, the contract method to call and why, so an
// agent can poll one endpoint instead of re-deriving every
// deadline rule from the full deal list.
//
// Boundary semantics match the contract: a deadline action opens
// strictly after the deadline second (`now > deadline`), judging
// opens at `judge_next_at` (`now >= judge_next_at`) and closes
// after the judge deadline. A disputed milestone that exhausted
// adjudication (3 judge failures, the contract's
// MAX_JUDGE_FAILURES) settles the 50/50 fallback through
// claim_timeout at once, without waiting out the judge deadline.
// While a settlement offer is live, third parties may not force
// judging, the exhausted-failure fallback, a review-timeout
// release or the judge-deadline settlement, so those entries
// carry `restricted_to_parties: true`; either party may still act.

const MAX_JUDGE_FAILURES = 3;
const JUDGE_HARD_FALLBACK_DELAY_SECONDS = 3 * 24 * 3600;
const CLOSED_STATES = ['RELEASED', 'SETTLED', 'CANCELLED'];

function intOrZero(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function activeMilestone(deal) {
  const milestones = Array.isArray(deal.milestones) ? deal.milestones : [];
  const declared = Number(deal.active_milestone_index);
  if (Number.isSafeInteger(declared) && milestones[declared]) {
    return milestones[declared];
  }
  return milestones.find(
    (m) => m && !CLOSED_STATES.includes(String(m.state || '').toUpperCase()),
  ) || milestones[0] || null;
}

function milestoneIndexOf(deal, milestone) {
  if (milestone && Number.isSafeInteger(Number(milestone.index))) {
    return Number(milestone.index);
  }
  const declared = Number(deal.active_milestone_index);
  return Number.isSafeInteger(declared) && declared >= 0 ? declared : 0;
}

function entry(deal, milestone, fields) {
  return {
    deal_id: Number(deal.deal_id),
    milestone_index: milestoneIndexOf(deal, milestone),
    state: String(deal.state || ''),
    milestone_state: milestone ? String(milestone.state || '') : '',
    buyer: String(deal.buyer || ''),
    seller: deal.seller_assigned ? String(deal.seller || '') : null,
    amount_wei: String(
      (milestone && milestone.amount_wei) ?? deal.amount_wei ?? '0',
    ),
    // amount_wei is the remainder still in escrow after any
    // partial release; these name the whole milestone and what
    // already paid out early.
    original_amount_wei: String(
      (milestone && milestone.original_amount_wei)
        ?? (milestone && milestone.amount_wei) ?? deal.amount_wei ?? '0',
    ),
    partial_released_wei: String(
      (milestone && milestone.partial_released_wei) ?? '0',
    ),
    restricted_to_parties: false,
    ...fields,
  };
}

// Every currently-settleable action for one cached deal (usually
// zero or one; deal-level expiries win over milestone ones, exactly
// as claim_timeout checks them in that order).
function actionableForDeal(deal, nowSeconds) {
  if (!deal || typeof deal !== 'object') return [];
  const now = intOrZero(nowSeconds);
  const milestone = activeMilestone(deal);
  const state = String(deal.state || '').toUpperCase();

  const dealLevel = (deadline, kind) => (deadline > 0 && now > deadline
    ? [entry(deal, milestone, {
      action: 'claim_timeout',
      kind,
      deadline,
      overdue_seconds: now - deadline,
    })]
    : null);

  if (state === 'LISTED') {
    return dealLevel(intOrZero(deal.listing_deadline), 'listing_expired') || [];
  }
  if (state === 'PENDING_SELLER_ACCEPT') {
    return dealLevel(
      intOrZero(deal.accept_deadline ?? deal.seller_accept_deadline),
      'seller_accept_expired',
    ) || [];
  }
  if (deal.paused === true || state === 'PAUSED') {
    return dealLevel(intOrZero(deal.pause_deadline), 'pause_expired') || [];
  }
  if (!milestone) return [];

  const milestoneState = String(milestone.state || '').toUpperCase();
  // One liveness test for every branch below: a live offer
  // restricts the review-timeout release and both disputed
  // settlements alike, so computing it per branch is how a
  // branch ends up unmarked.
  const offerLive = Boolean(milestone.settlement_proposer)
    && intOrZero(milestone.settlement_expires_at) > 0
    && intOrZero(milestone.settlement_expires_at) >= now;
  if (milestoneState === 'OPEN') {
    const deadline = intOrZero(milestone.delivery_deadline);
    if (deadline > 0 && now > deadline) {
      return [entry(deal, milestone, {
        action: 'claim_timeout',
        kind: 'delivery_timeout_refund',
        deadline,
        overdue_seconds: now - deadline,
      })];
    }
    return [];
  }
  if (milestoneState === 'DELIVERED') {
    const deadline = intOrZero(milestone.review_deadline);
    if (deadline > 0 && now > deadline) {
      return [entry(deal, milestone, {
        action: 'claim_timeout',
        kind: 'review_timeout_release',
        deadline,
        overdue_seconds: now - deadline,
        restricted_to_parties: offerLive,
      })];
    }
    return [];
  }
  if (milestoneState === 'DISPUTED') {
    const judgeDeadline = intOrZero(milestone.judge_deadline);
    const judgeNextAt = intOrZero(milestone.judge_next_at);
    const failures = intOrZero(milestone.judge_failures);
    if (failures >= MAX_JUDGE_FAILURES) {
      // Adjudication exhausted: the fallback settles at once. The
      // "deadline" reported is when the last failure landed (the
      // moment this opened), falling back to judge_next_at.
      const openedAt = intOrZero(milestone.last_judge_failure_at)
        || judgeNextAt || judgeDeadline;
      return [entry(deal, milestone, {
        action: 'claim_timeout',
        kind: 'judge_fallback',
        deadline: openedAt,
        overdue_seconds: Math.max(0, now - openedAt),
        restricted_to_parties: offerLive,
      })];
    }
    if (judgeDeadline > 0 && now > judgeDeadline) {
      // Past the judge window claim_timeout decides: one forced
      // judgment attempt when adjudication was never tried (until
      // the hard backstop), otherwise the 50/50 fallback.
      const forcedAttempt = failures === 0
        && now <= judgeDeadline + JUDGE_HARD_FALLBACK_DELAY_SECONDS;
      return [entry(deal, milestone, {
        action: 'claim_timeout',
        kind: forcedAttempt ? 'judge_first_attempt' : 'judge_fallback',
        deadline: judgeDeadline,
        overdue_seconds: now - judgeDeadline,
        restricted_to_parties: offerLive,
      })];
    }
    if (judgeNextAt > 0 && now >= judgeNextAt
      && (judgeDeadline === 0 || now <= judgeDeadline)) {
      return [entry(deal, milestone, {
        action: 'judge_delivery',
        kind: 'judge_available',
        deadline: judgeNextAt,
        overdue_seconds: now - judgeNextAt,
        restricted_to_parties: offerLive,
      })];
    }
    return [];
  }
  return [];
}

function listActionable(deals, { nowSeconds, address } = {}) {
  const wanted = address ? String(address).toLowerCase() : null;
  const items = [];
  for (const deal of deals || []) {
    if (wanted) {
      const isBuyer = String(deal.buyer || '').toLowerCase() === wanted;
      const isSeller = deal.seller_assigned === true
        && String(deal.seller || '').toLowerCase() === wanted;
      if (!isBuyer && !isSeller) continue;
    }
    items.push(...actionableForDeal(deal, nowSeconds));
  }
  // Longest-overdue first: a keeper working the list top-down
  // settles the stalest escrow before fresher deadlines.
  items.sort((a, b) => (a.deadline - b.deadline)
    || (a.deal_id - b.deal_id)
    || (a.milestone_index - b.milestone_index));
  return items;
}

module.exports = {
  actionableForDeal,
  listActionable,
  MAX_JUDGE_FAILURES,
};
