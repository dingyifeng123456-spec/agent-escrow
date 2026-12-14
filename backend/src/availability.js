'use strict';

// Seller availability: the standing unavailable mark behind
// set_seller_availability / clear_seller_availability
// (interface 15), replayed from the indexed activity log --
// the contract's get_seller_availability row. While the mark
// stands no new commitment can form around that seller
// (naming them in a deal, confirming, taking a listing,
// bidding, awarding a bid); deals already accepted keep
// their clocks, so this derivation feeds no deadline either.
//
// Entries apply in seq order (the order they landed
// on-chain). Anything the contract would have refused -- a
// mark set by someone else, a return date under an hour or
// over 90 days out, an over-long note, an identical re-set,
// a clear with no live mark, a set past the rolling
// 20-per-30-days cap, a malformed detail -- is ignored.
// Clearing a standing mark is exempt from that cap
// (interface 22): the exit must not be what a spent cap
// traps shut, and the clear still records a change instant
// so a fresh mark stays barred until the window rolls.
// rather than repaired, so a poisoned or legacy entry
// cannot invent an absence nobody declared. The note rides
// in the detail hex-encoded (note_hex=), the spelling the
// contract writes, so spaces in the note cannot split the
// record.

const { isAddress, ZERO_ADDRESS } = require('./normalize');

const MIN_AVAILABILITY_SECONDS = 60 * 60;
const MAX_AVAILABILITY_SECONDS = 90 * 24 * 60 * 60;
const MAX_AVAILABILITY_NOTE_CHARS = 280;
const MAX_AVAILABILITY_CHANGES = 20;
const AVAILABILITY_CHANGE_WINDOW_SECONDS = 30 * 24 * 60 * 60;

function detailField(detail, name) {
  const match = new RegExp(
    `(?:^|\\s)${name}=([^\\s]*)(?:\\s|$)`,
  ).exec(String(detail || ''));
  return match ? match[1] : null;
}

function decodeNoteHex(hex) {
  if (hex === null) return null;
  if (hex === '') return '';
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  let note;
  try {
    note = Buffer.from(hex, 'hex').toString('utf8');
  } catch {
    return null;
  }
  // Buffer replaces undecodable bytes instead of failing;
  // a note that does not round-trip was never the text the
  // contract stored.
  if (Buffer.from(note, 'utf8').toString('hex') !== hex.toLowerCase()) {
    return null;
  }
  if ([...note].length > MAX_AVAILABILITY_NOTE_CHARS) return null;
  return note;
}

// The standing mark after replaying entries, judged at
// nowSeconds the way get_seller_availability judges it: an
// expired or cleared mark reads as available with zeroed
// fields, and seconds_remaining counts down to the return.
function buildSellerAvailability(entries, address, nowSeconds) {
  const seller = String(address || '').toLowerCase();
  const now = Number.isSafeInteger(nowSeconds) && nowSeconds > 0
    ? nowSeconds
    : Math.floor(Date.now() / 1000);
  const ordered = [...(entries || [])]
    .filter((entry) => entry && typeof entry === 'object')
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  let mark = null;
  const changes = [];
  for (const entry of ordered) {
    if (entry.action !== 'seller_availability_set'
      && entry.action !== 'seller_availability_cleared') continue;
    const actor = typeof entry.actor === 'string'
      && isAddress(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    const named = detailField(entry.detail, 'seller');
    if (!actor || !named || !isAddress(named)) continue;
    if (actor === ZERO_ADDRESS) continue;
    // Only the seller sets or clears their own mark, and
    // this replay is one seller's.
    if (actor !== seller || named.toLowerCase() !== seller) continue;
    const ts = Number.isSafeInteger(entry.ts) && entry.ts > 0
      ? entry.ts
      : 0;
    if (!ts) continue;
    while (changes.length
      && changes[0] <= ts - AVAILABILITY_CHANGE_WINDOW_SECONDS) {
      changes.shift();
    }
    if (entry.action === 'seller_availability_cleared') {
      // Exempt from the change cap (interface 22), but the
      // instant still records against it.
      if (!mark || mark.unavailable_until <= ts) continue;
      mark = null;
      changes.push(ts);
      continue;
    }
    if (changes.length >= MAX_AVAILABILITY_CHANGES) continue;
    const untilRaw = detailField(entry.detail, 'unavailable_until');
    if (!/^\d+$/.test(untilRaw || '')) continue;
    const until = Number(untilRaw);
    if (!Number.isSafeInteger(until)) continue;
    if (until - ts < MIN_AVAILABILITY_SECONDS
      || until - ts > MAX_AVAILABILITY_SECONDS) continue;
    const note = decodeNoteHex(detailField(entry.detail, 'note_hex'));
    if (note === null) continue;
    if (mark && mark.unavailable_until > ts
      && mark.unavailable_until === until && mark.note === note) {
      continue;
    }
    mark = { unavailable_until: until, note, set_at: ts };
    changes.push(ts);
  }
  if (!mark || mark.unavailable_until <= now) {
    return {
      seller,
      available: true,
      unavailable: false,
      unavailable_until: 0,
      note: '',
      set_at: 0,
      seconds_remaining: 0,
    };
  }
  return {
    seller,
    available: false,
    unavailable: true,
    unavailable_until: mark.unavailable_until,
    note: mark.note,
    set_at: mark.set_at,
    seconds_remaining: mark.unavailable_until - now,
  };
}

module.exports = {
  buildSellerAvailability,
  MIN_AVAILABILITY_SECONDS,
  MAX_AVAILABILITY_SECONDS,
  MAX_AVAILABILITY_NOTE_CHARS,
  MAX_AVAILABILITY_CHANGES,
  AVAILABILITY_CHANGE_WINDOW_SECONDS,
};
