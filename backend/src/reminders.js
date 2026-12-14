'use strict';

// Deadline reminder schedule: one party's live deadlines,
// soonest first -- the rows behind the contract's
// get_deadline_reminders (interface 12), derived here from
// the mirrored deal payloads so it also serves deployments
// that predate that view. The actionable list names what
// already lapsed; this names what is about to, with the
// instants a reminder should fire (7 days, 1 day and 1
// hour before each deadline), so a calendar, an inbox or
// an agent poller can warn the party while the choice the
// deadline guards is still theirs. Only deadlines the
// queried address must act on are listed: a settlement
// offer reminds the party who did not propose it, a
// delivery reminds the seller, a review the buyer. Lapsed
// but still actionable deadlines stay, flagged overdue,
// naming claim_timeout -- the call that can still land --
// rather than the pre-deadline action that would now only
// revert (interface 22; a listing expiry keeps cancel_deal,
// and a judge row at the failure cap names claim_timeout
// even before its deadline). From interface 25 an overdue
// delivery, review, seller-confirmation or pause row also
// stands on the counterparty's schedule once the deadline
// has lapsed: before it only the party who owed the action
// could act, after it either party may claim the timeout
// and the waiting party is the one with reason to.
// From interface 26 the buyer's schedule also carries
// a dispute_reply_due row once the seller has responded
// and no reply stands, closing at the judge deadline,
// and the seller's response row points at that deadline
// once the evidence period it first pointed at has
// passed instead of standing overdue naming a filing
// that still lands until then. Deadlines whose action
// itself
// expired (a settlement
// offer, a cancel request, a written-review window) drop
// out instead of reminding about a call that would revert.

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 24 * HOUR_SECONDS;
const REMINDER_LEAD_SECONDS = [7 * DAY_SECONDS, DAY_SECONDS, HOUR_SECONDS];
const DEFAULT_REMINDER_HORIZON_SECONDS = 30 * DAY_SECONDS;
const MAX_REMINDER_HORIZON_SECONDS = 90 * DAY_SECONDS;
const REVIEW_WINDOW_SECONDS = 90 * DAY_SECONDS;
const CLOSED_STATES = ['RELEASED', 'SETTLED', 'CANCELLED'];
const REMINDER_KINDS = [
  'listing_expiry', 'seller_accept_due', 'pause_expiry',
  'delivery_due', 'review_due', 'dispute_response_due',
  'dispute_reply_due', 'judge_due', 'cancel_request_expiry',
  'settlement_offer_expiry', 'review_write_due',
  'review_reply_due',
];

