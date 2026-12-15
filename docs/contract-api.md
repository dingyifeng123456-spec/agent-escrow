# Contract API reference

Contract: `DeliveryEscrow` (`contracts/delivery_escrow.py`; the
Clarke build is the GenVM v0.4 port
`contracts/delivery_escrow_clarke.py`)
Live instance (Clarke testnet, chain 4221):
`0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5` — see
[../DEPLOYMENT.md](../DEPLOYMENT.md). Clarke runs GenVM v0.4, so
that build is the full current source ported to the v0.4 SDK and
uploaded through the bootstrapper in chunks (a single deploy
transaction caps out at a few tens of KB); no methods are stubbed. The historical Studio Next instance
(`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`, chain 61997) runs the
full build (82 public methods: 52 write, 30 view;
`interface_version` 31 in `get_stats`).

Conventions:

- Amounts are in wei (1 GEN = 10^18 wei). Windows are in seconds.
- Every wei amount in view JSON is a decimal string, never a JSON
  number (a number would lose integer precision above 2^53; 1 GEN
  is already 10^18 wei). Deal `amount_wei` and `total_amount_wei`
  carry the same value as a string under both names, as do
  milestone `amount_wei`, the provider-stats wei fields and the
  `get_stats` totals.
- Stored party text (titles, criteria, notes, reasons, responses,
  replies, delivery URLs, file-commitment names) must not contain
  bidirectional or format control characters — bidi overrides,
  embeddings, isolates and marks (U+202A–U+202E, U+2066–U+2069,
  U+061C, U+200E/U+200F), zero-width space, word joiner, invisible
  operators, soft hyphen, BOM, tag characters, or C0/C1 controls
  other than tab/newline. Such input is rejected, so stored text
  cannot visually reorder or invisibly split itself for a reader.
  U+200D ZERO WIDTH JOINER and U+200C ZERO WIDTH NON-JOINER are
  allowed (emoji sequences and Persian/Arabic-script/Indic
  orthography need them), as are variation selectors; CRLF line
  endings normalize to LF. Fetched evidence pages and the judge's
  reason have the same controls stripped before storage instead,
  since there is no signer to correct them.
- `deal_id` values are assigned sequentially from 0.
- `milestone_index` is 0-based. Only the active milestone accepts
  delivery/review actions.
- View methods returning `str` return a JSON document, except
  `get_claimable`, which returns the decimal wei amount itself
  as a string (never a JSON number, for the precision reason
  above).
- Rejected calls raise with a human-readable reason (for example
  `"only the seller can submit delivery"`); state is unchanged.
- All deadline/fallback triggers are permissionless: any address may
  call them once their conditions hold.
- Every creation path escrows at least **0.01 GEN**
  (`10000000000000000` wei, also reported as
  `min_escrow_amount_wei` in `get_stats`); below that, creation is
  rejected. Each milestone in `milestones_json` is at least
  **0.001 GEN** (`1000000000000000` wei,
  `min_milestone_amount_wei` in `get_stats`).

## Write methods

### `create_deal(seller, title, criteria, delivery_window, review_window)` — payable

Create a single-milestone deal for a named provider. The full
`msg.value` becomes the milestone amount. The deal starts in
`PENDING_SELLER_ACCEPT`: the named provider must confirm with
`accept_deal` within 3 days (`accept_deadline` in the deal JSON)
before anything else can happen — the delivery clock does not run
and nothing is scored while confirmation is pending.

| Param | Type | Notes |
| --- | --- | --- |
| `seller` | `str` | `0x…` address, must differ from employer |
| `title` | `str` | ≤ 200 chars |
| `criteria` | `str` | ≤ 2,000 chars, plain-language acceptance criteria |
| `delivery_window` | `u256` | seconds, 3,600 (1 hour) – 7,776,000 (90 days) |
| `review_window` | `u256` | seconds, 3,600 (1 hour) – 2,592,000 (30 days) |

Returns: `u256` deal id, state `PENDING_SELLER_ACCEPT`. The
delivery clock starts at `accept_deal`, not at creation.

### `create_milestone_deal(seller, title, criteria, milestones_json, delivery_window, review_window)` — payable

Like `create_deal`, but the amount is split into 1–10 milestones.
`milestones_json` is a JSON array; amounts must sum **exactly** to
`msg.value`:

```json
[
  {"title": "Draft",  "criteria": "Outline with 5 sections", "amount_wei": "500000000000000000"},
  {"title": "Final",  "criteria": "Full text, 2000+ words",  "amount_wei": "500000000000000000"}
]
```

Each milestone title ≤ 200 chars, criteria ≤ 2,000 chars, amount
≥ 0.001 GEN (`1000000000000000` wei). Each object carries exactly
`title`, `criteria` and `amount_wei`: unknown fields and repeated
JSON keys are rejected rather than silently dropped or
overwritten. The deal-level `title`/`criteria` describe the job as a whole.
Returns: `u256` deal id, state `PENDING_SELLER_ACCEPT` like
`create_deal`. Milestone 0's delivery clock starts when the provider
confirms with `accept_deal`; later milestones activate when the
previous one closes (subject to the judged-zero pause below).

### `create_open_deal(title, criteria, milestones_json, delivery_window, review_window)` — payable

List a job on the open board with no provider assigned. Same milestone
rules as above. The delivery clock does **not** start at posting; it
starts when a provider accepts. The listing itself expires 30 days
after posting (`listing_deadline` in the deal JSON). Returns:
`u256` deal id, state `LISTED`.

### `create_open_deal_with_listing_window(title, criteria, milestones_json, delivery_window, review_window, listing_window)` — payable

Like `create_open_deal`, with a employer-chosen listing expiry:
`listing_window` seconds from posting, 1 hour to 90 days.

### `create_open_deal_with_requirements(title, criteria, milestones_json, delivery_window, review_window, listing_window, min_completed, min_weighted_avg, min_distinct_buyers, min_successful_scored_amount_wei)` — payable

Like `create_open_deal_with_listing_window`, plus a provider rating
floor checked at `accept_open_deal`:

| Param | Type | Notes |
| --- | --- | --- |
| `min_completed` | `u256` | minimum **successful** results (accepted, or judged/settled at a provider share of at least 50%; one employer contributes at most 3 to a provider), 0–10,000; 0 disables |
| `min_weighted_avg` | `u256` | minimum `weighted_avg_seller_percent` (see `get_seller_stats`), 0–100; 0 disables |
| `min_distinct_buyers` | `u256` | minimum distinct employers behind the successful results, 0–10,000; 0 disables |
| `min_successful_scored_amount_wei` | `u256` | minimum counted earned value (wei) behind the successful results (at most 10 GEN counted per employer, so a floor above 10 GEN needs more than one employer); 0 disables |

All four values are stored on the deal (`min_completed` /
`min_weighted_avg` / `min_distinct_buyers` /
`min_successful_scored_amount_wei` in the deal JSON) and shown to
providers before they accept. The distinct-employer and value halves are
the anti-wash-trading part: repeat work for one employer, or dust
milestones, cannot clear the floor alone, and timeouts,
abandonments, fallbacks and low-share outcomes count toward
none of it. A result is successful only at a provider share of
at least 50% (accepted, judged, or settled), and one employer
contributes at most 3 successful results to one provider's
successful count and, independently of that count cap, at most
10 GEN of counted earned value to the successful total:
counted earned value keeps accumulating to the 10 GEN cap on
every successful result, including results past the third
counted one, so small-then-large and large-then-small count
the same value. The weighted average caps one employer's scored
value from results at a reputation share of at least 50% (the
50/50 fallback included) at the same 10 GEN, earned scaled in
proportion when a result is partly counted, so one outsized
wash deal cannot outweigh the rest of a record or clear a
value floor alone. Results below a 50% share are bounded by a
separate failure cap of 50 GEN of counted scored value per
employer (five times the success cap, accumulated across that
employer's failure-bucket results, earned scaled in proportion
when a result is only partly counted) and do not consume the
success cap, so saturating the success cap with successes
cannot make a later ghosted milestone invisible to the
weighted average, while one outsized low-share result cannot
zero a broad record in a single step. The bucket follows the
outcome as well as the share: a timeout, an abandonment or a
recorded cancellation always feeds the failure bucket and
contributes at most 49% to the plain and weighted averages,
even when a partial release already paid most of the
milestone before the remainder closed that way — the paid
share still stands in `overall_seller_percent` and the
lifetime earned total, but it cannot clear a
`min_weighted_avg` floor or hide behind a saturated success
cap. Lifetime earned/scored totals are
never capped. Further repeat results
still count as completed and earned in the lifetime totals,
and the employer still counts once toward the distinct-employer
totals.
The older open-deal signatures keep working and list with every
floor at 0. Named-provider deals carry no floor — the employer chose
that provider.

### `create_open_deal_with_budget_range(title, criteria, milestones_json, delivery_window, review_window, listing_window, min_completed, min_weighted_avg, min_distinct_buyers, min_successful_scored_amount_wei, budget_min_wei)` — payable

Budget-range listing (interface 13): like
`create_open_deal_with_requirements`, except the funded value is
the **budget maximum** and `budget_min_wei` names the bottom of
the range providers bid inside, instead of the first provider
locking the job at the full amount. The milestone split sums to
the maximum; `budget_min_wei` must be at least 0.01 GEN and
strictly below the funded value, and rescaling the split to the
minimum must keep every milestone at or above 0.001 GEN, or
creation reverts. The deal JSON carries `budget_min_wei` /
`budget_max_wei` / `is_budget_range` plus the bid book (`bids`,
`bid_count`, `active_bid_count`); a fixed-price deal reports a
zero range and an empty book. While listed, `amount_wei` is the
funded maximum; once a bid is accepted it is the agreed price
and `budget_max_wei` keeps the original top. The creation log
detail appends `budget_min_wei=… budget_max_wei=…`.

### `place_bid(deal_id, amount_wei, note)`

Provider bids on a live budget-range listing: `amount_wei` inside
`[budget_min_wei, budget_max_wei]`, `note` an optional public
pitch (at most 500 chars, same stored-text rules; never put
private contact details in it). The employer cannot bid on their
own listing, and the listing's rating floor is checked at
placement. One entry per provider: bidding again revises the
standing bid in place (price and note), and a withdrawn or
employer-rejected bid can be placed again. At most 50 bids stand
at once, 200 entries in the book, 20 revisions per entry; a
full book prunes its oldest withdrawn and rejected entries
to admit a new provider (interfaces 24, 25) -- active entries
never prune, the activity log keeps a pruned bid's record,
and only a book with no withdrawn or rejected entry to
prune refuses as full. Logs
`bid_placed` with `amount_wei=…` (the note is not logged).

### `withdraw_bid(deal_id)`

The bidder withdraws their standing bid; the entry stays in the
book marked `withdrawn` and no longer counts as standing. Only
your own active bid on a budget-range listing -- while it is
live, and also after its listing deadline has lapsed until
the expiry refund closes the book (interface 25), so a bid
never keeps reading active with no way to take it down.
Withdrawing is exempt from the 20-revision cap (interface 22):
a bid the provider can no longer withdraw is a stale price the
employer can still accept, and the spent count still bars
re-placing. Logs `bid_withdrawn`.

### `accept_bid(deal_id, seller, expected_amount_wei, expected_bid_revision)`

Employer awards the job to `seller`'s standing bid, binding
the exact bid read (interface 24): `expected_amount_wei`
and `expected_bid_revision` must both match the standing
bid (the price and revision count `get_bids` serves), so
a provider revising price or note after the employer read the
book -- including front-running the acceptance -- makes
the call revert (`bid mismatch; re-read the bid book and
retry against its amount and revision`) instead of
assigning the job at terms the employer never saw. The rating
floor is re-checked at acceptance (a record can worsen between
bidding and award). Milestone amounts — live and original —
rescale to the winning price in proportion, the last milestone
taking the rounding remainder so the split sums exactly; the
difference from the budget maximum refunds to the employer at once
(a failed push credits the claimable balance instead), the
winner's entry is marked `accepted`, every other standing bid
`not_selected`, and milestone 0's delivery deadline starts.
Logs `bid_accepted` with `seller=… amount_wei=… refund_wei=…`.
Cancelling or expiring a budget listing instead refunds the
full maximum and marks standing bids `listing_closed`.

