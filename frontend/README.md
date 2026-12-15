# Agent Escrow frontend

A single self-contained page: `index.html` is the shipped artifact and makes
**zero external script/style requests** — genlayer-js 2.2.1 is inlined as
gzip+base64 because some users' networks block CDNs. Do not add CDN scripts,
web fonts, or external images; `build.py` refuses to emit them.

Contract: `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5` on the GenLayer
Clarke testnet (chain 4221, RPC `https://rpc.clarke.genlayer.com`,
explorer <https://scan.testnet-chain.genlayer.com>). The
historical Studio Next full build is
`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96` (chain 61997). Default
language is English, with a Chinese toggle
(persisted in `localStorage` under `agent-escrow-lang`).

Product surface: open board with keyword search, state filter, and
newest / ending-soon / amount sorting (defaults to open listings,
paging older deals 100 at a time; search covers the loaded pages); My Deals with keyword
search, role/state filters and a Needs-my-action toggle (combinable),
finished deals folded away, and a pending-action count on the nav entry;
board and My Deals filter state syncs to the URL query string
(`?bq=&bs=&bsort=&mq=&mrole=&ms=&mact=1`, defaults omitted), so a
filtered view can be bookmarked/shared and back/forward restores it;
sections re-read the chain every 30 seconds (and on Refresh) keeping stale
data marked as such when a refresh fails, with a persistent error banner
and retry; named providers confirm within 3 days (`PENDING_SELLER_ACCEPT`,
`accept_deal` / `reject_deal` / `expire_seller_accept`); open listings may
carry a four-part rating floor (`create_open_deal_with_requirements`:
`min_completed` / `min_weighted_avg` / `min_distinct_buyers` /
`min_successful_scored_amount_wei`, each 0 = no floor) and a chosen
listing validity (30 days by default, 1 hour to 90 days); a
milestone judged at 0% pauses the deal (`PAUSED`, employer `continue_deal` /
`terminate_deal` within 7 days, then anyone may `expire_pause`); the employer
may extend the active milestone's delivery deadline before it passes
(`extend_delivery_deadline`; preset lengths — 1h / 6h / 12h / 1d / 3d /
7d — are filtered to what this round's cap allows, plus the exact
remaining maximum and a custom-hours option, at most 3 per round,
count shown on the card; deployments without the method report
that plainly and send nothing); minimum
escrow 0.01 GEN (0.001 GEN per milestone); milestone deals; provider
profiles with successful/recorded/completed/cancelled/dispute,
weighted-share, earned and successful-value totals
plus history (click any provider address on a card; the
history-derived fallback applies the contract's provider-stats
rules -- successful only at a provider share of at least 50%, one
employer contributing at most three successful results and at most
10 GEN of counted earned value (and at most 10 GEN of counted
scored value, earned scaled in proportion, toward the weighted
average), and disputed counting only employer-opened disputes,
never a lapsed review window), plus a employer-conduct summary
for the same address (`get_buyer_stats`: cancellations,
review-window lapses, disputes opened / lost / withdrawn;
hidden on deployments that predate the view) and the provider's
written employer reviews newest first (`get_seller_reviews` when
the deployment has it, derived from the loaded history
otherwise, each beside its recorded outcome and provider share,
with the provider's reply; a review-count tile sits with the
stats); after a milestone's result is recorded the employer may
leave one written review within 90 days and the provider reply
once within 90 days (`leave_review` / `reply_to_review`,
capability-gated on interface 8, draft-stashed modals, shown
on the milestone card; optional, so never counted as pending
work, and never moving the provider's score); every milestone
card carries its delivery version timeline (interface 9:
every landed submission oldest first with round,
resubmission / same-evidence and standing-version marks,
URL origin, note and snapshot hash with copy — against an
older deployment only the standing version shows, with the
incomplete-record note); a provider
profile carries a followers tile and, for anyone but the
provider, **Follow / Unfollow** beside Hire (interface 10,
capability-gated, public bookmark only — no funds, score or
rating-floor effect, at most 200), and your own profile
lists the providers you follow newest first with profile
links; every deal card carries **Audit CSV / Audit JSON**
downloads of the deal's activity record oldest first
(interface 11 paging off `get_deal_activity`, with a
global-log fallback flagged incomplete when the walk
cannot cover it); My Deals opens with an **Upcoming
deadlines** panel — the deadlines you must act on in the
next 30 days, soonest first, overdue flagged (a lapsed
delivery / review / provider-confirmation / pause deadline
also stands on the counterparty's panel naming
`claim_timeout`, interface 25; a dispute-reply row for
the employer once the provider has responded, interface 26;
a judge row at the failure cap pointing at the fallback
unlock, interface 27),
derived from
the deals already read so it works against deployments
that predate `get_deadline_reminders` (interface 12) —
with a **Download calendar (.ics)** button covering 90
days, alarms 7 days, 1 day and 1 hour before each
deadline; the create form's open mode takes an optional
**budget minimum** — filled in, the total becomes the
budget maximum of a budget-range listing (interface 13,
capability-gated) whose card shows the range, the standing
bids lowest first with their public pitch notes, a
place / revise / withdraw bid form for providers (the
withdrawal still offered after the listing deadline
lapses until the expiry refund lands, gated on the
interface-25 `expiredBidWithdrawal` capability) and
accept / reject buttons per standing bid for the employer
(gated on the interface-24 bound acceptance and the
interface-25 `bidRejection` capability, each sending
the exact amount and revision read), the plain
accept button never offered on such a listing; My Deals
shows a **Bulk actions** bar when two or more loaded
deals share an eligible housekeeping action (cancel /
expire / accept deliveries, interface 14,
capability-gated) — one confirmation lists the deals and
total, then settles up to 20 per transaction,
best-effort per deal; My Deals carries a **Provider
availability** panel (interface 15, capability-gated) —
mark yourself away for 1–90 days with a public note,
update the return date, or clear it early, with the
standing warning that accepted deals keep their clocks —
provider profiles and deal cards show the return date and
note, the Hire button disables while a provider is away,
and every commitment flow (naming a provider, confirming,
accepting a job, bidding, awarding a bid) checks
availability before signing, in English and Chinese; My
Deals carries a **Employer spending limits** panel
(interface 16, capability-gated) — per-deal and
rolling-24-hour caps with window usage, a pending raise
shown with the instant it lands and a cancel button, and
clearing that pends 24 hours like any raise — and the
create form checks the funded total against the standing
caps before signing, in English and Chinese; deal cards
carry the employer's **category tags** as filter chips with
the employer's own editor while the deal is live (interface
17, capability-gated; the editor freezes once a delivery
has been submitted where the deployment freezes the tags,
interface 26), and the board has an exact
category-tag filter that rides in the page URL, in
English and Chinese; the board tools carry min/max
amount bounds (also in the page URL) and a **Saved
searches** panel under them (interface 18,
capability-gated) — name the current filters, save them
on-chain, re-apply or delete in one click, in English
and Chinese; the create form carries a **Typical
price** panel under the amount field (interface 19) —
an optional category tag, the median successfully
completed price (every milestone accepted, judged or
settled with the provider keeping at least half, the
interface-21 sample, per-provider cap interface 23)
with its interquartile range from the newest 500
deals, and a one-click fill of the amount box,
deriving the identical guidance from deal pages below
interface 23, in
English and Chinese; above the board list a
**Recommended for you** panel (interface 20) ranks
live listings for a provider address — the connected
wallet by default — scored out of 100 with the reasons
beside each row and a one-click view on the board,
deriving the identical ranking (interface-21 history,
won-bid tags counted once from interface 23, a
withdrawn bid no interest and no history-cap bypass
from interface 24, a employer-rejected bid still interest
from interface 25, a full active bid book excluded
from interface 30) from
deal pages below interface 24, in English and
Chinese; a delivered
milestone past its review window offers a full release to the
provider; inside the review window the employer may release part of
a delivered milestone early (`release_partial`, 1-99%, once per
milestone), answer the provider's dispute response
(`reply_to_dispute_response`), and withdraw a credited
pull-payment balance (`get_claimable` / `withdraw_payments`)
from the bar that appears while one is owed; activity labels
cover both `review_timeout_released`
and the older deployment's `review_timeout_disputed`; shareable `#deal=<id>` deep links that open and
highlight one deal; a labelled sample-deal walkthrough (dispute and
24-hour evidence period included) shown while no wallet is connected;
broadcast transactions are persisted until finalization is verified,
so a reload restores the hash and polling instead of inviting a
duplicate send, and the last 20 finalized transactions are listed
under My Deals; and an optional webhook subscription form that talks
to the backend's `POST /api/webhooks` (default base `http://localhost:8787`,
editable). Open listings show their expiry countdown; once expired,
the accept button is replaced by a one-click expiry refund anyone can
trigger (deals from a deployment without listing deadlines never read
as expired). The backend is an extra — with none running, the form keeps a
local draft, says so calmly, and the rest of the page is unaffected. The
signing secret is shown once and never stored; neither is the API key.

