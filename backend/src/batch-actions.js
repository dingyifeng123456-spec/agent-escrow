'use strict';

// Bulk deal actions: one party's deals grouped by the
// housekeeping action each is eligible for right now --
// the rows behind the contract's batch_deal_actions
// (interface 14), derived here from the mirrored deal
// payloads so a client can show "cancel these 6, accept
// these 3" and hand the signer ready-made chunks instead
// of re-deriving every eligibility rule per deal. The
// backend still only reads: acting on a group means
// calling batch_deal_actions(action, items_json) from the
// caller's own wallet, once per chunk.
//
// Eligibility mirrors the contract exactly, boundary
// included: a cancel is the buyer's alone (a listing, a
// pending named deal, or an active deal inside the first
// half of its delivery window with nothing delivered), an
// expiry is a lapsed listing / seller-accept / pause
// deadline on a deal the address is party to (the call
// itself is permissionless; a keeper sweeping strangers'
// deals uses /api/actionable), and an accept is a delivered
// milestone inside its review window or a disputed one
// inside its judge window, named at its current delivery
// version so a resubmission landing first refuses that
// item instead of paying for unseen work.

const MAX_BATCH_ITEMS = 20;
const BATCH_ACTIONS = ['cancel', 'expire', 'accept_delivery'];

