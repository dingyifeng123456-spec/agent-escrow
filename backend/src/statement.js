'use strict';

// Per-address statement export: one row per milestone of every
// deal where the address is buyer or assigned seller, with the
// milestone's original amount split into paid-to-seller,
// refunded-to-buyer and still-locked. The split mirrors the
// contract's get_user_statement exactly (partial releases count
// as paid from the moment they land, a closed remainder splits
// at its closing percent, a cancelled remainder refunds in
// full, an open remainder is locked), so the backend export --
// derived from the mirrored deals, which is what lets it serve
// deployments that predate the contract view -- reconciles
// against the on-chain ledger row for row. The three money
// columns always add up to the original amount. A
// budget-range deal's rows split the winning price, so the
// buyer totals also carry budget_excess_refunded_wei --
// the funded range top above that price, refunded at bid
// acceptance (interface 27) -- and original plus excess
// is what was escrowed.

const CLOSED_STATES = new Set(['RELEASED', 'SETTLED', 'CANCELLED']);

// Exact wei -> GEN decimal text (18 places, trailing zeros
// trimmed), for the human/accounting columns next to the wei
// columns. BigInt throughout: a float would round the very
// figures a statement exists to state exactly.
function weiToGen(wei) {
  const value = BigInt(wei);
  const whole = value / 10n ** 18n;
  const fraction = (value % 10n ** 18n).toString().padStart(18, '0')
    .replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function milestoneSplit(milestone) {
  const remainder = BigInt(milestone.amount_wei || '0');
  const partial = BigInt(milestone.partial_released_wei || '0');
  const original = milestone.original_amount_wei
    && milestone.original_amount_wei !== '0'
    ? BigInt(milestone.original_amount_wei)
    : remainder + partial;
  const state = milestone.state || '';
  if (state === 'RELEASED' || state === 'SETTLED') {
    const closing = remainder
      * BigInt(milestone.seller_percent || 0) / 100n;
    return {
      original, partial,
      paid: partial + closing,
      refunded: remainder - closing,
      locked: 0n,
    };
  }
  if (state === 'CANCELLED') {
    return { original, partial, paid: partial, refunded: remainder, locked: 0n };
  }
  return { original, partial, paid: partial, refunded: 0n, locked: remainder };
}

function emptyTotals() {
  return {
    milestone_count: 0,
    closed_count: 0,
    original_amount_wei: 0n,
    paid_to_seller_wei: 0n,
    refunded_to_buyer_wei: 0n,
    locked_wei: 0n,
    budget_excess_refunded_wei: 0n,
  };
}

function weiOrZero(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^\d+$/.test(text) ? BigInt(text) : 0n;
}

// The funded range top above the winning price, once a
// bid has won (interface 27); zero while listed and on
// fixed-price deals. Derived from the range and the
// agreed price so pre-27 mirrored deals reconcile too.
function budgetExcessRefunded(deal) {
  const budgetMin = weiOrZero(deal.budget_min_wei);
  const budgetMax = weiOrZero(deal.budget_max_wei);
  const amount = weiOrZero(deal.amount_wei
    ?? deal.total_amount_wei);
  if (budgetMin <= 0n || deal.seller_assigned !== true
    || budgetMax <= amount) return 0n;
  return budgetMax - amount;
}

// deals: normalized deal payloads (newest first, as listDeals
// returns them). options: { role: 'all'|'buyer'|'seller',
// createdFrom, createdTo } -- unix-second bounds on the deal's
// created_at, inclusive. Totals cover exactly the rows the
// filters keep, so a filtered export still adds up; the
// contract view's totals are whole-history by contrast.
function buildStatement(deals, address, options = {}) {
  const roleFilter = options.role || 'all';
  const rows = [];
  const totals = { buyer: emptyTotals(), seller: emptyTotals() };
  for (const deal of deals) {
    const isBuyer = deal.buyer === address;
    const isSeller = deal.seller_assigned && deal.seller === address;
    if (!isBuyer && !isSeller) continue;
    const role = isBuyer ? 'buyer' : 'seller';
    if (roleFilter !== 'all' && role !== roleFilter) continue;
    const createdAt = deal.created_at || 0;
    if (options.createdFrom !== undefined
      && createdAt < options.createdFrom) continue;
    if (options.createdTo !== undefined
      && createdAt > options.createdTo) continue;
    if (role === 'buyer') {
      // Once per deal, not per milestone: the excess was
      // never the seller's money, so the seller bucket
      // stays zero.
      totals.buyer.budget_excess_refunded_wei
        += budgetExcessRefunded(deal);
    }
    for (const milestone of deal.milestones || []) {
      const split = milestoneSplit(milestone);
      const row = {
        deal_id: deal.deal_id,
        deal_title: deal.title || '',
        milestone_index: milestone.index,
        milestone_title: milestone.title || '',
        role,
        counterparty: role === 'buyer' ? deal.seller : deal.buyer,
        deal_state: deal.state,
        milestone_state: milestone.state,
        outcome: milestone.outcome || '',
        original_amount_wei: split.original.toString(),
        partial_released_wei: split.partial.toString(),
        paid_to_seller_wei: split.paid.toString(),
        refunded_to_buyer_wei: split.refunded.toString(),
        locked_wei: split.locked.toString(),
        overall_seller_percent: milestone.overall_seller_percent || 0,
        created_at: createdAt,
        closed_at: milestone.closed_at || 0,
      };
      rows.push(row);
      const bucket = totals[role];
      bucket.milestone_count += 1;
      if (CLOSED_STATES.has(milestone.state)) bucket.closed_count += 1;
      bucket.original_amount_wei += split.original;
      bucket.paid_to_seller_wei += split.paid;
      bucket.refunded_to_buyer_wei += split.refunded;
      bucket.locked_wei += split.locked;
    }
  }
  const totalsOut = {};
  for (const [role, bucket] of Object.entries(totals)) {
    totalsOut[role] = {
      milestone_count: bucket.milestone_count,
      closed_count: bucket.closed_count,
      original_amount_wei: bucket.original_amount_wei.toString(),
      paid_to_seller_wei: bucket.paid_to_seller_wei.toString(),
      refunded_to_buyer_wei: bucket.refunded_to_buyer_wei.toString(),
      locked_wei: bucket.locked_wei.toString(),
      budget_excess_refunded_wei:
        bucket.budget_excess_refunded_wei.toString(),
    };
  }
  return { address, total_rows: rows.length, rows, totals: totalsOut };
}

const CSV_COLUMNS = [
  'deal_id', 'deal_title', 'milestone_index', 'milestone_title',
  'role', 'counterparty', 'deal_state', 'milestone_state', 'outcome',
  'original_amount_gen', 'paid_to_seller_gen',
  'refunded_to_buyer_gen', 'locked_gen',
  'original_amount_wei', 'partial_released_wei',
  'paid_to_seller_wei', 'refunded_to_buyer_wei', 'locked_wei',
  'overall_seller_percent', 'created_at', 'created_at_iso',
  'closed_at', 'closed_at_iso',
];

// One CSV cell, RFC 4180 quoting plus spreadsheet
// formula-injection defence: a title a counterparty wrote
// ("=HYPERLINK(...)", "+2+2", "@SUM(...)") must open as text,
// not execute, in the spreadsheet the export is opened in.
// Leading whitespace does not save a formula cell in every
// spreadsheet, so it is judged after trimming too -- and
// neither do the invisible characters some spreadsheets
// strip before judging (a BOM, zero-width space/joiners, a
// word joiner or soft hyphen in front of "="), the pipe
// and percent openers, or the full-width spellings of the
// ASCII openers, all of which the web and SDK exporters
// already disarm. Pure numbers and addresses are never
// formulas and stay bare.
function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  const judged = text.replace(
    /^[\s\u200b-\u200d\u2060\u00ad\u180e]+/, '',
  );
  if ((/^[=+\-@|%\uff1d\uff0b\uff0d\uff20\uff5c\uff05\u2212]/
      .test(judged)
      || /^\s*[\t\r]/.test(text))
    && !/^-?\d+(\.\d+)?$/.test(judged.trim())) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text)
    ? `"${text.replace(/"/g, '""')}"`
    : text;
}

