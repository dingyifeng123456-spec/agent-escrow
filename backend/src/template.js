'use strict';

// Deal template export: the reusable creation terms of one
// mirrored deal -- title, criteria, the milestone split at
// each milestone's ORIGINAL amount, the delivery / review
// windows, and for a deal that started as an open listing its
// listing window and rating floor. It mirrors the contract's
// get_deal_template (interface 7) field for field, derived
// from the mirrored deal so it also serves deployments that
// predate that view. State, delivery evidence, dispute
// filings and verdicts are stripped: how the source deal went
// must not leak into the next deal's terms. A partial release
// shrinks a milestone's live remainder, never its template
// amount, and the milestone amounts always add up to
// total_amount_wei.

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function originalWei(milestone) {
  const remainder = BigInt(milestone.amount_wei || '0');
  const partial = BigInt(milestone.partial_released_wei || '0');
  return milestone.original_amount_wei
    && milestone.original_amount_wei !== '0'
    ? BigInt(milestone.original_amount_wei)
    : remainder + partial;
}

// deal: a normalized deal payload (as store.getDeal returns).
function buildDealTemplate(deal) {
  const milestones = (deal.milestones || []).map((milestone) => ({
    index: milestone.index,
    title: milestone.title || '',
    criteria: milestone.criteria || '',
    amount_wei: originalWei(milestone).toString(),
  }));
  const total = milestones.reduce(
    (sum, milestone) => sum + BigInt(milestone.amount_wei), 0n,
  );
  const listingDeadline = deal.listing_deadline || 0;
  const createdAt = deal.created_at || 0;
  return {
    source_deal_id: deal.deal_id,
    // How the source deal started, not where it ended up: a
    // listing a seller took still templates as "open" with its
    // floor, while seller / seller_assigned name who took it
    // so a rehire can prefill them instead.
    kind: listingDeadline > 0 ? 'open' : 'assigned',
    title: deal.title || '',
    criteria: deal.criteria || '',
    seller: deal.seller || ZERO_ADDRESS,
    seller_assigned: deal.seller_assigned === true,
    total_amount_wei: total.toString(),
    delivery_window_seconds:
      deal.delivery_window_seconds ?? deal.delivery_window ?? 0,
    review_window_seconds:
      deal.review_window_seconds ?? deal.review_window ?? 0,
    listing_window_seconds: listingDeadline > createdAt
      ? listingDeadline - createdAt
      : 0,
    min_completed: deal.min_completed || 0,
    min_weighted_avg: deal.min_weighted_avg || 0,
    min_distinct_buyers: deal.min_distinct_buyers || 0,
    min_successful_scored_amount_wei:
      deal.min_successful_scored_amount_wei || '0',
    // The range the source listing offered, when it was one:
    // milestones above sum to the price actually agreed, so
    // a re-posted range listing funds budget_max_wei again
    // and rescales the split back up to it, while a rehire
    // reuses the agreed price. '0' on a fixed-price source.
    budget_min_wei: deal.budget_min_wei || '0',
    budget_max_wei: deal.budget_max_wei || '0',
    // The classification rides with the terms (interface
    // 17), so a re-posted listing keeps its category; the
    // buyer re-applies it with set_deal_tags.
    tags: Array.isArray(deal.tags) ? [...deal.tags] : [],
    milestones,
  };
}

module.exports = { buildDealTemplate };
