// Round 48: deadline reminder schedule -- buildReminders /
// remindersToIcs offline, deadlineReminders() against the
// on-chain view, exportReminders() deriving the same rows
// from the per-user deal pages, and the CLI reminders
// command (json / ics / --out).

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AgentEscrowClient,
  buildReminders,
  remindersToIcs,
  REMINDER_KINDS,
  capabilitiesFromStats,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const HOUR = 3600;
const NOW = 1_800_000_000;

function milestone(state, extra = {}) {
  return {
    index: 0, title: 'Part 1', state, amount_wei: '1000',
    delivery_deadline: 0, review_deadline: 0,
    judge_deadline: 0, judge_next_at: 0, dispute_response: '',
    settlement_proposer: '', settlement_expires_at: 0,
    result_recorded: false, review_text: '', review_at: 0,
    review_reply_text: '', closed_at: 0, ...extra,
  };
}

function deal(id, state, extra = {}) {
  return {
    deal_id: id, title: `Deal ${id}`, buyer: BUYER,
    seller: SELLER, seller_assigned: true, state,
    listing_deadline: 0, accept_deadline: 0, paused: false,
    pause_deadline: 0, cancel_requested: false,
    cancel_requested_by: '', cancel_request_expires_at: 0,
    milestones: [milestone('OPEN')], ...extra,
  };
}

function scheduleDeals() {
  return [
    deal(0, 'LISTED', {
      seller: ZERO, seller_assigned: false,
      listing_deadline: NOW + 30 * DAY,
      milestones: [milestone('PENDING')],
    }),
    deal(1, 'PENDING_SELLER_ACCEPT', {
      accept_deadline: NOW + 3 * DAY,
      milestones: [milestone('PENDING')],
    }),
    deal(2, 'OPEN', {
      milestones: [milestone('OPEN', {
        delivery_deadline: NOW + 7 * DAY,
      })],
    }),
    deal(3, 'DELIVERED', {
      milestones: [milestone('DELIVERED', {
        review_deadline: NOW + 3 * DAY,
      })],
    }),
  ];
}

test('buildReminders names only the actor deadlines', () => {
  const buyer = buildReminders(scheduleDeals(), BUYER, {
    nowSeconds: NOW,
  });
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

  const seller = buildReminders(scheduleDeals(), SELLER, {
    nowSeconds: NOW,
  });
  assert.deepEqual(
    seller.reminders.map((row) => row.kind),
    ['seller_accept_due', 'delivery_due'],
  );
  assert.equal(
    buildReminders(scheduleDeals(), ZERO, { nowSeconds: NOW }).total,
    0,
  );
  assert.throws(
    () => buildReminders([], BUYER, { horizonSeconds: -1 }),
    (error) => error.param === 'horizonSeconds',
  );
  assert.throws(
    () => buildReminders([], BUYER, { bogus: 1 }),
    (error) => error.param === 'bogus',
  );
});

