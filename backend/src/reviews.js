'use strict';

// Seller review feed: the written buyer reviews left on one
// seller's recorded milestone results, newest first, with the
// seller's one reply beside each. It mirrors the contract's
// get_seller_reviews (interface 8) row for row -- outcome and
// overall seller percent ride beside the text, so the words
// can never contradict the share that was actually paid --
// derived from the mirrored deals, so the feed also serves
// deployments that predate that view (their milestones simply
// carry no review text yet). Reviews move no reputation
// number; this is the qualitative half of the record.

const { milestoneResultRecorded } = require('./normalize');

function originalWei(milestone) {
  const remainder = BigInt(milestone.amount_wei || '0');
  const partial = BigInt(milestone.partial_released_wei || '0');
  return milestone.original_amount_wei
    && milestone.original_amount_wei !== '0'
    ? milestone.original_amount_wei
    : (remainder + partial).toString();
}

// deals: normalized deal payloads (as store.listDealsByUser
// returns). Only milestones of deals this address actually
// sold on, with a review on file, become rows; a review text
// on an unrecorded milestone (which the contract never
// writes) is not served as if it reviewed a result.
function buildSellerReviews(deals, address, { offset = 0, limit = 50 } = {}) {
  const seller = String(address || '').toLowerCase();
  const rows = [];
  for (const deal of deals || []) {
    if (!deal || deal.seller_assigned !== true) continue;
    if (String(deal.seller || '').toLowerCase() !== seller) continue;
    const milestones = Array.isArray(deal.milestones)
      ? deal.milestones
      : [];
    milestones.forEach((milestone, position) => {
      if (!milestone || typeof milestone !== 'object') return;
      const text = typeof milestone.review_text === 'string'
        ? milestone.review_text
        : '';
      if (!text) return;
      if (!milestoneResultRecorded(milestone)) return;
      rows.push({
        deal_id: deal.deal_id,
        deal_title: deal.title || '',
        milestone_index: Number.isSafeInteger(milestone.index)
          ? milestone.index
          : position,
        milestone_title: milestone.title || '',
        buyer: deal.buyer,
        seller: deal.seller,
        outcome: milestone.outcome || '',
        overall_seller_percent: milestone.overall_seller_percent || 0,
        original_amount_wei: originalWei(milestone),
        closed_at: milestone.closed_at || 0,
        review_text: text,
        review_at: milestone.review_at || 0,
        review_reply_text: milestone.review_reply_text || '',
        review_reply_at: milestone.review_reply_at || 0,
      });
    });
  }
  // Newest first; deal and milestone break same-second ties
  // the way the contract's prepend index orders them (the
  // later review was prepended later).
  rows.sort((a, b) => b.review_at - a.review_at
    || b.deal_id - a.deal_id
    || b.milestone_index - a.milestone_index);
  const start = Math.max(0, offset);
  return {
    seller,
    total: rows.length,
    offset: start,
    limit,
    reviews: rows.slice(start, start + limit),
  };
}

module.exports = { buildSellerReviews };