### `reject_bid(deal_id, seller, expected_amount_wei, expected_bid_revision)`

Employer declines `seller`'s standing bid on a live budget-range
listing (interface 25), binding the exact bid read like
`accept_bid`: `expected_amount_wei` and
`expected_bid_revision` must both match the standing bid, so
a provider revising price or note after the employer read the
book makes the call revert (`bid mismatch; re-read the bid
book and retry against its amount and revision`) instead of
declining terms the employer never saw. The entry stays in the
book marked `rejected` and its active slot frees at once;
rejecting spends none of the provider's revision allowance --
the provider may bid again, and re-bidding is what counts
against the same 20-revision cap. A full book prunes
rejected tombstones beside withdrawn ones, a rejected bid
still counts as recommendation interest (it is no active
competition, and the listing ranks for that provider again),
and no funds move. Logs `bid_rejected` with
`seller=… amount_wei=…`.

### `batch_deal_actions(action, items_json)` → `str`

Bulk housekeeping (interface 14): apply one action to up to
20 deals in one transaction. `action` is `cancel` (the
employer's unilateral `cancel_deal`), `expire` (anyone;
whichever permissionless expiry a deal is due — listing,
provider-accept or pause) or `accept_delivery` (the employer
accepts each named milestone at its named
`expected_delivery_version`). `items_json` is a JSON array
of at most 20 objects — `{"deal_id": n}`, plus
`milestone_index` and `expected_delivery_version` for
`accept_delivery` — at most 4,096 characters, duplicate
JSON keys refused.

Best-effort per item, like a marketplace bulk action: an
ineligible deal (wrong party, already closed, not yet
expired, stale delivery version, a repeat of an earlier
item, an unknown id) reports `ok: false` with the same
reason its single-deal method would revert with, and the
eligible deals around it still settle — each item runs the
identical checks and money movement as `cancel_deal` /
`expire_listing` / `expire_seller_accept` / `expire_pause`
/ `accept_delivery`, which share the same internal paths.
Only a malformed batch itself (unknown action, unparsable
or oversized items, an item missing or carrying extra
fields) reverts the whole call, before anything has run.
Returns JSON `{action, succeeded, failed, results}` with
one `{deal_id, ok, outcome | reason}` per item, in item
order; outcomes name the settlement (`deal_cancelled`,
`listing_expired:CANCELLED`, `delivery_accepted`, …).
Activity logging is per deal exactly as the single-deal
methods log it — a batch is visible as its settlements,
never as a separate bulk entry.

### `accept_open_deal(deal_id)`

Provider locks a `LISTED` deal. Caller becomes the provider (cannot be
the employer), the listing must not have passed its
`listing_deadline`, and the caller must meet the listing's rating
floor (all four parts: `min_completed` successful results,
`min_weighted_avg` weighted average share, `min_distinct_buyers`
distinct employers and `min_successful_scored_amount_wei` successful
value; a provider with no recorded results has a weighted average
of 0). Taking a listing is itself the
confirmation — there is no separate accept step on the open board.
Milestone 0's delivery deadline is set to now + `delivery_window`.
A budget-range listing reverts here: it is awarded through
`place_bid` / `accept_bid`, never taken at the funded top.

### `expire_listing(deal_id)` → `str`

Anyone. Once a `LISTED` deal passes its `listing_deadline`, refunds
the full escrow to the employer and closes the deal as `CANCELLED`
(activity action `listing_expired`). The employer can also simply
`cancel_deal` at any time, before or after expiry.

### `accept_deal(deal_id)` / `reject_deal(deal_id)` / `expire_seller_accept(deal_id)` → `str`

Named-provider confirmation for `create_deal` /
`create_milestone_deal` deals, which start in
`PENDING_SELLER_ACCEPT` with `accept_deadline` = creation + 3 days
(`seller_accepted` is `false`, every milestone is `PENDING`, no
deadline runs, and delivery is rejected):

- `accept_deal` — named provider only, at or before
  `accept_deadline`. Sets `seller_accepted`, activates milestone 0
  with delivery deadline now + `delivery_window`, state `OPEN`
  (activity `deal_accepted`).
- `reject_deal` — named provider only, while confirmation is
  pending. Refunds the full escrow to the employer, state
  `CANCELLED` (activity `deal_rejected`). Nothing is recorded in
  the provider's rating: unaccepted work has no result to score.
- `expire_seller_accept` — anyone, once `accept_deadline` has
  passed without confirmation. Same full refund and no scoring
  (activity `seller_accept_expired`); returns the resulting state.
  `claim_timeout(deal_id, milestone_index)` reaches the same
  refund. The employer may also `cancel_deal` at any time while
  confirmation is pending.

### `continue_deal(deal_id)` / `terminate_deal(deal_id)` / `expire_pause(deal_id)` → `str`

Pause after a milestone is **judged at 0 percent** while further
milestones remain: instead of activating the next milestone, the
deal enters `PAUSED` (`paused`, `paused_at`, `pause_deadline` =
pause + 7 days, `paused_after_milestone_index` in the deal JSON;
activity `deal_paused`). The remaining milestones stay `PENDING`
with no clock running, delivery and plain cancellation are
rejected, and the judged milestone settles and scores as usual. A
mutually agreed 0 percent settlement does not pause, and neither
does a judged zero on the last milestone (the deal just closes).

- `continue_deal` — employer only, at or before `pause_deadline`.
  Activates the next milestone with a fresh delivery deadline
  (activity `deal_continued`); time spent paused counts against
  nobody.
- `terminate_deal` — employer only, while paused. Refunds every
  unstarted milestone to the employer (activity `deal_terminated`);
  closed milestones keep their outcome and the remainder records
  nothing further against the provider. The deal closes `SETTLED`.
- `expire_pause` — anyone, once `pause_deadline` has passed: the
  employer neither continued nor terminated, so the remaining escrow
  refunds to the employer (activity `pause_expired`); returns the
  resulting state. `claim_timeout(deal_id, milestone_index)`
  reaches the same refund. Past the pause deadline `continue_deal`
  is rejected.

### `submit_delivery(deal_id, milestone_index, url, note)`

Provider only (the deal must be confirmed — a named provider first
calls `accept_deal`), active milestone in `OPEN`, before its
delivery deadline. `url` must be a public HTTPS page (≤ 500 chars): embedded
credentials, whitespace/control characters, and localhost / private
/ link-local IP literals (including decimal, hex and leading-zero
spellings, and IPv6 loopback/link-local/unique-local forms) are
rejected before any fetch; `note` ≤ 1,000 chars (may be empty).
Validators fetch the page and pin the evidence snapshot (SHA-256 of
normalized text + ≤ 8,000-char excerpt); leader and validator must
agree on both the hash and the excerpt, and an empty render fails
the submission. Milestone moves to `DELIVERED` and the review
deadline is set to now + `review_window`.

Resubmission: while the milestone is `DELIVERED`, the delivery
deadline has not passed, the review window is still open, and
the employer has not disputed, the provider may call
`submit_delivery` again to replace the snapshot (logged as
`delivery_resubmitted`). Changed evidence restarts the review
window; a resubmission carrying the identical evidence bundle
(same evidence hashes — primary and extras in order — and the
same file commitments) does not: `delivered_at` and
`review_deadline` stand, and the activity detail carries
`same_evidence=1`, so re-pinning the same content under a new
note or URL spelling cannot buy a fresh review window. At most
2 resubmissions per delivery round (`resubmit_count`); a
revision opens a new round with a fresh allowance.
`delivery_version` counts every landed submission across
rounds and never resets, same-evidence resubmissions included.
Once disputed, after the delivery deadline, or after the
review deadline (the milestone is then due for release in
full through `claim_timeout`), the snapshot is locked.

### `submit_delivery_with_evidence(deal_id, milestone_index, url, note, extra_urls_json, files_json)`

Same state machine, deadlines and resubmission rules as
`submit_delivery`, with richer pinned evidence:

- `extra_urls_json` — JSON array of up to 4 extra public HTTPS
  pages (docs, repository, demo, report), each validated like the
  primary URL and rejected if it repeats the primary or another
  extra. Every page is fetched and snapshotted in the same
  transaction (extra excerpts cap at 4,000 chars); leader and
  validator must agree on every hash and excerpt, and any page
  rendering no readable text fails the whole submission.
- `files_json` — JSON array of up to 5 file commitments,
  `{"name": ..., "sha256": ...}` (name ≤ 120 chars, no path
  separators and no newline, tab or other control characters;
  hash 64 hex). Each object carries exactly `name` and
  `sha256`: unknown fields and repeated JSON keys are
  rejected. Content is never fetched: the commitment proves
  what the provider named at delivery time, so the employer can
  verify the received file and adjudication can see what was
  promised. Every pinned page's `evidence_hash` is also
  recomputed from its excerpt before storage, so a hash of
  some other text cannot pin an excerpt it does not cover.

Evidence pages whose pinned content duplicates another page in
the same submission (same hash, or one excerpt a prefix of the
other across the 8,000/4,000-char caps) are rejected, so one
page under query variants cannot repeat itself in the judge
prompt. The milestone JSON gains `evidence_items` (every pinned page,
primary first: `url`, `evidence_hash`, `evidence_excerpt`; the flat
`evidence_hash`/`evidence_excerpt` mirror the primary) and
`delivery_files`. Every public view — list and `get_deal` alike —
redacts every item's excerpt and strips signed query strings from
every item URL, exactly like the primary; no view returns them in
full. Adjudication reads all pinned
pages and the commitment list. Empty strings for either JSON
argument mean none.

### `accept_delivery(deal_id, milestone_index, expected_delivery_version)`

Employer only, milestone `DELIVERED` inside the review window — or
`DISPUTED` while the judge window is still open, conceding in full
instead of waiting for a verdict (logged as `dispute_accepted`).
Releases the full milestone amount still in escrow to the
provider (the remainder, after any partial release), records provider
stats, activates the next milestone (if any) with a fresh delivery
deadline. Past the judge deadline only the fallback (or a
mutual settlement) remains.
`expected_delivery_version` must name the delivery the employer read
(`delivery_version` in the deal JSON); a resubmission landing first
reverts the call instead of releasing against an unseen snapshot.

### `release_partial(deal_id, milestone_index, seller_percent, expected_delivery_version)` → `u256`

Employer only, milestone `DELIVERED`, inside the review window.
Pays the undisputed portion of the milestone at once --
`seller_percent` is an integer from **1 to 99** (0 releases
nothing; 100 is `accept_delivery`) -- so work both sides agree
is done is not held hostage to a dispute or revision round
over the rest. **Once per milestone**
(`partial_release_count` in the milestone JSON); the remainder
closes through the ordinary paths (acceptance, revision,
dispute, settlement, review timeout), each acting on the
remainder still in escrow. The review deadline does not move,
so releasing part and then going silent still releases the
remainder in full when the window lapses. A pending settlement
offer lapses with the partial release: it was priced against
the full amount, and accepting it against the remainder would
settle on terms neither side offered. Milestone
`amount_wei` becomes the remainder; `original_amount_wei`
never moves, and `partial_released_wei` /
`partial_release_percent` record what already paid.
Adjudication is told what was released and its verdict share
splits the remainder only; the single recorded result at
close still covers the original amount, with the partial
release counted in the earned total and in
`overall_seller_percent` (the closing decision's share of the
remainder stays in `seller_percent`), so splitting a
milestone cannot mint extra completed results or hide the
part already paid from the rating. One outcome exception: if
the remainder then closes as a timeout, an abandonment or a
recorded cancellation, the reputation inputs read at most
49% from the failure bucket (see `get_seller_stats`) however
large the partial release was — the paid share still stands
in `overall_seller_percent` and the lifetime earned total,
but abandoning or ghosting after a majority release cannot
score as a near-full success. Returns the amount
released in wei; logged as `partial_released` with detail
`seller_percent=<n> amount_wei=<wei>`.
`expected_delivery_version` names the delivery read, as in
`accept_delivery`. A payout push that fails is credited to
the provider's claimable balance instead of reverting (see
`withdraw_payments`).

### `request_revision(deal_id, milestone_index, note, expected_delivery_version)`

