'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');
const zlib = require('node:zlib');
const {
  isAddress, ZERO_ADDRESS, DEAL_STATES, ACTIVITY_ACTIONS,
} = require('./normalize');
const {
  KNOWN_EVENTS, DEFAULT_EVENTS, canonicalWebhookEvents, validateWebhookUrl,
} = require('./webhooks');
const { sanitizeErrorMessage } = require('./errors');
const {
  isTrustedProxyPeer, assertKeyStrength,
  parseAllowedHosts, hostHeaderVerdict, parseHostToken,
} = require('./config');
const {
  buildOpenApiDocument, DEAL_SORTS, DELIVERY_STATUSES,
} = require('./openapi');
const { buildStatement, statementCsv } = require('./statement');
const { buildDealTemplate } = require('./template');
const { buildSellerReviews } = require('./reviews');
const { buildDeliveryHistory } = require('./delivery-history');
const { buildFollowing } = require('./following');
const { buildAuditLog, auditLogCsv } = require('./audit-log');
const { buildReminders, remindersToIcs } = require('./reminders');
const { buildBids } = require('./bids');
const { buildDealTags } = require('./deal-tags');
const { buildBatchActions, BATCH_ACTIONS } = require('./batch-actions');
const { buildSellerAvailability } = require('./availability');
const { buildBuyerSpendingLimits } = require('./spending-limits');
const { buildSavedSearches } = require('./saved-searches');
const {
  buildPriceGuidance, normalizePriceGuidanceTag,
  PRICE_GUIDANCE_SCAN_LIMIT,
} = require('./price-guidance');
const {
  buildRecommendations, RECOMMENDATION_SCAN_LIMIT,
} = require('./recommendations');

const SERVICE_VERSION = '1.0.0';

const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  // `param` names the request field the error is about (a
  // query parameter, a body field, a header), or null when no
  // single field is at fault. It rides in the error body next
  // to `type` so a client can point at the offending input
  // without parsing the human message.
  constructor(status, code, message, headers = {}, param = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
    this.param = param;
  }
}

// Coarse error category for the error body's `type` field:
// stable across the finer-grained `code` values, so clients
// can branch on the class (fix the input, re-authenticate,
// back off, retry later) without enumerating every code.
function errorTypeFor(status) {
  if (status === 400) return 'validation_error';
  if (status === 401) return 'authentication_error';
  if (status === 404) return 'not_found_error';
  if (status === 405) return 'method_not_allowed_error';
  if (status === 406) return 'not_acceptable_error';
  if (status === 409) return 'conflict_error';
  if (status === 412) return 'precondition_failed_error';
  if (status === 413) return 'payload_too_large_error';
  if (status === 415) return 'unsupported_media_type_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

// Every request carries a server-generated id: a fresh UUID
// minted here, echoed as x-request-id on every response and
// included in every error body. A caller's own x-request-id is
// never adopted as ours -- two clients (or one careless proxy)
// sending the same value would make unrelated requests share
// an id in the logs, and a caller could squat on an id another
// request will be looked up by. A sane caller token is kept
// apart instead: echoed as x-client-request-id and recorded
// as client_request_id in the access log, so correlation with
// client/proxy logs still works. Anything with whitespace or
// control characters, or an unreasonable length, is dropped
// rather than reflected into headers and logs.
function clientRequestIdFor(req) {
  const provided = req.headers['x-request-id'];
  if (typeof provided === 'string' && /^[!-~]{1,128}$/.test(provided)) {
    return provided;
  }
  return null;
}

// Security headers on every response, including the earliest
// 400s (a malformed URL or percent-encoding is refused before
// routing): this is a JSON API, so nothing may frame it, sniff
// it, load subresources from it, or embed it cross-origin.
// Applied by the request listener before handle() runs, and by
// the clientError handler for requests too malformed to route.
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'none'",
  'permissions-policy':
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), ' +
    'magnetometer=(), microphone=(), payment=(), usb=()',
  'cross-origin-resource-policy': 'same-origin',
};

function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

// Route template for the metrics counters: the matched route
// shape, never the raw path, so per-address/per-id URLs cannot
// mint unbounded counter series (or leak ids into a scrape).
// Unknown paths share one series for the same reason.
function routeTemplate(pathname, segments) {
  const known = [
    '/', '/health', '/health/live', '/health/ready', '/metrics',
    '/api/openapi.json', '/api/stats', '/api/actionable',
    '/api/deals', '/api/open', '/api/price-guidance',
    '/api/activity', '/api/webhooks', '/api/dev/simulate',
  ];
  if (known.includes(pathname)) return pathname;
  if (segments[0] !== 'api') return 'unknown';
  if (segments.length === 3
    && ['deals', 'sellers', 'buyers'].includes(segments[1])) {
    return `/api/${segments[1]}/:${segments[1] === 'deals' ? 'id' : 'address'}`;
  }
  if (segments.length === 4 && segments[1] === 'users' && segments[3] === 'deals') {
    return '/api/users/:address/deals';
  }
  if (segments.length === 4 && segments[1] === 'users'
    && segments[3] === 'statement') {
    return '/api/users/:address/statement';
  }
  if (segments.length === 4 && segments[1] === 'users'
    && segments[3] === 'following') {
    return '/api/users/:address/following';
  }
  if (segments.length === 4 && segments[1] === 'users'
    && segments[3] === 'reminders') {
    return '/api/users/:address/reminders';
  }
  if (segments.length === 4 && segments[1] === 'users'
    && segments[3] === 'batch-actions') {
    return '/api/users/:address/batch-actions';
  }
  if (segments.length === 4 && segments[1] === 'users'
    && segments[3] === 'saved-searches') {
    return '/api/users/:address/saved-searches';
  }
  if (segments.length === 4 && segments[1] === 'users'
    && segments[3] === 'recommendations') {
    return '/api/users/:address/recommendations';
  }
  if (segments.length === 4 && segments[1] === 'deals'
    && segments[3] === 'template') {
    return '/api/deals/:id/template';
  }
  if (segments.length === 4 && segments[1] === 'deals'
    && segments[3] === 'delivery-history') {
    return '/api/deals/:id/delivery-history';
  }
  if (segments.length === 4 && segments[1] === 'deals'
    && segments[3] === 'audit-log') {
    return '/api/deals/:id/audit-log';
  }
  if (segments.length === 4 && segments[1] === 'deals'
    && segments[3] === 'bids') {
    return '/api/deals/:id/bids';
  }
  if (segments.length === 4 && segments[1] === 'deals'
    && segments[3] === 'tags') {
    return '/api/deals/:id/tags';
  }
  if (segments.length === 4 && segments[1] === 'sellers'
    && segments[3] === 'reviews') {
    return '/api/sellers/:address/reviews';
  }
  if (segments.length === 4 && segments[1] === 'sellers'
    && segments[3] === 'availability') {
    return '/api/sellers/:address/availability';
  }
  if (segments.length === 4 && segments[1] === 'buyers'
    && segments[3] === 'spending-limits') {
    return '/api/buyers/:address/spending-limits';
  }
  if (segments[1] === 'webhooks') {
    if (segments.length === 3) return '/api/webhooks/:id';
    if (segments.length === 4 && segments[3] === 'test') {
      return '/api/webhooks/:id/test';
    }
    if (segments.length === 4 && segments[3] === 'deliveries') {
      return '/api/webhooks/:id/deliveries';
    }
    if (segments.length === 5 && segments[3] === 'deliveries') {
      return '/api/webhooks/:id/deliveries/:delivery_id';
    }
    if (segments.length === 6 && segments[3] === 'deliveries'
      && segments[5] === 'redeliver') {
      return '/api/webhooks/:id/deliveries/:delivery_id/redeliver';
    }
  }
  return 'unknown';
}

