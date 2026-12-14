'use strict';

// Round 51: seller availability. set_seller_availability /
// clear_seller_availability (interface 15) mark a seller
// unavailable for new work until a chosen instant; the
// standing mark derives from the indexed availability
// activity with the contract get_seller_availability
// semantics, and rides in seller stats. Deals already
// accepted keep their clocks.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildSellerAvailability, MAX_AVAILABILITY_CHANGES,
} = require('../src/availability');
const {
  ACTIVITY_ACTIONS, normalizeDeal,
} = require('../src/normalize');
const { validateSnapshot } = require('../src/indexer');
const { matchesSubscription } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const SELLER_B = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const HOUR = 3600;
const NOW = 1_700_000_000;

let seq = 0;
function setEntry(actor, seller, ts, until, note = '') {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'seller_availability_set', actor,
    detail: `seller=${seller} unavailable_until=${until} `
      + `note_hex=${Buffer.from(note, 'utf8').toString('hex')}`,
  };
}
function clearEntry(actor, seller, ts) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'seller_availability_cleared', actor,
    detail: `seller=${seller}`,
  };
}

test('availability replays set, revise, clear and lapse', () => {
  seq = 0;
  const entries = [
    setEntry(SELLER, SELLER, NOW, NOW + 7 * DAY, 'Away this week.'),
  ];
  let view = buildSellerAvailability(entries, SELLER, NOW + DAY);
  assert.deepEqual(view, {
    seller: SELLER,
    available: false,
    unavailable: true,
    unavailable_until: NOW + 7 * DAY,
    note: 'Away this week.',
    set_at: NOW,
    seconds_remaining: 6 * DAY,
  });
  // A revision moves the return date; the note round-trips
  // non-ASCII text through the hex detail.
  entries.push(setEntry(
    SELLER, SELLER, NOW + DAY, NOW + 10 * DAY, '下周回来'));
  view = buildSellerAvailability(entries, SELLER, NOW + DAY);
  assert.equal(view.unavailable_until, NOW + 10 * DAY);
  assert.equal(view.note, '下周回来');
  // Lapsed reads as available with zeroed fields.
  view = buildSellerAvailability(entries, SELLER, NOW + 10 * DAY);
  assert.equal(view.available, true);
  assert.equal(view.unavailable_until, 0);
  assert.equal(view.note, '');
  // Clearing reopens early.
  entries.push(clearEntry(SELLER, SELLER, NOW + 2 * DAY));
  view = buildSellerAvailability(entries, SELLER, NOW + 2 * DAY);
  assert.equal(view.available, true);
  assert.equal(
    buildSellerAvailability([], OTHER, NOW).available, true);
});

test('availability ignores what the contract would refuse', () => {
  seq = 0;
  const entries = [
    // Someone else marking the seller away.
    setEntry(BUYER, SELLER, NOW, NOW + DAY, 'Not theirs.'),
    // Return under an hour / over 90 days out.
    setEntry(SELLER, SELLER, NOW, NOW + HOUR - 1),
    setEntry(SELLER, SELLER, NOW, NOW + 90 * DAY + 1),
    // Over-long note.
    setEntry(SELLER, SELLER, NOW, NOW + DAY, 'x'.repeat(281)),
    // Clear with no live mark.
    clearEntry(SELLER, SELLER, NOW),
    // Malformed detail.
    {
      seq: seq++, ts: NOW, deal_id: -1, milestone_index: -1,
      action: 'seller_availability_set', actor: SELLER,
      detail: `seller=${SELLER} unavailable_until=soon note_hex=zz`,
    },
    // The one real mark, then an identical re-set.
    setEntry(SELLER, SELLER, NOW + HOUR, NOW + 3 * DAY, 'Away.'),
    setEntry(SELLER, SELLER, NOW + 2 * HOUR, NOW + 3 * DAY, 'Away.'),
  ];
  const view = buildSellerAvailability(entries, SELLER, NOW + DAY);
  assert.equal(view.unavailable, true);
  assert.equal(view.set_at, NOW + HOUR);
  assert.equal(view.note, 'Away.');
  // The rolling change cap holds in derivation too: twenty
  // changes land, the twenty-first is ignored.
  seq = 0;
  const many = [];
  for (let i = 0; i < MAX_AVAILABILITY_CHANGES / 2; i++) {
    many.push(setEntry(SELLER, SELLER, NOW + i, NOW + DAY + i));
    many.push(clearEntry(SELLER, SELLER, NOW + i));
  }
  many.push(setEntry(SELLER, SELLER, NOW + 100, NOW + 2 * DAY));
  assert.equal(
    buildSellerAvailability(many, SELLER, NOW + 200).available,
    true);
  // Interface 22: clearing a standing mark is exempt from
  // the spent cap, but a fresh set stays barred.
  seq = 0;
  const spent = [];
  for (let i = 0; i < 9; i++) {
    spent.push(setEntry(SELLER, SELLER, NOW + i, NOW + DAY + i));
    spent.push(clearEntry(SELLER, SELLER, NOW + i));
  }
  spent.push(setEntry(SELLER, SELLER, NOW + 50, NOW + 2 * DAY));
  spent.push(setEntry(SELLER, SELLER, NOW + 51, NOW + 3 * DAY));
  assert.equal(
    buildSellerAvailability(spent, SELLER, NOW + 51).unavailable,
    true);
  spent.push(clearEntry(SELLER, SELLER, NOW + 52));
  assert.equal(
    buildSellerAvailability(spent, SELLER, NOW + 52).available,
    true);
  spent.push(setEntry(SELLER, SELLER, NOW + 53, NOW + 4 * DAY));
  assert.equal(
    buildSellerAvailability(spent, SELLER, NOW + 53).available,
    true);
  assert.ok(ACTIVITY_ACTIONS.includes('seller_availability_set'));
  assert.ok(ACTIVITY_ACTIONS.includes('seller_availability_cleared'));
});