Employer only, milestone `DELIVERED`, inside the review window. The
`note` is required (1–1,000 chars) — the provider must be told what
to fix. Sends the delivery back instead of disputing it: the
milestone returns to `OPEN` with a fresh window of
min(`delivery_window`, 14 days), `revision_count` increments
(max 3 per milestone, then the employer must accept or dispute),
the delivery-extension allowance and the per-side
settlement-proposal allowance reset for the new round, and
the request is appended to `revision_history`, which adjudication
reads if the milestone is later disputed. The previous snapshot
stays readable until the provider resubmits, and any pending
settlement offer lapses. Having delivered once, the employer can no
longer cancel this milestone unilaterally — provider agreement via
`request_cancel` is required, and approving that cancellation
records a 0-percent `cancelled` result (see `approve_cancel`).
A revision does **not** move the cancellation halfway point: it
stays anchored to the milestone's first activation
(`first_activated_at`) plus half the original
`delivery_window`, so a late delivery sent back for revision and
then cancelled by agreement still records the past-halfway
result. Logged as `revision_requested`.
`expected_delivery_version` names the delivery read, as in
`accept_delivery`.

### `extend_delivery_deadline(deal_id, milestone_index, extension_seconds)` → `u256`

Employer only, on the active milestone while it is still `OPEN` and
its current delivery deadline has not passed — real work slips,
and without this the only outcome at the deadline is a timeout
refund of every remaining milestone plus a 0-percent record, even
when both sides want the work finished. `extension_seconds` is
at least 3,600 (1 hour). At most **3 extensions per delivery
round**; a revision request opens a new round and resets the
allowance (`delivery_extension_count` /
`delivery_extended_seconds` in the milestone JSON track the
round's usage). The round's total length, measured from when
the round started (`activated_at`), may not pass **twice the
window that round started with**, nor the maximum window for
its kind — **90 days** for a delivery round, **14 days** for a
revision round — **plus an allowance past that maximum: the
smaller of 14 days and a quarter of the round's window**. The
cap is proportional to the original commitment — a 1-hour deal
extends to at most 2 hours in total, a 7-day deal to at most
14 days, a 60-day deal to at most 104 days, a 90-day deal
(which starts at the maximum) to at most 104 days, and a
revision round starting at its 14-day maximum to at most
17.5 days — so the employer alone cannot turn a short deal into
a long lock-up whose only provider exit is a penalized
abandonment, while a round starting at the maximum is not the
one window that cannot be extended at all. A deadline that
already passed cannot be resurrected — `claim_timeout` decides
and records the
result. Extending clears any pending cancel request (the employer
is choosing to carry on) and does **not** move the halfway point
that governs cancellation, which is anchored to the milestone's
first activation: extending late does not hand the employer back a
unilateral cancel. The provider can still deliver at any moment. Rejected while the deal is
`PAUSED` or before the provider has accepted (no delivery clock is
running). Returns the new delivery deadline (unix seconds);
logged as `delivery_deadline_extended` with detail
`extension_seconds=<n> delivery_deadline=<ts>`.

### `extend_review_deadline(deal_id, milestone_index, extension_seconds)` → `u256`

Provider only, on a `DELIVERED` milestone before its current
review deadline passes — the mirror of
`extend_delivery_deadline`: inspection of a large delivery can
take longer than the window chosen at creation, and without
this the employer's only ways to keep the milestone from
releasing in full on silence are to dispute it or send it
back for revision, both of which mark the provider's record
for what is only a slow review. The provider is the party
whose pay waits longer, so the provider grants the extension;
the employer can still accept, revise or dispute at any moment,
and a pending settlement offer stands.
`extension_seconds` is at least 3,600 (1 hour) and at most
30 days per call. At most **3 extensions per delivery
round** (`review_extension_count` / `review_extended_seconds`
in the milestone JSON), and the cumulative extended seconds
may not pass the review window itself — the round at most
doubles — nor what reaches the 30-day maximum plus the
smaller of 14 days and a quarter of the window, so a 1-day
review extends to at most 2 days in total and a 30-day
review by at most 7.5 days. A changed-evidence resubmission
and a revision round start a fresh allowance; a
same-evidence resubmission and a withdrawn dispute keep the
spent one. A passed review deadline cannot be resurrected —
`claim_timeout` releases the milestone in full. Returns the
new review deadline (unix seconds); logged as
`review_deadline_extended`.

### `dispute_delivery(deal_id, milestone_index, reason, expected_delivery_version)`

Employer only, milestone `DELIVERED`, inside the review window.
`reason` is required substantive text (1–1,000 chars): an
empty, whitespace-only or invisible-only reason is rejected,
so the provider and the judge are told what is said to be
missing. The reason is recorded with the dispute, appended
to `dispute_reason_history` (every reason ever filed on the
milestone, a withdrawn dispute's included — see
`withdraw_dispute`), and the
opening counts in the employer's `dispute_initiated_count` (see
`get_buyer_stats`). Milestone moves to `DISPUTED` (`disputed`
set, `dispute_source` is `buyer`, and the sticky
`ever_disputed`, which attributes the dispute to the employer);
the judge deadline is dispute time + 7 days, a fixed judge
window independent of `review_window`. The first 24 hours are
the provider's evidence period: `judge_next_at` is dispute time
+ 24 hours and `judge_delivery` is rejected until then; the
provider's first response keeps a grace after it (see
`respond_to_dispute`) instead of unlocking adjudication
early. Opening the dispute drops any pending settlement
offer and resets the per-side settlement-proposal allowance
for the new round. Judge failures already spent on this
milestone carry over a withdrawn and re-opened dispute (the
per-milestone failure cap is for life; only the
deadline-extension allowance resets), and so does the filed
exchange: the live response/reply and their per-dispute
allowances reset, but `dispute_reason_history` /
`dispute_response_history` / `dispute_reply_history` keep
every earlier filing and new filings append after them, so
re-disputing cannot take a withdrawn admission, claim or
reason back out of adjudication. The dispute exits below
stay available throughout. `expected_delivery_version` names
the delivery read, as in `accept_delivery`.

### `judge_delivery(deal_id, milestone_index)` → `str`

Anyone, with one pause: while a settlement offer is pending
and unexpired, only the employer or the provider may call this — a
third party cannot front-run the parties' negotiation by
forcing a verdict while an offer they may still accept is
live. Once the offer lapses or is revoked, judging is
permissionless again. Valid for a `DISPUTED` milestone inside
its judge window and at or after `judge_next_at` (the evidence
period first, then any failure cooldown). Validators judge the
pinned evidence excerpt against the milestone criteria, which
take priority; the
deal criteria are context only and lose on conflict (both are in
the judge prompt, as escaped data blocks, along with the employer's
`revision_history`, the whole dispute exchange ever filed on
the milestone -- every reason, provider response and employer
reply in filing order per side, across any withdrawn and
re-opened dispute, so a superseded or withdrawn filing still
stands as filed -- and any partial release already
paid, whose verdict share then splits only the remainder
still in escrow). Settlement is by provider share: 0 / 25 / 50 /
75 / 100 percent. A share off that scale is a failed
adjudication, never rounded to the nearest step — rounding
could carry a verdict across the 50-percent successful
threshold or into (or out of) the 0-percent pause, paying an
outcome the judge never returned; it counts, cools down and
exhausts like any other judge failure. A 0 percent verdict
with milestones remaining
pauses the deal for the employer's continue/terminate decision (see
`continue_deal`). If adjudication fails — including a verdict
whose `confidence` is below 40, which is never paid out — the
failure is counted (`judge_failures`, `last_judge_error`), the
milestone stays `DISPUTED`, and the next attempt must wait out
a doubling cooldown — 1 hour, then 2 hours, then 4 hours
(`judge_next_at` is the earliest retry time). At **3 failures
on the milestone** (counted for its whole life, across
withdrawn and re-opened disputes) adjudication is exhausted:
this call is rejected and only the 50/50 fallback through
`claim_timeout` remains, so a verdict cannot be re-rolled
until it favours the caller. Short of the cap, failures never
unlock the fallback early. Past the judge deadline this call
is likewise rejected — only `claim_timeout` remains (see its
forced first attempt). Returns the verdict category
(`delivered` / `partial` / `not_delivered`) or `judge_failed`.

### `respond_to_dispute(deal_id, milestone_index, response)`

Provider only, milestone `DISPUTED`, inside the judge window.
`response` (1–1,000 chars) is stored as `dispute_response` with
`dispute_response_at` (and `dispute_first_response_at` for the
first filing), may be revised while the judge window is open
and the employer has not replied to it, and is included in the
adjudication prompt next to the employer's reason. Every filing
appends to `dispute_response_history`, which is never
cleared: a revision, or a fresh response in a re-opened
dispute, adds to the exchange adjudication reads instead of
erasing the filing it supersedes. The first response keeps a grace before adjudication
can run: the unlock (`judge_next_at`) is the later of the
24-hour evidence period and six hours after that first
response, **capped at dispute time + 30 hours** (and never past
the judge deadline), so answering near the end of the evidence
period is not punished with an immediate verdict, while a late
first response cannot keep pushing adjudication back. A
revision neither moves the unlock nor clears a failure
cooldown, and a first response filed during a longer cooldown
leaves the cooldown standing. Filing and revising together
are capped at 5 per dispute (`dispute_response_count`), so
the response cannot be churned to inflate the activity log.
The flat `dispute_response` and its count clear when the
dispute is withdrawn or a fresh dispute opens (a fresh
allowance for the new dispute); `dispute_response_history`
does not. Logged as
`dispute_responded`.

### `reply_to_dispute_response(deal_id, milestone_index, reply)`

Employer only, milestone `DISPUTED`, inside the judge window,
and only once the provider has filed a response -- the dispute
reason is the employer's opening statement, not something to
keep supplementing. `reply` (1–1,000 chars, substantive text
like the reason and the response) is stored as
`dispute_reply` with `dispute_reply_at` and read by
adjudication next to the reason and the response, so claims
first raised in the provider's rebuttal do not reach the judge
unanswered and the rebuttal is not the last word by
construction. It may be revised while the judge window is
open; filing and revising together are capped at 5 per
dispute (`dispute_reply_count`), mirroring the response cap,
and every filing appends to `dispute_reply_history` on the
same never-cleared, append-only terms as the response.
Replying does **not** move the adjudication unlock
(`judge_next_at`): the evidence period and any first-response
grace already gave both sides their window, and a reply must
not become a way to postpone the verdict. The flat
`dispute_reply` and its count clear, with a fresh allowance,
when the dispute is withdrawn or a fresh dispute opens;
`dispute_reply_history` does not. Logged as
`dispute_replied`.

### `withdraw_dispute(deal_id, milestone_index)`

Employer only, milestone `DISPUTED`, inside the judge window, at most
once per milestone. Retracts the dispute: the milestone returns to
`DELIVERED` with the review time that remained when the dispute
opened (`review_remaining_at_dispute`, restored as
`review_deadline` = now + that remainder, at least one hour and
never more than `review_window`) — the dispute pauses the review
clock rather than resetting it, so withdrawing late in the judge
window cannot manufacture a fresh full review window. The live
dispute reason, response and reply, the judge deadline and
`judge_next_at` are cleared (both exchange allowances reset),
any settlement proposal is dropped, and the per-side
settlement-proposal allowance resets for the restored review
round. The histories do **not** clear:
`dispute_reason_history` / `dispute_response_history` /
`dispute_reply_history` keep every filing ever made on the
milestone, and a re-opened dispute — directly, or after a
revision round and a fresh delivery — appends its filings
after them, so withdrawing cannot erase an admission, a
claim or the dispute reason itself from a later
adjudication; the judge prompt reads the whole exchange.
Judge failures already spent on the milestone stand
(the per-milestone cap is for life). The withdrawal counts in
the employer's `dispute_withdrawn_count`. `ever_disputed` is not
cleared:
the employer did open
a dispute, so the eventual result still counts as disputed
in the provider's stats. The employer can then
accept, request a revision, or dispute again. Logged as
`dispute_withdrawn`.

### `propose_settlement(deal_id, milestone_index, seller_percent)` / `accept_settlement(deal_id, milestone_index, expected_percent, expected_settlement_nonce)` / `revoke_settlement(deal_id, milestone_index)`

