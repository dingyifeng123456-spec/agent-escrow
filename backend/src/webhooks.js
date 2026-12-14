'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { sanitizeErrorMessage } = require('./errors');
const { parseRetryAfterMs } = require('./http-date');
const { isPlausibleHostname } = require('./normalize');

const KNOWN_EVENTS = [
  'deal.created',
  'deal.state_changed',
  'deal.updated',
  'activity',
  'webhook.test',
];
const DEFAULT_EVENTS = ['deal.created', 'deal.state_changed', 'deal.updated'];

// The one spelling a subscription's event set is stored and
// served in: a set, so repeats and order name nothing, and
// '*' already names every event written beside it. Without
// this the representation (and its ETag) moved under a PATCH
// that only reordered the list or spelled the wildcard out,
// so a read-modify-write client holding the previous
// validator lost to an edit that changed nothing it
// subscribed to -- the same set the idempotency hash
// already judged, now the set registration stores.
function canonicalWebhookEvents(events) {
  if (!Array.isArray(events)) return events;
  const set = new Set(events.filter((event) => typeof event === 'string'));
  return set.has('*') ? ['*'] : [...set].sort();
}

// Drops between terminal-log prunes inside one enqueue round,
// matching the store's retained finished-row bound
// (pruneDeliveries' default keep): the log then holds at most
// roughly twice that many finished rows at any point in a
// round, and the keep bound itself once the round ends.
const DROPPED_PRUNE_INTERVAL = 500;

// Largest delay setTimeout accepts. A longer delay overflows
// the 32-bit timer and fires after ~1 ms instead -- a retry
// scheduled weeks out (a far-future persisted
// next_attempt_at, a huge configured backoff) would send
// immediately. Long waits are therefore armed in segments
// of at most this length, re-checking the persisted
// schedule at each segment boundary.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

// Signing covers "<timestamp>.<body>" so a captured delivery cannot
// be replayed later: receivers check x-agent-escrow-timestamp is
// fresh (five minutes is a sane window) and recompute the HMAC.
// The two-argument form is the pre-timestamp scheme, kept only so
// old receiver code can be migrated deliberately; deliveries
// always send the timestamped form.
function signPayload(secret, body, timestampSeconds) {
  const signed =
    timestampSeconds === undefined ? body : `${timestampSeconds}.${body}`;
  return 'sha256=' + crypto.createHmac('sha256', secret).update(signed).digest('hex');
}

// Retry-After parsing (delta-seconds or a strict HTTP-date,
// capped at the retry-delay ceiling) lives in http-date.js,
// shared with the RPC retry in chain.js: the wait itself is
// a timer, not a held worker slot, so honouring an hour of
// Retry-After costs nothing but the delay.

// Delay before the next attempt: the jittered exponential
// backoff, but never sooner than a receiver's Retry-After
// asked for. Taking the maximum (rather than letting
// Retry-After replace the backoff) means a short Retry-After
// cannot shrink the schedule into a hammering loop, and a
// long one is honoured in full (already capped at parse time).
function retryDelayMs(attempt, baseMs, maxMs, retryAfterMs, random = Math.random) {
  // Fail closed on malformed schedule inputs: a NaN delay
  // persisted as next_attempt_at parks or stampedes the
  // delivery, so every input is bounded to a finite,
  // non-negative schedule before the jitter is applied.
  const tries = Number.isSafeInteger(attempt) && attempt >= 1
    ? attempt : 1;
  const base = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : 0;
  const ceiling = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : 0;
  const roll = typeof random === 'function' ? random() : NaN;
  const jitter = Number.isFinite(roll)
    ? Math.min(1, Math.max(0, roll)) : 0;
  const backoffCap = Math.min(base * 2 ** (tries - 1), ceiling);
  const backoff = backoffCap > 0 ? backoffCap * (0.5 + jitter * 0.5) : 0;
  const asked = Number.isFinite(retryAfterMs) && retryAfterMs > 0
    ? retryAfterMs : 0;
  return Math.max(backoff, asked);
}

function verifyPayload(secret, body, timestampSeconds, signature, options = {}) {
  // A receiver-side verifier must answer false, never throw
  // and never wave through, on malformed input: a NaN
  // tolerance made the freshness comparison false for every
  // timestamp (a captured delivery replayable forever), and
  // a non-string secret/body threw out of the HMAC instead
  // of refusing the delivery.
  if (!options || typeof options !== 'object') return false;
  const tolerance = options.toleranceSeconds ?? 300;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tolerance) || tolerance < 0
      || !Number.isFinite(now)) return false;
  if (typeof secret !== 'string' || secret === ''
      || (typeof body !== 'string' && !Buffer.isBuffer(body))
      || typeof signature !== 'string') return false;
  // The timestamp header is decimal epoch seconds as sent;
  // Number() would also accept hex, floats and padded
  // spellings the signer never produced. A leading zero is
  // the padded spelling that slipped the digit check: the
  // signature is computed over the canonical number, so a
  // captured header respelled "001765684800" verified
  // against a signature made for "1765684800" -- the one
  // spelling this verifier must insist on is the signer's.
  const tsText = typeof timestampSeconds === 'number'
    ? String(timestampSeconds)
    : timestampSeconds;
  if (typeof tsText !== 'string' || !/^(0|[1-9]\d*)$/.test(tsText)) {
    return false;
  }
  const ts = Number(tsText);
  if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > tolerance) {
    return false;
  }
  const expected = Buffer.from(signPayload(secret, body, ts));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ------------------------------------------------------------------
// SSRF guard
//
// A webhook URL is attacker-controlled input that makes this
// process issue requests, so the target is validated three times:
// the URL as written at registration, DNS answers before delivery,
// and again inside the connection's lookup callback, so the
// address that was checked is the address that is connected to
// (a name that rebinds between check and connect is still caught).
// ------------------------------------------------------------------

class SsrfBlockedError extends Error {
  constructor(message) {
    super(message);
    this.code = 'WEBHOOK_SSRF_BLOCKED';
  }
}

function ipv4Bytes(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
    ? bytes
    : null;
}

