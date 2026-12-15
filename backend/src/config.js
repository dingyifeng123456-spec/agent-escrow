'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isPlausibleHostname } = require('./normalize');

// Minimal .env loader so the service runs with no dependencies.
// Real environment variables always win over values in the file.
function loadDotEnv(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function intFromEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  // Fail fast on a typo instead of silently running with a different
  // value than the operator wrote (parseInt would read "15s" as 15).
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be an integer`);
  }
  const value = Number.parseInt(raw, 10);
  // Out of range is an operator error, not something to clamp
  // away: PORT=99999 or POLL_INTERVAL_MS=0 silently becoming a
  // different value hides the typo and runs a service nobody
  // configured. Fail fast with the accepted range.
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function addressFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = raw.trim();
  if (!ADDRESS_RE.test(value)) {
    throw new Error(`${name} must be a 0x address with 40 hex digits`);
  }
  return value;
}

function rpcUrlFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  // The URL parser silently strips tabs/newlines, which would
  // rewrite the host the operator wrote; reject instead.
  if (/[\s\u0000-\u001f\u007f]/.test(raw.trim())) {
    throw new Error(`${name} must be a valid URL`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must start with http:// or https://`);
  }
  return url.toString();
}

function boolFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  // A typo must not silently read as false for a security switch.
  throw new Error(`${name} must be a boolean (1/0, true/false)`);
}

// Loopback is the only bind a reverse proxy can front without
// exposing the backend directly: nothing off-host can reach the
// webhook management API except through that proxy. The same
// test decides whether a plain-http RPC endpoint stays on this
// machine (see the production invariants below).
function isLoopbackHost(host) {
  const value = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    // An IPv4-mapped IPv6 spelling of a loopback address is
    // still loopback (::ffff:127.0.0.1 is how a dual-stack
    // socket reports a 127.0.0.1 peer).
    .replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
  if (value === 'localhost' || value.endsWith('.localhost')
      || value === '::1') {
    return true;
  }
  // A dotted quad is loopback only when it is one: each octet
  // must be a real octet, or "127.999.1.1" -- no address at
  // all, and a name a resolver could answer differently --
  // would claim the loopback exemptions (no API key on a
  // routable bind, plain-http RPC in production).
  const quad = value.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return Boolean(quad)
    && quad.slice(1).every((octet) => Number(octet) <= 255);
}