Mutual settlement of a `DELIVERED` or `DISPUTED` milestone.
Either side proposes a provider share as any integer percent from
0 to 100 (agreement is not bound to the five-step verdict scale;
values outside 0–100 are rejected); the other side
accepts to settle at that share (outcome `settlement`), a
counter-proposal replaces the pending offer, and the proposer may
revoke it. Settling from `DELIVERED` needs no dispute and records
none (`ever_disputed` stays false unless an earlier dispute was
withdrawn). Mutual settlement outranks the timeout paths:
passing the review deadline (`DELIVERED`) or the judge
deadline (`DISPUTED`) does not close proposing, counter-
proposing, revoking or accepting while the milestone is still
non-terminal, and an accepted offer settles at the agreed
share instead of the full review-timeout release or the 50/50
fallback. Offers expire 3 days after they are made, whenever
that falls relative to either deadline; the proposer cannot
accept their own offer. A resubmission or a revision request
drops a pending offer. Revoking is likewise state-checked:
only the proposer, only on a `DELIVERED` or `DISPUTED`
milestone — past either deadline a live offer can still be
accepted, so it can still be revoked there too. Each side
may propose at most 10 times per round; a revision request, a
newly opened dispute or a withdrawn dispute starts a new round
with a fresh allowance, so offers spent in one state of play
cannot block settling the next. While an offer is pending and
unexpired, only the employer or provider may call `judge_delivery`
or `claim_timeout` on the milestone (see there) — a third
party cannot front-run the negotiation with a verdict, a full
release, the fallback or the forced first adjudication.
Accepting names the exact
offer read — `expected_percent` and `expected_settlement_nonce`
(the milestone's `settlement_nonce`, which changes with every new
proposal) — so a counter-proposal landing first reverts the
acceptance instead of settling on unseen terms. Logged as
`settlement_proposed` / `settlement_accepted` /
`settlement_revoked`.

### `withdraw_payments(payee)` → `u256`

Anyone. Payouts are pushed to the party owed, but a failed
push never blocks settlement or the other party's share: the
amount is credited to that payee's claimable balance instead
(activity `payment_credited`, detail
`payee=<address> amount_wei=<wei>`, deal id set and milestone
index -1), readable through `get_claimable(payee)` and summed
in `get_stats` as `total_claimable_wei`. This call pays the
credit out. Anyone may trigger it -- a keeper or the
counterparty who noticed the `payment_credited` entry --
because the funds can only ever go to the payee they were
credited to; the caller cannot redirect them, and there is
no amount argument to vary. The credit is cleared before the
transfer is emitted, so the same balance cannot be withdrawn
twice; a transfer that fails again restores the credit and
reverts, so the amount is never lost and can be withdrawn
again once the payee can receive. Rejected when the payee
has no claimable balance, and for a malformed or zero
`payee` address. Returns the amount paid in wei; logged as
`payment_withdrawn` (deal id and milestone index both -1,
detail `payee=<address> amount_wei=<wei>`).

### `leave_review(deal_id, milestone_index, text)`

Employer only, and only once the milestone's result is recorded
(`result_recorded` on the milestone view): accepted, judged,
mutually settled, fallback-split, timed out, or closed by a
recorded cancellation or by the provider abandoning that active
milestone. A milestone that recorded nothing — still open or
delivered, refunded by an unrecorded cancellation, or an
unstarted milestone refunded when the provider abandoned a later
stage — cannot be reviewed. `text` is 1–1,000 chars of
substantive text under the same stored-text rules as dispute
reasons, and must land within 90 days of the milestone's
`closed_at` (the boundary instant itself is inside). Exactly
one review per milestone; it is permanent and immutable —
there is no edit or delete — and it carries no star rating and
no score effect: `get_seller_stats` averages, the weighted
average and rating-floor standing never read review text, so
wash reviews cannot farm reputation. The text is stored as
`review_text` with `review_at` on the milestone and indexed
for `get_seller_reviews`. Logged as `review_left` (detail
`outcome=<outcome> overall_seller_percent=<n>`; the text
itself is not duplicated into the log). Interface version 8
adds this method.

### `reply_to_review(deal_id, milestone_index, text)`

Provider only (the assigned provider), once a employer review exists
on the milestone, within 90 days of `review_at` (boundary
included). Exactly one reply, permanent and immutable, same
1–1,000-char substantive-text rules; stored as
`review_reply_text` with `review_reply_at`. Replying does not
reorder the provider's review feed and has no score effect.
Logged as `review_replied` with the same outcome detail.
Interface version 8 adds this method.

### `follow_seller(seller)`

Save a provider as a public bookmark on the caller's own list,
so a employer who found a provider worth hiring again keeps the
shortlist with the account. At most 200 active follows per
address; the provider must be a valid non-zero address other
than the caller and not already followed (checksum casing
names the same provider). Following moves no funds, reserves
no work and never feeds the provider's score, weighted average
or rating-floor standing — `follower_count` in
`get_seller_stats` is a count only, so bookmarks cannot be
farmed into reputation. Each follow/unfollow pair may cycle
at most 20 times, which bounds activity-log churn from one
pair; re-following after an unfollow moves the provider to the
head of the list with a fresh `followed_at`. Logged as
`seller_followed` (deal id and milestone index both -1,
detail `seller=<address>`). Interface version 10 adds this
method; from interface 27 the stored and logged provider is
the canonical lowercase spelling, so a checksum-cased
`Address` string cannot duplicate a follow, inflate
`follower_count`, or strand the unfollow.

### `unfollow_seller(seller)`

Remove a provider the caller currently follows; unfollowing a
provider not on the list is rejected. The pair's cycle count
is retained, so unfollow/re-follow churn stays bounded by
the same 20-cycle cap. Logged as `seller_unfollowed` with
the same deal-less shape. Interface version 10 adds this
method.

### `set_seller_availability(unavailable_until, note)`

Mark the caller away until `unavailable_until` (unix
seconds, at least 1 hour and at most 90 days from now),
with an optional public `note` of at most 280 characters
under the usual stored-text rules -- the vacation mode:
while the mark is live, no new commitment can form with
this provider. Naming them in `create_deal` /
`create_milestone_deal` reverts, as do their own
`accept_deal` (confirming a named deal),
`accept_open_deal`, `place_bid`, and a employer's
`accept_bid` awarding them a job. Deals already accepted
are untouched: delivery, review and dispute clocks keep
running, and a named deal still pending confirmation can
be confirmed once the mark lapses or is cleared, inside
its acceptance window. Calling again revises the return
time and note; an identical repeat is rejected, and set /
revise cap at 20 changes in any rolling 30 days, bounding
activity-log churn. Clearing a standing mark is exempt from
that cap (interface 22) but still records a change instant,
so a fresh mark stays barred until the window rolls. The mark lapses by
itself at the return time. Logged as
`seller_availability_set` (deal id and milestone index
both -1, detail `seller=<address>
unavailable_until=<unix> note_hex=<utf8 hex>` -- the note
rides hex-encoded so indexers replay it unambiguously).
Interface version 15 adds this method.

### `clear_seller_availability()`

Clear the caller's live away mark and become available
at once; clearing with nothing live (never set, already
cleared, or lapsed) is rejected. Logged as
`seller_availability_cleared` with the same deal-less
shape (detail `seller=<address>`). Interface version 15
adds this method.

### `set_buyer_spending_limits(per_deal_max_wei, window_max_wei)`

Cap the caller's own funded spending, card-style:
`per_deal_max_wei` bounds one deal's funded amount (a
budget range counts at its funded top) and
`window_max_wei` bounds gross funded amounts over a
rolling 24-hour window; zero disables that dimension.
Every creation -- named, milestone or open -- refuses past
either cap, naming the cap that binds. The window counts
hourly buckets (a bucket counts until its whole hour has
left the window, so usage can overstate by under an hour
of spend, never understate), recorded whether or not a
cap stands, so a cap set mid-window counts the spend
already inside it; refunds never remove a bucket entry,
so cancelling cannot hand the allowance back for a second
spend. Lowering a cap -- including the first cap ever set
-- takes effect at once; raising one takes effect 24
hours later as a pending pair carrying both requested
values, so the key the cap constrains cannot lift it and
spend in the same session. Naming the standing caps (or
lower) cancels a pending raise; an identical repeat and
repeating the pending pair are rejected, and changes cap
at 20 in any rolling 30 days. Cancelling a pending raise
and entering the emergency freeze are exempt from that cap
(interface 22) but still record a change instant. A cap
below the minimum escrow freezes new deals until a delayed
raise lands -- the emergency stop. Deals already funded are untouched.
Logged as `buyer_spending_limits_set` (deal-less, detail
`buyer=<address> per_deal_max_wei=<wei>
window_max_wei=<wei> pending_effective_at=<unix or 0>`).
Creation entries carry `amount_wei=<funded wei>` in their
detail so indexers replay the window. Interface version
16 adds this method.

### `clear_buyer_spending_limits()`

Remove both spending caps. Clearing is a raise to no cap,
so it takes effect 24 hours later; until then the
standing caps keep refusing. With only a pending raise
standing, clearing cancels that raise at once. Clearing
with nothing standing or pending is rejected. Logged as
`buyer_spending_limits_cleared` with the same deal-less
shape (both caps zero). Interface version 16 adds this
method.

### `set_deal_tags(deal_id, tags_json)`

Classify the caller's own live deal with up to five public
category tags -- the labels a board filters by.
`tags_json` is a JSON list of at most 5 strings, each
2-24 characters of lowercase letters, digits and single
inner hyphens after trimming and lowercasing; the stored
set is sorted, and duplicates after that normalization
are rejected rather than silently deduplicated. An empty
list clears the tags. Only the employer tags, and only before
any milestone has been delivered: once work has been
presented the classification freezes -- setting, changing
and clearing alike (interface 26) -- because price
guidance and recommended-deals history read a completed
deal's tags as the category it was listed under, and a
employer who has seen the delivery must not select the
sample a category's rate is read from; a closed deal's
tags are its final record on the same terms. Repeating
the standing set
is rejected, and changes cap at 20 for the life of the
deal, bounding activity-log churn. Clearing (an empty
list) is exempt from that cap (interface 23): refusing
it would leave a wrong classification standing on a
live deal permanently, and the clear still records a
change past the cap, so re-tagging stays refused and
the exemption cannot cycle. Tags gate nothing and
move no funds -- acceptance, rating floors and judging
never read them. Logged as `deal_tags_set` (detail
`tags=<comma-joined set>`, or `tags=none` when cleared).
Interface version 17 adds this method.

### `save_search(name, query, tag, state, sort, min_amount_wei, max_amount_wei)`

Save a named board search, or revise the standing search
under that name -- the saved-search bookmark a provider who
checks the same kind of work every day keeps. The criteria
are exactly the board's filter set: `query` is the keyword
search (at most 200 characters, whitespace collapsed to
single spaces), `tag` one canonical category label or
empty, `state` a deal state or empty/`ALL` for any,
`sort` a discovery spelling (`newest`, `oldest`,
`amount_desc`, `amount_asc`, `ending_soon`; empty means
`newest`) and the wei bounds an amount range with zero
leaving a bound open. The name is a one-line label of at
most 40 characters. At least one criterion must stand --
a name and a sort order alone would save the whole board.
Saving under a name that already stands (compared
case-insensitively) revises that search in place and
keeps its `created_at`; repeating the standing search
exactly, or saving criteria another of your searches
already carries (the query compares case-insensitively,
as board matching does), is rejected. At most 20 searches
stand per address and changes cap at 60 per rolling
30 days, bounding activity-log churn -- except
deleting, exempt from that cap (interface 23; see
`delete_saved_search`).
Public, like every record here -- never put anything
private in a name or query -- and purely a bookmark:
nothing is reserved and no funds move. Logged as
`search_saved` (deal-less, detail `owner=<address>
name_hex=<hex> query_hex=<hex> tag=<tag|none>
state=<state|any> sort=<sort> min_amount_wei=<wei>
max_amount_wei=<wei>`; name and query hex-encoded so the
detail stays one space-separated record). Interface
version 18 adds this method.

### `delete_saved_search(name)`