test('buildReminders horizon, overdue and hard expiry', () => {
  const open = scheduleDeals()[2];
  assert.equal(buildReminders([open], SELLER, {
    nowSeconds: NOW, horizonSeconds: DAY,
  }).total, 0);
  assert.equal(buildReminders([open], SELLER, {
    nowSeconds: NOW, horizonSeconds: 365 * DAY,
  }).horizon_seconds, 90 * DAY);
  const late = buildReminders([open], SELLER, {
    nowSeconds: NOW + 7 * DAY + HOUR,
  }).reminders[0];
  assert.equal(late.overdue, true);
  assert.equal(late.next_remind_at, 0);
  // Interface 22: overdue rows name claim_timeout, and a
  // judge row at the failure cap does even before its
  // deadline.
  assert.equal(late.action, 'claim_timeout');
  const exhausted = deal(8, 'DISPUTED', {
    milestones: [milestone('DISPUTED', {
      judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
      judge_failures: 3,
    })],
  });
  assert.equal(buildReminders([exhausted], BUYER, {
    nowSeconds: NOW,
  }).reminders[0].action, 'claim_timeout');
  // Interface 27: at the cap the row points at when the
  // fallback claim becomes available -- the last failure
  // inside this dispute, or judge_next_at when the cap
  // was spent in an earlier withdrawn dispute.
  const cappedHere = deal(10, 'DISPUTED', {
    milestones: [milestone('DISPUTED', {
      disputed_at: NOW - DAY,
      last_judge_failure_at: NOW - HOUR,
      judge_next_at: NOW - HOUR,
      judge_deadline: NOW + 7 * DAY,
      judge_failures: 3,
    })],
  });
  const cappedRow = buildReminders([cappedHere], BUYER, {
    nowSeconds: NOW,
  }).reminders[0];
  assert.equal(cappedRow.action, 'claim_timeout');
  assert.equal(cappedRow.deadline, NOW - HOUR);
  const cappedEarlier = deal(11, 'DISPUTED', {
    milestones: [milestone('DISPUTED', {
      disputed_at: NOW,
      last_judge_failure_at: NOW - 10 * DAY,
      judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
      judge_failures: 3,
    })],
  });
  assert.equal(buildReminders([cappedEarlier], BUYER, {
    nowSeconds: NOW,
  }).reminders[0].deadline, NOW + DAY);

  const offered = deal(4, 'DELIVERED', {
    milestones: [milestone('DELIVERED', {
      review_deadline: NOW + 3 * DAY,
      settlement_proposer: SELLER,
      settlement_expires_at: NOW + 2 * DAY,
    })],
  });
  assert.deepEqual(
    buildReminders([offered], BUYER, { nowSeconds: NOW })
      .reminders.map((row) => row.kind),
    ['settlement_offer_expiry', 'review_due'],
  );
  assert.deepEqual(
    buildReminders([offered], BUYER, {
      nowSeconds: NOW + 2 * DAY + 1,
    }).reminders.map((row) => row.kind),
    ['review_due'],
  );
  // Interface 25: once a delivery, review, seller-
  // confirmation or pause deadline has lapsed, the row
  // also stands on the counterparty's schedule naming
  // claim_timeout; before the lapse it does not (the
  // actor-only schedule above).
  const lapsed = [
    deal(20, 'OPEN', {
      milestones: [milestone('OPEN', {
        delivery_deadline: NOW - HOUR,
      })],
    }),
    deal(21, 'DELIVERED', {
      milestones: [milestone('DELIVERED', {
        review_deadline: NOW - HOUR,
      })],
    }),
    deal(22, 'PENDING_SELLER_ACCEPT', {
      accept_deadline: NOW - HOUR,
      milestones: [milestone('PENDING')],
    }),
    deal(23, 'OPEN', {
      paused: true, pause_deadline: NOW - HOUR,
      milestones: [milestone('PENDING')],
    }),
  ];
  const buyerRows = buildReminders(lapsed, BUYER, {
    nowSeconds: NOW,
  }).reminders;
  assert.deepEqual(
    buyerRows.map((row) => [row.kind, row.action, row.role]),
    [['delivery_due', 'claim_timeout', 'buyer'],
      ['review_due', 'claim_timeout', 'buyer'],
      ['seller_accept_due', 'claim_timeout', 'buyer'],
      ['pause_expiry', 'claim_timeout', 'buyer']],
  );
  assert.ok(buyerRows.every((row) => row.overdue
    && row.actor === BUYER && row.counterparty === SELLER));
  const sellerRows = buildReminders(lapsed, SELLER, {
    nowSeconds: NOW,
  }).reminders;
  assert.deepEqual(
    sellerRows.map((row) => [row.kind, row.action, row.role]),
    [['delivery_due', 'claim_timeout', 'seller'],
      ['review_due', 'claim_timeout', 'seller'],
      ['seller_accept_due', 'claim_timeout', 'seller'],
      ['pause_expiry', 'claim_timeout', 'seller']],
  );
  assert.ok(sellerRows.every((row) => row.overdue
    && row.actor === SELLER && row.counterparty === BUYER));
  // Counterparty overdue rows are interface 25.
  assert.equal(
    capabilitiesFromStats({ interface_version: 24 })
      .features.counterpartyOverdueReminders,
    false,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 25 })
      .features.counterpartyOverdueReminders,
    true,
  );
  // Interface 26: the seller's response row points at
  // the judge deadline once the evidence period has
  // passed, and the buyer's schedule carries the reply
  // row once a response stands and no reply does.
  const disputed = deal(30, 'DISPUTED', {
    milestones: [milestone('DISPUTED', {
      judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
    })],
  });
  const responseRow = (at) => buildReminders(
    [disputed], SELLER, { nowSeconds: at }).reminders
    .find((row) => row.kind === 'dispute_response_due');
  assert.equal(responseRow(NOW).deadline, NOW + DAY);
  assert.equal(responseRow(NOW + DAY + 1).deadline,
    NOW + 7 * DAY);
  assert.equal(responseRow(NOW + DAY + 1).overdue, false);
  assert.equal(responseRow(NOW + 7 * DAY + 1), undefined);
  const answered = deal(31, 'DISPUTED', {
    milestones: [milestone('DISPUTED', {
      judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
      dispute_response: 'Pricing is live.',
    })],
  });
  assert.deepEqual(
    buildReminders([answered], BUYER, { nowSeconds: NOW })
      .reminders.map((row) => [row.kind, row.action,
        row.deadline]),
    [['dispute_reply_due', 'reply_to_dispute_response',
      NOW + 7 * DAY],
     ['judge_due', 'judge_delivery', NOW + 7 * DAY]],
  );
  assert.ok(!buildReminders([answered], SELLER, {
    nowSeconds: NOW,
  }).reminders.some((row) => row.kind === 'dispute_reply_due'));
  const replied = deal(32, 'DISPUTED', {
    milestones: [milestone('DISPUTED', {
      judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
      dispute_response: 'Pricing is live.',
      dispute_reply: 'Still missing.',
    })],
  });
  assert.ok(!buildReminders([replied], BUYER, {
    nowSeconds: NOW,
  }).reminders.some((row) => row.kind === 'dispute_reply_due'));
  assert.deepEqual(
    buildReminders([answered], BUYER, {
      nowSeconds: NOW + 7 * DAY + 1,
    }).reminders.map((row) => [row.kind, row.action]),
    [['judge_due', 'claim_timeout']],
  );
  assert.ok(REMINDER_KINDS.includes('dispute_reply_due'));
  assert.equal(
    capabilitiesFromStats({ interface_version: 25 })
      .features.disputeReplyReminders,
    false,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 26 })
      .features.disputeReplyReminders,
    true,
  );
});