function ipv6Bytes(ip) {
  let text = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1.
  const v4 = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) {
    const bytes = ipv4Bytes(v4[1]);
    if (!bytes) return null;
    const hi = ((bytes[0] << 8) | bytes[1]).toString(16);
    const lo = ((bytes[2] << 8) | bytes[3]).toString(16);
    text = `${text.slice(0, v4.index)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part) =>
    part === '' ? [] : part.split(':').map((g) => parseInt(g, 16));
  let groups;
  if (halves.length === 2) {
    const left = parse(halves[0]);
    const right = parse(halves[1]);
    if (left.length + right.length > 7) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  } else {
    groups = parse(text);
  }
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) {
    return null;
  }
  const bytes = [];
  for (const group of groups) bytes.push(group >> 8, group & 0xff);
  return bytes;
}

function inPrefix(bytes, network, prefixBits) {
  const full = Math.floor(prefixBits / 8);
  for (let i = 0; i < full; i += 1) {
    if (bytes[i] !== network[i]) return false;
  }
  const rest = prefixBits % 8;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return (bytes[full] & mask) === (network[full] & mask);
}

// Non-public IPv4 ranges: "this host", RFC1918, CGNAT, loopback,
// link-local (cloud metadata lives here), IETF protocol
// assignments, documentation TEST-NETs, benchmarking, multicast,
// reserved and the limited broadcast address.
const BLOCKED_V4 = [
  [[0, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[127, 0, 0, 0], 8],
  [[169, 254, 0, 0], 16],
  [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 88, 99, 0], 24],
  [[192, 168, 0, 0], 16],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[224, 0, 0, 0], 4],
  [[240, 0, 0, 0], 4],
];

function isBlockedIpv4Bytes(bytes) {
  return BLOCKED_V4.some(([network, bits]) => inPrefix(bytes, network, bits));
}

// Non-public IPv6 ranges, including translation prefixes whose
// embedded IPv4 target cannot be trusted (NAT64, 6to4, Teredo):
// a receiver reachable only through translation is not a public
// webhook endpoint, so the whole prefix is refused.
const BLOCKED_V6 = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64 well-known prefix
  ['64:ff9b:1::', 48], // NAT64 local-use
  ['100::', 64], // discard-only
  ['2001::', 32], // Teredo
  ['2001:2::', 48], // benchmarking
  ['2001:db8::', 32], // documentation
  ['2001:10::', 28], // ORCHID (deprecated)
  ['2001:20::', 28], // ORCHIDv2
  ['2002::', 16], // 6to4
  // IETF protocol assignments (Teredo, benchmarking, ORCHID
  // and the anycast service addresses inside it): none of
  // these is a host that can serve a webhook receiver.
  ['2001::', 23],
  ['3fff::', 20], // documentation
  ['5f00::', 16], // SRv6 SIDs
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
].map(([network, bits]) => [ipv6Bytes(network), bits]);

function isBlockedIp(ip) {
  const text = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(text)) return isBlockedIpv4Bytes(ipv4Bytes(text));
  if (!net.isIPv6(text)) return true; // unparseable: refuse
  const bytes = ipv6Bytes(text);
  if (!bytes) return true;
  // IPv4-mapped and deprecated IPv4-compatible forms are judged by
  // the embedded IPv4 address (::ffff:127.0.0.1 reaches loopback).
  const head = bytes.slice(0, 12);
  const mapped = head.every((b, i) => (i < 10 ? b === 0 : b === 0xff));
  const compatible = head.every((b) => b === 0);
  if (mapped || compatible) return isBlockedIpv4Bytes(bytes.slice(12));
  // Only global unicast (2000::/3) can name a public
  // receiver. Everything outside it that is not already
  // listed above -- the unallocated 4000::/3 and 6000::/3
  // space, IPv4-translated ::ffff:0:0/96, future-use
  // prefixes -- is refused by construction rather than by
  // enumerating special ranges as they are assigned: a
  // blocklist judged 4000::1 and ::ffff:0:7f00:1 public.
  if ((bytes[0] & 0xe0) !== 0x20) return true;
  return BLOCKED_V6.some(([network, bits]) => inPrefix(bytes, network, bits));
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'instance-data',
  'instance-data-compute',
  'metadata',
  'metadata.google.internal',
]);
const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.intranet',
  '.home.arpa',
  '.lan',
  '.corp',
  '.home',
];

function isPrivateHost(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (net.isIP(host)) return isBlockedIp(host);
  return false;
}

const MAX_WEBHOOK_URL_CHARS = 2048;

// The one spelling a subscription's receiver URL is stored
// and served in. The URL parser already folds scheme/host
// case and the default port; what it leaves spelled two
// ways is the empty query marker ("/hook?" delivers the
// byte-identical request "/hook" does -- path plus search
// carries no "?") and percent-encoded unreserved
// characters ("%68ook", "?x=%7e"), with the hex case of a
// reserved encoding ("%2f" beside "%2F") naming the same
// bytes again. Stored as written, each spelling was a
// different representation: an equivalent PATCH moved the
// ETag a read-modify-write client held, and an equivalent
// creation retry hashed as a different write and
// conflicted instead of replaying -- the event-set
// canonicalisation, applied to the URL beside it. A
// reserved encoding stays encoded (an encoded slash is
// not a separator); only its hex case is folded.
function canonicalPercentEncoding(text) {
  return text.replace(/%([0-9a-fA-F]{2})/g, (match, hex) => {
    const ch = String.fromCharCode(Number.parseInt(hex, 16));
    return /[A-Za-z0-9\-._~]/.test(ch) ? ch : `%${hex.toUpperCase()}`;
  });
}

function canonicaliseWebhookUrl(url) {
  if (url.hostname.endsWith('.')) {
    url.hostname = url.hostname.replace(/\.+$/, '');
  }
  url.pathname = canonicalPercentEncoding(url.pathname);
  if (url.search) {
    url.search = canonicalPercentEncoding(url.search);
  } else {
    // Drop the empty query marker the parser preserves.
    url.search = '';
  }
  return url.toString();
}

// Canonical form of a stored receiver URL, for rows
// written before the spelling was normalised: they serve
// (and deliver to, and ETag as) the receiver they name,
// like the event set on read. A row that no longer parses
// serves as written; delivery-time validation refuses it.
function canonicalWebhookUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return rawUrl;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return rawUrl;
  }
  return canonicaliseWebhookUrl(url);
}

function validateWebhookUrl(rawUrl, allowPrivate, options = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_WEBHOOK_URL_CHARS) {
    return {
      ok: false,
      message: `url must be a string of at most ${MAX_WEBHOOK_URL_CHARS} characters`,
    };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(rawUrl)) {
    // The URL parser silently strips tabs/newlines and trims
    // spaces, which would deliver signed payloads to a host
    // spelled differently from the one the operator wrote.
    return { ok: false, message: 'url must be a valid URL' };
  }
  if (rawUrl.includes('#')) {
    // A fragment is never sent to a receiver, so one in the
    // registered URL is a paste error (or a token parked
    // where the operator thinks it will be delivered).
    // Stripping it silently -- the old behaviour -- stored
    // and delivered to a URL spelled differently from the
    // one registered, the same refusal the RPC URL config
    // and the request-target parser already give a fragment.
    return {
      ok: false,
      message: 'url must not contain a fragment (#...); ' +
        'fragments are never sent to the receiver',
    };
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, message: 'url must be a valid URL' };
  }
  // example.com. and example.com are the same host, but TLS
  // certificate checks and DNS pinning should see one spelling.
  if (url.hostname.endsWith('.')) {
    url.hostname = url.hostname.replace(/\.+$/, '');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: 'url must start with http:// or https://' };
  }
  // An '@' in the authority is userinfo even when it is
  // empty ("https://@hooks.example.com/...",
  // "https://:@hooks.example.com/..."): the URL parser
  // normalises those away, so url.username/password read
  // empty and the subscription registered under a spelling
  // different from the one written -- the same refusal a
  // non-empty credential gets, judged on the raw authority
  // span (an '@' in the path or query is ordinary data).
  const schemeEnd = rawUrl.indexOf('://');
  const authoritySpan = schemeEnd === -1
    ? ''
    : rawUrl.slice(schemeEnd + 3).split(/[/?#]/)[0];
  if (url.username || url.password || authoritySpan.includes('@')) {
    return { ok: false, message: 'url must not contain credentials' };
  }
  if (!isPlausibleHostname(url.hostname)) {
    // The URL parser accepts hosts no resolver will answer
    // for ("https://./", empty or over-long labels); refuse
    // at registration instead of failing every delivery.
    return { ok: false, message: 'url host is not a valid hostname' };
  }
  const requireHttps = options.requireHttps ?? !allowPrivate;
  if (!net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    // The URL parser also accepts labels no receiver can
    // stand behind ("exam!ple.com", "exam~ple.com"): outside
    // letters, digits, hyphen and underscore there is no DNS
    // name to resolve, local or public, and every delivery
    // would fail against a subscription that looked
    // registered -- the same refusal-at-registration as the
    // empty-label shape above. Where https is required the
    // bar is the LDH rule a CA issues for: an underscore or
    // hyphen-edged label ("_example.com", "-example.com")
    // can never carry a matching certificate, so TLS would
    // fail every attempt the same way. Plain-http shapes
    // keep the looser rule: a docker service name with an
    // underscore is a real receiver there.
    const labels = url.hostname.split('.');
    const labelOk = requireHttps
      ? (label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
      : (label) => /^[a-z0-9_-]+$/i.test(label);
    if (!labels.every(labelOk)) {
      return { ok: false, message: 'url host is not a valid hostname' };
    }
  }
  if (url.port && Number(url.port) === 0) {
    return { ok: false, message: 'url port 0 is not allowed for webhook delivery' };
  }
  if (!allowPrivate && isPrivateHost(url.hostname)) {
    return {
      ok: false,
      message:
        'url points at a private or loopback address; ' +
        'set WEBHOOK_ALLOW_PRIVATE=1 for local testing',
    };
  }
  if (!allowPrivate
      && !net.isIP(url.hostname.replace(/^\[|\]$/g, ''))
      && !url.hostname.includes('.')) {
    // A single-label name ("intranet", "hooks") is not a
    // public FQDN: it resolves, if at all, through the
    // resolver's search domains -- exactly the intranet
    // naming a public receiver must not depend on, and no
    // public CA issues for it. The DNS-answer check would
    // still catch a private answer at delivery; refusing at
    // registration says so where the operator can fix it.
    return {
      ok: false,
      message:
        'url host must be a fully qualified domain name or a ' +
        'public IP address; set WEBHOOK_ALLOW_PRIVATE=1 for ' +
        'local testing',
    };
  }
  if (requireHttps && url.protocol !== 'https:') {
    return {
      ok: false,
      message:
        'url must use https://; plain http receivers are only ' +
        'accepted for local testing with WEBHOOK_ALLOW_PRIVATE=1',
    };
  }
  if (!allowPrivate && url.port) {
    const port = Number(url.port);
    // Public receivers on privileged non-HTTPS ports are how a
    // webhook service becomes a port scanner; 443/8443 and
    // unprivileged ports stay available.
    if (port < 1024 && port !== 443) {
      return { ok: false, message: `url port ${port} is not allowed for webhook delivery` };
    }
  }
  return { ok: true, url: canonicaliseWebhookUrl(url) };
}

async function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

// Resolve a hostname and refuse if any answer is non-public: a
// name with one public and one private record must not be usable
// to reach the private one. Returns the validated answers.
// With allowPrivate (local testing) the answers are still
// resolved and returned -- the connection's lookup callback
// connects to exactly these -- only the private-address
// refusal is skipped. Returning no answers there made every
// hostname receiver (http://localhost:PORT/...) fail at
// connect time while IP-literal receivers worked.
async function resolveAndValidate(hostname, options = {}) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!options.allowPrivate && isPrivateHost(host)) {
    throw new SsrfBlockedError(`webhook target ${host} is a private or reserved address`);
  }
  if (net.isIP(host)) {
    return [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  }
  const lookup = options.lookupImpl || defaultLookup;
  const timeoutMs = options.timeoutMs || 5000;
  let timer;
  const answers = await Promise.race([
    Promise.resolve().then(() => lookup(host)),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`DNS lookup for ${host} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      if (timer.unref) timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
  const list = (Array.isArray(answers) ? answers : [answers])
    .map((entry) =>
      typeof entry === 'string' ? { address: entry, family: net.isIPv6(entry) ? 6 : 4 } : entry,
    )
    .filter((entry) => entry && entry.address);
  if (list.length === 0) throw new Error(`DNS lookup for ${host} returned no addresses`);
  if (options.allowPrivate) return list;
  for (const entry of list) {
    if (isBlockedIp(entry.address)) {
      throw new SsrfBlockedError(
        `webhook target ${host} resolves to a private or reserved address (${entry.address})`,
      );
    }
  }
  return list;
}

