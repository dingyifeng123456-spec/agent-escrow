'use strict';

// The contract's view methods return JSON strings. Wei amounts can
// exceed Number.MAX_SAFE_INTEGER (1 GEN = 10^18 wei), so every wei
// field is carried as a decimal string end to end. The contract
// already provides total_amount_wei / earned_wei as strings; the
// numeric amount_wei field is replaced with the string form here
// before anything is stored or served.
//
// Payloads are rebuilt from a field whitelist with a length cap
// per string field instead of copied through: the RPC endpoint is
// not trusted to send only the contract's shape, and an unknown
// or oversized field must not land in SQLite, the API, or a
// webhook body just because it arrived in a view response. Caps
// sit above the contract's own limits (title 200, criteria 2000,
// url 500, note 1000, reason 500, excerpt 8000, at most 10
// milestones, at most 5 pinned evidence pages and 5 delivery
// file commitments per milestone) so a conforming payload is
// never truncated; they only bound a non-conforming one. Values
// that would corrupt a record if truncated (ids, wei amounts,
// SHA-256 commitments) are not truncated here: a bad id
// normalizes to null / -1, an over-long wei amount fails the
// indexer's poison check so the record is skipped and counted,
// and a malformed file hash drops that commitment instead of
// being sliced into a plausible-looking one.

const MAX_WEI_DIGITS = 78; // contract MAX_AMOUNT_DIGITS (uint256)
const MAX_MILESTONES = 32;
// Sanity ceiling on one snapshot, not an operational limit:
// the indexer diffs the whole deal set in memory every poll,
// so a source declaring (and serving) an unbounded deal_count
// is a memory lever, not a chain state this service can index.
// Far above any count a full-sweep poll could serve anyway.
const MAX_SNAPSHOT_DEALS = 100000;
const MAX_SNAPSHOT_ACTIVITY = 100000;
const MAX_REVISION_HISTORY = 8;
// Append-only dispute filing histories ({count, text, filed_at}
// per filing, oldest first). The contract bounds them itself --
// at most two dispute reasons (one withdrawal), and at most
// five responses / five replies per dispute across at most two
// disputes -- so this ceiling sits above all three, like the
// other caps here; it only bounds a non-conforming payload.
const MAX_DISPUTE_HISTORY_ITEMS = 16;
// Contract: primary page + at most 4 extra evidence pages, and
// at most 5 file commitments. Caps sit above both, like
// MAX_MILESTONES above the contract's 10.
const MAX_EVIDENCE_ITEMS = 8;
const MAX_DELIVERY_FILES = 8;
// Append-only delivery version history. The contract bounds it
// itself -- at most 1 + 2 resubmissions in each of at most
// 1 + 3 revision rounds, so 12 versions -- and this ceiling
// sits above that, like the other caps here; it only bounds a
// non-conforming payload.
const MAX_DELIVERY_HISTORY = 16;
// Budget-range bid book. The contract bounds it itself -- at
// most 200 entries, one per seller, note at most 500 chars --
// and this ceiling sits above that, like the other caps here.
const MAX_BIDS = 256;
// Deal tags (interface 17). The contract bounds them itself
// -- at most 5 labels of 2-24 canonical characters -- and
// this ceiling sits above that, like the other caps here.
const MAX_DEAL_TAGS = 8;
const DEAL_TAG_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$/;
const BID_STATUSES = [
  'active', 'withdrawn', 'rejected', 'accepted',
  'not_selected', 'listing_closed',
];
const SHA256_RE = /^[0-9a-f]{64}$/;

const DEAL_STRING_CAPS = {
  title: 512,
  criteria: 4096,
  delivery_url: 1024,
  delivery_note: 2048,
  dispute_reason: 1024,
  verdict: 128,
  verdict_reason: 2048,
};
const DEAL_INT_FIELDS = [
  'created_at',
  'delivery_window',
  'delivery_window_seconds',
  'review_window',
  'review_window_seconds',
  'delivery_deadline',
  'delivered_at',
  'review_deadline',
];
const DEAL_PERCENT_FIELDS = ['confidence', 'seller_percent'];

const MILESTONE_STRING_CAPS = {
  title: 512,
  criteria: 4096,
  state: 64,
  delivery_url: 1024,
  delivery_note: 2048,
  dispute_reason: 1024,
  evidence_hash: 256,
  evidence_excerpt: 4096,
  verdict: 128,
  verdict_reason: 2048,
  last_judge_error: 1024,
  outcome: 64,
  revision_note: 2048,
  dispute_response: 4096,
  dispute_reply: 4096,
  dispute_source: 64,
  // Written buyer review and the seller's reply; the cap sits
  // above the contract's 1000 like every other cap here.
  review_text: 2048,
  review_reply_text: 2048,
};
const MILESTONE_INT_FIELDS = [
  'index',
  'judge_failures',
  'judge_deadline_extensions',
  'last_judge_failure_at',
  'activated_at',
  'first_activated_at',
  'delivery_deadline',
  'delivered_at',
  'review_deadline',
  'disputed_at',
  'judge_deadline',
  'closed_at',
  'delivery_version',
  'resubmit_count',
  'dispute_withdraw_count',
  'review_remaining_at_dispute',
  'settlement_percent',
  'settlement_proposed_at',
  'settlement_expires_at',
  'judge_next_at',
  'dispute_response_at',
  'revision_count',
  'revision_requested_at',
  'dispute_response_count',
  'dispute_reply_at',
  'dispute_reply_count',
  'dispute_first_response_at',
  'partial_release_percent',
  'partial_release_count',
  'overall_seller_percent',
  'settlement_nonce',
  'settlement_proposals_by_buyer',
  'settlement_proposals_by_seller',
  'delivery_extension_count',
  'delivery_extended_seconds',
  'review_at',
  'review_reply_at',
];
const MILESTONE_BOOL_FIELDS = [
  'disputed', 'ever_disputed', 'review_timeout_released',
];
const MILESTONE_PERCENT_FIELDS = ['confidence', 'seller_percent'];

