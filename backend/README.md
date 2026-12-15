# Agent Escrow backend

Indexer, REST API and webhook service for the Agent Escrow contract
(`0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`) on the GenLayer Clarke
testnet (chain 4221). The historical Studio Next full build
(`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`, chain 61997) stays
readable by setting `CONTRACT_ADDRESS`, `RPC_URL` and
`CHAIN_ID=61997` together.

The contract is the source of truth. This service polls its view
methods, caches the result in SQLite, diffs each snapshot against
the previous one, and serves the cache over HTTP. Frontends and
agents read from here instead of hammering the RPC, and anything
that needs to react to a deal changing state subscribes to a
webhook instead of polling.

**Deployment shape: single instance, single operator.** Run one
process against one SQLite file, operated by whoever holds the
`WEBHOOK_API_KEY`. There are no user accounts, tenants or
per-subscription owners: every webhook subscription belongs to
the operator, and the API key is one shared operator secret, not
an end-user credential. Do not run replicas against the same
database file or put the service behind a load balancer expecting
horizontal scale — the indexer, the delivery outbox and the
in-process rate limiter all assume one writer, and startup
enforces it: a file-backed database is claimed with an exclusive
instance lock (`<DB_PATH>.lock`), and a second instance pointed
at the same `DB_PATH` is refused before it can touch the
database. If several teams or end users need subscriptions, run
one instance per operator, or put your own authenticated
service in front and keep this one on loopback. In production
that front service is not implied by the loopback bind: either
`WEBHOOK_API_KEY` is set (the default requirement, on any bind),
or the operator explicitly declares `PROXY_AUTHENTICATED=1`,
meaning the proxy authenticates the operator and restricts
`/api/webhooks*` itself (see "Production checklist").

## Architecture

```
GenLayer Clarke testnet RPC
        |
        |  genlayer-js readContract:
        |  get_stats, get_deals (paged), get_activity
        v
  src/chain.js ----.        src/mock.js (demo data, no chain)
                   |               |
                   v               v
              src/indexer.js  (poll, normalize, diff)
                   |
                   v
              src/db.js  (SQLite cache: deals, activity,
                   |      stats, webhooks, deliveries)
                   |
        +----------+-----------+
        v                      v
  src/server.js          src/webhooks.js
  REST API               signed POST deliveries with retries
```

- **Indexer** (`src/indexer.js`) — every `POLL_INTERVAL_MS` it takes
  a full snapshot (stats, all deals paged 100 at a time, and the
  activity window after the stored cursor), normalizes wei
  amounts to decimal strings (they exceed JavaScript's safe
  integer range), upserts into SQLite, and diffs payloads to
  raise events. Activity backfill is cursor-based: the cursor is
  the highest seq covered contiguously, each poll fetches exactly
  the missing window oldest-first (up to
  `ACTIVITY_BACKFILL_MAX_PAGES` pages, offsets computed from
  `get_activity_count`), so a burst larger than one poll's budget
  is caught up over later polls with health reporting the gap
  meanwhile — coverage never leapfrogs a hole. Deployments
  without the paginated view fall back to `get_activity(limit)`
  (newest page only); the oldest seq that view can serve is
  recorded as a floor so health does not demand history the
  deployment cannot serve, while a burst past one page still
  leaves a real, reported gap. The first sync on an empty cache
  is a baseline and raises no events — including activity that
  backfills over several polls — so restarting the service never
  replays history at subscribers. Snapshots are integrity-checked
  before anything is written: structural damage (a truncated
  sweep, malformed stats) fails the poll and the last good cache
  keeps serving, while individual schema-invalid records (bad
  state or addresses, milestone amounts not summing to the deal
  total, duplicate ids, activity for unknown deals) are skipped,
  counted in the sync result and health, and tombstoned where a
  seq is involved so the cursor can advance past them; a skipped
  deal's previously cached copy is kept. Cached deals absent
  from a complete snapshot are deleted with their activity, and
  the cache is bound to one data identity (source kind + chain
  id + contract): changing any of the three clears it instead of
  diffing across identities. The clear (chain reset or identity
  change) runs inside the same transaction that applies the new
  snapshot, and the queued deliveries it cancels are only dropped
  from memory after that transaction commits — so a failed apply
  rolls the clear back with everything else, keeping the old
  cache and its still-owed notifications for the next round. RPC reads carry an `AbortSignal`
  that fires at `RPC_TIMEOUT_MS`, and transient failures
  (timeout, connection reset, an HTTP `408`/`425`/`429`/`5xx`
  status on the error, a wrapped cause, or in its message, a
  JSON-RPC server/internal error code) retry with exponential
  backoff and full jitter (`RPC_MAX_RETRIES`, `RPC_RETRY_BASE_MS`),
  never sooner than a `Retry-After` the endpoint asked for
  (delta-seconds or HTTP-date, capped at 30s);
  deterministic execution errors surface immediately, wherever
  in the cause chain they sit.
- **Store** (`src/db.js`) — SQLite through the `node:sqlite` module
  built into Node >= 22.5. No native dependency, nothing to compile.
  The schema is versioned with `PRAGMA user_version`; each
  migration runs in its own transaction with the version bump, a
  pre-versioning database is migrated in place, and a database
  from a newer release is refused instead of being misread.
  Provider reputation is recomputed from cached milestones with the
  same rules as the contract's `get_seller_stats`: accepted,
  adjudicated, settled and fallback milestones count at their
  share; a missed delivery deadline, an abandonment and a mutual
  cancellation past halfway each add one failure result whose
  reputation percent is the partial-release share capped at 49
  percent, feeding the weighted average's separate 50 GEN
  per-employer failure bucket even after a majority partial release
  (the missed deadline keyed off the `timeout_refunded` activity
  entry for legacy payloads, since the refunded milestones close
  as `CANCELLED` like a employer cancellation, which records
  nothing);
  a result is successful only when accepted, judged or settled
  at a provider share of at least 50 percent, with one employer
  contributing at most three successful results (and their
  earned value) to one provider; and `disputed` counts only
  disputes the employer opened (`ever_disputed`) -- a review-window
  timeout dispute is never attributed to the employer. The activity cursor (highest contiguously covered
  seq) is computed in SQL once and then cached and advanced
  incrementally in-process, so health probes stay O(1)
  amortized instead of rescanning the whole log per request.
  On POSIX the database file is created owner-only (`0600`)
  in a `0700` directory, because it holds webhook signing
  secrets; a pre-existing file found broader is tightened to
  `0600` with a startup warning, and a pre-existing directory
  found broader than `0700` warns at startup (it may be a
  shared parent the service must not re-permission, so the
  operator restricts it or moves `DB_PATH`). A file-backed
  database is claimed before it is opened with an exclusive
  instance lock file (`<DB_PATH>.lock`, `0600`, holding the
  owner's pid and hostname): a second instance against the
  same `DB_PATH` — including a different path spelling or a
  symlinked directory naming the same file — refuses to
  start, and the lock is removed on graceful shutdown. A
  lock left by a crashed process is reclaimed only when it
  names this hostname and a pid that no longer exists;
  anything unverifiable refuses startup with instructions,
  so keep `DB_PATH` on local persistent disk, not a shared
  or network filesystem. (`:memory:` needs no lock; it is
  private to the process by construction.) Delivery rows
  carry `UNIQUE(webhook_id, seq)`, so a per-subscription
  sequence can never be issued twice even if the lock is
  bypassed by hand; the schema v5 migration repairs
  duplicate or `NULL` sequences already in an existing
  database (earliest row keeps its sequence, later rows are
  reassigned above the maximum, and still-owed rows get
  their payload sequence rewritten to match) before adding
  the constraint. The other tables carry their key
  uniqueness as primary keys (`deals(deal_id)`,
  `activity(seq)`, `activity_skipped(seq)`, `meta(key)`,
  `stats(id)`, `webhooks(id)`,
  `idempotency_keys(route, key)`). The schema v7 migration
  converts `next_attempt_at` from epoch milliseconds to
  epoch seconds (rounding up), the unit of every other
  `*_at` timestamp. The schema v9 migration adds
  `webhook_delivery_sequences`, a persisted per-subscription
  next-sequence counter backfilled above each subscription's
  highest issued `seq`: sequence numbers are never reissued,
  even after the highest-numbered delivery row is pruned or
  deleted and the service restarts. The schema v12 migration
  rebuilds `deals.search_text` with the Unicode NFC fold the
  `q` search applies, so rows indexed in decomposed form
  match a composed query without waiting for the deal to
  change.
- **API** (`src/server.js`) — plain `node:http`, JSON in and out,
  uniform error shape
  `{ "error": { "code": "...", "type": "...", "param": "...", "message": "...", "request_id": "..." }, "request_id": "..." }`:
  `type` is the coarse category (`validation_error`,
  `authentication_error`, `not_found_error`,
  `method_not_allowed_error`, `not_acceptable_error`,
  `conflict_error`,
  `payload_too_large_error`, `unsupported_media_type_error`,
  `rate_limit_error`, `precondition_failed_error`,
  `invalid_request_error`, `api_error`) and `param` names the
  request field at fault — a query parameter, body field or
  header — or `null` when no single field is. Validation
  errors always locate their field this way, so a client
  never has to parse the human `message`.
  Every response carries an `x-request-id` header: a UUID the
  server generates per request, never the caller's value (two
  callers sending the same id must not collide in the logs). A
  sane caller `x-request-id` is echoed apart as
  `x-client-request-id` and recorded as `client_request_id` in
  the access log, so client and server logs can still be
  correlated. One structured JSON access-log line is written
  per request (`ts`, `level`, `event: "access"`, `method`,
  `path` without the query string, `status`, `duration_ms`,
  `request_id`, `client_request_id`). Every response —
  success, error, `204`, `304`, the earliest `400` for a
  malformed URL or percent-encoding, and even a request too
  malformed to route — carries the security headers
  `x-content-type-options: nosniff`,
  `referrer-policy: no-referrer`, `x-frame-options: DENY`,
  `content-security-policy: default-src 'none'; frame-ancestors
  'none'; base-uri 'none'; form-action 'none'`,
  `permissions-policy` denying camera/microphone/geolocation
  and friends, and `cross-origin-resource-policy: same-origin`. A known path with a
  wrong method answers `405` with an `Allow` header, and
  `OPTIONS` answers `204` with `Allow` on known routes (`404`
  on unknown ones); a CORS preflight's
  `Access-Control-Allow-Methods` names that route's own
  methods, never a method the route would then `405`.
  Path parameters are percent-decoded inside
  their segment, and address inputs are trimmed before use.
  Secure by
  default: binds `127.0.0.1`, answers only to loopback
  `Host` names/IPs, the specific bind host and the names in
  `ALLOWED_HOSTS` (any other `Host` is a `421` before
  routing, a missing/malformed one a `400` — the
  DNS-rebinding guard), sends no CORS headers unless
  `CORS_ORIGIN` names an allowlist, rate-limits each client with
  a token bucket (the `/health` family draws from its own
  bucket with the same capacity and refill, so probes stay
  available when a client's API allowance is spent and a probe
  flood cannot spend it), requires `application/json` POST
  bodies, and refuses to bind a non-loopback address without
  `WEBHOOK_API_KEY`. In production a key is required on any
  bind, loopback included, unless `PROXY_AUTHENTICATED=1`
  declares an authenticating proxy restricting
  `/api/webhooks*`. Startup binds before the first sync:
  liveness answers `200` and readiness `503` (`starting`)
  until that sync finishes. Every `GET` route also answers `HEAD`
  with the same headers and no body; unknown, duplicate or empty-valued
  query parameters are a `400` (the price-guidance `tag` excepted:
  empty is the whole board), mirroring the POST body field
  whitelist; every `429` carries `Retry-After` plus
  `x-ratelimit-limit`/`x-ratelimit-remaining`/`x-ratelimit-reset`,
  every `401` carries `WWW-Authenticate`, and an oversized body
  answers `413` with `connection: close` (the unread remainder
  cannot be skipped, so the connection is not reused). Client
  identity for limiting folds IPv4-mapped IPv6 forms to the
  plain IPv4 address and aggregates IPv6 clients per `/64`
  prefix, so rotating host bits inside one prefix cannot mint
  fresh buckets.