// POST with the DNS answer pinned: the lookup callback re-resolves
// and re-validates, and the socket connects to exactly that answer
// while TLS still verifies the original hostname.
//
// The attempt deadline is enforced here as well as by the
// caller's AbortSignal: a receiver that answers 101 Switching
// Protocols hands the socket to an 'upgrade' event the abort
// no longer reaches, so signal-only bounding left that
// delivery (and its concurrency slot) hanging forever. The
// timer below destroys the socket itself, and an upgrade
// answer settles at once as the 1xx status it is.
function postWebhook(urlString, { headers, body, timeoutMs, allowPrivate, lookupImpl, signal }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch (error) {
      reject(error);
      return;
    }
    const transport = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    let answered = null;
    let socket = null;
    let timer = null;
    let settled = false;
    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const settleReject = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    };
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        servername: net.isIP(hostname) ? undefined : hostname,
        signal,
        // http.request does not forward a lookup option to the
        // socket, so connect explicitly: the lookup callback
        // re-resolves and re-validates, and the socket uses
        // exactly that answer (TLS still verifies the hostname).
        createConnection: (connectOptions, callback) => {
          let settled = false;
          const done = (error, socket) => {
            if (settled) return;
            settled = true;
            callback(error, socket);
          };
          const lookup = (host, lookupOptions, lookupCallback) => {
            resolveAndValidate(host, { allowPrivate, lookupImpl, timeoutMs })
              .then((answers) => {
                if (lookupOptions && lookupOptions.all) {
                  lookupCallback(null, answers);
                } else {
                  lookupCallback(null, answers[0].address, answers[0].family);
                }
              })
              .catch((error) => lookupCallback(error));
          };
          socket =
            url.protocol === 'https:'
              ? tls.connect(
                  {
                    host: hostname,
                    port: Number(url.port || 443),
                    servername: net.isIP(hostname) ? undefined : hostname,
                    lookup,
                  },
                  () => done(null, socket),
                )
              : net.connect(
                  { host: hostname, port: Number(url.port || 80), lookup },
                  () => done(null, socket),
                );
          socket.on('error', (error) => done(error));
          return socket;
        },
      },
      (response) => {
        // The status line is the receiver's answer. The body
        // is drained (bounded) so the socket closes cleanly,
        // but a body that stalls past the attempt timeout must
        // not turn an acknowledged 2xx into a failed attempt
        // that retries and redelivers: once headers arrive,
        // an abort settles with that status.
        answered = {
          status: response.statusCode,
          retryAfter: response.headers['retry-after'],
        };
        let received = 0;
        response.on('data', (chunk) => {
          received += chunk.length;
          // The body is not needed; do not let a receiver stream
          // an unbounded response into the delivery.
          if (received > 64 * 1024) response.destroy();
        });
        const done = () => settleResolve(answered);
        response.on('end', done);
        response.on('close', done);
        response.on('error', done);
      },
    );
    // A protocol upgrade is not a delivery acknowledgement:
    // settle with its 1xx status (the dispatcher treats 1xx
    // as a final, non-retryable answer) and drop the socket
    // the receiver now expects to speak another protocol on.
    request.on('upgrade', (response, upgradeSocket) => {
      answered = {
        status: response.statusCode,
        retryAfter: response.headers['retry-after'],
      };
      if (upgradeSocket) upgradeSocket.destroy();
      settleResolve(answered);
    });
    request.on('error', (error) => {
      if (answered) settleResolve(answered);
      else settleReject(error);
    });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (socket) socket.destroy();
        request.destroy();
        if (answered) {
          settleResolve(answered);
        } else {
          const error = new Error(
            `webhook delivery timed out after ${timeoutMs}ms`,
          );
          error.code = 'ETIMEDOUT';
          settleReject(error);
        }
      }, timeoutMs);
      if (timer.unref) timer.unref();
    }
    request.end(body);
  });
}

function matchesSubscription(webhook, event, deal, eventSet = null, data = null) {
  // eventSet is the round-cached Set form of webhook.events, so
  // a round with many events does not rescan the array (twice)
  // for every event/subscription pair.
  const subscribed = eventSet
    ? eventSet.has(event) || eventSet.has('*')
    : webhook.events.includes(event) || webhook.events.includes('*');
  if (!subscribed) {
    return false;
  }
  if (webhook.address) {
    // An address-filtered subscription must not receive events
    // whose deal is unknown; that would leak other users' activity.
    // The deal-less activities name their parties without a
    // deal: payment_withdrawn names its payee in the detail,
    // and a saved-seller bookmark (seller_followed /
    // seller_unfollowed) names the seller there with the
    // follower as actor -- either party matches, so a seller
    // hears about a new follower and the follower hears
    // their own bookmark land. Nobody else does.
    if (!deal) {
      const activity = data && data.activity ? data.activity : null;
      const detail = activity ? String(activity.detail || '') : '';
      const wanted = webhook.address.toLowerCase();
      const named = /(?:^|\s)(?:payee|seller|buyer|owner)=(0x[0-9a-fA-F]{40})(?:\s|$)/
        .exec(detail);
      if (named && named[1].toLowerCase() === wanted) return true;
      const actor = activity && typeof activity.actor === 'string'
        ? activity.actor.toLowerCase()
        : '';
      return (activity
        && (activity.action === 'seller_followed'
          || activity.action === 'seller_unfollowed'
          // An availability mark is the seller's own: the
          // detail names them (matched above) and the actor
          // is them, so their subscription hears it land
          // and clear. Nobody else's does.
          || activity.action === 'seller_availability_set'
          || activity.action === 'seller_availability_cleared'
          // A spending cap is the buyer's own the same way:
          // the detail names them (matched above) and the
          // actor is them, so their subscription hears a
          // cap land, pend or clear. Nobody else's does.
          || activity.action === 'buyer_spending_limits_set'
          || activity.action === 'buyer_spending_limits_cleared'
          // A saved search is the owner's own the same way:
          // the detail names them (matched above) and the
          // actor is them, so their subscription hears it
          // save, revise or delete. Nobody else's does.
          || activity.action === 'search_saved'
          || activity.action === 'search_deleted')
        && actor === wanted);
    }
    const wanted = webhook.address.toLowerCase();
    const buyer = typeof deal.buyer === 'string'
      ? deal.buyer.toLowerCase() : null;
    const seller = typeof deal.seller === 'string'
      ? deal.seller.toLowerCase() : null;
    // The seller field only names a party once a seller is
    // assigned: on an open listing it is a placeholder (or a
    // stale pre-assignment value), so matching it would notify
    // an address with no relation to the deal. The buyer is a
    // party from creation.
    const isParty = buyer === wanted
      || (deal.seller_assigned === true && seller === wanted);
    if (isParty) return true;
    // A bidder is not a party yet -- the seller field is
    // still the placeholder while bids stand -- but a
    // budget-range bid names its parties without one: the
    // bidder is the actor on bid_placed / bid_withdrawn and
    // the named seller on bid_accepted / bid_rejected
    // (interface 25), so either hears their own bid land,
    // lapse, win or be declined. The buyer already
    // matched as a party above; nobody else does.
    const activity = data && data.activity ? data.activity : null;
    if (activity && (activity.action === 'bid_placed'
      || activity.action === 'bid_withdrawn'
      || activity.action === 'bid_rejected'
      || activity.action === 'bid_accepted')) {
      const actor = typeof activity.actor === 'string'
        ? activity.actor.toLowerCase()
        : '';
      if (actor === wanted) return true;
      const named = /(?:^|\s)seller=(0x[0-9a-fA-F]{40})(?:\s|$)/
        .exec(String(activity.detail || ''));
      if (named && named[1].toLowerCase() === wanted) return true;
    }
    return false;
  }
  return true;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }
  });
}

// Outbox dispatcher. Delivery rows are written to SQLite first
// (by the indexer, inside the same transaction as the snapshot
// diff; or by enqueue() for ad-hoc events) and only then sent, so
// a crash between commit and send loses nothing: recover() on
// startup re-queues pending rows. Delivery is at-least-once;
// receivers dedupe on the delivery id and order by sequence.
class WebhookDispatcher {
  constructor(store, config, deps = {}) {
    this.store = store;
    this.config = config;
    if (typeof deps === 'function') deps = { fetchImpl: deps };
    this.fetchImpl = deps.fetchImpl || null;
    this.lookupImpl = deps.lookupImpl || null;
    this.logger = deps.logger || console;
    this.concurrency = Math.max(1, config.webhookConcurrency || 5);
    this.queue = [];
    this.queued = new Set();
    this.active = new Map(); // delivery id -> promise
    this.controllers = new Map(); // delivery id -> AbortController
    this.activeWebhooks = new Map(); // delivery id -> webhook id
    this.cancelled = new Set(); // delivery ids cancelled by deletion
    this.waiters = new Map(); // delivery id -> [resolve]
    // Deliveries waiting out a retry backoff: id -> {timer,
    // webhookId, nextAttemptAt}. The row stays 'pending' in the
    // outbox with next_attempt_at persisted, and the concurrency
    // slot is released, so a receiver that is down for minutes
    // cannot starve every other subscription -- and a restart
    // during the wait re-arms the remaining delay from the row
    // instead of retrying immediately.
    this.delayed = new Map();
    // Deliveries whose backoff timer has fired in this
    // process: id -> webhook id. next_attempt_at is stored in
    // epoch seconds (rounded up), so the persisted due time
    // can sit up to a second past the exact delay the timer
    // waited; this marker tells _process the wait is over
    // instead of re-deriving it from the rounded second and
    // parking the retry until the next second boundary. A
    // restart loses the marker and re-arms from the row,
    // landing at most that fraction of a second late, never
    // early.
    this.due = new Map();
    this.queuedWebhooks = new Map(); // delivery id -> webhook id
    // Queued count per subscription (plus ids queued without
    // a known owner), maintained by _queue/_dequeue -- every
    // queue mutation goes through one of the two. kick()
    // reads it to tell "every queued delivery belongs to a
    // subscription already in flight" in O(concurrency)
    // instead of scanning the whole queue for a non-busy
    // owner on every start: at the configured bounds (100
    // subscriptions x 1000 pending) that scan made draining
    // a backlog quadratic in its size.
    this.queuedOwnerCounts = new Map(); // webhook id -> queued count
    this.queuedUnknownOwners = 0;
    // True while the outbox holds pending rows beyond the
    // per-subscription in-memory cap (a backlog written before
    // the cap existed, or under a higher one): kick() refills
    // the queue from the outbox as slots free up instead of
    // loading every pending id into memory at recovery.
    this.outboxBacklog = false;
    this.stopping = false;
    // Startup hold, set by app.js until the first sync has
    // validated the cache: the server binds before that sync,
    // so a management request (a test ping, say) can arrive
    // while recovered rows are queued but not yet cleared to
    // send. kick() is a no-op while held, so no caller can
    // flush the recovered queue early; rows enqueued during
    // the hold simply wait behind it.
    this.held = false;
  }

  _maxPending() {
    return this.config.webhookMaxPendingPerWebhook ?? 1000;
  }

  _maxAttempts() {
    return this.config.webhookMaxAttempts || 10;
  }

  // A pending/delivering row whose attempt count already
  // reached the cap (the process died or shutdown interrupted
  // the last attempt, or the cap was lowered between restarts)
  // is finished, not owed another send: recovery marks it
  // failed instead of delivering past the configured maximum.
  // Returns true when the row was settled this way.
  _failIfExhausted(record) {
    if (record.attempts < this._maxAttempts()) return false;
    record.status = 'failed';
    record.next_attempt_at = null;
    if (!record.last_error) {
      record.last_error =
        `attempts exhausted (${record.attempts}/${this._maxAttempts()})`;
    }
    this.store.recordDelivery(record);
    this._prune(record.webhook_id);
    return true;
  }

  // A row still 'delivering' when recovery/refill/_process
  // picks it up is an attempt whose outcome was never
  // recorded: the process died, was killed, or shutdown
  // interrupted it mid-send. That attempt may never have
  // reached the receiver, so it must not consume the last
  // retry: hand the attempt back (attempts decremented,
  // persisted as pending) and let the retry reuse its number.
  // Rows with a recorded outcome are 'pending' (backoff),
  // 'delivered' or 'failed', never 'delivering', so this only
  // fires for the interrupted case. Returns true when a row
  // was restored.
  _restoreInterruptedAttempt(record) {
    if (!record || record.status !== 'delivering') return false;
    if (record.attempts > 0) record.attempts -= 1;
    record.status = 'pending';
    record.last_error =
      'interrupted: previous attempt outcome unknown; retrying';
    this.store.recordDelivery(record);
    return true;
  }

