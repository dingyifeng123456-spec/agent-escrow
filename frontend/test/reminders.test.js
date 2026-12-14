// Round 48: deadline reminder schedule -- the reminder
// helpers (one party's live deadlines soonest first, with
// the 7-day / 1-day / 1-hour instants, and the iCalendar
// form), copy in both languages, and the app wiring (the
// My Deals panel and its calendar download).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const HOUR = 3600;
const NOW = 1_800_000_000;

function rawDeal(id, state, extra = {}) {
  return {
    deal_id: id, title: `Deal ${id}`, buyer: BUYER,
    seller: SELLER, seller_assigned: true, state,
    total_amount_wei: '1000', created_at: NOW - DAY,
    milestones: [{
      index: 0, title: 'Part 1', state: 'OPEN',
      amount_wei: '1000',
    }],
    ...extra,
  };
}

function scheduleDeals() {
  return [
    rawDeal(0, 'LISTED', {
      seller: ZERO, seller_assigned: false,
      listing_deadline: NOW + 30 * DAY,
      milestones: [{
        index: 0, title: 'Part 1', state: 'PENDING',
        amount_wei: '1000',
      }],
    }),
    rawDeal(1, 'PENDING_SELLER_ACCEPT', {
      accept_deadline: NOW + 3 * DAY,
      milestones: [{
        index: 0, title: 'Part 1', state: 'PENDING',
        amount_wei: '1000',
      }],
    }),
    rawDeal(2, 'OPEN', {
      milestones: [{
        index: 0, title: 'Part 1', state: 'OPEN',
        amount_wei: '1000', delivery_deadline: NOW + 7 * DAY,
      }],
    }),
    rawDeal(3, 'DELIVERED', {
      milestones: [{
        index: 0, title: 'Part 1', state: 'DELIVERED',
        amount_wei: '1000', review_deadline: NOW + 3 * DAY,
      }],
    }),
  ].map((raw) => F.normDeal(raw));
}

test('buildReminders names only the actor deadlines', () => {
  const buyer = F.buildReminders(scheduleDeals(), BUYER, NOW);
  assert.equal(buyer.horizon_seconds, 30 * DAY);
  assert.deepEqual(
    buyer.reminders.map((row) => [row.kind, row.deal_id]),
    [['review_due', 3], ['listing_expiry', 0]],
  );
  const review = buyer.reminders[0];
  assert.equal(review.action, 'accept_delivery');
  assert.equal(review.urgency, 'within_7d');
  assert.deepEqual(review.remind_at, [
    NOW + 3 * DAY - 7 * DAY, NOW + 2 * DAY, NOW + 3 * DAY - HOUR,
  ]);
  assert.equal(review.next_remind_at, NOW + 2 * DAY);
  const seller = F.buildReminders(scheduleDeals(), SELLER, NOW);
  assert.deepEqual(
    seller.reminders.map((row) => row.kind),
    ['seller_accept_due', 'delivery_due'],
  );
  assert.equal(F.buildReminders(scheduleDeals(), ZERO, NOW).total, 0);
});

