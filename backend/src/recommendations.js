'use strict';

// Recommended deals: the ranked live listings for one
// seller address, derived from the mirrored deals with
// the contract get_recommended_deals semantics
// (interface 20; the successful-completion history
// definition is interface 21, the won-bid tag
// de-duplication interface 23, and the withdrawn-bid /
// history-cap interest rules interface 24, a
// buyer-rejected bid still counting as interest from
// interface 25, and a budget listing whose active bid
// book stands at the cap dropping out from interface
// 30) -- every
// LISTED deal
// among the newest RECOMMENDATION_SCAN_LIMIT deals
// that the address could still act on (not its own listing, not past its listing
// deadline, no active bid of its own standing, no full
// active bid book), scored
// out of 100. Personal points (55): category tags the
// address successfully completed work under (every
// milestone accepted, judged or settled at an overall
// share of at least half, so a 0-percent settlement or
// a fallback earns no history) or bid on (up to 30; a
// withdrawn bid is no interest -- a buyer-rejected bid
// still is, and ranks for that seller again since they
// may re-bid -- and a successfully
// completed deal the seller also bid on counts its
// tags through history alone -- counted or left out
// by the per-buyer cap -- never again as bid
// interest),
// repeat buyers (up to 15) and an amount near its median
// successfully completed amount (up to 10); one buyer
// contributes at most RECOMMENDATION_MAX_PER_BUYER
// counted completions to the tag / amount history. Generic points (45):
// freshness, low active-bid competition and listing
// runway. Each row names its reasons; a cold or zero
// address ranks on the generic half alone. Ranking gates
// nothing and moves no funds.

const {
  isAddress, ZERO_ADDRESS, normalizeDealTags, normalizeBids,
  dealSuccessfullyCompleted,
} = require('./normalize');

const RECOMMENDATION_SCAN_LIMIT = 500;
const MAX_ACTIVE_BIDS = 50;
const RECOMMENDATION_MAX_PER_BUYER = 3;
const RECOMMENDATION_REASONS = [
  'tag_match', 'repeat_buyer', 'amount_fit', 'fresh',
  'low_competition', 'long_runway',
];
const DAY = 24 * 60 * 60;

function cleanAddress(value) {
  return typeof value === 'string' && isAddress(value)
    ? value.trim().toLowerCase() : null;
}

function cleanWei(value) {
  return typeof value === 'string'
    && /^[1-9]\d{0,77}$/.test(value) ? value : null;
}