- **Webhooks** (`src/webhooks.js`) — subscriptions persist in
  SQLite. Delivery rows are written in the same transaction as
  the snapshot diff (an outbox), then sent with bounded
  concurrency, HMAC-SHA256 signed over `<timestamp>.<body>`,
  retried with jittered exponential backoff on 5xx/network
  errors (10 attempts by default, spanning roughly 2-4 hours;
  the backoff wait releases the concurrency slot), and logged so
  delivery history is queryable. A row left `delivering` by a
  crash has no recorded outcome, so recovery hands that attempt
  back (the row returns to `pending` with its attempt count
  rewound) and it is sent once more — an interrupted final
  attempt does not consume the last retry. Pending rows are
  recovered on startup after the bind and first sync validate the cache, so
  a bind failure emits no recovered delivery and a management
  request during startup cannot flush them early; shutdown flips
  readiness to `503` (`shutting_down`) and stops accepting new
  connections before draining within `SHUTDOWN_TIMEOUT_MS`,
  leaving the rest pending. Draining first prunes queue ids that
  no longer name a live row (a rolled-back enqueue, a row settled
  elsewhere) and kicks the queue, so a phantom id cannot make
  shutdown wait out its budget behind nothing. Receivers must be public HTTPS:
  private/reserved/translation-range targets are rejected at
  registration, DNS answers are re-validated before every
  delivery, and the socket is pinned to the validated address
  so DNS rebinding cannot redirect a delivery inward.

The only runtime dependency is `genlayer-js`, and only for chain
reads. Mock mode needs nothing installed. Dependencies are pinned
by the committed `package-lock.json`; install with `npm ci`.

This Node service is the supported backend. The original Python
implementation is archived under `legacy-python/` for reference
only — it is not run, tested in CI, or deployed, and its API
differs.

## Run

Requires Node >= 22.5.

```sh
cd backend

# One-command demo: mock data, exercises the API, exits cleanly.
# Add `-- --serve` to keep serving until Ctrl-C.
npm run demo

# Demo server with built-in data, no chain access, no install:
DATA_SOURCE=mock npm start

# Real chain reads (dependencies pinned by package-lock.json):
npm ci
DATA_SOURCE=chain npm start

# Tests (454 tests; mock mode, in-memory database, no network):
npm test
# equivalently: node --test
```

`DATA_SOURCE=auto` (the default) reads the chain when `genlayer-js`
is installed and falls back to mock demo data only when the
package itself is not installed, so a fresh checkout runs
immediately. An installed-but-broken package (a missing
transitive dependency, a load error) fails startup instead of
serving demo data. If the package is installed but the RPC is
unreachable, the service still starts, `/health` reports
`degraded` with the error, the API serves the last cached snapshot,
and the poll loop keeps retrying. It never silently substitutes
demo data for a broken chain connection. In production
(`NODE_ENV=production`) `DATA_SOURCE=chain` is mandatory —
`auto` and `mock` refuse to start — and `RPC_URL` must be
`https://`, with one explicit exception: a plain-http RPC
endpoint on loopback is allowed only with
`RPC_ALLOW_LOOPBACK_HTTP=1` (a local node or tunnel). A public
http RPC endpoint is refused in production regardless.
Production also requires a fixed `PORT` (not `0`, the ephemeral
port) and `WEBHOOK_API_KEY` (at least 16 characters with real
entropy — repeated or sequential keys are refused) on any bind — a loopback bind behind a reverse
proxy is not authentication, since every proxied client
arrives from loopback. The one alternative is declaring
`PROXY_AUTHENTICATED=1` on a loopback bind, which asserts the
proxy authenticates the operator and restricts `/api/webhooks*`
itself; it is refused on a non-loopback bind, where direct
access would bypass the proxy. Startup binds before the first
sync, so `/health/live` answers while `/health/ready` is still
`503` (`starting`); a bind failure exits before any recovered
delivery is sent. Shutdown flips readiness (`shutting_down`),
stops accepting new connections, then drains.

Quick check once it is up:

```sh
curl localhost:8787/health
curl localhost:8787/api/stats
curl "localhost:8787/api/deals?limit=5"
curl localhost:8787/api/open
```

In mock mode there is one extra endpoint to exercise webhooks end
to end — it advances a demo deal to its next state and runs a sync:

```sh
curl -X POST localhost:8787/api/dev/simulate \
  -H 'content-type: application/json' -d '{"deal_id": 1}'
```

Local frontend + backend together: the frontend is served as
static files, so the browser calls the backend cross-origin and
the backend must allowlist that exact origin. Origins are
matched literally — `localhost` and `127.0.0.1` are different
origins — so list both spellings you might open:

```sh
# terminal 1: backend with the frontend origins allowlisted
cd backend
CORS_ORIGIN=http://localhost:8000,http://127.0.0.1:8000 \
  DATA_SOURCE=mock npm start

# terminal 2: frontend
cd frontend && python3 -m http.server 8000
# open http://localhost:8000 and point the backend URL at
# http://127.0.0.1:8787
```

## Configuration

All configuration is environment variables; a `.env` file next to
`package.json` is loaded if present (see `.env.example`), and real
environment variables win over it. Explicitly set values are
validated at startup: a mistyped `DATA_SOURCE`, contract address,
RPC URL or integer fails fast instead of silently running with a
different configuration than the operator wrote, and an
out-of-range integer (for example `PORT=99999`) is an error, never
silently clamped to a different value. A bind failure at startup
(port in use, address unavailable) exits with the OS error. `CHAIN_ID` must
match a supported preset -- Clarke (4221, the default) or the
historical Studio Next (61997); a custom `RPC_URL` endpoint is
honoured, a relabelled chain id is not.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATA_SOURCE` | `auto` | `auto`, `chain` or `mock`; `chain` is mandatory in production |
| `PORT` | `8787` | HTTP listen port |
| `HOST` | `127.0.0.1` | HTTP listen host (an IP address, hostname or wildcard, no port/URL syntax; a malformed address such as `127.999.1.1` refuses startup instead of claiming the loopback exemptions); a non-loopback bind requires `WEBHOOK_API_KEY` of at least 16 characters, and production requires a key on any bind unless `PROXY_AUTHENTICATED=1` on loopback |
| `ALLOWED_HOSTS` | _(empty)_ | Comma-separated public names this service answers to, beyond loopback names/IPs and a specific (non-wildcard) `HOST` bind, which always pass: exact hostnames or IP literals, optionally with a port (`api.example.com`, `api.example.com:8443`, `[2001:db8::1]:8787`); no wildcards or URLs, at most 64 entries, a malformed entry refuses startup. An entry without a port matches that name on any port; with a port, only a `Host` carrying that port. A request whose `Host` matches none of these is refused `421` before routing (missing/malformed `Host`: `400`), so a DNS-rebinding name resolving to this host cannot reach the API. Behind a reverse proxy, set this to the public name the proxy forwards in `Host` (the proxy must preserve `Host`, e.g. nginx `proxy_set_header Host $host;` — `X-Forwarded-Host` is never consulted); a proxy that rewrites `Host` to the loopback upstream still passes, but then vhost routing at the proxy is the only name check. Health probes must likewise arrive under a loopback, bind or listed name (list the probe's service name/IP if it does not) |
| `CONTRACT_ADDRESS` | `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5` | Escrow contract (the zero address is refused: it is a placeholder, not a deployment) |
| `RPC_URL` | `https://rpc.clarke.genlayer.com` | Clarke RPC; must be `https://` in production (see `RPC_ALLOW_LOOPBACK_HTTP`) |
| `RPC_ALLOW_LOOPBACK_HTTP` | `0` | Allow a plain-http `RPC_URL` on loopback in production (local node/tunnel only; a public http endpoint stays refused) |
| `RPC_TIMEOUT_MS` | `30000` | Per-read RPC timeout, enforced with an `AbortSignal`; a hung endpoint fails the poll (health `degraded`, cache keeps serving) instead of stalling the indexer |
| `RPC_MAX_RETRIES` | `2` | Retries for transient RPC failures (timeout, reset, `429`/`5xx`); execution errors are not retried |
| `RPC_RETRY_BASE_MS` | `250` | First retry backoff cap, doubled per attempt with full jitter |
| `HEALTH_STALE_AFTER_MS` | `0` | Readiness freshness budget; `0` derives it from the poll interval and RPC timeout/retries; a set value must exceed `POLL_INTERVAL_MS` |
| `ACTIVITY_BACKFILL_MAX_PAGES` | `50` | Activity pages (100 entries each) fetched per poll while catching up |
| `CHAIN_ID` | `4221` | Chain id reported by the API (`4221` Clarke, or `61997` for the historical Studio Next deployment) |
| `POLL_INTERVAL_MS` | `15000` | Indexer poll interval |
| `DB_PATH` | `./data/agent-escrow.db` | SQLite file, or `:memory:`; on POSIX created `0600` in a `0700` directory (it holds signing secrets), broader pre-existing permissions warn at startup; a file-backed database is claimed with an exclusive `<DB_PATH>.lock` instance lock and a second instance on the same path refuses to start |
| `CORS_ORIGIN` | _(empty)_ | CORS allowlist: one origin or comma-separated origins (no trailing slash/path, no port 0 — an entry a browser `Origin` can never carry refuses startup); empty sends no CORS headers |
| `NODE_ENV` | _(unset)_ | One of `development`, `test`, `production` (unset = development); anything else refuses to start, so a typo cannot silently drop the production invariants. `production` enforces `DATA_SOURCE=chain`, https RPC (loopback exception above), https-only receivers, no private targets, no insecure bind, and `WEBHOOK_API_KEY` >= 16 chars on any bind unless `PROXY_AUTHENTICATED=1` on loopback |
| `WEBHOOK_API_KEY` | _(unset)_ | Single operator secret: when set, webhook management requires `x-api-key` (or the same key as a Bearer credential), and the key must be printable ASCII without spaces and at least 16 characters with minimum entropy (repeated/sequential keys refused) on any bind, loopback development included — a weak configured key refuses to start, while no key stays the loopback development shape; a key is required for a non-loopback `HOST` and in production on any bind unless `PROXY_AUTHENTICATED=1` |
| `PROXY_AUTHENTICATED` | `0` | Declare that a reverse proxy in front of a loopback bind authenticates the operator and restricts `/api/webhooks*`; the only production alternative to `WEBHOOK_API_KEY`, refused on a non-loopback `HOST`, and separate from `TRUST_PROXY` |
| `ALLOW_INSECURE_PUBLIC` | `0` | Allow a non-loopback bind without an API key (trusted private network only; rejected in production) |
| `RATE_LIMIT_CAPACITY` | `120` | Per-client token-bucket burst size (the `/health` family has its own bucket with the same capacity/refill) |
| `RATE_LIMIT_REFILL_PER_SECOND` | `2` | Per-client token-bucket refill rate |
| `RATE_LIMIT_MAX_BUCKETS` | `10000` | Hard cap on per-client rate-limit buckets held in memory; clients beyond it share one overflow bucket instead of growing the map |
| `MAX_CONNECTIONS` | `512` | Hard cap on simultaneous HTTP connections; excess connections are refused instead of queueing sockets without bound |
| `MAX_WEBHOOKS` | `100` | Subscription cap; registration past it returns `409` |
| `TRUST_PROXY` | `0` | Rate-limit by the last `X-Forwarded-For` hop — the address the proxy itself saw, so a client-forged first entry cannot mint fresh buckets. The header is believed only from a loopback peer or a `TRUSTED_PROXIES` peer; on a non-loopback `HOST` without `TRUSTED_PROXIES` the service refuses to start, and a forged header from any other peer is ignored |
| `TRUSTED_PROXIES` | _(empty)_ | Comma-separated IP/CIDR list of reverse proxies whose `X-Forwarded-For` may be believed when the bind is not loopback; requires `TRUST_PROXY=1`, and a `/0` range is refused |
| `WEBHOOK_TIMEOUT_MS` | `5000` | Per-attempt delivery timeout |
| `WEBHOOK_MAX_ATTEMPTS` | `10` | Delivery attempts before giving up (at most 20) |
| `WEBHOOK_RETRY_BASE_MS` | `60000` | First retry delay cap, doubled each attempt with jitter (at most 3600000, one hour) |
| `WEBHOOK_RETRY_MAX_MS` | `3600000` | Ceiling for one retry delay (and for an honoured `Retry-After`); must be at least `WEBHOOK_RETRY_BASE_MS`, at most 86400000 (one day) |
| `WEBHOOK_ALLOW_PRIVATE` | `0` | Allow webhook URLs on localhost/private networks and plain http (local testing only) |
| `WEBHOOK_REQUIRE_HTTPS` | `1` | Require `https://` receivers; forced on in production, and defaults off only when `WEBHOOK_ALLOW_PRIVATE=1` for local development with no explicit value set |
| `WEBHOOK_CONCURRENCY` | `5` | Maximum deliveries in flight at once |
| `WEBHOOK_MAX_PENDING_PER_WEBHOOK` | `1000` | Pending/delivering delivery cap per subscription; enqueues past it are dropped and counted (the dropped row keeps its full payload and can be redelivered once the queue drains), and test ping / redeliver past it answer `429` with `Retry-After` |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Graceful-shutdown budget: readiness flips and the server stops accepting first, then sync/deliveries drain before force-close; undelivered rows recover on next start |
| `EMIT_ON_FIRST_SYNC` | `0` | Raise events for deals found on the first sync |