function intOrZero(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function weiOrZero(value) {
  try {
    const parsed = BigInt(value ?? '0');
    return parsed > 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
}

function clampHorizon(horizonSeconds) {
  const horizon = intOrZero(horizonSeconds);
  if (horizon <= 0) return DEFAULT_REMINDER_HORIZON_SECONDS;
  return Math.min(horizon, MAX_REMINDER_HORIZON_SECONDS);
}

function reminderRow(now, fields) {
  const remaining = fields.deadline - now;
  let urgency = 'scheduled';
  if (now > 0 && remaining < 0) urgency = 'overdue';
  else if (remaining <= HOUR_SECONDS) urgency = 'within_1h';
  else if (remaining <= DAY_SECONDS) urgency = 'within_24h';
  else if (remaining <= 7 * DAY_SECONDS) urgency = 'within_7d';
  const remindAt = REMINDER_LEAD_SECONDS
    .map((lead) => fields.deadline - lead)
    .filter((instant) => instant > 0);
  let nextRemindAt = remindAt.find(
    (instant) => now === 0 || instant > now,
  ) ?? 0;
  if (nextRemindAt === 0 && now > 0 && fields.deadline > now) {
    // Every lead passed but the deadline has not: due now.
    nextRemindAt = now;
  }
  return {
    ...fields,
    seconds_remaining: remaining,
    overdue: now > 0 && now > fields.deadline,
    urgency,
    remind_at: remindAt,
    next_remind_at: nextRemindAt,
  };
}

// deals: mirrored deal payloads (snake_case, as normalize
// serves them) in any order. Anything malformed -- a deal
// naming neither side as the queried address, a deadline
// that is not a positive integer -- contributes nothing
// rather than an invented reminder.
function buildReminders(deals, address, options = {}) {
  const me = String(address || '').toLowerCase();
  const now = intOrZero(options.nowSeconds)
    || Math.floor(Date.now() / 1000);
  const horizon = clampHorizon(options.horizonSeconds);
  const offset = Math.max(0, intOrZero(options.offset));
  const limit = options.limit === undefined
    ? 50
    : Math.max(0, intOrZero(options.limit));
  const rows = [];
  for (const deal of deals || []) {
    if (!deal || typeof deal !== 'object') continue;
    const buyer = String(deal.buyer || '').toLowerCase();
    const seller = String(deal.seller || '').toLowerCase();
    if (me !== buyer && me !== seller) continue;
    // A listed deal's seller is the zero placeholder; nobody
    // is that seller, and its schedule is the buyer's alone.
    if (me === seller && deal.seller_assigned !== true) continue;
    const role = me === buyer ? 'buyer' : 'seller';
    const counterparty = role === 'buyer' ? seller : buyer;
    const milestones = Array.isArray(deal.milestones)
      ? deal.milestones
      : [];
    const locked = milestones
      .filter((m) => m && !CLOSED_STATES.includes(
        String(m.state || '').toUpperCase()))
      .reduce((sum, m) => sum + weiOrZero(m.amount_wei), 0n);
    const add = (milestone, kind, action, deadline, amountWei,
      hardExpiry = false, overdueAction = null) => {
      const at = intOrZero(deadline);
      if (at <= 0 || at > now + horizon) return;
      if (hardExpiry && now > at) return;
      if (overdueAction && now > at) action = overdueAction;
      rows.push(reminderRow(now, {
        deal_id: Number(deal.deal_id),
        deal_title: typeof deal.title === 'string' ? deal.title : '',
        milestone_index: milestone
          ? (Number.isSafeInteger(milestone.index)
            ? milestone.index : -1)
          : -1,
        milestone_title: milestone
          && typeof milestone.title === 'string'
          ? milestone.title
          : '',
        kind,
        role,
        actor: me,
        counterparty,
        action,
        deadline: at,
        amount_wei: String(amountWei),
        deal_state: String(deal.state || ''),
        milestone_state: milestone
          ? String(milestone.state || '')
          : '',
      }));
    };
    const state = String(deal.state || '').toUpperCase();
    if (state === 'LISTED' && role === 'buyer') {
      add(null, 'listing_expiry', 'cancel_deal',
        deal.listing_deadline, locked);
    }
    // The party who owes the pre-deadline action carries
    // the row from the start; the counterparty joins once
    // the deadline has lapsed (interface 25), when
    // claim_timeout is theirs to make as much as the
    // silent party's.
    const lapsed = (deadline) => intOrZero(deadline) > 0
      && now > intOrZero(deadline);
    if (state === 'PENDING_SELLER_ACCEPT'
      && (role === 'seller'
        || lapsed(deal.accept_deadline
          ?? deal.seller_accept_deadline))) {
      add(null, 'seller_accept_due', 'accept_deal',
        deal.accept_deadline ?? deal.seller_accept_deadline, locked,
        false, 'claim_timeout');
    }
    if (deal.paused === true
      && (role === 'buyer' || lapsed(deal.pause_deadline))) {
      add(null, 'pause_expiry', 'continue_deal',
        deal.pause_deadline, locked, false, 'claim_timeout');
    }
    if (deal.cancel_requested === true
      && deal.seller_assigned === true) {
      // No proposer on file predates either-side proposals,
      // when only the buyer could file: it reads as the
      // buyer's, exactly as the contract reads it.
      const proposer = String(
        deal.cancel_requested_by || buyer,
      ).toLowerCase();
      const active = milestones.find(
        (m) => m && !CLOSED_STATES.includes(
          String(m.state || '').toUpperCase()),
      );
      if (proposer && proposer !== me && active) {
        add(active, 'cancel_request_expiry', 'approve_cancel',
          deal.cancel_request_expires_at, locked, true);
      }
    }
    for (const milestone of milestones) {
      if (!milestone || typeof milestone !== 'object') continue;
      const amount = weiOrZero(milestone.amount_wei);
      // Written-review rows name the original amount,
      // partial release included (interface 28).
      const originalAmount = weiOrZero(
        milestone.original_amount_wei) || amount;
      const mState = String(milestone.state || '').toUpperCase();
      if (mState === 'OPEN'
        && (role === 'seller'
          || lapsed(milestone.delivery_deadline))) {
        add(milestone, 'delivery_due', 'submit_delivery',
          milestone.delivery_deadline, locked,
          false, 'claim_timeout');
      } else if (mState === 'DELIVERED'
        && (role === 'buyer'
          || lapsed(milestone.review_deadline))) {
        add(milestone, 'review_due', 'accept_delivery',
          milestone.review_deadline, amount,
          false, 'claim_timeout');
      } else if (mState === 'DISPUTED') {
        if (role === 'seller' && !milestone.dispute_response) {
          const judgeDeadline = intOrZero(milestone.judge_deadline);
          if (!(judgeDeadline > 0 && now > judgeDeadline)) {
            // Due before adjudication unlocks, but the
            // filing still lands until the judge deadline:
            // once the unlock has passed the row points at
            // that last filing moment instead of standing
            // overdue (interface 26).
            const unlock = intOrZero(milestone.judge_next_at);
            add(milestone, 'dispute_response_due',
              'respond_to_dispute',
              now <= unlock ? unlock : judgeDeadline, amount);
          }
        }
        if (role === 'buyer' && milestone.dispute_response
          && !milestone.dispute_reply) {
          // The exchange's last filing is the buyer's, and
          // it closes at the judge deadline (interface
          // 26); past it the reply reverts, so the row
          // drops out and the judge row remains.
          add(milestone, 'dispute_reply_due',
            'reply_to_dispute_response',
            milestone.judge_deadline, amount, true);
        }
        // At the failure cap (contract MAX_JUDGE_FAILURES)
        // adjudication is exhausted and only the fallback
        // claim remains, whatever the clock says. From
        // interface 27 the row then points at when that
        // claim becomes available, not the judge deadline
        // days later: the last failure, when the cap was
        // reached inside this dispute, or judge_next_at,
        // when the cap was spent in an earlier withdrawn
        // dispute and this dispute's evidence period still
        // gates the split.
        const failures = intOrZero(milestone.judge_failures);
        let judgeRowDeadline = milestone.judge_deadline;
        if (failures >= 3) {
          const lastFailure = intOrZero(
            milestone.last_judge_failure_at);
          const disputedAt = intOrZero(milestone.disputed_at);
          const unlock = intOrZero(milestone.judge_next_at);
          if (disputedAt > 0 && lastFailure <= disputedAt
            && unlock > 0) {
            judgeRowDeadline = unlock;
          } else if (lastFailure > 0) {
            judgeRowDeadline = lastFailure;
          }
        }
        add(milestone, 'judge_due',
          failures >= 3 ? 'claim_timeout' : 'judge_delivery',
          judgeRowDeadline, amount,
          false, 'claim_timeout');
      }
      const proposer = String(
        milestone.settlement_proposer || '',
      ).toLowerCase();
      if (proposer && proposer !== me
        && !CLOSED_STATES.includes(mState)
        && deal.seller_assigned === true) {
        add(milestone, 'settlement_offer_expiry',
          'accept_settlement', milestone.settlement_expires_at,
          amount, true);
      }
      if (role === 'buyer' && deal.seller_assigned === true
        && milestone.result_recorded === true
        && !milestone.review_text
        && intOrZero(milestone.closed_at) > 0) {
        add(milestone, 'review_write_due', 'leave_review',
          milestone.closed_at + REVIEW_WINDOW_SECONDS,
          originalAmount, true);
      }
      if (role === 'seller' && deal.seller_assigned === true
        && milestone.review_text
        && !milestone.review_reply_text
        && intOrZero(milestone.review_at) > 0) {
        add(milestone, 'review_reply_due', 'reply_to_review',
          milestone.review_at + REVIEW_WINDOW_SECONDS,
          originalAmount, true);
      }
    }
  }
  rows.sort((a, b) => (a.deadline - b.deadline)
    || (a.deal_id - b.deal_id)
    || (a.milestone_index - b.milestone_index)
    || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  return {
    address: me,
    now,
    horizon_seconds: horizon,
    total: rows.length,
    offset,
    limit,
    reminders: rows.slice(offset, offset + limit),
  };
}

// ---- iCalendar export -------------------------------------------
// One VEVENT per deadline, with a VALARM at each lead
// instant, so the schedule drops into the calendar a party
// already watches. Text is escaped per RFC 5545 and lines
// fold at 75 octets; a counterparty-written title can
// neither break the file nor inject a second event.

function icsEscape(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

function icsFold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let start = 0;
  let budget = 75;
  while (start < bytes.length) {
    let end = Math.min(start + budget, bytes.length);
    // Never split a multi-byte character across the fold.
    while (end > start && end < bytes.length
      && (bytes[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    parts.push(bytes.subarray(start, end).toString('utf8'));
    start = end;
    budget = 74; // continuation lines carry a leading space
  }
  return parts.join('\r\n ');
}

function icsStamp(seconds) {
  return new Date(seconds * 1000).toISOString()
    .replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

const ICS_ALARM_TRIGGERS = ['-P7D', '-P1D', '-PT1H'];

function remindersToIcs(schedule, options = {}) {
  const now = intOrZero(options.nowSeconds)
    || intOrZero(schedule && schedule.now)
    || Math.floor(Date.now() / 1000);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Agent Escrow//Deadline Reminders//EN',
    'CALSCALE:GREGORIAN',
  ];
  for (const row of (schedule && schedule.reminders) || []) {
    const title = row.deal_title || `Deal #${row.deal_id}`;
    const summary = `${row.kind.replace(/_/g, ' ')}: ${title}`;
    const description = [
      `Deal #${row.deal_id}`
        + (row.milestone_index >= 0
          ? ` milestone ${row.milestone_index + 1}` : ''),
      `Action: ${row.action}`,
      `Role: ${row.role}`,
      `Amount at stake (wei): ${row.amount_wei}`,
    ].join('\n');
    lines.push(
      'BEGIN:VEVENT',
      `UID:agent-escrow-${row.deal_id}-${row.milestone_index}`
        + `-${row.kind}-${row.deadline}@agent-escrow`,
      `DTSTAMP:${icsStamp(now)}`,
      `DTSTART:${icsStamp(row.deadline)}`,
      `DTEND:${icsStamp(row.deadline)}`,
      `SUMMARY:${icsEscape(summary)}`,
      `DESCRIPTION:${icsEscape(description)}`,
    );
    for (const trigger of ICS_ALARM_TRIGGERS) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `TRIGGER:${trigger}`,
        `DESCRIPTION:${icsEscape(summary)}`,
        'END:VALARM',
      );
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(icsFold).join('\r\n')}\r\n`;
}

module.exports = {
  buildReminders,
  remindersToIcs,
  clampHorizon,
  REMINDER_LEAD_SECONDS,
  REMINDER_KINDS,
  DEFAULT_REMINDER_HORIZON_SECONDS,
  MAX_REMINDER_HORIZON_SECONDS,
};
