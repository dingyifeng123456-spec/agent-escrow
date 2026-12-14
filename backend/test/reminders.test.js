'use strict';

// Round 48: deadline reminder schedule. get_deadline_reminders
// (interface 12) serves one party's live deadlines soonest
// first with the 7-day / 1-day / 1-hour reminder instants; the
// backend derives the same rows from the mirrored deals, as
// JSON or an iCalendar download, so a party is warned before
// a deadline lapses instead of learning from the timeout.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildReminders, remindersToIcs, REMINDER_KINDS,
} = require('../src/reminders');
const { normalizeDeal } = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const HOUR = 3600;
const NOW = 1_800_000_000;

function milestone(state, extra = {}) {
  return {
    index: 0, title: 'Part 1', state,
    amount_wei: '1000', delivery_deadline: 0,
    review_deadline: 0, judge_deadline: 0, judge_next_at: 0,
    dispute_response: '', settlement_proposer: '',
    settlement_expires_at: 0, result_recorded: false,
    review_text: '', review_at: 0, review_reply_text: '',
    closed_at: 0, ...extra,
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

test('reminders name only the deadlines the party must act on', () => {
  const deals = [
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
  const buyer = buildReminders(deals, BUYER, { nowSeconds: NOW });
  assert.equal(buyer.horizon_seconds, 30 * DAY);
  assert.deepEqual(
    buyer.reminders.map((row) => [row.kind, row.deal_id]),
    [['review_due', 3], ['listing_expiry', 0]],
  );
  const review = buyer.reminders[0];
  assert.equal(review.action, 'accept_delivery');
  assert.equal(review.actor, BUYER);
  assert.equal(review.urgency, 'within_7d');
  assert.deepEqual(review.remind_at, [
    NOW + 3 * DAY - 7 * DAY, NOW + 2 * DAY, NOW + 3 * DAY - HOUR,
  ]);
  assert.equal(review.next_remind_at, NOW + 2 * DAY);
  assert.equal(buyer.reminders[1].milestone_index, -1);
  assert.equal(buyer.reminders[1].counterparty, ZERO);

  const seller = buildReminders(deals, SELLER, { nowSeconds: NOW });
  assert.deepEqual(
    seller.reminders.map((row) => row.kind),
    ['seller_accept_due', 'delivery_due'],
  );
  assert.ok(seller.reminders.every((row) => row.actor === SELLER));
  // The zero placeholder seller and outsiders get nothing.
  assert.equal(
    buildReminders(deals, ZERO, { nowSeconds: NOW }).total, 0,
  );
});

test('reminders horizon, overdue and hard-expiry rules', () => {
  const open = deal(2, 'OPEN', {
    milestones: [milestone('OPEN', {
      delivery_deadline: NOW + 7 * DAY,
    })],
  });
  assert.equal(buildReminders([open], SELLER, {
    nowSeconds: NOW, horizonSeconds: DAY,
  }).total, 0);
  const wide = buildReminders([open], SELLER, {
    nowSeconds: NOW, horizonSeconds: 365 * DAY,
  });
  assert.equal(wide.horizon_seconds, 90 * DAY);
  // Inside the last hour the reminder is due now; past the
  // deadline the still-actionable delivery stays, overdue.
  const soon = buildReminders([open], SELLER, {
    nowSeconds: NOW + 7 * DAY - 1800,
  }).reminders[0];
  assert.equal(soon.urgency, 'within_1h');
  assert.equal(soon.next_remind_at, NOW + 7 * DAY - 1800);
  const late = buildReminders([open], SELLER, {
    nowSeconds: NOW + 7 * DAY + HOUR,
  }).reminders[0];
  assert.equal(late.overdue, true);
  assert.equal(late.seconds_remaining, -HOUR);
  assert.equal(late.next_remind_at, 0);
  // Interface 22: the overdue row names the call that can
  // still land, not the pre-deadline action.
  assert.equal(late.action, 'claim_timeout');

  // An expired settlement offer drops out; a live one
  // reminds only the party who did not propose it.
  const offered = deal(4, 'DELIVERED', {
    milestones: [milestone('DELIVERED', {
      review_deadline: NOW + 3 * DAY,
      settlement_proposer: SELLER,
      settlement_expires_at: NOW + 2 * DAY,
    })],
  });
  const buyerKinds = buildReminders([offered], BUYER, {
    nowSeconds: NOW,
  }).reminders.map((row) => row.kind);
  assert.deepEqual(buyerKinds,
    ['settlement_offer_expiry', 'review_due']);
  const after = buildReminders([offered], BUYER, {
    nowSeconds: NOW + 2 * DAY + 1,
  }).reminders.map((row) => row.kind);
  assert.deepEqual(after, ['review_due']);

  // Dispute: response before judging unlocks, judge for both.
  const disputed = deal(5, 'DISPUTED', {
    milestones: [milestone('DISPUTED', {
      judge_next_at: NOW + DAY,
      judge_deadline: NOW + 7 * DAY,
    })],
  });
  assert.deepEqual(
    buildReminders([disputed], SELLER, { nowSeconds: NOW })
      .reminders.map((row) => row.kind),
    ['dispute_response_due', 'judge_due'],
  );
  assert.deepEqual(
    buildReminders([disputed], BUYER, { nowSeconds: NOW })
      .reminders.map((row) => row.kind),
    ['judge_due'],
  );
  // A judge row at the failure cap names claim_timeout even
  // before its deadline; a lapsed seller confirmation too.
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
  // was spent in an earlier withdrawn dispute -- not the
  // judge deadline days later.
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
  const unconfirmed = deal(9, 'PENDING_SELLER_ACCEPT', {
    accept_deadline: NOW - HOUR,
    milestones: [milestone('PENDING')],
  });
  assert.equal(buildReminders([unconfirmed], SELLER, {
    nowSeconds: NOW,
  }).reminders[0].action, 'claim_timeout');

  // Written-review windows need the wide horizon and lapse.
  const closed = deal(6, 'RELEASED', {
    milestones: [milestone('RELEASED', {
      result_recorded: true, closed_at: NOW,
    })],
  });
  assert.equal(buildReminders([closed], BUYER, {
    nowSeconds: NOW,
  }).total, 0);
  const reviewWide = buildReminders([closed], BUYER, {
    nowSeconds: NOW, horizonSeconds: 90 * DAY,
  });
  assert.deepEqual(
    reviewWide.reminders.map((row) => row.kind),
    ['review_write_due'],
  );
  assert.equal(
    reviewWide.reminders[0].deadline, NOW + 90 * DAY,
  );

  // Interface 25: once a delivery, review, seller-
  // confirmation or pause deadline has lapsed, the row
  // also stands on the counterparty's schedule naming
  // claim_timeout -- either party may claim it, and the
  // waiting party is the one with reason to. Before the
  // lapse the counterparty has no such row.
  const lapsedDeals = [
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
  const buyerRows = buildReminders(lapsedDeals, BUYER, {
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
  const sellerRows = buildReminders(lapsedDeals, SELLER, {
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

  // Interface 26: the seller's response row points at
  // the judge deadline once the evidence period has
  // passed (the filing still lands until then), and the
  // buyer's schedule carries the reply row once a
  // response stands and no reply does.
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
});

test('reminders ICS carries alarms and escapes titles', () => {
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
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.equal(ics.split('\r\n').filter(
    (line) => line === 'BEGIN:VEVENT').length, 1);
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 3);
  assert.ok(ics.includes('TRIGGER:-P7D'));
  assert.ok(ics.includes('TRIGGER:-P1D'));
  assert.ok(ics.includes('TRIGGER:-PT1H'));
  assert.ok(ics.includes('Ship it\\, please\\;'));
  // The injected event line is escaped text, not a second event.
  assert.ok(ics.includes('\\nBEGIN:VEVENT'));
  for (const line of ics.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, line);
  }
  assert.ok(REMINDER_KINDS.includes('delivery_due'));
});

test('deal payload carries cancel proposer, older reads empty', () => {
  const base = {
    deal_id: 1, buyer: BUYER, seller: SELLER,
    seller_assigned: true, state: 'OPEN',
    milestones: [{ index: 0, state: 'OPEN', amount_wei: '1' }],
  };
  const named = normalizeDeal({
    ...base, cancel_requested_by: SELLER,
  });
  assert.equal(named.cancel_requested_by, SELLER);
  assert.equal(normalizeDeal(base).cancel_requested_by, '');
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

test('reminders route serves JSON and ICS, refuses bad input',
  async (t) => {
    const base = await startApp(t);
    // Mock buyer B holds the open listing (deal 1).
    const buyerB = '0x1111111111111111111111111111111111111111';
    const res = await fetch(`${base}/api/users/${buyerB}/reminders`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.address, buyerB);
    assert.equal(body.horizon_seconds, 30 * DAY);
    assert.ok(body.total >= 1);
    assert.ok(body.reminders.some(
      (row) => row.kind === 'listing_expiry' && row.deal_id === 1,
    ));
    const deadlines = body.reminders.map((row) => row.deadline);
    assert.deepEqual(deadlines, [...deadlines].sort((a, b) => a - b));
    assert.ok(body.contract);
    assert.ok(body.chain_id);

    const icsRes = await fetch(
      `${base}/api/users/${buyerB}/reminders?format=ics`,
    );
    assert.equal(icsRes.status, 200);
    assert.match(icsRes.headers.get('content-type'), /text\/calendar/);
    assert.match(
      icsRes.headers.get('content-disposition'),
      /agent-escrow-reminders-11111111-\d{4}-\d{2}-\d{2}\.ics/,
    );
    const ics = await icsRes.text();
    assert.ok(ics.includes('BEGIN:VCALENDAR'));
    assert.ok(ics.includes('listing expiry'));
    const refused = await fetch(
      `${base}/api/users/${buyerB}/reminders?format=ics`,
      { headers: { accept: 'text/calendar;q=0' } },
    );
    assert.equal(refused.status, 406);

    const head = await fetch(
      `${base}/api/users/${buyerB}/reminders`, { method: 'HEAD' },
    );
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const cases = [
      [`/api/users/${ZERO}/reminders`, 400, 'address'],
      ['/api/users/nope/reminders', 400, 'address'],
      [`/api/users/${buyerB}/reminders?format=csv`, 400, 'format'],
      [`/api/users/${buyerB}/reminders?horizon_seconds=-1`,
        400, 'horizon_seconds'],
      [`/api/users/${buyerB}/reminders?cursor=x`, 400, 'cursor'],
    ];
    for (const [path, status, param] of cases) {
      const bad = await fetch(base + path);
      assert.equal(bad.status, status, path);
      assert.equal((await bad.json()).error.param, param, path);
    }
    const wrongMethod = await fetch(
      `${base}/api/users/${buyerB}/reminders`, { method: 'POST' },
    );
    assert.equal(wrongMethod.status, 405);

    const info = await (await fetch(`${base}/`)).json();
    assert.ok(info.endpoints.includes(
      'GET /api/users/:address/reminders'
        + '?format=json|ics&horizon_seconds=&limit=&offset=',
    ));
    const openapi = await (await fetch(`${base}/api/openapi.json`))
      .json();
    const path = openapi.paths['/api/users/{address}/reminders'];
    assert.ok(path && path.get);
    assert.equal(path.get.operationId, 'getUserReminders');
    assert.ok(openapi.components.schemas.DeadlineReminders);
    assert.ok(openapi.components.schemas.DeadlineReminder);
  });
