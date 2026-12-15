# Architecture

Agent Escrow has one source of truth — the `DeliveryEscrow` contract
on GenLayer — and thin clients around it. Nothing off-chain can move
funds, change a verdict, or rewrite history.

## Components

| Component | Path | Role |
| --- | --- | --- |
| Contract | `contracts/delivery_escrow.py` | Escrow state machine, evidence snapshots, adjudication, reputation, activity log |
| Frontend | `frontend/index.html` (built from `frontend/src/` by `frontend/build.py`) | Single-file static web app, zero external dependencies; talks to the contract through the user's wallet (OKX / MetaMask). English by default, Chinese toggle |
| Backend indexer | `backend/` | Node service: read-only mirror of contract views for fast listing/search, plus signed webhooks (454 backend tests); optional, never custodial. The Python original is archived in `backend/legacy-python/` |
| Agent SDK / CLI | `sdk/` | Programmatic client covering every contract read/write for agents and operators; plan-only dry-runs, environment-only keys, JSON CLI output (275 offline tests) |
| Tests | `tests/test_delivery_escrow.py` | Offline simulation of the contract logic (256 tests; 1170 across contract, backend, SDK/CLI and frontend) |

```mermaid
flowchart TB
    subgraph Clients
        FE[Web frontend]
        AG[Agent SDK / CLI<br/>sdk/]
    end
    subgraph Chain["GenLayer Clarke Testnet (4221)"]
        C[DeliveryEscrow]
        V[Validator set]
    end
    PAGE[Public delivery page]
    IX[Backend indexer]

    FE -->|wallet-signed writes, view calls| C
    AG -->|signed writes, view calls| C
    C -->|fetch + snapshot at delivery| V
    V --> PAGE
    C -->|judge snapshot vs criteria| V
    IX -->|poll views: get_activity, get_deals, get_stats| C
    FE -.->|optional webhook subscription only| IX
```

### Contract