  // True when a delivery must not be sent or recorded: the
  // subscription was deleted, disabled, or this delivery was
  // cancelled in memory. Checked before every attempt and
  // again before recording an attempt's result, because a
  // PATCH/DELETE can land while a send is in flight and its
  // transaction has already settled (or cascade-deleted) the
  // row -- recording over it would resurrect a cancelled
  // delivery as delivered/failed with the wrong reason.
  _subscriptionGone(id, webhookId) {
    if (this.cancelled.has(id)) return true;
    const webhook = this.store.getWebhook(webhookId);
    return !webhook || !webhook.active;
  }

  _pendingLimitError(webhookId) {
    const error = new Error(
      `webhook ${webhookId} already has ${this._maxPending()} pending ` +
        'deliveries; refusing to queue more until the receiver drains',
    );
    error.code = 'WEBHOOK_PENDING_LIMIT';
    return error;
  }

  // One enqueue round's shared reads: the subscription list
  // and pending counts are loaded once and then maintained
  // locally as rows are written. The round is synchronous, so
  // nothing can delete a subscription or allocate a sequence
  // underneath it; that is what makes the per-round caches
  // sound -- webhook objects and their event sets, the next
  // sequence per subscription (read from the store once, then
  // incremented locally as rows land), and the serialized
  // event data (one JSON.stringify per event, however many
  // subscriptions receive it). Without them a round of E
  // events for W subscriptions paid E*W subscription re-reads,
  // MAX(seq) queries and data serializations.
  _enqueueRound() {
    const webhooks = this.store.activeWebhooks();
    return {
      webhooks,
      webhookById: new Map(webhooks.map((webhook) => [webhook.id, webhook])),
      eventSets: new Map(
        webhooks.map((webhook) => [webhook.id, new Set(webhook.events)]),
      ),
      sequences: new Map(),
      dataJson: new WeakMap(),
      pending: this.store.pendingDeliveryCounts(),
      cap: this._maxPending(),
      dropped: 0,
      // Drops since the terminal log was last pruned, per
      // subscription: a dropped row is a finished row (with
      // its full payload retained), and a receiver that stays
      // down at the pending cap would otherwise mint one per
      // event forever (no delivery settles, so the
      // settle-time prune never runs).
      dropsSincePrune: new Map(),
    };
  }

  // Prune the terminal log for every subscription that
  // dropped in this round. Called at the end of a round (and
  // periodically inside a long one, see enqueue), so the
  // retained finished rows (dropped rows keep their full
  // payload, so the keep bound is also the storage bound)
  // stay at the store's keep bound however long the receiver
  // stays down. The newest dropped row is always among the
  // retained rows, so the sequence gap stays visible in the
  // log, MAX(seq) never moves backwards, and that row can
  // still be redelivered once the queue drains.
  _pruneDropped(round) {
    for (const [webhookId, drops] of round.dropsSincePrune) {
      if (drops > 0) this._prune(webhookId);
      round.dropsSincePrune.set(webhookId, 0);
    }
  }

  // Serialized event data, cached for the round. The delivery
  // body embeds this verbatim; only the id/sequence header
  // around it differs per subscription.
  _roundDataJson(round, data) {
    if (data !== null && (typeof data === 'object' || typeof data === 'function')) {
      let json = round.dataJson.get(data);
      if (json === undefined) {
        json = JSON.stringify(data);
        round.dataJson.set(data, json);
      }
      return json;
    }
    return JSON.stringify(data);
  }

  // The stored/sent delivery body: byte-identical to
  // JSON.stringify({id, event, sequence, created_at, data})
  // with the data part taken from the round cache instead of
  // re-serialized per subscription. A dropped row carries the
  // same envelope plus a dropped marker and the full data, so
  // redeliver can resend exactly what would have gone out;
  // the marker never reaches a receiver, because redelivery
  // builds a fresh envelope without it.
  _deliveryBody({ id, event, sequence, createdAt, serializedData, dropped = false }) {
    if (serializedData === undefined && !dropped) {
      return JSON.stringify({
        id, event, sequence, created_at: createdAt,
      });
    }
    const dataPart = serializedData === undefined ? 'null' : serializedData;
    return `{"id":${JSON.stringify(id)},"event":${JSON.stringify(event)},` +
      `"sequence":${sequence},"created_at":${createdAt}` +
      `${dropped ? ',"dropped":true' : ''},"data":${dataPart}}`;
  }

  // Write one outbox row per matching subscription. With
  // kick:false the caller owns starting delivery (the indexer
  // kicks only after its transaction commits). A caller
  // enqueueing a whole round passes its shared round context
  // so the subscription list is read once per round, not once
  // per event.
  enqueue(event, data, { kick = true, _round = null } = {}) {
    const round = _round || this._enqueueRound();
    const deal = data && data.deal ? data.deal : null;
    const records = [];
    let dataJson;
    let dataJsonReady = false;
    for (const webhook of round.webhooks) {
      if (!matchesSubscription(webhook, event, deal, round.eventSets.get(webhook.id), data)) {
        continue;
      }
      if (!dataJsonReady) {
        dataJson = this._roundDataJson(round, data);
        dataJsonReady = true;
      }
      if ((round.pending.get(webhook.id) || 0) >= round.cap) {
        round.dropped += 1;
        // Burn a sequence number with a dropped row: receivers
        // detect the loss as a sequence gap instead of seeing a
        // continuous stream that silently skipped a state
        // change. The row keeps the full payload (the same
        // envelope a queued delivery would carry, plus the
        // dropped marker), so once the queue drains the
        // operator can redeliver it instead of reconciling
        // state from the API by hand. It is a finished row, so
        // the terminal-log prune bounds how many such payloads
        // are retained per subscription.
        const sequence = round.sequences.has(webhook.id)
          ? round.sequences.get(webhook.id)
          : this.store.nextDeliverySequence(webhook.id);
        round.sequences.set(webhook.id, sequence + 1);
        const deliveryId = crypto.randomUUID();
        const createdAt = Math.floor(Date.now() / 1000);
        this.store.recordDelivery({
          id: deliveryId,
          webhook_id: webhook.id,
          event,
          deal_id: deal ? deal.deal_id : null,
          status: 'failed',
          attempts: 0,
          last_status_code: null,
          last_error: 'dropped: pending delivery limit reached',
          payload: this._deliveryBody({
            id: deliveryId,
            event,
            sequence,
            createdAt,
            serializedData: dataJson,
            dropped: true,
          }),
          created_at: createdAt,
          delivered_at: null,
          seq: sequence,
          next_attempt_at: null,
        }, { webhookKnown: round.webhookById.has(webhook.id) });
        // Bound the dropped rows as they are written: prune
        // once per keep-window of drops inside a long round
        // (the round-end prune in enqueue/enqueueMany covers
        // the remainder), so even a single huge round cannot
        // grow the terminal log without bound before it ends.
        const sincePrune = (round.dropsSincePrune.get(webhook.id) || 0) + 1;
        if (sincePrune >= DROPPED_PRUNE_INTERVAL) {
          this._prune(webhook.id);
          round.dropsSincePrune.set(webhook.id, 0);
        } else {
          round.dropsSincePrune.set(webhook.id, sincePrune);
        }
        continue;
      }
      const record = this._enqueueOne(webhook, event, data, { round, dataJson });
      if (record.status === 'pending') {
        round.pending.set(webhook.id, (round.pending.get(webhook.id) || 0) + 1);
      }
      records.push(record);
    }
    if (!_round && round.dropped > 0) {
      // A standalone enqueue is its own round: prune its
      // dropped rows now instead of waiting for a delivery to
      // settle, which a down receiver may never do.
      this._pruneDropped(round);
      this.logger.warn(
        `[webhooks] pending limit (${round.cap} per subscription) reached; ` +
          `dropped ${round.dropped} deliver(ies)`,
      );
    }
    if (kick) this.kick();
    return records;
  }

  // Enqueue a whole round of events with one subscription
  // lookup and one pending-count read, however many events the
  // round carries. Backpressure: a subscription already at the
  // pending cap gets no new pending rows this round -- the
  // excess is dropped, counted for the caller to log/report,
  // and recorded as sequence-burning dropped rows that keep
  // their full payload and are pruned with the terminal log,
  // rather than growing the outbox (and the in-memory queue
  // mirroring it) behind a receiver that is down. Other
  // subscriptions are unaffected. Dropped events are not
  // retried automatically -- the cap is only reached after
  // that many undelivered notifications, at which point the
  // receiver is the problem -- but a retained dropped row
  // can be redelivered by hand once the queue drains, and
  // the count makes the loss visible instead of silent.
  enqueueMany(events, { kick = true } = {}) {
    const round = this._enqueueRound();
    const records = [];
    try {
      for (const [event, data] of events) {
        records.push(...this.enqueue(event, data, { kick: false, _round: round }));
      }
    } finally {
      // Even a round that fails part-way leaves its dropped
      // rows bounded; inside the indexer's transaction a rollback
      // undoes the prune together with the rows.
      if (round.dropped > 0) this._pruneDropped(round);
    }
    if (round.dropped > 0) {
      this.logger.warn(
        `[webhooks] pending limit (${round.cap} per subscription) reached; ` +
          `dropped ${round.dropped} deliver(ies)`,
      );
    }
    if (kick) this.kick();
    return { records, dropped: round.dropped };
  }