## API

All responses are JSON. Wei amounts are decimal strings. Deal
objects keep the contract's shape (`deal_id`, `buyer`, `seller`,
`seller_assigned`, `amount_wei`, `total_amount_wei`, `title`,
`criteria`, `state`, `milestones[]`, deadlines, verdict fields);
addresses are lowercased. Each milestone carries
`evidence_items[]` (`{url, evidence_hash, evidence_excerpt}`,
every pinned delivery page, primary first) and
`delivery_files[]` (`{name, sha256}` file commitments), both
always present and empty before a delivery or on snapshots
from deployments without richer evidence. Each milestone also
carries the append-only dispute filing histories
(`dispute_reason_history[]`, `dispute_response_history[]`,
`dispute_reply_history[]`, each `{count, text, filed_at}`
oldest first, always present and empty on deployments
predating them): withdrawing and re-opening a dispute resets
only the flat live-exchange fields, never the histories.
Delivery evidence is
redacted on the way in, whatever the source sent: URL
query/fragment stripped, excerpts emptied, hashes kept — the
same redaction every contract view applies, so neither the list
nor the detail route can serve a signed URL or pinned text an
older deployment or the mock source handed over in full. Lists are newest first and accept
`limit` (default 50; values above 200 are clamped to 200
and the response reports the limit actually used) and
`offset` (at most 10000; a larger offset is a `400` with
`param: "offset"` — page deeper with `cursor` where the list
supports it, since offset paging scans every skipped row). The deal lists (`/api/deals`, `/api/open`,
`/api/users/:address/deals`), `/api/activity` and the
delivery log additionally accept an opaque `cursor` for
keyset pagination: every page of those lists carries
`has_more` and `next_cursor` (`null` on the last page),
and passing `next_cursor` back unchanged as `cursor`
continues strictly after the previous page's last row, so
rows inserted or deleted ahead of the cursor cannot repeat
or skip entries the way an offset page can. `total` still
counts the whole filtered set on every page. A cursor is
bound to the list and filter/sort set it was issued under —
replaying it against a different query is a `400`
(`param: "cursor"`), as is combining `cursor` with
`offset`; `limit` may change between pages. Treat the
cursor as an uninterpreted token. Cursor positions are stable
row keys, never storage rowids: the webhook list pages by
(`created_at`, `id`) and the delivery log by its
per-subscription `seq`, so deleting rows cannot shift a page
or resurrect a position; cursors issued by an older release for
those two lists are rejected and paging restarts without one.
Offset paging keeps
working exactly as before, and an offset page's
`next_cursor` lets a client switch to cursor paging
mid-list. All `*_at` timestamps in responses are Unix
epoch **seconds**. Every `GET` route
also answers `HEAD` with the same status and headers
(including the `content-length` the `GET` would have sent)
and no body. Successful `GET`/`HEAD` responses carry a strong
`ETag` (SHA-256 of the exact body) with
`Cache-Control: private, no-cache`; revalidate with
`If-None-Match` (weak form and `*` accepted) for a bodyless
`304` while nothing changed. `If-Match` is evaluated on reads
too, before `If-None-Match`: send the `ETag` of the version
you read (or `*`) and a representation that has since moved
on answers `412 precondition_failed` with the current `ETag`
instead of the new body — strong comparison, so a weak `W/`
tag never matches, and either coding variant of the validator
counts. A malformed precondition header is a `400` naming it,
on reads exactly as on subscription writes. The date
preconditions (`If-Modified-Since`, `If-Unmodified-Since`)
are a `400` naming the header everywhere a route answers:
no `Last-Modified` validator is issued, so the `ETag` is the
only guard, and a date guard is never silently dropped
while the write lands anyway. Preconditions are
judged against a successful representation only: a missing
resource stays `404`, a not-ready probe stays `503`, and
`/metrics` (whose counters move with every request) is never
conditional. Mutations and errors carry no
validator and stay `no-store`. Query parameters are whitelisted per route: an
unknown query parameter — or a repeated or empty-valued one
(`?limit=`; the price-guidance `tag` is the one empty-valued
exception, empty being the whole board) — is a `400` naming the
allowed parameters,
exactly like an unknown field in a POST body, so a typo such
as `limt=10` fails loudly instead of silently serving the
default page. Requests are
rate-limited per client; the `/health` family and `/metrics`
draw from their own bucket (same capacity and refill) instead
of the API bucket. The limiter runs before the Host check,
URL parsing and routing, so a flood of rebinding names,
malformed URLs or unparseable request lines is metered like
any other traffic instead of bypassing it. Successful responses carry
`x-ratelimit-limit` / `x-ratelimit-remaining` /
`x-ratelimit-reset` too, so a client can pace itself from any
response instead of learning its budget by exhausting it.
Every `429` — rate limit or pending-delivery cap —
carries `Retry-After` plus the same trio (`x-ratelimit-limit`
is the bucket capacity or pending cap, `x-ratelimit-remaining`
the whole tokens or slots left, `x-ratelimit-reset` the epoch
seconds when the bucket is full again, or when the pending
cap's `Retry-After` ends), and
every `401` carries
`WWW-Authenticate: ApiKey realm="agent-escrow-backend",
header="x-api-key"`.

### `GET /api/openapi.json`

The machine-readable contract: an OpenAPI 3.1 document covering
every route below — parameters, request/response schemas, the
error envelope, pagination, idempotency and the `x-api-key`
security scheme — for client generators and agent tool loaders
instead of transcribing this README. It names this instance's
contract, chain and data source, is public like service info
(no credentials or cached data; webhook operations declare the
key requirement inside the document, as an alternative to
anonymous access because the key is only required when the
operator configured one), and follows the house rules: query
parameters are whitelisted, wrong methods answer `405` with
`Allow`, and the identical bytes revalidate with `ETag` /
`If-None-Match` (`304`) and answer `HEAD` like any `GET` route.
Enums in the document are imported from the same lists the
server validates against, and the test suite compares every
described path and method with the router's `Allow` answers, so
the document cannot silently drift from the routes.

```sh
curl localhost:8787/api/openapi.json
```

### `GET /health`, `GET /health/live`, `GET /health/ready`

Liveness and readiness are separate probes:

- `GET /health/live` — `200` whenever the process answers. Use it
  for restart decisions; it never fails for a sick indexer.
- `GET /health/ready` — `200` (`"status": "ready"`, or
  `"degraded"` with reasons, below) only when startup has
  completed and the cache is fresh: at least one successful
  sync, the last poll did not fail, and the last success is
  within the freshness budget (`HEALTH_STALE_AFTER_MS`, derived
  by default from the poll interval and RPC timeout/retries).
  Otherwise `503` with `"status": "not_ready"` and
  machine-readable `reasons` (`starting` until the first sync
  finishes — the server binds before the first sync so
  liveness answers during startup, but a warm cache must not
  attract traffic before identity/reset validation runs;
  `shutting_down` from the moment shutdown begins, before the
  server stops accepting and deliveries drain; `never_synced`,
  `last_poll_failed`, `stale`, `activity_gap`,
  `store_unavailable` when the database cannot answer). Route
  traffic on readiness, restart on liveness.
- `GET /health` — the readiness report with `"status": "ok"` or
  `"degraded"`; `503` exactly when not ready. Records skipped as
  schema-invalid on the last sync (`poison_records_skipped`) and
  an activity backfill gap (`activity_gap`) mark the report
  `degraded` but do not by themselves fail readiness: the rest
  of the snapshot is fresh, the poison record will be invalid
  on every poll, and a gap the backfill is still paging through
  must not pin readiness at `503` on a current cache. Alert on
  the degraded reasons; route on the HTTP status.

```json
{
  "status": "ok",
  "live": true,
  "ready": true,
  "reasons": [],
  "source": "chain",
  "contract": "0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5",
  "chain_id": 4221,
  "cached_deals": 3,
  "last_poll_at": 1765684800,
  "last_success_at": 1765684800,
  "last_error": null,
  "consecutive_failures": 0,
  "last_sync_duration_ms": 812,
  "poll_interval_ms": 15000,
  "freshness": { "age_seconds": 3, "stale_after_ms": 105000, "stale": false },
  "activity": {
    "cursor": 249, "max_seq": 249, "chain_count": 250,
    "missing": 0, "skipped_total": 0, "gap": false
  },
  "skipped": { "deals": 0, "activity": 0 },
  "dropped_deliveries": 0,
  "deliveries": {
    "queue_depth": 2, "pending": 1, "delivering": 1,
    "oldest_pending_at": 1765684680,
    "oldest_pending_age_seconds": 120,
    "delivered_total": 41, "failed_total": 3,
    "queued": 1, "in_flight": 1, "delayed": 0
  },
  "uptime_seconds": 42
}
```

`activity.cursor` is the highest seq covered contiguously;
`missing` counts holes inside the covered range and
`skipped_total` counts tombstoned seqs (schema-invalid entries,
entries of removed deals). `deliveries` is the webhook queue
at a glance: `queue_depth` counts rows still owed a send
(`pending` + `delivering`, including any backlog beyond the
in-memory cap), `oldest_pending_at` /
`oldest_pending_age_seconds` name the longest-waiting owed
row (`null` when the queue is empty — alert on the age, not
just the depth, to catch a stuck receiver), and
`delivered_total` / `failed_total` count the retained
delivery log's successes and failures (the log is pruned to
the newest 500 rows per subscription, so these are retained
counts, not lifetime totals). `queued` / `in_flight` /
`delayed` split this process's in-memory queue (waiting for
a slot, sending now, waiting out a retry backoff). The block
is observability only: queue depth never changes readiness,
and it is `null` if the aggregate query itself fails. All three health routes are
rate-limited on their own bucket: they stay available when a
client's API allowance is spent, a probe flood cannot spend
that allowance, and an over-limit probe answers `429` with
`Retry-After` like any other route.