Remove one of the caller's saved searches by name,
compared case-insensitively the way `save_search`
revises. Deleting a search that does not stand is
rejected, so the activity log records real changes only.
Deleting is exempt from the rolling change cap
(interface 23): the record is public, so a name or
query the owner wants gone must not stand trapped for
the rest of the month; the deletion still records its
instant, so re-saving stays barred by the spent cap
and save/delete cannot cycle. Logged as
`search_deleted` (deal-less, detail `owner=<address>
name_hex=<hex>`). Interface version 18 adds this method.

### `claim_timeout(deal_id, milestone_index)` → `str`

Anyone. Settles an expired window:

- Milestone `OPEN` past its delivery deadline → that milestone and
  every later milestone refund to the employer, and the missed
  milestone is recorded as a 0-percent `timeout` result in the
  provider's stats (`timeout_count` +1, average pulled down; it
  does **not** count toward `completed`; later pending
  milestones record nothing). If a partial release already
  paid part of it before a revision round, that paid share
  stands in `overall_seller_percent` and the lifetime earned
  total, but the reputation inputs read at most 49% from the
  failure bucket (see `get_seller_stats`).
- Milestone `DELIVERED` past its review deadline → the
  milestone is **released to the provider in full** and the call
  returns `RELEASED` (activity `review_timeout_released`,
  outcome `accepted`, `seller_percent` 100,
  `review_timeout_released` set on the milestone). Silence
  inside the review window is acceptance: the employer had the
  whole window to accept, request a revision or dispute with
  a stated reason, and did none of them, so no dispute opens,
  nothing is adjudicated, and any pending settlement offer
  lapses with the close. `ever_disputed` is untouched — a
  silent employer puts no disputed mark on the provider, so the
  result does not count in the provider's `disputed` total
  (unless the employer had opened and withdrawn an earlier
  dispute on that milestone). The lapse counts in the employer's
  `review_timeout_count`, and the next milestone (if any)
  activates as on any acceptance. The old
  `review_timeout_disputed` activity action no longer occurs.
  While a settlement offer is pending and unexpired only a
  party may claim this release; the parties may instead settle
  by agreement past the deadline (see `propose_settlement`).
- Milestone `DISPUTED` at the judge-failure cap
  (`judge_failures` at 3, counted for the milestone's whole
  life) → adjudication is exhausted and this call settles the
  50/50 fallback (outcome `fallback`) at once, without waiting
  out the judge deadline. A settlement offer that is still
  pending and unexpired pauses third parties, exactly as it
  pauses third-party judging; either party may settle the
  fallback immediately.
- Milestone `DISPUTED` past its judge deadline → if adjudication
  was never attempted (`judge_failures` is 0), this call runs it
  once instead of settling unjudged, returning the verdict
  category or `judge_failed`; a failure extends the judge
  deadline 24 hours past the failure (`judge_deadline_extensions`,
  at most 3 per dispute, counting retries inside an extension)
  so judging can be retried. Otherwise the milestone settles
  50/50 (outcome `fallback`). Short of the failure cap, failed
  adjudications never bring the fallback forward. Past the
  judge deadline plus 3 days the fallback settles directly
  however many attempts were made, so a failure that never
  landed in storage cannot keep the forced attempt (and the
  lock) alive forever. While a settlement offer is pending
  and unexpired only a party may claim here — neither the
  fallback nor the forced first adjudication can be used by a
  third party to front-run a live offer, and the parties may
  settle by agreement past the deadline instead.
- Deal `PENDING_SELLER_ACCEPT` past its `accept_deadline` → full
  refund to the employer, nothing scored (same as
  `expire_seller_accept`).
- Deal `PAUSED` past its `pause_deadline` → remaining escrow
  refunds to the employer (same as `expire_pause`).

Returns the resulting state (`RELEASED` for a review-timeout
release, even when a next milestone activates), the verdict
category, or `judge_failed`.

### `seller_abandon(deal_id)` → `str`

Provider only, on a confirmed deal (`OPEN`, `DELIVERED`, `DISPUTED`
or `PAUSED`). The provider walks away: every milestone that has not
closed — including one waiting for review or disputed, which plain
cancellation cannot touch — refunds to the employer, each marked
outcome `abandoned`, and the active milestone is recorded as a
0-percent abandoned result in the provider's rating
(`abandoned_count`; `disputed` too if the employer ever disputed
it), so
abandoning never scores better than being judged — including
after a partial release paid most of the milestone: the paid
share stands in `overall_seller_percent` and the lifetime
earned total, but the reputation inputs read at most 49%
from the failure bucket (see `get_seller_stats`), so walking
away after a majority release cannot score as a near-full
success or hide behind a saturated success cap. One
exception: if the active milestone is still `OPEN` past its
delivery deadline (a revision round included), the deadline was
already missed, so the refund records exactly what
`claim_timeout` would — the active milestone at 0 percent with
outcome `timeout` (`timeout_count` +1, **not** counted as
completed, no `abandoned_count`) and the unstarted remainder
recording nothing. Abandoning after the deadline cannot wash a
timeout into an abandonment. A delivery submitted in time and
waiting for review or adjudication past the delivery deadline
is not a missed deadline and still records as abandoned.
Closed milestones keep their outcome; abandoning a `PAUSED`
deal refunds the unstarted remainder and records nothing
further. Before confirmation the provider uses `reject_deal`
instead, which records nothing. Returns the resulting state
(activity `seller_abandoned` either way).

### `cancel_deal(deal_id)`

Employer only. Allowed when the deal is `LISTED` (anytime), still
`PENDING_SELLER_ACCEPT` (anytime — the provider has not confirmed
and no clock is running), or assigned and confirmed, still in the
first half of the active milestone's delivery window — the
halfway point is the milestone's first activation
(`first_activated_at`) plus half the original `delivery_window`,
and neither a revision nor an extension moves it — and that
milestone has never been delivered (`delivery_version`
is 0 — after any delivery, including one sent back for revision,
provider agreement is required). Refunds all unreleased milestone
amounts. Blocked while a delivery awaits review or adjudication,
and while `PAUSED` (use `continue_deal` / `terminate_deal`).
Already-released milestones are unaffected.

### `request_cancel(deal_id)` / `approve_cancel(deal_id)` / `withdraw_cancel_request(deal_id)`

Two-step cancellation for assigned deals where unilateral
cancellation is not available: either party calls
`request_cancel`, the other party calls `approve_cancel` to
consent, and only the proposer may withdraw
(`withdraw_cancel_request`); the proposer is served as
`cancel_requested_by` in the deal JSON (and
`cancel_request_proposer` on the milestone). Approving a
provider-filed request is not a employer cancellation in the
employer conduct record; approving a employer-filed one is. A
request expires after 3 days
(`cancel_requested_at` / `cancel_request_expires_at` in the deal
JSON) and never outlives the delivery deadline; either side
may file a fresh one after it lapses. Requests are capped
at 10 **per side per milestone**
(`cancel_request_count` / `seller_cancel_request_count` in
the milestone JSON; the deal-level `cancel_request_count`
is the lifetime total across milestones), so requests spent
on an early milestone — or by the other side — do not block
cancelling a later one. Approval after the request
expires, or after the delivery deadline, is rejected — past
the deadline `claim_timeout` decides and records the timeout
result, so a missed deadline cannot be erased by agreement.
Approval records a 0-percent `cancelled` result for the
provider when it lands past the halfway point — anchored to the
milestone's first activation plus half the original
`delivery_window`, unmoved by any revision round or extension
in between — **or at any point after the milestone was
delivered (`delivery_version` above 0, including a delivery
sent back for revision) or ever disputed by the employer
(`ever_disputed`)**: work was presented or contested, and an
early mutual cancel must not wash that into an all-zero
record. A recorded cancellation is a failure outcome for
reputation: after a majority partial release and a revision
round it still reads at most 49% from the failure bucket
(see `get_seller_stats`), however much was already paid.
Only approval inside the first half of a milestone
never delivered and never disputed records nothing. Same
refund rules as `cancel_deal`; also blocked while a delivery
is pending review/adjudication.

## View methods

### `get_deal(deal_id)` → `str` (JSON)

Full deal record: employer, provider (and whether assigned, plus
`seller_accepted`), title, criteria, state (including
`PENDING_SELLER_ACCEPT` and `PAUSED`), windows, amounts,
`accept_deadline` / `seller_accept_deadline` / `accept_expired`
for named deals awaiting confirmation, the four-part rating floor
(`min_completed` / `min_weighted_avg` / `min_distinct_buyers` /
`min_successful_scored_amount_wei`) for open listings,
`paused` / `paused_at` / `pause_deadline` /
`paused_after_milestone_index` (-1 when not paused) /
`pause_expired`, `listing_deadline` / `listing_expired` for open
listings (deadline 0 for assigned deals), the budget range and
bid book (`budget_min_wei` / `budget_max_wei` /
`is_budget_range` / `bids` / `bid_count` / `active_bid_count`;
zero range and empty book on a fixed-price deal), cancel-request state
(`cancel_requested`, `cancel_requested_by`,
`cancel_requested_at`, `cancel_request_expires_at`, and the
lifetime `cancel_request_count` across milestones), and
per-milestone detail — state, deadlines, `activated_at` (start
of the current delivery round; a revision restarts it) and
`first_activated_at` (when the milestone first activated; never
moved, and the anchor of the cancellation halfway point), the
delivery URL stripped to its origin (see the
redaction note under `get_deals`) and note,
`delivery_version` / `resubmit_count`,
`delivery_extension_count` / `delivery_extended_seconds`
(employer-granted extensions used this round, against the cap of
3, and their total seconds; both reset when a revision opens a
new round), `review_extension_count` /
`review_extended_seconds` (the provider-granted mirror),
evidence hash and an emptied
`evidence_excerpt` (redacted in every view; the hash stays),
dispute reason, `disputed` / `ever_disputed`, `dispute_source`
(`buyer` while a employer-opened dispute is live, empty otherwise),
the dispute exchange (`dispute_response` /
`dispute_response_at` / `dispute_first_response_at` /
`dispute_response_count` and the employer's `dispute_reply` /
`dispute_reply_at` / `dispute_reply_count` for the live
dispute, plus the append-only `dispute_reason_history` /
`dispute_response_history` / `dispute_reply_history` —
every filing ever made on the milestone, oldest first,
across withdrawn and re-opened disputes, each entry
`{count, text, filed_at}` with `count` rising for the
milestone's whole life), the partial-release
fields (`amount_wei` is the escrow still at stake;
`original_amount_wei` the whole milestone, never moving;
`partial_released_wei` / `partial_release_percent` /
`partial_release_count` what the one partial release paid, and
`overall_seller_percent` the closed milestone's share of the
original amount, partial release included),
`revision_history`,
verdict share/reason, judge failure count (the milestone's
lifetime total, against the cap of 3), `judge_next_at` and
`judge_deadline_extensions`, `review_timeout_released` (set
when the milestone closed by a lapsed review window releasing
in full), any pending settlement proposal
(with the per-round `settlement_proposals_by_buyer` /
`settlement_proposals_by_seller` counts), the milestone's own per-side
`cancel_request_count` / `seller_cancel_request_count`
(against the per-side cap of 10) and
`cancel_request_proposer`, the settlement third-party pause
accounting (`settlement_pause_used_seconds` /
`settlement_pause_live_since`), and
the closing `outcome` (`accepted` / `judged` / `settlement` /
`fallback` / `timeout` / `abandoned` / `cancelled`),
`result_recorded` (whether that close booked a provider result --
the review eligibility flag), and the written review fields
`review_text` / `review_at` / `review_reply_text` /
`review_reply_at` (empty / 0 until filed), and
`delivery_history` — every landed submission, oldest first
(version, submission time, delivery round, resubmission /
same-evidence flags, delivery URL origin, note, primary
evidence hash, every pinned page's origin and hash, and the
file commitments; origins and hashes only, never a full URL
or an excerpt).

### `get_deal_template(deal_id)` → `str` (JSON)

The reusable creation terms of one deal, for a repeat deal or
a re-posted listing: exactly the inputs the source deal was
funded with, with state, delivery evidence, dispute filings
and verdicts stripped, so how the source deal went cannot
leak into the next one's terms.

```json
{"source_deal_id": 7, "kind": "assigned", "title": "...",
 "criteria": "...", "seller": "0x...", "seller_assigned": true,
 "total_amount_wei": "...", "delivery_window_seconds": 604800,
 "review_window_seconds": 259200, "listing_window_seconds": 0,
 "min_completed": 0, "min_weighted_avg": 0,
 "min_distinct_buyers": 0,
 "min_successful_scored_amount_wei": "0",
 "budget_min_wei": "0", "budget_max_wei": "0",
 "milestones": [{"index": 0, "title": "...", "criteria": "...",
   "amount_wei": "..."}]}
```

Milestone amounts are the ORIGINAL amounts — a partial
release shrinks a milestone's live remainder, never its
template amount — and always add up to `total_amount_wei`.
`kind` names how the source deal started (`open` when it
carried a listing deadline, else `assigned`); `seller` /
`seller_assigned` name who ended up assigned, so a rehire can
prefill that provider while a re-post lists open with the same
listing window and rating floor (`min_completed`,
`min_weighted_avg`, `min_distinct_buyers`,
`min_successful_scored_amount_wei`). A source that listed at
a budget range carries it as `budget_min_wei` /
`budget_max_wei` (zero otherwise) while the milestone split
still adds up to the agreed price, so a re-post funds the
maximum again and rescales the split back up, and a rehire
keeps the agreed price with no range. A missing deal is
rejected like `get_deal`. Interface version 7 adds this
view; the web app, backend and SDK derive the identical
terms from the deal view, so reuse also works against
deployments that predate it.

### `get_delivery_history(deal_id, milestone_index)` → `str` (JSON)

Every landed delivery version of one milestone, oldest
first — the submission record behind the standing snapshot,
so a version a resubmission or a revision round replaced
stays provable after the milestone's flat delivery fields
have moved on:

```json
{"deal_id": 7, "milestone_index": 0, "delivery_version": 2,
 "total": 2, "complete": true,
 "versions": [{"version": 1, "submitted_at": 1700000000,
   "round": 1, "resubmission": false, "same_evidence": false,
   "delivery_url_origin": "https://example.com",
   "delivery_note": "...", "evidence_hash": "...",
   "evidence_pages": [{"url_origin": "https://example.com",
     "evidence_hash": "..."}],
   "delivery_files": [{"name": "build.zip", "sha256": "..."}]}]}
```

`round` counts delivery rounds from 1 (a revision opens the
next); `resubmission` marks a version that replaced the
standing snapshot inside its round, and `same_evidence` one
whose evidence bundle matched the version it replaced (its
`submitted_at` is its own landing time even though the
review clock stood). Origins and hashes only — no full URL
and no excerpt is ever recorded, on the same redaction terms
as every public view. `complete` is always true here and
`total` equals `delivery_version`: every counted submission
is in the list, and a failed submission counts as neither.
The list is bounded by the submission caps (at most three
versions in each of at most four rounds). An unknown deal or
milestone index is rejected like `get_deal`. Interface
version 9 adds this view and the `delivery_history`
milestone field; the web app, backend and SDK derive the
identical rows from the deal view, naming only the standing
version (`complete: false`, a `current_only` entry) against
deployments that predate it.

### `get_deal_activity(deal_id, offset, limit)` → `str` (JSON)

One deal's audit trail, oldest entry first — every activity
entry naming the deal, in landing order, paginated off a
maintained per-deal index (`limit` capped at 100 like the
other list views; `offset` counts from the oldest entry):

```json
{"deal_id": 7, "total": 3, "offset": 0, "limit": 50,
 "complete": true,
 "entries": [{"seq": 12, "ts": 1700000000, "deal_id": 7,
   "milestone_index": -1, "action": "deal_created",
   "actor": "0x...", "detail": "milestones=1"}]}
```

`total` counts the deal's whole trail (the `activity_count`
the deal views carry), so paging until `offset` plus the
entries served reaches `total` is provably the complete
record — the export form of the newest-first global feed.
Entries are the log's own shape; the `detail` is what the
log already records publicly (a delivery URL's origin,
never a full signed URL or an excerpt). Deal-less entries
(a claimable withdrawal, a follow) belong to no trail; a
credited payout (`payment_credited`) names its deal and
rides in that trail. An unknown deal id is rejected like
`get_deal`. Interface version 11 adds this view and
`activity_count`; the web app, backend and SDK derive the
identical trail from the activity log against deployments
that predate it, flagging coverage they could not prove
`complete: false`.

