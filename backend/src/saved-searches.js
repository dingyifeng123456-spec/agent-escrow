'use strict';

// Saved searches: one address's named board filters behind
// save_search / delete_saved_search (interface 18),
// replayed from the indexed activity log -- the contract's
// get_saved_searches rows, newest-updated first. A saved
// search is exactly the board's filter set (keyword query,
// category tag, deal state, sort order, wei amount range),
// so each row also carries the ready-made discovery path
// that runs it: applying a search is one GET, never a
// re-typed filter. It reserves nothing and moves no funds.
//
// Entries apply in seq order (the order they landed
// on-chain). Anything the contract would have refused --
// a save by someone else, an over-long name or query, a
// malformed tag/state/sort, an inverted amount range, no
// criterion at all, an identical repeat, criteria another
// search already carries, a save past the 20 cap, a
// delete of a search that does not stand, a save past
// the rolling 60-per-30-days cap (deleting is exempt
// from that cap, interface 23, but still records its
// instant so re-saving stays barred), a malformed
// detail --
// is ignored rather than repaired, so a poisoned or
// legacy entry cannot invent a bookmark nobody made. The
// name and query ride in the detail hex-encoded
// (name_hex= / query_hex=), the spelling the contract
// writes, so spaces in them cannot split the record.

const {
  isAddress, ZERO_ADDRESS, DEAL_TAG_RE,
} = require('./normalize');

const MAX_SAVED_SEARCHES = 20;
const MAX_SAVED_SEARCH_NAME_CHARS = 40;
const MAX_SAVED_SEARCH_QUERY_CHARS = 200;
const MAX_SAVED_SEARCH_CHANGES = 60;
const SAVED_SEARCH_CHANGE_WINDOW_SECONDS = 30 * 24 * 60 * 60;
const SAVED_SEARCH_SORTS = [
  'newest', 'oldest', 'amount_desc', 'amount_asc',
  'ending_soon',
];
const SAVED_SEARCH_STATES = [
  'LISTED', 'PENDING_SELLER_ACCEPT', 'OPEN', 'DELIVERED',
  'DISPUTED', 'PAUSED', 'RELEASED', 'SETTLED', 'CANCELLED',
];

function detailField(detail, name) {
  const match = new RegExp(
    `(?:^|\\s)${name}=([^\\s]*)(?:\\s|$)`,
  ).exec(String(detail || ''));
  return match ? match[1] : null;
}

function decodeHexText(hex, maxChars) {
  if (hex === null) return null;
  if (hex === '') return '';
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  const text = Buffer.from(hex, 'hex').toString('utf8');
  // Buffer replaces undecodable bytes instead of failing;
  // text that does not round-trip was never the text the
  // contract stored.
  if (Buffer.from(text, 'utf8').toString('hex')
      !== hex.toLowerCase()) {
    return null;
  }
  // Canonical Unicode form (interface 30): a legacy entry
  // spelled decomposed names the same search as the
  // composed spelling, so the replay serves and matches
  // the one identity.
  const canonical = text.normalize('NFC');
  if ([...canonical].length > maxChars) return null;
  return canonical;
}

function criteriaOf(row) {
  return [
    row.query.normalize('NFC').toLowerCase(),
    row.tag, row.state, row.sort,
    row.min_amount_wei, row.max_amount_wei,
  ].join('\n');
}

// The discovery path that runs one saved search: the same
// parameters /api/deals already serves, defaults omitted.
function savedSearchApiPath(row) {
  const params = new URLSearchParams();
  if (row.query) params.set('q', row.query);
  if (row.tag) params.set('tag', row.tag);
  if (row.state) params.set('state', row.state);
  if (row.min_amount_wei !== '0') {
    params.set('min_amount_wei', row.min_amount_wei);
  }
  if (row.max_amount_wei !== '0') {
    params.set('max_amount_wei', row.max_amount_wei);
  }
  if (row.sort && row.sort !== 'newest') {
    params.set('sort', row.sort);
  }
  const query = params.toString();
  return '/api/deals' + (query ? `?${query}` : '');
}