### `GET /metrics`

Request counters and domain metrics for scraping: completed
requests by method, route template (`/api/deals/:id`, never a
raw per-id path; unknown paths share one `unknown` series)
and status, plus handler-duration aggregates and uptime —
and, in the `domain` block, the webhook queue
(`webhook_queue_depth`, `webhook_pending`,
`webhook_delivering`, this process's `webhook_queued` /
`webhook_in_flight` / `webhook_delayed` split, and
`webhook_oldest_pending_age_seconds`), the cumulative
delivery outcomes (`deliveries_created_total`,
`deliveries_delivered_total`, `deliveries_failed_total`,
`deliveries_dropped_total` — failed/cancelled and dropped
are disjoint, so created = delivered + failed + dropped +
still owed — deleting a subscription, or one orphaned owed
row, settles those rows as failed rather than dropping them
out of the equation), and the sync lag (`sync_lag_seconds`
since the last successful sync, `activity_lag_entries` the
chain head
is ahead of the indexed cursor, `last_success_at`,
`consecutive_poll_failures`). Prometheus text by default
(`http_requests_total{method,route,status}`,
`http_request_duration_ms_sum` / `_count` / `_max`,
`process_uptime_seconds`, and the `agent_escrow_*` domain
series — `agent_escrow_webhook_queue_depth`,
`agent_escrow_webhook_oldest_pending_age_seconds`,
`agent_escrow_deliveries_created_total`,
`agent_escrow_deliveries_delivered_total`,
`agent_escrow_deliveries_failed_total`,
`agent_escrow_deliveries_dropped_total`,
`agent_escrow_sync_lag_seconds`,
`agent_escrow_activity_lag_entries`,
`agent_escrow_poll_consecutive_failures`); send
`Accept: application/json` for the same numbers as JSON
(`requests_total`, `client_errors_total`,
`server_errors_total`, `rate_limited_total`,
`requests_by_method` / `_by_status` / `_by_route`,
`request_duration_ms`, `domain`, `series`). A scrape
reports every completed request before it and is itself
counted by the next scrape. The method dimension names
only the verbs the service speaks (plus `CONNECT` and
`UNKNOWN`); every other verb counts as `OTHER`, so the
series cardinality stays bounded by route and status.
Only aggregates — no ids or
addresses — so it is unauthenticated like `/health` and draws
from the health bucket; restrict it at the proxy if it should
stay private. Request counters are in-process and reset on
restart; the delivery outcome counters are persisted in the
database (seeded from the retained delivery log when an
older database is upgraded, exact from then on) and only
ever move forward, so alert on their rate — a rising
`agent_escrow_deliveries_dropped_total` means a receiver is
down past the pending cap. A domain value that does not
exist yet (empty queue, never synced) is `null` in JSON and
omits its Prometheus series rather than reporting zero.

### `GET /api/stats`

Contract totals from `get_stats`, plus provenance fields.

Every chain-data answer (`/api/stats`, `/api/actionable`,
`/api/deals`, `/api/deals/:id`, `/api/deals/:id/template`,
`/api/open`,
`/api/users/:address/deals`,
`/api/users/:address/statement`, `/api/sellers/:address`,
`/api/sellers/:address/reviews`,
`/api/buyers/:address`, `/api/activity` — a deal `404`
included) carries `Age` (seconds since the indexed snapshot
behind it was taken) and `X-Snapshot-At` (that snapshot's
epoch second, the stats `updated_at`), plus
`Warning: 110 - "Response is stale"` once the age passes the
readiness freshness budget. Headers, not body fields, so the
age moves without churning the `ETag`/`304` revalidation; a
`304` carries the current age too. Check them before acting
on a read: readiness gates routing, but a client served from
a warm cache must not mistake it for live chain state.

```json
{
  "deal_count": 3,
  "total_locked_wei": "0",
  "total_released_wei": "1600000000000000000",
  "total_claimable_wei": "0",
  "settled_count": 2,
  "open_count": 0,
  "listed_count": 0,
  "cancelled_count": 0,
  "pending_seller_accept_count": 0,
  "paused_count": 0,
  "min_escrow_amount_wei": "10000000000000000",
  "contract": "0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5",
  "chain_id": 4221,
  "source": "chain",
  "updated_at": 1765684800
}
```

### `GET /api/actionable`

Deadline actions settleable right now, longest-overdue first —
the keeper/agent polling surface, so nobody re-derives the
expiry rules from the full deal list. Parameters: `address`
(only deals where it is employer or assigned provider), `limit`,
`offset` (no `cursor`: the set is a function of the clock, so a
keyset position would promise stability passing time does not
honour; a `cursor` parameter is a `400`).

```sh
curl "localhost:8787/api/actionable?limit=20"
```

Response: `{ "actionable": [...], "total": 1, "limit": 20, "offset": 0, "has_more": false, "next_cursor": null }`.
Each entry: `deal_id`, `milestone_index`, `action` (the contract
method to call — `claim_timeout` for every lapsed deadline,
`judge_delivery` once a dispute's evidence period/cooldown has
elapsed inside its judge window), `kind` (`listing_expired`,
`seller_accept_expired`, `pause_expired`,
`delivery_timeout_refund`, `review_timeout_release`,
`judge_available`, `judge_first_attempt`, `judge_fallback` —
the last also at once when adjudication failed 3 times and is
exhausted), `deadline`, `overdue_seconds`, deal/milestone
state, `buyer`, `seller` (null while unassigned), milestone
`amount_wei`, and `restricted_to_parties` (a live settlement
offer bars third parties from forcing judging, the
exhausted-failure fallback, a review-timeout release or the
judge-deadline settlement; either party may still act). Boundaries mirror the contract:
deadline actions open strictly after the deadline second,
judging at `judge_next_at`. Before the first snapshot this
answers `503` `not_indexed` like the other chain-data routes.
The backend only reads; settling an entry means calling the
named method from your own wallet.

### `GET /api/deals`

All cached deals. Filters: `state` (`PENDING_SELLER_ACCEPT`,
`LISTED`, `OPEN`, `DELIVERED`, `DISPUTED`, `PAUSED`, `RELEASED`,
`SETTLED`, `CANCELLED`), `buyer`, `seller`, plus discovery
parameters shared with `/api/open`: `q` (keyword search over
the whitelisted text fields only — deal title/criteria,
milestone titles/criteria and delivery file commitment
names, never JSON key names or other payload values; every
distinct word must match, repeats are deduplicated, and
more than 16 distinct words is a `400`; matching folds case
and Unicode canonical form, so a composed and a decomposed
spelling of one word find the same deals; category tags are
searched too), `tag` (one exact category label, interface
17 -- only deals the employer classified with it, so
`tag=logo` never matches `logo-design`; a malformed tag
is a `400` naming `tag`),
`min_amount_wei` / `max_amount_wei` (exact wei bounds),
`deadline_before` (Unix seconds; listing or delivery deadline at
or before it), and `sort` (`newest` default, `oldest`,
`amount_desc`, `amount_asc`, `ending_soon`).

```sh
curl "localhost:8787/api/deals?state=DISPUTED&limit=20"
```

Response: `{ "deals": [...], "total": 1, "limit": 20, "offset": 0, "has_more": false, "next_cursor": null }`

### `GET /api/deals/:id`

One deal: `{ "deal": {...} }`, or `404` when the id is not indexed.

### `GET /api/open`