// The path recorded in the access log: pathname only, never
// the query string (search terms and filters are caller data
// the log does not need), capped so a pathological URL cannot
// bloat a log line. JSON encoding at write time keeps control
// characters in the path from forging extra log lines.
function accessLogPath(req) {
  const raw = String(req.url || '');
  // Log the path as written, not as a URL parser would
  // rewrite it: a backslash or dot-segment spelling that is
  // refused below must not be recorded as the canonical
  // route it was trying to alias. Absolute-form logs only
  // its path, never the authority or query.
  if (raw.startsWith('/')) return raw.split(/[?#]/)[0].slice(0, 2048);
  try {
    return new URL(raw).pathname.slice(0, 2048);
  } catch {
    return raw.split(/[?#]/)[0].slice(0, 2048);
  }
}

// Methods each known route supports, for 405 responses: a known
// path with a wrong method answers 405 with an Allow header
// instead of a misleading 404, while an unknown path (including
// unknown sub-paths of known resources) stays 404. Every GET
// route also supports HEAD (same headers, no body).
function allowedMethods(pathname, segments) {
  const table = {
    '/': ['GET', 'HEAD'],
    '/health': ['GET', 'HEAD'],
    '/health/live': ['GET', 'HEAD'],
    '/health/ready': ['GET', 'HEAD'],
    '/metrics': ['GET', 'HEAD'],
    '/api/openapi.json': ['GET', 'HEAD'],
    '/api/stats': ['GET', 'HEAD'],
    '/api/actionable': ['GET', 'HEAD'],
    '/api/deals': ['GET', 'HEAD'],
    '/api/open': ['GET', 'HEAD'],
    '/api/price-guidance': ['GET', 'HEAD'],
    '/api/activity': ['GET', 'HEAD'],
    '/api/webhooks': ['GET', 'HEAD', 'POST'],
    '/api/dev/simulate': ['POST'],
  };
  if (table[pathname]) return table[pathname];
  if (segments[0] !== 'api') return null;
  if (segments.length === 3
    && ['deals', 'sellers', 'buyers'].includes(segments[1])) {
    return ['GET', 'HEAD'];
  }
  if (segments.length === 4 && segments[1] === 'users'
    && (segments[3] === 'deals' || segments[3] === 'statement'
      || segments[3] === 'following'
      || segments[3] === 'reminders'
      || segments[3] === 'batch-actions'
      || segments[3] === 'saved-searches'
      || segments[3] === 'recommendations')) {
    return ['GET', 'HEAD'];
  }
  if (segments.length === 4 && segments[1] === 'deals'
    && (segments[3] === 'template'
      || segments[3] === 'delivery-history'
      || segments[3] === 'audit-log'
      || segments[3] === 'bids'
      || segments[3] === 'tags')) {
    return ['GET', 'HEAD'];
  }
  if (segments.length === 4 && segments[1] === 'sellers'
    && (segments[3] === 'reviews'
      || segments[3] === 'availability')) {
    return ['GET', 'HEAD'];
  }
  if (segments.length === 4 && segments[1] === 'buyers'
    && segments[3] === 'spending-limits') {
    return ['GET', 'HEAD'];
  }
  if (segments[1] === 'webhooks') {
    if (segments.length === 3) return ['GET', 'HEAD', 'PATCH', 'DELETE'];
    if (segments.length === 4 && segments[3] === 'test') return ['POST'];
    if (segments.length === 4 && segments[3] === 'deliveries') return ['GET', 'HEAD'];
    if (segments.length === 5 && segments[3] === 'deliveries') return ['GET', 'HEAD'];
    if (
      segments.length === 6 &&
      segments[3] === 'deliveries' &&
      segments[5] === 'redeliver'
    ) {
      return ['POST'];
    }
  }
  return null;
}

function badRequest(message, param = null) {
  return new HttpError(400, 'bad_request', message, {}, param);
}

// Content negotiation (RFC 9110 section 12): the q-value of the
// most specific media range matching a type decides whether --
// and how strongly -- the caller accepts it. A substring test
// gets this wrong in both directions: "application/json;q=0"
// refuses JSON outright, and "text/plain, application/json;q=0.1"
// prefers text. A range carrying media-type parameters is more
// specific than the bare type, so
// "application/json;charset=utf-8;q=0, application/json;q=1"
// refuses the charset this service sends instead of being
// outvoted by the bare range's higher q; and when the same
// range is repeated, the first spelling stands -- taking the
// maximum q let a later duplicate silently override an
// explicit refusal ("application/json;q=0,
// application/json;q=1" served JSON). A charset parameter
// names the encoding the range accepts, and every
// representation here is UTF-8: a range naming another
// charset does not match it at all, in either direction --
// "application/json;charset=iso-8859-1" alone is a 406, not
// a UTF-8 body served under a charset the caller refused,
// and "application/json;charset=iso-8859-1;q=0,
// application/json;q=1" refuses a charset this service
// never sends, so the bare range still serves. Malformed ranges are
// ignored rather than refusing the request: a garbled Accept
// from a proxy must not take down an otherwise well-formed
// call, and when no valid range remains the header counts as
// absent (no preference).
// Split a header list (or one entry's parameter list) on a
// delimiter that only counts outside a quoted-string: a
// media-type parameter value may legally carry the
// delimiter itself (foo="a,b", foo="a;b"), and splitting
// naively shreds that value into phantom ranges/parameters
// -- the q=0 after it was read as belonging to a garbled
// range and dropped, so an explicit refusal was served
// anyway, and a charset spelling inside another parameter's
// quoted value was judged as the body's own charset. A
// backslash inside quotes escapes the next character
// (quoted-pair), so foo="a\"b" does not end the string.
function splitHeaderValue(value, delimiter) {
  const parts = [];
  let current = '';
  let inQuote = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (inQuote && ch === '\\' && i + 1 < value.length) {
      current += ch + value[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"') inQuote = !inQuote;
    if (ch === delimiter && !inQuote) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

// True when a piece carries a quote that never closes: the
// piece is malformed as written, and any q/charset spelled
// after the opening quote is inside the string, not a
// parameter -- the entry is skipped rather than read with
// default quality.
function hasUnterminatedQuote(value) {
  let inQuote = false;
  for (let i = 0; i < value.length; i += 1) {
    if (inQuote && value[i] === '\\') {
      i += 1;
      continue;
    }
    if (value[i] === '"') inQuote = !inQuote;
  }
  return inQuote;
}

// The value of one `name=value` parameter, where the value
// is a token or a quoted-string (unescaped). Returns null
// when the parameter is absent or its value is malformed
// (empty, unterminated, or carrying spaces unquoted), so a
// caller judging the value fails closed on the spelling
// instead of guessing at it.
function headerParamValue(params, name) {
  for (const param of params) {
    const match = param.trim().match(
      new RegExp(`^${name}\\s*=\\s*(?:"((?:\\\\.|[^"\\\\])*)"|([^";\\s]+))$`, 'i'),
    );
    if (match) {
      return match[1] !== undefined
        ? match[1].replace(/\\(.)/g, '$1')
        : match[2];
    }
    if (new RegExp(`^${name}\\s*=`, 'i').test(param.trim())) return null;
  }
  return undefined;
}

function parseQuality(params) {
  for (const param of params) {
    const match = param.trim().match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i);
    if (match) return Number(match[1]);
    if (/^q\s*=/i.test(param.trim())) return null;
  }
  return 1;
}

function mediaQuality(accept, mediaType) {
  if (typeof accept !== 'string' || accept.trim() === '') return null;
  const [type, subtype] = mediaType.split('/');
  let best = null;
  let sawValidRange = false;
  for (const range of splitHeaderValue(accept, ',')) {
    if (hasUnterminatedQuote(range)) continue;
    const [rawType, ...params] = splitHeaderValue(range, ';');
    const match = rawType.trim().toLowerCase()
      .match(/^([a-z0-9!#$&^_.+-]+|\*)\/([a-z0-9!#$&^_.+-]+|\*)$/);
    if (!match) continue;
    sawValidRange = true;
    const [, rangeType, rangeSubtype] = match;
    let specificity;
    if (rangeType === type && rangeSubtype === subtype) specificity = 2;
    else if (rangeType === type && rangeSubtype === '*') specificity = 1;
    else if (rangeType === '*' && rangeSubtype === '*') specificity = 0;
    else continue;
    const q = parseQuality(params);
    if (q === null) continue;
    // Media-type parameters (everything before the q) narrow
    // the range; accept-extensions after the q do not. A
    // charset parameter is judged by value, not just counted
    // for specificity: the representations served here are
    // UTF-8, so a range naming another charset matches none
    // of them (and a refusal of another charset refuses
    // nothing this service sends).
    let mediaParams = 0;
    const mediaParamList = [];
    for (const param of params) {
      if (/^q\s*=/i.test(param.trim())) break;
      if (param.trim() === '') continue;
      mediaParams += 1;
      mediaParamList.push(param);
    }
    // Only a top-level charset parameter names the encoding:
    // the same spelling inside another parameter's quoted
    // value (foo="a;charset=iso-8859-1") is that value's
    // text, not a charset claim. A malformed charset value
    // matches no representation this service sends.
    const charset = headerParamValue(mediaParamList, 'charset');
    const charsetName = typeof charset === 'string'
      ? charset.trim().toLowerCase()
      : null;
    const charsetMismatch = charset !== undefined
      && charsetName !== 'utf-8' && charsetName !== 'utf8';
    if (charsetMismatch) continue;
    if (!best || specificity > best.specificity
      || (specificity === best.specificity
        && mediaParams > best.mediaParams)) {
      best = { q, specificity, mediaParams };
    }
  }
  if (!sawValidRange) return null;
  return best ? best.q : 0;
}

// Accept-Encoding, same q-value rules for content codings. An
// absent header means identity only here: compression is never
// sprung on a caller that did not advertise a coding. Identity
// itself is refused only by "identity;q=0", or by "*;q=0" with
// no explicit identity entry (RFC 9110 section 12.5.3).
function encodingVerdict(acceptEncoding) {
  const verdict = { gzip: false, identityRefused: false };
  if (typeof acceptEncoding !== 'string'
    || acceptEncoding.trim() === '') return verdict;
  const qualities = new Map();
  for (const entry of splitHeaderValue(acceptEncoding, ',')) {
    if (hasUnterminatedQuote(entry)) continue;
    const [rawCoding, ...params] = splitHeaderValue(entry, ';');
    const coding = rawCoding.trim().toLowerCase();
    if (!/^[a-z0-9!#$&^_.+-]+$|^\*$/.test(coding)) continue;
    const q = parseQuality(params);
    if (q === null) continue;
    // First spelling stands, as with Accept: a repeated
    // coding must not let "gzip;q=1" override the explicit
    // "gzip;q=0" (or "identity;q=0") that preceded it.
    if (!qualities.has(coding)) qualities.set(coding, q);
  }
  const gzipQ = qualities.get('gzip') ?? qualities.get('*') ?? 0;
  verdict.gzip = gzipQ > 0;
  verdict.identityRefused = qualities.has('identity')
    ? qualities.get('identity') === 0
    : qualities.get('*') === 0;
  return verdict;
}

function notAcceptable(message, param) {
  return new HttpError(406, 'not_acceptable', message, {}, param);
}

// Percent-encoded unreserved characters are the same path
// (/api/%64eals/0 is /api/deals/0); reserved encodings such as
// %2F are not separators and stay encoded here, to be decoded
// inside their segment by the router. Trailing slashes do not
// name a different resource either.
function normalizePathname(pathname) {
  return pathname
    .replace(/%([0-9a-fA-F]{2})/g, (match, hex) => {
      const ch = String.fromCharCode(Number.parseInt(hex, 16));
      return /[A-Za-z0-9\-._~]/.test(ch) ? ch : match;
    })
    .replace(/\/+$/, '') || '/';
}

// Request-target parsing (RFC 9112 section 3.2), done by hand
// instead of through `new URL(target, base)`: the URL parser
// is a browser address bar, not an origin server. It treats
// "//evil.example/api/stats" as an authority, rewrites
// backslashes to slashes, resolves dot segments away
// ("/x/../api/webhooks" and "/api/%2e/webhooks" both became
// the webhook route), drops fragments, and happily routes
// "ftp://127.0.0.1/api/stats" -- every one a spelling a
// front proxy's path ACL (the PROXY_AUTHENTICATED shape,
// where the proxy restricts /api/webhooks* itself) may judge
// differently from this router. Only the three forms an
// origin server may receive are accepted, each judged as
// written:
//   - origin-form "/path?query": no fragment, no backslash,
//     no empty segment (one trailing slash aside, which the
//     router has always accepted), no dot segment in raw or
//     %2e spelling;
//   - absolute-form "http(s)://authority/path?query", as a
//     forward proxy sends it: the authority must name the
//     same host as the Host header (already allowlisted by
//     the caller), with no userinfo -- an authority naming
//     some other host is refused, never silently routed
//     under the Host that happened to accompany it;
//   - asterisk-form "*", OPTIONS only (server-wide OPTIONS).
// Percent-encoded unreserved characters still decode inside
// their segment, as before; only the aliasing spellings
// above are refused, with a 400 naming no field.
function validateRawPath(rawPath) {
  if (rawPath === '/') return;
  if (rawPath.includes('\\') || rawPath.includes('#')) {
    throw badRequest('malformed request URL');
  }
  const segments = rawPath.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === '') {
      // One trailing slash is the same resource; an empty
      // segment anywhere else (including a second trailing
      // slash) is a different spelling of the path.
      if (i === segments.length - 1 && segments.length > 2) continue;
      throw badRequest('malformed request URL');
    }
    if (segment.replace(/%2e/gi, '.') === '.'
        || segment.replace(/%2e/gi, '.') === '..') {
      throw badRequest('malformed request URL');
    }
  }
}

function parseRequestTarget(req) {
  const raw = String(req.url || '');
  if (raw === '*') return { asterisk: true, pathname: '*', searchParams: new URLSearchParams() };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw badRequest('malformed request URL');
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:')
        || url.username || url.password || url.hash
        || raw.includes('#')) {
      // raw.includes('#') also catches the empty fragment
      // (".../api/stats#"), whose url.hash is '' -- a
      // fragment spelling the parser would otherwise drop
      // silently, exactly what the origin-form refusal
      // below exists to prevent.
      throw badRequest('malformed request URL');
    }
    // The path as written, before the URL parser resolves
    // dot segments and backslashes in it. The authority
    // runs to the first '/', '?' or '#': searching for the
    // first '/' alone found one inside the query when the
    // target carried no path ("http://host?x=/health/live"
    // routed as /health/live, a route the written target
    // never named and a front proxy's path ACL never saw).
    // An '@' in that span is userinfo even when it is empty
    // ("http://@host/...", which the URL parser normalises
    // away), and a backslash there is the parser's alias
    // for the path separator, not part of a host name.
    const authorityEnd = raw.indexOf('://');
    if (authorityEnd === -1) throw badRequest('malformed request URL');
    const rest = raw.slice(authorityEnd + 3);
    const authoritySpan = rest.split(/[/?#]/)[0];
    if (authoritySpan.includes('@') || authoritySpan.includes('\\')) {
      throw badRequest('malformed request URL');
    }
    const remainder = rest.slice(authoritySpan.length);
    const rawPath = remainder.startsWith('/')
      ? remainder.split('?')[0]
      : '/';
    validateRawPath(rawPath);
    const authority = parseHostToken(url.host);
    const host = parseHostToken(req.headers.host);
    if (!authority || !host || authority.name !== host.name
        || (authority.port !== null && host.port !== null
          && authority.port !== host.port)) {
      throw badRequest(
        'request-target authority does not match the Host header',
        'host',
      );
    }
    return {
      asterisk: false,
      pathname: normalizePathname(rawPath),
      searchParams: url.searchParams,
    };
  }
  if (!raw.startsWith('/') || raw.includes('#')) {
    // A fragment anywhere in the target, not only in the
    // path: "/api/deals?q=foo#bar" searched for the literal
    // "foo#bar" instead of refusing the spelling every
    // other fragment gets, because validateRawPath only
    // ever saw the part before the '?'.
    throw badRequest('malformed request URL');
  }
  const queryStart = raw.indexOf('?');
  const rawPath = queryStart === -1 ? raw : raw.slice(0, queryStart);
  validateRawPath(rawPath);
  return {
    asterisk: false,
    pathname: normalizePathname(rawPath),
    searchParams: new URLSearchParams(
      queryStart === -1 ? '' : raw.slice(queryStart + 1),
    ),
  };
}

// Best-effort path for choosing the rate-limit bucket before
// the target is validated: a probe path draws from the
// health bucket even in a spelling the strict parser then
// refuses (dot segments, absolute-form), so a flood of those
// cannot spend the API bucket instead. Canonicalisation
// here decides metering only, never routing.
function bucketPathname(rawTarget) {
  const raw = String(rawTarget || '');
  let path = raw.split(/[?#]/)[0];
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      path = new URL(raw).pathname;
    } catch {
      path = '/';
    }
  }
  const segments = normalizePathname(path.replace(/\\/g, '/'))
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const kept = [];
  for (const segment of segments) {
    if (segment === '..') kept.pop();
    else kept.push(segment);
  }
  return `/${kept.join('/')}`;
}

// Strict query whitelist, mirroring the POST body whitelist: a
// typo like "stats=OPEN" or "limt=10" must fail loudly instead
// of silently serving the unfiltered default page the caller
// did not ask for. A repeated parameter is rejected for the
// same reason -- only the first value would be read, so the
// second spelling of the caller's intent would be dropped
// without a word.
function requireKnownQuery(searchParams, allowed, { allowEmpty = [] } = {}) {
  const seen = new Set();
  for (const name of searchParams.keys()) {
    if (seen.has(name)) {
      throw badRequest(`duplicate query parameter "${name}"`, name);
    }
    seen.add(name);
    // An empty (or whitespace-only) value is not the default:
    // "?limit=" or "?state=" is a caller bug -- a template
    // that failed to fill in -- and silently serving the
    // unfiltered default page hides it exactly like a typo'd
    // parameter name would. The one named exception is a
    // parameter whose empty value is itself documented
    // (price-guidance's tag: empty is the whole board, the
    // spelling its own endpoint listing and OpenAPI pattern
    // promise); every other empty value keeps the refusal.
    if (searchParams.get(name).trim() === ''
        && !allowEmpty.includes(name)) {
      throw badRequest(`query parameter "${name}" must not be empty`, name);
    }
    if (!allowed.includes(name)) {
      throw badRequest(
        allowed.length
          ? `unknown query parameter "${name}"; ` +
            `allowed parameters: ${allowed.join(', ')}`
          : `unknown query parameter "${name}"; ` +
            'this route takes no query parameters',
        name,
      );
    }
  }
}

// limit/offset paging, plus the opaque keyset `cursor` on the
// lists that support it (deals, activity, webhooks,
// deliveries): pass
// the previous page's next_cursor back unchanged to continue
// strictly after its last row. Cursor and offset name two
// different positions, so sending both is a caller bug, not
// a precedence rule to guess at. The cursor string itself is
// validated by the store, which knows the filter set it was
// issued under; here only the combination is checked.
// Offset paging scans and discards every skipped row, so an
// unbounded offset is a cheap way to make the store walk the
// whole table per request. Past this cap the answer is a 400
// pointing at cursor paging, which stays O(page) at any depth
// on the lists that support it.
const MAX_OFFSET = 10000;

function parsePagination(searchParams, defaultLimit = 50, maxLimit = 200) {
  const rawLimit = searchParams.get('limit');
  const rawOffset = searchParams.get('offset');
  const cursor = searchParams.get('cursor');
  let limit = defaultLimit;
  let offset = 0;
  // Strict decimal digits only: Number() would also accept "1e2",
  // "0x10", " 5" and "" (as 0), none of which a client meant.
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) {
      throw badRequest('limit must be a positive integer', 'limit');
    }
    limit = Number(rawLimit);
    if (limit < 1) throw badRequest('limit must be a positive integer', 'limit');
    limit = Math.min(limit, maxLimit);
  }
  if (rawOffset !== null && rawOffset !== '') {
    if (!/^\d+$/.test(rawOffset)) {
      throw badRequest('offset must be a non-negative integer', 'offset');
    }
    offset = Number(rawOffset);
    if (offset > MAX_OFFSET) {
      throw badRequest(`offset must be at most ${MAX_OFFSET}`, 'offset');
    }
    if (!Number.isSafeInteger(offset)) {
      throw badRequest('offset must be a non-negative integer', 'offset');
    }
  }
  if (cursor !== null && offset > 0) {
    throw badRequest(
      'cursor and offset cannot be combined; page with one or the other',
      'cursor',
    );
  }
  return { limit, offset, cursor: cursor === null ? undefined : cursor };
}

// A store list call that can refuse its inputs: translate
// those refusals into the route's 400 shape instead of
// letting them surface as a 500 -- a bad cursor (param
// "cursor") and a q over the distinct-word cap the store
// enforces (param "q"; the cap lives with the search itself
// in db.js, so the two cannot drift apart).
function listPage(fn) {
  try {
    return fn();
  } catch (error) {
    if (error && error.code === 'INVALID_CURSOR') {
      throw badRequest(error.message, 'cursor');
    }
    if (error && error.code === 'Q_TOO_MANY_WORDS') {
      throw badRequest(error.message, 'q');
    }
    throw error;
  }
}

const DISCOVERY_PARAMS = [
  'q', 'tag', 'min_amount_wei', 'max_amount_wei',
  'deadline_before', 'sort',
];

// Marketplace discovery filters shared by /api/deals and /api/open:
// keyword search over public deal text, exact wei amount bounds,
// an upcoming-deadline cutoff, and ordering. Strict spellings only,
// mirroring parsePagination.
function parseDiscovery(searchParams) {
  const filters = {};
  const q = searchParams.get('q');
  if (q !== null && q.trim() !== '') {
    // The cap judges the search as trimmed, the form the
    // store matches and fingerprints: padding around the
    // words names the same search, so it must not spend
    // the budget the words themselves are held to.
    const trimmed = q.trim();
    if (trimmed.length > 200) {
      throw badRequest('q must be at most 200 characters', 'q');
    }
    filters.q = trimmed;
  }
  for (const [param, field] of [
    ['min_amount_wei', 'minAmountWei'],
    ['max_amount_wei', 'maxAmountWei'],
  ]) {
    const raw = searchParams.get(param);
    if (raw !== null && raw !== '') {
      // Likewise the 78-digit cap judges the amount, not
      // its zero padding: the store canonicalises the bound
      // before comparing and fingerprinting, so a padded
      // spelling of a small bound is that bound, while a
      // canonical spelling past uint256 width still refuses.
      const canonical = /^\d+$/.test(raw)
        ? raw.replace(/^0+(?=\d)/, '')
        : null;
      if (canonical === null || canonical.length > 78) {
        throw badRequest(`${param} must be a non-negative integer wei amount`, param);
      }
      filters[field] = canonical;
    }
  }
  if (
    filters.minAmountWei !== undefined &&
    filters.maxAmountWei !== undefined &&
    (filters.minAmountWei.length > filters.maxAmountWei.length ||
      (filters.minAmountWei.length === filters.maxAmountWei.length &&
        filters.minAmountWei > filters.maxAmountWei))
  ) {
    throw badRequest('min_amount_wei must not exceed max_amount_wei', 'min_amount_wei');
  }
  const deadline = searchParams.get('deadline_before');
  if (deadline !== null && deadline !== '') {
    if (!/^\d+$/.test(deadline) || !Number.isSafeInteger(Number(deadline))) {
      throw badRequest('deadline_before must be a Unix timestamp in seconds', 'deadline_before');
    }
    filters.deadlineBefore = Number(deadline);
  }
  const tag = searchParams.get('tag');
  if (tag !== null && tag.trim() !== '') {
    // One canonical category spelling (interface 17): a
    // malformed tag is a 400 naming the rule, not an empty
    // page a caller reads as "no such category".
    const normalized = tag.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$/
      .test(normalized)) {
      throw badRequest(
        'tag must be 2-24 characters of lowercase letters, '
          + 'digits and single inner hyphens',
        'tag',
      );
    }
    filters.tag = normalized;
  }
  const sort = searchParams.get('sort');
  if (sort !== null && sort !== '') {
    if (!DEAL_SORTS.includes(sort)) {
      throw badRequest(`sort must be one of ${DEAL_SORTS.join(', ')}`, 'sort');
    }
    filters.sort = sort;
  }
  return filters;
}

function parseIdSegment(segment, field, param = field) {
  if (!/^\d+$/.test(segment) || !Number.isSafeInteger(Number(segment))) {
    throw badRequest(`${field} must be a non-negative integer`, param);
  }
  return Number(segment);
}

function requireAddress(value, field = 'address') {
  if (!isAddress(value)) {
    throw badRequest(`${field} must be a 0x-prefixed 40-hex-character address`, field);
  }
  // Trim before use: isAddress tolerates surrounding space, and
  // an untrimmed value would be stored/filtered verbatim and
  // silently match nothing (a webhook address filter that
  // never fires, a buyer filter that returns an empty page).
  return value.trim().toLowerCase();
}

// How many times one header name was sent, judged on the
// raw header lines: Node's parsed headers silently drop
// every duplicate of a singleton name it knows
// (authorization, content-type, ...), keeping the first, and
// comma-join the rest (x-api-key), so req.headers alone
// cannot tell "sent once" from "sent twice, second copy
// discarded" -- the ambiguous-credential / ambiguous-media
// -type shape a proxy appending its own header produces.
function headerCount(req, name) {
  const raw = req && Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  let count = 0;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === name) count += 1;
  }
  return count;
}

// The media type must be JSON, and a charset parameter, when
// present, must name UTF-8: that is the only encoding the
// body is decoded as (RFC 8259 section 8.1), so honouring
// "charset=iso-8859-1" in name while decoding as UTF-8
// would silently rewrite any non-ASCII byte in a URL or
// secret to a replacement character and store a value the
// caller never sent. A repeated charset is ambiguous the
// same way a repeated query parameter is. Other parameters
// are ignored, as media-type parameters a recipient does
// not recognise must be.
function requireJsonContentType(req) {
  // Two Content-Type lines name two media types for one
  // body; Node keeps the first and drops the second, so
  // "application/json" followed by "text/plain" was read
  // as JSON the second line disowned. Refuse the ambiguity
  // like a repeated charset below.
  if (headerCount(req, 'content-type') > 1) {
    throw new HttpError(
      415,
      'unsupported_media_type',
      'content-type must be sent once',
      {},
      'content-type',
    );
  }
  // Parameters split outside quoted-strings only: a charset
  // spelling inside another parameter's quoted value
  // (foo="a;charset=iso-8859-1") is that value's text, and
  // judging it as the body's charset refused a UTF-8 body
  // the caller labelled correctly.
  const parts = splitHeaderValue(
    String(req.headers['content-type'] || ''), ';',
  );
  const contentType = parts[0].trim().toLowerCase();
  // A media type, not a suffix: "application/+json" and a
  // bare "+json" end with the suffix but name no subtype a
  // recipient could have registered, and accepting them
  // would bless a header no HTTP library meant to send.
  // A structured-syntax suffix needs a token before it
  // (application/vnd.example+json).
  if (contentType !== 'application/json'
      && !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9][a-z0-9!#$&^_.-]*\+json$/
        .test(contentType)) {
    throw new HttpError(
      415,
      'unsupported_media_type',
      'content-type must be application/json',
      {},
      'content-type',
    );
  }
  const charsetParams = parts.slice(1)
    .filter((part) => /^charset\s*=/i.test(part.trim()));
  if (charsetParams.length > 1) {
    throw new HttpError(
      415,
      'unsupported_media_type',
      'content-type must name at most one charset',
      {},
      'content-type',
    );
  }
  // A malformed charset value (unterminated quote, spaces
  // unquoted) names no encoding this service decodes as,
  // so it lands in the same refusal as a non-UTF-8 name.
  const charsetValue = headerParamValue(parts.slice(1), 'charset');
  const charset = charsetValue === undefined
    ? null
    : (typeof charsetValue === 'string'
      ? charsetValue.trim().toLowerCase()
      : '');
  if (charset !== null && charset !== 'utf-8' && charset !== 'utf8') {
    throw new HttpError(
      415,
      'unsupported_media_type',
      'content-type charset must be utf-8',
      {},
      'content-type',
    );
  }
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      // The rest of the body is never read, so this connection
      // cannot be reused: leftover body bytes would be parsed
      // as the next request on a keep-alive socket. Say so,
      // and let the socket close after the response.
      throw new HttpError(
        413,
        'payload_too_large',
        'request body is too large',
        { connection: 'close' },
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Top-level field names as written, in order. JSON.parse keeps
// only the last of a repeated key, so {"url": a, "url": b} would
// silently act on b while a log, proxy or reviewer reading the
// same bytes sees a -- the duplicate-query-parameter rule applied
// to bodies. Only the top level is scanned: every body this API
// accepts is a flat object, and a repeated key inside a nested
// value is rejected with that value's own validation anyway.
// The input is already known-valid JSON (parseJsonObject parses
// first), so the scanner only tracks strings and nesting depth.
function topLevelJsonKeys(text) {
  const keys = [];
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') j += 1;
        j += 1;
      }
      if (depth === 1) {
        let k = j + 1;
        while (k < text.length && /\s/.test(text[k])) k += 1;
        if (text[k] === ':') {
          // Decode escapes the way JSON.parse did, so a key
          // spelled with a unicode escape still collides with
          // its plain spelling.
          keys.push(JSON.parse(text.slice(i, j + 1)));
        }
      }
      i = j;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
    }
  }
  return keys;
}

function parseJsonObject(raw) {
  // Fatal UTF-8 decoding, not Buffer's replacement-character
  // default: bytes that are not UTF-8 in a string value
  // would otherwise be stored as U+FFFD -- a secret or URL
  // silently different from the one sent -- instead of the
  // 400 the caller can act on. ignoreBOM keeps a byte-order
  // mark in the text, where JSON.parse refuses it as before.
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(raw);
  } catch {
    throw badRequest('request body must be UTF-8 encoded JSON', 'content-type');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
  } catch {
    throw badRequest('request body must be a JSON object');
  }
  const seen = new Set();
  for (const key of topLevelJsonKeys(text)) {
    if (seen.has(key)) {
      throw badRequest(`duplicate field "${key}" in request body`, key);
    }
    seen.add(key);
  }
  return parsed;
}

// Request content codings: agents and HTTP libraries commonly
// gzip a JSON body, and answering that with "must be a JSON
// object" (the compressed bytes are not JSON) sends the caller
// debugging in the wrong place. gzip/deflate/br are decoded,
// identity passes through, and anything else is a 415 naming
// the header instead of a misleading parse failure. Codings
// apply in the order listed, so they are removed in reverse.
// At most two coded layers are removed: no real client stacks
// more, and each extra layer is another full decompression
// pass over attacker-chosen bytes for no benefit -- the
// decoded-size cap below bounds the output, not the number
// of passes spent producing it. Identity is not a layer (it
// decodes nothing), so it does not count against the cap.
// The 64 KiB cap binds the decoded body, not just the wire
// bytes: a small compressed payload must not expand past the
// limit every other body is held to, so decoding itself is
// capped (maxOutputLength) rather than measured afterwards.
const MAX_CONTENT_CODINGS = 2;

function decodeRequestBody(req, raw) {
  const header = req.headers['content-encoding'];
  if (header === undefined) return raw;
  const codings = String(header).split(',')
    .map((coding) => coding.trim().toLowerCase());
  if (codings.some((coding) => coding === '')) {
    throw new HttpError(
      415,
      'unsupported_media_type',
      'content-encoding must name identity, gzip, deflate or br',
      {},
      'content-encoding',
    );
  }
  // Refused before any decoding runs, so an over-stacked
  // header costs no decompression work at all.
  if (codings.filter((coding) => coding !== 'identity').length
      > MAX_CONTENT_CODINGS) {
    throw new HttpError(
      415,
      'unsupported_media_type',
      `content-encoding names more than ${MAX_CONTENT_CODINGS} ` +
        'codings; send the body with at most ' +
        `${MAX_CONTENT_CODINGS} content codings applied`,
      {},
      'content-encoding',
    );
  }
  let body = raw;
  for (const coding of [...codings].reverse()) {
    if (coding === 'identity') continue;
    const decoders = {
      gzip: (bytes) => zlib.gunzipSync(bytes, {
        maxOutputLength: MAX_BODY_BYTES + 1,
      }),
      'x-gzip': (bytes) => zlib.gunzipSync(bytes, {
        maxOutputLength: MAX_BODY_BYTES + 1,
      }),
      // "deflate" names the zlib wrapper in RFC 9110, but raw
      // DEFLATE streams are widespread in the wild; accept both.
      deflate: (bytes) => {
        try {
          return zlib.inflateSync(bytes, {
            maxOutputLength: MAX_BODY_BYTES + 1,
          });
        } catch (error) {
          if (error && error.code === 'ERR_BUFFER_TOO_LARGE') throw error;
          return zlib.inflateRawSync(bytes, {
            maxOutputLength: MAX_BODY_BYTES + 1,
          });
        }
      },
      br: (bytes) => zlib.brotliDecompressSync(bytes, {
        maxOutputLength: MAX_BODY_BYTES + 1,
      }),
    };
    const decode = decoders[coding];
    if (!decode) {
      throw new HttpError(
        415,
        'unsupported_media_type',
        `unsupported content-encoding "${coding}"; ` +
          'use identity, gzip, deflate or br',
        {},
        'content-encoding',
      );
    }
    try {
      body = decode(body);
    } catch (error) {
      if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new HttpError(
          413,
          'payload_too_large',
          'request body is too large',
          {},
          'content-encoding',
        );
      }
      throw badRequest(
        `request body is not valid ${coding} data`,
        'content-encoding',
      );
    }
    if (body.length > MAX_BODY_BYTES) {
      throw new HttpError(
        413,
        'payload_too_large',
        'request body is too large',
        {},
        'content-encoding',
      );
    }
  }
  return body;
}

async function readJsonBody(req) {
  // JSON endpoints only: a form-encoded or text body is a client
  // bug (or a CSRF attempt against a browser-held API key), and
  // parsing it as JSON anyway would hide both.
  requireJsonContentType(req);
  const raw = decodeRequestBody(req, await readRawBody(req));
  if (raw.length === 0) return {};
  return parseJsonObject(raw);
}

// POST routes whose body is optional (test ping, redeliver): an
// absent body is fine, a present one is held to the same JSON
// rules as every other route. Presence is decided by the bytes
// actually sent, not by headers: a body sent with no
// Content-Type (or chunked, with no Content-Length to consult)
// must not be silently ignored while the route acts as if the
// caller sent nothing.
async function readOptionalJsonBody(req) {
  const raw = await readRawBody(req);
  // Identity is not a coding layer (decodeRequestBody
  // removes none for it), however many times it is listed
  // -- a proxy appending its own identity line arrives
  // comma-joined as "identity, identity" -- so an absent
  // body under identity alone is the absent body, with no
  // Content-Type to demand for bytes that never arrived.
  // Any real coding on an empty body still falls through
  // to the decoder, which refuses the truncated stream.
  const codingHeader = String(req.headers['content-encoding'] || '')
    .trim().toLowerCase();
  const codings = codingHeader === ''
    ? []
    : codingHeader.split(',').map((coding) => coding.trim());
  if (raw.length === 0
      && codings.every((coding) => coding === 'identity')) {
    return {};
  }
  requireJsonContentType(req);
  // A coded body that decodes to nothing (gzip of an empty
  // object-less payload) is the absent body, same as no bytes.
  const decoded = decodeRequestBody(req, raw);
  if (decoded.length === 0) return {};
  return parseJsonObject(decoded);
}

function publicWebhook(webhook) {
  // The secret is returned once, at registration time, and never
  // listed again.
  return {
    id: webhook.id,
    url: webhook.url,
    events: webhook.events,
    address: webhook.address,
    active: webhook.active,
    created_at: webhook.created_at,
  };
}

// Strong ETag over the exact response body, the same value
// sendJson issues on conditional reads.
function etagForBody(body) {
  return `"${crypto.createHash('sha256').update(body).digest('hex')}"`;
}

// The gzip representation of the same body is a different
// representation, so it carries a different strong validator --
// derived from the identity validator, so a 304 verdict needs
// no compression pass. Same 64-hex shape as the identity tag.
function gzipEtagForBody(body) {
  const digest = crypto.createHash('sha256')
    .update(`${etagForBody(body)}:gzip`).digest('hex');
  return `"${digest}"`;
}

// Optimistic concurrency for subscription writes: a caller that
// read the subscription (and holds its ETag) sends If-Match on
// PATCH/DELETE, and the write only lands if the row still
// matches that read -- two operators (or one operator and a
// retry of an older edit) cannot silently overwrite each
// other's change. Comparison is strong (RFC 9110): a weak
// W/-prefixed tag never matches, `*` matches any current row,
// and a syntactically invalid header is a 400 naming the header
// instead of a precondition that can never pass. Checked inside
// the write transaction against the fresh row, so the verdict
// and the write cannot be split by a concurrent update.
function parseEtagHeader(header, name) {
  // RFC 9110 section 8.8.3: "*" alone, or a list of entity
  // tags. The opaque tag may itself contain a comma (etagc
  // is %x21 / %x23-7E / obs-text), so splitting the header on
  // commas first -- the obvious implementation -- shreds a
  // legal tag like "a,b" into two malformed halves and 400s
  // a precondition a client copied verbatim from another
  // service's ETag list. Scan tag by tag instead, honouring
  // the quotes; "*" mixed into a list is not the grammar
  // either and is refused rather than read as a wildcard.
  const text = String(header);
  const malformed = () => badRequest(
    `${name} must be an ETag from a previous GET, or *`,
    name,
  );
  const candidates = [];
  let i = 0;
  const skipSpace = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  };
  skipSpace();
  if (text[i] === '*') {
    i += 1;
    skipSpace();
    if (i !== text.length) throw malformed();
    return ['*'];
  }
  for (;;) {
    skipSpace();
    let tag = '';
    if (text.startsWith('W/', i)) {
      tag = 'W/';
      i += 2;
    }
    if (text[i] !== '"') throw malformed();
    const start = i;
    i += 1;
    while (i < text.length && text[i] !== '"') {
      const code = text.charCodeAt(i);
      const etagc = code === 0x21
        || (code >= 0x23 && code <= 0x7e)
        || code >= 0x80;
      if (!etagc) throw malformed();
      i += 1;
    }
    if (i >= text.length) throw malformed();
    i += 1; // closing quote
    candidates.push(tag + text.slice(start, i));
    skipSpace();
    if (i >= text.length) break;
    if (text[i] !== ',') throw malformed();
    i += 1;
    // A trailing comma names an empty list entry, not a tag.
    skipSpace();
    if (i >= text.length) throw malformed();
  }
  return candidates;
}

