// Round 51: seller availability -- buildSellerAvailability
// offline replay, sellerAvailability read shape,
// setSellerAvailability / clearSellerAvailability planning
// and plan revalidation, the interface-15 capability, and
// the CLI availability / set-availability /
// clear-availability commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildSellerAvailability,
  capabilitiesFromStats,
  FEATURE_MIN_INTERFACE_VERSION,
  LIMITS,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const DAY = 86400;
const HOUR = 3600;
const NOW = 1_800_000_000;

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

test('buildSellerAvailability replays set, revise, clear, lapse', () => {
  seq = 0;
  const entries = [
    setEntry(SELLER, SELLER, NOW, NOW + 7 * DAY, 'Away this week.'),
  ];
  assert.deepEqual(
    buildSellerAvailability(entries, SELLER, { nowSeconds: NOW + DAY }),
    {
      seller: SELLER,
      available: false,
      unavailable: true,
      unavailable_until: NOW + 7 * DAY,
      note: 'Away this week.',
      set_at: NOW,
      seconds_remaining: 6 * DAY,
    },
  );
  entries.push(setEntry(
    SELLER, SELLER, NOW + DAY, NOW + 10 * DAY, '下周回来'));
  const revised = buildSellerAvailability(
    entries, SELLER, { nowSeconds: NOW + DAY });
  assert.equal(revised.unavailable_until, NOW + 10 * DAY);
  assert.equal(revised.note, '下周回来');
  assert.equal(buildSellerAvailability(
    entries, SELLER, { nowSeconds: NOW + 10 * DAY }).available, true);
  entries.push(clearEntry(SELLER, SELLER, NOW + 2 * DAY));
  assert.equal(buildSellerAvailability(
    entries, SELLER, { nowSeconds: NOW + 2 * DAY }).available, true);
  // What the contract would refuse is ignored, not repaired.
  seq = 0;
  const poisoned = [
    setEntry(BUYER, SELLER, NOW, NOW + DAY, 'Not theirs.'),
    setEntry(SELLER, SELLER, NOW, NOW + HOUR - 1),
    setEntry(SELLER, SELLER, NOW, NOW + 90 * DAY + 1),
    setEntry(SELLER, SELLER, NOW, NOW + DAY, 'x'.repeat(281)),
    clearEntry(SELLER, SELLER, NOW),
  ];
  assert.equal(buildSellerAvailability(
    poisoned, SELLER, { nowSeconds: NOW }).available, true);
  // Interface 22: clearing a standing mark is exempt from
  // the spent change cap, a fresh set stays barred.
  seq = 0;
  const spent = [];
  for (let i = 0; i < 9; i++) {
    spent.push(setEntry(SELLER, SELLER, NOW + i, NOW + DAY + i));
    spent.push(clearEntry(SELLER, SELLER, NOW + i));
  }
  spent.push(setEntry(SELLER, SELLER, NOW + 50, NOW + 2 * DAY));
  spent.push(setEntry(SELLER, SELLER, NOW + 51, NOW + 3 * DAY));
  spent.push(clearEntry(SELLER, SELLER, NOW + 52));
  assert.equal(buildSellerAvailability(
    spent, SELLER, { nowSeconds: NOW + 52 }).available, true);
  spent.push(setEntry(SELLER, SELLER, NOW + 53, NOW + 4 * DAY));
  assert.equal(buildSellerAvailability(
    spent, SELLER, { nowSeconds: NOW + 53 }).available, true);
  assert.throws(
    () => buildSellerAvailability([], SELLER, { nowSeconds: -1 }),
    (error) => error.code === 'bad_input',
  );
});