A GenLayer Python contract (82 public methods: 52 write, 30 view
in the current source). The current Clarke deployment runs the
full source ported to the GenVM v0.4 SDK, uploaded through the
bootstrapper in chunks; the historical Studio Next deployment runs
the v0.2 build.
It holds escrowed GEN, the deal/milestone state machine, pinned
evidence, verdicts, provider statistics, an append-only activity
log and the per-address milestone ledger
(`get_user_statement`, interface 6) behind statement exports:
each row splits a milestone's original amount into
paid-to-provider, refunded-to-employer and still-locked, derived
from stored state so the three always add up. The web app,
backend and SDK exports derive the identical rows from the
per-user deal views, which is what lets them serve the older
live deployment too. The same derivation pattern carries deal
templates (`get_deal_template`, interface 7): the reusable
creation terms of a deal — milestone split at original
amounts, windows, listing floor, history stripped — behind
the web app's Hire again / Reuse terms prefill, the backend
template route and the SDK/CLI repeat-deal input. Written
provider reviews (`leave_review` / `reply_to_review` /
`get_seller_reviews`, interface 8) follow it too: a milestone
records `result_recorded` where its provider result is booked
(an unstarted milestone refunded by abandonment books
nothing, so it can never collect a review), the employer may
leave one immutable review within 90 days of the close and
the provider one immutable reply within 90 days of the review,
and a maintained per-provider linked index serves the feed
newest first without scanning deals. Review text is stored
beside the recorded outcome and never feeds the score,
weighted average or rating floor, so wash reviews cannot farm
reputation; the web profile, backend route and SDK/CLI derive
the identical feed from the deal views for older deployments.
Delivery version history (`get_delivery_history`, interface
9) closes the same gap on the evidence side: every landed
submission appends to the milestone's append-only
`delivery_history` (version, time, round, resubmission /
same-evidence flags, URL origin, note, pinned page origins
and hashes, file commitments), so replacing a snapshot
moves what adjudication reads without erasing the version
it replaced — bounded by the resubmission and revision caps
themselves, and carrying origins and hashes only so it is
safe in every public view exactly as stored. The milestone
card timeline, the backend route and the SDK/CLI derive the
identical rows from the deal view, flagging the standing
version `current_only` with `complete: false` against
deployments that predate the record.
Saved providers (`follow_seller` / `unfollow_seller` /
`get_following` / `is_following`, interface 10) keep a
employer's shortlist on-chain as public bookmarks: a per-follower
list (at most 200 active, newest first, tombstones retaining
the pair's cycle count under a 20-cycle churn cap) plus a
maintained `follower_count` on provider stats. Following moves
no funds and never feeds scores or rating floors, so it
cannot be farmed into standing; the profile button, backend
route and SDK/CLI derive the identical list by replaying the
deal-less `seller_followed` / `seller_unfollowed` activity,
which also lets address-filtered webhooks match both parties
of a bookmark.
The per-deal audit trail (`get_deal_activity`, interface
11) links every activity entry naming a deal into that
deal's own list in landing order (head/tail/next over seq,
plus a maintained count served as `activity_count`), so one
deal's chronological record pages without filtering the
global log and its total proves an export complete.
Deal-less entries belong to no trail; the card downloads,
backend route and SDK/CLI derive the identical trail from
the activity log against older deployments, flagging
coverage they could not prove `complete: false`.
Provider availability (`set_seller_availability` /
`clear_seller_availability` / `get_seller_availability`,
interface 15) is the vacation mode: one away mark per
provider (return time 1 hour to 90 days out, public note up
to 280 characters, at most 20 changes per rolling 30
days, clearing exempt at interface 22) that blocks every
path forming a new commitment
with that provider -- being named in a creation, confirming
a named deal, accepting an open listing, bidding, being
awarded a bid -- while accepted deals keep their clocks
and the mark lapses by itself. The state rides on provider
stats and deal views; the activity detail carries the
note hex-encoded, so the backend route, SDK derivation
and web panel replay the identical state from the log
against deployments that predate the view.
Employer spending limits (`set_buyer_spending_limits` /
`clear_buyer_spending_limits` /
`get_buyer_spending_limits`, interface 16) are the
card-style ceiling an agent wallet signs under: a per-deal
cap and a rolling-24-hour cap over gross funded amounts,
enforced in the one creation funnel every funded deal
passes through. Spend is recorded in hourly buckets
whether or not a cap stands, refunds never restore
allowance, lowering lands at once and raising or clearing
pends 24 hours -- the delayed increase that keeps a
compromised key from lifting its own ceiling and spending
in the same session. Creation entries carry the funded
`amount_wei`, so the backend route, SDK derivation and web
panel replay the identical caps and usage from the log
against deployments that predate the view.
Deal category tags (`set_deal_tags` / `get_deal_tags`,
interface 17) are the employer's public classification of a
live deal: up to five canonical labels (2-24 characters,
lowercase, digits, single inner hyphens, stored sorted)
kept in a side record keyed by deal id, so classification
never touches the escrow record. Only the employer tags,
only before any milestone has been delivered (the
classification freezes then, interface 26), changes cap
at 20 per deal
(clearing exempt from that cap, interface 23), and tags
gate nothing. The labels ride in every deal view
and the repeat template; the web board filters by exact
tag, the backend mirrors them into the deal payload with
an exact `?tag=` discovery filter, and the SDK derives
the set from the deal view -- all reading untagged,
never wrong, against deployments that predate them.
Saved searches (`save_search` / `delete_saved_search` /
`get_saved_searches`, interface 18) are one address's
named board filters -- keyword query, category tag, deal
state, sort order, wei amount range -- kept in a side
record keyed by owner address, at most 20 standing, no
two with the same criteria, changes capped per rolling
month (deleting exempt from that cap, interface 23). The criteria are exactly the board/discovery
filter set, so applying one is setting those controls
(the web board panel does, amount bounds included) and
each backend/SDK row carries the ready-made `api_path`
that runs it. Name and query ride hex-encoded in the
deal-less activity detail, so the backend route and SDK
derivation replay the identical list from the log
against deployments that predate the view. A saved
search reserves nothing and moves no funds.
Price guidance (`get_price_guidance`, interface 19) is
a pure read over the newest 500 deals: the agreed
amount of successfully completed deals (every milestone
accepted, judged or settled at an overall provider share
of at least half -- the interface-21 sample definition),
optionally narrowed to one category tag, with
per-employer and per-provider sample caps (the latter
interface 23) and a suggestion only past the
sample-size and distinct-employer floors -- the bounded
scan is the one view that walks deal ids, and its
window is what keeps the read's cost known however
large the board grows. The web create form, the
backend route and the SDK derive the identical
identical guidance from deal views against
deployments that predate the view or the tightening.
Recommended deals (`get_recommended_deals`, interface
20) is the second bounded-scan pure read: live listings
among the newest 500 deals ranked for one provider
address, scored out of 100 from successfully completed
/ bid-on category tags, repeat employers and the median
successfully completed amount (per-employer history cap;
interface-21 history definition; a won bid's tags
counted once, interface 23; a withdrawn bid no
interest and no history-cap bypass, interface 24)
plus freshness, bid
competition and listing runway, each row naming its
reasons. The web board panel, the backend route and
the SDK derive the identical ranking from deal views
against deployments that predate the
view or the tightening; ranking gates nothing, so no
listing's terms depend on it.
There is no owner, admin key, pause or upgrade mechanism.