  _enqueueOne(webhook, event, data, { dealId, round = null, dataJson } = {}) {
    const deliveryId = crypto.randomUUID();
    const createdAt = Math.floor(Date.now() / 1000);
    // Inside a round the sequence comes from the round cache
    // (seeded from the store on first use for the subscription,
    // advanced below only when a row actually lands, so a
    // refused insert does not burn a number).
    let sequence;
    if (round && round.sequences.has(webhook.id)) {
      sequence = round.sequences.get(webhook.id);
    } else {
      sequence = this.store.nextDeliverySequence(webhook.id);
      if (round) round.sequences.set(webhook.id, sequence);
    }
    const serializedData = dataJson !== undefined || round
      ? (dataJson !== undefined ? dataJson : this._roundDataJson(round, data))
      : JSON.stringify(data);
    const body = this._deliveryBody({
      id: deliveryId,
      event,
      sequence,
      createdAt,
      serializedData,
    });
    const record = {
      id: deliveryId,
      webhook_id: webhook.id,
      event,
      deal_id: dealId !== undefined
        ? dealId
        : data && data.deal
          ? data.deal.deal_id
          : null,
      status: 'pending',
      attempts: 0,
      last_status_code: null,
      last_error: null,
      payload: body,
      created_at: createdAt,
      delivered_at: null,
      seq: sequence,
      next_attempt_at: null,
    };
    // In a round the subscription object came from the round's
    // own list load and no delete can interleave, so the store
    // need not re-read it per delivery.
    const recorded = this.store.recordDelivery(record, {
      webhookKnown: Boolean(round && round.webhookById.has(webhook.id)),
    });
    if (!recorded) {
      // Subscription was deleted between matching and enqueue.
      record.status = 'failed';
      record.last_error = 'cancelled: subscription deleted';
      return record;
    }
    if (round) round.sequences.set(webhook.id, sequence + 1);
    this._queue(record.id, webhook.id);
    return record;
  }

  _queue(id, webhookId = null) {
    if (this.queued.has(id) || this.active.has(id) || this.delayed.has(id)) return;
    this.queued.add(id);
    if (webhookId !== null) {
      this.queuedWebhooks.set(id, webhookId);
      this.queuedOwnerCounts.set(
        webhookId,
        (this.queuedOwnerCounts.get(webhookId) || 0) + 1,
      );
    } else {
      this.queuedUnknownOwners += 1;
    }
    this.queue.push(id);
  }

  _dequeue(id) {
    if (!this.queued.has(id)) {
      this.queuedWebhooks.delete(id);
      return;
    }
    this.queued.delete(id);
    const owner = this.queuedWebhooks.get(id);
    this.queuedWebhooks.delete(id);
    if (owner === undefined) {
      if (this.queuedUnknownOwners > 0) this.queuedUnknownOwners -= 1;
    } else {
      const remaining = (this.queuedOwnerCounts.get(owner) || 0) - 1;
      if (remaining > 0) this.queuedOwnerCounts.set(owner, remaining);
      else this.queuedOwnerCounts.delete(owner);
    }
  }

  // Arm the in-memory timer for a row whose next_attempt_at is
  // already persisted. The timer is only this process's wakeup;
  // the row is the schedule, so recovery after a restart (or a
  // refill from the outbox) re-arms whatever wait remains.
  //
  // A wait longer than setTimeout can express is armed in
  // segments clamped to MAX_TIMER_DELAY_MS: passing the raw
  // delay would overflow the timer and fire almost at once,
  // sending a far-future retry immediately. At each segment
  // boundary the persisted next_attempt_at is re-read, so a
  // schedule moved (or a row settled/deleted) while waiting
  // is honoured instead of the stale in-memory deadline.
  _scheduleDelayed(record, delayMs, deadlineMs) {
    const existing = this.delayed.get(record.id);
    if (existing) clearTimeout(existing.timer);
    const now = Date.now();
    const deadline = deadlineMs !== undefined
      ? deadlineMs
      : Number.isFinite(delayMs)
        ? now + Math.max(0, delayMs)
        : record.next_attempt_at
          ? record.next_attempt_at * 1000
          : Infinity;
    const segmentMs = Math.min(
      Math.max(0, deadline - now),
      MAX_TIMER_DELAY_MS,
    );
    const timer = setTimeout(() => {
      const entry = this.delayed.get(record.id);
      if (entry && entry.timer !== timer) return; // superseded
      if (this.stopping || this.cancelled.has(record.id)) {
        this.delayed.delete(record.id);
        this.cancelled.delete(record.id);
        return;
      }
      const owner = this.store.getWebhook(record.webhook_id);
      if (!owner || !owner.active) {
        this.delayed.delete(record.id);
        this.cancelled.delete(record.id);
        return;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        // A clamped segment elapsed, not the wait itself.
        // Re-check the persisted schedule before re-arming:
        // the row may have been settled, deleted, or moved.
        let stored = null;
        try {
          stored = this.store.getDelivery(record.id);
        } catch {
          stored = null;
        }
        if (!stored || stored.status === 'delivered'
            || stored.status === 'failed') {
          this.delayed.delete(record.id);
          this.cancelled.delete(record.id);
          return;
        }
        const storedWaitMs = stored.next_attempt_at
          ? stored.next_attempt_at * 1000 - Date.now()
          : remainingMs;
        if (storedWaitMs > 0) {
          this._scheduleDelayed(
            { ...record, next_attempt_at: stored.next_attempt_at },
            storedWaitMs,
            Date.now() + storedWaitMs,
          );
          return;
        }
      }
      this.delayed.delete(record.id);
      this.due.set(record.id, record.webhook_id);
      this._queue(record.id, record.webhook_id);
      this.kick();
    }, segmentMs);
    if (timer.unref) timer.unref();
    this.delayed.set(record.id, {
      timer,
      webhookId: record.webhook_id,
      nextAttemptAt: record.next_attempt_at ?? null,
    });
  }

  // Refill the in-memory queue from a backlog that recovery
  // left in the outbox, up to the pending cap per subscription
  // across queued, in-flight and backoff deliveries.
  _refillFromOutbox() {
    if (!this.outboxBacklog || this.stopping) return;
    const cap = this._maxPending();
    const held = new Map();
    const count = (webhookId) => held.set(webhookId, (held.get(webhookId) || 0) + 1);
    for (const webhookId of this.queuedWebhooks.values()) count(webhookId);
    for (const webhookId of this.activeWebhooks.values()) count(webhookId);
    for (const entry of this.delayed.values()) count(entry.webhookId);
    let beyondCap = false;
    // Rows leaving the pending set (orphan deletions, exhausted
    // rows settled as failed) are applied only after the scan:
    // deleting mid-scan shifts every later offset page and
    // silently skips rows, which then stay pending with the
    // backlog flag cleared and are never refilled.
    const orphanIds = [];
    const exhausted = [];
    for (let offset = 0; ; offset += 1000) {
      const page = this.store.pendingDeliveries(1000, offset);
      for (const record of page) {
        if (this.queued.has(record.id) || this.active.has(record.id)
            || this.delayed.has(record.id)) {
          continue;
        }
        const webhook = this.store.getWebhook(record.webhook_id);
        if (!webhook || !webhook.active) {
          orphanIds.push(record.id);
          continue;
        }
        // An interrupted attempt handed back before the cap
        // check, exactly as in recover(): a delivering row at
        // the cap is owed its last attempt, not a failure.
        this._restoreInterruptedAttempt(record);
        if (record.attempts >= this._maxAttempts()) {
          exhausted.push(record);
          continue;
        }
        if ((held.get(record.webhook_id) || 0) >= cap) {
          beyondCap = true;
          continue;
        }
        if (record.status !== 'pending') {
          record.status = 'pending';
          this.store.recordDelivery(record);
        }
        // A row still waiting out its persisted backoff is
        // re-armed, not queued for immediate retry.
        const waitMs = record.next_attempt_at
          ? record.next_attempt_at * 1000 - Date.now()
          : 0;
        if (waitMs > 0) this._scheduleDelayed(record, waitMs);
        else this._queue(record.id, record.webhook_id);
        count(record.webhook_id);
      }
      if (page.length < 1000) break;
    }
    for (const id of orphanIds) this.store.deleteDelivery(id);
    for (const record of exhausted) this._failIfExhausted(record);
    this.outboxBacklog = beyondCap;
  }

  // Queue one event for every matching subscription and resolve
  // when those deliveries settle. Never rejects: one broken
  // receiver must not fail the caller or the other deliveries.
  dispatch(event, data) {
    let records;
    try {
      records = this.enqueue(event, data);
    } catch (error) {
      this.logger.error(`[webhooks] enqueue failed: ${sanitizeErrorMessage(error)}`);
      return Promise.resolve([]);
    }
    return Promise.allSettled(records.map((record) => this.whenDelivered(record.id)));
  }

  // Queue a single delivery and return its record at once
  // (the test-ping endpoint answers 202 with the delivery id,
  // like redeliver, instead of holding the request open for
  // the whole retry schedule). Returns null when the
  // subscription vanished before the row could be written.
  queueDelivery(webhook, event, data, { kick = true } = {}) {
    if (this.store.pendingDeliveryCount(webhook.id) >= this._maxPending()) {
      throw this._pendingLimitError(webhook.id);
    }
    const record = this._enqueueOne(webhook, event, data);
    if (record.status === 'failed') return null;
    if (kick) this.kick();
    return record;
  }

  // Single delivery, resolved when it settles.
  async deliver(webhook, event, data) {
    const record = this.queueDelivery(webhook, event, data);
    if (!record) return null;
    return this.whenDelivered(record.id);
  }

  // Redeliver a finished delivery as a NEW outbox row: fresh
  // delivery id and sequence, same event and data, so the
  // receiver's dedupe on delivery id does not swallow it and
  // the original row stays in the log as the audit record of
  // the first attempt series. The caller (the API route) has
  // already checked ownership and that the original is in a
  // terminal state. Returns the queued record, or null when
  // the subscription vanished before the row could be written.
  redeliver(webhook, original, { kick = true } = {}) {
    if (this.store.pendingDeliveryCount(webhook.id) >= this._maxPending()) {
      throw this._pendingLimitError(webhook.id);
    }
    let data;
    try {
      const parsed = JSON.parse(original.payload);
      if (parsed && typeof parsed === 'object' && parsed.dropped === true
          && !('data' in parsed)) {
        // A dropped row written before dropped payloads were
        // retained carries no event data, so there is nothing
        // faithful to redeliver; sending the marker envelope
        // itself as data would hand the receiver a fabricated
        // event. The receiver recovers state from the API.
        // Current dropped rows keep their full data and fall
        // through to the ordinary redelivery below.
        const error = new Error(
          'delivery was dropped at the pending limit and carries ' +
            'no event data to redeliver; reconcile from the API',
        );
        error.code = 'WEBHOOK_DELIVERY_DROPPED';
        throw error;
      }
      data = parsed && typeof parsed === 'object' && 'data' in parsed
        ? parsed.data
        : parsed;
    } catch (error) {
      if (error && error.code === 'WEBHOOK_DELIVERY_DROPPED') throw error;
      // Rows written by this service always carry JSON; a row
      // that does not parse is redelivered with its raw payload
      // as the data rather than dropped.
      data = { raw_payload: original.payload };
    }
    const record = this._enqueueOne(webhook, original.event, data, {
      dealId: original.deal_id,
    });
    if (record.status === 'failed') return null;
    if (kick) this.kick();
    return record;
  }