test('deal-less availability entries index; deal fields normalize', () => {
  const snapshot = {
    deals: [],
    stats: { deal_count: 0 },
    activity: [{
      seq: 0, ts: NOW, deal_id: -1, milestone_index: -1,
      action: 'seller_availability_set', actor: SELLER,
      detail: `seller=${SELLER} unavailable_until=${NOW + DAY} `
        + 'note_hex=',
    }],
    activity_total: 1,
  };
  const { activity, skipped } = validateSnapshot(snapshot, {});
  assert.equal(activity.length, 1);
  assert.equal(skipped.activity.length, 0);
  const deal = normalizeDeal({
    deal_id: 1, buyer: BUYER, seller: SELLER,
    seller_assigned: true, state: 'PENDING_SELLER_ACCEPT',
    amount_wei: '100', milestones: [],
    seller_available: false,
    seller_unavailable_until: NOW + DAY,
    seller_availability_note: 'Away.',
  });
  assert.equal(deal.seller_available, false);
  assert.equal(deal.seller_unavailable_until, NOW + DAY);
  assert.equal(deal.seller_availability_note, 'Away.');
  // Older payloads read as available.
  const legacy = normalizeDeal({
    deal_id: 2, buyer: BUYER, seller: SELLER,
    seller_assigned: true, state: 'OPEN',
    amount_wei: '100', milestones: [],
  });
  assert.equal(legacy.seller_available, true);
  assert.equal(legacy.seller_unavailable_until, 0);
});

test('address-filtered webhooks match only the seller', () => {
  const data = {
    activity: {
      action: 'seller_availability_set', actor: SELLER,
      detail: `seller=${SELLER} unavailable_until=${NOW + DAY} `
        + 'note_hex=',
    },
  };
  const sub = (address) => ({ events: ['activity'], address });
  assert.equal(
    matchesSubscription(sub(SELLER), 'activity', null, null, data),
    true);
  assert.equal(
    matchesSubscription(sub(BUYER), 'activity', null, null, data),
    false);
  assert.equal(
    matchesSubscription(sub(OTHER), 'activity', null, null, data),
    false);
});

async function startApp(t) {
  const app = await createApp(loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
  }), silent);
  const address = await app.listen();
  t.after(() => app.close());
  return `http://127.0.0.1:${address.port}`;
}

test('availability route serves the mark, refuses bad input',
  async (t) => {
    const base = await startApp(t);
    // Mock: SELLER_B marked themselves away for three days.
    const res = await fetch(
      `${base}/api/sellers/${SELLER_B}/availability`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.seller, SELLER_B);
    assert.equal(body.available, false);
    assert.equal(body.unavailable, true);
    assert.equal(body.note, 'Away until Monday.');
    assert.ok(body.unavailable_until > Math.floor(Date.now() / 1000));
    assert.ok(body.seconds_remaining > 0);
    assert.ok(body.contract);
    assert.ok(body.chain_id);
    // Seller stats carry the same standing mark.
    const stats = await (await fetch(`${base}/api/sellers/${SELLER_B}`))
      .json();
    assert.equal(stats.available, false);
    assert.equal(stats.unavailable_until, body.unavailable_until);
    assert.equal(stats.availability_note, 'Away until Monday.');
    // A seller with no mark reads as available.
    const open = await (await fetch(
      `${base}/api/sellers/${SELLER}/availability`)).json();
    assert.equal(open.available, true);
    assert.equal(open.unavailable_until, 0);

    const head = await fetch(
      `${base}/api/sellers/${SELLER_B}/availability`,
      { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const cases = [
      [`/api/sellers/${ZERO}/availability`, 400, 'address'],
      ['/api/sellers/nope/availability', 400, 'address'],
      [`/api/sellers/${SELLER}/availability?limit=1`, 400, 'limit'],
    ];
    for (const [path, status, param] of cases) {
      const bad = await fetch(base + path);
      assert.equal(bad.status, status, path);
      assert.equal((await bad.json()).error.param, param, path);
    }
    const wrongMethod = await fetch(
      `${base}/api/sellers/${SELLER}/availability`,
      { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.get('allow'), /GET/);

    const activity = await (await fetch(
      `${base}/api/activity?action=seller_availability_set`)).json();
    assert.equal(activity.activity.length, 1);
    const info = await (await fetch(`${base}/`)).json();
    assert.ok(info.endpoints.includes(
      'GET /api/sellers/:address/availability'));
    const openapi = await (await fetch(`${base}/api/openapi.json`))
      .json();
    const path = openapi.paths['/api/sellers/{address}/availability'];
    assert.ok(path && path.get);
    assert.equal(path.get.operationId, 'getSellerAvailability');
    assert.ok(openapi.components.schemas.SellerAvailability);
    assert.ok(
      openapi.components.schemas.SellerStats.required
        .includes('available'));
  });