Time comes from the transaction context
(`gl.message_raw["datetime"]`), which is identical for every
validator executing the transaction, so deadline checks are
deterministic across the validator set.

### Frontend

Sources live in `frontend/src/` and assemble into one static HTML
file with zero external dependencies (`python3 frontend/build.py`;
`--check` verifies the committed file is current). No server-side
component. It reads contract views directly and sends writes through
the connected wallet, switching the wallet to the Clarke testnet
(chain 4221). It never reads deal data from the backend indexer; its only
backend call is the optional webhook subscription form
(`POST /api/webhooks` with an `Idempotency-Key`, so a lost response
can be retried without creating a duplicate subscription). Because it is static, it can be hosted anywhere or opened
from disk behind a local static server. Address comparisons are
case-insensitive throughout, since the contract canonicalizes
addresses to lowercase while wallets report checksum casing.
Board search matches employer and provider addresses as well as title
and criteria; the activity feed pages older entries in 20 at a
time through `get_activity_page`, falling back to the legacy
`get_activity` read (with no older page) on deployments that
predate the paginated view. A dismissible notice describes the
Clarke build's stubbed non-core views, and an offline banner
refreshes the chain data automatically when the connection
returns.

### Backend indexer

`backend/` is a read-only indexing service that polls the contract's
views (`get_activity_count` + `get_activity_page` cursor backfill
with `get_activity` fallback, `get_deals`, `get_stats`) and serves indexed
queries (search, filtering, per-user history, provider reputation)
plus signed webhooks for deal and activity changes. Design
constraints:

- **Single instance, single operator.** One process owns one
  SQLite file and one shared operator API key; there are no
  user accounts or tenants, subscriptions belong to the
  operator, and replicas must not share the database or sit
  behind a load balancer. Scale by running one instance per
  operator, not by adding replicas.
- **Read-only.** It holds no keys and cannot sign transactions.
- **Optional.** The frontend works against the contract alone and
  never reads from the indexer; the backend exists for API consumers
  and webhook receivers, not as a frontend dependency.
- **Rebuildable.** Its cache derives from on-chain views, so it
  can be wiped and re-synced at any time; the cache is bound to
  one data identity (source + chain + contract) and cleared when
  that identity changes. Webhook subscriptions and the delivery
  outbox are operator state in the same SQLite file.
- **Outbox delivery.** Webhook rows commit in the same
  transaction as the snapshot diff and are sent afterwards with
  bounded concurrency, so a crash loses no notification and a
  rollback sends none. Retries back off over several minutes
  without holding a concurrency slot, and a finished delivery
  can be redelivered as a new row. Receivers are public HTTPS only, with
  DNS re-validated and pinned at connect time against SSRF and
  rebinding; the service binds loopback and sends no CORS
  headers by default.
- **Same scoring rules.** Provider reputation is recomputed with the
  contract's semantics, including the 0-percent result for a missed
  delivery deadline (keyed off the `timeout_refunded` activity
  entry), disputed counting for review-window timeouts, and the
  per-employer 10 GEN counted-value cap on the weighted average and
  the successful total (a partly counted result's earned share
  scales in proportion), so the mirror agrees with
  `get_seller_stats`; the contract remains authoritative, and the
  web app reads the contract's capped fields directly. Deal
  `amount_wei` as a decimal string needs no change on either
  side: the backend already prefers
  `total_amount_wei` and normalizes to a string, and the frontend
  stringifies the field before use.
