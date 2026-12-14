// Round-62 audit: the webhook verifier accepted a
// leading-zero timestamp respelling (the backend refused
// it in round 61; the SDK mirror had not), the CSV
// exporter missed the backend's full-width pipe/percent
// and Unicode-minus formula openers, CSV/calendar dates
// past the four-digit year spelled a signed six-digit
// year no importer reads, and unavailableUntil went
// through Date.parse -- a zone-less spelling read in the
// caller's local timezone, informal field orders guessed,
// and Feb 31 rolled into March.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import {
  AgentEscrowClient,
  auditLogToCsv,
  remindersToIcs,
  statementToCsv,
  webhooks,
} from '../src/index.js';

test('webhook verifier refuses a leading-zero timestamp', () => {
  const ts = 1765684800;
  const body = '{"a":1}';
  const secret = 's3cret';
  const signature = 'sha256=' + createHmac('sha256', secret)
    .update(`${ts}.${body}`).digest('hex');
  const verify = (timestamp) => webhooks.verify({
    secret, body, timestamp, signature, nowSeconds: ts,
  });
  assert.equal(verify(String(ts)), true);
  assert.equal(verify(ts), true);
  // The signature is over the canonical number, so the
  // respelled header must not verify against it.
  assert.equal(verify(`00${ts}`), false);
  assert.equal(verify(`0${ts}`), false);
  assert.equal(verify('0'), false);
});

test('statement CSV disarms every backend formula opener', () => {
  const csv = statementToCsv({ rows: [{
    deal_title: '\uff5ccalc',
    milestone_title: '\u22122+2',
    original_amount_wei: '0', paid_to_seller_wei: '0',
    refunded_to_buyer_wei: '0', locked_wei: '0',
  }] });
  assert.ok(csv.includes("'\uff5ccalc"), csv);
  assert.ok(csv.includes("'\u22122+2"), csv);
});

test('CSV and calendar dates stop at the four-digit year', () => {
  const past = 253402300800; // 10000-01-01T00:00:00Z
  const csv = statementToCsv({ rows: [{
    created_at: past, closed_at: past - 1,
    original_amount_wei: '0', paid_to_seller_wei: '0',
    refunded_to_buyer_wei: '0', locked_wei: '0',
  }] });
  assert.ok(csv.includes(`${past},,`), csv);
  assert.ok(csv.includes('9999-12-31T23:59:59.000Z'), csv);
  assert.ok(!csv.includes('+010000'), csv);

  const audit = auditLogToCsv({ entries: [{ ts: past }] });
  assert.ok(!audit.includes('+010000'), audit);

  const row = (deadline) => ({
    deal_id: 1, milestone_index: 0, kind: 'delivery_due',
    deadline, deal_title: 'A', action: 'submit_delivery',
    role: 'seller', amount_wei: '5',
  });
  const ics = remindersToIcs({
    now: 1700000000, reminders: [row(past - 1)],
  });
  assert.ok(ics.includes('DTSTART:99991231T235959Z'), ics);
  for (const schedule of [
    { now: 1700000000, reminders: [row(past)] },
    { now: past, reminders: [row(1700100000)] },
  ]) {
    assert.throws(
      () => remindersToIcs(schedule),
      (error) => error.code === 'bad_input',
    );
  }
});

test('unavailableUntil is unix seconds or strict ISO', () => {
  const client = new AgentEscrowClient({});
  const now = Math.floor(Date.now() / 1000);
  const target = now + 3 * 86400;
  const iso = new Date(target * 1000).toISOString();
  const plan = (unavailableUntil) => client.planWrite(
    'setSellerAvailability', { unavailableUntil },
  ).args[0];
  assert.equal(plan(target), String(target));
  assert.equal(plan(BigInt(target)), String(target));
  // The digit string the CLI's --until carries.
  assert.equal(plan(String(target)), String(target));
  assert.equal(plan(iso), String(target));
  // An explicit offset names the same instant anywhere.
  const shifted = new Date((target + 8 * 3600) * 1000)
    .toISOString().slice(0, 19) + '+08:00';
  assert.equal(plan(shifted), String(target));
  // Date-only reads as UTC midnight.
  const dateOnly = iso.slice(0, 10);
  assert.equal(
    plan(dateOnly),
    String(Date.parse(`${dateOnly}T00:00:00Z`) / 1000),
  );
  for (const bad of [
    iso.slice(0, 19), // zone-less: local-time guess
    `${iso.slice(0, 10)} 00:00:00Z`, // space separator
    '12/31/2099', 'Jan 1 2099',
    'Thu, 17 Dec 2026 00:55:00 GMT', // HTTP-date
    '2099-02-31T00:00:00Z', // impossible calendar date
    '2099-13-01T00:00:00Z',
    '2099-01-01T24:00:00Z',
    '2099-01-01T00:00:60Z', // leap second
    '2099-01-01T00:00:00+15:00', // no such offset
    '2099-01-01T00:00:00+14:01',
    `0${target}`, // padded epoch spelling
    '+123', '1e9', 'not a date',
  ]) {
    // Refused as a spelling, not merely out of range:
    // Feb 31 inside the window used to roll into March
    // and plan a return date days after the one named.
    assert.throws(
      () => plan(bad),
      (error) => error.code === 'bad_window'
        && /ISO date-time/.test(error.message),
      bad,
    );
  }
});