## Layout

```
frontend/
  index.html            built artifact — commit this, it is what gets served
  build.py              assembles src/ into index.html (stdlib only)
  src/
    index.template.html page markup with /*__PLACEHOLDER__*/ slots
    styles.css          all CSS (dark theme, responsive, reduced-motion)
    boot.js             watchdog: if the module fails to start, say so
    bundle-loader.js    inflates the inlined genlayer-js, exposes createClient
    config.js           contract address, chain id, explorer/faucet/RPC URLs
    i18n.js             en + zh string tables and the t() lookup
    helpers.js          formatting, address/amount parsing, contract JSON
                        normalization (tolerant of field-name variants)
    app.js              state, wallet, modal, board / my deals / settled /
                        activity / seller profile, create form, init
  test/                 Node unit tests: helpers pure functions and
                        en/zh i18n key + placeholder consistency
```

The JS files are concatenated into one `<script type="module">` in the order
bundle-loader → config → i18n → helpers → app, so they share one scope:
top-level names must not collide across files.

## Develop and build

Edit files in `src/`, then:

```sh
python3 build.py           # assemble src/ -> index.html
python3 build.py --check   # assemble in memory; fail if index.html differs
```

Unit tests (185; no DOM, no installs) run from the
repository root with `make frontend-test` — they load
`config.js` + `i18n.js` + `helpers.js` in build order and exercise the pure functions,
plus check that the en/zh tables carry identical keys and
placeholders and that every literal `t("…")` / `data-i18n`
reference exists. They are part of `make test` and CI.