- **Contiguous activity coverage.** The backfill cursor is the
  highest seq covered without holes; each poll fetches the exact
  missing window oldest-first within a page budget, so bursts
  catch up over several polls and readiness health reports the
  gap until they do; the cursor is computed in SQL once and
  then cached and advanced incrementally, so health probes do
  not rescan the log. Schema-invalid records are skipped, counted
  and tombstoned instead of freezing the cache, while structural
  damage (truncated sweep, malformed stats) still fails the poll
  whole. RPC reads abort at their timeout via `AbortSignal` and
  transient failures retry with jittered exponential backoff.
- **Operable surface.** Liveness (`/health/live`) is split from
  readiness (`/health/ready`, freshness + gap aware), every
  response carries an `x-request-id` (echoed in error bodies),
  wrong methods answer `405` with `Allow`, POSTs accept
  `Idempotency-Key`, the SQLite schema migrates by
  `PRAGMA user_version` (newer databases are refused), deleting a
  subscription cascade-deletes its deliveries and stops in-flight
  sends, and out-of-range configuration or a failed bind fails
  startup loudly instead of being clamped or hanging.

## Deal and milestone model

A deal is created in one of three ways:

1. `create_deal` — named provider, single milestone.
2. `create_milestone_deal` — named provider, 1–10 milestones.
   A named provider must first confirm with `accept_deal` (3-day
   window, `PENDING_SELLER_ACCEPT`): the delivery clock does not
   run until confirmation, `reject_deal` refunds in full, and
   past the accept deadline anyone can trigger the same refund.
3. `create_open_deal` — no provider yet; listed on the open board
   until a provider calls `accept_open_deal`. Listings expire after
   30 days by default (employer-chosen window up to 90 days via
   `create_open_deal_with_listing_window`, optionally with a
   provider rating floor via `create_open_deal_with_requirements` —
   successful completions, weighted score, distinct employers and
   successful value): past `listing_deadline` acceptance is rejected
   and anyone can refund the employer through `expire_listing`. Every
   creation path escrows at least 0.01 GEN and each milestone at
   least 0.001 GEN. A listing can instead carry a budget range
   (`create_open_deal_with_budget_range`, interface 13): the
   funded value is the maximum, providers place one standing bid
   each inside the range with a public pitch note, and the
   employer awards the job to a chosen bid, naming the exact
   amount and revision read so a later revision reverts
   instead of assigning unseen terms (interface 24; a full
   book likewise prunes its oldest withdrawn entries to
   admit a new provider), or declines one standing bid
   bound to the same exact read (`reject_bid`, interface
   25): the entry stays marked `rejected`, its active
   slot frees at once, the provider may bid again under
   the same revision cap, rejected tombstones prune
   beside withdrawn ones, and a bidder may still
   withdraw after the listing deadline lapses until the
   expiry refund closes the book — milestones rescale
   to the winning price in proportion (last stage takes the
   rounding remainder), the difference from the maximum
   refunds at once, and the plain accept path refuses the
   listing so nobody locks it at the top. The rating floor is
   checked at bid placement and again at award; cancelling or
   expiring the listing closes the book. Housekeeping over
   many deals is one call (`batch_deal_actions`, interface
   14): `cancel` / `expire` / `accept_delivery` over up to
   20 deals, best-effort per deal — the single-deal methods
   and the batch share the same internal check-and-settle
   paths, every check runs before any state changes, and an
   ineligible deal reports its reason in the result instead
   of reverting the settlements around it. The other layers
   derive the same eligibility groups from deal views (web
   bulk bar, backend `batch-actions`, SDK
   `buildBatchActions`) so a signer sees counts, totals and
   ready-made chunks before signing.

Each milestone carries its own title, acceptance criteria and amount.
Milestones activate strictly in order: the delivery clock for
milestone *n+1* starts only when milestone *n* closes. A deal-level
state aggregates its milestones:

```mermaid
stateDiagram-v2
    [*] --> LISTED: create_open_deal
    [*] --> PENDING_SELLER_ACCEPT: create_deal / create_milestone_deal
    PENDING_SELLER_ACCEPT --> OPEN: accept_deal
    PENDING_SELLER_ACCEPT --> CANCELLED: reject_deal / expire / buyer cancel
    LISTED --> OPEN: accept_open_deal / accept_bid
    LISTED --> CANCELLED: cancel_deal / expire_listing
    OPEN --> DELIVERED: submit_delivery
    OPEN --> CANCELLED: cancel (window rules)
    OPEN --> SETTLED: delivery timeout refund
    DELIVERED --> RELEASED: accept_delivery (all milestones)
    DELIVERED --> DISPUTED: dispute_delivery
    DELIVERED --> RELEASED: review timeout -> full release to seller
    DISPUTED --> SETTLED: judge_delivery verdict or 50/50 fallback
    DISPUTED --> PAUSED: judged 0% with milestones remaining
    PAUSED --> OPEN: continue_deal
    PAUSED --> SETTLED: terminate_deal / expire_pause
    RELEASED --> [*]
    SETTLED --> [*]
    CANCELLED --> [*]
```

Per-milestone states follow the same lifecycle; a multi-milestone
deal returns to `OPEN` for the next milestone after each closure.
From `OPEN`, `DELIVERED`, `DISPUTED` or `PAUSED` the provider may also
call `seller_abandon`, refunding every unclosed milestone; the deal
then closes `CANCELLED`, or `SETTLED` when an earlier milestone
already paid out. The active milestone is recorded as a 0-percent
abandoned result — unless it is still `OPEN` past its delivery
deadline, in which case abandoning records exactly what
`claim_timeout` would: a 0-percent `timeout` result
(`timeout_count`, not counted as completed), so a missed deadline
cannot be washed into an abandonment. A milestone delivered in time
and waiting for review or adjudication still records as abandoned.
`RELEASED` means every milestone was accepted in full; `SETTLED`
means every milestone closed with at least one verdict, fallback or
cancellation in the mix; `CANCELLED` means nothing was ever
released.

## Evidence snapshots

The delivery URL is validated before any fetch: public HTTPS only,
no embedded credentials, no whitespace/control characters, and no
non-global IP literal in any spelling (dotted, decimal, hex,
leading-zero, IPv6 loopback/link-local/unique-local/mapped/
translated; only global-unicast literals pass), a malformed
port, or a local-suffix hostname. Validators then fetch the page and pin:

- a SHA-256 hash of the normalized page text, and
- a text excerpt (first 8,000 characters of normalized text, from up
  to 8,000 fetched characters).

Leader and validator must agree on **both** the hash and the excerpt
for the submission to land, and an empty render pins nothing.

While the delivery deadline has not passed and the employer has not
disputed, the provider may resubmit (`delivery_resubmitted` in the
activity log) to replace a snapshot taken from a broken or wrong
page; each resubmission re-pins the evidence and restarts the review
window. Once disputed, the snapshot is locked.

Adjudication judges **only the pinned snapshot**, against both the
deal criteria and the milestone criteria. The page is never fetched
again, so editing or deleting it after delivery cannot change the
outcome — and a provider cannot be harmed by a page that goes offline
after delivery either.

The snapshot itself is not served back: every public view (list
and single-deal alike, all permissionless) strips the delivery
URL's query/fragment and empties the excerpt, keeping the hash.
A full single-deal view would bypass the list redaction by
sequential id enumeration, so there is no unredacted read path;
the backend applies the same redaction to anything it indexes,
whatever the source deployment sent.

## Adjudication and the fallback floor

A employer-opened dispute opens with a 24-hour evidence period:
the provider may file `respond_to_dispute`, but responding never
unlocks judging early — the unlock (`judge_next_at`) is the
later of the 24-hour period and six hours after the provider's
first response, capped at dispute time + 30 hours (and never
past the judge deadline), so answering near the end of the
period is not punished with an immediate verdict. A revised
response neither moves the unlock nor clears a failure
cooldown. A
review-window expiry is not a dispute at all: anyone can
`claim_timeout` to release the milestone in full to the provider
(`review_timeout_released`, outcome `accepted`, the lapse
counted on the employer in `get_buyer_stats`) — silence counts as
acceptance, and no adjudication runs. (The older deployment
logged `review_timeout_disputed` and adjudicated instead;
historical activity entries still carry that spelling, and the
backend filter and frontend labels accept both.) Then
validators compare the pinned
excerpt against the milestone criteria and return a provider share on
the five-step scale 0 / 25 / 50 / 75 / 100 percent, with a short
reason. A share off that scale is a failed adjudication, never
rounded to the nearest step: rounding could carry a verdict
across the 50-percent successful threshold or into (or out of)
the judged-zero pause, so it counts and cools down like any
other judge failure. The milestone amount splits accordingly; the provider's
statistics (completed, disputed, average share, lifetime earned)
update in the same transaction.