  whenDelivered(id) {
    if (!this.queued.has(id) && !this.active.has(id) && !this.delayed.has(id)) {
      // Already settled (or deleted with its subscription):
      // resolve with whatever remains instead of waiting for a
      // completion that already happened.
      return Promise.resolve(this.store.getDelivery(id));
    }
    return new Promise((resolve) => {
      const list = this.waiters.get(id) || [];
      list.push(resolve);
      this.waiters.set(id, list);
    });
  }

  // Startup recovery: re-queue everything a previous process left
  // pending or mid-attempt. With kick:false the rows are only
  // queued, not sent: startup uses that to let the first sync
  // validate the cache (identity, chain reset) before anything
  // recovered is delivered, then kicks explicitly. Queue order
  // is preserved either way, so recovered rows still precede
  // events the first sync enqueues.
  recover({ kick = true } = {}) {
    this.stopping = false;
    // A previous stop() in this process may have left backoff
    // timers behind; recovery re-queues from the outbox, so the
    // timers must not also fire (or block re-queueing).
    this._clearDelayed();
    let recovered = 0;
    const cap = this._maxPending();
    const queuedPerWebhook = new Map();
    this.outboxBacklog = false;
    // Page through the whole outbox, one page at a time: a
    // backlog larger than one page must not wait for the next
    // restart to be re-queued, and it must not be loaded into
    // memory whole either -- at the pending cap across every
    // subscription that is the entire outbox, payloads and
    // all, held for the length of startup. Rows leaving the
    // pending set (orphans, exhausted attempts) are settled
    // only after the scan: deleting or failing one mid-scan
    // shifts every later offset page and silently skips rows,
    // the same trap _refillFromOutbox avoids. Only their ids
    // are kept, never their payloads.
    const orphanIds = [];
    const exhaustedIds = [];
    for (let offset = 0; ; offset += 1000) {
      const page = this.store.pendingDeliveries(1000, offset);
      for (const record of page) {
      const webhook = this.store.getWebhook(record.webhook_id);
      if (!webhook || !webhook.active) {
        // Orphan from before cascade deletion existed; remove
        // it instead of re-queueing it on every start.
        orphanIds.push(record.id);
        continue;
      }
      // A delivering row is an interrupted attempt with no
      // recorded outcome: hand it back first, so a crash
      // during the final attempt does not eat the last chance.
      this._restoreInterruptedAttempt(record);
      // Already at the attempt cap: settle as failed (after
      // the scan, above) rather than sending once more past
      // the maximum, or letting it occupy a recovery slot.
      if (record.attempts >= this._maxAttempts()) {
        exhaustedIds.push(record.id);
        continue;
      }
      if ((queuedPerWebhook.get(record.webhook_id) || 0) >= cap) {
        // Backlog beyond the cap stays in the outbox; kick()
        // refills from it as deliveries settle.
        this.outboxBacklog = true;
        continue;
      }
      if (record.status !== 'pending') {
        record.status = 'pending';
        this.store.recordDelivery(record);
      }
      // A row recovered mid-backoff keeps its schedule: the
      // persisted next_attempt_at re-arms the remaining wait
      // instead of the restart retrying immediately (which
      // would also ignore a receiver's Retry-After).
      const waitMs = record.next_attempt_at
        ? record.next_attempt_at * 1000 - Date.now()
        : 0;
      if (waitMs > 0) this._scheduleDelayed(record, waitMs);
      else this._queue(record.id, record.webhook_id);
      queuedPerWebhook.set(
        record.webhook_id,
        (queuedPerWebhook.get(record.webhook_id) || 0) + 1,
      );
      recovered += 1;
      }
      if (page.length < 1000) break;
    }
    for (const id of orphanIds) this.store.deleteDelivery(id);
    for (const id of exhaustedIds) {
      const record = this.store.getDelivery(id);
      if (record) this._failIfExhausted(record);
    }
    if (recovered > 0) {
      this.logger.log(`[webhooks] recovered ${recovered} pending deliver${recovered === 1 ? 'y' : 'ies'}`);
    }
    if (kick) this.kick();
    return recovered;
  }

  // Drop backoff timers. With settleWaiters, anyone waiting on
  // those deliveries (a test ping) resolves with the pending
  // record instead of hanging past shutdown; the row itself
  // stays pending and is recovered on the next start.
  _clearDelayed({ webhookId = null, settleWaiters = false, waiterValue } = {}) {
    for (const [id, entry] of [...this.delayed]) {
      if (webhookId !== null && entry.webhookId !== webhookId) continue;
      clearTimeout(entry.timer);
      this.delayed.delete(id);
      if (settleWaiters) {
        const waiters = this.waiters.get(id) || [];
        this.waiters.delete(id);
        let value = waiterValue;
        if (value === undefined && waiters.length > 0) {
          try {
            value = this.store.getDelivery(id);
          } catch {
            // Store already closed; null still settles waiters.
            value = null;
          }
        }
        for (const resolve of waiters) resolve(value);
      }
    }
  }

  // Settle every registered waiter with the delivery's current
  // record (or null when the row is gone). Used by stop(): a
  // waiter must never outlive the dispatcher, even when the
  // delivery it waits on is still queued or its attempt is
  // ignoring the shutdown abort.
  _settleAllWaiters() {
    const entries = [...this.waiters];
    this.waiters.clear();
    for (const [id, waiters] of entries) {
      let value = null;
      try {
        value = this.store.getDelivery(id);
      } catch {
        // Store already closed; null still settles the waiter.
      }
      for (const resolve of waiters) resolve(value);
    }
  }

  // Stop everything for a subscription being deleted: queued
  // deliveries are dropped, in-flight attempts are aborted, and
  // waiters settle with null. The store cascade-deletes the
  // rows; the cancelled set plus existence re-checks in
  // _process keep a late attempt result from resurrecting one.
  // Only in-flight deliveries enter the cancelled set: queued
  // and backoff deliveries are removed from their queues here
  // and will never reach _process, so marking them cancelled
  // would leak an entry per deleted delivery forever. The
  // in-flight entries are removed by _process/_run as those
  // attempts settle.
  cancelSubscription(webhookId) {
    let cancelled = 0;
    // One partition pass over the queue, judging ownership
    // from the queued-owner map: re-filtering the whole
    // queue (and re-reading the row) per dropped id made
    // deleting one subscription quadratic in the total
    // backlog -- at the configured bounds a 100k-deep queue
    // blocked the event loop for minutes on a single
    // DELETE/PATCH. Only an id queued without a known owner
    // still needs its row read to judge it; a row-less such
    // id is stale (rolled back or already cascade-deleted)
    // and dropping it is cleanup, not a cancellation.
    const kept = [];
    for (const id of this.queue) {
      const owner = this.queuedWebhooks.get(id);
      if (owner !== undefined && owner !== webhookId) {
        kept.push(id);
        continue;
      }
      let counts = owner === webhookId;
      if (owner === undefined) {
        const record = this.store.getDelivery(id);
        if (record && record.webhook_id !== webhookId) {
          kept.push(id);
          continue;
        }
        counts = Boolean(record);
      }
      this._dequeue(id);
      this.cancelled.delete(id);
      const waiters = this.waiters.get(id) || [];
      this.waiters.delete(id);
      for (const resolve of waiters) resolve(null);
      if (counts) cancelled += 1;
    }
    this.queue = kept;
    for (const [id, owner] of this.activeWebhooks) {
      if (owner !== webhookId) continue;
      this.cancelled.add(id);
      cancelled += 1;
      const controller = this.controllers.get(id);
      if (controller) controller.abort();
    }
    // Deliveries waiting out a backoff for this subscription:
    // drop the timer and settle waiters with null, like queued
    // ones, so nothing fires after the delete returns.
    for (const [id, entry] of this.delayed) {
      if (entry.webhookId === webhookId) {
        this.cancelled.delete(id);
        cancelled += 1;
      }
    }
    this._clearDelayed({ webhookId, settleWaiters: true, waiterValue: null });
    // A timer that already fired left a due marker behind;
    // the queued row it named was dropped above.
    for (const [id, owner] of this.due) {
      if (owner === webhookId) this.due.delete(id);
    }
    return cancelled;
  }

  // In-memory half of a cancellation whose rows the caller
  // already settled in a committed transaction (the indexer's
  // cache clear): drop the named queued/backoff deliveries,
  // abort the named in-flight attempts, and settle waiters
  // with the row as committed. Only the named ids are touched
  // -- deliveries enqueued by that same transaction (the new
  // baseline's events) are not in the set and keep flowing.
  // Calling this before the commit instead would lose the
  // notifications if the transaction then rolled back.
  cancelInMemory(ids) {
    const wanted = new Set(ids || []);
    if (wanted.size === 0) return 0;
    let cancelled = 0;
    const settle = (id) => {
      const waiters = this.waiters.get(id) || [];
      this.waiters.delete(id);
      if (waiters.length === 0) return;
      let record = null;
      try {
        record = this.store.getDelivery(id);
      } catch {
        // Store already closed; null still settles the waiter.
      }
      for (const resolve of waiters) resolve(record);
    };
    // Single partition pass, like cancelSubscription: a
    // cache clear naming a deep backlog must not re-filter
    // the queue per dropped id.
    const kept = [];
    for (const id of this.queue) {
      if (!wanted.has(id)) {
        kept.push(id);
        continue;
      }
      this._dequeue(id);
      this.due.delete(id);
      this.cancelled.delete(id);
      settle(id);
      cancelled += 1;
    }
    this.queue = kept;
    for (const [id, entry] of [...this.delayed]) {
      if (!wanted.has(id)) continue;
      clearTimeout(entry.timer);
      this.delayed.delete(id);
      this.due.delete(id);
      this.cancelled.delete(id);
      settle(id);
      cancelled += 1;
    }
    for (const id of this.activeWebhooks.keys()) {
      if (!wanted.has(id)) continue;
      // The marker stays until _process/_run settles the
      // attempt: a send that ignores the abort must not record
      // its result over the committed cancellation.
      this.cancelled.add(id);
      cancelled += 1;
      const controller = this.controllers.get(id);
      if (controller) controller.abort();
    }
    for (const id of [...this.due.keys()]) {
      if (wanted.has(id)) this.due.delete(id);
    }
    return cancelled;
  }