From the repository root, `make build` does the same and also
refreshes the identical root `index.html` copy; `make check`
fails if the two copies drift apart. Prefer `make build` so the
root copy never goes stale.

`--check` is the guard against editing `index.html` by hand or forgetting to
rebuild: it must pass before committing. It also verifies the output has no
external `<script src>`, `<link>`, CSS `@import`/`url(http…)`, or external
images.

To preview, serve the folder with any static server (a wallet extension
needs an http(s) origin, not `file://`):

```sh
python3 -m http.server 8000   # then open http://localhost:8000/
```

## The genlayer-js bundle

The bundle payload lives inside `index.html` as `__GL_B64`. By default
`build.py` carries it over from the current `index.html`, so a normal rebuild
never touches it. To upgrade genlayer-js:

1. Produce the new bundle as gzip, then base64 (line breaks are fine).
2. Save it as `src/genlayer-js.b64.txt`.
3. Run `python3 build.py`. While that file exists and is non-empty it wins
   over the carried-over payload; delete it to return to carry-over mode.

`python3 build.py --extract-bundle` writes the current payload to
`src/genlayer-js.b64.txt` if you want it under version control explicitly.

## Conventions

- Every user-visible string goes through `t()` with entries in **both** `en`
  and `zh` in `src/i18n.js` (the tables are kept key-for-key identical).
- Reads go through `read()` in `app.js`, which times out after 25s; loaders
  return `true`/`false`, keep the last good data on a failed refetch
  (marked stale with its update time), and record first-load failures in
  `loadErr` so a section shows an error state with Retry instead of a
  misleading empty state. Contract/wallet errors are mapped to localized
  explanations by `friendlyError()` and shown in a persistent banner whose
  Retry re-runs the flow from a fresh read, never a blind resend.
- Irreversible dialogs (money-moving confirmations) focus Cancel by
  default and Enter never confirms them; Enter only submits a plain text
  field in a reversible dialog.
- Writes go through `send()`, which checks the chain before signing, drives
  the pending bar, and distinguishes "sent but not yet finalized" from a
  real failure. Offline, `send()`/`connect()` refuse at entry saying
  nothing was sent, and every write button (plus an open dialog's
  confirm) is disabled until the connection returns. Disconnect ends
  the wallet session locally: wallet events are ignored afterwards and
  can never resurrect the connection — only clicking Connect starts a
  new session. A create receipt claims the deal at the pre-send count
  only when employer, title and amount all match; otherwise it shows no
  deal id rather than a wrong one.
- Stored text (title, criteria, milestone text, notes, reasons) is
  checked before signing for substantive content and rejected
  bidirectional/format control characters, mirroring the contract.
  Delivery and extra-evidence links are stored publicly on-chain:
  the delivery dialog warns strongly against signed/private URLs
  carrying a token or secret. Partial stats reads merge field by
  field over the last good numbers; a deployment without paged
  activity shows a "latest 20 only" note; a degraded board offers
  Refresh, never a dead load-older button; and a section refresh
  clears the load banner only when every section is loading cleanly.
- Contract responses are normalized in `helpers.js` (`normDeal` /
  `normMilestone`); renderers only consume the normalized shape.
- Escape everything interpolated into HTML with `esc()`. Delivery links are
  only rendered as links when they start with `https://`.