Adjudication can fail — unreachable page at snapshot time, malformed
verdict, validator disagreement, a verdict under the confidence
floor. Failures are counted on-chain per milestone for its whole
life (across withdrawn and re-opened disputes) and impose a
doubling cooldown before the next attempt — 1 hour, then 2,
then 4. At 3 failures adjudication is exhausted: `judge_delivery`
is rejected and `claim_timeout` settles the 50/50 fallback at
once, without waiting out the judge deadline (a live settlement
offer still restricts that to the parties), so a verdict cannot
be re-rolled until it favours the caller. Short of the cap,
failures never bring the fallback forward: judging runs on a
fixed 7-day window from the dispute. Once
that judge deadline passes, `claim_timeout` settles the milestone
— but if adjudication was never attempted (`judge_failures` is
0), it runs judging once first instead of falling back unjudged.
A failure in that forced attempt, or one whose cooldown would
reach or run past the judge deadline, extends the deadline by
24 hours, at most three extensions in total, so judging can be
retried; only once those are spent (or adjudication was already
attempted) does `claim_timeout` settle the milestone **50/50**.
As a hard backstop, once the clock passes the judge deadline
plus 3 days `claim_timeout` settles that 50/50 fallback directly,
however many adjudications were attempted, so a failure that
never landed in storage cannot lock the milestone either. This
fallback is deliberately crude: it exists so funds can never
lock forever, not as a judgment of quality. Mutual settlement
outranks both timeout outcomes: while a milestone is still
`DELIVERED` or `DISPUTED`, the parties may propose,
counter-propose, revoke and accept an agreed split after the
review or judge deadline, settling at that share instead of
the full release or the fallback; an offer lapses 3 days after
it is made, and while one is live only a party may call
`judge_delivery` or `claim_timeout` on the milestone, so a
third party cannot front-run the negotiation.

## Deadlines and cancellation

| Situation | Trigger | Outcome |
| --- | --- | --- |
| Provider misses delivery deadline | `claim_timeout` (anyone) | That milestone and all later ones refund to employer; missed milestone recorded as a 0-percent provider result |
| Employer silent past review window | `claim_timeout` (anyone; parties only while a settlement offer is live) | Milestone released in full to the provider (`review_timeout_released`); no dispute opens, nothing marks the provider's disputed total, and the lapse increments the employer's `review_timeout_count` |
| Fixed 7-day judge deadline passes without a verdict | `claim_timeout` (anyone; parties only while a settlement offer is live) | If adjudication was never attempted, one forced judgment attempt first — a failure extends the judge deadline 24 hours, at most three times — otherwise the 50/50 fallback split, which also settles directly past the deadline plus 3 days (short of the failure cap, failed attempts never bring it forward) |
| Adjudication fails 3 times on one milestone (its lifetime cap) | `claim_timeout` (anyone; parties only while a settlement offer is live) | 50/50 fallback settles at once, without waiting out the judge deadline; further `judge_delivery` is rejected |
| Open listing unwanted | `cancel_deal` (employer) | Full refund, anytime |
| Open listing past its expiry deadline | `expire_listing` (anyone) | Full refund to employer; listing can no longer be accepted |
| Assigned deal, before the cancellation halfway point (first activation plus half the original delivery window; a revision round or an extension does not move it) | `cancel_deal` (employer) | Refund of unreleased milestones |
| Assigned deal, past that halfway point | `request_cancel` + `approve_cancel` | Either party proposes, the other consents; refund of unreleased milestones (an agreed cancellation past the halfway point records a 0-percent result) |
| Delivery awaiting review/adjudication | — | Cancellation blocked until it closes |
| Employer grants more time before the delivery deadline | `extend_delivery_deadline` (employer) | Active milestone's deadline moves out (≥1 hour, max 3 per round, and the round's total length ≤ min(2× the window the round started with, 90 days — 14 days for a revision round, whose starting window is itself capped at 14 days), so a 1-hour round extends to at most 2 hours and a 60-day round to at most 90 days); a passed deadline cannot be revived, any pending cancel request clears, and the cancellation halfway point does not move |
| Provider cannot finish | `seller_abandon` (provider) | Every unclosed milestone refunds to the employer, including a delivered/disputed one; the active milestone is recorded as a 0-percent abandoned result — or, if it is still `OPEN` past its delivery deadline, as a 0-percent `timeout` (`timeout_count`, not completed), exactly as `claim_timeout` would (a paused deal refunds the remainder and records nothing further) |