// IP literal to bytes, for TRUSTED_PROXIES matching. Returns
// null for anything that is not a plain IPv4/IPv6 literal.
// IPv4-mapped IPv6 folds to the embedded IPv4 address, so a
// proxy listed as 192.0.2.1 matches a peer reported as
// ::ffff:192.0.2.1 and vice versa.
function ipBytes(ip) {
  let value = String(ip || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) value = mapped[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    const bytes = value.split('.').map((part) => Number(part));
    return bytes.every((byte) => byte >= 0 && byte <= 255) ? bytes : null;
  }
  if (!value.includes(':')) return null;
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);
  const v4Tail = value.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const tail = ipBytes(v4Tail[1]);
    if (!tail) return null;
    const hi = ((tail[0] << 8) | tail[1]).toString(16);
    const lo = ((tail[2] << 8) | tail[3]).toString(16);
    value = `${value.slice(0, v4Tail.index)}${hi}:${lo}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parse = (part) =>
    part === '' ? [] : part.split(':').map((group) => {
      return /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : NaN;
    });
  let groups;
  if (halves.length === 2) {
    const left = parse(halves[0]);
    const right = parse(halves[1]);
    if (left.length + right.length > 7) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  } else {
    groups = parse(value);
  }
  if (groups.length !== 8
      || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) {
    return null;
  }
  const bytes = [];
  for (const group of groups) bytes.push(group >> 8, group & 0xff);
  return bytes;
}

// TRUSTED_PROXIES entries are IP literals or CIDR ranges naming
// the reverse proxies whose X-Forwarded-For may be believed
// when the bind itself is not loopback. A /0 range would trust
// every peer, which is exactly the forgery this list exists to
// prevent, so it is refused rather than honoured.
function parseTrustedProxies(raw) {
  const entries = Array.isArray(raw)
    ? raw
    : String(raw || '').split(',');
  const parsed = [];
  for (const entry of entries) {
    const value = String(entry).trim().toLowerCase();
    if (!value) continue;
    const [address, prefixText, ...rest] = value.split('/');
    const bytes = rest.length === 0 ? ipBytes(address) : null;
    if (!bytes) {
      throw new Error(
        `TRUSTED_PROXIES entry "${value}" must be an IP address or CIDR range`,
      );
    }
    if (prefixText !== undefined) {
      if (!/^\d+$/.test(prefixText)) {
        throw new Error(
          `TRUSTED_PROXIES entry "${value}" must be an IP address or CIDR range`,
        );
      }
      const prefix = Number(prefixText);
      if (prefix < 1 || prefix > bytes.length * 8) {
        throw new Error(
          `TRUSTED_PROXIES entry "${value}" has an invalid prefix length; ` +
            'a /0 range would trust every peer',
        );
      }
    }
    if (!parsed.includes(value)) parsed.push(value);
  }
  return parsed;
}

// Is this immediate peer allowed to speak for other clients
// via X-Forwarded-For? Only a loopback peer (a proxy on this
// host, in front of a loopback bind) or an explicitly listed
// trusted proxy. Anything else is a directly exposed client,
// and its forwarded header is whatever it chose to claim.
function isTrustedProxyPeer(peer, trustedProxies = []) {
  if (isLoopbackHost(peer)) return true;
  const peerBytes = ipBytes(peer);
  if (!peerBytes) return false;
  for (const entry of trustedProxies || []) {
    const [address, prefixText] = String(entry).split('/');
    const network = ipBytes(address);
    if (!network || network.length !== peerBytes.length) continue;
    const prefix = prefixText === undefined
      ? network.length * 8
      : Number(prefixText);
    let matches = true;
    for (let bit = 0; bit < prefix; bit += 1) {
      const byteIndex = Math.floor(bit / 8);
      const mask = 0x80 >> (bit % 8);
      if ((peerBytes[byteIndex] & mask) !== (network[byteIndex] & mask)) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

// Host-header allowlist (DNS-rebinding defence). A browser on
// the operator's network can be pointed at a name the attacker
// controls that resolves to this service; the request then
// arrives with the attacker's name in Host, and without this
// check the loopback bind answers it like a local client. The
// names that may address the service are therefore explicit:
// loopback names/IPs always (local clients, health probes, a
// proxy that rewrites Host to the loopback upstream), the
// configured bind host when it names one specific interface,
// and every ALLOWED_HOSTS entry -- the public name a reverse
// proxy forwards in Host. Anything else is refused before
// routing. X-Forwarded-Host is never consulted: it is caller
// input unless the proxy overwrites it, and a proxy that
// preserves Host (the documented setup) makes it redundant.
//
// Entries are exact hostnames or IP literals, optionally with
// a port (`api.example.com`, `api.example.com:8443`,
// `[2001:db8::1]:8787`); there is no wildcard, so a name the
// operator did not write is a name that cannot reach the API.
// An entry without a port matches that name on any port; an
// entry with a port matches only a Host carrying that port.
const MAX_ALLOWED_HOSTS = 64;

// Canonical comparison form of one host name: lowercased,
// one trailing root dot dropped, IP literals folded through
// their bytes so spellings of one address (`0:0::1`, `::1`,
// `::ffff:127.0.0.1`, `127.0.0.1`) compare equal. Returns
// null for anything that is not a plausible hostname or IP
// literal -- a scheme, path, userinfo, wildcard, zone id or
// non-ASCII (IDN names travel as punycode) is refused, not
// repaired.
function canonicalHostName(value) {
  const name = String(value || '').trim().toLowerCase().replace(/\.$/, '');
  if (!name || name.length > 253) return null;
  const bytes = ipBytes(name);
  if (bytes) {
    // A dotted quad with a leading-zero octet ("127.000.0.1")
    // is read as octal by some resolvers and decimal by
    // others; refuse the ambiguity instead of picking one.
    if (name.includes('.')
        && name.split(':').pop().split('.')
          .some((octet) => octet.length > 1 && octet.startsWith('0'))) {
      return null;
    }
    if (bytes.length === 4) return bytes.join('.');
    const groups = [];
    for (let i = 0; i < bytes.length; i += 2) {
      groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
    }
    return groups.join(':');
  }
  if (name.includes(':')) return null; // not a valid IPv6 literal
  const labels = name.split('.');
  // An all-numeric name is an IPv4 attempt, not a hostname:
  // "999.1.1.1" or "12345" must not slip through as a label.
  if (labels.every((label) => /^\d+$/.test(label))) return null;
  for (const label of labels) {
    if (label.length < 1 || label.length > 63
        || !/^[a-z0-9_-]+$/.test(label)
        || label.startsWith('-') || label.endsWith('-')) {
      return null;
    }
  }
  return name;
}

// One `host[:port]` / `[ipv6][:port]` token, as written in
// ALLOWED_HOSTS or in a request's Host header. Returns
// { name, port } with the canonical name and a numeric port
// (null when absent), or null when malformed.
function parseHostToken(raw) {
  const value = String(raw || '').trim();
  if (!value || /[\s\u0000-\u001f\u007f/?#@\\%*]/.test(value)) return null;
  let host = value;
  let port = null;
  const bracketed = value.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    host = bracketed[1];
    if (!host.includes(':')) return null; // brackets are IPv6-only
    port = bracketed[2] === undefined ? null : Number(bracketed[2]);
  } else if (value.includes('[') || value.includes(']')) {
    return null;
  } else if ((value.match(/:/g) || []).length === 1) {
    const [name, portText] = value.split(':');
    if (!/^\d+$/.test(portText)) return null;
    host = name;
    port = Number(portText);
  }
  // Zero or several colons: a bare hostname/IPv4, or a bare
  // IPv6 literal carrying no port.
  if (port !== null && (port < 1 || port > 65535)) return null;
  const name = canonicalHostName(host);
  return name ? { name, port } : null;
}

function formatHostToken({ name, port }) {
  const host = name.includes(':') ? `[${name}]` : name;
  return port === null ? host : `${host}:${port}`;
}

// ALLOWED_HOSTS parsing, shared by the environment value and
// config overrides (comma-separated string or array), held to
// the same fail-fast rule as every other config value: a
// mistyped entry is a startup error, never a silently
// narrower (or wider) allowlist than the operator wrote.
function parseAllowedHosts(raw) {
  const entries = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const parsed = [];
  for (const entry of entries) {
    const value = String(entry).trim();
    if (!value) continue;
    const token = parseHostToken(value);
    if (!token) {
      throw new Error(
        `ALLOWED_HOSTS entry "${value}" must be a hostname or IP ` +
          'address, optionally with a port (e.g. api.example.com ' +
          'or api.example.com:8443); wildcards and URLs are not ' +
          'accepted',
      );
    }
    const formatted = formatHostToken(token);
    if (!parsed.includes(formatted)) parsed.push(formatted);
  }
  if (parsed.length > MAX_ALLOWED_HOSTS) {
    throw new Error(
      `ALLOWED_HOSTS must name at most ${MAX_ALLOWED_HOSTS} hosts`,
    );
  }
  return parsed;
}

function isLoopbackName(canonicalName) {
  if (canonicalName === 'localhost'
      || canonicalName.endsWith('.localhost')) {
    return true;
  }
  const bytes = ipBytes(canonicalName);
  if (!bytes) return false;
  if (bytes.length === 4) return bytes[0] === 127;
  return bytes.every((byte, index) => byte === (index === 15 ? 1 : 0));
}

// Verdict for one request's Host header: 'ok', 'invalid'
// (missing or malformed -- a 400) or 'not_allowed' (a
// well-formed name this service does not answer to -- a 421).
// `allowedHosts` is the parsed ALLOWED_HOSTS list; `bindHost`
// is the configured HOST, honoured as an implicit entry only
// when it names one specific interface (a wildcard bind names
// none, so it allows nothing by itself).
function hostHeaderVerdict(hostHeader, allowedHosts = [], bindHost = '') {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) {
    return 'invalid';
  }
  const token = parseHostToken(hostHeader);
  if (!token) return 'invalid';
  if (isLoopbackName(token.name)) return 'ok';
  const bind = parseHostToken(bindHost);
  if (bind && bind.port === null
      && bind.name !== '0.0.0.0'
      && bind.name !== '0:0:0:0:0:0:0:0'
      && bind.name === token.name) {
    return 'ok';
  }
  for (const entry of allowedHosts || []) {
    const allowed = parseHostToken(entry);
    if (allowed && allowed.name === token.name
        && (allowed.port === null || allowed.port === token.port)) {
      return 'ok';
    }
  }
  return 'not_allowed';
}

// Minimum strength for a secret that actually guards
// something (any configured API key, a caller-supplied
// webhook signing secret): length
// alone accepts "aaaaaaaaaaaaaaaa" and "1234567890123456", so
// the value must also carry real entropy -- enough distinct
// characters, enough total Shannon entropy, and no simple
// repetition or constant-step sequence a guesser tries first.
// A randomly generated value of 16+ characters passes easily.
function assertKeyStrength(key, label, noun = 'key') {
  if (key.length < 16) {
    throw new Error(`${label} must be at least 16 characters`);
  }
  const frequencies = new Map();
  for (const char of key) {
    frequencies.set(char, (frequencies.get(char) || 0) + 1);
  }
  let entropyPerChar = 0;
  for (const count of frequencies.values()) {
    const p = count / key.length;
    entropyPerChar -= p * Math.log2(p);
  }
  const entropyBits = entropyPerChar * key.length;
  let repeated = false;
  for (let period = 1; period <= Math.min(8, Math.floor(key.length / 2)); period += 1) {
    const pattern = key.slice(0, period);
    if (pattern.repeat(Math.ceil(key.length / period)).slice(0, key.length) === key) {
      repeated = true;
      break;
    }
  }
  const steps = new Map();
  for (let i = 1; i < key.length; i += 1) {
    const step = key.charCodeAt(i) - key.charCodeAt(i - 1);
    if (step !== 0) steps.set(step, (steps.get(step) || 0) + 1);
  }
  const dominantStep = Math.max(0, ...steps.values());
  const sequential = dominantStep >= Math.ceil((key.length - 1) * 0.8);
  if (frequencies.size < 8 || entropyBits < 50 || repeated || sequential) {
    // "label -- too weak", not "label is too weak" or
    // "label: too weak": served error messages pass through
    // the credential redactor, which reads "secret is <word>"
    // and "secret: <word>" as leaked values and would redact
    // the word that follows.
    throw new Error(
      `${label} -- too weak; use a randomly generated ${noun} of at ` +
        'least 16 characters (repeated, sequential or ' +
        `low-diversity ${noun}s are refused)`,
    );
  }
}

function loadConfig(overrides = {}) {
  loadDotEnv(path.join(__dirname, '..', '.env'));

  const source = (process.env.DATA_SOURCE || 'auto').trim().toLowerCase();
  if (!['auto', 'chain', 'mock'].includes(source)) {
    // A typo here must not degrade to "auto", which can end up
    // serving mock demo data where chain data was expected.
    throw new Error('DATA_SOURCE must be auto, chain or mock');
  }
  // NODE_ENV is a whitelist, not a production-or-else switch:
  // "prodution" or "prod" silently reading as non-production
  // would drop every production invariant (chain-only data,
  // https RPC, key required) while the operator believes they
  // are enforced. Unset is the local-development default.
  const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase();
  if (!['', 'development', 'test', 'production'].includes(nodeEnv)) {
    throw new Error(
      `NODE_ENV must be development, test or production, got "${nodeEnv}"`,
    );
  }
  const config = {
    // auto: chain when genlayer-js is installed, mock otherwise.
    // chain: strict chain reads. mock: built-in demo data, no chain.
    dataSource: source,
    // Secure by default: loopback only. Binding a routable
    // address requires WEBHOOK_API_KEY, and production requires
    // a key on any bind unless proxy authentication is declared
    // explicitly (both checked below).
    host: process.env.HOST || '127.0.0.1',
    port: intFromEnv('PORT', 8787, 0, 65535),
    // Defaults are the current Clarke deployment (chain 4221).
    // The historical Studio Next full build stays readable by
    // setting CONTRACT_ADDRESS, RPC_URL and CHAIN_ID=61997
    // together (see backend/README.md).
    contractAddress: addressFromEnv(
      'CONTRACT_ADDRESS',
      '0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5',
    ),
    rpcUrl: rpcUrlFromEnv('RPC_URL', 'https://rpc.clarke.genlayer.com'),
    // Explicit opt-in for a plain-http RPC endpoint on loopback
    // (a local node or tunnel). Without it, production requires
    // https:// RPC so reads cannot be tampered with in transit;
    // a public http:// endpoint is refused in production even
    // with this switch set.
    rpcAllowLoopbackHttp: boolFromEnv('RPC_ALLOW_LOOPBACK_HTTP', false),
    rpcTimeoutMs: intFromEnv('RPC_TIMEOUT_MS', 30000, 1000, 120000),
    // Transient RPC failures (timeout, reset, 429/5xx) retry with
    // exponential backoff and full jitter before the poll fails.
    rpcMaxRetries: intFromEnv('RPC_MAX_RETRIES', 2, 0, 5),
    rpcRetryBaseMs: intFromEnv('RPC_RETRY_BASE_MS', 250, 0, 30000),
    chainId: intFromEnv('CHAIN_ID', 4221, 1, Number.MAX_SAFE_INTEGER),
    pollIntervalMs: intFromEnv('POLL_INTERVAL_MS', 15000, 1000, 3600000),
    // Readiness freshness budget. 0 derives it from the poll
    // interval and RPC timeout (see server.js).
    healthStaleAfterMs: intFromEnv('HEALTH_STALE_AFTER_MS', 0, 0, 3600000),
    // Activity backfill pages per poll (100 entries each). The
    // cursor advances contiguously, so a larger backlog simply
    // takes more polls and health reports the gap meanwhile.
    activityBackfillMaxPages: intFromEnv('ACTIVITY_BACKFILL_MAX_PAGES', 50, 1, 1000),
    dbPath: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'agent-escrow.db'),
    // No CORS by default. Set CORS_ORIGIN to an explicit origin (or
    // a comma-separated allowlist) for a browser frontend; '*' is
    // honoured only when the operator writes it deliberately.
    corsOrigin: process.env.CORS_ORIGIN || '',
    production: nodeEnv === 'production',
    // Escape hatch for a trusted private network only; never set in
    // production (rejected below when NODE_ENV=production).
    allowInsecurePublic: boolFromEnv('ALLOW_INSECURE_PUBLIC', false),
    // Explicit declaration that a reverse proxy in front of a
    // loopback bind authenticates the operator and restricts
    // /api/webhooks* itself. This is the only production
    // alternative to WEBHOOK_API_KEY: a loopback bind alone
    // says nothing about who the proxy lets through, so
    // production must not infer proxy authentication from it.
    // It never exempts a non-loopback bind (direct access
    // would bypass the proxy) and it does not imply
    // TRUST_PROXY, which only governs X-Forwarded-For.
    proxyAuthenticated: boolFromEnv('PROXY_AUTHENTICATED', false),
    // X-Forwarded-For is believed only from a loopback peer or
    // a peer named in TRUSTED_PROXIES (checked at request time
    // in server.js, and for shape below): with a routable bind
    // and no trusted list, any client could forge the header
    // and mint a fresh rate-limit bucket per request.
    trustProxy: boolFromEnv('TRUST_PROXY', false),
    trustedProxies: parseTrustedProxies(process.env.TRUSTED_PROXIES || ''),
    // Public names this service answers to, beyond loopback
    // and the bind host (see hostHeaderVerdict): the Host a
    // reverse proxy forwards, or the name a direct deployment
    // is reached by. Empty keeps the loopback-only default;
    // a request under any other name is refused before
    // routing, which is what stops a DNS-rebinding name that
    // resolves to this host from reaching the API.
    allowedHosts: parseAllowedHosts(process.env.ALLOWED_HOSTS || ''),
    // Per-client token bucket: burst capacity, then a steady refill.
    rateLimitCapacity: intFromEnv('RATE_LIMIT_CAPACITY', 120, 1, 100000),
    rateLimitRefillPerSecond: intFromEnv('RATE_LIMIT_REFILL_PER_SECOND', 2, 1, 100000),
    // Hard cap on per-client rate-limit buckets held in memory.
    // Clients beyond the cap share one overflow bucket instead
    // of growing the map (rotating source addresses must not be
    // a memory lever).
    rateLimitMaxBuckets: intFromEnv('RATE_LIMIT_MAX_BUCKETS', 10000, 1, 1000000),
    // Hard cap on simultaneous HTTP connections; excess
    // connections are refused by the server instead of queueing
    // sockets (and their buffers) without bound.
    maxConnections: intFromEnv('MAX_CONNECTIONS', 512, 1, 100000),
    maxWebhooks: intFromEnv('MAX_WEBHOOKS', 100, 1, 100000),
    webhookApiKey: process.env.WEBHOOK_API_KEY || '',
    webhookTimeoutMs: intFromEnv('WEBHOOK_TIMEOUT_MS', 5000, 500, 60000),
    // Default retry schedule covers a receiver outage of hours,
    // not minutes: 10 attempts with jittered exponential backoff
    // from 60s, each delay capped at one hour (delay caps before
    // attempts 2-10 are 60/120/240/480/960/1920/3600/3600/3600s
    // and actual delays jitter to 50-100% of the cap, so the
    // whole schedule spans roughly 2-4 hours plus per-attempt
    // timeouts). A receiver down longer than that leaves a
    // failed delivery the operator can redeliver. The bounds
    // allow an operator to stretch the schedule to a day-scale
    // one (20 attempts, a one-hour first delay, a one-day delay
    // ceiling); the persisted next_attempt_at and the segmented
    // backoff timer already handle waits of that length.
    webhookMaxAttempts: intFromEnv('WEBHOOK_MAX_ATTEMPTS', 10, 1, 20),
    webhookRetryBaseMs: intFromEnv('WEBHOOK_RETRY_BASE_MS', 60000, 0, 3600000),
    webhookRetryMaxMs: intFromEnv('WEBHOOK_RETRY_MAX_MS', 3600000, 0, 86400000),
    webhookAllowPrivate: boolFromEnv('WEBHOOK_ALLOW_PRIVATE', false),
    // HTTPS-only webhook receivers. Defaults on unless private
    // targets are allowed for local development; always on in
    // production regardless of the environment value.
    webhookRequireHttps: boolFromEnv('WEBHOOK_REQUIRE_HTTPS', true),
    webhookConcurrency: intFromEnv('WEBHOOK_CONCURRENCY', 5, 1, 100),
    // Backpressure on the delivery outbox: at most this many
    // pending/delivering rows per subscription. Enqueues past
    // the cap are dropped and counted (the dropped row keeps
    // its full payload in the pruned finished log, so it can
    // be redelivered once the queue drains), so a receiver
    // that stays down cannot grow the outbox (and the
    // in-memory queue that mirrors it) without bound.
    webhookMaxPendingPerWebhook: intFromEnv(
      'WEBHOOK_MAX_PENDING_PER_WEBHOOK', 1000, 1, 100000,
    ),
    shutdownTimeoutMs: intFromEnv('SHUTDOWN_TIMEOUT_MS', 10000, 100, 300000),
    emitOnFirstSync: boolFromEnv('EMIT_ON_FIRST_SYNC', false),
    // Page size for get_deals; the contract caps list views at 100.
    pageSize: 100,
    activityLimit: 100,
  };
  // Overrides are held to the same ranges as environment values,
  // and unknown keys are rejected: a misspelled override that is
  // silently ignored is the same class of bug as a clamped env
  // value. Bounds mirror the intFromEnv ranges above.
  const numericBounds = {
    port: [0, 65535],
    rpcTimeoutMs: [100, 120000],
    rpcMaxRetries: [0, 5],
    rpcRetryBaseMs: [0, 30000],
    chainId: [1, Number.MAX_SAFE_INTEGER],
    pollIntervalMs: [100, 3600000],
    healthStaleAfterMs: [0, 3600000],
    activityBackfillMaxPages: [1, 1000],
    rateLimitCapacity: [1, 100000],
    rateLimitRefillPerSecond: [1, 100000],
    rateLimitMaxBuckets: [1, 1000000],
    maxConnections: [1, 100000],
    maxWebhooks: [1, 100000],
    webhookTimeoutMs: [100, 60000],
    webhookMaxAttempts: [1, 20],
    webhookRetryBaseMs: [0, 3600000],
    webhookRetryMaxMs: [0, 86400000],
    webhookConcurrency: [1, 100],
    webhookMaxPendingPerWebhook: [1, 100000],
    shutdownTimeoutMs: [100, 300000],
    pageSize: [1, 100],
    activityLimit: [1, 100],
  };
  for (const key of Object.keys(overrides)) {
    if (!(key in config)) {
      throw new Error(`unknown config override "${key}"`);
    }
  }
  Object.assign(config, overrides);
  // Boolean switches must be actual booleans. A string override
  // like production: "false" or webhookAllowPrivate: "0" is
  // truthy and would silently enable the very thing the caller
  // spelled as off -- the override twin of a mistyped env value.
  for (const key of [
    'rpcAllowLoopbackHttp',
    'production',
    'allowInsecurePublic',
    'proxyAuthenticated',
    'trustProxy',
    'webhookAllowPrivate',
    'webhookRequireHttps',
    'emitOnFirstSync',
  ]) {
    if (typeof config[key] !== 'boolean') {
      throw new Error(`${key} must be a boolean, got ${JSON.stringify(config[key])}`);
    }
  }
  for (const [key, [min, max]] of Object.entries(numericBounds)) {
    const value = config[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${key} must be an integer between ${min} and ${max}, got ${value}`);
    }
  }
  if (config.healthStaleAfterMs !== 0 && config.healthStaleAfterMs < 1000) {
    throw new Error(
      `healthStaleAfterMs must be 0 (derived) or at least 1000, got ${config.healthStaleAfterMs}`,
    );
  }
  if (typeof config.host !== 'string' || !config.host.trim()) {
    throw new Error('host must be a non-empty string');
  }
  config.host = config.host.trim();
  // The bind host must name an interface, a hostname or a
  // wildcard, judged now rather than at listen time: a
  // mistyped address ("127.999.1.1", "999.1.1.1", a URL, a
  // host:port pair) otherwise either fails the bind with an
  // opaque resolver error or -- worse, for a numeric name a
  // resolver answers for -- binds somewhere the operator did
  // not write while the loopback checks judged the spelling.
  // A bracketed IPv6 literal is normalised to the bare form
  // listen() takes; a link-local zone id is kept, as bind
  // needs it to name the interface.
  {
    let host = config.host;
    const bracketed = host.match(/^\[([^\]]+)\]$/);
    if (bracketed) host = bracketed[1];
    const zoneAt = host.indexOf('%');
    const bare = zoneAt === -1 ? host : host.slice(0, zoneAt);
    const zone = zoneAt === -1 ? '' : host.slice(zoneAt + 1);
    if ((zoneAt !== -1 && !/^[A-Za-z0-9_.-]+$/.test(zone))
        || !canonicalHostName(bare)) {
      throw new Error(
        'HOST must be an IP address, a hostname or a wildcard ' +
          '(0.0.0.0 / ::), without a port or URL syntax',
      );
    }
    config.host = zoneAt === -1 ? bare : `${bare}%${zone}`;
  }
  if (typeof config.dbPath !== 'string' || !config.dbPath) {
    throw new Error('dbPath must be a non-empty string');
  }
  if (!['auto', 'chain', 'mock'].includes(config.dataSource)) {
    throw new Error('dataSource must be auto, chain or mock');
  }
  if (!ADDRESS_RE.test(String(config.contractAddress))) {
    throw new Error(`contractAddress must be a 0x address with 40 hex digits`);
  }
  if (/^0x0{40}$/i.test(String(config.contractAddress))) {
    // The zero address is a placeholder, not a deployment:
    // every poll against it fails (or reads empty) while the
    // service reports itself configured for a contract.
    throw new Error(
      'CONTRACT_ADDRESS must not be the zero address; set it to ' +
        'the deployed escrow contract',
    );
  }
  // Overrides are held to the same shape as environment values:
  // an rpcUrl override must not smuggle in a scheme the env
  // loader would have refused.
  if (/[\s\u0000-\u001f\u007f]/.test(String(config.rpcUrl).trim())) {
    throw new Error('rpcUrl must be a valid URL');
  }
  let rpcUrl;
  try {
    rpcUrl = new URL(String(config.rpcUrl).trim());
  } catch {
    throw new Error('rpcUrl must be a valid URL');
  }
  if (rpcUrl.protocol !== 'http:' && rpcUrl.protocol !== 'https:') {
    throw new Error('rpcUrl must start with http:// or https://');
  }
  if (!isPlausibleHostname(rpcUrl.hostname)
      || (rpcUrl.port && Number(rpcUrl.port) === 0)
      || rpcUrl.hash) {
    // Same fail-fast rule as every other config value: a host
    // no resolver will answer for ("https://./api") is a typo
    // to surface at startup, not a poll failure forever. A
    // fragment is never sent to the endpoint, so one in the
    // configured URL is a paste error hiding the real path.
    throw new Error('rpcUrl must be a valid URL');
  }
  config.rpcUrl = rpcUrl.toString();
  if (typeof config.webhookApiKey !== 'string') {
    throw new Error('webhookApiKey must be a string');
  }
  // A key pasted into .env with surrounding whitespace must
  // match the header clients send, not silently become a
  // different (and longer, so length checks pass) secret.
  config.webhookApiKey = config.webhookApiKey.trim();
  if (config.webhookApiKey
      && !/^[!-~]+$/.test(config.webhookApiKey)) {
    // The key travels in an HTTP header (x-api-key, or the
    // Bearer token, which cannot contain a space at all): a
    // key with internal whitespace, control or non-ASCII
    // characters is one no client can present as configured,
    // so it locks the operator out while looking set. Refuse
    // it at startup instead of at the first 401.
    throw new Error(
      'WEBHOOK_API_KEY must be printable ASCII without spaces ' +
        '(it is sent in an HTTP header)',
    );
  }
  // CORS entries are origins, not URLs: scheme://host[:port]
  // with no trailing slash, path, query or fragment. A browser
  // Origin header never carries those, so an entry written
  // with one would simply never match -- fail fast instead of
  // serving a frontend that is mysteriously blocked.
  if (typeof config.corsOrigin !== 'string') {
    throw new Error('corsOrigin must be a string');
  }
  if (config.corsOrigin.trim() === '') {
    config.corsOrigin = '';
  } else {
    const origins = [];
    for (const origin of config.corsOrigin.split(',').map((entry) => entry.trim())) {
      if (origin === '*') {
        origins.push('*');
        continue;
      }
      let url = null;
      try {
        url = new URL(origin);
      } catch {
        url = null;
      }
      if (
        !url
        || (url.protocol !== 'http:' && url.protocol !== 'https:')
        || !isPlausibleHostname(url.hostname)
        || (url.port && Number(url.port) === 0)
        || url.username
        || url.password
        || url.search
        || url.hash
        || !/^https?:\/\/[^/?#]+$/i.test(origin)
      ) {
        throw new Error(
          'CORS_ORIGIN entries must be origins without a trailing slash ' +
            'or path (e.g. https://frontend.example.com)',
        );
      }
      // Store the canonical serialization a browser sends
      // (lowercase scheme/host, default port dropped), so
      // HTTPS://Example.COM:443 matches the Origin header
      // https://example.com instead of never matching.
      origins.push(url.origin);
    }
    config.corsOrigin = [...new Set(origins)].join(',');
  }
  // Overrides get the same parsing as the environment value:
  // a comma-separated string or an array of IP/CIDR entries,
  // normalised to the array the server matches peers against.
  if (typeof config.trustedProxies !== 'string'
      && !Array.isArray(config.trustedProxies)) {
    throw new Error('trustedProxies must be a string or an array of IP/CIDR entries');
  }
  config.trustedProxies = parseTrustedProxies(config.trustedProxies);
  // Same for ALLOWED_HOSTS: a comma-separated string or an
  // array of host[:port] entries, normalised to the parsed
  // list the server matches the Host header against.
  if (typeof config.allowedHosts !== 'string'
      && !Array.isArray(config.allowedHosts)) {
    throw new Error(
      'allowedHosts must be a string or an array of host entries',
    );
  }
  config.allowedHosts = parseAllowedHosts(config.allowedHosts);
  if (config.trustedProxies.length > 0 && !config.trustProxy) {
    // A trusted list nobody consults is a silent no-op: the
    // operator believes forwarded headers are honoured from
    // those proxies while the limiter keys on the proxy itself.
    throw new Error('TRUSTED_PROXIES requires TRUST_PROXY=1');
  }
  if (config.trustProxy && !isLoopbackHost(config.host)
      && config.trustedProxies.length === 0) {
    // The forgery this prevents: TRUST_PROXY=1 on a routable
    // bind with no named proxies means every directly exposed
    // client can claim any X-Forwarded-For and rotate rate-
    // limit buckets at will. Either the proxy is on this host
    // (loopback bind, loopback peer) or it is named.
    throw new Error(
      `TRUST_PROXY=1 requires a loopback HOST or TRUSTED_PROXIES ` +
        `naming the proxy addresses, got HOST=${config.host}; ` +
        'otherwise any client can forge X-Forwarded-For and ' +
        'bypass the rate limit',
    );
  }
  // Cross-field invariants: each value is in range alone, but
  // the pair describes a schedule/budget that cannot work as
  // written, and silently running the clamped version hides
  // the operator's typo.
  if (config.webhookRetryMaxMs < config.webhookRetryBaseMs) {
    throw new Error(
      `WEBHOOK_RETRY_MAX_MS (${config.webhookRetryMaxMs}) must be at ` +
        `least WEBHOOK_RETRY_BASE_MS (${config.webhookRetryBaseMs})`,
    );
  }
  if (config.healthStaleAfterMs !== 0
      && config.healthStaleAfterMs <= config.pollIntervalMs) {
    // A freshness budget at or below the poll interval marks
    // the cache stale between every pair of successful polls:
    // readiness would flap (or stick) at 503 on a healthy
    // service. 0 derives a budget above the interval instead.
    throw new Error(
      `HEALTH_STALE_AFTER_MS (${config.healthStaleAfterMs}) must exceed ` +
        `POLL_INTERVAL_MS (${config.pollIntervalMs}), or be 0 to derive it`,
    );
  }
  if (config.production) {
    // Production invariants cannot be configured away.
    if (config.port === 0) {
      // PORT=0 asks the OS for an ephemeral port: fine for
      // tests, but a production service (and the proxy routing
      // to it) needs the fixed port the operator configured.
      throw new Error('PORT must not be 0 in production');
    }
    if (config.dataSource !== 'chain') {
      // "auto" can fall back to mock demo data when the
      // dependency is missing, and "mock" is demo data by
      // definition; neither may serve as production chain data.
      throw new Error(
        `DATA_SOURCE must be chain in production, got "${config.dataSource}"`,
      );
    }
    if (rpcUrl.protocol !== 'https:') {
      const loopbackRpc = isLoopbackHost(rpcUrl.hostname);
      if (!loopbackRpc || !config.rpcAllowLoopbackHttp) {
        throw new Error(
          'RPC_URL must use https:// in production' +
            (loopbackRpc
              ? '; set RPC_ALLOW_LOOPBACK_HTTP=1 to allow a plain-http ' +
                'RPC endpoint on loopback only'
              : ' (RPC_ALLOW_LOOPBACK_HTTP only exempts a loopback endpoint)'),
        );
      }
    }
    if (config.webhookAllowPrivate) {
      throw new Error('WEBHOOK_ALLOW_PRIVATE must not be set in production');
    }
    if (config.allowInsecurePublic) {
      throw new Error('ALLOW_INSECURE_PUBLIC must not be set in production');
    }
    config.webhookRequireHttps = true;
    if (!config.webhookApiKey && !config.proxyAuthenticated) {
      // A loopback bind is not authentication: behind a
      // reverse proxy every proxied client arrives from
      // loopback, so without a key the management API is as
      // open as the proxy's routing makes it. Production
      // therefore requires the key by default on any bind;
      // the only alternative is the operator explicitly
      // declaring that the proxy authenticates and restricts
      // /api/webhooks* (PROXY_AUTHENTICATED=1, loopback only,
      // enforced below).
      throw new Error(
        'WEBHOOK_API_KEY is required in production (at least 16 ' +
          'characters), including on a loopback bind behind a ' +
          'reverse proxy; set PROXY_AUTHENTICATED=1 only when ' +
          'the proxy itself authenticates the operator and ' +
          'restricts /api/webhooks*',
      );
    }
  } else if (config.webhookAllowPrivate && overrides.webhookRequireHttps === undefined
             && process.env.WEBHOOK_REQUIRE_HTTPS === undefined) {
    // Local development against a loopback receiver is the one
    // place plain http webhooks make sense.
    config.webhookRequireHttps = false;
  }
  if (config.webhookApiKey) {
    // A configured key guards webhook management in every
    // shape, loopback development included: the bind limits
    // who can reach the port, but a guessable key still
    // authenticates whoever does (a proxied client, another
    // local process, a browser the operator is logged into)
    // while looking protected. No key at all stays the
    // local-development shape above; setting a weak one is
    // an operator error, refused at startup like any other.
    // Neither escape hatch exempts it: PROXY_AUTHENTICATED
    // and ALLOW_INSECURE_PUBLIC waive the key requirement,
    // not the strength of a key that is present and enforced.
    assertKeyStrength(config.webhookApiKey, 'WEBHOOK_API_KEY');
  }
  if (config.proxyAuthenticated && !isLoopbackHost(config.host)) {
    // Proxy authentication only holds when the proxy is the
    // sole path in. A routable bind can be reached directly,
    // bypassing whatever the proxy restricts, so the
    // declaration is refused rather than silently ignored.
    throw new Error(
      `PROXY_AUTHENTICATED=1 requires a loopback HOST, got ` +
        `HOST=${config.host}; bind 127.0.0.1 behind the ` +
        'authenticating proxy, or set WEBHOOK_API_KEY and ' +
        'unset PROXY_AUTHENTICATED',
    );
  }
  if (!isLoopbackHost(config.host)) {
    // Anything reachable off-host needs an API key (held to
    // the strength bar above whenever one is set). The one
    // exception is the explicit trusted-network escape
    // hatch, which production already rejected above.
    if (!config.webhookApiKey && !config.allowInsecurePublic) {
      throw new Error(
        `HOST=${config.host} is not loopback; set WEBHOOK_API_KEY ` +
          '(at least 16 characters) so webhook management is ' +
          'authenticated, bind 127.0.0.1 behind a reverse proxy ' +
          '(in production with a key, or PROXY_AUTHENTICATED=1 ' +
          'when the proxy restricts /api/webhooks*), or set ' +
          'ALLOW_INSECURE_PUBLIC=1 on a trusted private network only',
      );
    }
  }
  return config;
}

module.exports = {
  loadConfig, isLoopbackHost, isTrustedProxyPeer, assertKeyStrength,
  parseAllowedHosts, hostHeaderVerdict, parseHostToken,
};
