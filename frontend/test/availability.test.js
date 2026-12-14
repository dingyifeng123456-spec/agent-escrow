// Round 51: seller availability -- the away-mark replay
// helper, deal normalization, capability gating, copy in
// both languages, and the app wiring (My Deals panel,
// pre-signing blocks, seller banner, activity labels).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const SELLER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const T0 = 1_700_000_000;
const DAY = 86400;

let seq = 0;
function setEntry(actor, seller, ts, until, note) {
  const hex = Buffer.from(note, 'utf8').toString('hex');
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'seller_availability_set', actor,
    detail: `seller=${seller} unavailable_until=${until}`
      + ` note_hex=${hex}`,
  };
}
function clearEntry(actor, seller, ts) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'seller_availability_cleared', actor,
    detail: `seller=${seller}`,
  };
}

test('buildSellerAvailability replays set, revise, clear, lapse', () => {
  seq = 0;
  const log = [
    setEntry(SELLER, SELLER, T0, T0 + 7 * DAY, 'Away'),
  ];
  let view = F.buildSellerAvailability(log, SELLER, T0 + DAY);
  assert.equal(view.available, false);
  assert.equal(view.unavailable, true);
  assert.equal(view.unavailable_until, T0 + 7 * DAY);
  assert.equal(view.note, 'Away');
  assert.equal(view.set_at, T0);
  assert.equal(view.seconds_remaining, 6 * DAY);
  // Another seller is untouched; unknown reads available.
  assert.equal(
    F.buildSellerAvailability(log, OTHER, T0).available, true);
  // Revise moves the return time and note.
  log.push(setEntry(SELLER, SELLER, T0 + DAY,
    T0 + 3 * DAY, 'Back soon'));
  view = F.buildSellerAvailability(log, SELLER, T0 + DAY);
  assert.equal(view.unavailable_until, T0 + 3 * DAY);
  assert.equal(view.note, 'Back soon');
  // Lapse reads available with cleared fields.
  view = F.buildSellerAvailability(log, SELLER, T0 + 3 * DAY);
  assert.deepEqual(
    [view.available, view.unavailable_until, view.note,
      view.seconds_remaining],
    [true, 0, '', 0]);
  // Clear ends a live mark early.
  seq = 0;
  const cleared = [
    setEntry(SELLER, SELLER, T0, T0 + 7 * DAY, ''),
    clearEntry(SELLER, SELLER, T0 + DAY),
  ];
  assert.equal(F.buildSellerAvailability(
    cleared, SELLER, T0 + DAY).available, true);
});

test('buildSellerAvailability ignores entries the contract rejects', () => {
  seq = 0;
  const log = [
    // Someone else marking the seller away.
    setEntry(OTHER, SELLER, T0, T0 + 7 * DAY, 'fake'),
    // Return too soon / too far.
    setEntry(SELLER, SELLER, T0, T0 + 60, 'soon'),
    setEntry(SELLER, SELLER, T0, T0 + 91 * DAY, 'far'),
    // Note over the 280-character cap.
    setEntry(SELLER, SELLER, T0, T0 + DAY, 'x'.repeat(281)),
    // Clear with nothing live.
    clearEntry(SELLER, SELLER, T0),
  ];
  assert.equal(
    F.buildSellerAvailability(log, SELLER, T0).available, true);
  // A Chinese note round-trips through note_hex.
  log.push(setEntry(SELLER, SELLER, T0, T0 + DAY, '周一回来'));
  const view = F.buildSellerAvailability(log, SELLER, T0);
  assert.equal(view.note, '周一回来');
  // An identical repeat is ignored, keeping the first set_at.
  log.push(setEntry(SELLER, SELLER, T0 + 3600,
    T0 + DAY, '周一回来'));
  assert.equal(
    F.buildSellerAvailability(log, SELLER, T0).set_at, T0);
  // Interface 22: clearing a standing mark is exempt from
  // the spent change cap, a fresh set stays barred.
  seq = 0;
  const spent = [];
  for (let i = 0; i < 9; i++) {
    spent.push(setEntry(SELLER, SELLER, T0 + i, T0 + DAY + i, ''));
    spent.push(clearEntry(SELLER, SELLER, T0 + i));
  }
  spent.push(setEntry(SELLER, SELLER, T0 + 50, T0 + 2 * DAY, ''));
  spent.push(setEntry(SELLER, SELLER, T0 + 51, T0 + 3 * DAY, ''));
  spent.push(clearEntry(SELLER, SELLER, T0 + 52));
  assert.equal(
    F.buildSellerAvailability(spent, SELLER, T0 + 52).available,
    true);
  spent.push(setEntry(SELLER, SELLER, T0 + 53, T0 + 4 * DAY, ''));
  assert.equal(
    F.buildSellerAvailability(spent, SELLER, T0 + 53).available,
    true);
});

test('availability capability gates on interface 15', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.sellerAvailability, 15);
  assert.equal(F.featureAvailable(14, 'sellerAvailability'), false);
  assert.equal(F.featureAvailable(15, 'sellerAvailability'), true);
  assert.equal(F.featureAvailable(null, 'sellerAvailability'), null);
  assert.equal(F.AVAILABILITY_NOTE_CHARS, 280);
});

test('normDeal carries seller availability, defaults available', () => {
  const base = {
    deal_id: 1, buyer: OTHER, seller: SELLER,
    total_amount_wei: '1000', title: 'T', criteria: 'C',
    state: 'PENDING_SELLER_ACCEPT', milestones: [],
  };
  const old = F.normDeal(base);
  assert.equal(old.sellerAvailable, true);
  assert.equal(old.sellerUnavailableUntil, 0);
  assert.equal(old.sellerAvailabilityNote, '');
  const away = F.normDeal({
    ...base, seller_available: false,
    seller_unavailable_until: T0 + DAY,
    seller_availability_note: 'Away',
  });
  assert.equal(away.sellerAvailable, false);
  assert.equal(away.sellerUnavailableUntil, T0 + DAY);
  assert.equal(away.sellerAvailabilityNote, 'Away');
});

test('availability copy exists in both languages', () => {
  for (const key of [
    'availabilityTitle', 'availabilitySub',
    'availabilityNowAvailable', 'availabilityNowAway',
    'availabilityDaysLabel', 'availabilityNoteLabel',
    'availabilitySet', 'availabilityClear',
    'modalAvailabilityTitle', 'modalAvailabilityDesc',
    'receiptAvailabilitySet', 'receiptAvailabilityCleared',
    'sellerAwayChip', 'errSellerAway', 'errYouAway',
    'errBidderAway', 'evAvailabilitySet',
    'evAvailabilityCleared', 'methodSetAvailability',
    'methodClearAvailability',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
});

test('app wires panel, pre-signing blocks and labels', () => {
  const app = readSource('app.js');
  for (const needle of [
    'get_seller_availability',
    'set_seller_availability',
    'clear_seller_availability',
    'renderMineAvailability',
    'availabilityBlock(account,"errYouAway")',
    'availabilityBlock(\n      bid.seller,"errBidderAway")',
    'seller,"errSellerAway"',
    'seller_availability_set:"evAvailabilitySet"',
    'seller_availability_cleared:"evAvailabilityCleared"',
    'set_seller_availability:"methodSetAvailability"',
    'id="availabilityDays"',
    'id="availabilityClearBtn"',
    'sellerAwayChip',
  ]) {
    assert.ok(app.includes(needle), `app.js wires ${needle}`);
  }
  const template = readSource('index.template.html');
  assert.ok(template.includes('id="mineAvailability"'),
    'template carries the availability panel');
});