const STATS_COUNT_FIELDS = [
  'deal_count',
  'settled_count',
  'open_count',
  'listed_count',
  'cancelled_count',
  'pending_seller_accept_count',
  'paused_count',
];
const STATS_WEI_FIELDS = [
  'total_locked_wei',
  'total_released_wei',
  'total_paid_to_sellers_wei',
  'total_refunded_to_buyers_wei',
  'total_claimable_wei',
  'min_escrow_amount_wei',
  'min_milestone_amount_wei',
];

// Strict integer: a JSON number that is a safe integer, or a
// decimal string spelling one. Booleans, null, "", arrays and
// floats are not integers here -- Number() would read them as
// 1 / 0 / 0 / 0 and invent an id the payload never carried.
function strictInt(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function intField(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const parsed = strictInt(value);
  if (parsed === null) {
    // A float timestamp/count from a legacy payload still carries
    // its integer part; anything else is the fallback.
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.min(max, Math.max(min, Math.trunc(value)));
    }
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

function boolField(value) {
  return value === true || value === 1;
}

function stringField(value, cap) {
  if (typeof value !== 'string') return '';
  const sliced = value.slice(0, cap);
  // A cap landing inside a surrogate pair would leave a lone
  // surrogate in the stored JSON, which strict parsers (and
  // UTF-8 encoders) reject; drop the dangling half instead.
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

// Address fields are never truncated: slicing a 43-character
// value to 42 would turn a malformed address into a plausible
// one the poison check then accepts. The value is carried
// whole (trimmed, lowercased) and judged as written.
function addressField(value) {
  // Bounded well above 42 so an over-long value is still
  // judged (and rejected) as written, never stored whole.
  return typeof value === 'string'
    ? value.trim().slice(0, 128).toLowerCase()
    : '';
}

function parseMaybe(raw) {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        return JSON.parse(text);
      } catch {
        return raw;
      }
    }
    return raw;
  }
  return raw;
}

function weiString(value) {
  if (value === null || value === undefined || value === '') return '0';
  if (typeof value === 'bigint') {
    const text = value.toString(10);
    return value >= 0n && text.length <= MAX_WEI_DIGITS ? text : '0';
  }
  if (typeof value === 'number') {
    // Only reached for amounts small enough to survive JSON parsing,
    // or when the string twin was missing. BigInt keeps it exact.
    if (!Number.isSafeInteger(value) || value < 0) return '0';
    return BigInt(value).toString(10);
  }
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return '0';
  // Canonical form, no leading zeros: amounts are compared
  // and sorted as decimal strings (length first, then
  // lexicographic), so "0005" stored verbatim would sort
  // and filter as a four-digit amount. The digit cap judges
  // the canonical length -- padding alone is not overflow.
  const canonical = text.replace(/^0+(?=\d)/, '');
  return canonical.length <= MAX_WEI_DIGITS ? canonical : '0';
}

function normalizeRevisionHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_REVISION_HISTORY).map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { revision_count: 0, requested_at: 0, note: stringField(entry, 2048) };
    }
    return {
      revision_count: intField(entry.revision_count),
      requested_at: intField(entry.requested_at),
      note: stringField(entry.note, 2048),
    };
  });
}

// One side's dispute filing history: every reason / response /
// reply ever filed on the milestone, oldest first, never
// cleared by a withdrawal or a re-opened dispute. Entries are
// rebuilt from the contract's {count, text, filed_at} shape
// with the flat field's text cap; junk entries drop out instead
// of being repaired into filings nobody made, and a payload
// predating the histories (or carrying a non-array) reads as
// the empty history.
function normalizeFilingHistory(value, textCap) {
  if (!Array.isArray(value)) return [];
  const items = [];
  for (const entry of value) {
    if (items.length >= MAX_DISPUTE_HISTORY_ITEMS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.text !== 'string') continue;
    items.push({
      count: intField(entry.count),
      text: stringField(entry.text, textCap),
      filed_at: intField(entry.filed_at),
    });
  }
  return items;
}

// A SHA-256 value is carried whole or not at all: slicing an
// over-long hash to 64 hex digits would fabricate a commitment
// (or an evidence pin) the payload never made, the same reason
// addressField never truncates. Uppercase folds to the
// contract's lowercase form; anything else is '' / dropped.
function sha256Field(value) {
  if (typeof value !== 'string') return '';
  const digest = value.trim().toLowerCase();
  return SHA256_RE.test(digest) ? digest : '';
}

// Delivery-evidence redaction, mirroring the contract views:
// a signed delivery URL's query/fragment and the pinned excerpt
// never leave this service, whatever the source sent. The
// contract's views already redact both, but an older deployment
// (whose get_deal returned them in full), the mock source, or a
// non-conforming RPC payload must not turn the backend API --
// list or detail -- into the bulk-harvest path the contract
// closed. The evidence hash stays, so a reader can still tell a
// snapshot exists and match it against the page itself.
function urlWithoutQuery(value) {
  const text = typeof value === 'string' ? value : '';
  const cut = [text.indexOf('?'), text.indexOf('#')]
    .filter((position) => position >= 0)
    .reduce((min, position) => Math.min(min, position), text.length);
  return text.slice(0, cut);
}

