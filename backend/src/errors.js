'use strict';

// Error text crosses trust boundaries: RPC and fetch failures
// routinely embed the full endpoint URL (whose path or query
// often carries the API key), and the indexer stores the last
// failure in SQLite and serves it from /health. Everything that
// is stored or served therefore passes through here first:
// credentials and URL paths/queries are redacted, control
// characters are flattened, and the message is capped so a
// hostile or broken upstream cannot bloat health responses or
// the delivery log with a megabyte "error".
const MAX_ERROR_MESSAGE_CHARS = 512;

const REDACTED = '[redacted]';

// Replace a URL with scheme + host only. The path, query and
// userinfo are exactly where provider keys live
// (https://rpc.example.com/v3/<key>, ?apiKey=<key>,
// https://user:pass@host/), so none of them survive; the host
// stays because it is the diagnostically useful part and is
// already known to anyone who can read the service config.
function redactUrl(match) {
  // Trailing sentence punctuation is not part of the URL.
  let suffix = '';
  let candidate = match;
  while (/[.,;:!?]$/.test(candidate)) {
    suffix = candidate.slice(-1) + suffix;
    candidate = candidate.slice(0, -1);
  }
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return REDACTED + suffix;
  }
  const hasSecretPart = Boolean(
    url.username || url.password || url.search || url.hash
    || (url.pathname && url.pathname !== '/'),
  );
  return `${url.protocol}//${url.host}${hasSecretPart ? `/${REDACTED}` : ''}${suffix}`;
}