function cleanStamp(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

// deals: mirrored deal payloads in any order (the newest
// RECOMMENDATION_SCAN_LIMIT by deal_id are scanned, the
// contract's window). `now` is unix seconds; 0 or absent
// reads as no readable clock, the contract's neutral
// freshness / runway. Rows the contract could never have
// written -- a malformed party, a zero or non-canonical
// amount, a duplicate deal id -- are ignored rather than
// repaired, so a poisoned mirror row cannot buy a ranking.
function buildRecommendations(deals, address, {
  offset = 0, limit = 100, now = 0, scannedDeals,
} = {}) {
  const viewer = cleanAddress(address) || ZERO_ADDRESS;
  const skip = Number.isSafeInteger(offset) && offset > 0
    ? offset : 0;
  const count = Number.isSafeInteger(limit)
    ? Math.min(Math.max(limit, 0), 100) : 100;
  const clock = cleanStamp(now);
  const rows = (Array.isArray(deals) ? deals : [])
    .filter((deal) => deal && typeof deal === 'object'
      && Number.isSafeInteger(deal.deal_id) && deal.deal_id >= 0)
    .sort((a, b) => b.deal_id - a.deal_id);
  const scanned = Number.isSafeInteger(scannedDeals)
    && scannedDeals >= 0
    ? Math.min(scannedDeals, RECOMMENDATION_SCAN_LIMIT)
    : Math.min(rows.length, RECOMMENDATION_SCAN_LIMIT);

  const tagCounts = new Map();
  const buyerRepeats = new Map();
  const countedPerBuyer = new Map();
  const historyAmounts = [];
  let historyDeals = 0;
  let interestDeals = 0;
  const candidates = [];
  const seen = new Set();
  for (const deal of rows.slice(0, RECOMMENDATION_SCAN_LIMIT)) {
    if (seen.has(deal.deal_id)) continue;
    seen.add(deal.deal_id);
    const buyer = cleanAddress(deal.buyer);
    const seller = cleanAddress(deal.seller);
    const amount = cleanWei(
      deal.total_amount_wei ?? deal.amount_wei,
    );
    if (!buyer || buyer === ZERO_ADDRESS || !amount) continue;
    const tags = normalizeDealTags(deal.tags);
    const historyCandidate = viewer !== ZERO_ADDRESS
      && seller === viewer && buyer !== viewer
      && (deal.state === 'RELEASED'
        || deal.state === 'SETTLED')
      && dealSuccessfullyCompleted(deal);
    if (historyCandidate) {
      buyerRepeats.set(buyer, (buyerRepeats.get(buyer) || 0) + 1);
      if ((countedPerBuyer.get(buyer) || 0)
        < RECOMMENDATION_MAX_PER_BUYER) {
        countedPerBuyer.set(
          buyer, (countedPerBuyer.get(buyer) || 0) + 1,
        );
        historyDeals += 1;
        historyAmounts.push(BigInt(amount));
        for (const tag of tags) {
          tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
        }
      }
    }
    const bids = normalizeBids(deal.bids);
    const viewerBid = viewer === ZERO_ADDRESS ? null
      : bids.find((bid) => bid.seller === viewer) || null;
    const activeBids = bids
      .filter((bid) => bid.status === 'active').length;
    if (viewerBid && viewerBid.status !== 'withdrawn'
      && buyer !== viewer) {
      interestDeals += 1;
      // One deal, one tag signal (interfaces 23, 24): a
      // successfully completed deal won by bidding
      // contributes its tags through history alone, and
      // a history deal the per-buyer cap left uncounted
      // must not re-enter through the interest side. A
      // withdrawn bid is no interest at all; a rejected
      // one still is (interface 25): the interest was
      // real, only the seller's own withdrawal revokes
      // the signal.
      if (!historyCandidate) {
        for (const tag of tags) {
          tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
        }
      }
    }
    if (deal.state !== 'LISTED' || buyer === viewer) continue;
    const deadline = cleanStamp(deal.listing_deadline);
    if (clock > 0 && deadline > 0 && clock > deadline) continue;
    if (viewerBid && viewerBid.status === 'active') continue;
    if (cleanWei(deal.budget_min_wei)
      && activeBids >= MAX_ACTIVE_BIDS) continue;
    candidates.push({
      deal, buyer, amount, tags, activeBids, deadline,
    });
  }

  let median = 0n;
  if (historyAmounts.length) {
    const ordered = [...historyAmounts]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const middle = Math.floor(ordered.length / 2);
    median = ordered.length % 2
      ? ordered[middle]
      : (ordered[middle - 1] + ordered[middle]) / 2n;
  }

  const ranked = candidates.map(({
    deal, buyer, amount, tags, activeBids, deadline,
  }) => {
    const matched = tags.filter((tag) => tagCounts.has(tag));
    const tagPoints = Math.min(30, matched.reduce(
      (sum, tag) => sum + Math.min(tagCounts.get(tag), 3) * 5,
      0,
    ));
    const repeats = buyerRepeats.get(buyer) || 0;
    const repeatPoints = repeats >= 3 ? 15
      : repeats === 2 ? 12 : repeats === 1 ? 8 : 0;
    const value = BigInt(amount);
    // A budget listing is biddable across its whole range,
    // so amount fit reads the interval, not the funded top
    // amount_wei carries while listed (interface 27): a
    // range overlapping the fit band holds a bid at a
    // fitting price. A fixed listing's interval is its
    // price, which reduces to the plain comparison.
    const budgetMin = cleanWei(deal.budget_min_wei) || '0';
    const budgetMax = cleanWei(deal.budget_max_wei) || '0';
    const amountLow = budgetMin !== '0'
      ? BigInt(budgetMin) : value;
    const amountHigh = budgetMax !== '0'
      ? BigInt(budgetMax) : value;
    let amountPoints = 0;
    if (median > 0n) {
      if (2n * amountHigh >= median
        && amountLow <= 2n * median) {
        amountPoints = 10;
      } else if (4n * amountHigh >= median
        && amountLow <= 4n * median) {
        amountPoints = 5;
      }
    }
    const created = cleanStamp(deal.created_at);
    let freshPoints = 7;
    if (clock > 0 && created > 0 && created <= clock) {
      const age = clock - created;
      freshPoints = age <= DAY ? 15
        : age <= 3 * DAY ? 12
          : age <= 7 * DAY ? 9
            : age <= 14 * DAY ? 6
              : age <= 30 * DAY ? 3 : 0;
    }
    const competitionPoints = activeBids === 0 ? 15
      : activeBids === 1 ? 12
        : activeBids === 2 ? 9
          : activeBids <= 4 ? 6
            : activeBids <= 9 ? 3 : 0;
    let runwayPoints = 9;
    if (clock > 0 && deadline > 0) {
      const left = deadline - clock;
      runwayPoints = left >= 7 * DAY ? 15
        : left >= 3 * DAY ? 12
          : left >= DAY ? 9
            : left >= 12 * 60 * 60 ? 6 : 3;
    }
    const reasons = [];
    if (tagPoints > 0) reasons.push('tag_match');
    if (repeatPoints > 0) reasons.push('repeat_buyer');
    if (amountPoints > 0) reasons.push('amount_fit');
    if (freshPoints >= 9) reasons.push('fresh');
    if (activeBids <= 2) reasons.push('low_competition');
    if (runwayPoints >= 12) reasons.push('long_runway');
    return {
      deal_id: deal.deal_id,
      title: typeof deal.title === 'string' ? deal.title : '',
      buyer,
      amount_wei: amount,
      budget_min_wei: budgetMin,
      budget_max_wei: budgetMax,
      is_budget_range: budgetMin !== '0',
      tags,
      matched_tags: matched,
      score: tagPoints + repeatPoints + amountPoints
        + freshPoints + competitionPoints + runwayPoints,
      reasons,
      buyer_repeat_deals: repeats,
      active_bid_count: activeBids,
      created_at: created,
      listing_deadline: deadline,
    };
  }).sort((a, b) => b.score - a.score
    || b.created_at - a.created_at
    || b.deal_id - a.deal_id);

  return {
    address: viewer,
    scanned_deals: scanned,
    scan_limit: RECOMMENDATION_SCAN_LIMIT,
    history_deals: historyDeals,
    interest_deals: interestDeals,
    personalized: historyDeals > 0 || interestDeals > 0,
    total: ranked.length,
    offset: skip,
    limit: count,
    recommendations: ranked.slice(skip, skip + count),
  };
}

module.exports = {
  buildRecommendations,
  RECOMMENDATION_SCAN_LIMIT,
  RECOMMENDATION_MAX_PER_BUYER,
  RECOMMENDATION_REASONS,
};
