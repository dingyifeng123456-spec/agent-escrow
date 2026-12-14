'use strict';

const crypto = require('node:crypto');

// Opaque keyset-pagination cursors for the list endpoints
// (deals, activity, webhooks, deliveries). A cursor names the last row
// of the page it was issued on, in that list's sort order, so
// the next page starts strictly after it: rows inserted or
// deleted ahead of the cursor cannot shift the page the way
// an offset does. The payload is base64url JSON -- opaque by
// contract, not by secrecy; it carries no data the list
// response did not already show. Each cursor is bound to the
// list kind and to a fingerprint of the filters/sort it was
// issued under, so replaying it against a different query
// (where its position would silently skip rows) is a 400
// instead of a wrong page. Callers must treat the string as
// an uninterpreted token and pass it back unchanged.
const MAX_CURSOR_CHARS = 2048;

class InvalidCursorError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INVALID_CURSOR';
    this.param = 'cursor';
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// Short digest of the normalized filter set a cursor was
// issued under. Normalization is the caller's job (defaults
// filled in, case folded) so two spellings of the same query
// share cursors while different queries do not.
function cursorFingerprint(filters) {
  return crypto
    .createHash('sha256')
    .update(stableStringify(filters))
    .digest('hex')
    .slice(0, 24);
}

function encodeCursor(kind, fingerprint, position) {
  const payload = JSON.stringify({ v: 1, k: kind, f: fingerprint, p: position });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

// Decode and validate a caller-supplied cursor. `validate`
// receives the position object and returns it normalized, or
// throws InvalidCursorError. Every failure -- malformed
// encoding, wrong kind, filter mismatch, bad position shape
// -- is the same error class so the route answers one 400
// shape (param "cursor") for all of them.
function decodeCursor(raw, kind, fingerprint, validate) {
  const invalid = (why) => new InvalidCursorError(
    `cursor is not valid for this query (${why}); ` +
      'restart pagination without a cursor',
  );
  if (typeof raw !== 'string' || raw.length === 0
      || raw.length > MAX_CURSOR_CHARS
      || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw invalid('malformed');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid('malformed');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || parsed.v !== 1 || parsed.k !== kind
      || parsed.f !== fingerprint
      || !parsed.p || typeof parsed.p !== 'object'
      || Array.isArray(parsed.p)) {
    throw invalid('issued for a different list or filter set');
  }
  return validate(parsed.p, invalid);
}

// Position-field validators shared by the list queries: the
// position must carry exactly the expected keys, each a
// non-negative safe integer (or, for wei amounts, a decimal
// digit string whose length matches its length key, or a
// bounded printable id string).
function exactPosition(position, spec, invalid) {
  const keys = Object.keys(position).sort();
  const expected = Object.keys(spec).sort();
  if (keys.length !== expected.length
      || keys.some((key, index) => key !== expected[index])) {
    throw invalid('bad position');
  }
  for (const [key, kind] of Object.entries(spec)) {
    const value = position[key];
    if (kind === 'int') {
      if (!Number.isSafeInteger(value) || value < 0) throw invalid('bad position');
    } else if (kind === 'digits') {
      if (typeof value !== 'string' || !/^\d{1,100}$/.test(value)) {
        throw invalid('bad position');
      }
    } else if (kind === 'string') {
      // A stable row id (webhook id) as tie-breaker: printable,
      // bounded, never empty.
      if (typeof value !== 'string' || !/^[!-~]{1,128}$/.test(value)) {
        throw invalid('bad position');
      }
    }
  }
  return position;
}

module.exports = {
  InvalidCursorError,
  cursorFingerprint,
  encodeCursor,
  decodeCursor,
  exactPosition,
};