### `get_deals(offset, limit)` → `str` (JSON)

Paginated list of deals, newest first. `limit` is capped at 100.
Every deal view is an evidence-redacted read: each milestone's
`delivery_url` (and the deal-level mirror) is stripped to its
origin — path, query string and fragment gone — and
`evidence_excerpt` is emptied, while
`evidence_hash` stays — signed URLs and pinned page text are not
readable through the permissionless views, in bulk or one
sequential `get_deal` id at a time. Field names and types are
unchanged. The same redaction applies to `get_deal`,
`get_open_deals`, `get_deals_by_user`, and their `_page` forms;
adjudication alone reads the stored snapshot, and the parties
exchange the full delivery link out of band.

### `get_open_deals(limit)` → `str` (JSON)

Currently `LISTED` deals (the open board), newest first, capped at
100, with the evidence redaction above. Listings past their `listing_deadline` are skipped — they can
no longer be accepted, only cancelled or expiry-refunded. Served
from a maintained index, not a scan of all deals.

### `get_deals_by_user(address, limit)` → `str` (JSON)

Deals where `address` is employer or provider, newest first, capped at
100, with the evidence redaction above. Served from
per-party indexes.

### `get_open_deals_page(offset, limit)` → `str` (JSON)

Paginated open board: skip `offset` live listings, then take up to
`limit` (capped at 100), newest first, with the list-view evidence
redaction above. Listings past their `listing_deadline` are skipped
and never count toward the offset, so pages tile the visible board
exactly — the same set `get_open_deals` returns. The web app's board
itself pages `get_deals` (every state, for its state filter); this
view is for clients that only want live listings.

### `get_deals_by_user_page(address, offset, limit)` → `str` (JSON)

Paginated per-user history: skip `offset` deals, then take up to
`limit` (capped at 100), newest first, with the list-view evidence
redaction above. Pages tile the same merged newest-first order
`get_deals_by_user` returns, so a client can load older deals
without re-reading the head of the list. The web app's My Deals
pages this view 50 at a time and falls back to
`get_deals_by_user(address, 50)` on deployments that predate it.

### `get_deal_tags(deal_id)` → `str` (JSON)

```json
{"deal_id": 7, "state": "LISTED",
 "tags": ["governance", "research"], "tag_count": 2,
 "updated_at": 1700000000, "changes": 1}
```

One deal's standing category tags. An untagged deal reads
as an empty list with zeroed counters rather than
reverting, so a client can ask any deal; an unknown deal
id is rejected, as on `get_deal`. The same `tags` /
`tag_count` ride in every deal view, and the repeat
template carries the set so a re-posted listing keeps its
classification (the employer re-applies it with
`set_deal_tags` on the new deal). Interface version 17
adds this view; the web app, backend and SDK derive the
identical set from the deal view, so it reads untagged --
never wrong -- against deployments that predate it.

### `get_saved_searches(address, offset, limit)` → `str` (JSON)

```json
{"owner": "0x1111...", "total": 1, "offset": 0, "limit": 50,
 "searches": [{"name": "Logo work", "query": "logo",
   "tag": "web-design", "state": "LISTED",
   "sort": "amount_desc", "min_amount_wei": "0",
   "max_amount_wei": "5000000000000000000",
   "created_at": 1700000000, "updated_at": 1700003600}]}
```