test('remindersToIcs carries alarms and escapes titles', () => {
  const schedule = buildReminders([
    deal(7, 'OPEN', {
      title: 'Ship it, please; "quoted"\nBEGIN:VEVENT',
      milestones: [milestone('OPEN', {
        delivery_deadline: NOW + 7 * DAY,
      })],
    }),
  ], SELLER, { nowSeconds: NOW });
  const ics = remindersToIcs(schedule, { nowSeconds: NOW });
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
  assert.ok(REMINDER_KINDS.includes('delivery_due'));
  assert.throws(
    () => remindersToIcs({}),
    (error) => error.param === 'schedule',
  );
});

test('deadlineReminders() validates the on-chain shape', async () => {
  const good = buildReminders(scheduleDeals(), SELLER, {
    nowSeconds: NOW,
  });
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_deadline_reminders');
        assert.equal(call.args[0], SELLER);
        assert.deepEqual(call.args.slice(1).map(Number), [0, 0, 50]);
        return JSON.stringify(payload);
      },
    },
  });
  const page = await fake(good).deadlineReminders(SELLER);
  assert.equal(page.total, 2);
  assert.equal(page.reminders[0].kind, 'seller_accept_due');
  for (const mutate of [
    (p) => { p.reminders[0].actor = BUYER; },
    (p) => { p.reminders.reverse(); },
    (p) => { p.reminders[0].kind = 'bogus'; },
    (p) => { p.reminders[0].remind_at = []; },
    (p) => { p.total = 1; },
  ]) {
    const broken = structuredClone(good);
    mutate(broken);
    await assert.rejects(
      fake(broken).deadlineReminders(SELLER),
      (error) => error.code === 'read_failed',
    );
  }
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    capabilitiesFromStats({ interface_version: 12 })
      .features.deadlineReminders,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 11 })
      .features.deadlineReminders,
    false,
  );
});

test('exportReminders derives rows from the deal pages', async () => {
  const deals = scheduleDeals().map((entry) => ({
    ...entry,
    amount_wei: '1000', total_amount_wei: '1000',
    milestone_count: 1, active_milestone_index: 0,
    created_at: NOW - DAY,
  }));
  const client = new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_deals_by_user_page');
        const [, offset, limit] = call.args.map(Number);
        return JSON.stringify(deals.slice(offset, offset + limit));
      },
    },
  });
  const schedule = await client.exportReminders(SELLER, {
    nowSeconds: NOW,
  });
  assert.equal(schedule.total, 2);
  assert.equal(schedule.reminders[1].kind, 'delivery_due');
});

test('cli reminders json, ics, out and bad input', async (t) => {
  const clientFactory = async () => ({
    exportReminders: async (address, options) => buildReminders(
      scheduleDeals(), address, { nowSeconds: NOW, ...options },
    ),
  });
  let out = '';
  let err = '';
  const io = {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory,
  };
  assert.equal(
    await run(['reminders', '--address', SELLER], io), 0,
  );
  const body = JSON.parse(out);
  assert.equal(body.total, 2);
  assert.equal(body.reminders[0].kind, 'seller_accept_due');

  out = '';
  assert.equal(
    await run(
      ['reminders', '--address', SELLER, '--format', 'ics'], io,
    ),
    0,
  );
  assert.ok(out.startsWith('BEGIN:VCALENDAR'));
  assert.ok(out.includes('delivery due'));

  const dir = mkdtempSync(join(tmpdir(), 'reminders-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'reminders.ics');
  out = '';
  assert.equal(
    await run(
      ['reminders', '--address', SELLER, '--format', 'ics',
        '--out', path],
      io,
    ),
    0,
  );
  const summary = JSON.parse(out);
  assert.equal(summary.format, 'ics');
  assert.equal(summary.reminders, 2);
  assert.ok(readFileSync(path, 'utf8').includes('BEGIN:VEVENT'));

  out = ''; err = '';
  assert.equal(
    await run(
      ['reminders', '--address', SELLER, '--format', 'csv'], io,
    ),
    2,
  );
  assert.ok(err.includes('--format must be json or ics'));
});