function intOrZero(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function weiOrZero(value) {
  try {
    const parsed = BigInt(value ?? '0');
    return parsed > 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
}

function refundableWei(milestones) {
  return milestones
    .filter((m) => m && ['OPEN', 'PENDING'].includes(
      String(m.state || '').toUpperCase()))
    .reduce((sum, m) => sum + weiOrZero(m.amount_wei), 0n);
}

function waitingOnReview(milestones) {
  return milestones.some((m) => m && ['DELIVERED', 'DISPUTED']
    .includes(String(m.state || '').toUpperCase()));
}

// The cancel group: only the buyer, and only where
// cancel_deal would succeed this second.
function cancelItem(deal, milestones, now) {
  if (waitingOnReview(milestones)) return null;
  const state = String(deal.state || '').toUpperCase();
  let eligible = false;
  if (deal.seller_assigned !== true) {
    eligible = state === 'LISTED';
  } else if (deal.seller_accepted !== true) {
    eligible = state === 'PENDING_SELLER_ACCEPT';
  } else if (deal.paused !== true) {
    const active = milestones.find(
      (m) => m && String(m.state || '').toUpperCase() === 'OPEN');
    if (active && intOrZero(active.delivery_version) === 0) {
      const anchor = intOrZero(active.first_activated_at)
        || intOrZero(active.activated_at);
      const windowSeconds = intOrZero(
        deal.delivery_window_seconds ?? deal.delivery_window);
      // Halfway point of the original window, exactly as
      // the contract anchors it; unknown anchors refuse
      // rather than guess a midpoint.
      eligible = anchor > 0 && windowSeconds > 0
        && now <= anchor + Math.floor(windowSeconds / 2);
    }
  }
  if (!eligible) return null;
  return { amountWei: refundableWei(milestones) };
}

// The expire group: whichever deadline lapsed, named so
// the caller sees which refund a sweep triggers.
function expireItem(deal, milestones, now) {
  if (waitingOnReview(milestones)) return null;
  const state = String(deal.state || '').toUpperCase();
  let kind = null;
  if (deal.seller_assigned !== true && state === 'LISTED'
    && intOrZero(deal.listing_deadline) > 0
    && now > intOrZero(deal.listing_deadline)) {
    kind = 'listing_expired';
  } else if (deal.seller_assigned === true
    && deal.seller_accepted !== true
    && state === 'PENDING_SELLER_ACCEPT'
    && now > intOrZero(deal.accept_deadline)) {
    kind = 'seller_accept_expired';
  } else if (deal.paused === true && state === 'PAUSED'
    && now > intOrZero(deal.pause_deadline)) {
    kind = 'pause_expired';
  }
  if (!kind) return null;
  return { amountWei: refundableWei(milestones), kind };
}

// The accept group: the buyer, one delivered/disputed
// milestone per deal (the active one), inside its window.
function acceptItem(deal, milestones, now) {
  for (let i = 0; i < milestones.length; i += 1) {
    const m = milestones[i];
    if (!m) continue;
    const state = String(m.state || '').toUpperCase();
    if (state !== 'DELIVERED' && state !== 'DISPUTED') continue;
    const deadline = state === 'DISPUTED'
      ? intOrZero(m.judge_deadline)
      : intOrZero(m.review_deadline);
    if (deadline <= 0 || now > deadline) return null;
    return {
      amountWei: weiOrZero(m.amount_wei),
      milestoneIndex: Number.isSafeInteger(m.index) ? m.index : i,
      expectedDeliveryVersion: intOrZero(m.delivery_version),
      milestoneState: state,
    };
  }
  return null;
}

function groupFor(action, items) {
  const chunks = [];
  for (let i = 0; i < items.length; i += MAX_BATCH_ITEMS) {
    const slice = items.slice(i, i + MAX_BATCH_ITEMS);
    chunks.push({
      count: slice.length,
      total_amount_wei: String(slice.reduce(
        (sum, item) => sum + BigInt(item.amount_wei), 0n)),
      // The exact items_json argument for one
      // batch_deal_actions call, in the contract's item
      // shape -- no client-side reshaping to get wrong.
      items_json: JSON.stringify(slice.map((item) => (
        action === 'accept_delivery'
          ? {
            deal_id: item.deal_id,
            milestone_index: item.milestone_index,
            expected_delivery_version:
              item.expected_delivery_version,
          }
          : { deal_id: item.deal_id }
      ))),
    });
  }
  return {
    action,
    total: items.length,
    total_amount_wei: String(items.reduce(
      (sum, item) => sum + BigInt(item.amount_wei), 0n)),
    items,
    chunks,
  };
}

// deals: mirrored deal payloads (snake_case) in any order.
// options.action narrows to one group; unknown actions
// yield no groups (the route validates the parameter).
function buildBatchActions(deals, address, options = {}) {
  const me = String(address || '').toLowerCase();
  const now = intOrZero(options.nowSeconds)
    || Math.floor(Date.now() / 1000);
  const wanted = options.action
    ? BATCH_ACTIONS.filter((a) => a === options.action)
    : BATCH_ACTIONS;
  const found = { cancel: [], expire: [], accept_delivery: [] };
  for (const deal of deals || []) {
    if (!deal || typeof deal !== 'object') continue;
    const dealId = Number(deal.deal_id);
    if (!Number.isSafeInteger(dealId) || dealId < 0) continue;
    const buyer = String(deal.buyer || '').toLowerCase();
    const seller = String(deal.seller || '').toLowerCase();
    const isBuyer = me !== '' && me === buyer;
    const isParty = isBuyer
      || (deal.seller_assigned === true && me === seller);
    if (!isParty) continue;
    const milestones = Array.isArray(deal.milestones)
      ? deal.milestones : [];
    const base = {
      deal_id: dealId,
      deal_title: typeof deal.title === 'string' ? deal.title : '',
      state: String(deal.state || ''),
    };
    if (isBuyer && wanted.includes('cancel')) {
      const hit = cancelItem(deal, milestones, now);
      if (hit) {
        found.cancel.push({
          ...base, amount_wei: String(hit.amountWei),
        });
      }
    }
    if (wanted.includes('expire')) {
      const hit = expireItem(deal, milestones, now);
      if (hit) {
        found.expire.push({
          ...base, kind: hit.kind,
          amount_wei: String(hit.amountWei),
        });
      }
    }
    if (isBuyer && wanted.includes('accept_delivery')) {
      const hit = acceptItem(deal, milestones, now);
      if (hit) {
        found.accept_delivery.push({
          ...base,
          milestone_index: hit.milestoneIndex,
          milestone_state: hit.milestoneState,
          expected_delivery_version: hit.expectedDeliveryVersion,
          amount_wei: String(hit.amountWei),
        });
      }
    }
  }
  for (const action of BATCH_ACTIONS) {
    found[action].sort((a, b) => a.deal_id - b.deal_id);
  }
  return {
    address: me,
    max_batch_items: MAX_BATCH_ITEMS,
    groups: wanted.map((action) => groupFor(action, found[action])),
  };
}

module.exports = { buildBatchActions, BATCH_ACTIONS, MAX_BATCH_ITEMS };