// Canonical duplicate key for an evidence URL (interface
// 31), mirroring the contract's _url_duplicate_key on the
// query-stripped spelling this service serves: host case,
// trailing host dot, default port, empty path and fragment
// name no different page, and neither do the spellings a
// fetcher normalises -- dot segments, a percent-encoded
// unreserved character, a non-ASCII character beside its
// UTF-8 percent-encoding, a literal the fetch layer
// encodes beside its escape, a stray percent sign beside
// %25, or a backslash path separator. Anything that is
// not an https URL keys on its exact spelling.
function evidenceUrlDuplicateKey(url) {
  if (!url.startsWith('https://')) return url;
  const rest = url.slice('https://'.length).split('#')[0];
  let authority = rest;
  let suffix = '';
  for (const separator of ['/', '?']) {
    const cut = rest.indexOf(separator);
    if (cut >= 0 && (!suffix || cut < authority.length)) {
      authority = rest.slice(0, cut);
      suffix = rest.slice(cut);
    }
  }
  if (!suffix) suffix = '/';
  else if (suffix.startsWith('?')) suffix = `/${suffix}`;
  if (suffix.includes('?') && suffix.split('?')[1] === '') {
    suffix = suffix.slice(0, -1) || '/';
  }
  const querySplit = suffix.indexOf('?');
  suffix = querySplit >= 0
    ? suffix.slice(0, querySplit).replace(/\\/g, '/')
      + suffix.slice(querySplit)
    : suffix.replace(/\\/g, '/');
  let canonical = '';
  for (let i = 0; i < suffix.length;) {
    const hex = suffix.slice(i + 1, i + 3);
    if (suffix[i] === '%' && /^[0-9a-fA-F]{2}$/.test(hex)) {
      const byte = parseInt(hex, 16);
      const ch = String.fromCharCode(byte);
      canonical += byte < 128 && /[A-Za-z0-9\-._~]/.test(ch)
        ? ch : `%${hex.toUpperCase()}`;
      i += 3;
    } else if (suffix[i] === '%') {
      canonical += '%25';
      i += 1;
    } else {
      const ch = String.fromCodePoint(suffix.codePointAt(i));
      if (ch.codePointAt(0) > 127) {
        for (const byte of Buffer.from(ch, 'utf8')) {
          canonical += `%${byte.toString(16).toUpperCase()
            .padStart(2, '0')}`;
        }
      } else if ('"<>`^{}|\\'.includes(ch)) {
        canonical += `%${ch.charCodeAt(0).toString(16)
          .toUpperCase().padStart(2, '0')}`;
      } else {
        canonical += ch;
      }
      i += ch.length;
    }
  }
  suffix = canonical;
  const queryAt = suffix.indexOf('?');
  let path = queryAt >= 0 ? suffix.slice(0, queryAt) : suffix;
  const query = queryAt >= 0 ? suffix.slice(queryAt) : '';
  const segments = [''];
  const parts = path.split('/').slice(1);
  parts.forEach((segment, index) => {
    const last = index === parts.length - 1;
    if (segment === '.') {
      if (last) segments.push('');
      return;
    }
    if (segment === '..') {
      if (segments.length > 1) segments.pop();
      if (last) segments.push('');
      return;
    }
    segments.push(segment);
  });
  path = segments.join('/') || '/';
  suffix = path + query;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    let host = authority.slice(1, end).toLowerCase();
    let port = authority.slice(end + 1);
    if (port.startsWith(':') && /^\d+$/.test(port.slice(1))) {
      port = Number(port.slice(1)) === 443
        ? '' : `:${Number(port.slice(1))}`;
    }
    let groups;
    if (host.includes('::')) {
      const [left, right] = host.split('::');
      const leftGroups = left ? left.split(':') : [];
      const rightGroups = right ? right.split(':') : [];
      groups = [...leftGroups,
        ...Array(Math.max(0,
          8 - leftGroups.length - rightGroups.length))
          .fill('0'),
        ...rightGroups];
    } else groups = host.split(':');
    host = `[${groups.map((g) => {
      const value = parseInt(g, 16);
      return Number.isNaN(value) ? g : value.toString(16);
    }).join(':')}]`;
    authority = host + port;
  } else if (authority.includes(':')) {
    const cut = authority.lastIndexOf(':');
    const host = authority.slice(0, cut).toLowerCase()
      .replace(/\.+$/, '');
    const port = authority.slice(cut + 1);
    authority = host + (/^\d+$/.test(port)
      ? (Number(port) === 443 ? '' : `:${Number(port)}`)
      : `:${port}`);
  } else {
    authority = authority.toLowerCase().replace(/\.+$/, '');
  }
  return `https://${authority}${suffix}`;
}

// Unicode case folding, the caseless identity a
// case-insensitive filesystem reads (interface 31):
// lowercasing plus the foldings it misses -- ß/ẞ to ss,
// final sigma to sigma, long s, micro sign, ligatures.
function fileNameFold(name) {
  return name.toLowerCase()
    .replace(/ß/g, 'ss').replace(/ς/g, 'σ')
    .replace(/ſ/g, 's').replace(/µ/g, 'μ')
    .replace(/ﬀ/g, 'ff').replace(/ﬁ/g, 'fi')
    .replace(/ﬂ/g, 'fl').replace(/ﬃ/g, 'ffi')
    .replace(/ﬄ/g, 'ffl').replace(/ﬅ/g, 'st')
    .replace(/ﬆ/g, 'st');
}

// Pinned evidence pages of the current delivery, primary first:
// [{url, evidence_hash, evidence_excerpt}]. Entries are rebuilt
// from the whitelist with the redaction above applied, junk
// entries and repeated URLs drop out, and the list is capped --
// a malformed extra page must not poison an otherwise sound deal.
function normalizeEvidenceItems(value) {
  if (!Array.isArray(value)) return [];
  const items = [];
  const seenUrls = new Set();
  for (const entry of value) {
    if (items.length >= MAX_EVIDENCE_ITEMS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = {
      url: urlWithoutQuery(stringField(entry.url, 1024)),
      evidence_hash: sha256Field(entry.evidence_hash),
      evidence_excerpt: '',
    };
    if (!item.url && !item.evidence_hash && !item.evidence_excerpt) continue;
    if (item.url) {
      const key = evidenceUrlDuplicateKey(item.url);
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);
    }
    items.push(item);
  }
  return items;
}

