'use strict';

// Deal tags: the buyer's public category labels on one deal
// (set_deal_tags / get_deal_tags, interface 17), derived
// from the mirrored deal with the contract semantics --
// canonical sorted labels, tag_count beside them, an
// untagged deal (and any deal from a deployment predating
// tags) answering the empty list rather than an error, so a
// client can ask any deal the same question. The board
// filter (?tag= on /api/deals and /api/open) matches these
// labels exactly: one category, one spelling.

const { normalizeDealTags } = require('./normalize');

// deal: a normalized deal payload (as store.getDeal returns).
function buildDealTags(deal) {
  const tags = normalizeDealTags(deal.tags);
  return {
    deal_id: deal.deal_id,
    state: deal.state || '',
    tags,
    tag_count: tags.length,
  };
}

module.exports = { buildDealTags };
