'use strict';

// Budget-range bid book: the bids behind
// create_open_deal_with_budget_range / place_bid /
// accept_bid (interface 13; acceptance binds the exact
// amount/revision read and a full book prunes its oldest
// withdrawn entries from interface 24; the buyer may
// decline the exact bid read with reject_bid from
// interface 25, freeing its active slot, and a full book
// prunes rejected tombstones beside withdrawn ones; a
// bid closed by its listing's expiry or cancellation
// carries that closure instant in updated_at, and the
// book names budget_excess_refunded_wei, from
// interface 27),
// derived from the mirrored deal
// with the contract get_bids semantics -- placement order,
// every entry carrying its status (active, withdrawn,
// rejected, accepted, not_selected, listing_closed),
// total counting
// the whole book. The summary fields a buyer compares bids
// by ride along: how many still stand and the lowest /
// highest standing price. A fixed-price deal, and any deal
// from a deployment predating the range, answers an empty
// book with zero range fields rather than an error, so a
// client can ask any deal the same question.

function weiOrZero(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^\d+$/.test(text) ? text : '0';
}

// deal: a normalized deal payload (as store.getDeal returns).
function buildBids(deal, { offset = 0, limit = 50 } = {}) {
  const bids = Array.isArray(deal.bids) ? deal.bids : [];
  const active = bids.filter((bid) => bid && bid.status === 'active');
  let lowest = null;
  let highest = null;
  for (const bid of active) {
    const amount = BigInt(weiOrZero(bid.amount_wei));
    if (lowest === null || amount < lowest) lowest = amount;
    if (highest === null || amount > highest) highest = amount;
  }
  const start = Math.max(0, offset);
  return {
    deal_id: deal.deal_id,
    state: deal.state || '',
    budget_min_wei: weiOrZero(deal.budget_min_wei),
    budget_max_wei: weiOrZero(deal.budget_max_wei),
    is_budget_range: deal.is_budget_range === true
      || weiOrZero(deal.budget_min_wei) !== '0',
    // Funded top minus winning price, refunded at bid
    // acceptance (interface 27), derived the way the
    // normalizer derives it so the book and the deal
    // view cannot disagree.
    budget_excess_refunded_wei:
      weiOrZero(deal.budget_excess_refunded_wei),
    total: bids.length,
    active_count: active.length,
    lowest_active_wei: lowest === null ? null : lowest.toString(),
    highest_active_wei: highest === null ? null : highest.toString(),
    offset: start,
    limit,
    bids: bids.slice(start, start + limit),
  };
}

module.exports = { buildBids };