// File deliverables committed by name + SHA-256:
// [{name, sha256}]. The contract stores portable file names
// (at most 120 chars, no path separators, no
// Windows-invalid or alternate-data-stream characters, no
// reserved device name, no trailing dot, interface 31) in
// canonical Unicode form with lowercase hashes and no
// repeated name (judged by Unicode case folding) or hash;
// entries breaking those rules, or with
// a hash that is not exactly 64 hex digits, drop out instead
// of being repaired into a commitment nobody made. The name
// cap sits above the contract's 120 like every other cap here.
function normalizeDeliveryFiles(value) {
  if (!Array.isArray(value)) return [];
  const files = [];
  const seenNames = new Set();
  const seenHashes = new Set();
  for (const entry of value) {
    if (files.length >= MAX_DELIVERY_FILES) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const name = stringField(entry.name, 256).trim()
      .normalize('NFC');
    const sha256 = sha256Field(entry.sha256);
    if (!name || !sha256) continue;
    if (name.includes('/') || name.includes('\\')) continue;
    if (/[<>:"|?*]/.test(name) || name.endsWith('.')) continue;
    const stem = name.split('.')[0].replace(/[. ]+$/, '')
      .toLowerCase();
    if (['con', 'prn', 'aux', 'nul', 'conin$', 'conout$']
      .includes(stem)
      || /^(?:com|lpt)[1-9]$/.test(stem)) continue;
    // A label of only whitespace / format controls names nothing.
    if (!name.replace(/[\s\p{Cf}\p{Cc}]/gu, '')) continue;
    if (seenNames.has(fileNameFold(name))
      || seenHashes.has(sha256)) continue;
    seenNames.add(fileNameFold(name));
    seenHashes.add(sha256);
    files.push({ name, sha256 });
  }
  return files;
}

// Scheme and host only, the contract views' reduction: a
// signed delivery URL's path, query and fragment never leave
// this service through the version history either, whatever
// the source sent. Anything that does not parse as an
// http(s) URL reduces to '' rather than passing through raw.
function urlOrigin(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

// Every landed delivery version of a milestone, oldest first:
// [{version, submitted_at, round, resubmission, same_evidence,
// delivery_url_origin, delivery_note, evidence_hash,
// evidence_pages [{url_origin, evidence_hash}],
// delivery_files [{name, sha256}]}]. Entries are rebuilt from
// the whitelist with origins reduced and hashes carried whole
// or not at all; junk entries (no version, no hash) drop out
// instead of being repaired into submissions nobody made, and
// a payload predating the history reads as the empty history.
function normalizeDeliveryHistory(value) {
  if (!Array.isArray(value)) return [];
  const versions = [];
  for (const entry of value) {
    if (versions.length >= MAX_DELIVERY_HISTORY) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const version = intField(entry.version);
    const evidenceHash = sha256Field(entry.evidence_hash);
    if (version < 1 || !evidenceHash) continue;
    const pages = [];
    if (Array.isArray(entry.evidence_pages)) {
      for (const page of entry.evidence_pages) {
        if (pages.length >= MAX_EVIDENCE_ITEMS) break;
        if (!page || typeof page !== 'object' || Array.isArray(page)) continue;
        const pageHash = sha256Field(page.evidence_hash);
        if (!pageHash) continue;
        pages.push({
          url_origin: urlOrigin(
            typeof page.url_origin === 'string'
              ? page.url_origin
              : page.url,
          ),
          evidence_hash: pageHash,
        });
      }
    }
    versions.push({
      version,
      submitted_at: intField(entry.submitted_at),
      round: intField(entry.round),
      resubmission: boolField(entry.resubmission),
      same_evidence: boolField(entry.same_evidence),
      delivery_url_origin: urlOrigin(
        typeof entry.delivery_url_origin === 'string'
          ? entry.delivery_url_origin
          : entry.delivery_url,
      ),
      delivery_note: stringField(entry.delivery_note, 2048),
      evidence_hash: evidenceHash,
      evidence_pages: pages,
      delivery_files: normalizeDeliveryFiles(entry.delivery_files),
    });
  }
  return versions;
}

// Whether a milestone's result was recorded against the
// seller -- the same derivation the contract, frontend and SDK
// apply. The stored flag decides when present; payloads from
// deployments predating it derive: released/settled recorded
// their close, a timeout or recorded-cancellation outcome was
// only ever stamped on the one active milestone that recorded,
// and an abandoned outcome recorded only when the milestone
// had actually activated (an abandonment stamps every
// refunded milestone, started or not). Written reviews key
// off this, so an unstarted refunded milestone can never
// collect one.
function milestoneResultRecorded(milestone) {
  const raw = milestone && typeof milestone === 'object'
    && !Array.isArray(milestone)
    ? milestone
    : {};
  if (typeof raw.result_recorded === 'boolean') {
    return raw.result_recorded;
  }
  const state = stringField(raw.state, 64).toUpperCase();
  if (state === 'RELEASED' || state === 'SETTLED') return true;
  const outcome = stringField(raw.outcome, 64);
  if (outcome === 'timeout' || outcome === 'cancelled') return true;
  if (outcome === 'abandoned') {
    return intField(raw.first_activated_at) > 0;
  }
  return false;
}

// Whether a deal ran to a successful completion -- the
// contract _deal_successfully_completed test (interface
// 21) the price-guidance sample and the recommendation
// history read: every milestone closed RELEASED / SETTLED
// with an accepted, judged or settlement outcome at an
// overall seller share of at least half. Deal state alone
// is not completion: a 0-percent settlement, the 50/50
// fallback and a partly-paid deal whose remainder timed
// out, was abandoned or was cancelled all read SETTLED
// with most or all of the price back with the buyer.
// Rows missing the milestone record, or carrying a
// malformed outcome / share, never count.
function dealSuccessfullyCompleted(deal) {
  if (!deal || typeof deal !== 'object'
    || Array.isArray(deal)) return false;
  if (deal.seller_assigned === false) return false;
  const milestones = deal.milestones;
  if (!Array.isArray(milestones) || !milestones.length) {
    return false;
  }
  return milestones.every((milestone) => {
    if (!milestone || typeof milestone !== 'object'
      || Array.isArray(milestone)) return false;
    if (milestone.state !== 'RELEASED'
      && milestone.state !== 'SETTLED') return false;
    if (!['accepted', 'judged', 'settlement']
      .includes(milestone.outcome)) return false;
    const overall = milestone.overall_seller_percent;
    return Number.isSafeInteger(overall)
      && overall >= 50 && overall <= 100;
  });
}

function normalizeMilestone(milestone) {
  const raw = milestone && typeof milestone === 'object' && !Array.isArray(milestone)
    ? milestone
    : {};
  const out = {};
  for (const [field, cap] of Object.entries(MILESTONE_STRING_CAPS)) {
    if (raw[field] !== undefined) out[field] = stringField(raw[field], cap);
  }
  for (const field of MILESTONE_INT_FIELDS) {
    if (raw[field] !== undefined) out[field] = intField(raw[field]);
  }
  for (const field of MILESTONE_BOOL_FIELDS) {
    if (raw[field] !== undefined) out[field] = boolField(raw[field]);
  }
  for (const field of MILESTONE_PERCENT_FIELDS) {
    if (raw[field] !== undefined) out[field] = intField(raw[field], 0, 0, 100);
  }
  if (out.delivery_url !== undefined) {
    out.delivery_url = urlWithoutQuery(out.delivery_url);
  }
  if (out.evidence_excerpt !== undefined) out.evidence_excerpt = '';
  out.amount_wei = weiString(raw.amount_wei);
  // Partial release (release_partial): amount_wei is the
  // remainder still in escrow, original_amount_wei the whole
  // milestone, partial_released_wei what already paid out.
  // Always materialized; older deployments omit them and
  // normalize to original = remainder, partial = 0, so the
  // milestone-sum check and seller stats read one shape.
  out.partial_released_wei = weiString(raw.partial_released_wei);
  const originalWei = weiString(raw.original_amount_wei);
  out.original_amount_wei = originalWei !== '0'
    ? originalWei
    : (BigInt(out.amount_wei) + BigInt(out.partial_released_wei))
      .toString(10);
  out.partial_release_percent = intField(
    raw.partial_release_percent, 0, 0, 100,
  );
  out.partial_release_count = intField(raw.partial_release_count);
  // Overall seller share of the original amount once closed,
  // partial included; 0 while open, as on-chain. Payloads
  // predating the field derive it from the closing percent
  // for closed/recorded milestones only.
  const derivedOverall = () => {
    const state = stringField(raw.state, 64).toUpperCase();
    const outcome = stringField(raw.outcome, 64);
    const closed = state === 'RELEASED' || state === 'SETTLED'
      || ['timeout', 'abandoned', 'cancelled'].includes(outcome);
    const closing = raw.seller_percent === undefined
      && state === 'RELEASED'
      ? 100
      : intField(raw.seller_percent, 0, 0, 100);
    return closed
      ? out.partial_release_percent
        + Math.floor(
          closing * (100 - out.partial_release_percent) / 100,
        )
      : 0;
  };
  if (raw.overall_seller_percent !== undefined) {
    out.overall_seller_percent = intField(
      raw.overall_seller_percent, 0, 0, 100,
    );
    // A stored 0 beside a positive closing share is a legacy
    // default, not a recorded result (overall is 0 only when
    // both the partial and closing shares are).
    if (out.overall_seller_percent === 0) {
      out.overall_seller_percent = derivedOverall();
    }
  } else {
    out.overall_seller_percent = derivedOverall();
  }
  out.state = stringField(raw.state, 64).toUpperCase();
  out.outcome = stringField(raw.outcome, 64);
  out.closed_at = intField(raw.closed_at);
  out.delivery_version = intField(raw.delivery_version);
  out.resubmit_count = intField(raw.resubmit_count);
  out.dispute_withdraw_count = intField(raw.dispute_withdraw_count);
  // Review seconds left when the buyer opened the dispute;
  // withdrawing restores this remainder (at least one hour)
  // instead of a fresh review window. Always materialized;
  // older deployments omit it and normalize to 0.
  out.review_remaining_at_dispute = intField(
    raw.review_remaining_at_dispute,
  );
  out.settlement_proposer = addressField(raw.settlement_proposer);
  out.settlement_percent = intField(raw.settlement_percent, 0, 0, 100);
  out.settlement_proposed_at = intField(raw.settlement_proposed_at);
  out.settlement_expires_at = intField(raw.settlement_expires_at);
  out.judge_next_at = intField(raw.judge_next_at);
  out.dispute_response = stringField(raw.dispute_response, 4096);
  out.dispute_response_at = intField(raw.dispute_response_at);
  out.dispute_first_response_at = intField(raw.dispute_first_response_at);
  // Buyer's answer to the seller's response
  // (reply_to_dispute_response). Always materialized; older
  // deployments omit them and normalize to '' / 0 / 0.
  out.dispute_reply = stringField(raw.dispute_reply, 4096);
  out.dispute_reply_at = intField(raw.dispute_reply_at);
  out.dispute_reply_count = intField(raw.dispute_reply_count);
  // Append-only filing histories, always materialized; older
  // deployments omit them and normalize to [] / [] / []. The
  // flat dispute_reason / dispute_response / dispute_reply
  // above stay the live dispute's exchange -- withdrawing and
  // re-opening resets those, never the histories -- so keeping
  // the histories in the payload is what makes a withdrawn
  // filing (and its survival past a re-open) visible to API
  // readers and webhook subscribers instead of dropping it at
  // this whitelist.
  out.dispute_reason_history = normalizeFilingHistory(
    raw.dispute_reason_history, 1024,
  );
  out.dispute_response_history = normalizeFilingHistory(
    raw.dispute_response_history, 4096,
  );
  out.dispute_reply_history = normalizeFilingHistory(
    raw.dispute_reply_history, 4096,
  );
  out.dispute_source = stringField(raw.dispute_source, 64).trim().toLowerCase();
  // Buyer attribution for the seller's disputed total, always
  // materialized so consumers never re-derive it from the
  // current-dispute flag: `ever_disputed` is set only by a
  // buyer-opened dispute (and survives withdrawal), while a
  // review-window lapse never sets it -- on the current
  // contract it releases in full instead of disputing, and on
  // the older deployment its review-timeout dispute alone
  // never set it either. Payloads that
  // predate the field fall back to the dispute source, then to
  // `disputed` itself -- the same fallback the contract applies
  // to milestones stored before `ever_disputed` existed.
  out.disputed = boolField(raw.disputed);
  out.ever_disputed = raw.ever_disputed !== undefined
    ? boolField(raw.ever_disputed)
    : out.dispute_source === 'review_timeout'
      ? false
      : out.dispute_source === 'buyer'
        ? true
        : out.disputed;
  // Set when a lapsed review window released the milestone in
  // full to the seller (activity review_timeout_released).
  // Always materialized; older deployments omit it and
  // normalize to false.
  out.review_timeout_released = boolField(raw.review_timeout_released);
  out.dispute_response_count = intField(raw.dispute_response_count);
  out.settlement_nonce = intField(raw.settlement_nonce);
  out.settlement_proposals_by_buyer = intField(
    raw.settlement_proposals_by_buyer,
  );
  out.settlement_proposals_by_seller = intField(
    raw.settlement_proposals_by_seller,
  );
  // Buyer-granted delivery-deadline extensions this round
  // (extend_delivery_deadline: at most 3 per round, reset by a
  // revision). Always materialized; older deployments omit them
  // and normalize to 0 / 0. Keeping them in the payload is what
  // makes an extension surface as deal.updated + an activity
  // entry (action delivery_deadline_extended) to webhooks.
  out.delivery_extension_count = intField(raw.delivery_extension_count);
  out.delivery_extended_seconds = intField(raw.delivery_extended_seconds);
  // When the milestone first activated; a revision round restarts
  // activated_at but never this, and the cancellation halfway
  // point is anchored to it. Always materialized; deployments or
  // milestones that predate the field normalize to 0, and a
  // malformed value (negative, non-numeric) clamps like every
  // other timestamp here instead of passing through raw.
  out.first_activated_at = intField(raw.first_activated_at);
  // Written buyer review of the recorded result and the
  // seller's one reply (leave_review / reply_to_review),
  // always materialized; older deployments omit them and
  // normalize to false / '' / 0. result_recorded derives for
  // those payloads (see milestoneResultRecorded) so consumers
  // read one shape, and keeping the texts in the payload is
  // what makes a review landing surface as deal.updated + an
  // activity entry (review_left / review_replied) to webhooks.
  out.result_recorded = milestoneResultRecorded(raw);
  out.review_text = stringField(raw.review_text, 2048);
  out.review_at = intField(raw.review_at);
  out.review_reply_text = stringField(raw.review_reply_text, 2048);
  out.review_reply_at = intField(raw.review_reply_at);
  // Mutual-cancel bookkeeping on the milestone: who filed
  // the pending request and each side's spent allowance.
  // Always materialized; older deployments omit them and
  // normalize to '' / 0 / 0. The reminder schedule reads
  // the proposer to remind only the party who may approve.
  out.cancel_request_proposer = addressField(
    raw.cancel_request_proposer,
  );
  out.cancel_request_count = intField(raw.cancel_request_count);
  out.seller_cancel_request_count = intField(
    raw.seller_cancel_request_count,
  );
  // Revision fields; older deployments omit them.
  out.revision_count = intField(raw.revision_count);
  out.revision_note = stringField(raw.revision_note, 2048);
  out.revision_requested_at = intField(raw.revision_requested_at);
  if (raw.revision_history !== undefined) {
    out.revision_history = normalizeRevisionHistory(raw.revision_history);
  }
  // Richer delivery evidence (submit_delivery_with_evidence):
  // every pinned page and the file commitments of the current
  // delivery. Always materialized; snapshots from deployments
  // without the feature omit them and normalize to [] / [], and
  // keeping them in the payload is what makes a resubmission
  // that only swaps evidence surface as deal.updated.
  out.evidence_items = normalizeEvidenceItems(raw.evidence_items);
  out.delivery_files = normalizeDeliveryFiles(raw.delivery_files);
  // Append-only delivery version history, always materialized;
  // older deployments omit it and normalize to [], which the
  // history derivation reads as "only the standing version is
  // known". Keeping it in the payload is what makes a
  // resubmission that only moves the version (same evidence,
  // same note) surface as deal.updated.
  out.delivery_history = normalizeDeliveryHistory(raw.delivery_history);
  if (raw.deadlines && typeof raw.deadlines === 'object' && !Array.isArray(raw.deadlines)) {
    out.deadlines = {
      delivery_deadline: intField(raw.deadlines.delivery_deadline),
      review_deadline: intField(raw.deadlines.review_deadline),
      judge_deadline: intField(raw.deadlines.judge_deadline),
    };
  }
  return out;
}

// One budget-range bid book: [{seller, amount_wei, note,
// status, placed_at, updated_at, revisions}], placement
// order, one entry per seller. Entries are rebuilt from the
// whitelist; a malformed seller, a zero price or an unknown
// status drops the entry instead of repairing it into a bid
// nobody placed, and a repeated seller keeps the first entry
// (the contract revises in place, so a second entry for one
// seller is not a shape it writes). A payload predating the
// range reads as the empty book.
function normalizeBids(value) {
  if (!Array.isArray(value)) return [];
  const bids = [];
  const seenSellers = new Set();
  for (const entry of value) {
    if (bids.length >= MAX_BIDS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const seller = addressField(entry.seller);
    if (!isAddress(seller) || seller === ZERO_ADDRESS) continue;
    if (seenSellers.has(seller)) continue;
    const amountWei = weiString(entry.amount_wei);
    if (amountWei === '0') continue;
    const status = typeof entry.status === 'string'
      ? entry.status.trim().toLowerCase()
      : '';
    if (!BID_STATUSES.includes(status)) continue;
    seenSellers.add(seller);
    bids.push({
      seller,
      amount_wei: amountWei,
      note: stringField(entry.note, 1024),
      status,
      placed_at: intField(entry.placed_at),
      updated_at: intField(entry.updated_at),
      revisions: intField(entry.revisions, 0, 0, 1000),
    });
  }
  return bids;
}

// One deal's category tags: canonical labels only (the
// contract's spelling rule), deduplicated and sorted, so
// the served set is the set board filtering matches. A
// label the contract would never write drops out instead
// of being repaired into a category nobody chose; a
// payload predating tags reads as untagged.
function normalizeDealTags(value) {
  if (!Array.isArray(value)) return [];
  const tags = [];
  for (const entry of value) {
    if (tags.length >= MAX_DEAL_TAGS) break;
    if (typeof entry !== 'string') continue;
    const tag = entry.trim().toLowerCase();
    if (tag.length < 2 || tag.length > 24) continue;
    if (!DEAL_TAG_RE.test(tag)) continue;
    if (tags.includes(tag)) continue;
    tags.push(tag);
  }
  tags.sort();
  return tags;
}

function normalizeDeal(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const dealId = strictInt(raw.deal_id);
  if (dealId === null || dealId < 0) return null;
  const deal = { deal_id: dealId };
  deal.buyer = addressField(raw.buyer);
  deal.seller = addressField(raw.seller);
  deal.seller_assigned = boolField(raw.seller_assigned);
  deal.cancel_requested = boolField(raw.cancel_requested);
  deal.amount_wei = weiString(raw.total_amount_wei ?? raw.amount_wei);
  deal.total_amount_wei = deal.amount_wei;
  for (const [field, cap] of Object.entries(DEAL_STRING_CAPS)) {
    if (raw[field] !== undefined) deal[field] = stringField(raw[field], cap);
  }
  if (deal.delivery_url !== undefined) {
    deal.delivery_url = urlWithoutQuery(deal.delivery_url);
  }
  // A missing or empty state stays empty so the indexer's
  // poison check rejects the record; inventing OPEN would
  // serve (and diff, and notify) a state the chain never had.
  deal.state = typeof raw.state === 'string'
    ? raw.state.trim().slice(0, 64).toUpperCase()
    : '';
  for (const field of DEAL_INT_FIELDS) {
    if (raw[field] !== undefined) deal[field] = intField(raw[field]);
  }
  for (const field of DEAL_PERCENT_FIELDS) {
    if (raw[field] !== undefined) deal[field] = intField(raw[field], 0, 0, 100);
  }
  deal.milestones = Array.isArray(raw.milestones)
    ? raw.milestones.slice(0, MAX_MILESTONES).map(normalizeMilestone)
    : [];
  deal.milestone_count = deal.milestones.length
    || intField(raw.milestone_count, 0, 0, 1000);
  if (raw.active_milestone_index !== undefined) {
    deal.active_milestone_index = intField(raw.active_milestone_index, -1, -1, 1000);
  }
  // Listing expiry (open deals). Older deployments do not send
  // these fields; default to "no deadline" so their payloads keep
  // normalizing exactly as before.
  deal.listing_deadline = intField(raw.listing_deadline);
  deal.listing_expired = boolField(raw.listing_expired);
  // Named-seller confirmation, rating floor and judged-zero pause.
  // Older deployments omit these; defaults describe a deal with no
  // confirmation pending, no floor and no pause.
  deal.seller_accepted = boolField(raw.seller_accepted);
  // Standing availability mark (interface 15). Older
  // deployments omit the fields; the defaults describe a
  // seller open to new work, and an unassigned listing
  // reads the same way on-chain.
  deal.seller_available = raw.seller_available === undefined
    ? true
    : boolField(raw.seller_available);
  deal.seller_unavailable_until = intField(
    raw.seller_unavailable_until,
  );
  deal.seller_availability_note = stringField(
    raw.seller_availability_note, 512,
  );
  deal.accept_deadline = intField(raw.accept_deadline);
  deal.seller_accept_deadline = intField(
    raw.seller_accept_deadline ?? raw.accept_deadline,
  );
  deal.accept_expired = boolField(raw.accept_expired);
  deal.min_completed = intField(raw.min_completed, 0, 0, 10000);
  deal.min_weighted_avg = intField(raw.min_weighted_avg, 0, 0, 100);
  deal.paused = boolField(raw.paused);
  deal.paused_at = intField(raw.paused_at);
  deal.pause_deadline = intField(raw.pause_deadline);
  deal.paused_after_milestone_index = intField(
    raw.paused_after_milestone_index, -1, -1, 1000,
  );
  deal.pause_expired = boolField(raw.pause_expired);
  // Who filed the pending cancel request; '' when none is
  // pending or the payload predates either-side proposals
  // (then a pending request reads as the buyer's).
  deal.cancel_requested_by = addressField(raw.cancel_requested_by);
  deal.cancel_requested_at = intField(raw.cancel_requested_at);
  deal.cancel_request_expires_at = intField(raw.cancel_request_expires_at);
  deal.cancel_request_count = intField(raw.cancel_request_count);
  deal.min_distinct_buyers = intField(raw.min_distinct_buyers, 0, 0, 10000);
  deal.min_successful_scored_amount_wei = weiString(
    raw.min_successful_scored_amount_wei,
  );
  // Entries in the deal's audit trail (get_deal_activity,
  // interface 11). Older deployments omit it and normalize
  // to 0 -- "not reported", never a claim the trail is
  // empty; the audit-log route derives its own total from
  // the indexed activity either way.
  deal.activity_count = intField(raw.activity_count);
  // Budget range (interface 13). Older deployments omit the
  // fields; defaults describe a fixed-price deal with an
  // empty bid book. is_budget_range is derived from the
  // stored bottom, never trusted from the payload alone, and
  // the counts are derived from the normalized book so they
  // cannot disagree with the bids actually served.
  deal.budget_min_wei = weiString(raw.budget_min_wei);
  deal.budget_max_wei = weiString(raw.budget_max_wei);
  deal.is_budget_range = deal.budget_min_wei !== '0';
  // Funded range top minus the winning price, refunded to
  // the buyer at bid acceptance (interface 27):
  // amount_wei plus this is what was escrowed. Derived
  // from the range and the agreed price, never trusted
  // from the payload alone, so a pre-27 deployment's
  // deals reconcile the same way; zero while listed and
  // on every fixed-price deal.
  deal.budget_excess_refunded_wei = deal.is_budget_range
    && deal.seller_assigned
    && BigInt(deal.budget_max_wei) > BigInt(deal.amount_wei)
    ? (BigInt(deal.budget_max_wei)
      - BigInt(deal.amount_wei)).toString()
    : '0';
  deal.bids = normalizeBids(raw.bids);
  deal.bid_count = deal.bids.length;
  deal.active_bid_count = deal.bids
    .filter((bid) => bid.status === 'active').length;
  // Category tags (interface 17). Older deployments omit
  // them; the default describes an untagged deal, and the
  // count is derived from the normalized set so it cannot
  // disagree with the tags actually served.
  deal.tags = normalizeDealTags(raw.tags);
  deal.tag_count = deal.tags.length;
  return deal;
}

function normalizeStats(raw, deals) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const stats = {};
  for (const field of STATS_COUNT_FIELDS) {
    stats[field] = intField(source[field]);
  }
  if (source.deal_count === undefined || source.deal_count === null) {
    stats.deal_count = deals ? deals.length : 0;
  }
  for (const field of STATS_WEI_FIELDS) {
    stats[field] = weiString(source[field]);
  }
  // Absent on the older v3 deployment; 0 marks "not reported"
  // rather than inventing a version the payload never carried.
  stats.interface_version = intField(source.interface_version);
  return stats;
}

function normalizeActivity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const seq = strictInt(raw.seq);
  if (seq === null || seq < 0) return null;
  const dealId = strictInt(raw.deal_id);
  return {
    seq,
    ts: intField(raw.ts),
    // -1 marks a deal_id that was not a strict integer; the
    // indexer's poison check reads the raw value and skips the
    // entry instead of storing it under an invented deal.
    deal_id: dealId === null ? -1 : dealId,
    milestone_index: intField(raw.milestone_index, -1, -1, 1000),
    action: stringField(raw.action, 128),
    actor: addressField(raw.actor),
    // The cap sits above the longest detail the contract
    // writes: an availability note of 280 characters rides
    // hex-encoded, at most 4 UTF-8 bytes per character.
    detail: stringField(raw.detail, 4096),
  };
}

// Single source for deal states, shared by the indexer poison
// check and the API state filter so a new contract state cannot
// be indexed by one and rejected by the other.
const DEAL_STATES = [
  'PENDING_SELLER_ACCEPT',
  'LISTED',
  'OPEN',
  'DELIVERED',
  'DISPUTED',
  'PAUSED',
  'RELEASED',
  'SETTLED',
  'CANCELLED',
];

// Every action string the contract's activity log carries.
// The API action filter validates against this list so a
// typo answers 400 instead of an empty page that looks like
// "nothing happened". Stored entries are not judged against
// it -- a new contract action still indexes and delivers;
// only the filter spelling is checked, and this list is the
// one place to extend when the contract grows an action.
const ACTIVITY_ACTIONS = [
  // Budget-range bids (interface 13): placed/revised,
  // withdrawn, the buyer's pick (detail names the
  // winning seller, the price and the refunded remainder)
  // and, from interface 25, the buyer's decline (detail
  // names the declined seller and the price read).
  'bid_accepted',
  'bid_placed',
  'bid_rejected',
  'bid_withdrawn',
  'cancel_approved',
  'cancel_request_withdrawn',
  'cancel_requested',
  'deal_accepted',
  'deal_cancelled',
  'deal_continued',
  'deal_created',
  // Buyer classified the deal (set_deal_tags, interface
  // 17); the detail names the standing set, comma-joined,
  // or none when cleared.
  'deal_tags_set',
  'deal_paused',
  'deal_rejected',
  'deal_terminated',
  'delivery_accepted',
  'delivery_deadline_extended',
  'delivery_disputed',
  'delivery_judged',
  'delivery_resubmitted',
  'delivery_submitted',
  'dispute_accepted',
  'dispute_replied',
  'dispute_responded',
  'dispute_withdrawn',
  'fallback_settled',
  'judge_failed',
  'listing_expired',
  'milestone_activated',
  'open_deal_accepted',
  'open_deal_created',
  'partial_released',
  'pause_expired',
  'payment_credited',
  'payment_withdrawn',
  // Current contract: a lapsed review window releases the
  // milestone in full to the seller. The disputed spelling
  // is the older deployment's action; historical entries
  // still carry it, so both stay filterable.
  'review_timeout_released',
  'review_timeout_disputed',
  // Written buyer review landed / seller replied; the log
  // carries the outcome reviewed, never the text itself.
  'review_left',
  'review_replied',
  // Saved-seller bookmark landed / removed (follow_seller);
  // the detail names the seller, the actor is the follower.
  'seller_followed',
  'seller_unfollowed',
  // Seller availability mark set / cleared
  // (set_seller_availability, interface 15); the detail
  // names the seller, the return instant and the
  // hex-encoded public note.
  'seller_availability_set',
  'seller_availability_cleared',
  // Buyer spending caps set / cleared
  // (set_buyer_spending_limits, interface 16); the detail
  // names the buyer, the requested pair and the pending
  // instant a raise waits for.
  'buyer_spending_limits_set',
  'buyer_spending_limits_cleared',
  // Saved search saved/revised or deleted (save_search,
  // interface 18); the detail names the owner and carries
  // the name/query hex-encoded with the filter fields.
  'search_saved',
  'search_deleted',
  'revision_requested',
  'seller_abandoned',
  'seller_accept_expired',
  'settlement_accepted',
  'settlement_proposed',
  'settlement_revoked',
  'timeout_refunded',
];

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function isAddress(value) {
  return typeof value === 'string' && ADDRESS_RE.test(value.trim());
}

// A hostname DNS could ever resolve: dot-separated labels of
// 1-63 characters, at most 253 in total, no empty label. The
// URL parser accepts spellings no resolver will answer for
// ("https://./", "https://a..b/", a 64-character label), and
// accepting one at registration or in config only defers the
// failure to every delivery attempt or poll. Underscores and
// edge hyphens stay allowed: some resolvers answer for them,
// so they are the operator's spelling to keep. IP literals
// (bracketed or not) are judged by the caller's own rules.
function isPlausibleHostname(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host || host.length > 253) return false;
  if (host.includes(':')) return true; // IPv6 literal; parser vetted it
  return host.split('.').every((label) => label.length >= 1 && label.length <= 63);
}

module.exports = {
  parseMaybe,
  weiString,
  strictInt,
  normalizeDeal,
  milestoneResultRecorded,
  dealSuccessfullyCompleted,
  normalizeStats,
  normalizeActivity,
  isAddress,
  isPlausibleHostname,
  ZERO_ADDRESS,
  DEAL_STATES,
  ACTIVITY_ACTIONS,
  MAX_WEI_DIGITS,
  MAX_MILESTONES,
  MAX_SNAPSHOT_DEALS,
  MAX_SNAPSHOT_ACTIVITY,
  MAX_EVIDENCE_ITEMS,
  MAX_DELIVERY_FILES,
  MAX_DELIVERY_HISTORY,
  MAX_DELIVERY_HISTORY,
  MAX_BIDS,
  BID_STATUSES,
  normalizeBids,
  normalizeDealTags,
  MAX_DEAL_TAGS,
  DEAL_TAG_RE,
  MAX_DISPUTE_HISTORY_ITEMS,
};