Released milestones are never clawed back by cancellation or by a
later milestone's timeout.

## Input limits

Enforced on-chain (see `contracts/delivery_escrow.py`):

| Field | Limit |
| --- | --- |
| Title | 200 chars |
| Criteria (per milestone) | 2,000 chars |
| Delivery URL | 500 chars, public HTTPS |
| Delivery note | 1,000 chars |
| Evidence excerpt stored | 8,000 chars (the full normalized text the hash covers) |
| Verdict reason | 500 chars |
| Milestones per deal | 1–10, amounts sum exactly to escrowed value |
| Delivery window | 1 hour – 90 days |
| Review window | 1 hour – 30 days |
| Judge window | fixed 7 days from dispute |
| Minimum escrow | 0.01 GEN per deal, 0.001 GEN per milestone |
| Listing window | 30 days default, employer-chosen up to 90 days |
| List view page size | capped at 100 |

## Read scaling

Views never scan every deal. `get_stats` reads stored state
counters (`open` / `listed` / `settled` / `cancelled` /
`pending_seller_accept` / `paused`) maintained on
each transition; `get_open_deals` walks a linked list of current
listings (unlinked on accept, cancel or expiry, expired entries
skipped; `get_open_deals_page` paginates it); `get_deals_by_user`
walks per-party linked lists and merges newest-first
(`get_deals_by_user_page` paginates the merged order). The activity log is append-only with
`get_activity(limit)` for clients and `get_activity_page(offset,
limit)` + `get_activity_count()` for indexers backfilling bursts.

## Known limitations and deferred design

- **Pull-payment fallback, no rerouting.** Settlement first
  pushes by `emit_transfer`; a failed push is credited to a
  `claimable` ledger instead of rolling the settlement back,
  and `withdraw_payments(payee)` pays it out on demand (anyone
  may trigger it, funds only reach the credited payee, a second
  failure restores the balance). A payee that permanently
  rejects plain value keeps its credit with no way to reroute
  it to another address. The historical v3 deployment predated
  the ledger and was push-only.
- **Zero-cost disputes, zero-bond acceptance.** Opening a dispute
  costs the employer nothing beyond gas; accepting a listing stakes
  nothing. The mitigations are the required stated reason, the
  evidence period and first-response grace, employer conduct
  counters, provider 0-percent records for ghosting/abandonment,
  rating floors, and silence-counts-as-acceptance removing the
  free adjudication a lapsed review window used to buy. Fees or
  bonds are deferred mechanism design (sizing, forfeiture on
  fallback/withdrawal, bootstrapping new providers), to revisit
  before real value moves.

## Trust model

- **Funds:** only the contract moves GEN, only along the state
  machine above. No admin path exists.
- **Evidence integrity:** hash and excerpt agreement across
  validators at delivery time; snapshot-only judging afterwards.
  Delivery URLs are restricted to public HTTPS hosts, so validators
  are never pointed at localhost or private-network targets.
- **Verdict quality:** depends on validator adjudication and on how
  precisely the employer wrote the criteria. The 0–100 step scale and
  the 50/50 floor bound the damage of a bad or failed verdict, they
  do not eliminate it.
- **Privacy:** titles, criteria, URLs, snapshots and verdicts are
  public on-chain. Treat everything written to the contract as
  published. View-level evidence redaction (stripped URL query,
  emptied excerpt) is anti-harvest friction only, not
  confidentiality.
- **Network:** the current deployment is on the Clarke public
  testnet (chain 4221); its GEN has no monetary value. The
  historical Studio Next deployment ran on simulated GEN. See
  [deployment.md](deployment.md) for what changes on another
  network.