  // Cancel every outstanding delivery, across all
  // subscriptions: queued ids are dropped, backoff timers are
  // cleared, in-flight attempts are aborted, and the outbox
  // rows are settled as failed so recovery never re-queues
  // them. Called when the cached chain state they describe is
  // being discarded (data identity change, chain reset) --
  // delivering them afterwards would report deals the API no
  // longer serves. Subscriptions survive and the dispatcher
  // keeps running for new events; only the backlog is dropped.
  // Returns how many outbox rows were cancelled.
  cancelAll(reason = 'cancelled: data source identity changed') {
    // Settle the rows first: a waiter released below then reads
    // the final failed record, and an in-flight attempt that
    // ignores the abort finds its row already failed (the
    // cancelled-set checks in _process keep it from recording
    // a late success over the cancellation).
    let cancelled = 0;
    try {
      cancelled = this.store.cancelPendingDeliveries(reason);
    } catch (error) {
      this.logger.error(
        '[webhooks] cancelling pending deliveries failed: ' +
          sanitizeErrorMessage(error),
      );
    }
    this.outboxBacklog = false;
    this.due.clear();

    const queuedIds = this.queue;
    this.queue = [];
    for (const id of queuedIds) {
      this._dequeue(id);
      this.cancelled.delete(id);
      const waiters = this.waiters.get(id) || [];
      this.waiters.delete(id);
      if (waiters.length > 0) {
        let record = null;
        try {
          record = this.store.getDelivery(id);
        } catch {
          // Store already closed; null still settles the waiter.
        }
        for (const resolve of waiters) resolve(record);
      }
    }

    // Backoff timers must not fire a cancelled delivery later;
    // their waiters settle with the failed record. They never
    // re-enter _process, so no cancellation marker may linger.
    for (const id of this.delayed.keys()) this.cancelled.delete(id);
    this._clearDelayed({ settleWaiters: true });

    // In-flight attempts: mark and abort. The marker is removed
    // by _process/_run as each attempt settles; a receiver that
    // ignores the abort is still stopped by the cancelled-set
    // re-checks before any result is recorded.
    for (const id of this.activeWebhooks.keys()) {
      this.cancelled.add(id);
      const controller = this.controllers.get(id);
      if (controller) controller.abort();
    }
    if (cancelled > 0) {
      this.logger.warn(
        `[webhooks] cancelled ${cancelled} pending deliver${cancelled === 1 ? 'y' : 'ies'}: ${reason}`,
      );
    }
    return cancelled;
  }

  kick() {
    if (this.stopping || this.held) return;
    if (this.queue.length === 0) this._refillFromOutbox();
    while (this.active.size < this.concurrency && this.queue.length > 0) {
      // Fairness across subscriptions: prefer the first queued
      // delivery whose subscription has nothing in flight, so
      // one slow receiver with a deep backlog cannot occupy
      // every concurrency slot while other subscriptions wait
      // behind its whole queue. A single-subscription backlog
      // still uses every slot (the fallback is the queue head),
      // and per-subscription order is preserved among the
      // deliveries started for that subscription.
      const busy = new Set(this.activeWebhooks.values());
      // Fast path: when every queued owner is already busy
      // (the steady state of a deep backlog), the fairness
      // scan below would walk the whole queue only to fall
      // back to the head -- per delivery started, which is
      // quadratic in the backlog. The queued-owner counts
      // answer it directly; the scan runs only when a
      // non-busy (or unknown) owner is actually queued.
      let index = 0;
      const headOwner = this.queuedWebhooks.get(this.queue[0]);
      if (headOwner !== undefined && busy.has(headOwner)
          && (this.queuedUnknownOwners > 0
            || [...this.queuedOwnerCounts.keys()]
              .some((owner) => !busy.has(owner)))) {
        index = this.queue.findIndex((queuedId) => {
          const owner = this.queuedWebhooks.get(queuedId);
          return owner === undefined || !busy.has(owner);
        });
        if (index === -1) index = 0;
      }
      const [id] = this.queue.splice(index, 1);
      this._dequeue(id);
      const run = this._run(id);
      this.active.set(id, run);
      run
        .catch((error) =>
          this.logger.error(`[webhooks] delivery ${id} failed unexpectedly: ${sanitizeErrorMessage(error)}`),
        )
        .finally(() => {
          this.active.delete(id);
          this.kick();
        });
    }
  }

  async _run(id) {
    let record = null;
    let delayed = false;
    try {
      const outcome = await this._process(id);
      if (outcome && outcome.delayed) {
        // Waiting out a backoff timer: not settled, waiters
        // stay registered until a later attempt finishes it.
        delayed = true;
        record = outcome.record;
      } else {
        record = outcome;
      }
    } catch (error) {
      // Isolate unexpected failures (store errors, bugs) to this
      // one delivery; the queue and the process keep running.
      this.logger.error(`[webhooks] delivery ${id} error: ${sanitizeErrorMessage(error)}`);
      try {
        record = this.store.getDelivery(id);
        const owner = record ? this.store.getWebhook(record.webhook_id) : null;
        if (record && owner && owner.active
            && (record.status === 'pending' || record.status === 'delivering')) {
          record.status = 'failed';
          record.next_attempt_at = null;
          record.last_error = String(error.message || error);
          this.store.recordDelivery(record);
        }
      } catch {
        // Store unavailable (shutdown); the row stays pending and
        // is recovered on the next start.
      }
    } finally {
      // Terminal cleanup for the cancelled set: a settled
      // delivery (or one whose backoff timer was cancelled
      // while this attempt was finishing) must not leave its
      // id behind. A delivery still waiting out its backoff
      // keeps any cancellation marker for the timer path.
      if (!delayed || !this.delayed.has(id)) this.cancelled.delete(id);
      if (!delayed) this.due.delete(id);
      if (!delayed) {
        const waiters = this.waiters.get(id) || [];
        this.waiters.delete(id);
        for (const resolve of waiters) resolve(record);
      }
    }
    return record;
  }

