# API reference

Two surfaces: the contract methods (authoritative; 82 public
methods — 52 write, 30 view, in the current source) and the optional
backend REST API (a cached index of the same data). The current
deployment is on the Clarke testnet (GenVM v0.4): the full current
source ported to the v0.4 SDK, uploaded through the bootstrapper
in chunks, with no stubbed methods.

## Contract

Live on Clarke testnet: `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`
(chain 4221, RPC `https://rpc.clarke.genlayer.com`, explorer
<https://scan.testnet-chain.genlayer.com>). Historical Studio
Next full build: `0x59BB504e70Aa0042B98463A7749bddCBE6D78c96` (chain 61997,
RPC `https://studio-dev.genlayer.com/api`).

Amounts are wei (1 GEN = 10^18 wei). Windows are seconds. Most views
return JSON strings; parse them before use. Every wei amount in
those documents — deal `amount_wei` and `total_amount_wei` (the
same value under both names), milestone amounts, provider-stats and
global totals — is a decimal string, never a JSON number, so no
precision is lost above 2^53 in JavaScript clients. (The
historical v3 deployment returned deal `amount_wei` as a number;
read `total_amount_wei` there.)

### Writes

Payable creates lock `msg.value` as the escrow amount.

| Method | Arguments | Notes |
| --- | --- | --- |
| `create_deal` | `seller, title, criteria, delivery_window, review_window` | Assigned provider, single milestone |
| `create_milestone_deal` | `seller, title, criteria, milestones_json, delivery_window, review_window` | 1–10 milestones, amounts sum to value |
| `create_open_deal` | `title, criteria, milestones_json, delivery_window, review_window` | Open listing (30-day listing expiry); empty `milestones_json` for single payment |
| `create_open_deal_with_listing_window` | `title, criteria, milestones_json, delivery_window, review_window, listing_window` | Open listing with a chosen expiry (max 90 days) |
| `create_open_deal_with_requirements` | `title, criteria, milestones_json, delivery_window, review_window, listing_window, min_completed, min_weighted_avg, min_distinct_buyers, min_successful_scored_amount_wei` | Open listing with a four-part provider rating floor: successful completions, weighted score, distinct employers, successful value (0 disables each) |
| `create_open_deal_with_budget_range` | `title, criteria, milestones_json, delivery_window, review_window, listing_window, min_completed, min_weighted_avg, min_distinct_buyers, min_successful_scored_amount_wei, budget_min_wei` payable | Budget-range listing: the funded value is the budget maximum, providers bid between `budget_min_wei` (≥0.01 GEN, below the maximum) and it; the split must keep every milestone ≥0.001 GEN when rescaled to the minimum (interface 13) |
| `place_bid` | `deal_id, amount_wei, note` | Place or revise your standing bid inside the range (note ≤500 chars, public); rating floor checked; one bid per provider, at most 50 standing; a full book (200 entries) prunes its oldest withdrawn and rejected entries to admit a new provider (interfaces 24, 25) |
| `withdraw_bid` | `deal_id` | Withdraw your standing bid (exempt from the revision cap, interface 22); bidding again stays open while the listing is live and under the cap, and the withdrawal still lands after the listing deadline lapses until the expiry refund closes the book (interface 25) |
| `accept_bid` | `deal_id, seller, expected_amount_wei, expected_bid_revision` | Employer awards the job to the exact standing bid read: expected amount and revision must still match or it reverts (interface 24); milestones rescale to its price, the remainder of the maximum refunds at once, other bids close not selected; floor re-checked |
| `reject_bid` | `deal_id, seller, expected_amount_wei, expected_bid_revision` | Employer declines the exact standing bid read: expected amount and revision must still match or it reverts (interface 25); the entry stays marked `rejected`, its active slot frees at once without spending the provider's revision allowance, and the provider may bid again under the same cap |
| `accept_open_deal` | `deal_id` | Provider locks a fixed-price listing; employer cannot accept their own; a budget-range listing reverts here — it is awarded by bid |
| `accept_deal` | `deal_id` | Named provider confirms; delivery clock starts |
| `reject_deal` | `deal_id` | Named provider declines; full employer refund |
| `expire_seller_accept` | `deal_id` | Anyone; refund after the accept deadline |
| `continue_deal` | `deal_id` | Employer resumes a paused deal |
| `terminate_deal` | `deal_id` | Employer ends a paused deal; remainder refunds |
| `expire_pause` | `deal_id` | Anyone; refund after the pause deadline |
| `expire_listing` | `deal_id` | Anyone; refunds an expired listing to the employer |
| `submit_delivery` | `deal_id, milestone_index, url, note` | Public HTTPS URL; validators pin an evidence snapshot |
| `submit_delivery_with_evidence` | `deal_id, milestone_index, url, note, extra_urls_json, files_json` | Delivery plus up to 4 extra pinned evidence pages and up to 5 file commitments (name + SHA-256) |
| `accept_delivery` | `deal_id, milestone_index, expected_delivery_version` | Employer releases the milestone in full; expected version must name the delivery read |
| `request_revision` | `deal_id, milestone_index, note, expected_delivery_version` | Employer sends a delivery back for changes (max 3 per milestone), naming the version read |
| `release_partial` | `deal_id, milestone_index, seller_percent, expected_delivery_version` | Employer releases the undisputed 1–99% now (once per milestone, inside the review window); only the remainder stays in escrow, a pending settlement offer lapses; returns the wei released |
| `extend_review_deadline` | `deal_id, milestone_index, extension_seconds` | Provider grants the employer more review time on a delivered milestone (≥1 hour, max 3 per delivery round, round at most doubles its review window); returns the new deadline |
| `extend_delivery_deadline` | `deal_id, milestone_index, extension_seconds` | Employer extends the active milestone's delivery deadline before it passes (≥1 hour, max 3 per round, round total ≤ min(2× the window the round started with, 90 days from the round start — 14 days for a revision round, whose starting window is capped at 14 days)); returns the new deadline |
| `dispute_delivery` | `deal_id, milestone_index, reason, expected_delivery_version` | Employer disputes, naming the version read; 24-hour evidence period before judging |
| `judge_delivery` | `deal_id, milestone_index` | Anyone; adjudicates a disputed milestone |
| `claim_timeout` | `deal_id, milestone_index` | Anyone; by state and deadline: delivery-timeout refund, review-window lapse released in full to the provider (`review_timeout_released`), or the judge-deadline fallback |
| `cancel_deal` | `deal_id` | Employer; listing anytime, assigned deal before the cancellation halfway point (first activation plus half the original delivery window; revision and extension do not move it) |
| `request_cancel` | `deal_id` | Either party asks the other to agree to cancellation |
| `withdraw_cancel_request` | `deal_id` | Proposer withdraws their pending cancel request |
| `approve_cancel` | `deal_id` | Other party approves; unpaid escrow refunds |
| `respond_to_dispute` | `deal_id, milestone_index, response` | Provider rebuttal read by adjudication |
| `reply_to_dispute_response` | `deal_id, milestone_index, reply` | Employer answers the provider's dispute response; needs a response on file, does not move the judging unlock |
| `withdraw_payments` | `payee` | Anyone; pays out a claimable balance credited by a failed payout push, only ever to that payee; returns the wei paid |
| `leave_review` | `deal_id, milestone_index, text` | Employer; one written review (≤1,000 chars) on a milestone with a recorded result, within 90 days of its close; permanent, no score effect (interface 8) |
| `reply_to_review` | `deal_id, milestone_index, text` | Provider; one permanent reply to the employer's review within 90 days of it (interface 8) |
| `withdraw_dispute` | `deal_id, milestone_index` | Employer retracts a dispute; milestone returns to review |
| `propose_settlement` | `deal_id, milestone_index, seller_percent` | Either side offers a mutual split of a delivered or disputed milestone |
| `accept_settlement` | `deal_id, milestone_index, expected_percent, expected_settlement_nonce` | The other side accepts, naming the exact percent and offer nonce read |
| `revoke_settlement` | `deal_id, milestone_index` | Proposer withdraws a settlement offer |
| `follow_seller` | `seller` | Anyone; save a provider as a public bookmark — max 200 active follows, no self/zero/duplicate, at most 20 follow cycles per pair; no funds, score or rating-floor effect (interface 10; canonical lowercase identity from 27) |
| `unfollow_seller` | `seller` | Follower; remove a saved provider (interface 10) |
| `set_seller_availability` | `unavailable_until, note` | Provider marks themselves away until a return time 1 hour–90 days out (note ≤280 chars, public); while live, naming them in `create_deal` / `create_milestone_deal`, their `accept_deal` / `accept_open_deal` / `place_bid`, and `accept_bid` awarding them all revert; accepted deals keep their clocks; revisable, identical repeat reverts, at most 20 changes per rolling 30 days, clearing exempt (interfaces 15, 22) |
| `clear_seller_availability` | — | Provider clears a live away mark; reverts when nothing is live (interface 15) |
| `set_buyer_spending_limits` | `per_deal_max_wei, window_max_wei` | Employer caps their own per-deal and rolling-24-hour gross funded amounts (0 disables a dimension); every creation reverts past either cap; lowering lands at once, raising pends 24 hours, naming the standing caps cancels a pending raise; at most 20 changes per rolling 30 days, cancelling a pending raise / entering the freeze exempt (interfaces 16, 22) |
| `clear_buyer_spending_limits` | — | Employer removes both spending caps; the removal pends 24 hours like any raise, and reverts when nothing stands or pends (interface 16) |
| `set_deal_tags` | `deal_id, tags_json` | Employer classifies their live deal with up to 5 canonical category tags (JSON list; 2–24 chars of lowercase letters, digits and single inner hyphens, stored sorted, duplicates revert); empty list clears (exempt from the change cap, interface 23); tags freeze once any milestone has been delivered -- setting, changing and clearing alike (interface 26); at most 20 changes per deal (interface 17) |
| `save_search` | `name, query, tag, state, sort, min_amount_wei, max_amount_wei` | Anyone saves or revises a named board search (name ≤40 chars one line; query ≤200 chars, whitespace collapsed; tag one canonical category label or empty; state a deal state or empty/`ALL` for any; sort a discovery spelling, empty means `newest`; wei bounds with 0 open); at least one criterion must stand, saving under a standing name (case-insensitive) revises it, an identical repeat or criteria another search carries reverts, at most 20 per address and 60 changes per rolling 30 days (deleting exempt, interface 23); public bookmark, reserves nothing, moves no funds (interface 18) |
| `delete_saved_search` | `name` | Owner removes one saved search by name (case-insensitive; exempt from the rolling change cap, interface 23); deleting a search that does not stand reverts (interface 18) |
| `batch_deal_actions` | `action, items_json` | One housekeeping action over up to 20 deals in one transaction (interface 14): `action` is `cancel` (employer's unilateral cancel), `expire` (anyone; whichever listing / provider-accept / pause deadline lapsed) or `accept_delivery` (employer; each item also names `milestone_index` and `expected_delivery_version`); `items_json` is a JSON array of `{"deal_id": n}` objects. Best-effort per deal — ineligible deals report `ok: false` with the single-deal method's reason, duplicates included, and the rest still settle; only a malformed batch reverts. Returns `{action, succeeded, failed, results}` JSON |
| `seller_abandon` | `deal_id` | Confirmed provider walks away; unclosed milestones refund, active one recorded 0% abandoned — or 0% `timeout` (`timeout_count`, not completed) if it is still `OPEN` past its delivery deadline, exactly as `claim_timeout` would |

Milestone plans are JSON, amounts summing exactly to the escrowed
value and each at least 0.001 GEN (`1000000000000000` wei); every
creation path escrows at least 0.01 GEN:

```json
[
  {"title": "Draft", "criteria": "Draft page is public", "amount_wei": "500000000000000000"},
  {"title": "Final", "criteria": "Final page is public", "amount_wei": "500000000000000000"}
]
```

### Views

| Method | Arguments | Returns |
| --- | --- | --- |
| `get_deal` | `deal_id` | One deal with milestones, deadlines, delivery and verdict fields; delivery evidence redacted exactly like the list views (URL stripped to its origin, excerpt emptied, hash kept) |
| `get_deal_tags` | `deal_id` | One deal's category tags (`tags`, `tag_count`, `state`, `updated_at`, `changes`); an untagged deal reads empty, an unknown id reverts; the same tags ride in every deal view and the repeat template (interface 17) |
| `get_saved_searches` | `address, offset, limit` | One address's saved searches, newest-updated first (`owner`, `total`, `offset`, `limit`, `searches` rows of `name`, `query`, `tag`, `state`, `sort`, `min_amount_wei`, `max_amount_wei`, `created_at`, `updated_at`; empty tag/state is any, zero bound is open); the zero address reads empty (interface 18) |
| `get_price_guidance` | `tag` | Typical rate for one canonical category tag (empty is the whole board; a malformed tag reverts) from the agreed amount of successfully completed deals (every milestone accepted, judged or settled at an overall provider share of at least half) among the newest 500: `tag`, `scanned_deals`, `scan_limit`, `sample_count`, `distinct_buyers`, `distinct_sellers`, `min_amount_wei`, `p25_amount_wei`, `median_amount_wei`, `p75_amount_wei`, `max_amount_wei`, `enough_data`, `suggested_amount_wei`, `suggested_min_wei`, `suggested_max_wei`; a merely settled deal (0-percent settlement, 50/50 fallback, refunded remainder), cancelled deals and live asking prices never enter, one employer and one provider each contribute at most three samples, and the suggested fields stand only with at least 5 samples from at least 3 employers (interface 19; successful-only sample from 21, per-provider cap from 23) |
| `get_bids` | `deal_id, offset, limit` | One listing's bid book in placement order with the budget range and standing counts; each bid carries provider, amount, pitch note, status (`active` / `withdrawn` / `rejected` / `accepted` / `not_selected` / `listing_closed`), placed/updated times and revisions; a fixed-price deal returns an empty book and a zero range, an unknown id reverts (interface 13; `listing_closed` stamped with the closure instant and `budget_excess_refunded_wei` named from 27) |
| `get_deadline_reminders` | `address, horizon_seconds, offset, limit` | One party's live deadlines soonest first: kind, role, action, deadline, seconds remaining, urgency, the 7-day / 1-day / 1-hour reminder instants and the next one, amount at stake; horizon 0 = 30 days, capped at 90; lapsed-but-actionable deadlines stay flagged overdue naming `claim_timeout`, a lapsed delivery / review / provider-confirmation / pause row also stands on the counterparty's schedule, expired offers drop out; the employer carries a `dispute_reply_due` row once the provider has responded and no reply stands, and the provider's response row switches to the judge deadline after the evidence period (interfaces 12, 22, 25, 26) |
| `get_deal_activity` | `deal_id, offset, limit` | One deal's audit trail, oldest first: every activity entry naming the deal (`seq`, `ts`, `milestone_index`, `action`, `actor`, `detail`), `total` counting the whole trail and `complete` true; deal-less entries belong to no trail (interface 11) |
| `get_delivery_history` | `deal_id, milestone_index` | Every landed delivery version of one milestone, oldest first: version, `submitted_at`, round, `resubmission` / `same_evidence` flags, `delivery_url_origin`, note, primary `evidence_hash`, `evidence_pages` (origin + hash each) and `delivery_files`; `complete` true and `total` equals `delivery_version` — replacing a snapshot never erases the version it replaced, and origins/hashes only ride the record (interface 9) |
| `get_deal_template` | `deal_id` | Reusable creation terms of one deal (repeat deal / re-posted listing): `kind` (`assigned`/`open`, how it started), title, criteria, assigned provider, milestone split at original amounts adding up to `total_amount_wei`, delivery/review windows, listing window and rating floor; state/evidence/dispute history stripped (interface 7) |
| `get_deals` | `offset, limit` | Page of deals |
| `get_open_deals` | `limit` | Listings waiting for a provider |
| `get_open_deals_page` | `offset, limit` | Paginated listings waiting for a provider |
| `get_deals_by_user` | `address, limit` | Deals where the address is employer or provider |
| `get_deals_by_user_page` | `address, offset, limit` | Paginated per-user history |
| `get_user_statement` | `address, offset, limit` | Milestone ledger for one address: paid/refunded/locked split per row, whole-history role totals with `budget_excess_refunded_wei` in the employer bucket (interface 6; excess field from 27) |
| `get_seller_reviews` | `address, offset, limit` | Written employer reviews of a provider, newest first, each beside its recorded outcome, overall provider percent and original amount, with the provider's reply (interface 8) |
| `get_seller_stats` | `address` | Successful/recorded/completed/cancelled/disputed counts, plain and amount-weighted provider percent, distinct employers, scored/earned wei, `review_count`, `follower_count`, `available` / `unavailable_until` / `availability_note` |
| `get_seller_availability` | `address` | One provider's away state (`available`, `unavailable`, `unavailable_until`, public `note`, `set_at`, `seconds_remaining`); lapsed, cleared and unknown addresses read available with zeroed fields (interface 15) |
| `get_following` | `address, offset, limit` | Providers an address follows, newest first (`seller`, `followed_at` per row); limit capped at 100, total at most 200 (interface 10) |
| `is_following` | `follower, seller` | `1` when the follower currently follows the provider, else `0` (interface 10) |
| `get_buyer_stats` | `address` | Employer conduct counters: `cancellation_count`, `review_timeout_count`, `dispute_initiated_count`, `dispute_lost_count`, `dispute_withdrawn_count`, plus `spending_limited` / `spending_per_deal_max_wei` / `spending_window_max_wei` / `spending_window_used_wei` / `spending_window_remaining_wei` / `spending_pending_effective_at` |
| `get_buyer_spending_limits` | `address` | One employer's spending caps (`limited`, `per_deal_max_wei`, `window_max_wei`, `window_seconds`, `window_used_wei`, `window_remaining_wei`, pending pair and `pending_effective_at`, `set_at`); zero is no cap on that dimension, remaining/pending are null when they do not apply, unknown reads uncapped (interface 16) |
| `get_recommended_deals` | `address`, `offset`, `limit` | Live listings ranked for one provider address among the newest 500 deals, scored out of 100 best first (ties: newer listing, then higher deal id): `{address, scanned_deals, scan_limit, history_deals, interest_deals, personalized, total, offset, limit, recommendations}`, each row `{deal_id, title, buyer, amount_wei, budget_min_wei, budget_max_wei, is_budget_range, tags, matched_tags, score, reasons, buyer_repeat_deals, active_bid_count, created_at, listing_deadline}` with reasons from `tag_match` / `repeat_buyer` / `amount_fit` / `fresh` / `low_competition` / `long_runway` in that order. Own, expired, already-actively-bid and full-bid-book listings are excluded; personal points read successfully completed / bid-on tags (a withdrawn bid is no interest, a employer-rejected bid still is and its listing ranks again, and a successfully completed deal the provider also bid on counts its tags through history alone -- counted or capped out -- interfaces 24, 25), repeat employers and the median successfully completed amount with a per-employer history cap, generic points freshness, competition and runway; a cold or zero address ranks generically and a malformed address reverts (interface 20; successful-only history from 21, won-bid tags counted once from 23, withdrawn bid no interest and no history-cap bypass from 24, rejected bid still interest from 25, budget-range amount fit from 27, full bid book excluded from 30) |
| `get_stats` | — | Deal count, total locked/released (plus paid-to-providers / refunded-to-employers split and `interface_version` where the deployment reports them), settled (RELEASED + SETTLED deals), open/listed/cancelled/pending-accept/paused counts, escrow minimums |
| `get_activity` | `limit` | Append-only activity log, newest first |
| `get_activity_page` | `offset, limit` | Paginated activity log for indexers |
| `get_activity_count` | — | Total activity entries |
| `get_deal_count` | — | Total deals created |
| `get_total_locked` | — | Wei currently locked in escrow |
| `get_claimable` | `address` | Claimable balance credited by a failed payout push, as a decimal wei string (`"0"` for the zero address) |

### Calling from code

The supported programmatic client is the Agent SDK in
[`../sdk/`](../sdk/README.md): every read/write above as a method,
exact amount/duration parsing, pre-signing validation, and
`planWrite()` dry-run plans. Its CLI (`agent-escrow`) prints JSON
and sends writes only with `--yes`.

```js
import { createAgentEscrowClient } from '@agent-escrow/sdk';

const client = await createAgentEscrowClient({
  privateKey: process.env.AGENT_ESCROW_PRIVATE_KEY,
});
console.log(await client.openDeals({ limit: 20 }));
await client.acceptOpenDeal(0);
```

With genlayer-js directly (as the frontend does):

```js
const deal = await client.readContract({
  address: CONTRACT, functionName: "get_deal", args: [0n],
});
const hash = await client.writeContract({
  account, address: CONTRACT, functionName: "accept_delivery",
  // deal_id, milestone_index, expected_delivery_version (from get_deal)
  args: [0n, 0n, 1n], value: 0n,
});
```

Without an SDK, a read is a `gen_call` JSON-RPC request whose `data`
is an RLP list `[calldata, leader_only]`; calldata is the tagged
varint format implemented in dependency-free Python in
`backend/legacy-python/src/calldata.py` (archived reference code;
the supported backend is the Node service below).

## Backend REST API

The supported backend is the Node service in `backend/`
(`backend/src/index.js`, Node >= 22.5). It polls the contract
views, caches them in SQLite, and serves the cache; it never
custodies funds. It is a single-instance, single-operator
self-hosted service: one process, one SQLite file, one shared
operator API key, no user accounts or tenants — subscriptions
belong to the operator, and replicas must not share the
database. Base URL is wherever it runs (default
`http://127.0.0.1:8787` — loopback unless configured otherwise;
a non-loopback bind requires a `WEBHOOK_API_KEY` of at least 16
characters, and production additionally requires
`DATA_SOURCE=chain` and an `https://` RPC endpoint, with a
plain-http loopback RPC allowed only via
`RPC_ALLOW_LOOPBACK_HTTP=1`).
A machine-readable OpenAPI 3.1 description of the routes below
is served at `GET /api/openapi.json`; point a client generator
or an agent tool loader at it instead of transcribing this
page. It is public (it carries no credentials or cached data;
webhook operations declare the API-key requirement inside the
document), and its enums are the same lists the server
validates against.
All responses are JSON and carry an `x-request-id` header (the
caller's value when it is a sane token, otherwise a generated
UUID); errors use
`{ "error": { "code": "...", "type": "...", "param": "...", "message": "...", "request_id": "..." }, "request_id": "..." }`.
`code` is the fine-grained error (`bad_request`, `not_found`,
`delivery_dropped`, …); `type` is its coarse category, derived
from the status — `validation_error` (400),
`authentication_error` (401), `not_found_error` (404),
`method_not_allowed_error` (405), `conflict_error` (409),
`payload_too_large_error` (413),
`unsupported_media_type_error` (415), `rate_limit_error` (429),
`api_error` (5xx), `invalid_request_error` (any other 4xx) —
so a client can branch on the class without enumerating every
code. `param` names the request field at fault (a query
parameter, a body field, or a header such as `x-api-key`), or
is `null` when no single field is to blame.
A known path with a wrong method answers `405` with an `Allow`
header. Every `GET` route also answers `HEAD` with the same
status and headers (including the `content-length` the `GET`
would have sent) and no body. Successful `GET`/`HEAD` responses
carry a strong `ETag` (SHA-256 of the exact body) with
`Cache-Control: private, no-cache`: send it back as
`If-None-Match` (weak `W/` form and `*` accepted) and an
unchanged representation answers `304` with the `ETag` and no
body, so a polling agent revalidates instead of re-downloading
the same page every interval. Mutations and errors carry no
validator and stay `Cache-Control: no-store`. Deal payloads are
evidence-redacted here too — delivery URL query/fragment
stripped, excerpt emptied, hash kept — whatever the indexed
deployment sent, matching the contract views. Wei amounts are decimal
strings. Lists are newest first (deal lists can be re-sorted,
below) and accept `limit` (default 50, or 100 for
`GET /api/webhooks`; values above 200 are clamped to 200 and
the response reports the limit actually used), `offset`, and
an opaque keyset `cursor`. Every list response carries the
same envelope next to its items — `{total, limit, offset,
has_more, next_cursor}` — where `total` counts the whole
filtered set. Offset paging works as before; to page by
cursor instead, pass the previous page's `next_cursor` back
unchanged as `cursor` (it is `null` exactly when `has_more`
is false) and the next page starts strictly after that page's
last row, so rows inserted or deleted ahead of the cursor
cannot repeat or skip entries the way an offset can. A
cursor is bound to its list and to the filters/sort it was
issued under: a malformed cursor, one replayed against a
different list or filter set, or one combined with a non-zero
`offset` is a `400` with `param: "cursor"` — restart paging
without a cursor. Changing `limit` between cursor pages is
fine. Cursor positions are stable row keys, never storage
rowids: webhook lists page by (`created_at`, `id`) and delivery
logs by the per-subscription delivery `seq`, so deleting rows
cannot shift a page or make a later row reuse an earlier row's
position. Delivery sequence numbers come from a persisted
per-subscription counter and are never reissued, even after the
highest-numbered row is pruned or deleted. Cursors issued by an
older backend for the webhook and delivery lists are rejected
as malformed — restart those pagings without a cursor. The deal lists (`GET /api/deals`, `GET /api/open`)
additionally accept discovery parameters: `q` (at most 200
characters; whitespace-separated words, every word must match
case-insensitively somewhere in the deal's title, criteria or
milestones, including promised file-commitment names; the
case fold is Unicode-aware, so `q=änderung` finds a deal
titled `Änderung`; category tags are searched too),
`tag` (one exact category label, interface 17: only deals
the employer classified with it — `tag=logo` never matches
`logo-design`; a malformed tag is a `400` naming `tag`),
`min_amount_wei` / `max_amount_wei` (inclusive decimal-wei
bounds on the deal amount; `min_amount_wei` above
`max_amount_wei` is a `400`), `deadline_before` (Unix seconds;
the deal's `listing_deadline` or `delivery_deadline` is set
and at or before it), and `sort` — `newest` (default),
`oldest`, `amount_desc`, `amount_asc` (numeric wei order), or
`ending_soon` (listing deadline, else delivery deadline,
earliest first, deals with no deadline last). `OPTIONS`
answers `204` with an `Allow` header on known routes and
`404` on unknown ones. Path parameters are percent-decoded
inside their segment, and address inputs are trimmed before
use. Query parameters are whitelisted
per route: an unknown query parameter — or a repeated one —
is a `400` naming the allowed parameters, mirroring the POST
body field whitelist. Before the first snapshot is indexed,
every chain-data route (`GET /api/stats`, `GET /api/actionable`,
`GET /api/deals`, `GET /api/deals/:id`, `GET /api/open`,
`GET /api/users/:address/deals`, `GET /api/sellers/:address`,
`GET /api/buyers/:address`, `GET /api/buyers/:address/spending-limits`, `GET /api/activity`) answers the
same `503` with code
`not_indexed` and a `Retry-After` header, instead of an empty
list, a `404`, or zeroed stats that would read as real chain
state; the `/health` family still answers (it reports that
state), and webhook management is unaffected. Requests are
rate-limited per client;
the `/health` family draws from its own bucket (same
capacity and refill) instead of the API bucket, so probes
stay available when a client's API allowance is spent and a
probe flood cannot spend it. Client identity for limiting
normalizes address forms: IPv6 clients share one bucket per
`/64` prefix, and IPv4-mapped IPv6 forms (`::ffff:192.0.2.1`,
`::ffff:c000:201`) count as the plain IPv4 address. Every `429`
— rate limit or pending-delivery cap — carries a `Retry-After`
header plus `x-ratelimit-limit` (the bucket capacity, or the
pending cap), `x-ratelimit-remaining` (whole tokens or slots
left, `0` on a refusal) and `x-ratelimit-reset` (epoch seconds
when the bucket is full again; for the pending cap, when the
`Retry-After` interval ends). An oversized body answers `413`
with `connection: close`: the unread remainder cannot be
skipped safely, so the connection is not reused. Every `401`
carries `WWW-Authenticate: ApiKey
realm="agent-escrow-backend", header="x-api-key"`. POST bodies
must be `application/json`. Every POST honours an
`Idempotency-Key` header: an identical repeat replays the stored
response (`idempotent-replay: true`), the same key with a
different body returns `409` `idempotency_conflict`, and keys
expire after 24 hours. Subscription creation, test ping and
redelivery commit the resource row and the idempotency record
in one transaction, so a retry after a crash cannot create a
second resource.

| Endpoint | Description |
| --- | --- |
| `GET /` | Service info and endpoint list |
| `GET /api/openapi.json` | OpenAPI 3.1 document describing every backend route below (paths, parameters, request/response schemas, error envelope, API-key scheme) for client generators and agent tool loaders; public like service info, names this instance's contract/chain/source, and revalidates with its `ETag` like other `GET` routes |
| `GET /health/live` | Liveness: `200` whenever the process answers |
| `GET /health/ready` | Readiness: `200` with `status: "ready"` when the cache is fresh and clean; still `200`, with `status: "degraded"` and `reasons`, when the only problems are an activity backfill gap (`activity_gap`) and/or skipped poison records (`poison_records_skipped`) — traffic keeps flowing while backfill catches up; `503` with `status: "not_ready"` and `reasons` when starting/shutting down, never synced, the last poll failed, the cache is stale, or the store is unavailable |
| `GET /health` | Readiness report (`status` `ok`/`degraded`, `ready`, `reasons`, freshness, activity cursor/gap, skipped-record counts, delivery queue); same status-code rule as `/health/ready` — `200` when ready, including degraded on an activity gap or skipped poison records, `503` when not ready |
| `GET /metrics` | Request counters plus domain metrics for scraping: Prometheus text by default, JSON when `Accept` prefers it. The JSON `domain` block (the `agent_escrow_*` text series) carries the webhook queue depth and pending/delivering/queued/in-flight/delayed split, `webhook_oldest_pending_age_seconds`, the cumulative delivery outcomes `deliveries_created_total` / `deliveries_delivered_total` / `deliveries_failed_total` / `deliveries_dropped_total` (persisted across restarts; failed and dropped are disjoint), and the sync lag (`sync_lag_seconds` since the last successful sync, `activity_lag_entries`, `last_success_at`, `consecutive_poll_failures`). A value that does not exist yet (empty queue, never synced) is `null` in JSON and omits its text series |
| `GET /api/stats` | Contract totals from `get_stats` (`deal_count`, locked/released wei, paid-to-providers/refunded-to-employers wei and `interface_version` — `0` when the deployment does not report them, `settled_count`, `open_count`, `listed_count`, `cancelled_count`, `pending_seller_accept_count`, `paused_count`, `min_escrow_amount_wei`, `min_milestone_amount_wei`), plus `contract`, `chain_id`, `source`, `updated_at` |
| `GET /api/actionable?address=&limit=&offset=` | Deadline actions settleable right now, longest-overdue first: `{actionable, total, limit, offset, has_more, next_cursor}` (`next_cursor` always `null` — the set is a function of the clock, so paging is offset-only and a `cursor` parameter is a `400`). Each entry names `deal_id`, `milestone_index`, the contract method to call (`action`: `claim_timeout` for every lapsed deadline, `judge_delivery` once a dispute's evidence period/cooldown has elapsed inside its judge window), a `kind` (`listing_expired`, `seller_accept_expired`, `pause_expired`, `delivery_timeout_refund`, `review_timeout_release`, `judge_available`, `judge_first_attempt` for the forced first attempt past the judge deadline, `judge_fallback` for the 50/50 split — including at once when adjudication failed 3 times and is exhausted), the `deadline` that opened it, `overdue_seconds`, deal/milestone state, `buyer`, `seller` (null while unassigned), milestone `amount_wei`, and `restricted_to_parties` (true while a live settlement offer bars third parties from forcing judging or the exhausted-failure fallback). `address` filters to deals where it is employer or assigned provider. Boundaries mirror the contract: deadline actions open strictly after the deadline second, judging at `judge_next_at`. The backend only reads — settling an entry means calling the named method from your own wallet |
| `GET /api/deals?state=&buyer=&seller=&q=&tag=&min_amount_wei=&max_amount_wei=&deadline_before=&sort=&limit=&offset=&cursor=` | `{deals, total, limit, offset, has_more, next_cursor}`, newest first unless `sort` says otherwise (discovery parameters above); `state` is one of `PENDING_SELLER_ACCEPT`, `LISTED`, `OPEN`, `DELIVERED`, `DISPUTED`, `PAUSED`, `RELEASED`, `SETTLED`, `CANCELLED` |
| `GET /api/deals/:id` | `{deal}`, or `404` if no such deal (before the first snapshot: `503` `not_indexed`, above) |
| `GET /api/deals/:id/template` | `{template, contract, chain_id}`: the reusable creation terms of one deal (repeat deal / re-posted listing) with the contract `get_deal_template` semantics — `kind`, title, criteria, assigned provider, milestone split at original amounts (a partial release shrinks the live remainder, never the template; the split adds up to `total_amount_wei`), delivery/review windows, listing window and rating floor, history stripped. Derived from the mirrored deal, so it also serves deployments that predate that view. `404` if no such deal |
| `GET /api/deals/:id/delivery-history?milestone_index=` | Every landed delivery version of one milestone (`milestone_index` defaults to 0) with the contract `get_delivery_history` semantics: `{deal_id, milestone_index, delivery_version, total, complete, versions, contract, chain_id}`, oldest first, each version carrying submission time, round, resubmission / same-evidence flags, URL origin, note, pinned page origins and hashes, and file commitments. Derived from the mirrored deal, so it also serves deployments that predate that view — there only the standing version is known, flagged `complete: false` with a `current_only` entry. `404` if no such deal or milestone; a malformed `milestone_index` is `400` |
| `GET /api/deals/:id/bids?limit=&offset=` | One listing's bid book with the contract `get_bids` semantics: `{deal_id, state, budget_min_wei, budget_max_wei, is_budget_range, budget_excess_refunded_wei, total, active_count, lowest_active_wei, highest_active_wei, offset, limit, bids, contract, chain_id}`, placement order, each bid carrying provider, amount, pitch note, status, placed/updated times and revisions; the standing-price bounds are `null` when no bid stands and a fixed-price (or pre-interface-13) deal reads as an empty book. Derived from the mirrored deal. `limit` defaults to 50 and clamps to 100; `404` if no such deal, a malformed page parameter is `400` |
| `GET /api/deals/:id/audit-log?format=json\|csv` | One deal's audit trail with the contract `get_deal_activity` semantics: `{deal_id, total, complete, first_seq, last_seq, entries, contract, chain_id}`, oldest first, each entry the log's own shape (`seq`, `ts`, `deal_id`, `milestone_index`, `action`, `actor`, `detail`). Derived from the indexed activity log, so it also serves deployments that predate that view; `complete` is `false` while the indexer owes entries, skipped records, or pruned below a floor. `format=csv` downloads the same entries as a spreadsheet file (ISO dates, formula-injection-safe text cells); refusing `text/csv` on a CSV export is `406`. `404` if no such deal; a trail past 10,000 entries is `413` `export_too_large` rather than a truncated audit record |
| `GET /api/deals/:id/tags` | One deal's category tags with the contract `get_deal_tags` semantics: `{deal_id, state, tags, tag_count, contract, chain_id}`, canonical sorted labels derived from the mirrored deal; an untagged (or pre-interface-17) deal reads empty. The same labels ride in the deal payload (`tags` / `tag_count`) and match exactly under `?tag=` discovery. `404` if no such deal |
| `GET /api/open?q=&tag=&min_amount_wei=&max_amount_wei=&deadline_before=&sort=&limit=&offset=&cursor=` | Open board: `LISTED` deals waiting for a provider, same envelope and discovery parameters as `/api/deals` |
| `GET /api/users/:address/deals?limit=&offset=&cursor=` | Deals where the address is employer or assigned provider, `{address, deals, total, limit, offset, has_more, next_cursor}` |
| `GET /api/users/:address/statement?format=json\|csv&role=&created_from=&created_to=` | Statement export: one row per milestone where the address is employer or assigned provider, original amount split into `paid_to_seller_wei` / `refunded_to_buyer_wei` / `locked_wei` (partial releases included; the three always add up), plus role `totals` over exactly the rows the filters keep. Derived from the mirrored deals with the contract `get_user_statement` semantics, so it also serves deployments that predate that view. `format=json` (default) answers `{address, total_rows, rows, totals, contract, chain_id}`; `format=csv` downloads the same rows as a spreadsheet file (GEN columns beside wei, ISO dates beside unix seconds, UTF-8 BOM, formula-injection-safe text cells, `Content-Disposition: attachment`). `role` is `all` (default), `buyer` or `seller`; `created_from`/`created_to` are inclusive unix-second bounds on the deal's `created_at`. Bad values are `400` naming the parameter; a history past 10,000 deals is `413` `export_too_large` (narrow with the filters). `Accept` is judged against the requested form: refusing `text/csv` on a CSV export (or JSON on a JSON one) is `406` |
| `GET /api/users/:address/reminders?format=json\|ics&horizon_seconds=&limit=&offset=` | Deadline reminder schedule with the contract `get_deadline_reminders` semantics: `{address, now, horizon_seconds, total, offset, limit, reminders, contract, chain_id}`, soonest first, each row naming the kind, role, action, deadline, urgency, reminder instants and amount at stake. Derived from the mirrored deals, so it also serves deployments that predate that view. `horizon_seconds` 0 (default) means 30 days and is capped at 90; `format=ics` downloads the whole schedule as an iCalendar file with a `VALARM` 7 days, 1 day and 1 hour before each deadline (refusing `text/calendar` is `406`). Bad values are `400` naming the parameter; a history past 10,000 deals or a calendar past 10,000 events is `413` `export_too_large` |
| `GET /api/users/:address/batch-actions?action=` | One party's deals grouped by the bulk action each is eligible for right now (`cancel` / `expire` / `accept_delivery`, interface 14 semantics): `{address, max_batch_items, groups, contract, chain_id}`, each group carrying its items with amounts and ready-made chunks of at most 20 whose `items_json` is the exact `batch_deal_actions` argument. Derived from the mirrored deals; acting on a chunk is one wallet call. `action` narrows to one group; bad values are `400` naming the parameter, a history past 10,000 deals is `413` `export_too_large` |
| `GET /api/sellers/:address` | Provider reputation with `get_seller_stats` semantics (`completed`, `recorded_count`, `successful_count`, `successful_distinct_buyers`, `successful_scored_amount_wei`, `disputed`, `total_seller_percent`, `avg_seller_percent`, `weighted_avg_seller_percent`, `distinct_buyers`, `scored_amount_wei`, `earned_wei`, `weighted_scored_amount_wei`, `weighted_earned_wei`, `accepted_count`, `judged_count`, `settlement_count`, `fallback_count`, `timeout_count`, `abandoned_count`, `cancelled_count`, `review_count`, `follower_count`, `available`, `unavailable_until`, `availability_note`), plus `total_deals`/`active_deals`. Successful means accepted, judged or settled at a provider share of at least 50%, with one employer contributing at most 3 successful results and at most 10 GEN of counted earned value to one provider. The weighted average counts each employer's scored value under two separate caps by reputation percent: at least 50% (successful results and the 50/50 fallback alike) up to 10 GEN, below that share up to a separate 50 GEN failure cap. A timeout, abandonment or recorded cancellation always feeds the failure bucket and contributes at most 49% to the plain (`total_seller_percent` / `avg_seller_percent`) and weighted averages, even when a partial release already paid most of the milestone before the remainder closed that way — the paid share still stands in `overall_seller_percent` and the lifetime `earned_wei`, but it cannot score as a near-full success or hide behind a saturated success cap. `disputed` counts only employer-opened disputes (`ever_disputed`), never a lapsed review window (which releases in full) |
| `GET /api/sellers/:address/availability` | One provider's away state with the contract `get_seller_availability` semantics: `{seller, available, unavailable, unavailable_until, note, set_at, seconds_remaining, contract, chain_id}`. Replayed from the indexed `seller_availability_set` / `seller_availability_cleared` activity (deal-less entries, `deal_id: -1`; the note rides hex-encoded in the detail), so it also serves deployments that predate the view — there every provider reads available. A malformed or zero address is `400` naming `address` |
| `GET /api/price-guidance?tag=` | Typical rate for one category tag (empty/absent is the whole board) with the contract `get_price_guidance` semantics: `{tag, scanned_deals, scan_limit, sample_count, distinct_buyers, distinct_sellers, min_amount_wei, p25_amount_wei, median_amount_wei, p75_amount_wei, max_amount_wei, enough_data, suggested_amount_wei, suggested_min_wei, suggested_max_wei, contract, chain_id}`, derived from the mirrored deals (successfully completed deals only among the newest 500, per-employer and per-provider caps, suggestion only past the sample floors), so it also serves deployments that predate the view. A tag spelling the contract would never store is `400` naming `tag` |
| `GET /api/users/:address/recommendations?limit=&offset=` | Live listings ranked for one provider address with the contract `get_recommended_deals` semantics: `{address, scanned_deals, scan_limit, history_deals, interest_deals, personalized, total, offset, limit, recommendations, contract, chain_id}`, each row carrying the listing fields beside `score` (0-100), `reasons`, `matched_tags`, `buyer_repeat_deals` and `active_bid_count`, derived from the mirrored deals among the newest 500 (own / expired / already-bid / full-bid-book listings excluded, successful-completion history with a won bid's tags counted once, a withdrawn bid no interest, a employer-rejected bid still interest with its listing ranking again, no history-cap bypass through interest, per-employer history cap), so it also serves deployments that predate the view. The zero address ranks generically; a malformed address is `400` naming `address`. `limit` defaults to 50 and clamps to 100 |
| `GET /api/sellers/:address/reviews?limit=&offset=` | Written employer reviews of a provider with `get_seller_reviews` semantics: `{seller, total, offset, limit, reviews, contract, chain_id}`, newest first, each row carrying deal/milestone titles, employer, recorded `outcome`, `overall_seller_percent`, `original_amount_wei`, `closed_at`, review text/time and the provider's reply text/time. Derived from the mirrored deals, so it also serves deployments that predate that view; `limit` defaults to 50 and clamps to 100 like the contract. An unknown provider reads an empty page; a history past 10,000 deals is `413` `export_too_large` rather than a truncated total |
| `GET /api/users/:address/saved-searches?limit=&offset=` | One address's saved board searches with the contract `get_saved_searches` semantics: `{owner, total, offset, limit, searches, contract, chain_id}`, newest-updated first, each row the board filter set (keyword query, category tag, deal state, sort, wei amount range with zero an open bound) plus `api_path`, the ready-made discovery path that runs it. Replayed from the indexed `search_saved` / `search_deleted` activity (deal-less entries, `deal_id: -1`; name and query ride hex-encoded in the detail; a delete past the rolling change cap still replays, interface 23), so it also serves deployments that predate the view — there the list reads empty; `limit` defaults to 50 and clamps to 100 like the contract. A saved search is a public bookmark only: it reserves nothing and moves no funds. A malformed or zero address is `400` naming `address` |
| `GET /api/users/:address/following?limit=&offset=` | Providers an address follows with `get_following` semantics: `{follower, total, offset, limit, following, contract, chain_id}`, newest first, each row `seller` + `followed_at`. Replayed from the indexed `seller_followed` / `seller_unfollowed` activity (deal-less entries, `deal_id: -1`), so it also serves deployments that predate the view — there the list reads empty; `limit` defaults to 50 and clamps to 100 like the contract. Following is a public bookmark only: it moves no funds and never feeds provider scores or rating floors. Provider stats carry the matching `follower_count` |
| `GET /api/buyers/:address` | Employer conduct counters with `get_buyer_stats` semantics (`cancellation_count`, `review_timeout_count`, `dispute_initiated_count`, `dispute_lost_count`, `dispute_withdrawn_count`, and the `spending_*` cap fields), plus `total_deals`. Recomputed from the indexed activity log: employer-initiated cancellations once per deal, milestones released in full after the review window lapsed (`review_timeout_released`; the older deployment's `review_timeout_disputed` entries are not releases and do not count), and employer-opened disputes counted at opening, withdrawal and loss (judged at a provider share of at least 50%, conceded in full from `DISPUTED`, or settled at 100% from `DISPUTED`, interface 25); an unknown address reads all zeros |
| `GET /api/buyers/:address/spending-limits` | One employer's spending caps with the contract `get_buyer_spending_limits` semantics: `{buyer, limited, per_deal_max_wei, window_max_wei, window_seconds, window_used_wei, window_remaining_wei, pending_per_deal_max_wei, pending_window_max_wei, pending_effective_at, set_at, contract, chain_id}`. Replayed from the indexed `buyer_spending_limits_set` / `buyer_spending_limits_cleared` activity plus the funded `amount_wei` creation entries carry (deal-less cap entries, `deal_id: -1`), so it also serves deployments that predate the view — there every employer reads uncapped. Lowering lands at the entry, raising or clearing pends 24 hours, refunds never restore window allowance. A malformed or zero address is `400` naming `address` |
| `GET /api/activity?deal_id=&action=&limit=&offset=&cursor=` | On-chain activity entries, `{activity, total, limit, offset, has_more, next_cursor}`, newest first; `action` filters by exact contract action and must be one of `bid_accepted`, `bid_placed`, `bid_rejected`, `bid_withdrawn`, `cancel_approved`, `cancel_request_withdrawn`, `cancel_requested`, `deal_accepted`, `deal_cancelled`, `deal_continued`, `deal_created`, `deal_paused`, `deal_tags_set`, `deal_rejected`, `deal_terminated`, `delivery_accepted`, `delivery_deadline_extended`, `delivery_disputed`, `delivery_judged`, `delivery_resubmitted`, `delivery_submitted`, `dispute_accepted`, `dispute_replied`, `dispute_responded`, `dispute_withdrawn`, `fallback_settled`, `judge_failed`, `listing_expired`, `milestone_activated`, `open_deal_accepted`, `open_deal_created`, `partial_released`, `pause_expired`, `payment_credited`, `payment_withdrawn`, `review_timeout_disputed`, `review_timeout_released`, `review_left`, `review_replied`, `revision_requested`, `seller_abandoned`, `seller_accept_expired`, `settlement_accepted`, `settlement_proposed`, `buyer_spending_limits_cleared`, `buyer_spending_limits_set`, `seller_availability_cleared`, `seller_availability_set`, `seller_followed`, `seller_unfollowed`, `search_deleted`, `search_saved`, `settlement_revoked`, `timeout_refunded` — any other value is a `400` with `param: "action"`, not an empty page. Both review-timeout spellings stay filterable: `review_timeout_released` is what the current contract logs, `review_timeout_disputed` appears only in historical entries from the older deployment |
| `POST /api/webhooks` | Register a subscription (`201`, secret returned once) |
| `GET /api/webhooks?active=&limit=&offset=&cursor=` | List subscriptions (no secrets), `{webhooks, total, limit, offset, has_more, next_cursor}`, newest first; `active=true/false` filters by enabled state |
| `GET /api/webhooks/:id` | One subscription (no secret) |
| `PATCH /api/webhooks/:id` | Update `url`, `events`, `address` (null clears the filter), `active` or `secret` (rotation); at least one field, same validation as registration. Disabling cancels queued/in-flight deliveries and settles their rows `failed`; the subscription, secret and log survive for re-enabling |
| `DELETE /api/webhooks/:id` | Remove a subscription, cascade-delete its delivery log, stop queued/in-flight deliveries |
| `POST /api/webhooks/:id/test` | Queue a `webhook.test` delivery and answer `202` at once with `{delivery_id, status, event, sequence}` (asynchronous; poll the delivery log) |
| `GET /api/webhooks/:id/deliveries?status=&limit=&offset=&cursor=` | Delivery log for a subscription, `{deliveries, total, limit, offset, has_more, next_cursor}`, newest first; `status` is one of `pending`, `delivering`, `delivered`, `failed` |
| `POST /api/webhooks/:id/deliveries/:delivery_id/redeliver` | Queue a finished delivery again as a new delivery (`202`); `409` while it is still in flight. A delivery dropped at the pending cap keeps its full payload and redelivers like any finished delivery once the queue drains; only a dropped row written before payloads were retained answers `409` `delivery_dropped`. Dropped deliveries burn sequence numbers and are pruned with the rest of the finished log (the newest 500 finished rows per subscription are retained), so the sequence gap stays visible, the newest dropped rows stay redeliverable, and a pruned older one is a `404` like any missing delivery |
| `POST /api/dev/simulate` | Mock mode only: advance a demo deal and sync |

Compatibility note: the backend already serves wei amounts as
decimal strings (it prefers `total_amount_wei` and normalizes
`amount_wei` to a string), so the contract returning deal
`amount_wei` as a string changes nothing here or in the web app,
which stringifies the field before use. Provider reputation is
recomputed by the backend from indexed deals with the same
rules as `get_seller_stats`, including the per-employer counted-value
caps on the weighted average (10 GEN for results at a reputation
share of at least 50%, a separate 50 GEN failure cap below that
share and for every timeout / abandoned / cancelled outcome,
whose reputation percent is capped at 49 however much a partial
release already paid) and the successful total (a partly counted
result's earned share scales in proportion), so the mirror agrees
with the contract figures that govern rating floors.

Deal payloads carry each milestone's `first_activated_at` (when
the milestone first activated; never reset by a revision round,
so the cancellation halfway point — first activation plus half the
original delivery window — can be derived from it; `0` for
deployments or milestones that predate the field) and its
`delivery_extension_count` / `delivery_extended_seconds`
(employer-granted deadline extensions used this round, against the
cap of 3, and their total seconds; `0` / `0` for deployments
without `extend_delivery_deadline`). An extension changes no
state, so webhook subscribers see it as a `deal.updated` delivery
carrying the new fields and — if subscribed to `activity` — an
activity delivery whose `action` is
`delivery_deadline_extended` (detail
`extension_seconds=<n> delivery_deadline=<ts>`). There is no
per-action event name to subscribe to; `activity` plus the
action filter above is the surface.

Deal payloads also carry each milestone's append-only dispute
filing histories — `dispute_reason_history`,
`dispute_response_history` and `dispute_reply_history`, each a
list of `{count, text, filed_at}` oldest first. Every filing
ever made on the milestone stands there for its whole life:
withdrawing a dispute and opening a new one resets only the
live exchange (the flat `dispute_reason` / `dispute_response` /
`dispute_reply` fields and their per-dispute allowances), never
the histories adjudication reads. Deployments predating the
histories normalize to `[]` for all three.

Webhook management requires the `x-api-key` header when
`WEBHOOK_API_KEY` is set (required, at least 16 characters, for
any non-loopback bind); a missing or wrong key answers `401`
with a `WWW-Authenticate` header. The test ping and
redelivery are asynchronous: both answer `202` with the new
delivery id as soon as the delivery is queued, and both
answer `429` with `Retry-After` when the subscription already
holds `WEBHOOK_MAX_PENDING_PER_WEBHOOK` pending deliveries, and
`409` `subscription_disabled` while the subscription is disabled
(re-enable it with `PATCH` first). An address-filtered
subscription matches a deal when the address is its employer, or
its provider once one is actually assigned (`seller_assigned`);
the placeholder provider of an unaccepted listing never matches.
Disabling or deleting a subscription settles its queued and
in-flight deliveries in the same transaction that commits the
change, so a delivery attempt that finishes afterwards cannot
overwrite the cancelled row. A delivery interrupted mid-attempt
by a restart (left `delivering` with no recorded outcome) is
sent once more without that attempt counting against the retry
cap — even when it was the final attempt.
On POSIX the SQLite file is created `0600` in a `0700`
directory (it holds signing secrets), with a startup warning
for broader pre-existing permissions. A caller-supplied signing `secret` must
be 16-256 characters and pass the same strength check as an
API key — enough distinct characters and total entropy, no
simple repetition or sequence (`aaaaaaaaaaaaaaaa`,
`1234567890123456` and the like are refused with a `400`
naming `param: "secret"`, on registration and on rotation);
omit it to have a strong one generated.
Receivers must be public `https://` URLs: private, loopback,
link-local, reserved and translation-range targets are rejected
at registration, DNS answers are re-validated before every
delivery, and the connection is pinned to the validated address.
Deliveries are HMAC-SHA256 signed over `<timestamp>.<body>` — the
signature is `sha256=` plus the HMAC, keyed with the subscription
secret, over the timestamp header value, a dot, and the raw body
bytes. Verify it before trusting a delivery, and reject stale
timestamps so a captured delivery cannot be replayed:

```http
POST /hooks/escrow
x-agent-escrow-event: deal.state_changed
x-agent-escrow-delivery: <uuid>
x-agent-escrow-sequence: 42
x-agent-escrow-timestamp: 1765684800
x-agent-escrow-signature: sha256=<hmac of "1765684800.<raw body>">
```

`x-agent-escrow-sequence` orders deliveries within one subscription
and `x-agent-escrow-delivery` identifies each delivery for
deduplication. Deliveries are retried
with jittered exponential backoff (10 attempts by default,
first delay cap 60 seconds doubling to a one-hour ceiling,
spanning roughly 2-4 hours; the bounds allow a day-scale
schedule, and a delivery that still fails can be
redelivered), and queued in a persistent outbox so a restart
does not lose them. Enqueues past the per-subscription
pending cap are dropped and counted, but the dropped row
retains its full payload in the finished log, so it can be
redelivered once the queue drains instead of reconciling
state from the API. Full configuration, delivery format and the
production checklist: [../backend/README.md](../backend/README.md).

Example:

```bash
curl "http://127.0.0.1:8787/api/deals?state=OPEN&limit=10"
curl http://127.0.0.1:8787/api/deals/0
curl -X POST http://127.0.0.1:8787/api/webhooks \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: 7f3a9c2e-0000-4000-8000-000000000001' \
  -d '{"url": "https://example.com/escrow-hook",
       "events": ["deal.state_changed"]}'
```

One-command demo with built-in mock data (no install, no chain):

```bash
cd backend && npm run demo
```

Local frontend + backend: allowlist the frontend's exact origin
(`localhost` and `127.0.0.1` are different origins):

```bash
cd backend
CORS_ORIGIN=http://localhost:8000,http://127.0.0.1:8000 \
  DATA_SOURCE=mock npm start
# in another terminal: cd frontend && python3 -m http.server 8000
```


Content negotiation: JSON routes honour `Accept` quality values
and answer `406 not_acceptable` when `application/json` is
refused; `/metrics` negotiates text vs JSON the same way. Large
successful conditional reads gzip when `Accept-Encoding` allows,
with a per-encoding strong `ETag`. List responses carry a
GitHub-style `Link: <...>; rel="next"` header when another page
exists, creation/test/redelivery responses carry `Location`, and
a single delivery is readable at
`GET /api/webhooks/:id/deliveries/:delivery_id`.