test('buildReminders horizon, overdue and hard expiry', () => {
  const open = scheduleDeals()[2];
  assert.equal(F.buildReminders([open], SELLER, NOW, DAY).total, 0);
  assert.equal(
    F.buildReminders([open], SELLER, NOW, 365 * DAY).horizon_seconds,
    90 * DAY,
  );
  const late = F.buildReminders(
    [open], SELLER, NOW + 7 * DAY + HOUR,
  ).reminders[0];
  assert.equal(late.overdue, true);
  assert.equal(late.next_remind_at, 0);
  // Interface 22: overdue rows name claim_timeout, and a
  // judge row at the failure cap does even before its
  // deadline.
  assert.equal(late.action, 'claim_timeout');
  const exhausted = F.normDeal(rawDeal(8, 'DISPUTED', {
    milestones: [{
      index: 0, title: 'Part 1', state: 'DISPUTED',
      amount_wei: '1000', judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY, judge_failures: 3,
    }],
  }));
  assert.equal(
    F.buildReminders([exhausted], BUYER, NOW)
      .reminders[0].action,
    'claim_timeout');
  // Interface 27: at the cap the row points at when the
  // fallback claim becomes available -- the last failure
  // inside this dispute, or judge_next_at when the cap
  // was spent in an earlier withdrawn dispute.
  const cappedHere = F.normDeal(rawDeal(10, 'DISPUTED', {
    milestones: [{
      index: 0, title: 'Part 1', state: 'DISPUTED',
      amount_wei: '1000', disputed_at: NOW - DAY,
      last_judge_failure_at: NOW - HOUR,
      judge_next_at: NOW - HOUR,
      judge_deadline: NOW + 7 * DAY, judge_failures: 3,
    }],
  }));
  const cappedRow = F.buildReminders([cappedHere], BUYER, NOW)
    .reminders[0];
  assert.equal(cappedRow.action, 'claim_timeout');
  assert.equal(cappedRow.deadline, NOW - HOUR);
  const cappedEarlier = F.normDeal(rawDeal(11, 'DISPUTED', {
    milestones: [{
      index: 0, title: 'Part 1', state: 'DISPUTED',
      amount_wei: '1000', disputed_at: NOW,
      last_judge_failure_at: NOW - 10 * DAY,
      judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY, judge_failures: 3,
    }],
  }));
  assert.equal(
    F.buildReminders([cappedEarlier], BUYER, NOW)
      .reminders[0].deadline,
    NOW + DAY);
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.judgeCapReminderDeadline,
    27);
  const offered = F.normDeal(rawDeal(4, 'DELIVERED', {
    milestones: [{
      index: 0, title: 'Part 1', state: 'DELIVERED',
      amount_wei: '1000', review_deadline: NOW + 3 * DAY,
      settlement_proposer: SELLER,
      settlement_expires_at: NOW + 2 * DAY,
    }],
  }));
  assert.deepEqual(
    F.buildReminders([offered], BUYER, NOW)
      .reminders.map((row) => row.kind),
    ['settlement_offer_expiry', 'review_due'],
  );
  assert.deepEqual(
    F.buildReminders([offered], BUYER, NOW + 2 * DAY + 1)
      .reminders.map((row) => row.kind),
    ['review_due'],
  );
  // Interface 25: once a delivery, review, seller-
  // confirmation or pause deadline has lapsed, the row
  // also stands on the counterparty's schedule naming
  // claim_timeout; before the lapse it does not (the
  // actor-only schedule above).
  const lapsed = [
    rawDeal(20, 'OPEN', {
      milestones: [{
        index: 0, title: 'Part 1', state: 'OPEN',
        amount_wei: '1000', delivery_deadline: NOW - HOUR,
      }],
    }),
    rawDeal(21, 'DELIVERED', {
      milestones: [{
        index: 0, title: 'Part 1', state: 'DELIVERED',
        amount_wei: '1000', review_deadline: NOW - HOUR,
      }],
    }),
    rawDeal(22, 'PENDING_SELLER_ACCEPT', {
      accept_deadline: NOW - HOUR,
      milestones: [{
        index: 0, title: 'Part 1', state: 'PENDING',
        amount_wei: '1000',
      }],
    }),
    rawDeal(23, 'OPEN', {
      paused: true, pause_deadline: NOW - HOUR,
      milestones: [{
        index: 0, title: 'Part 1', state: 'PENDING',
        amount_wei: '1000',
      }],
    }),
  ].map((raw) => F.normDeal(raw));
  const buyerRows = F.buildReminders(lapsed, BUYER, NOW)
    .reminders;
  assert.deepEqual(
    buyerRows.map((row) => [row.kind, row.action, row.role]),
    [['delivery_due', 'claim_timeout', 'buyer'],
      ['review_due', 'claim_timeout', 'buyer'],
      ['seller_accept_due', 'claim_timeout', 'buyer'],
      ['pause_expiry', 'claim_timeout', 'buyer']],
  );
  assert.ok(buyerRows.every((row) => row.overdue
    && row.actor === BUYER && row.counterparty === SELLER));
  const sellerRows = F.buildReminders(lapsed, SELLER, NOW)
    .reminders;
  assert.deepEqual(
    sellerRows.map((row) => [row.kind, row.action, row.role]),
    [['delivery_due', 'claim_timeout', 'seller'],
      ['review_due', 'claim_timeout', 'seller'],
      ['seller_accept_due', 'claim_timeout', 'seller'],
      ['pause_expiry', 'claim_timeout', 'seller']],
  );
  assert.ok(sellerRows.every((row) => row.overdue
    && row.actor === SELLER && row.counterparty === BUYER));
  // Interface 26: the seller's response row points at
  // the judge deadline once the evidence period has
  // passed (the filing still lands until then), and the
  // buyer's schedule carries the reply row once a
  // response stands and no reply does.
  const disputed = F.normDeal(rawDeal(30, 'DISPUTED', {
    milestones: [{
      index: 0, title: 'Part 1', state: 'DISPUTED',
      amount_wei: '1000', judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
    }],
  }));
  const responseRow = (at) => F.buildReminders(
    [disputed], SELLER, at).reminders
    .find((row) => row.kind === 'dispute_response_due');
  assert.equal(responseRow(NOW).deadline, NOW + DAY);
  assert.equal(responseRow(NOW + DAY).deadline, NOW + DAY);
  assert.equal(responseRow(NOW + DAY + 1).deadline,
    NOW + 7 * DAY);
  assert.equal(responseRow(NOW + DAY + 1).overdue, false);
  assert.equal(responseRow(NOW + 7 * DAY + 1), undefined);
  const answered = F.normDeal(rawDeal(31, 'DISPUTED', {
    milestones: [{
      index: 0, title: 'Part 1', state: 'DISPUTED',
      amount_wei: '1000', judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
      dispute_response: 'Pricing is live.',
    }],
  }));
  assert.deepEqual(
    F.buildReminders([answered], BUYER, NOW)
      .reminders.map((row) => [row.kind, row.action,
        row.deadline]),
    [['dispute_reply_due', 'reply_to_dispute_response',
      NOW + 7 * DAY],
     ['judge_due', 'judge_delivery', NOW + 7 * DAY]],
  );
  // No reply row for the seller, none once a reply
  // stands, and none past the judge deadline.
  assert.ok(!F.buildReminders([answered], SELLER, NOW)
    .reminders.some((row) => row.kind === 'dispute_reply_due'));
  const replied = F.normDeal(rawDeal(32, 'DISPUTED', {
    milestones: [{
      index: 0, title: 'Part 1', state: 'DISPUTED',
      amount_wei: '1000', judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
      dispute_response: 'Pricing is live.',
      dispute_reply: 'Still missing.',
    }],
  }));
  assert.ok(!F.buildReminders([replied], BUYER, NOW)
    .reminders.some((row) => row.kind === 'dispute_reply_due'));
  assert.deepEqual(
    F.buildReminders([answered], BUYER, NOW + 7 * DAY + 1)
      .reminders.map((row) => [row.kind, row.action]),
    [['judge_due', 'claim_timeout']],
  );
});