  async _process(id) {
    const record = this.store.getDelivery(id);
    if (!record) {
      this.cancelled.delete(id);
      return null; // rolled back or pruned before sending
    }
    if (record.status === 'delivered' || record.status === 'failed') {
      this.cancelled.delete(id);
      return record;
    }
    let webhook = this.store.getWebhook(record.webhook_id);
    if (!webhook || !webhook.active || this.cancelled.has(id)) {
      // Deleted (rows cascade-deleted with it) or deactivated:
      // nothing to record against, and recording would
      // resurrect an orphan row.
      this.cancelled.delete(id);
      return null;
    }
    // Picked up still 'delivering' (queued by hand, or a
    // refill/recovery path that did not restore it): the
    // previous attempt's outcome is unknown, so hand it back
    // before judging exhaustion.
    this._restoreInterruptedAttempt(record);
    // Queued by a path that did not check (or the cap was
    // lowered after queueing): never send past the maximum.
    if (this._failIfExhausted(record)) return record;
    // Not due yet: a row queued ahead of its persisted
    // next_attempt_at (a recovery/refill race, a manual kick)
    // waits out the remainder instead of sending early. A row
    // whose backoff timer already fired in this process is
    // due even when the rounded-up stored second is still
    // ahead of the clock (see this.due).
    const timerElapsed = this.due.delete(id);
    const waitMs = !timerElapsed && record.next_attempt_at
      ? record.next_attempt_at * 1000 - Date.now()
      : 0;
    if (waitMs > 0) {
      this._scheduleDelayed(record, waitMs);
      return { record, delayed: true };
    }
    this.activeWebhooks.set(id, webhook.id);

    const maxAttempts = this._maxAttempts();
    const timeoutMs = this.config.webhookTimeoutMs || 5000;
    const retryBaseMs = this.config.webhookRetryBaseMs ?? 60000;
    const retryMaxMs = this.config.webhookRetryMaxMs ?? 3600000;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    try {
      let attempt = record.attempts + 1;
      for (;;) {
        // Re-read the subscription before every attempt, not
        // just its existence: a subscription deleted or
        // disabled during backoff or a previous attempt must
        // not be delivered to again (its row was settled or
        // cascade-deleted by that PATCH/DELETE transaction),
        // and a url/secret rotated in that window is the
        // destination and signing key the next attempt must
        // use. The delayed-retry path re-reads by re-entering
        // _process, but a zero-delay retry loops here, so
        // judging only active/existence sent it to the old
        // url signed with the retired secret.
        const fresh = this.store.getWebhook(webhook.id);
        if (!fresh || !fresh.active || this.cancelled.has(id)) {
          return null;
        }
        webhook = fresh;
        if (this.stopping) {
          record.status = 'pending';
          this.store.recordDelivery(record);
          return record;
        }
        record.attempts = attempt;
        record.status = 'delivering';
        // The scheduled wait is over; clear it with the attempt
        // so a crash mid-send recovers as due, not as still
        // waiting out a backoff that already elapsed.
        record.next_attempt_at = null;
        this.store.recordDelivery(record);

        const timestamp = Math.floor(Date.now() / 1000);
        const headers = {
          'content-type': 'application/json',
          'user-agent': 'agent-escrow-backend/1.0',
          'x-agent-escrow-event': record.event,
          'x-agent-escrow-delivery': record.id,
          'x-agent-escrow-sequence': String(record.seq ?? ''),
          // 1-based attempt number: a receiver seeing the same
          // delivery id again can tell a first retry from the
          // last one without keeping its own counter.
          'x-agent-escrow-attempt': String(attempt),
          'x-agent-escrow-timestamp': String(timestamp),
          'x-agent-escrow-signature': signPayload(webhook.secret, record.payload, timestamp),
        };
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(timeoutMs),
        ]);

        let status = null;
        let retryAfterMs = null;
        try {
          // Registration-time checks go stale: re-validate the
          // scheme and resolve DNS immediately before sending.
          const checked = validateWebhookUrl(webhook.url, this.config.webhookAllowPrivate, {
            requireHttps: this.config.webhookRequireHttps,
          });
          if (!checked.ok) throw new SsrfBlockedError(checked.message);
          // The injected fetch resolves the name itself; the
          // pre-check exists to refuse private answers. With
          // private targets allowed there is nothing to
          // refuse, and resolving here would only add a real
          // DNS lookup (of a name the fetch may not even use)
          // to every local delivery.
          if (!this.fetchImpl
              || !this.config.webhookAllowPrivate
              || this.lookupImpl) {
            await resolveAndValidate(new URL(webhook.url).hostname, {
              allowPrivate: this.config.webhookAllowPrivate,
              lookupImpl: this.lookupImpl,
              timeoutMs,
            });
          }
          if (controller.signal.aborted) {
            // Cancelled (or shutdown) while DNS resolved: do
            // not start a send nobody wants anymore. The catch
            // below settles it like an abort mid-send.
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          }
          if (this.fetchImpl) {
            const response = await this.fetchImpl(webhook.url, {
              method: 'POST',
              headers,
              body: record.payload,
              signal,
              redirect: 'error',
            });
            status = response.status;
            retryAfterMs = parseRetryAfterMs(
              response.headers && response.headers.get
                ? response.headers.get('retry-after')
                : null,
              Date.now(),
              retryMaxMs,
            );
            if (response.body && response.body.cancel) {
              await response.body.cancel().catch(() => {});
            }
          } else {
            const response = await postWebhook(webhook.url, {
              headers,
              body: record.payload,
              timeoutMs,
              allowPrivate: this.config.webhookAllowPrivate,
              lookupImpl: this.lookupImpl,
              signal,
            });
            status = response.status;
            retryAfterMs = parseRetryAfterMs(
              response.retryAfter,
              Date.now(),
              retryMaxMs,
            );
          }
        } catch (error) {
          if (this._subscriptionGone(id, webhook.id)) {
            return null;
          }
          if (this.stopping || controller.signal.aborted) {
            record.status = 'pending';
            record.last_error = 'interrupted by shutdown';
            this.store.recordDelivery(record);
            return record;
          }
          record.last_status_code = null;
          record.last_error = String((error && error.message) || error);
          if (error && error.code === 'WEBHOOK_SSRF_BLOCKED') {
            // Retrying cannot make a private target public.
            record.status = 'failed';
            record.next_attempt_at = null;
            this.store.recordDelivery(record);
            this._prune(webhook.id);
            return record;
          }
        }

        // The subscription may have been deleted or disabled
        // while the attempt was in flight; its rows are already
        // gone or settled as cancelled by that transaction, so
        // the result is dropped instead of recorded over them.
        if (this._subscriptionGone(id, webhook.id)) {
          return null;
        }
        if (status !== null) {
          record.last_status_code = status;
          if (status >= 200 && status < 300) {
            record.status = 'delivered';
            record.delivered_at = Math.floor(Date.now() / 1000);
            record.last_error = null;
            record.next_attempt_at = null;
            this.store.recordDelivery(record);
            this._prune(webhook.id);
            return record;
          }
          record.last_error = `receiver responded ${status}`;
          // Redirects are not followed (the signed body must not
          // be replayed to a different origin), a 1xx answer
          // (a protocol upgrade, say) is not an acknowledgement
          // a retry can turn into one, and most 4xx will
          // not fix themselves on retry; timeout, conflict,
          // too-early and rate-limit answers can.
          if (
            status < 200
            || (status >= 300 && status < 400)
            || (status >= 400 && status < 500
              && ![408, 409, 425, 429].includes(status))
          ) break;
        }
        this.store.recordDelivery(record);
        if (attempt >= maxAttempts) break;
        const delay = retryDelayMs(
          attempt, retryBaseMs, retryMaxMs, retryAfterMs,
        );
        if (delay > 0) {
          // Wait out the backoff on a timer, not in this worker
          // slot: the row goes back to 'pending' with its due
          // time persisted in next_attempt_at, so a restart
          // during the wait re-arms the remainder instead of
          // retrying immediately, and other deliveries proceed
          // meanwhile. With the default schedule a sleeping
          // slot would otherwise be held for hours.
          record.status = 'pending';
          // Epoch seconds like every other *_at, rounded up
          // so the persisted schedule never fires early; the
          // timer below keeps the exact millisecond delay for
          // this process (see this.due).
          record.next_attempt_at = Math.ceil((Date.now() + delay) / 1000);
          this.store.recordDelivery(record);
          this._scheduleDelayed(record, delay);
          return { record, delayed: true };
        }
        attempt += 1;
      }
      record.status = 'failed';
      record.next_attempt_at = null;
      this.store.recordDelivery(record);
      this._prune(webhook.id);
      return record;
    } finally {
      this.controllers.delete(id);
      this.activeWebhooks.delete(id);
      this.cancelled.delete(id);
    }
  }

  _prune(webhookId) {
    try {
      this.store.pruneDeliveries(webhookId);
    } catch (error) {
      this.logger.error(`[webhooks] prune failed: ${sanitizeErrorMessage(error)}`);
    }
  }

  // Wait for queued and in-flight deliveries. Deliveries
  // waiting out a retry backoff do not count: they are pending
  // outbox rows and are recovered on the next start, so drain
  // (and shutdown) never blocks for the length of a backoff.
  // With a deadline, resolves false instead of hanging
  // shutdown forever; rows left pending are recovered on the
  // next start.
  // Drop queued ids that no longer name an owed delivery: a
  // row rolled back with its enqueue transaction, cascade-
  // deleted with its subscription, or already settled by a
  // cancellation. Such phantom ids would otherwise sit in the
  // queue forever -- _process is never started for them while
  // the dispatcher is held or every slot is busy, and drain()
  // would wait on them until its deadline. Waiters settle with
  // whatever row remains (null for a phantom). Returns how
  // many ids were pruned.
  _prunePhantomQueue() {
    let pruned = 0;
    // Single partition pass: re-filtering per phantom made
    // a queue full of rolled-back ids quadratic to prune.
    const kept = [];
    for (const id of this.queue) {
      let record;
      try {
        record = this.store.getDelivery(id);
      } catch {
        // Store closed; drain's deadline decides. Keep this
        // and every later id queued, exactly as the early
        // return did before the partition.
        kept.push(id, ...this.queue.slice(kept.length + pruned + 1));
        this.queue = kept;
        return pruned;
      }
      if (record && (record.status === 'pending'
          || record.status === 'delivering')) {
        kept.push(id);
        continue;
      }
      this._dequeue(id);
      this.due.delete(id);
      this.cancelled.delete(id);
      const waiters = this.waiters.get(id) || [];
      this.waiters.delete(id);
      for (const resolve of waiters) resolve(record);
      pruned += 1;
    }
    this.queue = kept;
    // Bookkeeping for ids no longer queued (a dequeue that
    // raced a cancel) must not count as held work either.
    const queuedNow = new Set(this.queue);
    for (const id of [...this.queued]) {
      if (!queuedNow.has(id)) this._dequeue(id);
    }
    return pruned;
  }

  async drain(timeoutMs) {
    const deadline = timeoutMs === undefined ? null : Date.now() + timeoutMs;
    // Held queue rows are not drainable: they wait for the
    // first sync to clear them, and a shutdown during startup
    // leaves them pending for the next start instead of
    // spending its whole budget waiting on the hold.
    let prunedOnce = false;
    for (;;) {
      // Prune phantoms first, then kick: a queue written with
      // kick:false (or left behind by a rollback) must make
      // progress under drain instead of waiting for a kick
      // nobody sends. The prune is a row read per queued id,
      // so it runs once up front and again only when nothing
      // is in flight to make progress (a stopping dispatcher
      // whose kick is a no-op): re-pruning the whole queue
      // every 10 ms poll while attempts run would spend the
      // shutdown budget re-reading rows kick is already
      // working through, and _process itself drops a phantom
      // it starts.
      if (!prunedOnce || this.active.size === 0) {
        this._prunePhantomQueue();
        prunedOnce = true;
      }
      if (!this.held) this.kick();
      if (!((this.queue.length > 0 && !this.held) || this.active.size > 0)) {
        return true;
      }
      if (deadline !== null && Date.now() >= deadline) return false;
      await sleep(10);
    }
  }

  async stop(timeoutMs) {
    const budget = timeoutMs ?? this.config.shutdownTimeoutMs ?? 10000;
    // Backoff timers do not hold shutdown open: drop them and
    // settle their waiters with the pending record. The rows
    // stay pending and recover on the next start.
    this._clearDelayed({ settleWaiters: true });
    // First give queued and in-flight deliveries the full budget
    // to finish normally; only then stop starting new attempts.
    if (await this.drain(budget)) {
      this.stopping = true;
      // Nothing is queued or in flight, but a waiter can still
      // be registered for a delivery that settled through a
      // path that did not resolve it; stop settles them all.
      this._settleAllWaiters();
      this.cancelled.clear();
      this.due.clear();
      return true;
    }
    this.stopping = true;
    // Deadline hit: abort in-flight attempts and leave their rows
    // pending for recovery instead of blocking shutdown.
    for (const controller of this.controllers.values()) controller.abort();
    await this.drain(Math.min(1000, budget));
    for (const id of [...this.queue, ...this.active.keys()]) {
      try {
        const record = this.store.getDelivery(id);
        if (record && record.status === 'delivering') {
          record.status = 'pending';
          record.last_error = 'interrupted by shutdown';
          this.store.recordDelivery(record);
        }
      } catch {
        // Store already closed; recovery handles it next start.
      }
    }
    this.queue = [];
    this.queued.clear();
    this.queuedWebhooks.clear();
    this.queuedOwnerCounts.clear();
    this.queuedUnknownOwners = 0;
    // Queued deliveries will never run and in-flight attempts
    // may be ignoring the abort: their waiters settle now with
    // the pending record instead of hanging past shutdown.
    // The rows stay pending and recover on the next start.
    this._settleAllWaiters();
    // Terminal cleanup: a late attempt result is still guarded
    // by the subscription existence re-checks in _process, so
    // no cancellation marker needs to outlive the dispatcher.
    this.cancelled.clear();
    this.due.clear();
    return false;
  }
}

module.exports = {
  KNOWN_EVENTS,
  DEFAULT_EVENTS,
  canonicalWebhookEvents,
  canonicalWebhookUrl,
  signPayload,
  verifyPayload,
  validateWebhookUrl,
  isPrivateHost,
  isBlockedIp,
  resolveAndValidate,
  postWebhook,
  SsrfBlockedError,
  WebhookDispatcher,
  matchesSubscription,
  parseRetryAfterMs,
  retryDelayMs,
  MAX_WEBHOOK_URL_CHARS,
  MAX_TIMER_DELAY_MS,
};