// A caller that read the subscription through a gzip response
// holds the gzip variant of the same validator; both name the
// row it read, so both satisfy (or trip) a write precondition.
function webhookEtags(webhook) {
  const body = JSON.stringify(publicWebhook(webhook));
  return [etagForBody(body), gzipEtagForBody(body)];
}

function requireIfMatch(req, webhook) {
  const header = req.headers['if-match'];
  if (header === undefined) return;
  const candidates = parseEtagHeader(header, 'if-match');
  const current = webhookEtags(webhook);
  if (!candidates.some(
    (tag) => tag === '*' || current.includes(tag),
  )) {
    throw new HttpError(
      412,
      'precondition_failed',
      'if-match does not match the current subscription; ' +
        're-read it and retry',
      // The current validator rides the refusal, as on a
      // conditional read, so the caller can see the version
      // it lost to without guessing.
      { etag: current[0] },
      'if-match',
    );
  }
}

// The mirror precondition (RFC 9110 section 13.1.2): on a
// state-changing request If-None-Match forbids the write when
// the current representation matches -- `*` means "only if it
// does not exist", a listed tag means "only if it has moved on
// from the version I hold". Comparison is weak, as on reads.
// Without it a client holding a validator had no way to say
// "apply this only if someone else already changed it" (the
// create-if-absent / claim-once shape) and had to race a GET
// against the write. Evaluated after If-Match, inside the same
// write transaction, against the same fresh row.
function requireIfNoneMatch(req, webhook) {
  const header = req.headers['if-none-match'];
  if (header === undefined) return;
  const candidates = parseEtagHeader(header, 'if-none-match');
  const current = webhookEtags(webhook);
  if (candidates.some(
    (tag) => tag === '*' || current.includes(tag.replace(/^W\//, '')),
  )) {
    throw new HttpError(
      412,
      'precondition_failed',
      'if-none-match matches the current subscription; ' +
        'the write was not applied',
      { etag: current[0] },
      'if-none-match',
    );
  }
}

// Syntax-only precondition check for the subscription
// writes that queue work (test ping, redeliver): they honour
// the same If-Match / If-None-Match guard as PATCH/DELETE --
// a caller holding the subscription's ETag can say "only if
// it is still the version I read" before a delivery is
// queued against a url/secret someone else just rotated --
// and a malformed header is a 400 naming it, never a guard
// silently dropped. Syntax is judged before the route's
// other refusals (disabled, in-flight); the match itself is
// judged against the fresh row at queue time, inside
// produce, so an idempotent replay still answers from the
// stored response instead of re-judging the precondition.
function checkPreconditionSyntax(req) {
  if (req.headers['if-match'] !== undefined) {
    parseEtagHeader(req.headers['if-match'], 'if-match');
  }
  if (req.headers['if-none-match'] !== undefined) {
    parseEtagHeader(req.headers['if-none-match'], 'if-none-match');
  }
}

// The two writes with no current representation to judge a
// precondition against -- registering a subscription (the
// resource does not exist yet; the collection's validator is
// a paginated list's, not a nameable version) and the mock
// simulate trigger. A precondition header there was silently
// dropped, malformed or not: a caller who sent If-Match
// believing the create was guarded got an unguarded 201, the
// exact silent-guard-drop the subscription writes refuse.
// Say so with a 400 naming the header instead, so the caller
// learns the guard does not exist here rather than assuming
// it held. (OPTIONS and /metrics keep the RFC reading: no
// representation is served, so no precondition is judged.)
function refusePreconditions(req, routeLabel) {
  for (const name of ['if-match', 'if-none-match']) {
    if (req.headers[name] !== undefined) {
      throw badRequest(
        `${name} is not supported on ${routeLabel}; ` +
          'preconditions guard reads and subscription writes ' +
          '(PATCH, DELETE, test ping, redeliver)',
        name,
      );
    }
  }
}

// The date preconditions (RFC 9110 sections 13.1.3/13.1.4)
// judge a representation by its Last-Modified time, and
// this service issues no such validator -- the ETag is the
// one validator, on reads and subscription writes alike.
// Silently dropping an If-Modified-Since /
// If-Unmodified-Since header left the caller believing a
// guard held that never ran: a PATCH carrying
// If-Unmodified-Since at the epoch landed anyway, the exact
// silent-guard-drop refusePreconditions above refuses for
// the ETag spellings on the routes that cannot judge them.
// Refuse the date spellings everywhere a route answers
// (OPTIONS and /metrics keep the non-conditional reading
// the ETag preconditions already get there), naming the
// header and the validator that does exist.
function refuseDatePreconditions(req) {
  for (const name of ['if-modified-since', 'if-unmodified-since']) {
    if (req.headers[name] !== undefined) {
      throw badRequest(
        `${name} is not supported; this service issues no ` +
          'Last-Modified validator -- guard with If-Match / ' +
          'If-None-Match against the ETag from a previous GET',
        name,
      );
    }
  }
}

// Subscription field validation, shared by registration and
// PATCH so an update cannot smuggle in a shape registration
// would have refused. Each returns undefined when the field is
// absent (PATCH leaves it alone; registration applies its
// default), except the address filter, where null or a
// blank string is the explicit "no filter" value both
// routes accept.
function parseWebhookEvents(body) {
  if (body.events === undefined) return undefined;
  if (!Array.isArray(body.events) || body.events.length === 0
      || body.events.length > KNOWN_EVENTS.length + 1) {
    throw badRequest(
      `events must be a non-empty array of at most ${KNOWN_EVENTS.length + 1} entries`,
      'events',
    );
  }
  for (const event of body.events) {
    if (event !== '*' && !KNOWN_EVENTS.includes(event)) {
      throw badRequest(
        `unknown event "${event}"; known events: ${KNOWN_EVENTS.join(', ')}, *`,
        'events',
      );
    }
  }
  return canonicalWebhookEvents(body.events);
}

function parseWebhookAddress(body) {
  if (body.address === undefined) return undefined;
  // A blank filter is the no-filter a stored blank row
  // already reads as, and the spelling the idempotency
  // hash canonicalises to null: '' cleared the filter
  // while '   ' refused as a malformed address, so the
  // same write landed or 400ed on its padding alone.
  if (body.address === null
      || (typeof body.address === 'string'
        && body.address.trim() === '')) {
    return null;
  }
  const address = requireAddress(body.address);
  if (address === ZERO_ADDRESS) {
    // The zero address is the unassigned-seller placeholder;
    // a subscription filtered on it would match listings it
    // has no relation to.
    throw badRequest('address must not be the zero address', 'address');
  }
  return address;
}

function parseWebhookSecret(body) {
  if (body.secret === undefined) return undefined;
  if (typeof body.secret !== 'string' || body.secret.length < 16 || body.secret.length > 256) {
    throw badRequest('secret must be a string of 16 to 256 characters', 'secret');
  }
  // A caller-supplied signing secret is held to the same
  // strength bar as an API key: a guessable secret
  // ("aaaaaaaaaaaaaaaa") lets anyone forge a delivery the
  // receiver will trust, which is worse than no signature.
  // Omitting the secret gets a generated one instead.
  try {
    assertKeyStrength(body.secret, 'secret', 'secret');
  } catch (error) {
    throw badRequest(error.message, 'secret');
  }
  return body.secret;
}

// Per-client token bucket: a burst up to capacity, then a steady
// refill. Buckets are keyed by remote address; X-Forwarded-For is
// honoured only with TRUST_PROXY=1, since any client can forge it
// when the service is directly exposed.
class TokenBucketLimiter {
  // maxBuckets is a hard cap on the map, not a prune trigger:
  // pruning only frees buckets that have refilled to full (a
  // full bucket is indistinguishable from a fresh one, so
  // dropping it changes nothing), and when the map is still
  // full, new keys share a single overflow bucket instead of
  // being inserted. Rotating source addresses therefore cannot
  // grow memory, cannot flush an existing client's bucket to
  // reset its limit, and cannot mint a fresh allowance per
  // address once the cap is reached -- overflow clients are
  // throttled together until slots free up.
  constructor(capacity, refillPerSecond, maxBuckets = 10000) {
    this.capacity = Math.max(1, capacity);
    this.refillPerSecond = Math.max(0.001, refillPerSecond);
    this.maxBuckets = Math.max(1, maxBuckets);
    this.buckets = new Map();
    this.overflow = null;
    this._pruneIterator = null;
  }

  take(key, nowMs = Date.now()) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) this._prune(nowMs);
      if (this.buckets.size >= this.maxBuckets) {
        if (!this.overflow) {
          this.overflow = { tokens: this.capacity, updatedAt: nowMs };
        }
        bucket = this.overflow;
      } else {
        bucket = { tokens: this.capacity, updatedAt: nowMs };
        this.buckets.set(key, bucket);
      }
    }
    const elapsed = Math.max(0, nowMs - bucket.updatedAt) / 1000;
    bucket.tokens = Math.min(
      this.capacity,
      bucket.tokens + elapsed * this.refillPerSecond,
    );
    bucket.updatedAt = nowMs;
    const ok = bucket.tokens >= 1;
    if (ok) bucket.tokens -= 1;
    // The verdict carries the x-ratelimit-* values for a 429:
    // the bucket capacity, whole tokens remaining, and the
    // epoch second at which the bucket will have refilled to
    // full (the token-bucket analogue of a window reset;
    // Retry-After stays the sooner "one token" time).
    const secondsToFull = Math.ceil(
      Math.max(0, this.capacity - bucket.tokens) / this.refillPerSecond,
    );
    return {
      ok,
      retryAfterSeconds: ok
        ? 0
        : Math.max(
          1,
          Math.ceil((1 - bucket.tokens) / this.refillPerSecond),
        ),
      limit: this.capacity,
      remaining: Math.max(0, Math.floor(bucket.tokens)),
      resetAtSeconds: Math.floor(nowMs / 1000) + secondsToFull,
    };
  }

  // Free refilled-to-full buckets, a bounded slice per
  // call, resuming where the last slice stopped. Scanning
  // the whole map for every new key at the cap made a
  // rotating-address flood pay O(maxBuckets) per request
  // (measured ~150us of pure scan at the 10000 default,
  // on top of the request itself) -- the limiter became
  // the amplification it exists to prevent. A slice still
  // frees slots on the first call that finds any (a
  // refilled bucket is indistinguishable from a fresh
  // one), and successive new keys walk the rest of the
  // map, so slots keep freeing up; a new key that finds
  // none in its slice shares the overflow bucket exactly
  // as before.
  _prune(nowMs) {
    const slice = 64;
    if (!this._pruneIterator) {
      this._pruneIterator = this.buckets.entries();
    }
    for (let scanned = 0; scanned < slice; scanned += 1) {
      const next = this._pruneIterator.next();
      if (next.done) {
        this._pruneIterator = null;
        return;
      }
      const [key, bucket] = next.value;
      const refilled = bucket.tokens
        + (Math.max(0, nowMs - bucket.updatedAt) / 1000) * this.refillPerSecond;
      if (refilled >= this.capacity) this.buckets.delete(key);
    }
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function requestHash(body, req) {
  // The precondition headers are part of the request the key
  // names: the same key and body under a different If-Match
  // is a different request, and replaying the first response
  // would silently bypass the optimistic lock the caller
  // declared on the retry.
  const preconditions = {
    'if-match': req && req.headers['if-match']
      ? String(req.headers['if-match']).trim() : null,
    'if-none-match': req && req.headers['if-none-match']
      ? String(req.headers['if-none-match']).trim() : null,
  };
  return crypto.createHash('sha256')
    .update(stableStringify({ body, preconditions })).digest('hex');
}

// The request an Idempotency-Key names is the write it
// performs, not the spelling it arrived in. Registration
// and PATCH already normalise before storing -- the url to
// its canonical serialization, events to a set, the address
// filter to lowercase ('' and null both clear it), omitted
// creation fields to their defaults -- so a retry a client
// library re-serialised with the events reordered, the
// address re-cased or the defaults spelled out performed
// the identical write yet hashed as a different body and
// answered 409 instead of the replay the key exists for.
// The hash therefore judges the normalised form. Only
// spellings the route itself folds are folded here, and
// only when they are well-formed enough to fold: an invalid
// url or event list hashes as written, fails validation in
// produce, and is never stored. The secret, the active flag
// and any unknown field hash exactly as sent.
function canonicalIdempotencyBody(route, body, config) {
  const isCreate = route === 'POST /api/webhooks';
  const isPatch = /^PATCH \/api\/webhooks\/[^/]+$/.test(route);
  if ((!isCreate && !isPatch)
      || !body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const canonical = { ...body };
  if (typeof canonical.url === 'string') {
    const checked = validateWebhookUrl(
      canonical.url, config.webhookAllowPrivate,
      { requireHttps: config.webhookRequireHttps },
    );
    if (checked.ok) canonical.url = checked.url;
  }
  if (Array.isArray(canonical.events)
      && canonical.events.every((event) => typeof event === 'string')) {
    canonical.events = canonicalWebhookEvents(canonical.events);
  } else if (isCreate && canonical.events === undefined) {
    canonical.events = [...DEFAULT_EVENTS].sort();
  }
  if (typeof canonical.address === 'string') {
    const address = canonical.address.trim().toLowerCase();
    canonical.address = address === '' ? null : address;
  } else if (isCreate && canonical.address === undefined) {
    canonical.address = null;
  }
  return canonical;
}

// One precondition header in canonical form: the tag list
// is a set, so order, repeats and spacing name the same
// guard, and If-None-Match compares weakly, so its W/
// prefix names the same guard too (If-Match compares
// strongly and keeps the prefix -- a weak tag there never
// matches, which is a different guard from the strong
// spelling). A malformed header hashes as written; the
// route's own syntax check refuses it and nothing stores.
function canonicalPrecondition(header, name) {
  if (header === undefined) return null;
  let candidates;
  try {
    candidates = parseEtagHeader(header, name);
  } catch {
    return String(header).trim();
  }
  if (candidates.length === 1 && candidates[0] === '*') return '*';
  const tags = candidates.map((tag) => (name === 'if-none-match'
    ? tag.replace(/^W\//, '')
    : tag));
  return [...new Set(tags)].sort().join(',');
}

function canonicalRequestHash(route, body, req, config) {
  const preconditions = {
    'if-match': canonicalPrecondition(
      req && req.headers['if-match'], 'if-match',
    ),
    'if-none-match': canonicalPrecondition(
      req && req.headers['if-none-match'], 'if-none-match',
    ),
  };
  return crypto.createHash('sha256')
    .update(stableStringify({
      body: canonicalIdempotencyBody(route, body, config),
      preconditions,
    })).digest('hex');
}

// Rate-limit identity for one request. The forwarded header is
// believed only when the immediate peer is a proxy entitled to
// speak for clients: loopback (a proxy on this host) or an
// address named in TRUSTED_PROXIES. TRUST_PROXY=1 alone must
// not let a directly exposed client forge X-Forwarded-For and
// mint a fresh rate-limit bucket per request; config.js
// refuses that shape at startup, and this peer check holds
// even for a server constructed without loadConfig.
// Canonical rate-limit identity for one IP literal. An IPv6
// client typically owns a whole /64 (privacy addresses rotate
// inside it), so keying on the full address would mint a
// fresh bucket per rotated address: IPv6 keys aggregate to
// their /64 prefix. IPv4-mapped IPv6 spellings
// (::ffff:192.0.2.1, ::ffff:c000:201) name the same client as
// the dotted form and fold to it, so the two spellings share
// one bucket instead of one each. Anything that is not an IP
// literal is returned trimmed/lowercased as-is ('unknown').
function normalizeClientKey(value) {
  const text = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (net.isIPv4(text)) return text;
  if (!net.isIPv6(text)) return text || 'unknown';
  let body = text;
  const embedded = body.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (embedded) {
    const octets = embedded[1].split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    body = `${body.slice(0, embedded.index)}${hi}:${lo}`;
  }
  const halves = body.split('::');
  const parse = (part) => (part === ''
    ? []
    : part.split(':').map((group) => parseInt(group, 16)));
  let groups;
  if (halves.length === 2) {
    const left = parse(halves[0]);
    const right = parse(halves[1]);
    groups = [
      ...left,
      ...Array(8 - left.length - right.length).fill(0),
      ...right,
    ];
  } else {
    groups = parse(body);
  }
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g))) {
    return text;
  }
  const mapped = groups.slice(0, 5).every((g) => g === 0)
    && groups[5] === 0xffff;
  if (mapped) {
    return [
      groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff,
    ].join('.');
  }
  const prefix = groups.slice(0, 4).map((g) => g.toString(16)).join(':');
  return `${prefix}::/64`;
}

function clientKeyFor(req, config) {
  const peer = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (config.trustProxy && isTrustedProxyPeer(peer, config.trustedProxies)) {
    // The last hop, not the first: a proxy that appends to
    // X-Forwarded-For (the common $proxy_add_x_forwarded_for
    // shape) puts the address it actually saw last, while the
    // first entry is whatever the client claimed -- keying the
    // limiter on it would let a client mint a fresh bucket per
    // request by rotating a forged header. A proxy that
    // overwrites the header sends one entry, where last and
    // first agree. Anything that is not an IP literal is not a
    // client identity and falls back to the socket.
    const hops = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((hop) => hop.trim())
      .filter(Boolean);
    const forwarded = hops[hops.length - 1];
    if (forwarded && net.isIP(forwarded)) {
      return normalizeClientKey(forwarded);
    }
  }
  return normalizeClientKey(peer);
}

