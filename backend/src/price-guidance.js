'use strict';

// Price guidance: the typical rate for one category tag
// (or the whole board), derived from the mirrored deals
// with the contract get_price_guidance semantics
// (interface 19; the successful-completion sample
// definition is interface 21 and the per-seller sample
// cap interface 23) -- the agreed amount of
// deals that ran to a successful completion (every
// milestone accepted, judged or settled at an overall
// seller share of at least half; see
// dealSuccessfullyCompleted) among the newest
// PRICE_GUIDANCE_SCAN_LIMIT deals. A deal that merely
// reads SETTLED -- a 0-percent settlement, the 50/50
// fallback, a remainder refunded after a partial
// release -- never enters on state alone. Cancelled
// deals never enter (their price was never tested) and
// live listings
// never enter (an asking price is not a market rate, and
// counting one would let a buyer move the guidance by
// posting). A self-deal contributes nothing, one buyer
// contributes at most PRICE_GUIDANCE_MAX_PER_BUYER
// samples and one seller at most
// PRICE_GUIDANCE_MAX_PER_SELLER, their newest, so
// neither a wash pair nor one seller fronted by several
// buyer addresses can paint a category's rate alone. The raw statistics stand
// whenever the sample is non-empty; a suggestion (the
// median inside the interquartile range) stands only
// once the sample reaches PRICE_GUIDANCE_MIN_SAMPLE from
// at least PRICE_GUIDANCE_MIN_DISTINCT_BUYERS buyers.
// Guidance gates nothing and moves no funds.

const {
  isAddress, ZERO_ADDRESS, normalizeDealTags, DEAL_TAG_RE,
  dealSuccessfullyCompleted,
} = require('./normalize');

const PRICE_GUIDANCE_SCAN_LIMIT = 500;
const PRICE_GUIDANCE_MIN_SAMPLE = 5;
const PRICE_GUIDANCE_MIN_DISTINCT_BUYERS = 3;
const PRICE_GUIDANCE_MAX_PER_BUYER = 3;
const PRICE_GUIDANCE_MAX_PER_SELLER = 3;

// One canonical category tag, or '' for the whole board;
// null when the spelling is not a tag the contract would
// store (the route answers 400 rather than guessing).
function normalizePriceGuidanceTag(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  const tag = raw.trim().toLowerCase();
  if (!tag) return '';
  return DEAL_TAG_RE.test(tag) ? tag : null;
}

// deals: mirrored deal payloads in any order (the newest
// PRICE_GUIDANCE_SCAN_LIMIT by deal_id are scanned, the
// contract's window). scannedDeals lets the route report
// the true window when it fetched only that page of a
// larger board. Rows the contract could never have
// written -- a malformed party, a zero or non-canonical
// amount, a duplicate deal id -- are ignored rather than
// repaired, so a poisoned mirror row cannot invent a
// market rate.
function buildPriceGuidance(deals, tag, { scannedDeals } = {}) {
  const cleanTag = normalizePriceGuidanceTag(tag) || '';
  const rows = (Array.isArray(deals) ? deals : [])
    .filter((deal) => deal && typeof deal === 'object'
      && Number.isSafeInteger(deal.deal_id) && deal.deal_id >= 0)
    .sort((a, b) => b.deal_id - a.deal_id);
  const scanned = Number.isSafeInteger(scannedDeals)
    && scannedDeals >= 0
    ? Math.min(scannedDeals, PRICE_GUIDANCE_SCAN_LIMIT)
    : Math.min(rows.length, PRICE_GUIDANCE_SCAN_LIMIT);
  const amounts = [];
  const buyers = new Set();
  const sellers = new Set();
  const perBuyer = new Map();
  const perSeller = new Map();
  const seen = new Set();
  for (const deal of rows.slice(0, PRICE_GUIDANCE_SCAN_LIMIT)) {
    if (seen.has(deal.deal_id)) continue;
    seen.add(deal.deal_id);
    if (deal.state !== 'RELEASED' && deal.state !== 'SETTLED') {
      continue;
    }
    if (!dealSuccessfullyCompleted(deal)) continue;
    const buyer = typeof deal.buyer === 'string'
      && isAddress(deal.buyer)
      ? deal.buyer.toLowerCase() : null;
    const seller = typeof deal.seller === 'string'
      && isAddress(deal.seller)
      ? deal.seller.toLowerCase() : null;
    if (!buyer || !seller
      || buyer === ZERO_ADDRESS || seller === ZERO_ADDRESS
      || buyer === seller) continue;
    if (cleanTag
      && !normalizeDealTags(deal.tags).includes(cleanTag)) {
      continue;
    }
    const rawAmount = deal.total_amount_wei ?? deal.amount_wei;
    if (typeof rawAmount !== 'string'
      || !/^[1-9]\d{0,77}$/.test(rawAmount)) continue;
    if ((perBuyer.get(buyer) || 0)
      >= PRICE_GUIDANCE_MAX_PER_BUYER) continue;
    if ((perSeller.get(seller) || 0)
      >= PRICE_GUIDANCE_MAX_PER_SELLER) continue;
    perBuyer.set(buyer, (perBuyer.get(buyer) || 0) + 1);
    perSeller.set(seller, (perSeller.get(seller) || 0) + 1);
    buyers.add(buyer);
    sellers.add(seller);
    amounts.push(BigInt(rawAmount));
  }
  amounts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const count = amounts.length;
  const nearestRank = (percent) => {
    if (!count) return 0n;
    const rank = Math.max(
      1, Math.ceil((percent * count) / 100),
    );
    return amounts[rank - 1];
  };
  let median = 0n;
  if (count) {
    const middle = Math.floor(count / 2);
    median = count % 2
      ? amounts[middle]
      : (amounts[middle - 1] + amounts[middle]) / 2n;
  }
  const p25 = nearestRank(25);
  const p75 = nearestRank(75);
  const enough = count >= PRICE_GUIDANCE_MIN_SAMPLE
    && buyers.size >= PRICE_GUIDANCE_MIN_DISTINCT_BUYERS;
  return {
    tag: cleanTag,
    scanned_deals: scanned,
    scan_limit: PRICE_GUIDANCE_SCAN_LIMIT,
    sample_count: count,
    distinct_buyers: buyers.size,
    distinct_sellers: sellers.size,
    min_amount_wei: (count ? amounts[0] : 0n).toString(),
    p25_amount_wei: p25.toString(),
    median_amount_wei: median.toString(),
    p75_amount_wei: p75.toString(),
    max_amount_wei: (count ? amounts[count - 1] : 0n).toString(),
    enough_data: enough,
    suggested_amount_wei: (enough ? median : 0n).toString(),
    suggested_min_wei: (enough ? p25 : 0n).toString(),
    suggested_max_wei: (enough ? p75 : 0n).toString(),
  };
}

module.exports = {
  buildPriceGuidance,
  normalizePriceGuidanceTag,
  PRICE_GUIDANCE_SCAN_LIMIT,
  PRICE_GUIDANCE_MIN_SAMPLE,
  PRICE_GUIDANCE_MIN_DISTINCT_BUYERS,
  PRICE_GUIDANCE_MAX_PER_BUYER,
  PRICE_GUIDANCE_MAX_PER_SELLER,
};