function sanitizeErrorMessage(value, maxChars = MAX_ERROR_MESSAGE_CHARS) {
  if (value === null || value === undefined) return '';
  const raw = value instanceof Error
    ? String(value.message || value)
    : String(value);
  let text = raw
    // Flatten newlines/control characters: one line, no log or
    // header injection through a crafted upstream message.
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    // PEM private-key blocks, whole or truncated: the base64
    // body is not hex, so the long-hex rule below cannot see
    // it, and a truncated block still carries most of the key.
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi,
      REDACTED,
    )
    // Any scheme's authority URL, not just http(s): an
    // upstream failure naming a wss:// RPC endpoint, a
    // postgres:// / redis:// / amqp:// DSN or an ftp://
    // target carries the same key in its userinfo, path or
    // query, and health serves this text unauthenticated.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>\])}]+/gi, redactUrl)
    // Authorization headers and bearer/basic credentials, with
    // or without the header name in front. The whole header
    // value goes: "Authorization: Basic <base64>" carries the
    // credential in the second token, and Digest carries it in
    // comma-separated parameters (response="..."), so redacting
    // only the scheme would leave it in the log.
    .replace(
      /\b(authorization\s*[:=]\s*)[^\s,;]+(?:\s+[^\s,;]+)?(?:\s*,\s*[\w-]+=(?:"[^"]*"|[^\s,;]+))*/gi,
      `$1${REDACTED}`,
    )
    // A challenge is not a credential: "Bearer realm=..."
    // names the realm a 401 asks for, and redacting the
    // realm parameter mangles the one spelling a diagnostic
    // message may legitimately quote.
    .replace(/\b(bearer|basic)\s+(\S+)/gi, (match, scheme, token) =>
      (/^realm=/i.test(token) ? match : `${scheme} ${REDACTED}`))
    // Cookie headers carry session credentials the same way.
    .replace(
      /\b((?:set-)?cookie\s*[:=]\s*)(?:[^\s;=]+=[^\s;]*;?\s*)+/gi,
      `$1${REDACTED} `,
    )
    // The double-encoded JSON spelling: an upstream error
    // body quoted inside another JSON string arrives as
    // {\"apiKey\":\"...\"}, where every quote the pair rule
    // below keys on is backslash-escaped and the value
    // served verbatim. Same credential words, judged in
    // the escaped spelling; a doubled backslash inside the
    // value is its own escape and does not end it early.
    .replace(
      /(\\["'])([\w-]*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|private[_-]?key|signature|sig|session(?:[_-]?id)?|key)[\w-]*)(\\["'])(\s*[:=]\s*)(\\["'])(?:\\{2,}.|[^"\\]|\\(?![\"']))*?(\\["'])/gi,
      `$1$2$3$4$5${REDACTED}$6`,
    )
    // A labelled mnemonic / seed phrase: twelve to
    // twenty-four short words after the label is the
    // phrase itself, not diagnostic prose about one, and
    // no key=value rule can see it -- the value is mostly
    // spaces. The word count and length are the BIP39
    // shape, so "seed phrase is required for recovery"
    // (too few words) stays readable.
    .replace(
      /\b(mnemonic(?:\s+phrase)?|seed\s+phrase|recovery\s+phrase)(\s*(?:is|:|=)\s*)(?:"[^"]*"|'[^']*'|(?:[a-z]{3,8}(?:\s*,\s*|\s+)){11,23}[a-z]{3,8}\b)/gi,
      `$1$2${REDACTED}`,
    )
    // key=value / key: value credential pairs, including bare
    // query strings that were not part of a full URL. The key
    // name may carry prefixes/suffixes around the credential
    // word (aws_secret_access_key, x-agent-escrow-signature),
    // and the value may be quoted. The JSON spelling counts
    // too -- {"apiKey":"..."} is how an upstream error body
    // names the credential it rejected, and the quote between
    // key and colon used to defeat the pair match entirely,
    // serving the value verbatim. Quoted values honour
    // backslash escapes so an escaped quote inside the value
    // does not end it early and leak the remainder.
    .replace(
      /(?<![\w-])(["']?)([\w-]*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|private[_-]?key|signature|sig|session(?:[_-]?id)?|key)[\w-]*|api[-_ ]key|access[-_ ]token|refresh[-_ ]token|auth[-_ ]token|private[-_ ]key)\1(\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi,
      `$1$2$1$3${REDACTED}`,
    )
    // The prose spelling: "password is hunter2", "api key is
    // abc". Only the "is" form -- a bare keyword followed by a
    // word is ordinary diagnostic text ("secret must be a
    // string...") that served error messages rely on.
    .replace(
      /\b(api[-_ ]?key|access[-_ ]?token|secret|password|passwd|private[-_ ]?key)(\s+is\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,
      `$1$2${REDACTED}`,
    )
    // Bare credentials in a provider's own format, with no
    // key name or URL around them for the pair/URL rules
    // above to judge: an upstream failure that quotes the
    // key it rejected ("invalid key sk_live_...") served it
    // verbatim from /health. Each pattern is the issuer's
    // documented prefix plus a body long enough that an
    // ordinary word cannot match it; a publishable key
    // (pk_live_...) is not a secret and stays readable.
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, REDACTED)
    .replace(/\bwhsec_[A-Za-z0-9]{16,}\b/g, REDACTED)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED)
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED)
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED)
    .replace(/\bglpat-[0-9A-Za-z_-]{20,}\b/g, REDACTED)
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, REDACTED)
    // The same bare-format rule for the other issuers an
    // agent stack quotes back at its caller (npm, Hugging
    // Face, Shopify, SendGrid, DigitalOcean, Groq, xAI,
    // Perplexity, Linear, Supabase, Square, a Google OAuth
    // access token), mirroring the frontend/SDK sanitisers:
    // distinctive prefix plus the issuer's own body length,
    // so prose naming the prefix stays readable.
    .replace(/\bnpm_[A-Za-z0-9]{36,}\b/g, REDACTED)
    .replace(/\bhf_[A-Za-z0-9]{34,}\b/g, REDACTED)
    .replace(/\bshp(?:at|ss|ca|pa)_[0-9a-fA-F]{32,}\b/g, REDACTED)
    .replace(/\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g, REDACTED)
    .replace(/\bdop_v1_[0-9a-fA-F]{64}\b/g, REDACTED)
    .replace(/\bgsk_[A-Za-z0-9]{40,}\b/g, REDACTED)
    .replace(/\bxai-[A-Za-z0-9]{40,}\b/g, REDACTED)
    .replace(/\bpplx-[A-Za-z0-9]{40,}\b/g, REDACTED)
    .replace(/\blin_api_[A-Za-z0-9]{40,}\b/g, REDACTED)
    .replace(/\bsbp_[0-9a-fA-F]{40,}\b/g, REDACTED)
    .replace(/\bsq0(?:atp|csp)-[A-Za-z0-9_-]{20,}\b/g, REDACTED)
    .replace(/\bya29\.[A-Za-z0-9_-]{20,}\b/g, REDACTED)
    // JWTs and long hex blobs (private keys are 64 hex
    // digits, and this service's own generated webhook
    // secret is 48; a transaction hash is indistinguishable
    // from either, and losing it from an error string costs
    // nothing). A 40-hex address stays readable.
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED)
    .replace(/\b0x[0-9a-fA-F]{48,}\b/g, REDACTED)
    .replace(/\b[0-9a-fA-F]{48,}\b/g, REDACTED)
    .replace(/\s+/g, ' ')
    .trim();
  const cap = Number.isInteger(maxChars) && maxChars > 0
    ? maxChars
    : MAX_ERROR_MESSAGE_CHARS;
  if (text.length > cap) {
    text = text.slice(0, Math.max(0, cap - 3)).trimEnd();
    // A cap landing inside a surrogate pair would leave a
    // lone high surrogate in the served JSON -- strict
    // parsers and UTF-8 encoders reject it, so the error
    // body itself becomes unreadable exactly when the
    // upstream message was exotic enough to need capping.
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    text = `${text}...`;
  }
  return text;
}

module.exports = { sanitizeErrorMessage, MAX_ERROR_MESSAGE_CHARS };