One address's saved searches, newest-updated first, paged
with `offset`/`limit` like the other list views; `total`
counts every standing search (at most 20). Empty tag or
state means any, a zero wei bound is open. The zero
address is tolerated like the other per-user views and
simply has none. Interface version 18 adds this view; the
backend and SDK replay the identical list from the
`search_saved` / `search_deleted` activity (adding each
row's ready-made `api_path`), so it reads empty -- never
wrong -- against deployments that predate it.

### `get_price_guidance(tag)` → `str` (JSON)

```json
{"tag": "logo", "scanned_deals": 500, "scan_limit": 500,
 "sample_count": 12, "distinct_buyers": 7,
 "distinct_sellers": 9,
 "min_amount_wei": "100000000000000000",
 "p25_amount_wei": "200000000000000000",
 "median_amount_wei": "300000000000000000",
 "p75_amount_wei": "400000000000000000",
 "max_amount_wei": "900000000000000000",
 "enough_data": true,
 "suggested_amount_wei": "300000000000000000",
 "suggested_min_wei": "200000000000000000",
 "suggested_max_wei": "400000000000000000"}
```

The typical rate for one category: `tag` is one
canonical category label, or empty for the whole board
(a malformed tag reverts). The sample is the agreed
amount -- the winning price on a budget-range deal --
of every deal among the newest 500 that ran to a
successful completion (every milestone accepted, judged
or settled at an overall provider share of at least half)
and carries the tag when one is named. A deal that
merely reads SETTLED -- a 0-percent settlement, the
50/50 fallback, a partly-paid deal whose remainder
refunded -- never enters on state alone. Cancelled
deals never enter: their
price was never tested. Live listings never enter
either: an asking price is not a market rate, and
counting one would let a employer move the guidance by
posting. A self-deal contributes nothing, one employer
contributes at most three samples and one provider at
most three, their newest, so neither a wash pair nor
one provider fronted by several employer addresses can
paint a category's rate alone -- the distinct-employer
floor counts addresses, not people.
Quartiles are nearest-rank over the sorted sample; the
median averages the two middle amounts on an even
sample. The raw statistics stand whenever the sample
is non-empty (zeroed when it is empty), but
`enough_data` and the suggested fields -- the median,
inside the interquartile range -- only stand once the
sample reaches five from at least three employers.
Guidance gates nothing: any amount at or above the
minimum escrow funds. Interface version 19 adds this
view, version 21 tightens its sample to successful
completions only and version 23 caps one provider's
samples at three; the backend, SDK and web app derive
the identical guidance from the
mirrored / paged deal views, so it answers -- never
wrong -- against deployments that predate it (their
deals carry no tags, so a tag sample reads empty
there).

### `get_recommended_deals(address, offset, limit)` → `str` (JSON)

```json
{"address": "0x2222222222222222222222222222222222222222",
 "scanned_deals": 500, "scan_limit": 500,
 "history_deals": 12, "interest_deals": 3,
 "personalized": true, "total": 27, "offset": 0,
 "limit": 50,
 "recommendations": [
   {"deal_id": 481, "title": "Logo refresh",
    "buyer": "0x1111111111111111111111111111111111111111",
    "amount_wei": "300000000000000000",
    "budget_min_wei": "0", "budget_max_wei": "0",
    "is_budget_range": false, "tags": ["logo"],
    "matched_tags": ["logo"], "score": 82,
    "reasons": ["tag_match", "repeat_buyer",
      "amount_fit", "fresh", "low_competition",
      "long_runway"],
    "buyer_repeat_deals": 2, "active_bid_count": 0,
    "created_at": 1800000000,
    "listing_deadline": 1802592000}]}
```

The ranked shortlist for one provider address: every
LISTED deal among the newest 500 that the address
could still take or bid on -- not its own listing, not
past its listing deadline, and not a budget-range
listing it already holds an active bid on -- scored
out of 100, best first (ties: newer listing first,
then higher deal id). `total` counts every eligible
listing in the window, so offset / limit pages tile
the ranking exactly; `limit` clamps to 100 like every
list view. Personal points (55): category tags the
address successfully completed work under or bid on
(up to 30, five per counted history deal per matched
tag, at most three counted per tag), a employer it has
already successfully completed deals for (8 / 12 / 15 for one /
two / three-or-more), and an amount within
half-to-double its median successfully completed
amount (10, or 5 within a quarter-to-quadruple; a budget
listing's whole range is read against the band from
interface 27, so a range overlapping it fits at a
biddable price).
History is the address's successfully completed deals
as provider in the window (every milestone accepted,
judged or settled at an overall share of at least half,
so a 0-percent settlement or a fallback earns no
history), one
employer contributing at most three counted completions
(their newest) to the tag and amount signals, plus the
tags of deals it has bid on -- a withdrawn bid counts
as no interest, a employer-rejected bid still counts (and
its listing ranks for that provider again, since they may
re-bid), and a successfully completed deal is
not counted again as bid interest whether the per-employer
cap counted it or left it out (interfaces 23, 24, 25), so
winning a bid does not weigh one deal's tags twice and
the cap cannot be bypassed through the interest side
(`history_deals` /
`interest_deals` count the two; `personalized` is
either standing). Generic points (45): listing
freshness (15 down to 0 over 30 days), low active-bid
competition (15 at no bids, down to 0 at ten or more)
and listing runway (15 at a week or more left, down
to 3 inside half a day; no deadline, or no readable
clock, reads neutral). Each row names the reasons
that earned points, in the fixed order shown above.
The zero address is tolerated and ranks generically;
a malformed address reverts. Ranking gates nothing
and moves no funds: a rating floor on a listing still
decides who may take it, recommended or not.
Interface version 20 adds this view, version 21
tightens its history to successful completions only,
version 23 counts a won bid's tags once, version 24
reads a withdrawn bid as no interest with no
history-cap bypass through interest and version 25
reads a employer-rejected bid as interest that ranks
again; the
backend, SDK and web app derive the identical ranking
from the mirrored / paged deal
views, so it answers -- never wrong -- against
deployments that predate it (their deals carry no tags,
so the tag signal simply reads empty there).

### `get_bids(deal_id, offset, limit)` → `str` (JSON)

One listing's bid book (interface 13), placement order:
`{deal_id, state, budget_min_wei, budget_max_wei,
is_budget_range, budget_excess_refunded_wei, total,
active_count, offset, limit, bids}`,
each bid `{seller, amount_wei, note, status, placed_at,
updated_at, revisions}` with status `active` / `withdrawn` /
`rejected` / `accepted` / `not_selected` / `listing_closed`
(the closure instant in `updated_at` from interface 27).
`budget_excess_refunded_wei` names the funded range top
minus the winning price refunded at bid acceptance
(interface 27; `amount_wei` plus it is what was escrowed,
zero while listed). A fixed-price
deal returns an empty book and a zero range rather than
reverting; an unknown `deal_id` reverts. The same book rides in
the deal JSON.

### `get_deadline_reminders(address, horizon_seconds, offset, limit)` → `str` (JSON)

One party's live deadlines, soonest first — the schedule a
reminder is set from, naming each deadline before it lapses
rather than after (interface 12). Before a deadline lapses
only the party who must act on it carries the row, each
row's `actor` that address; once a delivery, review,
provider-confirmation or pause deadline has lapsed, the row
also stands on the counterparty's schedule naming
`claim_timeout` (interface 25):

```json
{"address": "0x...", "now": 1700000000,
 "horizon_seconds": 2592000, "total": 1, "offset": 0,
 "limit": 50,
 "reminders": [{"deal_id": 7, "deal_title": "...",
   "milestone_index": 0, "milestone_title": "...",
   "kind": "delivery_due", "role": "seller",
   "actor": "0x...", "counterparty": "0x...",
   "action": "submit_delivery", "deadline": 1700604800,
   "seconds_remaining": 604800, "overdue": false,
   "urgency": "within_7d",
   "remind_at": [1700000000, 1700518400, 1700601200],
   "next_remind_at": 1700518400,
   "amount_wei": "10000000000000000",
   "deal_state": "OPEN", "milestone_state": "OPEN"}]}
```

`horizon_seconds` 0 means 30 days and is capped at 90;
`limit` is capped at 100 like the other list views. Kinds:
`listing_expiry` (employer, `cancel_deal`),
`seller_accept_due` (provider, `accept_deal`), `pause_expiry`
(employer, `continue_deal`), `delivery_due` (provider,
`submit_delivery`), `review_due` (employer, `accept_delivery`),
`dispute_response_due` (provider, `respond_to_dispute`, the
`judge_next_at` instant, switching to the judge deadline
once that instant has passed, interface 26),
`dispute_reply_due` (employer, `reply_to_dispute_response`,
the judge deadline, once the provider has responded and no
reply stands, interface 26), `judge_due` (either party,
`judge_delivery`), `cancel_request_expiry` and
`settlement_offer_expiry` (the party who did not propose,
`approve_cancel` / `accept_settlement`), `review_write_due`
(employer, `leave_review`) and `review_reply_due` (provider,
`reply_to_review`), the review windows closing 90 days after
the recorded result / the review. Deal-level deadlines carry
`milestone_index` -1. `remind_at` is the deadline minus 7
days, 1 day and 1 hour (instants at or before the epoch
dropped); `next_remind_at` is the first of those still ahead,
`now` when all three have passed but the deadline has not,
and 0 once it has. `urgency` is `overdue`, `within_1h`,
`within_24h`, `within_7d` or `scheduled`. A lapsed deadline
that is still actionable (delivery, review, judging, provider
confirmation, pause) stays, flagged `overdue`, naming
`claim_timeout` -- the call that can still land -- rather
than the pre-deadline action that would now only revert
(interface 22; a listing expiry keeps `cancel_deal`, and a
judge row at the failure cap names `claim_timeout` against
the instant that claim becomes available -- the last
failure, or `judge_next_at` when the cap was spent in an
earlier withdrawn dispute (interface 27) -- even
before its deadline); an expired offer or review window
drops out, since acting on it would only revert. The zero address
reads an empty schedule. The backend, SDK/CLI and web app
derive the identical rows from the deal views, so the
schedule also reads against deployments that predate this
view, and render it as an iCalendar file whose alarms fire
at the three lead times.

### `get_seller_reviews(address, offset, limit)` → `str` (JSON)

The written employer reviews of one provider, newest first, served
from a maintained per-provider index (paging walks only the
entries it returns; `limit` is capped at 100). Each row
carries the deal and milestone titles, the employer, the recorded
`outcome` and `overall_seller_percent` the text sits beside,
the milestone's `original_amount_wei`, `closed_at`, and the
review and reply text with their timestamps:

```json
{"seller": "0x...", "total": 1, "offset": 0, "limit": 50,
 "reviews": [{"deal_id": 7, "deal_title": "...",
   "milestone_index": 0, "milestone_title": "...",
   "buyer": "0x...", "seller": "0x...", "outcome": "accepted",
   "overall_seller_percent": 100,
   "original_amount_wei": "...", "closed_at": 1700000000,
   "review_text": "...", "review_at": 1700086400,
   "review_reply_text": "", "review_reply_at": 0}]}
```

An address with no reviews (the zero address included) reads
an empty page with `total` 0; a malformed address is rejected,
as on `get_seller_stats`. Interface version 8 adds this view;
the web app, backend and SDK derive the identical feed from
the deal views, so profiles stay readable against deployments
that predate it.

### `get_seller_stats(address)` → `str` (JSON)

```json
{"seller": "0x...", "completed": 3, "recorded_count": 3, "successful_count": 2, "successful_distinct_buyers": 2, "successful_scored_amount_wei": "...", "disputed": 1, "total_seller_percent": 200, "avg_seller_percent": 66, "weighted_avg_seller_percent": 90, "distinct_buyers": 2, "scored_amount_wei": "...", "earned_wei": "...", "weighted_scored_amount_wei": "...", "weighted_earned_wei": "...", "accepted_count": 1, "judged_count": 1, "settlement_count": 0, "fallback_count": 0, "timeout_count": 1, "abandoned_count": 0, "cancelled_count": 0, "review_count": 0, "follower_count": 0, "available": true, "unavailable_until": 0, "availability_note": ""}
```

`completed` counts closed milestones for this provider — accepted,
adjudicated, mutually settled, fallback-split, one 0-percent
result per abandoned active milestone and per recorded mutual
cancellation (approved past halfway, or after the milestone
was delivered or ever disputed; a missed delivery deadline
records a 0-percent result in `recorded_count` but is not a
completion, and employer cancellations record nothing) —
`disputed` those
the employer disputed, including disputes the employer later withdrew
(a lapsed review window releases in full and opens no dispute,
so a silent employer marks nothing against the provider), `avg_seller_percent` the plain mean
reputation share across all of those results
(`total_seller_percent` over `recorded_count`), and
`weighted_avg_seller_percent` the amount-weighted reputation
share (`weighted_earned_wei` over
`weighted_scored_amount_wei`: each employer's scored value from
results at a reputation share of at least 50% counts toward
the weighted average only up to 10 GEN, with the earned share
scaled in proportion when a result is partly counted, so one
outsized wash deal cannot drown the rest of the record, while
results below a 50% share count toward a separate failure cap
of 50 GEN of counted scored value per employer (earned scaled in
proportion when a result is only partly counted) and do not
consume the success cap, so a saturated success cap cannot
hide a later failure, and one outsized failure cannot zero a
broad record in a single step). The reputation share follows
the outcome: a timeout, an abandonment or a recorded
cancellation contributes at most 49% to both averages and
always feeds the failure cap, even when a partial release
already paid most of the milestone before the remainder
closed that way — `overall_seller_percent` on the milestone
and the lifetime `earned_wei` still state what was actually
paid, so a majority release followed by walking away reads
as paid in the money record and as a failure in the rating,
never as a near-full success. Judged, settled, accepted and
50/50-fallback results are not capped this way,
`distinct_buyers` how many
different employers those results came from, and
`accepted_count` / `judged_count` / `settlement_count` /
`fallback_count` / `timeout_count` / `abandoned_count` /
`cancelled_count` how each result was reached — fallback, timeout,
abandoned and recorded cancellations are never folded into
verdicts. `recorded_count` is every recorded result (the plain
average's denominator); `successful_count`,
`successful_distinct_buyers` and `successful_scored_amount_wei`
cover only successful-class results — accepted, or
judged/settled at a provider share of at least 50%, with one
employer contributing at most 3 successful results to the count
and, independently of the count cap, at most 10 GEN of counted
earned value accumulated over all of that employer's successful
results — and are what a listing's rating floor measures.
Low-share and over-cap repeat
results still count toward `completed`, `recorded_count` and
the lifetime totals: `earned_wei` is lifetime wei received and
`scored_amount_wei` the lifetime sum of scored milestone
amounts, neither capped; only the counted reputation inputs
(`weighted_*` and `successful_scored_amount_wei`) are. Addresses are canonicalized to
lowercase everywhere (creation, acceptance, stats keys and view
output), so checksum casing never splits an identity; clients
should still compare addresses case-insensitively.
`review_count` is how many written employer reviews the provider
has received (see `get_seller_reviews`); it is a count only --
review text never feeds any average or floor above.
`follower_count` is how many addresses currently follow the
provider as a saved bookmark (see `follow_seller`); likewise a
count only, never an input to any average or floor.
`available` / `unavailable_until` / `availability_note`
carry the provider's live away mark (see
`set_seller_availability`); a lapsed or cleared mark reads
available with the other two zeroed. Deal views carry the
same state as `seller_available` /
`seller_unavailable_until` / `seller_availability_note`
(an unassigned listing reads available, 0, empty).

### `get_following(address, offset, limit)` → `str` (JSON)

The providers one address follows, newest first (`limit`
capped at 100; at most 200 active follows exist):

```json
{"follower": "0x...", "total": 1, "offset": 0, "limit": 50,
 "following": [{"seller": "0x...", "followed_at": 1700000000}]}
```

An address that follows nobody (the zero address included)
reads an empty page with `total` 0; a malformed address is
rejected, as on `get_seller_stats`. Interface version 10
adds this view; the web app, backend and SDK derive the
identical list from the activity log, so it reads empty —
never wrong — against deployments that predate it.

### `get_seller_availability(address)` → `str` (JSON)

```json
{"seller": "0x...", "available": false, "unavailable": true,
 "unavailable_until": 1700604800, "note": "Away until Monday.",
 "set_at": 1700000000, "seconds_remaining": 604800}
```

One provider's away state. A lapsed, cleared or never-set
mark -- and the zero address -- reads `available` true
with `unavailable_until`, `note`, `set_at` and
`seconds_remaining` zeroed; a malformed address is
rejected, as on `get_seller_stats`. Interface version 15
adds this view; the web app, backend and SDK replay the
identical state from the activity log, so it reads
available -- never wrong -- against deployments that
predate it.

### `is_following(follower, seller)` → `u256`

`1` when `follower` currently follows `seller`, else `0`
(the zero address on either side reads `0`; a malformed
address is rejected). Interface version 10 adds this view.

### `get_buyer_stats(address)` → `str` (JSON)

```json
{"buyer": "0x...", "cancellation_count": 1, "review_timeout_count": 2, "dispute_initiated_count": 3, "dispute_lost_count": 1, "dispute_withdrawn_count": 1, "spending_limited": true, "spending_per_deal_max_wei": "...", "spending_window_max_wei": "...", "spending_window_used_wei": "...", "spending_window_remaining_wei": "...", "spending_pending_effective_at": 0}
```

The employer's conduct counters, so providers can judge who they are
dealing with before accepting work. An address with no recorded
conduct (the zero address included) reads all zeros; a malformed
address is rejected, as on `get_seller_stats`.
The `spending_*` fields carry the employer's standing spending
caps and rolling-window usage (see
`set_buyer_spending_limits`); `spending_window_remaining_wei`
is null while the window dimension is uncapped.

### `get_buyer_spending_limits(address)` → `str` (JSON)

```json
{"buyer": "0x...", "limited": true, "per_deal_max_wei": "...",
 "window_max_wei": "...", "window_seconds": 86400,
 "window_used_wei": "...", "window_remaining_wei": "...",
 "pending_per_deal_max_wei": null,
 "pending_window_max_wei": null,
 "pending_effective_at": 0, "set_at": 1700000000}
```

One employer's standing caps and window usage. A zero cap is
no cap on that dimension; the remaining allowance and the
pending pair are null when they do not apply; an unknown
employer -- and the zero address -- reads uncapped with the
usage their funded deals already made; a malformed address
is rejected, as on `get_seller_stats`. Interface version
16 adds this view; the web app, backend and SDK replay the
identical state from the activity log, so it reads
uncapped -- never wrong -- against deployments that
predate it.

- `cancellation_count` — deals the employer ended by their own
  choice: a direct `cancel_deal`, a provider-approved
  `approve_cancel`, or terminating a paused deal. Listing,
  provider-accept and pause expiries, provider rejections and
  abandonments, and delivery timeouts are not employer
  cancellations and do not count.
- `review_timeout_count` — milestones released to the provider in
  full because the review window lapsed in silence.
- `dispute_initiated_count` — disputes the employer opened; a
  dispute withdrawn and re-opened counts again.
- `dispute_lost_count` — employer-opened disputes that ended
  against the employer: adjudicated at a provider share of at least
  50%, conceded in full by `accept_delivery` from
  `DISPUTED`, or settled at 100% from `DISPUTED` (interface
  25). Settlements below 100%, the 50/50 fallback and a
  withdrawal are neither wins nor losses.
- `dispute_withdrawn_count` — disputes the employer withdrew.

### `get_user_statement(address, offset, limit)` → `str` (JSON)

The per-address milestone ledger behind statement exports:
one row per milestone of every deal where the address is
employer or assigned provider, newest deal first, milestones in
index order within a deal. Rows page with `offset`/`limit`
(limit capped at 100 like the other list views); `totals`
always cover the whole history, split by role, so one page
still states the full position.

```json
{"address": "0x...", "total_rows": 2, "offset": 0, "limit": 100,
 "rows": [{"deal_id": 3, "deal_title": "...", "milestone_index": 0,
   "milestone_title": "...", "role": "buyer",
   "counterparty": "0x...", "deal_state": "SETTLED",
   "milestone_state": "SETTLED", "outcome": "settlement",
   "original_amount_wei": "...", "partial_released_wei": "...",
   "paid_to_seller_wei": "...", "refunded_to_buyer_wei": "...",
   "locked_wei": "0", "overall_seller_percent": 70,
   "created_at": 1700000000, "closed_at": 1700100000}],
 "totals": {"buyer": {"milestone_count": 2, "closed_count": 1,
   "original_amount_wei": "...", "paid_to_seller_wei": "...",
   "refunded_to_buyer_wei": "...", "locked_wei": "...",
   "budget_excess_refunded_wei": "..."},
  "seller": {"milestone_count": 0, "closed_count": 0,
   "original_amount_wei": "0", "paid_to_seller_wei": "0",
   "refunded_to_buyer_wei": "0", "locked_wei": "0",
   "budget_excess_refunded_wei": "0"}}}
```

The three money columns always add up to
`original_amount_wei`: a partial release counts in
`paid_to_seller_wei` from the moment it lands, a closed
milestone's remainder splits at its closing percent (a
cancelled remainder refunds in full), and an open
milestone's remainder is `locked_wei`. A budget-range
deal's rows split the winning price, so the employer totals
also carry `budget_excess_refunded_wei` -- the funded
range top above that price, refunded at bid acceptance
(interface 27) -- and original plus excess is what was
escrowed; the provider bucket stays zero. A listed deal counts
for its employer (funds locked, counterparty the zero address)
but not for the unassigned provider placeholder; the zero
address itself reads an empty statement, and a malformed
address is rejected. Interface version 6 adds this view;
the web app, backend and SDK exports derive the same rows
from `get_deals_by_user_page`, so they also work against
deployments that predate it.