// ISO text for an epoch-second column, '' when there is no
// date to name. The upper bound is 9999-12-31T23:59:59Z, the
// last instant toISOString spells with a four-digit year: a
// timestamp past it (a poison record's MAX_SAFE_INTEGER
// created_at/closed_at, which normalization carries and the
// JSON export serves as the epoch number it is) made the
// CSV export throw RangeError and answer 500 for the whole
// statement, where the epoch column beside it still states
// the value exactly and only the human-readable twin is
// unnameable.
const MAX_ISO_SECONDS = 253402300799;

function isoOf(unixSeconds) {
  return Number.isSafeInteger(unixSeconds)
    && unixSeconds > 0 && unixSeconds <= MAX_ISO_SECONDS
    ? new Date(unixSeconds * 1000).toISOString()
    : '';
}

function statementCsv(statement) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of statement.rows) {
    const values = {
      ...row,
      original_amount_gen: weiToGen(row.original_amount_wei),
      paid_to_seller_gen: weiToGen(row.paid_to_seller_wei),
      refunded_to_buyer_gen: weiToGen(row.refunded_to_buyer_wei),
      locked_gen: weiToGen(row.locked_wei),
      created_at_iso: isoOf(row.created_at),
      closed_at_iso: isoOf(row.closed_at),
    };
    lines.push(CSV_COLUMNS.map((column) => csvCell(values[column])).join(','));
  }
  // BOM so spreadsheet apps read the UTF-8 titles as UTF-8
  // instead of mojibake; CRLF line endings per RFC 4180.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

module.exports = {
  buildStatement, statementCsv, csvCell, weiToGen, isoOf,
  CSV_COLUMNS,
};