The open board: deals in `LISTED` state waiting for a provider
(equivalent to the contract's `get_open_deals`, with pagination).
Accepts the same discovery parameters as `/api/deals` (`q`,
`tag`, amount bounds, `deadline_before`, `sort`).

### `GET /api/deals/:id/template`

The reusable creation terms of one deal, for a repeat deal
or a re-posted listing: `{template, contract, chain_id}`
where the template carries `kind` (`assigned`/`open`, how
the source deal started), title, criteria, the assigned
provider, the milestone split at original amounts (a partial
release shrinks the live remainder, never the template; the
split adds up to `total_amount_wei`), the delivery/review
windows, and the listing window and rating floor. State,
evidence and dispute history are stripped. Derived from the
mirrored deal with the contract `get_deal_template`
semantics (interface 7), so it also serves deployments that
predate that view. `404` if no such deal.

### `GET /api/users/:address/deals`

Deals where the address is employer or assigned provider
(`get_deals_by_user` equivalent).
Response adds the queried `address`.

### `GET /api/users/:address/statement`

Statement export for accounting: one row per milestone where
the address is employer or assigned provider, the original amount
split into `paid_to_seller_wei`, `refunded_to_buyer_wei` and
`locked_wei` (partial releases included; the three always
add up), plus role `totals` over exactly the rows the
filters keep. Derived from the mirrored deals with the
contract `get_user_statement` semantics (interface 6), so it
also serves deployments that predate that view.

`format=json` (default) answers
`{address, total_rows, rows, totals, contract, chain_id}`;
`format=csv` downloads the same rows as a spreadsheet file
(GEN columns beside wei, ISO dates beside unix seconds,
UTF-8 BOM, formula-injection-safe text cells,
`Content-Disposition: attachment`). `role=all|buyer|seller`
and inclusive unix-second `created_from` / `created_to`
bounds on the deal's `created_at` narrow the rows; bad
values are `400` naming the parameter, and more than
10,000 deals under the filters is `413` `export_too_large`
(the cap judges the filtered set, so narrowing a longer
history works). `Accept` is judged
against the requested form.

### `GET /api/sellers/:address`

Provider reputation with the contract's `get_seller_stats` semantics,
plus deal counts:

```json
{
  "seller": "0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623",
  "completed": 4,
  "recorded_count": 4,
  "successful_count": 3,
  "successful_distinct_buyers": 2,
  "successful_scored_amount_wei": "1450000000000000000",
  "disputed": 2,
  "total_seller_percent": 275,
  "avg_seller_percent": 68,
  "weighted_avg_seller_percent": 69,
  "distinct_buyers": 2,
  "scored_amount_wei": "2100000000000000000",
  "earned_wei": "1450000000000000000",
  "weighted_scored_amount_wei": "2100000000000000000",
  "weighted_earned_wei": "1450000000000000000",
  "accepted_count": 2,
  "judged_count": 2,
  "settlement_count": 0,
  "fallback_count": 0,
  "timeout_count": 0,
  "abandoned_count": 0,
  "cancelled_count": 0,
  "review_count": 1,
  "total_deals": 4,
  "active_deals": 2
}
```

An address with no history returns zeroes, not an error. Address
matching is case-insensitive. The scoring is the contract's
`get_seller_stats` scoring: a missed delivery deadline records
one failure result (counted in `recorded_count`, not in
`completed`), as do an abandonment and a mutual cancellation
past halfway (both completions); a failure outcome contributes
at most 49 percent to the plain and weighted averages however
much a partial release already paid, while the paid share still
stands in `overall_seller_percent` and the lifetime
`earned_wei`. A result counts
toward `successful_count` / `successful_scored_amount_wei` only
when accepted, judged or settled at a provider share of at least
50 percent, with one employer contributing at most three such
results and at most 10 GEN of counted earned value to one
provider; the amount-weighted average counts each employer's scored
value under two separate caps by reputation percent -- at least
50 percent up to 10 GEN, below that share (and every failure
outcome) up to a separate 50 GEN failure cap, so saturating the
success cap cannot hide a later abandonment
(`weighted_earned_wei` over
`weighted_scored_amount_wei`, a partly counted result's earned
share scaled in proportion), while `earned_wei` /
`scored_amount_wei` remain uncapped lifetime totals (low-share
and over-cap repeats still complete and earn); and `disputed`
counts only results the employer disputed (`ever_disputed`,
including a dispute later withdrawn) -- a lapsed review window
(which releases in full to the provider) never counts against
the provider.

Note on older deployments: the indexer defaults to the current
Clarke deployment (`0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`,
chain 4221); the historical Studio Next full build
(`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`, chain 61997) is read
by setting `CONTRACT_ADDRESS`, `RPC_URL` and `CHAIN_ID=61997`
together. Against a deployment that predates `get_activity_page`,
the `cancelled_count` stat and the timeout 0-percent provider
record, the indexer uses the legacy `get_activity` view (detected
once, then re-probed periodically), `cancelled_count` reads 0,
and this endpoint can report one more recorded result (a lower
average) than that deployment's own `get_seller_stats` for a
provider who missed a deadline.

### `GET /api/sellers/:address/reviews`

Written employer reviews of a provider with the contract's
`get_seller_reviews` semantics (interface 8):
`{seller, total, offset, limit, reviews, contract, chain_id}`,
newest first, each row carrying the deal/milestone titles,
the employer, the recorded `outcome` and
`overall_seller_percent` the text sits beside,
`original_amount_wei`, `closed_at`, and the review and reply
text with their timestamps. Derived from the mirrored deals
(only milestones with a recorded result are served), so it
also serves deployments that predate that view. `limit`
defaults to 50 and clamps to 100 like the contract; an
unknown provider reads an empty page, and more than
10,000 reviewed deals is `413` `export_too_large` rather than a
truncated total. Provider stats above carry the matching
`review_count`; review text never feeds the averages.

### `GET /api/deals/:id/delivery-history?milestone_index=`

Every landed delivery version of one milestone with the
contract's `get_delivery_history` semantics (interface 9):
`{deal_id, milestone_index, delivery_version, total,
complete, versions, contract, chain_id}`, oldest first, each
version carrying its submission time, delivery round,
resubmission / same-evidence flags, delivery URL origin,
note, primary evidence hash, every pinned page's origin and
hash, and the file commitments. Replacing a snapshot moves
what adjudication reads, never this record. Derived from the
mirrored deal (`delivery_history` is normalized with origins
reduced and hashes carried whole or not at all), so it also
serves deployments that predate that view — there only the
standing version is known, flagged `complete: false` with a
`current_only` entry. `milestone_index` defaults to 0; an
unknown deal or milestone is `404`, a malformed index `400`.
Origins and hashes only: a full signed URL or an excerpt
never rides this surface.

### `GET /api/deals/:id/audit-log?format=json|csv`

One deal's audit trail with the contract's
`get_deal_activity` semantics (interface 11):
`{deal_id, total, complete, first_seq, last_seq, entries,
contract, chain_id}`, oldest first, each entry the log's
own shape (`seq`, `ts`, `deal_id`, `milestone_index`,
`action`, `actor`, `detail`). Derived from the indexed
activity log, so it also serves deployments that predate
that view. `complete` is `false` while the indexer still
owes entries (gap), skipped poison records, or pruned
below a floor — the entries served are what is indexed,
flagged as such. `format=csv` downloads the same entries
as a spreadsheet file (ISO dates, formula-injection-safe
text cells). An unknown deal is `404`; a trail past
10,000 entries is `413` `export_too_large` rather than a
truncated audit record. Deal-less entries belong to no
trail; the detail is what the log records publicly (a
delivery URL's origin, never a full signed URL).

### `GET /api/deals/:id/bids?limit=&offset=`

One listing's bid book with the contract's `get_bids`
semantics (interface 13; a full book prunes its oldest
withdrawn entries from interface 24 and rejected entries
from interface 25, so a pruned tombstone simply leaves
the book): `{deal_id, state, budget_min_wei,
budget_max_wei, is_budget_range, total, active_count,
lowest_active_wei, highest_active_wei, offset, limit, bids,
contract, chain_id}`, placement order, each bid carrying
provider, amount, pitch note, status (`active` / `withdrawn` /
`rejected` / `accepted` / `not_selected` / `listing_closed`),
placed/updated times and revisions. The standing-price
bounds are `null` when no bid stands. Derived from the
mirrored deal — the deal payload itself carries
`budget_min_wei` / `budget_max_wei` / `is_budget_range` /
`bids` / `bid_count` / `active_bid_count` — so a fixed-price
deal, and every deal from a deployment that predates
interface 13, reads as an empty book with a zero range.
`limit` defaults to 50 and clamps to 100; an unknown deal
is `404`, a malformed page parameter `400`.
Address-filtered webhooks match a bid event for the bidder
(`bid_placed` / `bid_withdrawn`, the actor), the winning
provider (`bid_accepted`, named in the detail), the declined
provider (`bid_rejected`, named in the detail, interface 25)
and the employer.

### `GET /api/deals/:id/tags`

One deal's category tags with the contract's
`get_deal_tags` semantics (interface 17): `{deal_id,
state, tags, tag_count, contract, chain_id}` -- the
employer's public classification, up to five canonical
labels stored sorted. Derived from the mirrored deal --
the deal payload itself carries `tags` / `tag_count`, and
the template carries the set with the terms -- so an
untagged deal, and every deal from a deployment that
predates interface 17, reads as an empty list. The same
labels match exactly under the `tag` discovery filter on
`/api/deals` and `/api/open`, and `q` searches them as
text. An unknown deal is `404`.

### `GET /api/users/:address/saved-searches?limit=&offset=`

One address's saved board searches with the contract's
`get_saved_searches` semantics (interface 18):
`{owner, total, offset, limit, searches, contract,
chain_id}`, newest-updated first. Each row is the board
filter set -- keyword query, category tag, deal state,
sort order, wei amount range with zero an open bound --
plus `api_path`, the ready-made discovery path that runs
it (`/api/deals?q=...&tag=...`), so applying a search is
one GET. Replayed from the indexed `search_saved` /
`search_deleted` activity (deal-less entries; name and
query hex-encoded in the detail), ignoring anything the
contract would have refused (a delete past the
rolling change cap is not refused, interface 23, and
replays), so it also serves deployments that predate
the view -- there the list
reads empty. `limit` defaults to 50 and clamps to 100;
a malformed or zero address is `400`. Address-filtered
webhooks match a saved-search event for its owner only.

### `GET /api/price-guidance?tag=`

The typical rate for one category tag (empty or absent
is the whole board) with the contract's
`get_price_guidance` semantics (interface 19; the
successful-completion sample is interface 21 and the
per-provider sample cap interface 23):
`{tag, scanned_deals, scan_limit, sample_count,
distinct_buyers, distinct_sellers, min_amount_wei,
p25_amount_wei, median_amount_wei, p75_amount_wei,
max_amount_wei, enough_data, suggested_amount_wei,
suggested_min_wei, suggested_max_wei, contract,
chain_id}`. Derived from the mirrored deals -- the
agreed amount of successfully completed deals (every
milestone accepted, judged or settled at an overall
provider share of at least half) among the newest 500; a
merely settled deal (0-percent settlement, 50/50
fallback, refunded remainder), cancelled deals and
live asking prices never enter, and one employer and
one provider each contribute at most three samples --
so it also serves
deployments that predate the view (their deals carry
no tags, so a tag sample reads empty there). A suggestion stands only
with at least five samples from at least three employers;
below that the raw counts stand and the suggested
fields read `"0"`. A tag spelling the contract would
never store is `400` naming `tag`.

### `GET /api/users/:address/recommendations?limit=&offset=`

The live listings ranked for one provider address with
the contract's `get_recommended_deals` semantics
(interface 20): `{address, scanned_deals, scan_limit,
history_deals, interest_deals, personalized, total,
offset, limit, recommendations, contract, chain_id}`,
each row `{deal_id, title, buyer, amount_wei,
budget_min_wei, budget_max_wei, is_budget_range, tags,
matched_tags, score, reasons, buyer_repeat_deals,
active_bid_count, created_at, listing_deadline}` with
`score` out of 100 and `reasons` drawn from `tag_match`
/ `repeat_buyer` / `amount_fit` / `fresh` /
`low_competition` / `long_runway` in that order.
Derived from the mirrored deals among the newest 500:
own, expired, already-actively-bid and
full-bid-book listings (interface 30) are excluded, personal points read successfully completed
/ bid-on tags, repeat employers and the median
successfully completed amount (one employer contributes
at most three counted completions to the tag / amount
history; the successful-completion history definition
is interface 21, so a failed settlement earns no
history, a successfully completed deal the provider also
bid on counts its tags through history alone -- counted
or capped out -- a withdrawn bid is no interest and a
employer-rejected bid still is, its listing ranking again,
interfaces 23/24/25), generic
points freshness, bid competition
and listing runway, so it also serves deployments that
predate the view.
The zero address and a cold address rank generically
(`personalized: false`); a malformed address is `400`
naming `address`. `limit` defaults to 50 and clamps
to 100; `total` counts every eligible listing in the
window, so pages tile the ranking.

### `GET /api/users/:address/batch-actions?action=`

One party's deals grouped by the bulk action each is
eligible for right now, with the contract's
`batch_deal_actions` semantics (interface 14):
`{address, max_batch_items, groups, contract, chain_id}`,
one group per action (`cancel` — the employer's unilateral
cancel; `expire` — a lapsed listing / provider-accept /
pause deadline on a deal the address is party to;
`accept_delivery` — a delivered milestone inside its
review window, or a disputed one inside its judge window,
named at its current delivery version). Each group
carries its items with amounts and ready-made chunks of
at most 20 whose `items_json` is the exact contract
argument, so acting on a group is one wallet call per
chunk, best-effort per deal. Derived from the mirrored
deals, so it also serves deployments that predate the
method (settling a chunk needs interface 14). `action`
narrows to one group; an unknown action is `400`, more
than 10,000 eligible deals `413` `export_too_large`. The
backend still only reads — it never signs a batch.

### `GET /api/users/:address/reminders?format=json|ics&horizon_seconds=&limit=&offset=`

One party's deadline reminder schedule with the contract's
`get_deadline_reminders` semantics (interface 12):
`{address, now, horizon_seconds, total, offset, limit,
reminders, contract, chain_id}`, soonest first, each row
naming the kind (listing/pause expiry, provider confirmation,
delivery, review, dispute response, dispute reply and
judging, cancel and
settlement offers, the written-review windows), role,
action, deadline, seconds remaining, urgency, the reminder
instants 7 days, 1 day and 1 hour ahead and the next one
due, and the amount at stake. Derived from the mirrored
deals, so it also serves deployments that predate that
view; lapsed-but-actionable deadlines stay flagged
`overdue`, naming `claim_timeout` (interface 22), a lapsed
delivery / review / provider-confirmation / pause row also
stands on the counterparty's schedule (interface 25), the
employer carries a `dispute_reply_due` row once the provider
has responded and no reply stands and the provider's
response row switches to the judge deadline after the
evidence period (interface 26), a judge row at the
failure cap points at when the fallback claim becomes
available (interface 27), and expired offers drop
out. `horizon_seconds` 0
(the default) means 30 days and is capped at 90; JSON pages
with `limit` (default 50, capped at 100) and `offset`,
while `format=ics` downloads the whole schedule as an
iCalendar file — one `VEVENT` per deadline, a `VALARM` at
each lead time, counterparty-written titles escaped so
they cannot inject a second event; refusing
`text/calendar` is `406`. Bad values are `400` naming the
parameter; more than 10,000 deals carrying a reminder in
the horizon, or a calendar past 10,000 events, is `413`
`export_too_large`. The deal payload
now also carries the cancel-request proposers
(`cancel_requested_by`, per-milestone
`cancel_request_proposer` and request counts) the schedule
reads.

### `GET /api/users/:address/following?limit=&offset=`

The providers one address follows with the contract's
`get_following` semantics (interface 10):
`{follower, total, offset, limit, following, contract,
chain_id}`, newest first, each row `seller` + `followed_at`.
Replayed from the indexed deal-less `seller_followed` /
`seller_unfollowed` activity (`deal_id: -1`, detail
`seller=<address>`), ignoring entries the contract would
have rejected (self-follows, duplicates, over the 200 cap),
so it also serves deployments that predate the view — there
the list reads empty, never wrong. `limit` defaults to 50
and clamps to 100 like the contract. Following is a public
bookmark only: no funds move and provider scores and rating
floors never read it; provider stats carry the matching
`follower_count`, derived the same way. Address-filtered
webhooks match a bookmark event for both parties — the
follower (the actor) and the followed provider (the detail).

### `GET /api/sellers/:address/availability`

One provider's away state with the contract's
`get_seller_availability` semantics (interface 15):
`{seller, available, unavailable, unavailable_until,
note, set_at, seconds_remaining, contract, chain_id}`.
Replayed from the indexed deal-less
`seller_availability_set` / `seller_availability_cleared`
activity (`deal_id: -1`; the public note rides
hex-encoded in the detail), ignoring entries the contract
would have rejected (someone else's mark, a return time
outside 1 hour–90 days, an over-long note, an identical
repeat, clearing nothing live, a set past 20 changes in a
rolling 30 days -- clearing a standing mark is exempt,
interface 22), so it also serves deployments that
predate the view — there every provider reads available,
never wrong. Provider stats carry the same state
(`available` / `unavailable_until` /
`availability_note`), deal payloads carry
`seller_available` / `seller_unavailable_until` /
`seller_availability_note`, and address-filtered webhooks
match an availability event for the provider. A malformed
or zero address is `400` naming `address`.

### `GET /api/buyers/:address/spending-limits`

One employer's spending caps with the contract's
`get_buyer_spending_limits` semantics (interface 16):
`{buyer, limited, per_deal_max_wei, window_max_wei,
window_seconds, window_used_wei, window_remaining_wei,
pending_per_deal_max_wei, pending_window_max_wei,
pending_effective_at, set_at, contract, chain_id}`.
Replayed from the indexed deal-less
`buyer_spending_limits_set` /
`buyer_spending_limits_cleared` activity plus the funded
`amount_wei` creation entries carry, ignoring entries the
contract would have rejected (someone else's cap, a
pending instant that does not match the 24-hour
delayed-raise rule, an identical repeat, clearing nothing
standing, past 20 changes in a rolling 30 days -- except
cancelling a pending raise or entering the freeze,
interface 22 -- a creation past the standing caps), so it
also serves deployments
that predate the view — there every employer reads uncapped,
never wrong. Lowering lands at the entry; raising or
clearing pends 24 hours; the rolling window counts gross
funded amounts in hourly buckets and refunds never restore
allowance. Employer stats carry the same state
(`spending_limited` / `spending_per_deal_max_wei` /
`spending_window_max_wei` / `spending_window_used_wei` /
`spending_window_remaining_wei` /
`spending_pending_effective_at`), and address-filtered
webhooks match a cap event for the employer. A malformed or
zero address is `400` naming `address`.

### `GET /api/buyers/:address`

Employer conduct counters with the contract's `get_buyer_stats`
semantics, plus `total_deals`:

```json
{
  "buyer": "0xe90be75a2c4f2707a641f825841cfe35a3b7befb",
  "cancellation_count": 1,
  "review_timeout_count": 2,
  "dispute_initiated_count": 3,
  "dispute_lost_count": 1,
  "dispute_withdrawn_count": 1,
  "spending_limited": true,
  "spending_per_deal_max_wei": "1000000000000000000",
  "spending_window_max_wei": "2000000000000000000",
  "spending_window_used_wei": "500000000000000000",
  "spending_window_remaining_wei": "1500000000000000000",
  "spending_pending_effective_at": 0,
  "total_deals": 6
}
```

Recomputed from the indexed activity log on deals where the
address is the employer: cancellations the employer initiated (direct
cancel, provider-approved cancel request, terminating a paused
deal; once per deal), milestones released in full after the
review window lapsed (`review_timeout_released` -- the older
deployment's `review_timeout_disputed` entries opened
adjudication instead and do not count), and employer-opened
disputes counted at opening, withdrawal and loss (judged at a
provider share of at least 50 percent, conceded in full from
`DISPUTED`, or settled at 100 percent from `DISPUTED`,
interface 25; a legacy review-timeout dispute judged or conceded
the same way is not attributed to the employer). An address with
no indexed deals returns zeroes, not an error. The contract's
`get_buyer_stats` governs; this mirror sees only activity the
indexer has backfilled.

### `GET /api/activity`

On-chain activity log, newest first. Filters: `deal_id`, `action`
(e.g. `deal_created`, `delivery_submitted`, `delivery_resubmitted`,
`delivery_disputed`, `delivery_judged`, `timeout_refunded`,
`delivery_deadline_extended`, `review_timeout_released`,
`partial_released`, `dispute_replied`, `review_left`,
`review_replied`, `payment_credited`,
`payment_withdrawn`, `seller_followed`,
`seller_unfollowed` -- the last three belong to no deal and
carry `deal_id: -1`).
Actions are the contract's own strings; stored entries pass
through unfiltered, so a new contract action is stored and
delivered with no backend change, while the `action` filter
validates against the known list (both review-timeout
spellings included: `review_timeout_released` from the current
contract, `review_timeout_disputed` from historical entries of
the older deployment) and answers `400` for anything else.
Response: `{ "activity": [...], "total": n, "limit": ..., "offset": ..., "has_more": ..., "next_cursor": ... }`

Each entry: `{ seq, ts, deal_id, milestone_index, action, actor, detail }`.

### Webhooks

Subscribe to deal changes instead of polling:

```sh
curl -X POST localhost:8787/api/webhooks \
  -H 'content-type: application/json' \
  -d '{
        "url": "https://example.com/escrow-hook",
        "events": ["deal.created", "deal.state_changed"],
        "address": "0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623"
      }'
```

- `url` (required) — must be a public `https://` URL.
  Private, loopback, link-local (including cloud metadata),
  CGNAT, benchmarking, documentation, multicast, reserved and
  NAT64/6to4/Teredo translation targets are rejected, as are
  `instance-data` / `metadata.google.internal` style names and
  privileged non-HTTPS ports. A host label outside letters,
  digits, hyphen and underscore (`exam!ple.com`) is refused
  at registration, and where https is required the label
  must meet the LDH rule a CA issues for (no underscore or
  hyphen-edged label), since no certificate could ever match
  it. Credentials in the authority are refused, empty
  userinfo (`https://@hooks.example.com/...`) included.
  The URL is stored and served in canonical form: an empty
  query marker (`/hook?`) and percent-encoded unreserved
  characters (`/%68ook`, `?x=%7e`) name the same receiver
  as the plain spelling, so an equivalent `PATCH` moves
  neither the representation nor its `ETag`, and an
  equivalent creation retry replays under its
  `Idempotency-Key` instead of conflicting.
  `WEBHOOK_ALLOW_PRIVATE=1` lifts
  this for local testing only. DNS is re-resolved and every
  answer re-validated before each delivery, and the connection
  is pinned to the validated address, so a name that rebinds to
  a private address after registration is still refused.
- `events` — any of `deal.created`, `deal.state_changed`,
  `deal.updated`, `activity`, `webhook.test`, or `*`, as a
  set: order and repeats name nothing, and the stored set is
  served back sorted with `*` alone when it stands.
  Defaults to the three `deal.*` events. A employer deadline
  extension (`extend_delivery_deadline`) changes no state, so it
  arrives as `deal.updated` (milestones carry
  `delivery_extension_count` / `delivery_extended_seconds`;
  older deployments normalize to `0` / `0`) plus, for `activity`
  subscribers, an entry with action
  `delivery_deadline_extended`.
- `address` — optional filter: only deals where this address is
  employer, or provider once one is assigned (`seller_assigned`); the
  placeholder provider of an unaccepted listing never matches. The
  zero address is rejected (it is the unassigned-provider
  placeholder, not a party). Served lowercased, blank as
  `null` (no filter), including a row stored padded or
  checksummed before that spelling was normalised.
- `secret` — optional signing secret (16–256 chars). When omitted
  one is generated. Either way it is returned **once** in the `201`
  response and never listed again; store it.

When `WEBHOOK_API_KEY` is set, all webhook management endpoints
require the `x-api-key` header; a missing or wrong key answers
`401` with a `WWW-Authenticate` header naming that header.
Deal/stats reads stay public. Production requires that key on
any bind, loopback included: behind a reverse proxy every
client arrives from loopback, so the bind alone authenticates
nobody. The one alternative is `PROXY_AUTHENTICATED=1` on a
loopback bind, the operator's explicit declaration that the
proxy authenticates the operator and restricts `/api/webhooks*`
(all methods, including list/delete/test/redeliver) itself —
unauthenticated requests to those paths must never reach this
service, and the backend port must not be reachable except
through the proxy. Prefer the key as well where the proxy can
inject it; `PROXY_AUTHENTICATED` does not imply `TRUST_PROXY`
(`X-Forwarded-For` handling stays separately opt-in).
Registrations are capped by `MAX_WEBHOOKS` (`409` past the cap),
and POST bodies must be `application/json` (`415` otherwise) —
including on the optional-body test/redeliver routes, where an
absent body is fine but a present one (with or without a
`Content-Type`) is validated, never ignored.

Every mutating endpoint (`POST /api/webhooks`,
`PATCH`/`DELETE /api/webhooks/:id`,
`POST /api/webhooks/:id/test`,
`POST /api/webhooks/:id/deliveries/:delivery_id/redeliver`,
`POST /api/dev/simulate`) honours an `Idempotency-Key` header
(1–255 printable characters). Repeating a key with the
same write — judged in the normalised form registration
stores, so an equivalent spelling (events reordered, address
re-cased, defaults spelled out) counts — replays the stored
response — same subscription
id and secret, same delivery id, same deletion receipt — with
an `idempotent-replay: true` header, instead of applying the
write a second time: a replayed `PATCH` disable does not undo
a later re-enable, and a keyed `DELETE` retry replays its
receipt (including after the subscription is gone) instead of
answering `404`; an unkeyed repeat `DELETE` still answers
`404`. The same key with a different write returns `409`
`idempotency_conflict`. Only successful responses are stored,
so a validation error can be fixed and retried under the same
key. Keys expire after 24 hours, and the header sent twice
is a `400` naming it. A repeated top-level field in
a JSON body (`{"url": a, "url": b}`) is a `400` naming the
field, mirroring the duplicate-query-parameter rule, instead
of silently acting on the last spelling.

Subscription writes (`PATCH`, `DELETE`, test ping and
redeliver) also honour `If-Match`
for optimistic concurrency: send the `ETag` a `GET` of the
subscription issued (or `*`), and the write lands only if the
subscription still matches that read — a stale read answers
`412` `precondition_failed` (`param: "if-match"`, current
`ETag` on the refusal) and changes
nothing, so two operators cannot silently overwrite each
other's edit -- or queue a delivery against a url/secret
that was just rotated. Comparison is strong; a weak `W/`
tag never matches, and a malformed header is a `400`. Rotating a subscription's secret with `PATCH`
invalidates its stored creation response, which embeds the
previous secret: replaying the creation key afterwards
creates a fresh subscription instead of returning the
retired secret. Test/redeliver records carry no secret and
are unaffected. For subscription creation, test ping and redelivery the
resource row and the idempotency record commit in one
transaction, so a crash between the two cannot make a retry
create a second resource. Deleting a subscription removes its delivery log with it
(the response reports `deliveries_deleted`), drops queued
deliveries, aborts in-flight attempts, and re-checks existence
before every retry, so nothing is delivered to a deleted
subscription after the delete returns.

| Endpoint | Meaning |
| --- | --- |
| `POST /api/webhooks` | Register a subscription (`201`) |
| `GET /api/webhooks?active=` | List subscriptions (no secrets); `active=true/false` filters by enabled state |
| `GET /api/webhooks/:id` | One subscription (no secret) |
| `PATCH /api/webhooks/:id` | Update `url`, `events`, `address` (null or blank clears the filter), `active` or `secret` (a changed secret rotates and invalidates the stored creation idempotency record so its old secret can never replay; naming the standing secret rotates nothing); at least one field, same validation as registration. Disabling cancels queued/in-flight deliveries and settles their rows `failed` (`cancelled: subscription disabled`); subscription, secret and log survive for re-enabling. Test ping/redeliver on a disabled subscription answer `409` `subscription_disabled` |
| `DELETE /api/webhooks/:id` | Remove a subscription, cascade-delete its delivery log, and stop queued/in-flight deliveries |
| `POST /api/webhooks/:id/test` | Queue a `webhook.test` delivery and answer `202` at once (asynchronous; poll the delivery log) |
| `GET /api/webhooks/:id/deliveries?status=` | Delivery log for a subscription (`status` one of `pending`/`delivering`/`delivered`/`failed`, `limit`/`offset` or `cursor`, newest first, `has_more`/`next_cursor` on every page; log is pruned to the newest 500 per subscription) |
| `POST /api/webhooks/:id/deliveries/:delivery_id/redeliver` | Queue a finished delivery again as a new delivery (`202`) |

The test ping is asynchronous like redelivery: `POST
/api/webhooks/:id/test` queues a `webhook.test` delivery and
answers `202` with `{delivery_id, status, event, sequence}`
immediately, without waiting for the receiver or the retry
schedule; poll the delivery log for the outcome. No body
fields are accepted.

Redelivery is for a receiver that was down longer than the
retry schedule, or to replay a delivery. It creates a **new**
delivery row — fresh delivery id and sequence, same event and
data — so receiver-side dedupe on delivery id does not swallow
it, and the original row stays in the log as the audit record.
The response is `202` with `{delivery_id,
original_delivery_id, status, event, sequence}`; poll the
delivery log for the outcome instead of holding the request
open through a multi-hour retry schedule. A delivery that is
still `pending`/`delivering` answers `409`
`delivery_in_flight`; an unknown delivery id — or one
belonging to another subscription — answers `404`. A
delivery dropped at the pending cap keeps its full payload
in the retained finished log (the newest 500 finished rows
per subscription) and redelivers like any finished delivery
once the queue drains; only a dropped row written before
payloads were retained, which carries no event data,
answers `409` `delivery_dropped` (reconcile that one from
the API). No body fields are accepted.

#### Delivery format

```http
POST /escrow-hook
content-type: application/json
x-agent-escrow-event: deal.state_changed
x-agent-escrow-delivery: 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d
x-agent-escrow-sequence: 42
x-agent-escrow-attempt: 1
x-agent-escrow-timestamp: 1765684800
x-agent-escrow-signature: sha256=<hex hmac>
```

```json
{
  "id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "event": "deal.state_changed",
  "sequence": 42,
  "created_at": 1765684800,
  "data": {
    "deal": { "deal_id": 1, "state": "OPEN", "...": "..." },
    "previous_state": "LISTED",
    "state": "OPEN"
  }
}
```

`activity` events carry `{ "activity": {...}, "deal": {...} }`.
`sequence` is a per-subscription monotonic number assigned when
the delivery is queued; use it to order events and spot gaps.
`x-agent-escrow-attempt` is the 1-based attempt number, so a
receiver seeing the same delivery id again can tell a first
retry from the last one.
Numbers come from a persisted counter and are never reissued,
even after the newest rows are pruned.
Verify the signature over `<timestamp>.<raw body>` before
parsing, and reject stale timestamps so a captured delivery
cannot be replayed:

```js
const crypto = require('node:crypto');
const timestamp = req.headers['x-agent-escrow-timestamp'];
const fresh =
  Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) <= 300;
const expected =
  'sha256=' +
  crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
const provided = Buffer.from(req.headers['x-agent-escrow-signature'] || '');
// timingSafeEqual throws on a length mismatch, so compare
// lengths first: a malformed signature is a rejection, not a
// 500.
const ok =
  fresh &&
  provided.length === Buffer.byteLength(expected) &&
  crypto.timingSafeEqual(Buffer.from(expected), provided);
```

Respond `2xx` to acknowledge; the status line is the answer,
so a response body that stalls after a `2xx` still counts as
delivered once the attempt timeout settles it. Scheduling is
fair across subscriptions: a delivery whose subscription has
nothing in flight is preferred over a deeper backlog from one
already sending, so one slow receiver cannot occupy every
concurrency slot. `5xx`, `408`/`409`/`425`/`429`
and network errors are retried with jittered exponential
backoff up to `WEBHOOK_MAX_ATTEMPTS`. The defaults — 10
attempts, first delay cap `WEBHOOK_RETRY_BASE_MS=60000`
doubling per attempt, each delay capped at
`WEBHOOK_RETRY_MAX_MS=3600000` — put the delay caps before
attempts 2–10 at 60/120/240/480/960/1920/3600/3600/3600
seconds (actual delays are jittered to 50–100% of the cap),
so the schedule spans roughly 2–4 hours plus per-attempt
timeouts: a receiver restart or an outage of hours no longer
loses the event, and a longer one leaves a `failed` delivery
that can be redelivered. The configuration bounds allow
stretching this to a day-scale schedule (20 attempts, a
one-hour first delay, a one-day delay ceiling) for receivers
with slower recovery; a pending row holds its
pending-cap slot for the whole schedule either way, which is
what the dropped-row payload retention covers. `Retry-After` is honoured up
to the same ceiling — as delta-seconds or an HTTP-date in
one of its three wire spellings (IMF-fixdate, RFC 850,
asctime), never an informal zone-less date read in the
server's local timezone — and the delay before the next attempt is
the later of the backoff and `Retry-After`, so a short
`Retry-After` cannot shrink the schedule. The subscription
is re-read before every attempt, so a url/secret rotation
that lands during an attempt is the destination and signing
key of the next one, immediate retries included. While a delivery
backs off it releases its concurrency slot and waits as a
`pending` outbox row with the due time persisted in
`next_attempt_at` (epoch seconds, like every other `*_at`
timestamp, shown in the delivery log; rounded up so the
persisted schedule never fires early, while the in-process
timer keeps the exact millisecond delay), so one down receiver cannot starve the others and a
restart during the wait re-arms the remaining delay instead of
retrying immediately. The
test-ping endpoint answers `202` as soon as the delivery is
queued, so pinging a failing receiver returns at once — use
the delivery log to watch progress. Other `4xx` responses, `1xx` answers (a `101` protocol
upgrade is not an acknowledgement and settles the attempt at
once instead of holding its concurrency slot) and
SSRF-blocked targets fail immediately. The attempt deadline
is enforced on the socket itself, so a receiver that stalls
or upgrades cannot park a delivery past
`WEBHOOK_TIMEOUT_MS`. Delivery is at-least-once: dedupe on the delivery
`id` if a retry after a lost response would matter. Rows are
queued in a persistent outbox in the same transaction as the
snapshot diff and recovered after a restart, so a crash does not
lose a notification; a shutdown that exceeds
`SHUTDOWN_TIMEOUT_MS` leaves undelivered rows pending for the
next start. Keep normal egress controls on the host as well —
the in-process checks are one layer, not the only one.

## Layout

```
backend/
  package.json          genlayer-js is the only dependency
  package-lock.json     pinned dependency tree (npm ci)
  demo.mjs              one-command mock demo (npm run demo)
  .env.example
  src/
    index.js            entry point, signal handling
    app.js              wiring + data-source selection
    config.js           environment configuration, .env loading
    chain.js            genlayer-js contract reads
    mock.js             built-in demo data + simulate()
    indexer.js          polling, diffing, event raising
    db.js               SQLite cache and queries
    cursor.js           opaque keyset-pagination cursors
    server.js           REST API
    webhooks.js         subscription delivery, signing, retries
    normalize.js        payload normalization (wei strings, casing)
  test/
    backend.test.js     API and webhook behaviour, mock mode
    hardening.test.js   SSRF, outbox, limits, snapshot integrity
    p0.test.js          production invariants, cursor caching,
                        redelivery, request ids, 405 Allow
    p1.test.js          backfill cursor, RPC retry, poison records,
                        health probes, idempotency, migrations,
                        cascade delete, config bounds, listen errors
    p2.test.js          sweep integrity (stats/id-set validation),
                        pending-delivery caps, rate-limiter bucket
                        cap, health bucket, payload whitelist
    p3.test.js          transaction rollback, idempotency cleanup
                        on delete, recovery attempt caps, stop /
                        cancel cleanup, config strictness, schema
                        v4/v5 unique sequence index, test ping 202
    p4.test.js          chain-reset detection and cache rebuild,
                        identity-mismatch pending cancellation,
                        poll backoff, error-message redaction
    p5.test.js          seller-stats parity (abandoned / mutual
                        cancellation, 50-percent successful floor,
                        per-buyer cap, buyer-only disputed),
                        rating-floor fields, dropped
                        deliveries burn sequence numbers, 3xx fails
    p6.test.js          HEAD on GET routes, 401/429 headers,
                        unknown query parameters, database file
                        permissions, documentation drift checks
    p7.test.js          address trimming, percent-decoded path
                        segments, OPTIONS on known routes,
                        atomic idempotency, dropped-tombstone
                        redelivery, outbox refill paging, fair
                        scheduling, poison checks on raw values,
                        credential redaction, canonical CORS
                        origins, health on a broken store
    p8.test.js          production proxy-auth declaration,
                        instance lock, unique delivery
                        sequences, bind-before-sync lifecycle,
                        shutdown drain order
    p9.test.js          nested transactions, last-hop proxy
                        rate limiting, log redaction, snapshot
                        consistency, PATCH and filters
    p10.test.js         marketplace discovery filters and sorts
    p11.test.js         evidence items and delivery files
    p12.test.js         trusted-proxy peer checks, NODE_ENV and
                        cross-field config validation, key
                        entropy, genlayer-js load failures,
                        optional-body and empty-query strictness,
                        persisted webhook backoff, activity-gap
                        degraded readiness
    p13.test.js         cursor pagination (deals/activity/
                        deliveries), error param/type, health
                        delivery metrics, secret-rotation
                        idempotency invalidation, timestamp
                        unit migration
    p14.test.js         pending-cap tombstone pruning, weak
                        webhook secrets, webhook list cursor
    p15.test.js         chain-reset authority, unindexed 503s,
                        activity actions, search text v8
    p16.test.js         PATCH/DELETE races, delivery sequence
                        persistence, x-ratelimit-* headers,
                        IPv6 client identity
    p17.test.js         actionable deadlines, ETag/304 reads,
                        delivery-evidence redaction
    p18.test.js         structured access log, server request
                        ids, /metrics counters, offset cap,
                        security headers, success ratelimit
    p19.test.js         OpenAPI document completeness and
                        router parity
    p20.test.js         Host allowlist, actionable restricted
                        marking, large-buyer stats, q word
                        cap and search-text whitelist
    p21.test.js         pre-routing rate limiting, PATCH/DELETE
                        idempotency, If-Match preconditions,
                        method/existence uniformity, duplicate
                        JSON fields, delivery attempt header
    p22.test.js         partial release, pull-payment credit,
                        dispute reply, claimable totals
    p23.test.js         content negotiation, gzip reads,
                        Link headers, Location, delivery reads
    p24.test.js         Bearer operator key, coded request
                        bodies, write ETags
    p25.test.js         conditional reads (If-Match on GET)
    p26.test.js         idempotency hash covers preconditions;
                        freshness headers, coding cap, key
                        strength on loopback (p27)
    p28.test.js         protocol-upgrade deliveries, config
                        shape validation, RPC retry
                        classification, sync freshness and
                        duration, identity-coding negotiation
    p41.test.js         hour-scale webhook retry schedule,
                        dropped-delivery payload retention
                        and redelivery, cumulative delivery
                        counters, /metrics domain block
    p42.test.js         dispute filing histories kept by
                        normalization, failure-outcome
                        reputation cap (49 percent) and
                        failure bucket (50 GEN per buyer)
    p49.test.js         same-secret PATCH keeps the creation
                        idempotency replay, equivalent-spelling
                        idempotent retries, bare seller-format
                        credential redaction
    p51.test.js         webhook URL canonical spelling,
                        bounded metrics method dimension,
                        export caps on the filtered set
  legacy-python/        archived Python implementation (unsupported)
  data/                 SQLite cache (created at runtime, gitignored)
```

## Production checklist

- [ ] Node >= 22.5; install with `npm ci --ignore-scripts` from
      the committed `package-lock.json`.
- [ ] Exactly one instance against the SQLite file, run by one
      operator; no replicas, no shared database file, no
      end-user subscriptions (see "Deployment shape" above).
      Startup enforces this with the `<DB_PATH>.lock` instance
      lock — a second instance on the same `DB_PATH` refuses
      to start — but do not rely on it to arbitrate replicas:
      keep `DB_PATH` on local persistent disk (not a shared or
      network filesystem), and clear a stale lock by hand only
      after confirming no instance is running.
- [ ] `NODE_ENV=production` and `DATA_SOURCE=chain` (enforced:
      `auto`/`mock` refuse to start in production, so demo data
      can never serve as chain data), and an `https://`
      `RPC_URL` — or a loopback RPC with
      `RPC_ALLOW_LOOPBACK_HTTP=1` set deliberately.
- [ ] `WEBHOOK_API_KEY` set to a long random value (at least
      16 characters) — required in production on any bind,
      loopback included, and on a non-loopback `HOST` in every
      mode; the service refuses to start otherwise. The one
      alternative is `HOST=127.0.0.1` behind a TLS-terminating
      reverse proxy with `PROXY_AUTHENTICATED=1` declared,
      which asserts the proxy authenticates the operator and
      restricts `/api/webhooks*` (every method) itself:
      unauthenticated requests to those paths must never reach
      the backend, and the backend port must not be reachable
      except through the proxy (do not publish it). A loopback
      bind without that declaration does not count as proxy
      authentication. Never `ALLOW_INSECURE_PUBLIC=1`.
- [ ] `WEBHOOK_ALLOW_PRIVATE` unset; receivers are public
      `https://` URLs. Keep host egress controls on as a second
      layer behind the in-process SSRF checks.
- [ ] `ALLOWED_HOSTS` names the public host clients use
      (the name the reverse proxy forwards in `Host` — the
      proxy must preserve `Host`; `X-Forwarded-Host` is
      ignored), or stays empty for loopback-only access.
      Any other `Host` is refused `421` before routing;
      health probes need a loopback, bind or listed name.
- [ ] `CORS_ORIGIN` names the exact frontend origin(s), or stays
      empty for non-browser clients. Do not use `*` with an API
      key in browser code.
- [ ] `DB_PATH` on persistent disk with backups: it holds the
      cache, subscriptions (including signing secrets) and the
      delivery outbox. On POSIX the service creates it `0600`
      in a `0700` directory and warns at startup about broader
      pre-existing permissions — heed that warning and restrict
      the directory; backups need the same care.
- [ ] Rate limits and `MAX_WEBHOOKS` sized for expected traffic;
      `TRUST_PROXY=1` only behind a proxy that sets or appends
      `X-Forwarded-For` (the last hop keys the rate limiter,
      so a forged first entry cannot rotate buckets), on a
      loopback bind or with the proxy named in
      `TRUSTED_PROXIES`.
- [ ] Process manager sends `SIGTERM` and waits at least
      `SHUTDOWN_TIMEOUT_MS` before `SIGKILL`: readiness flips
      (`shutting_down`) and the server stops accepting first,
      then in-flight sync/deliveries drain or stay queued for
      recovery.
- [ ] Monitor `GET /health/ready` for routing/alerts (alert on
      `503` — `starting` is expected only until the first sync
      finishes — and on `degraded` with
      `poison_records_skipped` or an `activity_gap` reason)
      and `GET /health/live` for restarts; scrape
      `GET /metrics` and alert on
      `agent_escrow_webhook_oldest_pending_age_seconds` or
      `agent_escrow_sync_lag_seconds` growing without bound
      (a stuck receiver, a stalled indexer) and on any rise
      in `agent_escrow_deliveries_dropped_total`; watch disk
      space for the SQLite file. Back up
      `DB_PATH` before upgrading: schema migrations run
      automatically at startup and a newer database is refused
      by an older binary.
- [ ] Confirm the deployed contract address and `CHAIN_ID`
      match the frontend; changing source, chain or contract
      clears the cache on the next sync by design.


Content negotiation: JSON routes honour `Accept` quality values
and answer `406 not_acceptable` when `application/json` is
refused; `/metrics` negotiates text vs JSON the same way. A
`charset` parameter on an `Accept` range is judged by value
against the UTF-8 representation served, so a range naming
only another charset matches nothing, and refusing another
charset does not refuse the UTF-8 body.
Request bodies may carry `Content-Encoding: gzip`, `deflate`
or `br`, at most two codings stacked (deeper stacks and other
codings are a `415`; the 64 KiB cap binds the decoded body).
Large
successful conditional reads gzip when `Accept-Encoding` allows,
with a per-encoding strong `ETag`. Mutation responses are
identity-coded only (a creation answer carries a fresh
secret), so refusing the identity coding on a write answers
`406` before the write lands; a read that refuses identity
but accepts gzip gets even its error bodies gzipped. List responses carry a
GitHub-style `Link: <...>; rel="next"` header when another page
exists, creation/test/redelivery responses carry `Location`, and
a single delivery is readable at
`GET /api/webhooks/:id/deliveries/:delivery_id`.
Request targets are judged as written (RFC 9112): origin-form,
absolute-form whose authority matches the `Host` header, and
asterisk-form (`OPTIONS *`) only — dot segments (raw or `%2e`),
empty segments, backslashes, fragments (wherever they sit,
empty ones included), empty userinfo and other schemes are a
`400`, never an alias spelling of a route a front proxy's path
ACL might judge differently; an absolute-form target with no
path routes as `/`, never as a route named by a slash inside
its query. An `Expect` other than
`100-continue` answers `417` and a `CONNECT` answers `405`,
both in the usual error envelope with the usual headers.
JSON request bodies must be UTF-8: a `charset` parameter naming
anything else (or naming one twice) is a `415`, and bytes that
are not valid UTF-8 are a `400` instead of being stored with
replacement characters. The media type itself must be
`application/json` or a structured-suffix type with a real
subtype (`application/vnd.example+json`); a bare `+json`
suffix naming no subtype is a `415`. Public webhook receivers must be a
fully qualified domain name or a public IP literal, and an
IPv6 target must be global unicast (`2000::/3`) outside the
special ranges — unallocated and translation prefixes are
refused at registration and again at delivery.