### `get_stats()` → `str` (JSON)

Global counters from stored state (no scan): `deal_count`,
`total_locked_wei`, `total_released_wei` (everything that left
escrow, refunds included), `total_paid_to_sellers_wei` and
`total_refunded_to_buyers_wei` (the two halves of that total),
`total_claimable_wei` (credited by a failed payout push and
not yet withdrawn: already out of `total_locked_wei`, not yet
in the payee's hands, so it reads neither as escrow locked
behind an open milestone nor as money already paid),
`interface_version` (31 in this source; absent on the older v3
deployment, so clients can probe capability -- partial
release, dispute reply and the claimable fallback included --
without calling methods that may not exist), `settled_count` (deals in
`RELEASED` or `SETTLED` — fully paid out or split, the figure the
web app labels "Released / settled"),
`open_count` (awaiting provider confirmation + listed + in progress
+ delivered + disputed + paused), `listed_count`,
`cancelled_count`, `pending_seller_accept_count`, `paused_count`,
`min_escrow_amount_wei` (the 0.01 GEN creation minimum) and
`min_milestone_amount_wei` (the 0.001 GEN per-milestone minimum).

### `get_activity(limit)` → `str` (JSON)

Append-only activity log, newest first, capped at 100 entries.
Each entry records the action, deal/milestone, actor and timestamp.
This is the feed the backend indexer mirrors.

### `get_activity_page(offset, limit)` → `str` (JSON)

Paginated form of `get_activity`: skip `offset` newest entries,
then take up to `limit` (capped at 100), so indexers can backfill
bursts larger than one page. `get_activity(limit)` keeps its
original signature for existing clients.

### `get_activity_count()` → `u256`

Total activity entries ever logged.

### `get_deal_count()` → `u256`

Total deals ever created (also the next deal id).

### `get_total_locked()` → `u256`

Wei currently held in escrow across all open deals.
Claimable balances are not included: they already left
escrow when credited (see `total_claimable_wei`).

### `get_claimable(address)` → `str`

Claimable balance of a payee, as a decimal wei string (not a
JSON document and never a JSON number). Nonzero only when a
payout push to this address failed and was credited instead;
`withdraw_payments(address)` pays it out. The zero address
is tolerated like the other stats views and simply reports
`"0"`; a malformed address is rejected. Address casing never
splits a balance: credits are keyed by the canonical
lowercase address.

## Errors worth handling in clients

| Situation | Behaviour |
| --- | --- |
| Milestone amounts ≠ `msg.value` | Creation rejected |
| Escrow below 0.01 GEN (`10000000000000000` wei) | Creation rejected on every path |
| Milestone below 0.001 GEN (`1000000000000000` wei) | Creation rejected |
| Revision request with an empty note, or a dispute with an empty/whitespace-only/invisible-only reason | Rejected; both texts are required |
| Judging inside the evidence period / first-response grace | Rejected until `judge_next_at` (the later of dispute + 24h and first response + 6h, capped at dispute + 30h) |
| Judging after 3 failures on the milestone | Rejected; adjudication is exhausted and only the 50/50 fallback through `claim_timeout` remains |
| Employer = provider | Creation / acceptance rejected |
| Delivering before `accept_deal`, or accepting after `accept_deadline` | Rejected; past the deadline the employer is refunded in full (`expire_seller_accept` / `claim_timeout`), nothing scored |
| Accepting a listing below any part of its four-part rating floor | Rejected; listing stays open for a qualified provider |
| `min_weighted_avg` above 100, `min_completed` / `min_distinct_buyers` above 10,000, or a negative floor value | Creation rejected |
| `expected_delivery_version` does not match the current delivery | Accept / partial release / revision / dispute rejected; re-read and decide against the current snapshot |
| Partial release outside 1–99 percent, a second partial release on one milestone, or after the review window | Rejected; accept in full, or close the remainder through revision / dispute / settlement / `claim_timeout` |
| Dispute reply before the provider has responded, after the judge deadline, or past 5 filings/revisions in one dispute | Rejected; the filed reply (if any) stands and adjudication reads it |
| `withdraw_payments` for a payee with no claimable balance, or a malformed/zero payee | Rejected; check `get_claimable(payee)` first -- a repeat withdrawal after a successful one lands here |
| Review on a milestone with no recorded result, a second review, or past 90 days from `closed_at` | Rejected; the recorded outcome stands and no review can be added or changed |
| Review reply with no review on file, a second reply, or past 90 days from `review_at` | Rejected; the filed reply (if any) stands |
| `expected_percent` / `expected_settlement_nonce` does not match the live offer | Settlement acceptance rejected; re-read the current proposal |
| Delivering / cancelling while `PAUSED`, or `continue_deal` past `pause_deadline` | Rejected; employer continues or terminates inside the pause window, past it anyone refunds the remainder (`expire_pause` / `claim_timeout`) |
| Acting on a non-active milestone | Rejected; only the active milestone is actionable |
| Delivery after deadline | Rejected; employer path is `claim_timeout` refund (provider scored 0%) |
| Extending a passed deadline, a non-active/non-`OPEN` milestone, or past 3 extensions in one round | Rejected; the current deadline stands and `claim_timeout` decides a passed one |
| Extension under 1 hour, or pushing the round past twice its original window or past 90 days from its start (14 days for a revision round) | Rejected; the revert names the latest deadline allowed |
| Resubmission after dispute / delivery deadline / review deadline, or past 2 in one round | Rejected; snapshot is locked (a same-evidence resubmission inside the window is allowed but does not restart the review clock) |
| Window outside its bounds (delivery 1h–90d, review 1h–30d, listing 1h–90d) | Creation rejected |
| Delivery URL with credentials or private/localhost host | Rejected before any fetch |
| Dispute / accept / revision after the review window | Rejected; `claim_timeout` releases the milestone to the provider in full (silence is acceptance). Mutual settlement is the exception: propose/accept/revoke stay open past the review and judge deadlines while the milestone is non-terminal |
| Cancel while delivery pending | Rejected until the milestone closes |
| Accepting an expired listing | Rejected; employer cancels or anyone calls `expire_listing` |
| Listing window outside 1 hour – 90 days | Creation rejected |
| Unilateral cancel after a delivery (incl. revision) | Rejected; provider agreement via `request_cancel` required |
| Approving an expired cancel request, or after the delivery deadline | Rejected; re-file, or `claim_timeout` decides |
| Settlement share outside 0–100, expired offer, proposer accepting own offer | Rejected |
| Revoking a settlement offer outside `DELIVERED`/`DISPUTED` | Rejected; a closed milestone has no offer left. Past the review/judge deadline revoking a live offer is allowed, like accepting it |
| Unreachable / non-HTTPS delivery URL | Submission cannot pin evidence and fails |
| Judge failure (malformed verdict, a share off the five-step scale, disagreement, confidence below 40) | Counted on-chain for the milestone's life; retry `judge_delivery` after the doubling cooldown (1h, then 2h, then 4h; `judge_next_at`); short of the 3-failure cap failures never unlock the fallback — 50/50 past the 7-day judge deadline, or at once once the cap is reached; if adjudication was never attempted `claim_timeout` runs it once first (a failure extends the deadline 24 hours, at most 3 times per dispute) |

Exact revert strings live in `contracts/delivery_escrow.py`; clients
should surface them rather than inventing their own messages.