// One owner's saved searches after replaying entries,
// newest-updated first, paged the way get_saved_searches
// pages them (total counts every standing search).
function buildSavedSearches(
  entries, address, { offset = 0, limit = 50 } = {},
) {
  const owner = String(address || '').toLowerCase();
  const ordered = [...(entries || [])]
    .filter((entry) => entry && typeof entry === 'object')
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  let searches = [];
  const changes = [];
  for (const entry of ordered) {
    if (entry.action !== 'search_saved'
      && entry.action !== 'search_deleted') continue;
    const actor = typeof entry.actor === 'string'
      && isAddress(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    const named = detailField(entry.detail, 'owner');
    if (!actor || !named || !isAddress(named)) continue;
    if (actor === ZERO_ADDRESS) continue;
    // Only the owner saves or deletes their own searches,
    // and this replay is one owner's.
    if (actor !== owner || named.toLowerCase() !== owner) {
      continue;
    }
    const ts = Number.isSafeInteger(entry.ts) && entry.ts > 0
      ? entry.ts
      : 0;
    if (!ts) continue;
    while (changes.length
      && changes[0]
        <= ts - SAVED_SEARCH_CHANGE_WINDOW_SECONDS) {
      changes.shift();
    }
    const name = decodeHexText(
      detailField(entry.detail, 'name_hex'),
      MAX_SAVED_SEARCH_NAME_CHARS,
    );
    if (!name || name !== name.trim() || name.includes('\n')) {
      continue;
    }
    const standing = searches.find(
      (row) => row.name.toLowerCase() === name.toLowerCase(),
    );
    if (entry.action === 'search_deleted') {
      if (!standing) continue;
      // Exempt from the change cap (interface 23): the
      // public record must not stand trapped for the
      // month; the instant still records below.
      searches = searches.filter((row) => row !== standing);
      changes.push(ts);
      continue;
    }
    if (changes.length >= MAX_SAVED_SEARCH_CHANGES) continue;
    const query = decodeHexText(
      detailField(entry.detail, 'query_hex'),
      MAX_SAVED_SEARCH_QUERY_CHARS,
    );
    if (query === null
      || query !== query.split(/\s+/).filter(Boolean).join(' ')) {
      continue;
    }
    const tagRaw = detailField(entry.detail, 'tag');
    const tag = tagRaw === 'none' ? '' : tagRaw;
    if (tag === null || (tag && !DEAL_TAG_RE.test(tag))) {
      continue;
    }
    const stateRaw = detailField(entry.detail, 'state');
    const state = stateRaw === 'any' ? '' : stateRaw;
    if (state === null
      || (state && !SAVED_SEARCH_STATES.includes(state))) {
      continue;
    }
    const sort = detailField(entry.detail, 'sort');
    if (!SAVED_SEARCH_SORTS.includes(sort)) continue;
    const minRaw = detailField(entry.detail, 'min_amount_wei');
    const maxRaw = detailField(entry.detail, 'max_amount_wei');
    if (!/^\d{1,78}$/.test(minRaw || '')
      || !/^\d{1,78}$/.test(maxRaw || '')) continue;
    const min = minRaw.replace(/^0+(?=\d)/, '');
    const max = maxRaw.replace(/^0+(?=\d)/, '');
    // The contract stores canonical decimal spellings.
    if (min !== minRaw || max !== maxRaw) continue;
    if (min !== '0' && max !== '0'
      && BigInt(min) > BigInt(max)) continue;
    if (!query && !tag && !state && min === '0' && max === '0') {
      continue;
    }
    const row = {
      name,
      query,
      tag,
      state,
      sort,
      min_amount_wei: min,
      max_amount_wei: max,
      created_at: standing && standing.created_at > 0
        ? standing.created_at
        : ts,
      updated_at: ts,
    };
    if (standing && standing.name === name
      && standing.query === query
      && criteriaOf(standing) === criteriaOf(row)) {
      continue;
    }
    if (searches.some((other) => other !== standing
      && criteriaOf(other) === criteriaOf(row))) continue;
    if (!standing && searches.length >= MAX_SAVED_SEARCHES) {
      continue;
    }
    searches = searches.filter((other) => other !== standing);
    searches.unshift(row);
    changes.push(ts);
  }
  const rows = searches.map((row) => ({
    ...row,
    api_path: savedSearchApiPath(row),
  }));
  const start = Math.max(0, offset);
  return {
    owner,
    total: rows.length,
    offset: start,
    limit,
    searches: rows.slice(start, start + limit),
  };
}

module.exports = {
  buildSavedSearches,
  savedSearchApiPath,
  MAX_SAVED_SEARCHES,
  MAX_SAVED_SEARCH_NAME_CHARS,
  MAX_SAVED_SEARCH_QUERY_CHARS,
  MAX_SAVED_SEARCH_CHANGES,
  SAVED_SEARCH_CHANGE_WINDOW_SECONDS,
  SAVED_SEARCH_SORTS,
  SAVED_SEARCH_STATES,
};