test('remindersIcs carries alarms and escapes titles', () => {
  const deal = F.normDeal(rawDeal(7, 'OPEN', {
    title: 'Ship it, please; "quoted"\nBEGIN:VEVENT',
    milestones: [{
      index: 0, title: 'Part 1', state: 'OPEN',
      amount_wei: '1000', delivery_deadline: NOW + 7 * DAY,
    }],
  }));
  const schedule = F.buildReminders([deal], SELLER, NOW);
  const ics = F.remindersIcs(schedule, NOW);
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.equal(
    ics.split('\r\n').filter((line) => line === 'BEGIN:VEVENT')
      .length,
    1,
  );
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 3);
  assert.ok(ics.includes('TRIGGER:-P7D'));
  assert.ok(ics.includes('Ship it\\, please\\;'));
  assert.ok(ics.includes('\\nBEGIN:VEVENT'));
  assert.ok(F.REMINDER_KINDS.includes('delivery_due'));
});

test('reminders capability gates on interface 12', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.deadlineReminders, 12);
  assert.equal(F.featureAvailable(12, 'deadlineReminders'), true);
  assert.equal(F.featureAvailable(11, 'deadlineReminders'), false);
  assert.equal(F.featureAvailable(null, 'deadlineReminders'), null);
  // Counterparty overdue rows are interface 25.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.counterpartyOverdueReminders,
    25);
  assert.equal(F.featureAvailable(
    24, 'counterpartyOverdueReminders'), false);
  assert.equal(F.featureAvailable(
    25, 'counterpartyOverdueReminders'), true);
  // Dispute-reply reminder rows are interface 26.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.disputeReplyReminders, 26);
  assert.equal(F.featureAvailable(
    25, 'disputeReplyReminders'), false);
  assert.equal(F.featureAvailable(
    26, 'disputeReplyReminders'), true);
  assert.ok(F.REMINDER_KINDS.includes('dispute_reply_due'));
});

test('reminder copy exists in both languages', () => {
  const keys = [
    'remindersTitle', 'remindersSub', 'remindersNone',
    'remindersMore', 'remindersDownload',
    'remindersDownloadAria', 'remindersPreparing',
    'remindersDone', 'remindersPartial', 'remindersFailed',
    ...F.REMINDER_KINDS.map((kind) => `reminderKind_${kind}`),
  ];
  for (const key of keys) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
    assert.notEqual(F.I18N.en[key], F.I18N.zh[key],
      `${key} translated`);
  }
});

test('reminder wiring is in the app', () => {
  const app = readSource('app.js');
  const template = readSource('index.template.html');
  assert.match(template, /id="mineReminders"/);
  assert.match(app, /renderMineReminders\(\)/);
  assert.match(app, /buildReminders\(/);
  assert.match(app, /remindersIcs\(schedule\)/);
  assert.match(app, /exportMineReminders/);
  assert.match(app, /-reminders-/);
  assert.match(app, /text\/calendar/);
});