test('setSellerAvailability plans exactly and refuses bad input', () => {
  const client = new AgentEscrowClient({});
  const now = Math.floor(Date.now() / 1000);
  const byDuration = client.planWrite('setSellerAvailability', {
    unavailableFor: '7d', note: 'Away.',
  });
  assert.equal(byDuration.functionName, 'set_seller_availability');
  assert.equal(byDuration.args[1], 'Away.');
  const until = Number(byDuration.args[0]);
  assert.ok(until >= now + 7 * DAY - 5 && until <= now + 7 * DAY + 5);
  assert.equal(byDuration.valueWei, '0');
  const byInstant = client.planWrite('setSellerAvailability', {
    unavailableUntil: now + 3 * DAY,
  });
  assert.equal(byInstant.args[0], String(now + 3 * DAY));
  assert.equal(byInstant.args[1], '');
  const byIso = client.planWrite('setSellerAvailability', {
    unavailableUntil: new Date((now + 3 * DAY) * 1000).toISOString(),
  });
  assert.equal(byIso.args[0], String(now + 3 * DAY));
  const clear = client.planWrite('clearSellerAvailability', {});
  assert.equal(clear.functionName, 'clear_seller_availability');
  assert.deepEqual(clear.args, []);
  for (const input of [
    {},
    { unavailableFor: '7d', unavailableUntil: now + DAY },
    { unavailableFor: '30m' },
    { unavailableFor: '91d' },
    { unavailableUntil: now + HOUR - 60 },
    { unavailableUntil: now + 91 * DAY },
    { unavailableUntil: 'not a date' },
    { unavailableFor: '7d', note: 'x'.repeat(281) },
    { unavailableFor: '7d', bogus: 1 },
  ]) {
    assert.throws(
      () => client.planWrite('setSellerAvailability', input),
      (error) => error instanceof Error,
      JSON.stringify(input),
    );
  }
  // Plan revalidation refuses a tampered or stale mark.
  const tampered = {
    ...byDuration,
    args: [String(now + 30 * 60), 'Away.'],
  };
  assert.throws(
    () => client.checkPlan(tampered),
    (error) => error.code === 'bad_plan',
  );
  const longNote = {
    ...byDuration,
    args: [byDuration.args[0], 'x'.repeat(281)],
  };
  assert.throws(
    () => client.checkPlan(longNote),
    (error) => error.code === 'bad_plan',
  );
  assert.equal(LIMITS.availabilityNoteChars, 280);
  assert.deepEqual([...LIMITS.availabilityWindow], [3600, 7776000]);
});

test('sellerAvailability read shape and capability gate', async () => {
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(FEATURE_MIN_INTERFACE_VERSION.sellerAvailability, 15);
  assert.equal(
    capabilitiesFromStats({ interface_version: 15 })
      .features.sellerAvailability,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 14 })
      .features.sellerAvailability,
    false,
  );
  const mark = {
    seller: SELLER, available: false, unavailable: true,
    unavailable_until: NOW + DAY, note: 'Away.', set_at: NOW,
    seconds_remaining: DAY,
  };
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName }) => {
        assert.equal(functionName, 'get_seller_availability');
        return JSON.stringify(mark);
      },
    },
  });
  assert.deepEqual(await client.sellerAvailability(SELLER), mark);
  const broken = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify({
        ...mark, available: true,
      }),
    },
  });
  await assert.rejects(
    () => broken.sellerAvailability(SELLER),
    (error) => error.code === 'read_failed',
  );
});

test('CLI availability commands plan and read', async () => {
  let out = '';
  let err = '';
  const io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    env: {},
  };
  assert.equal(await run(
    ['set-availability', '--for', '7d', '--note', 'Away.', '--dry-run'],
    io), 0);
  const planned = JSON.parse(out);
  assert.equal(planned.sent, false);
  assert.equal(planned.plan.method, 'setSellerAvailability');
  assert.equal(planned.plan.args[1], 'Away.');
  out = '';
  assert.equal(await run(['clear-availability', '--dry-run'], io), 0);
  assert.equal(
    JSON.parse(out).plan.functionName, 'clear_seller_availability');
  out = '';
  assert.equal(await run(
    ['set-availability', '--for', '7d', '--until', '2027-01-20'],
    io), 2);
  assert.match(err, /exactly one of --for \/ --until/);
  // The read command derives the mark from the activity log.
  seq = 0;
  const entries = [
    setEntry(SELLER, SELLER, NOW, NOW + 365 * DAY, 'Away.'),
  ];
  // A year out is past the contract window and ignored; use
  // a live mark relative to the real clock instead.
  const realNow = Math.floor(Date.now() / 1000);
  entries[0] = setEntry(
    SELLER, SELLER, realNow - HOUR, realNow + 3 * DAY, 'Away.');
  out = '';
  const code = await run(
    ['availability', '--address', SELLER],
    {
      ...io,
      clientFactory: async () => ({
        exportSellerAvailability: async (address) => (
          buildSellerAvailability(entries, address)),
      }),
    },
  );
  assert.equal(code, 0);
  const body = JSON.parse(out);
  assert.equal(body.unavailable, true);
  assert.equal(body.note, 'Away.');
});
