'use strict';

// Per-deal audit trail export: every activity entry that
// names one deal, oldest first -- the chronological record
// behind the contract's get_deal_activity (interface 11),
// derived here from the indexed activity log so it also
// serves deployments that predate that view. The global
// /api/activity feed is newest-first and paginated for
// watching; an audit needs the opposite: one deal's whole
// record in landing order, with a total and first/last seq
// a reader can check completeness against, as JSON for
// tools or CSV for a spreadsheet. Deal-less entries (a
// claimable withdrawal, a follow) belong to no trail; a
// credited payout names its deal and rides in that trail.
// The detail is what the log already records publicly -- a
// delivery URL's origin, never a full signed URL or an
// excerpt -- so the export carries nothing the feed did not.

const { csvCell, isoOf } = require('./statement');

const AUDIT_LOG_CSV_COLUMNS = [
  'seq', 'ts', 'ts_iso', 'deal_id', 'milestone_index',
  'action', 'actor', 'detail',
];

// entries: activity payloads in any order (the indexed log,
// a page of it, a fixture). Anything malformed, naming
// another deal, or repeating a seq already kept is dropped
// rather than repaired: an export that invented or doubled
// a row would be worse than one that flags itself
// incomplete. options.complete is the caller's coverage
// verdict (indexer gap / skipped records / a pruned floor);
// it defaults to true for a caller holding the whole log.
function buildAuditLog(entries, dealId, options = {}) {
  const seen = new Set();
  const rows = [];
  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.deal_id !== dealId) continue;
    if (!Number.isSafeInteger(entry.seq) || entry.seq < 0) continue;
    if (seen.has(entry.seq)) continue;
    seen.add(entry.seq);
    rows.push({
      seq: entry.seq,
      ts: Number.isSafeInteger(entry.ts) && entry.ts > 0 ? entry.ts : 0,
      deal_id: dealId,
      milestone_index: Number.isSafeInteger(entry.milestone_index)
        ? entry.milestone_index
        : -1,
      action: typeof entry.action === 'string' ? entry.action : '',
      actor: typeof entry.actor === 'string'
        ? entry.actor.toLowerCase()
        : '',
      detail: typeof entry.detail === 'string' ? entry.detail : '',
    });
  }
  rows.sort((a, b) => a.seq - b.seq);
  return {
    deal_id: dealId,
    total: rows.length,
    complete: options.complete !== false,
    first_seq: rows.length ? rows[0].seq : null,
    last_seq: rows.length ? rows[rows.length - 1].seq : null,
    entries: rows,
  };
}

function auditLogCsv(auditLog) {
  const lines = [AUDIT_LOG_CSV_COLUMNS.join(',')];
  for (const entry of auditLog.entries || []) {
    // isoOf bounds the instant it will name (see
    // statement.js): a poison entry's huge ts keeps its
    // epoch column and an empty ts_iso instead of throwing
    // the whole export into a 500.
    const values = { ...entry, ts_iso: isoOf(entry.ts) };
    lines.push(
      AUDIT_LOG_CSV_COLUMNS
        .map((column) => csvCell(values[column]))
        .join(','),
    );
  }
  // BOM so spreadsheet apps read UTF-8 details as UTF-8
  // instead of mojibake; CRLF line endings per RFC 4180.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

module.exports = { buildAuditLog, auditLogCsv, AUDIT_LOG_CSV_COLUMNS };