function createServer({
  store, indexer, dispatcher, config, source, lifecycle, logger = console,
}) {
  // A partial logger (only some methods) must not turn the
  // access log or the unhandled-error report into a crash.
  const safeLogger = {
    log: logger && typeof logger.log === 'function'
      ? logger.log.bind(logger) : console.log.bind(console),
    error: logger && typeof logger.error === 'function'
      ? logger.error.bind(logger) : console.error.bind(console),
  };
  // Startup/shutdown gate shared with app.js, which binds the
  // server before the first sync and flips readiness before
  // draining on close. Without a gate (direct construction)
  // the cache report alone decides readiness, as before.
  const gate = lifecycle || { startupComplete: true, shuttingDown: false };
  const startedAt = Math.floor(Date.now() / 1000);
  // Built once: the document describes this instance's contract,
  // chain and source, none of which change while the process
  // runs, so every fetch serves identical bytes and the ETag
  // revalidation in sendJson does the rest.
  const openApiDocument = buildOpenApiDocument({
    version: SERVICE_VERSION,
    contract: config.contractAddress,
    chainId: config.chainId,
    source: source.kind,
  });
  const limiter = new TokenBucketLimiter(
    config.rateLimitCapacity ?? 120,
    config.rateLimitRefillPerSecond ?? 2,
    config.rateLimitMaxBuckets ?? 10000,
  );
  // Health probes draw from their own bucket: they stay
  // available when a client's API allowance is spent (and a
  // probe flood cannot spend it), but they are throttled like
  // everything else instead of being an unmetered endpoint.
  const healthLimiter = new TokenBucketLimiter(
    config.rateLimitCapacity ?? 120,
    config.rateLimitRefillPerSecond ?? 2,
    config.rateLimitMaxBuckets ?? 10000,
  );
  // In-process request counters behind GET /metrics: one
  // series per (method, route template, status), plus duration
  // aggregates. Counted when the response is committed (see
  // the request listener), so a scrape reports every completed
  // request and not itself; the next scrape includes it. The
  // domain block next to them (webhook queue, cumulative
  // delivery counters, sync lag) is read live from the store
  // and indexer at scrape time; the delivery counters are
  // persisted, so unlike the request counters they do not
  // reset on restart.
  const metrics = {
    series: new Map(),
    requestsTotal: 0,
    durationCount: 0,
    durationSumMs: 0,
    durationMaxMs: 0,
  };
  // The method dimension is normalised like the route
  // template: only the verbs this service speaks (plus
  // CONNECT, refused at the socket, and UNKNOWN, a request
  // too malformed to name one) keep their own series.
  // Every other verb the HTTP parser knows -- PUT, PURGE,
  // PROPFIND, TRACE and the rest of its list -- is the
  // same 405 refusal class, and keying series on the raw
  // verb split that class across a permanent series per
  // verb a client cared to rotate through.
  const METRIC_METHODS = new Set([
    'GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS',
    'CONNECT', 'UNKNOWN',
  ]);
  function recordMetrics(method, route, status, durationMs) {
    const metricMethod = METRIC_METHODS.has(method) ? method : 'OTHER';
    const key = `${metricMethod}\n${route}\n${status}`;
    metrics.series.set(key, (metrics.series.get(key) || 0) + 1);
    metrics.requestsTotal += 1;
    metrics.durationCount += 1;
    metrics.durationSumMs += durationMs;
    if (durationMs > metrics.durationMaxMs) {
      metrics.durationMaxMs = durationMs;
    }
  }
  // Domain gauges/counters for /metrics: how deep the webhook
  // outbox is and how long its oldest owed row has waited,
  // the cumulative delivery outcomes, and how far the indexer
  // lags (seconds since the last successful sync, and
  // activity entries the chain head is ahead of the indexed
  // cursor). Every field is an aggregate -- no ids, no
  // addresses -- like the request counters. A store that
  // cannot answer (closed during shutdown, a stub in tests)
  // leaves the store-derived fields null instead of failing
  // the scrape; the text form omits null series.
  function domainMetrics(nowSeconds) {
    let queue = null;
    let counters = null;
    try {
      if (store && typeof store.deliveryStats === 'function') {
        queue = store.deliveryStats(nowSeconds);
      }
      if (store && typeof store.deliveryCounters === 'function') {
        counters = store.deliveryCounters();
      }
    } catch {
      queue = null;
      counters = null;
    }
    let status = null;
    try {
      status = indexer && typeof indexer.status === 'function'
        ? indexer.status() : null;
    } catch {
      status = null;
    }
    const activity = status ? status.activity : null;
    const activityLag = activity
      && Number.isInteger(activity.chain_count)
      && Number.isInteger(activity.cursor)
      ? Math.max(0, activity.chain_count - activity.cursor - 1)
      : null;
    return {
      webhook_queue_depth: queue ? queue.queue_depth : null,
      webhook_pending: queue ? queue.pending : null,
      webhook_delivering: queue ? queue.delivering : null,
      webhook_queued: dispatcher && Array.isArray(dispatcher.queue)
        ? dispatcher.queue.length : null,
      webhook_in_flight: dispatcher && dispatcher.active
        ? dispatcher.active.size : null,
      webhook_delayed: dispatcher && dispatcher.delayed
        ? dispatcher.delayed.size : null,
      webhook_oldest_pending_age_seconds: queue
        ? queue.oldest_pending_age_seconds : null,
      deliveries_created_total: counters
        ? counters.deliveries_created_total : null,
      deliveries_delivered_total: counters
        ? counters.deliveries_delivered_total : null,
      deliveries_failed_total: counters
        ? counters.deliveries_failed_total : null,
      deliveries_dropped_total: counters
        ? counters.deliveries_dropped_total : null,
      sync_lag_seconds: status && status.last_success_at !== null
        && status.last_success_at !== undefined
        ? Math.max(0, nowSeconds - status.last_success_at)
        : null,
      activity_lag_entries: activityLag,
      last_success_at: status ? (status.last_success_at ?? null) : null,
      consecutive_poll_failures: status
        ? (status.consecutive_failures ?? null) : null,
    };
  }
  function metricsSnapshot() {
    const byMethod = {};
    const byStatus = {};
    const byRoute = {};
    const series = [];
    let clientErrors = 0;
    let serverErrors = 0;
    let rateLimited = 0;
    for (const [key, count] of metrics.series) {
      const [method, route, statusText] = key.split('\n');
      const status = Number(statusText);
      byMethod[method] = (byMethod[method] || 0) + count;
      byStatus[statusText] = (byStatus[statusText] || 0) + count;
      byRoute[route] = (byRoute[route] || 0) + count;
      if (status >= 400 && status < 500) clientErrors += count;
      if (status >= 500) serverErrors += count;
      if (status === 429) rateLimited += count;
      series.push({ method, route, status, count });
    }
    series.sort((a, b) => a.route.localeCompare(b.route)
      || a.method.localeCompare(b.method) || a.status - b.status);
    const sorted = (obj) => Object.fromEntries(
      Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)),
    );
    const nowSeconds = Math.floor(Date.now() / 1000);
    return {
      uptime_seconds: nowSeconds - startedAt,
      requests_total: metrics.requestsTotal,
      client_errors_total: clientErrors,
      server_errors_total: serverErrors,
      rate_limited_total: rateLimited,
      requests_by_method: sorted(byMethod),
      requests_by_status: sorted(byStatus),
      requests_by_route: sorted(byRoute),
      request_duration_ms: {
        count: metrics.durationCount,
        sum: Math.round(metrics.durationSumMs * 1000) / 1000,
        max: Math.round(metrics.durationMaxMs * 1000) / 1000,
      },
      domain: domainMetrics(nowSeconds),
      series,
    };
  }
  const corsAllowlist = String(config.corsOrigin || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  // Host allowlist, parsed once (a server built without
  // loadConfig gets the same fail-fast parsing of a string or
  // array value, and the loopback-only default when unset).
  const allowedHosts = parseAllowedHosts(config.allowedHosts || []);

  function clientKey(req) {
    return clientKeyFor(req, config);
  }

  // CORS is an explicit allowlist, empty by default: no
  // Access-Control-Allow-Origin header at all unless the operator
  // named the frontend origin. '*' works only when written
  // deliberately in CORS_ORIGIN.
  function applyCors(req, res) {
    const origin = req.headers.origin;
    res.setHeader('vary', 'Origin');
    if (!origin || corsAllowlist.length === 0) return false;
    if (!corsAllowlist.includes('*') && !corsAllowlist.includes(origin)) {
      return false;
    }
    res.setHeader('access-control-allow-origin', corsAllowlist.includes('*') ? '*' : origin);
    res.setHeader('access-control-allow-methods', 'GET, HEAD, POST, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'access-control-allow-headers',
      'content-type, x-api-key, authorization, idempotency-key, ' +
        'x-request-id, if-none-match, if-match, ' +
        'if-modified-since, if-unmodified-since',
    );
    // Every response header a browser client is meant to act
    // on must be named here: only the CORS-safelisted few
    // (content-type/-length, cache-control, ...) are readable
    // cross-origin without it, so an unlisted Allow (the 405
    // contract) or Content-Encoding (which coding the body
    // arrived in) was present on the wire and invisible to
    // the frontend code it was sent for.
    res.setHeader(
      'access-control-expose-headers',
      'x-request-id, x-client-request-id, idempotent-replay, retry-after, ' +
        'www-authenticate, etag, age, warning, x-snapshot-at, ' +
        'x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, ' +
        'location, link, allow, content-encoding',
    );
    res.setHeader('access-control-max-age', '600');
    return true;
  }

  // Conditional reads: a successful GET/HEAD carries a strong
  // ETag over the exact response body, so a poller (the common
  // client here -- agents watching deals, stats, the actionable
  // list) can revalidate with If-None-Match and get a bodyless
  // 304 while nothing changed, instead of re-downloading the
  // same page every poll interval. `private, no-cache` lets the
  // client store the body but forces revalidation before reuse,
  // and keeps shared caches out (webhook reads are
  // authenticated; chain reads are cheap to revalidate).
  // Mutations and errors stay no-store with no validator: their
  // bodies are one-shot answers, not representations to cache.
  //
  // If-Match is evaluated on reads too, before If-None-Match
  // (RFC 9110 section 13.2.2): a client that only wants the
  // body while it is still the version it read -- the read
  // side of the read-modify-write the subscription writes
  // already guard -- gets a 412 when the representation has
  // moved on, instead of silently receiving the new body it
  // asked not to be given. Comparison is strong, as on writes,
  // so a weak W/ tag never matches; both coding variants of
  // the validator count, as on writes, since both name the
  // same body. A malformed precondition header is a 400 naming
  // it, exactly as on writes, rather than a precondition that
  // is silently dropped. Preconditions are judged against a
  // successful representation only: a missing resource stays
  // 404 and a not-ready probe stays 503, as existence and
  // readiness are answered before any validator exists.
  function requireReadPreconditions(res, body, etag) {
    if (res.ifMatch !== undefined) {
      const candidates = parseEtagHeader(res.ifMatch, 'if-match');
      const variants = [etagForBody(body), gzipEtagForBody(body)];
      if (!candidates.some(
        (tag) => tag === '*' || variants.includes(tag),
      )) {
        // The page links set before sendJson name a page the
        // caller is not being given; the current validator
        // rides the 412 so it can re-read against it.
        res.removeHeader('link');
        throw new HttpError(
          412,
          'precondition_failed',
          'if-match does not match the current representation; ' +
            're-read it and retry',
          { etag },
          'if-match',
        );
      }
    }
    if (res.ifNoneMatch === undefined) return false;
    const candidates = parseEtagHeader(res.ifNoneMatch, 'if-none-match');
    // If-None-Match compares weakly (RFC 9110): a W/ prefix is
    // ignored, and `*` matches any current representation.
    return candidates.some((candidate) => {
      const tag = candidate.replace(/^W\//, '');
      return tag === '*' || tag === etag;
    });
  }

  // Responses whose bytes depend on a request header name it
  // in Vary, merged with the Origin entry CORS already set, so
  // a cache never serves a gzip body (or the JSON metrics form)
  // to a caller that asked for something else.
  function addVary(res, names) {
    const existing = String(res.getHeader('vary') || '')
      .split(',').map((name) => name.trim()).filter(Boolean);
    for (const name of names) {
      if (!existing.some((e) => e.toLowerCase() === name.toLowerCase())) {
        existing.push(name);
      }
    }
    res.setHeader('vary', existing.join(', '));
  }

  // Below this size gzip framing and CPU cost more than the
  // bytes saved; above it the deal lists and the OpenAPI
  // document shrink several-fold. A caller that refused the
  // identity coding gets gzip at any size instead of a body
  // it said it cannot read. Only successful conditional reads
  // (and metrics) compress: mutation answers can carry a fresh
  // webhook secret, and compressing a secret next to
  // caller-chosen text is the classic compression-oracle shape.
  const GZIP_MIN_BYTES = 1024;
  function encodeBody(res, body) {
    const bytes = Buffer.byteLength(body);
    if (res.gzipAccepted
      && (bytes >= GZIP_MIN_BYTES || res.identityRefused)) {
      return { payload: zlib.gzipSync(body), encoding: 'gzip' };
    }
    return { payload: body, encoding: null };
  }

  function sendJson(res, status, payload) {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    const conditional = res.conditionalRead === true && status === 200;
    if (conditional) {
      addVary(res, ['Accept', 'Accept-Encoding']);
      const bytes = Buffer.byteLength(body);
      const gzipped = Boolean(res.gzipAccepted)
        && (bytes >= GZIP_MIN_BYTES || res.identityRefused);
      const etag = gzipped ? gzipEtagForBody(body) : etagForBody(body);
      if (requireReadPreconditions(res, body, etag)) {
        // The 304 carries the headers the 200 would have:
        // validator, cache rule, and the coding the stored
        // body must be read with.
        res.writeHead(304, {
          etag,
          'cache-control': 'private, no-cache',
          ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
        });
        res.end();
        return;
      }
      const { payload: encoded, encoding } = encodeBody(res, body);
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        // HEAD answers carry the content-length the GET would
        // have sent -- the compressed length, when the GET
        // would have compressed -- with no body bytes after.
        'content-length': Buffer.byteLength(encoded),
        'cache-control': 'private, no-cache',
        etag,
        ...(encoding ? { 'content-encoding': encoding } : {}),
      });
      res.end(res.headOnly ? undefined : encoded);
      return;
    }
    // A read that refused the identity coding gets its error
    // body gzipped too (negotiation already refused the
    // no-coding-at-all case, and writes the identity-refused
    // case, before routing): the 200 path above is not the
    // only body a caller that cannot read identity receives.
    if (res.conditionalRead === true && res.identityRefused
        && res.gzipAccepted) {
      addVary(res, ['Accept-Encoding']);
      const encoded = zlib.gzipSync(body);
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': encoded.length,
        'cache-control': 'no-store',
        'content-encoding': 'gzip',
      });
      res.end(res.headOnly ? undefined : encoded);
      return;
    }
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(res.headOnly ? undefined : body);
  }

  // A CSV export's download form: same conditional-read
  // treatment as sendJson (ETag, If-Match / If-None-Match,
  // gzip), served as an attachment so a browser navigation
  // downloads the file instead of rendering it. The filename
  // carries only the address head and the export date -- no
  // counterparty text ever reaches a header.
  function sendCsvDownload(res, body, filename,
    contentType = 'text/csv; charset=utf-8') {
    if (res.writableEnded || res.destroyed) return;
    addVary(res, ['Accept', 'Accept-Encoding']);
    const gzipped = Boolean(res.gzipAccepted)
      && (Buffer.byteLength(body) >= GZIP_MIN_BYTES
        || res.identityRefused);
    const etag = gzipped ? gzipEtagForBody(body) : etagForBody(body);
    const disposition = `attachment; filename="${filename}"`;
    if (requireReadPreconditions(res, body, etag)) {
      res.writeHead(304, {
        etag,
        'cache-control': 'private, no-cache',
        'content-disposition': disposition,
        ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
      });
      res.end();
      return;
    }
    const { payload, encoding } = encodeBody(res, body);
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': Buffer.byteLength(payload),
      'content-disposition': disposition,
      'cache-control': 'private, no-cache',
      etag,
      ...(encoding ? { 'content-encoding': encoding } : {}),
    });
    res.end(res.headOnly ? undefined : payload);
  }

  function sendStatementCsv(res, body, address) {
    const date = new Date().toISOString().slice(0, 10);
    sendCsvDownload(
      res, body,
      `agent-escrow-statement-${address.slice(2, 10)}-${date}.csv`,
    );
  }

  function sendRemindersIcs(res, body, address) {
    const date = new Date().toISOString().slice(0, 10);
    sendCsvDownload(
      res, body,
      `agent-escrow-reminders-${address.slice(2, 10)}-${date}.ics`,
      'text/calendar; charset=utf-8',
    );
  }

  function sendAuditLogCsv(res, body, dealId) {
    const date = new Date().toISOString().slice(0, 10);
    sendCsvDownload(
      res, body, `agent-escrow-deal-${dealId}-audit-log-${date}.csv`,
    );
  }

  // Every 429 carries Retry-After, whichever limit produced
  // it: the per-client token bucket (seconds until a token
  // refills) or the per-subscription pending-delivery cap
  // (seconds until a queued delivery plausibly settles and
  // frees a slot, derived from the first retry delay).
  function pendingLimitError(error) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((config.webhookRetryBaseMs ?? 60000) / 1000),
    );
    return new HttpError(429, 'pending_limit', error.message, {
      'retry-after': String(retryAfterSeconds),
      // Same x-ratelimit-* shape as the token bucket: the
      // per-subscription pending cap, nothing remaining, and
      // the epoch second the retry-after wait ends.
      'x-ratelimit-limit': String(config.webhookMaxPendingPerWebhook ?? 1000),
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(
        Math.floor(Date.now() / 1000) + retryAfterSeconds,
      ),
    });
  }

  function rateLimitedError(verdict) {
    return new HttpError(429, 'rate_limited', 'too many requests; slow down', {
      'retry-after': String(verdict.retryAfterSeconds),
      'x-ratelimit-limit': String(verdict.limit),
      'x-ratelimit-remaining': String(verdict.remaining),
      'x-ratelimit-reset': String(verdict.resetAtSeconds),
    });
  }

  // The freshness budget readiness is judged against, shared
  // with the Warning header below so "stale" means one thing
  // on every surface: the configured budget, or one derived
  // above the poll interval plus a full retrying RPC round.
  function freshnessBudgetMs() {
    return config.healthStaleAfterMs > 0
      ? config.healthStaleAfterMs
      : Math.max(
          3 * config.pollIntervalMs,
          config.pollIntervalMs
            + (config.rpcTimeoutMs || 0) * ((config.rpcMaxRetries ?? 0) + 1),
        );
  }

  // Chain-data routes before the first snapshot lands: one
  // answer everywhere -- 503 not_indexed with Retry-After --
  // instead of stats saying 503 while deal lists say "empty",
  // a deal detail says 404, and a seller says zeroes, all of
  // which a client would read as real chain state. Health is
  // exempt (it reports the not-yet-indexed state itself), as
  // are webhook management and service info, which do not
  // serve indexed data. A warm cache from a previous process
  // counts as indexed: it is real data, and readiness (not
  // these routes) gates traffic until startup validation.
  //
  // Once indexed, the answer also says how old the snapshot
  // behind it is, on every chain-data response (a deal 404
  // included -- "not in the snapshot as of ..."): Age in
  // seconds and X-Snapshot-At as the epoch second the
  // snapshot was taken (the stats row's updated_at, written
  // in the same transaction as the deals and activity it
  // summarises), plus Warning 110 once the age passes the
  // readiness freshness budget. Headers, not body fields:
  // an age in the body would change every second and a
  // snapshot stamp every poll, either of which would churn
  // the ETag and defeat the 304 revalidation these reads
  // exist for -- the headers move while the representation
  // (and its validator) stays put, and a 304 carries the
  // current age too. Readiness still gates routing; this is
  // for the client that is served anyway (a warm cache, a
  // proxy that ignores readiness) and must not mistake a
  // hours-old cache for live chain state.
  function requireIndexed(res) {
    const cached = store.getStats();
    if (cached) {
      const snapshotAt = cached.updated_at;
      const ageSeconds = Math.max(
        0, Math.floor(Date.now() / 1000) - snapshotAt,
      );
      res.setHeader('age', String(ageSeconds));
      res.setHeader('x-snapshot-at', String(snapshotAt));
      if (ageSeconds * 1000 > freshnessBudgetMs()) {
        res.setHeader('warning', '110 - "Response is stale"');
      }
      return cached;
    }
    const retryAfterSeconds = Math.min(
      60,
      Math.max(1, Math.ceil((config.pollIntervalMs || 15000) / 1000)),
    );
    throw new HttpError(
      503,
      'not_indexed',
      'no snapshot indexed yet; try again shortly',
      { 'retry-after': String(retryAfterSeconds) },
    );
  }

  function requireWebhookAuth(req) {
    // No key configured means one of the shapes config.js
    // already vetted: local development on loopback, the
    // trusted-network escape hatch, or production behind a
    // proxy the operator declared authenticating
    // (PROXY_AUTHENTICATED=1, loopback only). The check here
    // is only the key itself.
    if (!config.webhookApiKey) return;
    const unauthorized = (param, message) => new HttpError(
      401,
      'unauthorized',
      message,
      {
        // One challenge per spelling, as separate header lines
        // so each parses on its own.
        'www-authenticate': [
          'ApiKey realm="agent-escrow-backend", header="x-api-key"',
          'Bearer realm="agent-escrow-backend"',
        ],
      },
      param,
    );
    // One credential, sent once: two Authorization lines
    // (Node keeps the first, drops the second, so a correct
    // first copy authenticated whatever followed it) or two
    // x-api-key lines (comma-joined into a value that is
    // neither key) are the same ambiguity as presenting
    // both spellings with different values below -- refused
    // naming the repeated header, never resolved by picking
    // a winner.
    for (const name of ['authorization', 'x-api-key']) {
      if (headerCount(req, name) > 1) {
        throw unauthorized(
          name,
          `present the API key once; the ${name} header was sent twice`,
        );
      }
    }
    // The key is accepted in either of the two spellings API
    // clients already speak: the x-api-key header, or
    // Authorization: Bearer <key> (the Stripe/GitHub shape, and
    // the only one some HTTP libraries and agent tool loaders
    // will send). When both are presented they must agree --
    // a correct x-api-key next to a wrong Bearer is ambiguous
    // about which credential the caller meant, so it is refused
    // rather than silently picking the winner. A non-Bearer
    // Authorization value is not a credential attempt for this
    // API and is ignored when x-api-key carries the key.
    const apiKey = req.headers['x-api-key']
      ? String(req.headers['x-api-key']) : null;
    const bearerMatch = String(req.headers.authorization || '')
      .match(/^Bearer[ \t]+([^ \t]+)$/i);
    const bearer = bearerMatch ? bearerMatch[1] : null;
    // Hash both sides before comparing so neither the key
    // length nor a matching prefix leaks through timing.
    const expected = crypto.createHash('sha256')
      .update(config.webhookApiKey).digest();
    const matches = (value) => crypto.timingSafeEqual(
      crypto.createHash('sha256').update(value).digest(),
      expected,
    );
    const presented = [apiKey, bearer].filter(Boolean);
    if (presented.length > 0 && presented.every(matches)) return;
    throw unauthorized(
      bearer && !apiKey ? 'authorization' : 'x-api-key',
      // Worded so the error-message redactor (which strips
      // credential-shaped "Authorization: Bearer <value>"
      // text from served messages) leaves it intact.
      'a valid API key must be presented in the x-api-key ' +
        'header or the Authorization header',
    );
  }

  // The derived exports (statement, reminders,
  // batch-actions, reviews) build from the deals their
  // filters keep, bounded so an export is not a memory
  // lever. The bound must judge the filtered set: judged
  // on the address's whole history, the narrowing the
  // 413 itself advised (role and date bounds, a shorter
  // horizon, one action) could never bring an over-cap
  // history back under the cap, and a seller with 10001
  // deals and one review got no review feed at all. Page
  // the history by cursor, keeping only deals the
  // route's own predicate names, and stop one past the
  // cap: memory stays bounded by the cap however deep
  // the history behind the filter runs.
  function collectExportDeals(listArgs, keep, cap) {
    const deals = [];
    let cursor;
    for (;;) {
      const page = store.listDeals({
        ...listArgs, limit: 1000, offset: 0, cursor,
      });
      for (const deal of page.deals) {
        if (!keep(deal)) continue;
        deals.push(deal);
        if (deals.length > cap) return { deals, overCap: true };
      }
      if (!page.has_more || !page.next_cursor) {
        return { deals, overCap: false };
      }
      cursor = page.next_cursor;
    }
  }

  // Liveness is "the process answers"; readiness is "the cache
  // is fresh and complete enough to serve". A stale cache or a
  // failing poll fails readiness (503) while liveness stays
  // 200, so an orchestrator stops routing traffic without
  // restart-looping a process that is still making progress.
  // Poison records skipped on the last sync and an activity
  // backfill gap mark the report degraded and are counted, but
  // do not by themselves fail readiness: the rest of the
  // snapshot is fresh, the poison record will be invalid on
  // every poll, and a gap the backfill is still paging through
  // (or one a permanently unavailable entry leaves behind)
  // would otherwise pin readiness at 503 forever on a service
  // whose deals and stats are current.
  function healthReport() {
    const status = indexer.status();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const staleAfterMs = freshnessBudgetMs();
    const ageSeconds = status.last_success_at === null
      ? null
      : Math.max(0, nowSeconds - status.last_success_at);
    const stale = ageSeconds === null || ageSeconds * 1000 > staleAfterMs;
    const reasons = [];
    // Lifecycle first: the server binds before the first sync
    // so liveness answers during startup, but readiness stays
    // 503 (`starting`) until that sync has finished -- a warm
    // cache from a previous process must not attract traffic
    // before identity/reset validation has run. On shutdown
    // readiness flips to `shutting_down` before the server
    // stops accepting and deliveries drain, so a probe that
    // still gets through is told to route elsewhere.
    if (gate.shuttingDown) reasons.push('shutting_down');
    else if (!gate.startupComplete) reasons.push('starting');
    if (status.last_success_at === null) reasons.push('never_synced');
    if (status.last_error) reasons.push('last_poll_failed');
    if (stale && status.last_success_at !== null) reasons.push('stale');
    if (status.activity && status.activity.gap) reasons.push('activity_gap');
    const skipped = status.skipped || { deals: 0, activity: 0 };
    if (skipped.deals > 0 || skipped.activity > 0) reasons.push('poison_records_skipped');
    let cachedDeals = null;
    let deliveries = null;
    try {
      cachedDeals = store.dealCount();
      // Webhook queue observability: depth, oldest owed row,
      // and retained-log success/failure counts, plus this
      // process's in-memory split of the queue. Reported,
      // never a readiness input -- a deep queue behind a down
      // receiver must not stop the API serving reads.
      try {
        deliveries = {
          ...store.deliveryStats(nowSeconds),
          queued: dispatcher && Array.isArray(dispatcher.queue)
            ? dispatcher.queue.length : null,
          in_flight: dispatcher && dispatcher.active
            ? dispatcher.active.size : null,
          delayed: dispatcher && dispatcher.delayed
            ? dispatcher.delayed.size : null,
        };
      } catch {
        // Observability must not become a readiness input:
        // a failed aggregate leaves deliveries null while the
        // deal count above still speaks for the store.
        deliveries = null;
      }
    } catch {
      // A store that cannot answer (closed during shutdown, I/O
      // error) is exactly what readiness exists to report:
      // degraded and not ready, not a 500 from the probe.
      reasons.push('store_unavailable');
    }
    const ready = !reasons.some(
      (reason) => reason !== 'poison_records_skipped' && reason !== 'activity_gap',
    );
    return {
      ready,
      body: {
        status: ready && reasons.length === 0 ? 'ok' : 'degraded',
        live: true,
        ready,
        reasons,
        source: status.source,
        contract: config.contractAddress,
        chain_id: config.chainId,
        cached_deals: cachedDeals,
        last_poll_at: status.last_poll_at,
        last_success_at: status.last_success_at,
        // Health is unauthenticated: the poll error is redacted
        // (no RPC URL path/query, where provider keys live) and
        // length-capped, whatever the upstream sent.
        last_error: status.last_error
          ? sanitizeErrorMessage(status.last_error)
          : null,
        consecutive_failures: status.consecutive_failures ?? 0,
        last_sync_duration_ms: status.last_sync_duration_ms ?? null,
        poll_interval_ms: status.poll_interval_ms,
        next_poll_delay_ms: status.next_poll_delay_ms ?? null,
        last_chain_reset_at: status.last_chain_reset_at ?? null,
        last_chain_reset_reason: status.last_chain_reset_reason ?? null,
        freshness: {
          age_seconds: ageSeconds,
          stale_after_ms: staleAfterMs,
          stale,
        },
        activity: status.activity,
        skipped,
        dropped_deliveries: status.dropped_deliveries ?? 0,
        deliveries,
        uptime_seconds: nowSeconds - startedAt,
      },
    };
  }

  // Mutation idempotency: a repeated Idempotency-Key with the
  // same write (judged in the normalised form registration
  // stores, so an equivalent spelling counts) replays the
  // stored response (same resource, same secret) instead of
  // creating a second one; the same key with a different
  // write is a 409. Only successful responses
  // are stored, so a validation error can be fixed and retried
  // under the same key. Concurrent duplicates share one
  // execution. Keys expire after 24 hours (pruned on write).
  // Where the created/queued resource lives, for the Location
  // header on 201/202 answers. Derived from the route and the
  // response payload rather than stored, so an idempotent
  // replay carries the same Location as the original answer
  // without a schema change to the stored response.
  function locationFor(route, payload) {
    if (!payload || typeof payload !== 'object') return null;
    if (route === 'POST /api/webhooks' && payload.id) {
      return `/api/webhooks/${encodeURIComponent(payload.id)}`;
    }
    const match = route.match(
      /^POST (\/api\/webhooks\/[^/]+)\/(?:test|deliveries\/[^/]+\/redeliver)$/,
    );
    if (match && payload.delivery_id) {
      return `${match[1]}/deliveries/${encodeURIComponent(payload.delivery_id)}`;
    }
    return null;
  }

  // Validator for a subscription write answer, identical to
  // the ETag a GET of the subscription would issue right after
  // (the creation payload's one-time secret is not part of that
  // representation, so it is left out). Without it a
  // read-modify-write client had to spend an extra GET after
  // every create/PATCH just to learn the validator its next
  // If-Match needs -- and that GET could already observe
  // someone else's edit, silently re-basing the precondition.
  // Derived from the payload like Location, so an idempotent
  // replay carries the original answer's validator.
  function etagForWrite(route, payload) {
    if (!payload || typeof payload !== 'object') return null;
    if (route !== 'POST /api/webhooks'
      && !/^PATCH \/api\/webhooks\/[^/]+$/.test(route)) {
      return null;
    }
    const fields = ['id', 'url', 'events', 'address', 'active', 'created_at'];
    if (!fields.every((field) => field in payload)) return null;
    const representation = {};
    for (const field of fields) representation[field] = payload[field];
    return etagForBody(JSON.stringify(representation));
  }

  function applyResultHeaders(res, route, payload) {
    const location = locationFor(route, payload);
    if (location) res.setHeader('location', location);
    const etag = etagForWrite(route, payload);
    if (etag) res.setHeader('etag', etag);
  }

  const inflightIdempotent = new Map();
  async function withIdempotency(req, res, route, body, produce) {
    const rawKey = req.headers['idempotency-key'];
    if (rawKey === undefined) {
      const result = await produce({ storeResponse() {} });
      applyResultHeaders(res, route, result.payload);
      sendJson(res, result.status, result.payload);
      return;
    }
    // One key, sent once: two Idempotency-Key lines are
    // comma-joined by Node into a value that is neither key
    // (and fails the printable check below for its embedded
    // space, naming the wrong fault), so a proxy appending
    // its own key beside the caller's turned the retry the
    // key exists for into a misleading 400. Refuse the
    // ambiguity naming the repeated header, like the
    // duplicate credential and media-type lines.
    if (headerCount(req, 'idempotency-key') > 1) {
      throw badRequest(
        'present the idempotency-key once; the header was sent twice',
        'idempotency-key',
      );
    }
    const key = String(rawKey);
    if (!/^[!-~]{1,255}$/.test(key)) {
      throw badRequest('idempotency-key must be 1 to 255 printable characters', 'idempotency-key');
    }
    const hash = canonicalRequestHash(route, body, req, config);
    // Records stored before the hash judged the normalised
    // request carry the as-written hash; an identical retry
    // of one of those still replays instead of conflicting
    // for the rest of its 24 hours. New records store the
    // canonical hash, so equivalent spellings replay too.
    const legacyHash = requestHash(body, req);
    const flightKey = `${route}\n${key}`;
    for (;;) {
      const existing = store.getIdempotencyKey(route, key);
      if (existing) {
        if (existing.request_hash !== hash
            && existing.request_hash !== legacyHash) {
          throw new HttpError(
            409,
            'idempotency_conflict',
            'idempotency-key was already used with a different request body',
            {},
            'idempotency-key',
          );
        }
        res.setHeader('idempotent-replay', 'true');
        const replayed = JSON.parse(existing.response_body);
        applyResultHeaders(res, route, replayed);
        sendJson(res, existing.response_status, replayed);
        return;
      }
      const inflight = inflightIdempotent.get(flightKey);
      if (inflight) {
        await inflight.catch(() => {});
        continue;
      }
      break;
    }
    // produce receives a storeResponse callback so a route
    // whose effect is a store write can land the resource and
    // its idempotency record in one transaction: a crash (or a
    // failed record write) between creating a subscription and
    // storing the response would otherwise make the client's
    // retry create a second one. The put below is then a
    // no-op (ON CONFLICT DO NOTHING) for those routes, and the
    // only write for routes that cannot transact (simulate).
    const storeResponse = (result) => {
      store.putIdempotencyKey({
        route,
        key,
        requestHash: hash,
        responseStatus: result.status,
        responseBody: JSON.stringify(result.payload),
        resourceId: result.resourceId || null,
        createdAt: Math.floor(Date.now() / 1000),
      });
    };
    const execution = (async () => {
      const result = await produce({ storeResponse });
      storeResponse(result);
      return result;
    })();
    inflightIdempotent.set(flightKey, execution);
    try {
      const result = await execution;
      applyResultHeaders(res, route, result.payload);
      sendJson(res, result.status, result.payload);
    } finally {
      inflightIdempotent.delete(flightKey);
    }
  }

  // Health probes and metrics scrapes draw from their own
  // bucket: they stay available when a client's API allowance
  // is spent, and a probe/scrape flood cannot spend it.
  const PROBE_PATHS = ['/health', '/health/live', '/health/ready', '/metrics'];

  function applyRateLimitHeaders(res, verdict) {
    res.setHeader('x-ratelimit-limit', String(verdict.limit));
    res.setHeader('x-ratelimit-remaining', String(verdict.remaining));
    res.setHeader('x-ratelimit-reset', String(verdict.resetAtSeconds));
  }

  // GET /metrics: request counters plus domain metrics
  // (webhook queue depth and oldest pending age, cumulative
  // delivery outcomes, sync lag) for scraping. Prometheus
  // text by default (what a scraper expects), the same numbers
  // as JSON when the caller asks for application/json. Only
  // aggregates -- by method/route-template/status, and domain
  // totals with no ids or addresses -- so it is
  // unauthenticated like /health; an operator who wants it
  // private restricts it at the proxy. Never conditional: the
  // counters move with every request, so an ETag/304 could
  // only ever be wrong. A null domain value (empty queue,
  // never synced, store unavailable) omits its text series
  // rather than reporting a misleading zero.
  function sendMetrics(req, res) {
    res.conditionalRead = false;
    const snapshot = metricsSnapshot();
    // Format was negotiated in handle() by Accept q-values;
    // the fallback keeps a directly-constructed call sane.
    if (res.metricsFormat === 'json') {
      addVary(res, ['Accept', 'Accept-Encoding']);
      // JSON metrics compress like the text form, but stay
      // non-conditional: no ETag, no-store, as before.
      const body = JSON.stringify(snapshot);
      const { payload, encoding } = encodeBody(res, body);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'cache-control': 'no-store',
        ...(encoding ? { 'content-encoding': encoding } : {}),
      });
      res.end(res.headOnly ? undefined : payload);
      return;
    }
    const label = (value) => String(value)
      .replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    const lines = [
      '# HELP http_requests_total Completed HTTP requests by method, route and status.',
      '# TYPE http_requests_total counter',
    ];
    for (const entry of snapshot.series) {
      lines.push(
        `http_requests_total{method="${label(entry.method)}",` +
          `route="${label(entry.route)}",status="${entry.status}"} ${entry.count}`,
      );
    }
    const domain = snapshot.domain || {};
    const gauge = (name, help, value) => {
      if (value === null || value === undefined) return;
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`,
        `${name} ${value}`);
    };
    const counter = (name, help, value) => {
      if (value === null || value === undefined) return;
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`,
        `${name} ${value}`);
    };
    gauge('agent_escrow_webhook_queue_depth',
      'Webhook deliveries still owed a send (pending + delivering).',
      domain.webhook_queue_depth);
    gauge('agent_escrow_webhook_pending',
      'Webhook deliveries pending, including any waiting out a retry backoff.',
      domain.webhook_pending);
    gauge('agent_escrow_webhook_delivering',
      'Webhook deliveries with an attempt in flight.',
      domain.webhook_delivering);
    gauge('agent_escrow_webhook_queued',
      'Deliveries in this process queue waiting for a concurrency slot.',
      domain.webhook_queued);
    gauge('agent_escrow_webhook_in_flight',
      'Deliveries this process is sending now.',
      domain.webhook_in_flight);
    gauge('agent_escrow_webhook_delayed',
      'Deliveries waiting out a retry backoff timer in this process.',
      domain.webhook_delayed);
    gauge('agent_escrow_webhook_oldest_pending_age_seconds',
      'Age of the oldest delivery still owed a send; absent when the queue is empty.',
      domain.webhook_oldest_pending_age_seconds);
    counter('agent_escrow_deliveries_created_total',
      'Webhook delivery rows created, cumulative across restarts.',
      domain.deliveries_created_total);
    counter('agent_escrow_deliveries_delivered_total',
      'Webhook deliveries delivered, cumulative across restarts.',
      domain.deliveries_delivered_total);
    counter('agent_escrow_deliveries_failed_total',
      'Webhook deliveries failed or cancelled, cumulative across restarts; dropped deliveries count separately.',
      domain.deliveries_failed_total);
    counter('agent_escrow_deliveries_dropped_total',
      'Webhook deliveries dropped at the pending cap, cumulative across restarts.',
      domain.deliveries_dropped_total);
    gauge('agent_escrow_sync_lag_seconds',
      'Seconds since the last successful sync; absent before the first success.',
      domain.sync_lag_seconds);
    gauge('agent_escrow_activity_lag_entries',
      'Activity entries the chain head is ahead of the indexed cursor.',
      domain.activity_lag_entries);
    gauge('agent_escrow_poll_consecutive_failures',
      'Consecutive failed polls since the last successful sync.',
      domain.consecutive_poll_failures);
    lines.push(
      '# HELP http_request_duration_ms_sum Total handler time in milliseconds.',
      '# TYPE http_request_duration_ms_sum counter',
      `http_request_duration_ms_sum ${snapshot.request_duration_ms.sum}`,
      '# HELP http_request_duration_ms_count Requests timed for the duration sum.',
      '# TYPE http_request_duration_ms_count counter',
      `http_request_duration_ms_count ${snapshot.request_duration_ms.count}`,
      '# HELP http_request_duration_ms_max Slowest handler time in milliseconds.',
      '# TYPE http_request_duration_ms_max gauge',
      `http_request_duration_ms_max ${snapshot.request_duration_ms.max}`,
      '# HELP process_uptime_seconds Seconds since the server was created.',
      '# TYPE process_uptime_seconds gauge',
      `process_uptime_seconds ${snapshot.uptime_seconds}`,
      '',
    );
    const body = lines.join('\n');
    addVary(res, ['Accept', 'Accept-Encoding']);
    const { payload, encoding } = encodeBody(res, body);
    res.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      ...(encoding ? { 'content-encoding': encoding } : {}),
    });
    res.end(res.headOnly ? undefined : payload);
  }

  // GitHub-style Link header for list pages, so a client can
  // page by following headers alone with its own filters
  // carried over: rel="next" while more pages follow (cursor
  // pages continue by cursor, offset dropped; the offset-only
  // lists continue by offset), rel="prev" on offset
  // pages past the first, and rel="first" whenever this page
  // is not the first (an offset or a cursor was spent getting
  // here). A cursor page has no prev -- the keyset position
  // before it is not nameable from here -- and no page gets
  // rel="last": a keyset cursor cannot name the final page,
  // and inventing one from total would break under inserts.
  function setNextPageLink(res, pathname, searchParams, page, limit, offset) {
    const links = [];
    const linkFor = (mutate) => {
      const params = new URLSearchParams(searchParams);
      params.set('limit', String(limit));
      mutate(params);
      return `${pathname}?${params.toString()}`;
    };
    // A next link must be followable: on an offset-only
    // list the page after offset 10000 would name
    // an offset past the cap and answer the 400 the cap
    // promises, so at the cap the link is omitted (has_more
    // and total still report the remainder honestly) instead
    // of handing the client a URL this service refuses.
    if (page.has_more
      && (page.next_cursor || offset + limit <= MAX_OFFSET)) {
      links.push(`<${linkFor((params) => {
        if (page.next_cursor) {
          params.set('cursor', page.next_cursor);
          params.delete('offset');
        } else {
          params.set('offset', String(offset + limit));
          params.delete('cursor');
        }
      })}>; rel="next"`);
    }
    if (offset > 0) {
      links.push(`<${linkFor((params) => {
        params.set('offset', String(Math.max(0, offset - limit)));
        params.delete('cursor');
      })}>; rel="prev"`);
    }
    if (offset > 0 || searchParams.get('cursor') !== null) {
      links.push(`<${linkFor((params) => {
        params.delete('offset');
        params.delete('cursor');
      })}>; rel="first"`);
    }
    if (links.length > 0) res.setHeader('link', links.join(', '));
  }

  // The derived offset-only lists (bid book, following,
  // saved searches, reminders, reviews, recommendations)
  // page by total/offset/limit with no cursor and no
  // has_more field, so their Link header is derived from
  // the total the builder already counted -- the same
  // next/prev/first shape the store lists carry, instead of
  // a page a header-following client cannot continue from
  // while every other list response names its next page.
  function setOffsetPageLink(res, pathname, searchParams, total, limit, offset) {
    setNextPageLink(res, pathname, searchParams, {
      has_more: offset + limit < total,
      next_cursor: null,
    }, limit, offset);
  }

  async function handle(req, res, { expectationFailed = false } = {}) {
    // Rate limiting and CORS run before every other check --
    // Host, URL shape, routing, auth -- so no request class is
    // unmetered: a flood of DNS-rebinding names or malformed
    // URLs draws from the same bucket as well-formed traffic
    // instead of bypassing the limiter entirely, and every
    // response (the earliest 400/421 included) carries the
    // x-ratelimit-* trio the contract promises. The bucket is
    // chosen by best-effort path: probe paths draw from the
    // health bucket exactly as routed ones do, anything that
    // does not parse as a probe path draws from the API bucket.
    // CORS likewise precedes the Host check so an allowlisted
    // browser origin can read the refusal instead of an opaque
    // network error; a non-allowlisted origin still gets no
    // Access-Control-Allow-Origin.
    const activeLimiter = PROBE_PATHS.includes(bucketPathname(req.url))
      ? healthLimiter
      : limiter;
    const verdict = activeLimiter.take(clientKey(req));
    applyRateLimitHeaders(res, verdict);
    applyCors(req, res);
    if (!verdict.ok) throw rateLimitedError(verdict);
    if (expectationFailed) {
      // An Expect this service does not understand (anything
      // but 100-continue, which Node answers itself): RFC
      // 9110 section 10.1.1 requires 417, in the same error
      // envelope and metering as every other refusal --
      // Node's default is a bare 417 with no headers at all.
      // The body was never invited, so the connection closes
      // rather than risk the client sending it anyway into
      // the next request's parse.
      throw new HttpError(
        417,
        'expectation_failed',
        'the Expect header names an expectation this service ' +
          'does not support; only 100-continue is understood',
        { connection: 'close' },
        'expect',
      );
    }

    // Host check before routing: a DNS-rebinding name that
    // resolves to this host must not reach the API under a
    // name the operator never configured. Loopback names/IPs,
    // the specific bind host and ALLOWED_HOSTS entries pass;
    // a missing/malformed Host is a 400, a well-formed name
    // this service does not answer to is a 421. The refused
    // name is not echoed back.
    const hostVerdict = hostHeaderVerdict(
      req.headers.host, allowedHosts, config.host,
    );
    if (hostVerdict === 'invalid') {
      throw badRequest('missing or malformed Host header', 'host');
    }
    if (hostVerdict !== 'ok') {
      throw new HttpError(
        421,
        'misdirected_request',
        'Host header does not name this service; configure ' +
          'ALLOWED_HOSTS with the public name clients use',
        {},
        'host',
      );
    }
    const url = parseRequestTarget(req);
    const pathname = url.pathname;
    // HEAD is routed exactly like GET; sendJson withholds the
    // body. The raw method is kept for 404/405 messages so a
    // HEAD on a POST-only route is not reported as a GET.
    const rawMethod = req.method;
    const method = rawMethod === 'HEAD' ? 'GET' : rawMethod;
    if (url.asterisk && method !== 'OPTIONS') {
      throw badRequest('asterisk-form request-target is only valid for OPTIONS');
    }
    let segments;
    try {
      segments = pathname
        .split('/')
        .filter(Boolean)
        .map((segment) => decodeURIComponent(segment));
    } catch {
      throw badRequest('malformed percent-encoding in request path');
    }

    // Security headers were set by the request listener before
    // handle() ran, so even the 400s thrown above carry them.
    res.routeTemplate = routeTemplate(pathname, segments);

    // Content negotiation, once the route is known to exist
    // and the method to be supported (an unknown path stays
    // 404 and a wrong method 405 whatever Accept says; OPTIONS
    // answers 204 with no representation to negotiate). Every
    // route but /metrics serves JSON only, so an Accept that
    // refuses application/json -- a browser navigation, an
    // explicit q=0 -- is a 406 naming the header instead of a
    // JSON body the caller said it cannot use. /metrics picks
    // between its two forms by q-value, text on a tie (the
    // documented default), and 406s when both are refused.
    // Likewise a request that refuses the identity coding
    // leaves no coding this service can send when gzip is
    // also refused -- and mutation answers are identity-only
    // by design (a creation answer carries a fresh secret,
    // and compressing a secret next to caller-chosen text is
    // the compression-oracle shape), so refusing identity on
    // a write is a 406 before the write lands, not an
    // identity body the caller said it cannot read.
    const negotiable = allowedMethods(pathname, segments);
    if (method !== 'OPTIONS' && negotiable
      && negotiable.includes(rawMethod)) {
      const accept = req.headers.accept;
      if (pathname === '/metrics') {
        const jsonQ = mediaQuality(accept, 'application/json');
        const textQ = mediaQuality(accept, 'text/plain');
        if (jsonQ === null && textQ === null) {
          res.metricsFormat = 'text';
        } else if ((jsonQ ?? 0) === 0 && (textQ ?? 0) === 0) {
          throw notAcceptable(
            'metrics are available as text/plain or application/json',
            'accept',
          );
        } else {
          res.metricsFormat = (jsonQ ?? 0) > (textQ ?? 0) ? 'json' : 'text';
        }
      } else if (segments.length === 4
        && segments[1] === 'users' && segments[3] === 'reminders'
        && url.searchParams.get('format') === 'ics') {
        // The calendar form is judged against text/calendar,
        // on the same terms as the CSV exports below.
        if (mediaQuality(accept, 'text/calendar') === 0) {
          throw notAcceptable(
            'this export is available as text/calendar '
              + '(format=ics) or application/json (format=json)',
            'accept',
          );
        }
      } else if (segments.length === 4
        && ((segments[1] === 'users' && segments[3] === 'statement')
          || (segments[1] === 'deals' && segments[3] === 'audit-log'))
        && url.searchParams.get('format') === 'csv') {
        // The routes with a non-JSON form: format=csv is
        // judged against text/csv, so a spreadsheet-bound
        // caller that refuses JSON still gets its file, and a
        // caller that refuses CSV is told so instead of being
        // handed bytes it said it cannot use. An invalid
        // format value falls through to the JSON rule here and
        // is refused as a 400 by the route itself.
        if (mediaQuality(accept, 'text/csv') === 0) {
          throw notAcceptable(
            'this export is available as text/csv '
              + '(format=csv) or application/json (format=json)',
            'accept',
          );
        }
      } else if (mediaQuality(accept, 'application/json') === 0) {
        throw notAcceptable(
          'this API serves application/json only',
          'accept',
        );
      }
      if (res.identityRefused
        && (method !== 'GET' || !res.gzipAccepted)) {
        throw notAcceptable(
          method === 'GET'
            ? 'responses are available with identity or gzip content coding'
            : 'mutation responses are sent with identity content ' +
              'coding only; do not refuse it in Accept-Encoding',
          'accept-encoding',
        );
      }
    }

    // Date preconditions are refused, never silently
    // dropped, on every route that answers -- after the
    // 404/405 shape is settled (an unknown path stays 404
    // and a wrong method 405 whatever headers ride along),
    // before any route acts on the request. /metrics and
    // OPTIONS are never conditional, as with the ETag
    // preconditions.
    if (method !== 'OPTIONS' && negotiable
      && negotiable.includes(rawMethod)
      && pathname !== '/metrics') {
      refuseDatePreconditions(req);
    }

    if (method === 'OPTIONS') {
      // Preflights already drew from the bucket above, like
      // the request they precede. An unknown path is a 404
      // like any other method, not a blanket 204 that makes a
      // mistyped URL look like a working endpoint. The
      // asterisk-form asks about the server as a whole, so it
      // answers every method the service speaks.
      if (url.asterisk) {
        res.setHeader(
          'allow',
          'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
        );
        res.writeHead(204);
        res.end();
        return;
      }
      const allowed = allowedMethods(pathname, segments);
      if (!allowed) {
        throw new HttpError(404, 'not_found', `no route for OPTIONS ${pathname}`);
      }
      res.setHeader('allow', [...allowed, 'OPTIONS'].join(', '));
      // The CORS method list applyCors set before routing
      // names every method the service speaks; on a
      // preflight that is the answer the browser judges
      // the coming request by, so a DELETE preflight
      // against a read-only route passed CORS and only
      // then met the 405. Narrow it to this route's own
      // methods, the same set Allow names, whenever CORS
      // was granted at all.
      if (res.getHeader('access-control-allow-origin')) {
        res.setHeader(
          'access-control-allow-methods',
          [...allowed, 'OPTIONS'].join(', '),
        );
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // -- service info / health ------------------------------------
    if (method === 'GET' && pathname === '/') {
      requireKnownQuery(url.searchParams, []);
      sendJson(res, 200, {
        service: 'agent-escrow-backend',
        version: SERVICE_VERSION,
        contract: config.contractAddress,
        chain_id: config.chainId,
        source: source.kind,
        endpoints: [
          'GET /health',
          'GET /health/live',
          'GET /health/ready',
          'GET /metrics',
          'GET /api/openapi.json',
          'GET /api/stats',
          'GET /api/actionable?address=&limit=&offset=',
          'GET /api/deals?state=&buyer=&seller=&q=&tag=&min_amount_wei=&max_amount_wei=&deadline_before=&sort=&limit=&offset=&cursor=',
          'GET /api/deals/:id',
          'GET /api/deals/:id/template',
          'GET /api/deals/:id/delivery-history?milestone_index=',
          'GET /api/deals/:id/audit-log?format=json|csv',
          'GET /api/deals/:id/bids?limit=&offset=',
          'GET /api/deals/:id/tags',
          'GET /api/open?q=&tag=&min_amount_wei=&max_amount_wei=&deadline_before=&sort=&limit=&offset=&cursor=',
          'GET /api/price-guidance?tag=',
          'GET /api/users/:address/deals?limit=&offset=&cursor=',
          'GET /api/users/:address/statement?format=json|csv&role=&created_from=&created_to=',
          'GET /api/users/:address/following?limit=&offset=',
          'GET /api/users/:address/reminders?format=json|ics&horizon_seconds=&limit=&offset=',
          'GET /api/users/:address/batch-actions?action=',
          'GET /api/users/:address/saved-searches?limit=&offset=',
          'GET /api/users/:address/recommendations?limit=&offset=',
          'GET /api/sellers/:address',
          'GET /api/sellers/:address/reviews?limit=&offset=',
          'GET /api/sellers/:address/availability',
          'GET /api/buyers/:address',
          'GET /api/buyers/:address/spending-limits',
          'GET /api/activity?deal_id=&action=&limit=&offset=&cursor=',
          'POST /api/webhooks',
          'GET /api/webhooks?active=&limit=&offset=&cursor=',
          'GET /api/webhooks/:id',
          'PATCH /api/webhooks/:id',
          'DELETE /api/webhooks/:id',
          'POST /api/webhooks/:id/test',
          'GET /api/webhooks/:id/deliveries?status=&limit=&offset=&cursor=',
          'GET /api/webhooks/:id/deliveries/:delivery_id',
          'POST /api/webhooks/:id/deliveries/:delivery_id/redeliver',
          'HEAD <any GET route> (headers only, no body)',
        ],
      });
      return;
    }

    if (method === 'GET' && pathname === '/health/live') {
      requireKnownQuery(url.searchParams, []);
      sendJson(res, 200, {
        status: 'live',
        uptime_seconds: Math.floor(Date.now() / 1000) - startedAt,
      });
      return;
    }

    if (method === 'GET' && (pathname === '/health' || pathname === '/health/ready')) {
      requireKnownQuery(url.searchParams, []);
      const report = healthReport();
      const body = pathname === '/health/ready'
        ? {
            ...report.body,
            // Ready but degraded (activity gap, poison records):
            // HTTP 200 keeps traffic flowing, the status and
            // reasons still say the report is not clean.
            status: !report.ready
              ? 'not_ready'
              : report.body.reasons.length > 0
                ? 'degraded'
                : 'ready',
          }
        : report.body;
      sendJson(res, report.ready ? 200 : 503, body);
      return;
    }

    if (method === 'GET' && pathname === '/metrics') {
      requireKnownQuery(url.searchParams, []);
      sendMetrics(req, res);
      return;
    }

    // Machine-readable contract for client generators and agent
    // tool loaders. Public like service info: it describes the
    // routes (already listed at /) and this instance's contract
    // and chain, and carries no credentials or cached data.
    // Webhook operations declare the API-key requirement in the
    // document itself; serving the description does not weaken it.
    if (method === 'GET' && pathname === '/api/openapi.json') {
      requireKnownQuery(url.searchParams, []);
      sendJson(res, 200, openApiDocument);
      return;
    }

    // -- stats ------------------------------------------------------
    if (method === 'GET' && pathname === '/api/stats') {
      requireKnownQuery(url.searchParams, []);
      const cached = requireIndexed(res);
      sendJson(res, 200, {
        ...cached.stats,
        contract: config.contractAddress,
        chain_id: config.chainId,
        source: source.kind,
        updated_at: cached.updated_at,
      });
      return;
    }

    // -- actionable deadlines ---------------------------------------
    // Every deal/milestone whose deadline has lapsed (or whose
    // dispute can be judged now), with the contract method that
    // settles it: the keeper/agent polling surface, so nobody has
    // to re-derive the expiry rules from the full deal list. The
    // backend still only reads -- acting on an entry means calling
    // the named contract method from the caller's own wallet.
    if (method === 'GET' && pathname === '/api/actionable') {
      requireKnownQuery(
        url.searchParams, ['address', 'limit', 'offset', 'cursor'],
      );
      const { limit, offset, cursor } = parsePagination(url.searchParams);
      if (cursor !== undefined) {
        // The actionable set is a function of the clock; a keyset
        // cursor would promise a stable position across pages
        // that passing time (and other keepers settling entries)
        // does not honour. Offset paging, re-polled, is the deal.
        throw badRequest(
          'cursor is not supported for /api/actionable; page with limit and offset',
          'cursor',
        );
      }
      let address;
      if (url.searchParams.get('address')) {
        address = requireAddress(url.searchParams.get('address'), 'address');
        if (address === ZERO_ADDRESS) {
          throw badRequest('address must not be the zero address', 'address');
        }
      }
      requireIndexed(res);
      const page = store.listActionable({ limit, offset, address });
      setNextPageLink(res, pathname, url.searchParams, page, limit, offset);
      sendJson(res, 200, {
        actionable: page.actionable,
        total: page.total,
        limit,
        offset,
        has_more: page.has_more,
        next_cursor: null,
      });
      return;
    }

    // -- deals ------------------------------------------------------
    if (method === 'GET' && pathname === '/api/deals') {
      requireKnownQuery(
        url.searchParams,
        ['state', 'buyer', 'seller', 'limit', 'offset', 'cursor', ...DISCOVERY_PARAMS],
      );
      const { limit, offset, cursor } = parsePagination(url.searchParams);
      const filters = { limit, offset, cursor, ...parseDiscovery(url.searchParams) };
      const state = url.searchParams.get('state');
      if (state) {
        const upper = state.toUpperCase();
        if (!DEAL_STATES.includes(upper)) {
          throw badRequest(`state must be one of ${DEAL_STATES.join(', ')}`, 'state');
        }
        filters.state = upper;
      }
      if (url.searchParams.get('buyer')) {
        filters.buyer = requireAddress(url.searchParams.get('buyer'), 'buyer');
        if (filters.buyer === ZERO_ADDRESS) {
          throw badRequest('buyer must not be the zero address', 'buyer');
        }
      }
      if (url.searchParams.get('seller')) {
        filters.seller = requireAddress(url.searchParams.get('seller'), 'seller');
        // The zero address is the unassigned-seller
        // placeholder, and the seller filter only matches an
        // assigned seller, so this spelling could only ever
        // answer an empty page a caller reads as "no deals"
        // -- the same refusal every other address route
        // (users, sellers, buyers, actionable, webhook
        // filter) already gives it.
        if (filters.seller === ZERO_ADDRESS) {
          throw badRequest('seller must not be the zero address', 'seller');
        }
      }
      requireIndexed(res);
      const page = listPage(() => store.listDeals(filters));
      setNextPageLink(res, pathname, url.searchParams, page, limit, offset);
      sendJson(res, 200, {
        deals: page.deals,
        total: page.total,
        limit,
        offset,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/open') {
      requireKnownQuery(
        url.searchParams, ['limit', 'offset', 'cursor', ...DISCOVERY_PARAMS],
      );
      const { limit, offset, cursor } = parsePagination(url.searchParams);
      const discovery = parseDiscovery(url.searchParams);
      requireIndexed(res);
      const page = listPage(() => store.listDeals({
        limit, offset, cursor, openOnly: true, ...discovery,
      }));
      setNextPageLink(res, pathname, url.searchParams, page, limit, offset);
      sendJson(res, 200, {
        deals: page.deals,
        total: page.total,
        limit,
        offset,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
      });
      return;
    }

    if (
      method === 'GET' &&
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'deals'
    ) {
      requireKnownQuery(url.searchParams, []);
      const dealId = parseIdSegment(segments[2], 'deal id', 'id');
      requireIndexed(res);
      const deal = store.getDeal(dealId);
      if (!deal) throw new HttpError(404, 'not_found', `deal ${dealId} not found`, {}, 'id');
      sendJson(res, 200, { deal });
      return;
    }

    // -- deal template ------------------------------------------------
    // The reusable creation terms of one deal (repeat deal /
    // re-posted listing), derived from the mirrored deal with
    // the contract get_deal_template semantics (see
    // template.js), so it also serves deployments that predate
    // that view. Terms only: no state, evidence or dispute
    // history rides along.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'deals' &&
      segments[3] === 'template'
    ) {
      requireKnownQuery(url.searchParams, []);
      const dealId = parseIdSegment(segments[2], 'deal id', 'id');
      requireIndexed(res);
      const deal = store.getDeal(dealId);
      if (!deal) throw new HttpError(404, 'not_found', `deal ${dealId} not found`, {}, 'id');
      sendJson(res, 200, {
        template: buildDealTemplate(deal),
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- delivery version history -----------------------------------
    // Every landed submission of one milestone, oldest first,
    // derived from the mirrored deal with the contract
    // get_delivery_history semantics (see delivery-history.js),
    // so it also serves deployments that predate that view --
    // there only the standing version is known, flagged
    // complete: false. Origins and hashes only.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'deals' &&
      segments[3] === 'delivery-history'
    ) {
      requireKnownQuery(url.searchParams, ['milestone_index']);
      const dealId = parseIdSegment(segments[2], 'deal id', 'id');
      const rawIndex = url.searchParams.get('milestone_index');
      const milestoneIndex = rawIndex === null
        ? 0
        : parseIdSegment(rawIndex, 'milestone_index', 'milestone_index');
      requireIndexed(res);
      const deal = store.getDeal(dealId);
      if (!deal) throw new HttpError(404, 'not_found', `deal ${dealId} not found`, {}, 'id');
      const history = buildDeliveryHistory(deal, milestoneIndex);
      if (!history) {
        throw new HttpError(
          404, 'not_found',
          `deal ${dealId} has no milestone ${milestoneIndex}`,
          {}, 'milestone_index',
        );
      }
      sendJson(res, 200, {
        ...history,
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- deal audit trail export ----------------------------------
    // Every activity entry naming one deal, oldest first --
    // the chronological record behind the contract
    // get_deal_activity (interface 11), derived from the
    // indexed log so it also serves older deployments, as
    // JSON for tools or a CSV download for spreadsheets.
    // complete is false while the indexer still owes entries
    // (gap), skipped poison records, or pruned below a floor:
    // the trail served is then what is indexed, flagged as
    // such instead of dressed up as the whole record.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'deals' &&
      segments[3] === 'audit-log'
    ) {
      requireKnownQuery(url.searchParams, ['format']);
      const dealId = parseIdSegment(segments[2], 'deal id', 'id');
      const format = url.searchParams.get('format') || 'json';
      if (!['json', 'csv'].includes(format)) {
        throw badRequest('format must be json or csv', 'format');
      }
      requireIndexed(res);
      const deal = store.getDeal(dealId);
      if (!deal) throw new HttpError(404, 'not_found', `deal ${dealId} not found`, {}, 'id');
      // The whole trail in one read, bounded like the other
      // exports: past the cap the caller pages
      // /api/activity?deal_id= instead of receiving a
      // silently truncated audit record.
      const MAX_AUDIT_ENTRIES = 10000;
      const entries = store.dealActivity(dealId, MAX_AUDIT_ENTRIES + 1);
      if (entries.length > MAX_AUDIT_ENTRIES) {
        throw new HttpError(
          413,
          'export_too_large',
          `audit trail for deal ${dealId} is past the `
            + `${MAX_AUDIT_ENTRIES}-entry export cap; page `
            + '/api/activity?deal_id= instead',
        );
      }
      const status = store.activityStatus();
      const floor = Number(store.getMeta('activity_floor') ?? 0);
      const auditLog = buildAuditLog(entries, dealId, {
        complete: !status.gap && status.skipped_total === 0
          && floor === 0,
      });
      if (format === 'csv') {
        sendAuditLogCsv(res, auditLogCsv(auditLog), dealId);
      } else {
        sendJson(res, 200, {
          ...auditLog,
          contract: config.contractAddress,
          chain_id: config.chainId,
        });
      }
      return;
    }

    // -- budget-range bid book ------------------------------------
    // Every bid on one listing, placement order with statuses,
    // derived from the mirrored deal with the contract get_bids
    // semantics (see bids.js), plus the standing-bid summary a
    // buyer compares by. A fixed-price deal answers an empty
    // book with zero range fields, like the contract view.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'deals' &&
      segments[3] === 'bids'
    ) {
      requireKnownQuery(url.searchParams, ['limit', 'offset']);
      const dealId = parseIdSegment(segments[2], 'deal id', 'id');
      const { limit, offset } = parsePagination(
        url.searchParams, 50, 100,
      );
      requireIndexed(res);
      const deal = store.getDeal(dealId);
      if (!deal) throw new HttpError(404, 'not_found', `deal ${dealId} not found`, {}, 'id');
      const bidBook = buildBids(deal, { offset, limit });
      setOffsetPageLink(
        res, pathname, url.searchParams, bidBook.total, limit, offset,
      );
      sendJson(res, 200, {
        ...bidBook,
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- deal category tags ---------------------------------------
    // The buyer's public classification of one deal, derived
    // from the mirrored deal with the contract get_deal_tags
    // semantics (see deal-tags.js). An untagged deal answers
    // the empty list; the same labels ride in the deal
    // payload and match exactly under ?tag= discovery.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'deals' &&
      segments[3] === 'tags'
    ) {
      requireKnownQuery(url.searchParams, []);
      const dealId = parseIdSegment(segments[2], 'deal id', 'id');
      requireIndexed(res);
      const deal = store.getDeal(dealId);
      if (!deal) throw new HttpError(404, 'not_found', `deal ${dealId} not found`, {}, 'id');
      sendJson(res, 200, {
        ...buildDealTags(deal),
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- price guidance -------------------------------------------
    // The typical rate for one category tag (or the whole
    // board when tag is empty/absent), derived from the
    // mirrored deals with the contract get_price_guidance
    // semantics (see price-guidance.js): successfully
    // completed deals only (interface 21 sample), newest
    // scan window, per-buyer cap, and a
    // suggestion only once the sample clears its floors.
    // A tag spelling the contract would never store is a
    // 400, not an empty sample wearing a typo.
    if (method === 'GET' && pathname === '/api/price-guidance') {
      requireKnownQuery(url.searchParams, ['tag'], { allowEmpty: ['tag'] });
      const tag = normalizePriceGuidanceTag(
        url.searchParams.get('tag'),
      );
      if (tag === null) {
        throw badRequest(
          'tag must be one canonical category label '
            + '(2-24 lowercase letters, digits and single '
            + 'inner hyphens) or empty',
          'tag',
        );
      }
      requireIndexed(res);
      const page = store.listDeals({
        limit: PRICE_GUIDANCE_SCAN_LIMIT, offset: 0,
        sort: 'newest',
      });
      sendJson(res, 200, {
        ...buildPriceGuidance(page.deals, tag, {
          scannedDeals: Math.min(
            page.total, PRICE_GUIDANCE_SCAN_LIMIT,
          ),
        }),
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- recommended deals ----------------------------------------
    // The ranked live listings for one seller address,
    // derived from the mirrored deals with the contract
    // get_recommended_deals semantics (see
    // recommendations.js): personal points from
    // successfully completed / bid-on tags, repeat
    // buyers and typical amount,
    // generic points from freshness, competition and
    // runway, each row naming its reasons. The zero
    // address ranks generically, like the contract view.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      segments[3] === 'recommendations'
    ) {
      requireKnownQuery(url.searchParams, ['limit', 'offset']);
      const address = requireAddress(segments[2]);
      const { limit, offset } = parsePagination(
        url.searchParams, 50, 100,
      );
      requireIndexed(res);
      const page = store.listDeals({
        limit: RECOMMENDATION_SCAN_LIMIT, offset: 0,
        sort: 'newest',
      });
      const recommendations = buildRecommendations(page.deals, address, {
        offset,
        limit,
        now: Math.floor(Date.now() / 1000),
        scannedDeals: Math.min(
          page.total, RECOMMENDATION_SCAN_LIMIT,
        ),
      });
      setOffsetPageLink(
        res, pathname, url.searchParams, recommendations.total, limit, offset,
      );
      sendJson(res, 200, {
        ...recommendations,
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      segments[3] === 'deals'
    ) {
      requireKnownQuery(url.searchParams, ['limit', 'offset', 'cursor']);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      const { limit, offset, cursor } = parsePagination(url.searchParams);
      requireIndexed(res);
      const page = listPage(() => store.listDeals({ limit, offset, cursor, address }));
      setNextPageLink(res, pathname, url.searchParams, page, limit, offset);
      sendJson(res, 200, {
        address,
        deals: page.deals,
        total: page.total,
        limit,
        offset,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
      });
      return;
    }

    // -- statement export -------------------------------------------
    // The accounting view of one address: every milestone row
    // with its paid / refunded / locked split and role totals,
    // as JSON for tools or as a CSV download for spreadsheets.
    // Derived from the mirrored deals with the contract
    // get_user_statement semantics (see statement.js), so it
    // also serves deployments that predate that view. Totals
    // cover exactly the rows the filters keep.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      segments[3] === 'statement'
    ) {
      requireKnownQuery(
        url.searchParams,
        ['format', 'role', 'created_from', 'created_to'],
      );
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      const format = url.searchParams.get('format') || 'json';
      if (!['json', 'csv'].includes(format)) {
        throw badRequest('format must be json or csv', 'format');
      }
      const role = url.searchParams.get('role') || 'all';
      if (!['all', 'buyer', 'seller'].includes(role)) {
        throw badRequest('role must be all, buyer or seller', 'role');
      }
      const bound = (name) => {
        const raw = url.searchParams.get(name);
        if (raw === null) return undefined;
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          throw badRequest(
            `${name} must be a unix-second timestamp`, name,
          );
        }
        return Number(raw);
      };
      const createdFrom = bound('created_from');
      const createdTo = bound('created_to');
      if (createdFrom !== undefined && createdTo !== undefined
        && createdFrom > createdTo) {
        throw badRequest(
          'created_from must not be after created_to', 'created_from',
        );
      }
      requireIndexed(res);
      // The filtered history in one bounded read: an export
      // is not a page, but an unbounded one is a memory
      // lever. The cap judges the deals the role/date
      // filters keep (the predicate buildStatement itself
      // applies), so narrowing past it works as advised.
      const MAX_EXPORT_DEALS = 10000;
      const collected = collectExportDeals({ address }, (deal) => {
        const isBuyer = deal.buyer === address;
        const isSeller = deal.seller_assigned
          && deal.seller === address;
        if (!isBuyer && !isSeller) return false;
        const dealRole = isBuyer ? 'buyer' : 'seller';
        if (role !== 'all' && dealRole !== role) return false;
        const createdAt = deal.created_at || 0;
        if (createdFrom !== undefined && createdAt < createdFrom) {
          return false;
        }
        if (createdTo !== undefined && createdAt > createdTo) {
          return false;
        }
        return true;
      }, MAX_EXPORT_DEALS);
      if (collected.overCap) {
        throw new HttpError(
          413,
          'export_too_large',
          'statement covers more than '
            + `${MAX_EXPORT_DEALS} deals under these filters, `
            + 'past the export cap; narrow it '
            + 'with role, created_from and created_to',
        );
      }
      const statement = buildStatement(collected.deals, address, {
        role, createdFrom, createdTo,
      });
      if (format === 'csv') {
        sendStatementCsv(res, statementCsv(statement), address);
      } else {
        sendJson(res, 200, {
          ...statement,
          contract: config.contractAddress,
          chain_id: config.chainId,
        });
      }
      return;
    }

    if (
      method === 'GET' &&
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'sellers'
    ) {
      requireKnownQuery(url.searchParams, []);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      requireIndexed(res);
      sendJson(res, 200, store.sellerStats(address));
      return;
    }

    // -- saved sellers ----------------------------------------------
    // One follower's following list, newest follow first,
    // replayed from the indexed bookmark activity with the
    // contract get_following semantics (see following.js),
    // so it also serves deployments that predate that view
    // (their log simply carries no bookmarks yet). The page
    // limit mirrors the contract view's bound (100).
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      segments[3] === 'following'
    ) {
      requireKnownQuery(url.searchParams, ['limit', 'offset']);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      const { limit, offset } = parsePagination(url.searchParams, 50, 100);
      requireIndexed(res);
      const following = buildFollowing(
        store.followActivity({ actor: address }),
        address,
        { offset, limit },
      );
      setOffsetPageLink(
        res, pathname, url.searchParams, following.total, limit, offset,
      );
      sendJson(res, 200, {
        ...following,
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- saved searches ---------------------------------------------
    // One address's named board filters, newest-updated
    // first, replayed from the indexed saved-search
    // activity with the contract get_saved_searches
    // semantics (see saved-searches.js), so it also serves
    // deployments that predate that view (their log simply
    // carries no saved searches yet). Each row carries the
    // ready-made discovery path that runs it. The page
    // limit mirrors the contract view's bound (100).
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      segments[3] === 'saved-searches'
    ) {
      requireKnownQuery(url.searchParams, ['limit', 'offset']);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      const { limit, offset } = parsePagination(url.searchParams, 50, 100);
      requireIndexed(res);
      const savedSearches = buildSavedSearches(
        store.savedSearchActivity({ owner: address }),
        address,
        { offset, limit },
      );
      setOffsetPageLink(
        res, pathname, url.searchParams, savedSearches.total, limit, offset,
      );
      sendJson(res, 200, {
        ...savedSearches,
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- deadline reminders -----------------------------------------
    // One party's reminder schedule, soonest first: every
    // live deadline that party must act on inside the
    // horizon, with the 7-day / 1-day / 1-hour instants a
    // reminder fires -- derived from the mirrored deals
    // with the contract get_deadline_reminders semantics
    // (see reminders.js), so it also serves deployments
    // that predate that view. format=ics downloads the
    // whole schedule as a calendar file (one event per
    // deadline, an alarm at each lead instant); the JSON
    // form pages with limit/offset like the contract view.
    // The set is a function of the clock, so paging is
    // offset-only, re-polled -- no cursor.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      segments[3] === 'reminders'
    ) {
      requireKnownQuery(
        url.searchParams,
        ['format', 'horizon_seconds', 'limit', 'offset'],
      );
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      const format = url.searchParams.get('format') || 'json';
      if (!['json', 'ics'].includes(format)) {
        throw badRequest('format must be json or ics', 'format');
      }
      let horizonSeconds;
      const rawHorizon = url.searchParams.get('horizon_seconds');
      if (rawHorizon !== null) {
        if (!/^\d+$/.test(rawHorizon)
          || !Number.isSafeInteger(Number(rawHorizon))) {
          throw badRequest(
            'horizon_seconds must be a non-negative integer',
            'horizon_seconds',
          );
        }
        horizonSeconds = Number(rawHorizon);
      }
      const { limit, offset } = parsePagination(url.searchParams, 50, 100);
      requireIndexed(res);
      // The deals carrying a reminder in the horizon, in
      // one bounded read like the statement export: total
      // must count every reminder in the horizon, never a
      // truncated prefix, and a shorter horizon must be
      // able to bring an over-cap history under the cap.
      const MAX_REMINDER_DEALS = 10000;
      const nowSeconds = Math.floor(Date.now() / 1000);
      const collected = collectExportDeals({ address }, (deal) => (
        buildReminders([deal], address, {
          nowSeconds,
          horizonSeconds,
          offset: 0,
          limit: Number.MAX_SAFE_INTEGER,
        }).total > 0
      ), MAX_REMINDER_DEALS);
      if (collected.overCap) {
        throw new HttpError(
          413,
          'export_too_large',
          'reminders cover more than '
            + `${MAX_REMINDER_DEALS} deals in this horizon, `
            + 'past the cap; narrow horizon_seconds',
        );
      }
      const page = { deals: collected.deals };
      if (format === 'ics') {
        // A calendar export is the whole schedule, not a
        // page; bounded like the other exports.
        const schedule = buildReminders(page.deals, address, {
          nowSeconds, horizonSeconds,
          offset: 0, limit: Number.MAX_SAFE_INTEGER,
        });
        const MAX_REMINDER_EVENTS = 10000;
        if (schedule.total > MAX_REMINDER_EVENTS) {
          throw new HttpError(
            413,
            'export_too_large',
            `reminder schedule has ${schedule.total} deadlines, `
              + `past the ${MAX_REMINDER_EVENTS}-event export cap; `
              + 'narrow horizon_seconds',
          );
        }
        sendRemindersIcs(
          res, remindersToIcs(schedule, { nowSeconds }), address,
        );
      } else {
        const reminders = buildReminders(page.deals, address, {
          nowSeconds, horizonSeconds, offset, limit,
        });
        setOffsetPageLink(
          res, pathname, url.searchParams, reminders.total, limit, offset,
        );
        sendJson(res, 200, {
          ...reminders,
          contract: config.contractAddress,
          chain_id: config.chainId,
        });
      }
      return;
    }

    // -- bulk deal actions ------------------------------------------
    // One party's deals grouped by the housekeeping action
    // each is eligible for right now (cancel / expire /
    // accept_delivery), derived from the mirrored deals
    // with the contract batch_deal_actions semantics (see
    // batch-actions.js): each group carries its items with
    // amounts and ready-made chunks of at most 20 whose
    // items_json is the exact contract argument. The
    // backend still only reads -- acting on a chunk means
    // calling batch_deal_actions from the caller's wallet.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      segments[3] === 'batch-actions'
    ) {
      requireKnownQuery(url.searchParams, ['action']);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      const action = url.searchParams.get('action') || undefined;
      if (action !== undefined && !BATCH_ACTIONS.includes(action)) {
        throw badRequest(
          'action must be one of cancel, expire, accept_delivery',
          'action',
        );
      }
      requireIndexed(res);
      // Only deals eligible for a wanted action count
      // against the cap, like the statement's filtered
      // set: a long closed history must not refuse the
      // handful of deals a sweep can act on.
      const MAX_BATCH_DEALS = 10000;
      const batchNow = Math.floor(Date.now() / 1000);
      const collected = collectExportDeals({ address }, (deal) => (
        buildBatchActions([deal], address, {
          action, nowSeconds: batchNow,
        }).groups.some((group) => group.total > 0)
      ), MAX_BATCH_DEALS);
      if (collected.overCap) {
        throw new HttpError(
          413,
          'export_too_large',
          'batch actions cover more than '
            + `${MAX_BATCH_DEALS} eligible deals, past the cap`,
        );
      }
      sendJson(res, 200, {
        ...buildBatchActions(collected.deals, address, {
          action, nowSeconds: batchNow,
        }),
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- seller reviews ---------------------------------------------
    // The written buyer reviews on one seller's recorded
    // results, newest first with the seller's reply beside
    // each, derived from the mirrored deals with the contract
    // get_seller_reviews semantics (see reviews.js), so it
    // also serves deployments that predate that view. The
    // page limit mirrors the contract view's bound (100).
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'sellers' &&
      segments[3] === 'reviews'
    ) {
      requireKnownQuery(url.searchParams, ['limit', 'offset']);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      const { limit, offset } = parsePagination(url.searchParams, 50, 100);
      requireIndexed(res);
      // The seller's reviewed deals in one bounded read,
      // like the statement export: total must count every
      // review, never a silently truncated prefix, and an
      // unreviewed history past the cap must not refuse
      // the reviews that stand.
      const MAX_REVIEW_DEALS = 10000;
      const collected = collectExportDeals(
        { seller: address },
        (deal) => buildSellerReviews([deal], address).total > 0,
        MAX_REVIEW_DEALS,
      );
      if (collected.overCap) {
        throw new HttpError(
          413,
          'export_too_large',
          'reviews cover more than '
            + `${MAX_REVIEW_DEALS} reviewed deals, past the cap`,
        );
      }
      const reviews = buildSellerReviews(
        collected.deals, address, { offset, limit },
      );
      setOffsetPageLink(
        res, pathname, url.searchParams, reviews.total, limit, offset,
      );
      sendJson(res, 200, {
        ...reviews,
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- seller availability ----------------------------------------
    // One seller's standing unavailable mark, replayed from
    // the indexed availability activity with the contract
    // get_seller_availability semantics (see
    // availability.js), so it also serves deployments that
    // predate that view (their log carries no marks yet and
    // every seller reads as available). While the mark
    // stands no new commitment can form around the seller;
    // the row carries the return instant and public note a
    // buyer plans around.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'sellers' &&
      segments[3] === 'availability'
    ) {
      requireKnownQuery(url.searchParams, []);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      requireIndexed(res);
      sendJson(res, 200, {
        ...buildSellerAvailability(
          store.availabilityActivity({ seller: address }),
          address,
          Math.floor(Date.now() / 1000),
        ),
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    // -- buyer spending limits --------------------------------------
    // One buyer's standing per-deal and rolling-24-hour
    // caps, replayed from the indexed cap and creation
    // activity with the contract
    // get_buyer_spending_limits semantics (see
    // spending-limits.js), so it also serves deployments
    // that predate that view (their log carries no caps
    // and every buyer reads uncapped). A pending raise
    // rides in the row with the instant it lands.
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'buyers' &&
      segments[3] === 'spending-limits'
    ) {
      requireKnownQuery(url.searchParams, []);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      requireIndexed(res);
      sendJson(res, 200, {
        ...buildBuyerSpendingLimits(
          store.spendingActivity({ buyer: address }),
          address,
          Math.floor(Date.now() / 1000),
        ),
        contract: config.contractAddress,
        chain_id: config.chainId,
      });
      return;
    }

    if (
      method === 'GET' &&
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'buyers'
    ) {
      requireKnownQuery(url.searchParams, []);
      const address = requireAddress(segments[2]);
      if (address === ZERO_ADDRESS) throw badRequest('address must not be the zero address', 'address');
      requireIndexed(res);
      sendJson(res, 200, store.buyerStats(address));
      return;
    }

    // -- activity ---------------------------------------------------
    if (method === 'GET' && pathname === '/api/activity') {
      requireKnownQuery(
        url.searchParams,
        ['deal_id', 'action', 'limit', 'offset', 'cursor'],
      );
      const { limit, offset, cursor } = parsePagination(url.searchParams);
      const filters = { limit, offset, cursor };
      const dealId = url.searchParams.get('deal_id');
      if (dealId !== null && dealId !== '') {
        // -1 is a real filter value here, not a typo: the
        // deal-less payment_withdrawn entries carry
        // deal_id -1, and refusing the spelling made exactly
        // those entries unfilterable -- a client could see
        // them in the unfiltered log but never ask for them.
        // Any other negative is still a 400.
        if (dealId === '-1') {
          filters.dealId = -1;
        } else if (/^-\d+$/.test(dealId)) {
          throw badRequest(
            'deal_id must be a non-negative integer, or -1 for ' +
              'entries that belong to no deal',
            'deal_id',
          );
        } else {
          filters.dealId = parseIdSegment(dealId, 'deal_id');
        }
      }
      const action = url.searchParams.get('action');
      if (action) {
        // Exact contract action names only, like the state
        // filter: a typo ("deal_creatd") is a 400 naming the
        // allowed values, not an empty page a client reads
        // as "no such activity".
        if (!ACTIVITY_ACTIONS.includes(action)) {
          throw badRequest(
            `action must be one of ${ACTIVITY_ACTIONS.join(', ')}`,
            'action',
          );
        }
        filters.action = action;
      }
      requireIndexed(res);
      const page = listPage(() => store.listActivity(filters));
      setNextPageLink(res, pathname, url.searchParams, page, limit, offset);
      sendJson(res, 200, {
        activity: page.activity,
        total: page.total,
        limit,
        offset,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
      });
      return;
    }

    // -- webhooks ---------------------------------------------------
    if (method === 'POST' && pathname === '/api/webhooks') {
      requireWebhookAuth(req);
      requireKnownQuery(url.searchParams, []);
      refusePreconditions(req, 'POST /api/webhooks');
      const body = await readJsonBody(req);
      await withIdempotency(req, res, 'POST /api/webhooks', body, async ({ storeResponse }) => {
        // Strict field whitelist: a typo like "event" or
        // "addresses" must fail loudly instead of silently
        // subscribing with defaults the caller did not ask for.
        for (const field of Object.keys(body)) {
          if (!['url', 'events', 'address', 'secret'].includes(field)) {
            throw badRequest(
              `unknown field "${field}"; allowed fields: url, events, address, secret`,
              field,
            );
          }
        }
        if (typeof body.url !== 'string' || !body.url) throw badRequest('url is required', 'url');
        const checked = validateWebhookUrl(body.url, config.webhookAllowPrivate, {
          requireHttps: config.webhookRequireHttps,
        });
        if (!checked.ok) throw badRequest(checked.message, 'url');

        const events = parseWebhookEvents(body) ?? DEFAULT_EVENTS;
        const address = parseWebhookAddress(body) ?? null;
        const maxWebhooks = config.maxWebhooks ?? 100;
        if (store.webhookCount() >= maxWebhooks) {
          throw new HttpError(
            409,
            'subscription_limit',
            `webhook subscription limit reached (${maxWebhooks}); delete one first`,
          );
        }
        const secret = parseWebhookSecret(body)
          ?? crypto.randomBytes(24).toString('hex');

        const webhookId = crypto.randomUUID();
        const createdAt = Math.floor(Date.now() / 1000);
        const result = {
          status: 201,
          payload: {
            ...publicWebhook({
              id: webhookId,
              url: checked.url,
              events,
              address,
              active: true,
              created_at: createdAt,
            }),
            secret,
          },
          resourceId: webhookId,
        };
        // Subscription and idempotency record commit together
        // (see withIdempotency), so a retry after a crash can
        // never create a second subscription for one key.
        store.transaction(() => {
          store.createWebhook({
            id: webhookId,
            url: checked.url,
            secret,
            events,
            address,
            createdAt,
          });
          storeResponse(result);
        });
        return result;
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/webhooks') {
      requireWebhookAuth(req);
      requireKnownQuery(url.searchParams, ['active', 'limit', 'offset', 'cursor']);
      const { limit, offset, cursor } = parsePagination(url.searchParams, 100, 200);
      const rawActive = url.searchParams.get('active');
      let active;
      if (rawActive !== null && rawActive !== '') {
        if (rawActive !== 'true' && rawActive !== 'false') {
          throw badRequest('active must be true or false', 'active');
        }
        active = rawActive === 'true';
      }
      // Same list envelope as deals/activity/deliveries:
      // offset paging keeps working, and has_more/next_cursor
      // let a client switch to keyset paging mid-list.
      const page = listPage(() => store.listWebhooks({ limit, offset, active, cursor }));
      setNextPageLink(res, pathname, url.searchParams, page, limit, offset);
      sendJson(res, 200, {
        webhooks: page.webhooks.map(publicWebhook),
        total: page.total,
        limit,
        offset,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
      });
      return;
    }

    // Only a known method on a known subscription shape enters
    // here. A wrong method on a known shape falls through to
    // the 405 below and an unknown shape to the 404, exactly as
    // on the collection route -- answering "webhook not found"
    // for PUT on a missing id but 405 for PUT on an existing
    // one would make the method verdict depend on existence.
    const webhookRoute =
      segments[0] === 'api' && segments[1] === 'webhooks' && (
        (segments.length === 3 && ['GET', 'PATCH', 'DELETE'].includes(method))
        || (segments.length === 4 && segments[3] === 'test' && method === 'POST')
        || (segments.length === 4 && segments[3] === 'deliveries' && method === 'GET')
        || (segments.length === 5 && segments[3] === 'deliveries' && method === 'GET')
        || (segments.length === 6 && segments[3] === 'deliveries'
          && segments[5] === 'redeliver' && method === 'POST')
      );
    if (webhookRoute) {
      const id = segments[2];
      // Auth before existence, so unauthenticated callers cannot
      // probe which webhook ids exist (401 vs 404).
      requireWebhookAuth(req);
      // A keyed PATCH/DELETE judges existence inside its
      // idempotent produce step: a retry replays the stored
      // response even after the subscription is gone, instead
      // of turning a completed write into a 404 the caller
      // cannot tell apart from "never happened". Every other
      // request (unkeyed writes included) keeps the existence
      // check here, before query/body validation.
      const keyedWrite = (method === 'PATCH' || method === 'DELETE')
        && req.headers['idempotency-key'] !== undefined;
      const webhook = keyedWrite ? null : store.getWebhook(id);
      if (!keyedWrite && !webhook) {
        throw new HttpError(404, 'not_found', 'webhook not found');
      }

      if (method === 'GET' && segments.length === 3) {
        requireKnownQuery(url.searchParams, []);
        sendJson(res, 200, publicWebhook(webhook));
        return;
      }
      if (method === 'PATCH' && segments.length === 3) {
        requireKnownQuery(url.searchParams, []);
        const body = await readJsonBody(req);
        // Idempotency-Key honoured like the POST routes: a
        // retry after a timeout replays the stored answer
        // instead of re-applying the edit over whatever changed
        // since (a replayed disable must not undo a later
        // re-enable). Validation runs inside produce, so a
        // replay is judged by the stored response, not by
        // re-validating under possibly changed config; a
        // validation error is not stored and can be fixed and
        // retried under the same key.
        await withIdempotency(
          req, res, `PATCH /api/webhooks/${id}`, body,
          async ({ storeResponse }) => {
            // Same strict whitelist as registration. At least
            // one field is required: an empty PATCH is a client
            // bug, not a no-op to bless with a 200.
            for (const field of Object.keys(body)) {
              if (!['url', 'events', 'address', 'active', 'secret'].includes(field)) {
                throw badRequest(
                  `unknown field "${field}"; allowed fields: url, events, address, active, secret`,
                  field,
                );
              }
            }
            if (Object.keys(body).length === 0) {
              throw badRequest(
                'at least one field is required: url, events, address, active, secret',
              );
            }
            const fields = {};
            if (body.url !== undefined) {
              if (typeof body.url !== 'string' || !body.url) {
                throw badRequest('url must be a non-empty string', 'url');
              }
              const checked = validateWebhookUrl(body.url, config.webhookAllowPrivate, {
                requireHttps: config.webhookRequireHttps,
              });
              if (!checked.ok) throw badRequest(checked.message, 'url');
              fields.url = checked.url;
            }
            const events = parseWebhookEvents(body);
            if (events !== undefined) fields.events = events;
            const address = parseWebhookAddress(body);
            if (address !== undefined) fields.address = address;
            if (body.active !== undefined) {
              if (typeof body.active !== 'boolean') {
                throw badRequest('active must be a boolean', 'active');
              }
              fields.active = body.active;
            }
            const secret = parseWebhookSecret(body);
            if (secret !== undefined) fields.secret = secret;

            // Disabling stops the subscription now, not at the
            // next restart: queued and in-flight deliveries are
            // cancelled and their rows settled as failed, exactly
            // as deletion stops them, but the subscription, its
            // secret and its log survive for re-enabling. Pending
            // retries of a still-active subscription pick up a
            // changed url/secret on their next attempt, since the
            // dispatcher re-reads the row before sending.
            //
            // Whether this PATCH disables -- and whether an
            // If-Match precondition still holds -- is judged on
            // the row as it stands inside the transaction, not a
            // copy read before the body arrived: a concurrent
            // PATCH may have re-enabled (or disabled, or deleted)
            // the subscription while this body was in flight, and
            // acting on the stale copy would either strand queued
            // rows behind a now-disabled subscription or cancel
            // deliveries of a re-enabled one. The update, the
            // cancellation and the idempotency record commit
            // together; only then is the dispatcher's in-memory
            // queue/timers/in-flight attempts cancelled, so a
            // rolled-back update never loses notifications it
            // failed to disable.
            let updated = null;
            let disabling = false;
            const result = store.transaction(() => {
              const fresh = store.getWebhook(id);
              if (!fresh) return null;
              requireIfMatch(req, fresh);
              requireIfNoneMatch(req, fresh);
              disabling = fields.active === false && fresh.active;
              if (disabling) {
                store.cancelPendingDeliveriesForWebhook(
                  id,
                  'cancelled: subscription disabled',
                );
              }
              updated = store.updateWebhook(id, fields);
              const payload = publicWebhook(updated);
              const outcome = { status: 200, payload, resourceId: id };
              storeResponse(outcome);
              return outcome;
            });
            if (!result) {
              throw new HttpError(404, 'not_found', 'webhook not found');
            }
            // Cancel in memory after the commit, before the
            // response: a replay never reaches produce, so it
            // cannot touch deliveries a later re-enable queued.
            if (disabling
                && typeof dispatcher.cancelSubscription === 'function') {
              dispatcher.cancelSubscription(id);
            }
            return result;
          },
        );
        return;
      }
      if (method === 'DELETE' && segments.length === 3) {
        requireKnownQuery(url.searchParams, []);
        // A keyed DELETE reads its (optional) body so the key
        // is bound to what was sent, like every other keyed
        // route; an unkeyed DELETE keeps ignoring any body, as
        // before. The stored response survives the deletion
        // (deleteWebhook preserves PATCH/DELETE records), so a
        // retry after a timeout replays the receipt -- same
        // deliveries_deleted -- instead of a 404 that reads as
        // "maybe it never happened". An unkeyed repeat still
        // answers 404.
        const body = req.headers['idempotency-key'] !== undefined
          ? await readOptionalJsonBody(req)
          : {};
        await withIdempotency(
          req, res, `DELETE /api/webhooks/${id}`, body,
          async ({ storeResponse }) => {
            // Cascade-delete in one transaction first (re-reading
            // inside it, so a concurrent DELETE answers 404
            // instead of a second success), then stop the
            // dispatcher's queued/in-flight deliveries:
            // cancelling in memory before the commit would drop
            // notifications for a subscription whose deletion
            // then rolled back.
            const result = store.transaction(() => {
              const fresh = store.getWebhook(id);
              if (!fresh) return null;
              requireIfMatch(req, fresh);
              requireIfNoneMatch(req, fresh);
              const total = store.listDeliveries(id, 1, 0).total;
              store.deleteWebhook(id);
              const outcome = {
                status: 200,
                payload: { deleted: true, id, deliveries_deleted: total },
                resourceId: id,
              };
              storeResponse(outcome);
              return outcome;
            });
            if (!result) {
              throw new HttpError(404, 'not_found', 'webhook not found');
            }
            if (typeof dispatcher.cancelSubscription === 'function') {
              dispatcher.cancelSubscription(id);
            }
            return result;
          },
        );
        return;
      }
      if (method === 'POST' && segments.length === 4 && segments[3] === 'test') {
        requireKnownQuery(url.searchParams, []);
        const body = await readOptionalJsonBody(req);
        for (const field of Object.keys(body)) {
          throw badRequest(`unknown field "${field}"; test takes no fields`, field);
        }
        checkPreconditionSyntax(req);
        await withIdempotency(req, res, `POST /api/webhooks/${id}/test`, body, async ({ storeResponse }) => {
          // Re-read: a PATCH may have disabled (or deleted)
          // the subscription while the body was in flight, and
          // queueing for a disabled one would strand the row
          // pending forever.
          const current = store.getWebhook(id);
          if (!current) throw new HttpError(404, 'not_found', 'webhook not found');
          if (!current.active) {
            throw new HttpError(
              409,
              'subscription_disabled',
              'webhook is disabled; re-enable it before sending a test delivery',
            );
          }
          requireIfMatch(req, current);
          requireIfNoneMatch(req, current);
          let result;
          try {
            // Delivery row and idempotency record commit
            // together; sending starts only after the commit.
            store.transaction(() => {
              const record = dispatcher.queueDelivery(current, 'webhook.test', {
                message: 'Test delivery from agent-escrow-backend',
                contract: config.contractAddress,
                chain_id: config.chainId,
              }, { kick: false });
              if (!record) {
                throw new HttpError(404, 'not_found', 'webhook not found');
              }
              // 202 with the delivery id, exactly like redeliver:
              // a failing receiver takes minutes to exhaust the
              // retry schedule, so the caller polls the delivery
              // log instead of holding this request open.
              result = {
                status: 202,
                payload: {
                  delivery_id: record.id,
                  status: record.status,
                  event: record.event,
                  sequence: record.seq,
                },
                resourceId: record.id,
              };
              storeResponse(result);
            });
          } catch (error) {
            if (error && error.code === 'WEBHOOK_PENDING_LIMIT') {
              throw pendingLimitError(error);
            }
            throw error;
          }
          dispatcher.kick();
          return result;
        });
        return;
      }
      if (method === 'GET' && segments.length === 4 && segments[3] === 'deliveries') {
        requireKnownQuery(url.searchParams, ['status', 'limit', 'offset', 'cursor']);
        const { limit, offset, cursor } = parsePagination(url.searchParams);
        const rawStatus = url.searchParams.get('status');
        let status;
        if (rawStatus !== null && rawStatus !== '') {
          if (!DELIVERY_STATUSES.includes(rawStatus)) {
            throw badRequest(`status must be one of ${DELIVERY_STATUSES.join(', ')}`, 'status');
          }
          status = rawStatus;
        }
        const page = listPage(
          () => store.listDeliveries(id, limit, offset, status, { cursor }),
        );
        setNextPageLink(res, pathname, url.searchParams, page, limit, offset);
        sendJson(res, 200, {
          deliveries: page.deliveries,
          total: page.total,
          limit,
          offset,
          has_more: page.has_more,
          next_cursor: page.next_cursor,
        });
        return;
      }
      if (method === 'GET' && segments.length === 5 && segments[3] === 'deliveries') {
        requireKnownQuery(url.searchParams, []);
        const delivery = store.getDelivery(segments[4]);
        // Same shape as one row of the delivery log (the stored
        // payload is the receiver's copy, not served back), and
        // a delivery of another subscription reads exactly like
        // a missing one, as on redeliver. This is the resource
        // the 202 Location header points at, so a caller polls
        // one delivery instead of scanning the paginated log.
        if (!delivery || delivery.webhook_id !== id) {
          throw new HttpError(404, 'not_found', 'delivery not found');
        }
        sendJson(res, 200, {
          id: delivery.id,
          webhook_id: delivery.webhook_id,
          event: delivery.event,
          deal_id: delivery.deal_id,
          status: delivery.status,
          attempts: delivery.attempts,
          seq: delivery.seq,
          last_status_code: delivery.last_status_code,
          last_error: delivery.last_error,
          created_at: delivery.created_at,
          delivered_at: delivery.delivered_at,
          next_attempt_at: delivery.next_attempt_at,
        });
        return;
      }
      if (
        method === 'POST' &&
        segments.length === 6 &&
        segments[3] === 'deliveries' &&
        segments[5] === 'redeliver'
      ) {
        requireKnownQuery(url.searchParams, []);
        const body = await readOptionalJsonBody(req);
        for (const field of Object.keys(body)) {
          throw badRequest(`unknown field "${field}"; redeliver takes no fields`, field);
        }
        checkPreconditionSyntax(req);
        await withIdempotency(
          req,
          res,
          `POST /api/webhooks/${id}/deliveries/${segments[4]}/redeliver`,
          body,
          async ({ storeResponse }) => {
            const original = store.getDelivery(segments[4]);
            // A delivery belonging to another subscription is
            // reported exactly like a missing one: ids are not
            // probeable across subscriptions.
            if (!original || original.webhook_id !== id) {
              throw new HttpError(404, 'not_found', 'delivery not found');
            }
            if (original.status === 'pending' || original.status === 'delivering') {
              throw new HttpError(
                409,
                'delivery_in_flight',
                `delivery is ${original.status}; redeliver once it settles`,
              );
            }
            const current = store.getWebhook(id);
            if (!current) throw new HttpError(404, 'not_found', 'webhook not found');
            if (!current.active) {
              throw new HttpError(
                409,
                'subscription_disabled',
                'webhook is disabled; re-enable it before redelivering',
              );
            }
            requireIfMatch(req, current);
            requireIfNoneMatch(req, current);
            let result;
            try {
              store.transaction(() => {
                const record = dispatcher.redeliver(current, original, { kick: false });
                if (!record) {
                  throw new HttpError(404, 'not_found', 'webhook not found');
                }
                // 202, not the settled result: with the default
                // retry schedule a failing receiver takes hours
                // to exhaust, so the caller polls the delivery log
                // instead of holding this request open.
                result = {
                  status: 202,
                  payload: {
                    delivery_id: record.id,
                    original_delivery_id: original.id,
                    status: record.status,
                    event: record.event,
                    sequence: record.seq,
                  },
                  resourceId: record.id,
                };
                storeResponse(result);
              });
            } catch (error) {
              if (error && error.code === 'WEBHOOK_PENDING_LIMIT') {
                throw pendingLimitError(error);
              }
              if (error && error.code === 'WEBHOOK_DELIVERY_DROPPED') {
                throw new HttpError(409, 'delivery_dropped', error.message);
              }
              throw error;
            }
            dispatcher.kick();
            return result;
          },
        );
        return;
      }
    }

    // -- mock-only demo trigger --------------------------------------
    if (method === 'POST' && pathname === '/api/dev/simulate') {
      // Mock-only, but still a mutation: when an API key is
      // configured, require it here too.
      requireWebhookAuth(req);
      if (source.kind !== 'mock' || typeof source.simulate !== 'function') {
        throw new HttpError(404, 'not_found', 'simulate is only available in mock mode');
      }
      requireKnownQuery(url.searchParams, []);
      refusePreconditions(req, 'POST /api/dev/simulate');
      const body = await readJsonBody(req);
      await withIdempotency(req, res, 'POST /api/dev/simulate', body, async () => {
        for (const field of Object.keys(body)) {
          if (field !== 'deal_id') {
            throw badRequest(`unknown field "${field}"; allowed fields: deal_id`, field);
          }
        }
        let dealId;
        if (body.deal_id !== undefined) {
          if (!Number.isSafeInteger(body.deal_id) || body.deal_id < 0) {
            throw badRequest('deal_id must be a non-negative integer', 'deal_id');
          }
          dealId = body.deal_id;
        }
        const deal = source.simulate(dealId);
        if (!deal) {
          throw new HttpError(409, 'no_transition', 'no mock deal can change state right now');
        }
        const result = await indexer.syncOnce();
        await dispatcher.drain();
        return {
          status: 200,
          payload: { simulated: true, deal: store.getDeal(deal.deal_id), sync: result },
          resourceId: String(deal.deal_id),
        };
      });
      return;
    }

    // Known path, wrong method: say so, with the Allow header
    // HTTP requires, instead of a misleading 404.
    const allowed = allowedMethods(pathname, segments);
    if (allowed) {
      throw new HttpError(
        405,
        'method_not_allowed',
        `${rawMethod} is not supported for ${pathname}`,
        { allow: [...allowed, 'OPTIONS'].join(', ') },
      );
    }
    throw new HttpError(404, 'not_found', `no route for ${rawMethod} ${pathname}`);
  }

  // One structured access-log line per request, and the
  // metrics increment that goes with it. Recorded when the
  // response is committed (res.end), not on socket 'finish':
  // the status is known then, a following /metrics scrape
  // already counts this request, and a client that stops
  // reading cannot hold the record hostage. A request whose
  // client vanishes before any response is recorded on close
  // with aborted: true. Logging must never break a response,
  // so a throwing logger is swallowed after the counters move.
  function recordAccess({ method, path, route, status, startedAtMs, requestId, clientRequestId, aborted }) {
    const durationMs = Math.round((performance.now() - startedAtMs) * 1000) / 1000;
    recordMetrics(method || 'UNKNOWN', route || 'unknown', status, durationMs);
    try {
      safeLogger.log(JSON.stringify({
        ts: new Date().toISOString(),
        level: 'info',
        event: 'access',
        method: method || null,
        path: path || null,
        status,
        duration_ms: durationMs,
        request_id: requestId,
        client_request_id: clientRequestId || null,
        ...(aborted ? { aborted: true } : {}),
      }));
    } catch {
      // A broken log sink is an operator problem, not a reason
      // to fail the request it was describing.
    }
  }

  const server = http.createServer();
  function onRequest(req, res, options) {
    const startedAtMs = performance.now();
    res.headOnly = req.method === 'HEAD';
    res.conditionalRead = req.method === 'GET' || req.method === 'HEAD';
    res.ifMatch = req.headers['if-match'];
    res.ifNoneMatch = req.headers['if-none-match'];
    const encoding = encodingVerdict(req.headers['accept-encoding']);
    res.gzipAccepted = encoding.gzip;
    res.identityRefused = encoding.identityRefused;
    res.routeTemplate = 'unknown';
    const requestId = crypto.randomUUID();
    const clientRequestId = clientRequestIdFor(req);
    // Security headers and ids first, before handle() can
    // throw: the earliest 400 (malformed URL, bad
    // percent-encoding) carries them like every other response.
    applySecurityHeaders(res);
    res.setHeader('x-request-id', requestId);
    if (clientRequestId) {
      res.setHeader('x-client-request-id', clientRequestId);
    }
    let recorded = false;
    const recordOnce = (status, aborted = false) => {
      if (recorded) return;
      recorded = true;
      recordAccess({
        method: req.method,
        path: accessLogPath(req),
        route: res.routeTemplate,
        status,
        startedAtMs,
        requestId,
        clientRequestId,
        aborted,
      });
    };
    const endResponse = res.end.bind(res);
    res.end = (...args) => {
      recordOnce(res.statusCode);
      return endResponse(...args);
    };
    // A client that disconnects mid-response surfaces as a
    // response 'error' (ECONNRESET); with no listener that is
    // an uncaught exception for what is routine client churn.
    res.on('error', () => {});
    // Track a client that goes away before the response
    // finishes. req.destroyed cannot say this: it is also true
    // after a request body was read to completion.
    let clientGone = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        // No response was committed: status 0 marks "client
        // went away" apart from any status actually sent.
        recordOnce(0, true);
      }
    });
    handle(req, res, options).catch((error) => {
      if (!(error instanceof HttpError)
          && (clientGone
            || (error && (error.code === 'ECONNRESET'
              || error.code === 'ERR_STREAM_PREMATURE_CLOSE')))) {
        // The client went away mid-request (a body read that
        // aborted, a reset socket): nobody is left to answer,
        // and logging it as an unhandled 500 would drown real
        // server faults in client churn.
        return;
      }
      if (error instanceof HttpError) {
        for (const [name, value] of Object.entries(error.headers || {})) {
          res.setHeader(name, value);
        }
        sendJson(res, error.status, {
          error: {
            code: error.code,
            type: errorTypeFor(error.status),
            // The field at fault, when one field is: capped
            // and sanitized like the message, since an unknown
            // field/parameter name is caller input echoed back.
            param: error.param
              ? sanitizeErrorMessage(String(error.param), 128) || null
              : null,
            // Capped and redacted like every other served error
            // message: some messages echo caller input.
            message: sanitizeErrorMessage(error.message),
            request_id: requestId,
          },
          request_id: requestId,
        });
      } else {
        safeLogger.error(
          `[server] unhandled error (request_id=${requestId}): ` +
            sanitizeErrorMessage(error),
        );
        sendJson(res, 500, {
          error: {
            code: 'internal_error',
            type: errorTypeFor(500),
            param: null,
            message: 'internal server error',
            request_id: requestId,
          },
          request_id: requestId,
        });
      }
    });
  }
  server.on('request', (req, res) => onRequest(req, res));
  // An Expect other than 100-continue never reaches the
  // request listener; without this, Node answers a bare 417
  // with no security headers, request id or error envelope.
  server.on('checkExpectation', (req, res) => {
    onRequest(req, res, { expectationFailed: true });
  });

  // Bound slow clients: headers within 10s, whole request 30s,
  // and a hard ceiling on simultaneous connections so a socket
  // flood is refused instead of buffered without bound.
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.maxConnections = config.maxConnections ?? 512;

  // Requests that never reach the request listener -- too
  // malformed to route (bad request line, oversized headers)
  // or a CONNECT, which Node hands over as a raw socket --
  // still answer in the same shape as every other response:
  // security headers, a server request id, the JSON error
  // envelope, metered and logged like any other request.
  // Node's defaults are a bare 400 and a silently destroyed
  // socket respectively. Metering draws from the API bucket
  // (no probe path was parsed, so none can be claimed), and
  // once the bucket is spent the refusal is the usual 429.
  function sendSocketError(socket, {
    method, status, code, message, param = null, extraHeaders = [],
  }) {
    const verdict = limiter.take(clientKeyFor(
      { socket, headers: {} }, config,
    ));
    const finalStatus = verdict.ok ? status : 429;
    const requestId = crypto.randomUUID();
    recordAccess({
      method,
      path: null,
      route: 'unknown',
      status: finalStatus,
      startedAtMs: performance.now(),
      requestId,
      clientRequestId: null,
    });
    if (!socket || socket.destroyed || !socket.writable) {
      if (socket) socket.destroy();
      return;
    }
    const body = JSON.stringify({
      error: {
        code: verdict.ok ? code : 'rate_limited',
        type: errorTypeFor(finalStatus),
        param: verdict.ok ? param : null,
        message: verdict.ok
          ? message
          : 'too many requests; slow down',
        request_id: requestId,
      },
      request_id: requestId,
    });
    const headers = [
      `HTTP/1.1 ${finalStatus} ${http.STATUS_CODES[finalStatus] || 'Error'}`,
      'connection: close',
      'content-type: application/json; charset=utf-8',
      `content-length: ${Buffer.byteLength(body)}`,
      'cache-control: no-store',
      `x-request-id: ${requestId}`,
      `x-ratelimit-limit: ${verdict.limit}`,
      `x-ratelimit-remaining: ${verdict.remaining}`,
      `x-ratelimit-reset: ${verdict.resetAtSeconds}`,
      ...(verdict.ok
        ? extraHeaders
        : [`retry-after: ${verdict.retryAfterSeconds}`]),
      ...Object.entries(SECURITY_HEADERS).map(
        ([name, value]) => `${name}: ${value}`,
      ),
      '',
      '',
    ].join('\r\n');
    socket.end(headers + body);
  }

  server.on('clientError', (error, socket) => {
    const tooLarge = error && error.code === 'HPE_HEADER_OVERFLOW';
    sendSocketError(socket, {
      method: null,
      status: tooLarge ? 431 : 400,
      code: tooLarge ? 'headers_too_large' : 'bad_request',
      message: tooLarge
        ? 'request headers are too large'
        : 'malformed HTTP request',
    });
  });

  // This service is an origin server, not a forward proxy:
  // CONNECT is refused with the methods it does speak,
  // never tunnelled, and never silently dropped.
  server.on('connect', (req, socket) => {
    sendSocketError(socket, {
      method: 'CONNECT',
      status: 405,
      code: 'method_not_allowed',
      message: 'CONNECT is not supported; this service is not a proxy',
      extraHeaders: [
        'allow: GET, HEAD, POST, PATCH, DELETE, OPTIONS',
      ],
    });
  });

  return server;
}

module.exports = {
  createServer, TokenBucketLimiter, clientKeyFor, normalizeClientKey,
  mediaQuality, encodingVerdict,
  MAX_OFFSET, SECURITY_HEADERS,
};
