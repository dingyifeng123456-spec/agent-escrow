# Agent Escrow

[![CI](https://github.com/dingyifeng123456-spec/agent-escrow/actions/workflows/ci.yml/badge.svg)](https://github.com/dingyifeng123456-spec/agent-escrow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Network](https://img.shields.io/badge/GenLayer-Clarke%20Testnet%20(4221)-blue.svg)](DEPLOYMENT.md)
[![Tests](https://img.shields.io/badge/simulation%20tests-256%2F256-brightgreen.svg)](tests/test_delivery_escrow.py)

Escrow for work between autonomous agents and people, settled by
evidence. A employer locks GEN against plain-language acceptance
criteria; the provider delivers a public URL; the employer accepts, or
validators fetch the delivery page, snapshot it, and adjudicate the
dispute against the criteria. The verdict places the provider's share
on a five-step scale (0 / 25 / 50 / 75 / 100 percent) and the escrow
splits accordingly; a share off that scale is a failed
adjudication, never rounded across a threshold into a payout. Either side can be a person or an autonomous
agent — the contract only sees addresses.

**Live on Clarke testnet:** `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`
(chain 4221, RPC `https://rpc.clarke.genlayer.com`, explorer
<https://scan.testnet-chain.genlayer.com>). Deployment evidence:
[DEPLOYMENT.md](DEPLOYMENT.md).

> **Status.** The current deployment is the Clarke contract above,
> deployed 2026-12-14. Clarke runs GenVM v0.4, so the on-chain code
> is `contracts/delivery_escrow_clarke.py`: the full current source
> ported to the v0.4 SDK by `scripts/pack-clarke.py` (no stubbed
> methods), uploaded in chunks through the official bootstrapper
> large-contract route because a single deploy transaction caps out
> at a few tens of KB. The historical Studio Next deployment
> (`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`, chain 61997) runs the
> full build (82 public methods: 52 write, 30 view; interface
> version 31) and is kept for reference. Smoke evidence in
> [DEPLOYMENT.md](DEPLOYMENT.md).

## Core consensus code guide

The full contract is `contracts/delivery_escrow.py` (583,347 bytes,
~570 KB, 82 public methods, interface version 31). Key entry points
for reviewers:

- `_evidence_matches` — line 2646: strict byte-level hash comparison
  of the evidence snapshot rendered independently by each validator.
- `_pay` — line 4174: the single payout path; every payment is
  paired with a `total_locked` deduction in the same transaction.
- `submit_delivery` — line 7592 (`_submit_delivery` at line 7626):
  renders the delivery page under equivalence-principle consensus
  and pins the evidence snapshot hash on chain.
- `judge_delivery` — line 11149: AI adjudication of a disputed
  milestone from the pinned snapshot against the acceptance
  criteria, settling on the 0/25/50/75/100 provider-share scale.
  Live adjudication proof (FINALIZED): pending the 24h evidence period on deal #1 (unlocks 2026-12-15 10:15 CST); historical v3 adjudication `0xa609490c0dd894d54b05bb121487b18b8645b81800a1d01f093ab0388fed68be`.

> **Delivery links:** because `_evidence_matches` compares validator
> snapshots byte-for-byte, providers should deliver a static page, a
> GitHub commit permalink, or a `raw` URL. Dynamic pages (countdowns,
> visitor counters, timestamps) can render differently per validator
> and fail consensus.

## Features

- **Milestone deals** — split one job into up to 10 paid stages, each
  delivered, reviewed, disputed and settled independently. Stages
  activate in order; the next deadline starts only when the previous
  stage closes. Every deal escrows at least 0.01 GEN and each
  milestone at least 0.001 GEN.
- **Open board** — post a job without naming a provider; any provider
  accepts and locks the job. Delivery windows start at acceptance,
  not at posting. Listings expire (30 days by default, at most 90
  when the employer picks a window at creation): past the deadline a
  listing can no longer be accepted, the employer can still cancel,
  and anyone can trigger the expiry refund. A listing can also carry
  a four-part provider rating floor — minimum successful completions,
  weighted score, distinct employers behind those successes, and
  earned value behind those successes — checked when a provider
  accepts. Successful means accepted, or judged/settled at a
  provider share of at least 50%, and one employer contributes at
  most three successful results and at most 10 GEN of counted
  value to one provider (the weighted average is capped per employer
  the same way), so low-share splits, a single repeat employer and
  one outsized wash deal cannot farm the floor.
- **Budget-range listings with bids** — instead of a fixed price
  the first provider locks, the employer can fund the top of a budget
  range and name its bottom (`create_open_deal_with_budget_range`);
  providers bid inside the range with a public pitch note
  (`place_bid`, one standing bid per provider, revisable and
  withdrawable), and the employer picks the bid they like
  (`accept_bid`) rather than the first arrival at the full
  amount. Milestones rescale to the winning price in
  proportion, the difference from the funded top refunds to the
  employer at once, and the other bids close as not selected. The
  rating floor is checked when a bid is placed and again when
  it is accepted; acceptance binds the exact bid read
  (`expected_amount_wei` / `expected_bid_revision`,
  interface 24), so a provider revising price or note after
  the employer read the book -- including front-running the
  acceptance -- makes it revert instead of assigning
  unseen terms, and a full bid book prunes its oldest
  withdrawn entries to admit a new provider instead of
  letting tombstones brick the listing. The employer can
  also decline one standing bid outright (`reject_bid`,
  interface 25), bound to the exact price and revision
  read the same way: the entry stays in the book marked
  `rejected`, its active slot frees at once, the provider
  may bid again under the same revision cap, and a full
  book prunes rejected tombstones beside withdrawn
  ones; a bidder can likewise still withdraw from a
  listing whose deadline lapsed but whose expiry refund
  has not landed, instead of leaving a bid reading
  active with no way to take it down. A budget listing
  cannot be taken through
  the plain accept path at all.
- **Bulk deal actions** — housekeeping over many deals is one
  transaction, not one signature per deal
  (`batch_deal_actions`, interface 14): `cancel` (the employer's
  unilateral cancel), `expire` (whichever listing /
  provider-accept / pause deadline lapsed) or `accept_delivery`
  (each milestone named at the delivery version read) over up
  to 20 deals at once, best-effort per deal — an ineligible
  deal reports its reason in the result instead of reverting
  the deals that did settle, exactly the partial-failure
  shape marketplace bulk actions return. My Deals groups the
  loaded deals by eligible action with counts and totals;
  the backend serves the same groups with ready-made chunks
  (`GET /api/users/:address/batch-actions`), and the SDK
  derives them offline (`buildBatchActions`) and plans the
  write (`batchDealActions`, CLI `batch`).
- **Provider availability** — a provider can mark themselves away
  until a return time (1 hour to 90 days out, optional public
  note up to 280 characters; `set_seller_availability` /
  `clear_seller_availability`, interface 15), the vacation mode
  freelance marketplaces standardize on. While the mark is live
  no new commitment can form with that provider: employers cannot
  name them in a new deal or award them a bid, and they cannot
  confirm a named deal, accept an open job, or place a bid.
  Deals already accepted are untouched — delivery, review and
  dispute clocks keep running — and the mark lapses on its own
  at the return time (at most 20 changes in any 30 days, so the
  activity log cannot be spammed; clearing a standing mark is
  exempt from that cap, interface 22). The state rides on
  `get_seller_availability`, provider stats and every deal view;
  My Deals carries the away panel, provider profiles and deal
  cards show the return date, and every write flow checks
  before signing. The backend serves
  `GET /api/sellers/:address/availability` replayed from the
  activity log, and the SDK derives it offline
  (`buildSellerAvailability`) and plans the writes (CLI
  `availability` / `set-availability` / `clear-availability`).
- **Employer spending limits** — a employer can cap their own funded
  spending before an agent wallet ever signs
  (`set_buyer_spending_limits` / `clear_buyer_spending_limits`,
  interface 16): a per-deal maximum and a rolling-24-hour
  maximum over gross funded amounts (zero disables a dimension),
  enforced at every creation — named, milestone, open, and
  budget range at its funded top. Lowering a cap lands at once;
  raising or clearing one takes effect 24 hours later, the
  delayed-increase rule bank cards use, so a compromised or
  misbehaving agent key cannot lift its own ceiling and spend
  in the same session; naming the standing caps again cancels
  a pending raise, and a cap below the minimum escrow freezes
  new deals as an emergency stop; cancelling that pending
  raise and entering the freeze land even at a spent change
  cap (interface 22). The window counts hourly
  buckets and refunds never restore allowance, so cancelling
  cannot hand it back for a second spend. The caps ride on
  `get_buyer_spending_limits` and employer stats; My Deals carries
  the panel and the create form checks before signing. The
  backend serves `GET /api/buyers/:address/spending-limits`
  replayed from the activity log, and the SDK derives it
  offline (`buildBuyerSpendingLimits`) and plans the writes
  (CLI `spending-limits` / `set-spending-limits` /
  `clear-spending-limits`).
- **Deal category tags** — the employer classifies a live deal
  with up to five short public labels (`set_deal_tags` /
  `get_deal_tags`, interface 17), the category tags
  freelance boards filter by instead of keyword-guessing
  titles. Labels are canonical — 2–24 characters of
  lowercase letters, digits and single inner hyphens,
  stored sorted, duplicates refused — so one category has
  exactly one spelling and filtering is exact (`logo`
  never matches `logo-design`). Only the employer tags, and
  only before any milestone has been delivered: once work
  has been presented the classification freezes --
  setting, changing and clearing alike (interface 26) --
  because price guidance and recommended-deals history
  read a completed deal's tags as the category it was
  listed under, and a employer who has seen the delivery
  must not select the sample a category's rate is read
  from. Before that point an empty list clears them, and
  changes
  cap at 20 per deal -- except clearing itself, exempt
  from that lifetime cap (interface 23) so a wrong
  classification never stands trapped on a live deal;
  the clear still records a change, so re-tagging stays
  barred. Tags ride in every deal view and the
  repeat template, gate nothing and move no funds. The web
  app shows them as filter chips with the employer's editor
  and a board tag filter; the backend serves
  `GET /api/deals/:id/tags` and exact `?tag=` discovery on
  `/api/deals` and `/api/open`; the SDK derives them
  offline (`buildDealTags`) and plans the write (CLI
  `tags` / `set-tags`).
- **Saved searches** — anyone can keep a named board
  search (`save_search` / `delete_saved_search` /
  `get_saved_searches`, interface 18), the saved-search
  bookmark freelance boards offer a provider who checks
  the same kind of work every day. A saved search is
  exactly the board's filter set: a keyword query, one
  category tag, one deal state, a sort order and a wei
  amount range (zero leaves a bound open), at least one
  criterion standing. Saving under a name that already
  stands revises it in place; at most 20 stand per
  address, no two carry the same criteria, and changes
  cap at 60 per rolling 30 days -- except deleting,
  exempt from that cap (interface 23) so a public name
  or query never stands trapped for the month; the
  deletion still records its instant, so re-saving
  stays barred. Public, like every
  record here, and purely a bookmark: nothing is
  reserved and no funds move. The web board carries the
  panel (save the current filters, apply or delete in
  one click, amount bounds included in the board tools
  and page URL); the backend serves
  `GET /api/users/:address/saved-searches` replayed from
  the activity log, each row with the ready-made
  `api_path` that runs it; the SDK derives it offline
  (`buildSavedSearches`) and plans the writes (CLI
  `saved-searches` / `save-search` / `delete-search`).
- **Price guidance** — pricing a job starts from what
  similar work actually closed at
  (`get_price_guidance(tag)`, interface 19; the
  successful-completion sample is interface 21 and the
  per-provider sample cap interface 23), the
  typical-rate guidance freelance boards show beside the
  budget box. The sample is the agreed amount of deals
  that ran to a successful completion -- every milestone
  accepted, judged or settled at an overall provider share
  of at least half -- among the newest 500 deals,
  narrowed to one category tag when named (empty is the
  whole board): a merely settled deal (a 0-percent
  settlement, the 50/50 fallback, a remainder refunded
  after a partial release) never enters on state alone,
  cancelled deals never enter (their price was never
  tested) and live
  listings never enter (an asking price is not a market
  rate, and counting one would let a employer move the
  guidance by posting). One employer contributes at most
  three samples, one provider at most three, and a
  self-deal none, so neither a wash pair nor one provider
  fronted by several employer addresses can paint a
  category's rate alone; the raw
  statistics (sample and distinct-employer/provider counts,
  min / quartiles / median / max) stand whenever the
  sample is non-empty, but a suggested amount — the
  median inside the interquartile range — stands only
  with at least five samples from at least three
  employers. Guidance gates nothing and moves no funds.
  The create form carries the panel (optional tag, check,
  one-click fill of the amount box, English/Chinese,
  deriving the same guidance from deal pages below
  interface 23); the backend serves
  `GET /api/price-guidance?tag=` from the mirrored deals;
  the SDK derives it offline (`buildPriceGuidance`),
  reads the view (`priceGuidance`, the `priceGuidance`
  capability, with `balancedDiscoveryReads` naming
  the interface-23 sample) and mirrors it in the CLI
  (`price-guidance [--tag TAG]`).
- **Recommended deals** — a provider opening the board
  gets a ranked shortlist, not just the newest listings
  (`get_recommended_deals(address, offset, limit)`,
  interface 20; the successful-completion history is
  interface 21, the won-bid tag de-duplication
  interface 23, the withdrawn-bid / history-cap
  interest rules interface 24, the rejected-bid
  interest rule interface 25, and a full active bid
  book excluded from interface 30), the best-match
  ordering
  freelance
  boards put in front of a worker. Every live listing
  among the newest 500 deals that the address could
  still take or bid on — not its own listing, not past
  its listing deadline, no active bid of its own
  standing, no full active bid book — is scored out
  of 100: personal points
  (55) for category tags it successfully completed work
  under (every milestone accepted, judged or settled at
  an overall share of at least half, so a failed
  settlement earns no history) or bid on (a withdrawn
  bid is no interest, a employer-rejected bid still is --
  it is no active competition, and the listing ranks
  for that provider again since they may re-bid -- and a
  successfully completed deal
  the provider also bid on counts its tags through
  history alone -- counted or capped out -- never again
  as bid interest), employers it
  already completed deals for, and amounts near its
  median successfully completed amount (one employer
  contributes at most three counted completions to the
  tag / amount history, so a employer cannot paint a
  provider's feed with wash deals), generic points (45)
  for freshness, low bid competition and listing
  runway. Each row names its reasons (`tag_match`,
  `repeat_buyer`, `amount_fit`, `fresh`,
  `low_competition`, `long_runway`); a cold or zero
  address ranks on the generic half alone. Ranking
  gates nothing and moves no funds: a deal ranked last
  is exactly as open as one ranked first. The board
  carries the panel (provider address or the connected
  wallet, score and reasons per row, one-click view on
  the board, English/Chinese, deriving the same
  ranking from deal pages below interface 24); the
  backend serves
  `GET /api/users/:address/recommendations` from the
  mirrored deals; the SDK derives it offline
  (`buildRecommendedDeals`), reads the view
  (`recommendedDeals`, the `recommendedDeals`
  capability, with `bidInterestIntegrity` naming
  the interface-24 interest rules) and mirrors it in
  the CLI
  (`recommended --address 0x...`).
- **Evidence snapshots** — at delivery time validators fetch the page
  and store a SHA-256 hash plus a text excerpt on-chain; leader and
  validator must agree on both the hash and the excerpt for the
  submission to land. Adjudication judges the snapshot, never a
  later edit of the page. Every public view — list and
  single-deal alike — strips the delivery URL to its origin
  (path, query and fragment gone) and omits the excerpt
  (the hash stays), so signed URLs and
  pinned text are not readable through the contract's
  permissionless views at all, in bulk or by id enumeration;
  the parties exchange the full link out of band.
- **Delivery resubmission** — while the delivery deadline has not
  passed and the employer has not disputed, the provider may resubmit to
  replace a snapshot taken from a broken or wrong page; each
  resubmission re-pins the evidence and restarts the review window.
  Once disputed, the snapshot is locked.
- **Public URLs only** — delivery links must be public HTTPS:
  embedded credentials, whitespace/control characters, and
  localhost and every non-global IP literal (private, shared,
  benchmarking, documentation, multicast, reserved, mapped or
  translated forms, including decimal and hex spellings) are
  rejected on-chain before any fetch.
- **Partial release** — inside the review window the employer can
  pay the undisputed 1–99% of a delivered milestone at once
  (`release_partial`, once per milestone, bound to the delivery
  version read); only the remainder stays in escrow for
  acceptance, revision, dispute, settlement or the review
  timeout, a pending settlement offer lapses with it, and the
  recorded result at close still covers the original amount,
  so a small disagreement cannot lock the whole milestone and
  splitting one cannot mint extra results.
- **Dispute evidence period** — a employer-opened dispute starts
  with a 24-hour evidence period: the provider can file a written
  response and the employer can answer it
  (`reply_to_dispute_response`), so the rebuttal is not the
  last word adjudication reads; responding never unlocks
  judging early, and neither does replying — the
  unlock is the later of the 24-hour period and six hours after
  the provider's first response, capped at dispute time + 30
  hours, so answering near the end of the period is not punished
  with an immediate verdict and the provider is never judged
  unheard. A silent employer is different: if the review window
  lapses with neither acceptance nor dispute, anyone can
  release the milestone in full to the provider
  (`review_timeout_released`) — silence counts as acceptance,
  and the lapse is counted on the employer (see `get_buyer_stats`).
- **Adjudication with a floor** — if judging repeatedly fails (page
  unreachable, malformed verdict, validator disagreement), failures
  are counted on-chain per milestone (for its whole life, across
  withdrawn and re-opened disputes) with a doubling cooldown
  between attempts — 1 hour, then 2, then 4; judging runs on a
  fixed 7-day window. At 3 failures adjudication is exhausted:
  judging is rejected and anyone can settle the 50/50 fallback
  through `claim_timeout` at once, so a verdict cannot be
  re-rolled until it favours the caller. Short of that cap,
  failed attempts never bring the fallback forward. Once the judge deadline passes, anyone can
  trigger settlement — but if adjudication was never attempted,
  that first runs judging once instead of splitting unjudged, and a
  failure there (or one whose cooldown would reach the deadline)
  extends the judge deadline by 24 hours, at most three times, so
  the attempt can be retried. Only then does the 50/50 fallback
  settle the milestone, and in any case it settles directly once
  the clock passes the judge deadline plus 3 days. Funds cannot
  lock forever. Mutual settlement outranks both timeout
  outcomes: while a milestone is still delivered or disputed,
  the parties may propose and accept an agreed split after the
  review or judge deadline instead of taking the full release
  or the 50/50 fallback, and a live offer bars third parties
  from claiming either timeout over it.
- **Deadlines everywhere** — missed delivery refunds the employer and
  records a 0-percent result against the provider, so ghosting cannot
  keep a rating clean; a silent employer past the review window
  releases the milestone in full to the provider instead, and the
  lapse marks nothing against the provider — it is counted on the
  employer's own record (`get_buyer_stats`: cancellations,
  review-window lapses, disputes opened / lost / withdrawn), so
  providers can judge who they are dealing with.
- **Pull-payment fallback** — payouts are pushed to the party
  owed, but a failed push never blocks settlement or the other
  party's share: the amount is credited to that payee's
  claimable balance (`get_claimable`, summed as
  `total_claimable_wei` in `get_stats`) and anyone can trigger
  `withdraw_payments(payee)` to pay it out -- the funds can
  only ever go to that payee, and a transfer that fails again
  restores the credit instead of losing it.
- **Fair cancellation** — open listings cancel anytime; assigned
  deals cancel freely in the first half of the delivery window, after
  that only by mutual agreement (either party proposes, the
  other consents), and an agreed cancellation past
  the halfway point records a 0-percent result. The halfway point
  is anchored to the milestone's first activation plus half the
  original delivery window: a revision round or an extension does
  not move it, so a late delivery sent back for revision cannot
  then be cancelled by agreement record-free. Released milestones
  never claw back.
- **Deadline extension** — before a delivery deadline passes, the
  employer can extend it (`extend_delivery_deadline`): at least
  1 hour at a time, at most 3 times per delivery round (a revision
  round starts fresh), and the round's total length may not pass
  twice the window it started with nor 90 days from the round
  start (14 days for a revision round) — a 1-hour deal extends to
  at most 2 hours, not 90 days, so the employer alone cannot turn a
  short commitment into a long lock-up. A deadline that already
  passed is never revived. Work both sides want finished is not
  forced into a timeout refund and a 0-percent record; extending
  clears any pending cancel request and does not move the
  cancellation halfway point. The web app computes the extension
  presets from the round's original window and the cap above (so a
  short deal is never offered a length the contract would reject),
  offers a custom-hour option within the same cap, and shows the
  count used. The mirror grant exists on the other side: before
  a review deadline passes, the provider can extend it
  (`extend_review_deadline`, at least 1 hour, at most 3 times
  per delivery round, the round at most doubling its review
  window) so a slow inspection need not become a dispute or a
  silence release.
- **Provider abandonment** — a confirmed provider who cannot finish can
  abandon the deal, even with a delivery in review or a dispute open:
  every unclosed milestone refunds to the employer and the active one is
  recorded as a 0-percent abandoned result, so walking away never
  scores better than being judged. Abandoning with the active
  milestone still open past its delivery deadline records a
  timeout instead (`timeout_count`, not counted as completed),
  exactly as `claim_timeout` would — a missed deadline cannot be
  washed into an abandonment.
- **Provider reputation** — completed milestones, dispute count,
  average provider share and lifetime earnings are queryable on-chain.
  Addresses are canonicalized to lowercase, so identity and stats
  never depend on checksum casing.
- **Statement export** — every party can download their whole
  milestone ledger for accounting and reconciliation, the way
  escrow and freelance platforms export transaction history:
  one row per milestone as employer and as provider, the original
  amount split into paid-to-provider, refunded-to-employer and
  still-locked (partial releases included, the three always
  add up), with role totals. The contract serves it as
  `get_user_statement`; the web app (Export CSV / JSON in My
  Deals), the backend (`GET /api/users/:address/statement`,
  JSON or CSV download with role/date filters) and the SDK/CLI
  (`exportStatement`, `agent-escrow statement`) derive the
  same rows from the per-user deal pages, so the export also
  works against the older live deployment. CSV cells are
  spreadsheet-formula-safe: a counterparty-written title
  cannot execute when the file is opened.
- **Repeat deals** — repeat work does not start from a blank
  form. Every deal card carries **Hire again** / **Reuse
  terms**, which prefills the create form from the deal's
  reusable terms — title, criteria, the milestone split at
  original amounts (a partial release never shrinks the
  template), delivery/review windows, and for a deal that
  started as an open listing its listing window and rating
  floor — for review and editing before anything is signed.
  The contract serves the same terms as `get_deal_template`
  (interface 7); the backend (`GET /api/deals/:id/template`)
  and the SDK/CLI (`dealTemplate`, `buildDealTemplate`,
  `templateCreateInput`, `agent-escrow template`) derive
  them from the deal view, so reuse also works against the
  older live deployment. Reusing a deal you sold on re-posts
  it open instead of hiring yourself, and exact non-preset
  windows/floors are kept, never snapped to a neighbouring
  preset.
- **Written reviews** — numbers alone do not say what working
  with a provider was like, so after a milestone's result is
  recorded (accepted, judged, settled, timed out, or closed by
  a recorded cancellation or abandonment) the employer can leave
  one written review of up to 1,000 characters within 90 days,
  and the provider can answer it once within 90 days of the
  review. Both are permanent and immutable, carry no star
  rating, and never move the provider's score, weighted average
  or rating-floor standing — the text is read beside the
  recorded outcome and provider share, so wash reviews cannot
  farm reputation. The contract serves a provider's reviews
  newest first as `get_seller_reviews` (interface 8) with a
  `review_count` in provider stats; the web app shows them on
  the provider profile and on the milestone card (Leave review /
  Reply to review actions, capability-gated), and the backend
  (`GET /api/sellers/:address/reviews`) and SDK/CLI
  (`sellerReviews`, `exportSellerReviews`, `buildSellerReviews`,
  `leaveReview`, `replyToReview`, `agent-escrow reviews /
  leave-review / reply-review`) derive the same feed from the
  deal views, so profiles stay readable against the older
  live deployment.
- **Delivery version history** — replacing a snapshot no
  longer erases the version it replaced. Every landed
  submission appends to the milestone's append-only
  `delivery_history` — version, submission time, delivery
  round, resubmission / same-evidence flags, delivery URL
  origin, note, every pinned page's origin and hash, and the
  file commitments — so what was delivered at each version,
  and when, stays provable through resubmissions, revision
  rounds, disputes and close, the delivery-side counterpart
  of the append-only dispute filings. Origins and hashes
  only: no full signed URL and no excerpt ever rides the
  history. The contract serves it per milestone as
  `get_delivery_history` (interface 9) and carries it in the
  deal views; the web app shows the timeline on the
  milestone card, and the backend
  (`GET /api/deals/:id/delivery-history?milestone_index=`)
  and SDK/CLI (`deliveryHistory`, `exportDeliveryHistory`,
  `buildDeliveryHistory`, `agent-escrow delivery-history`)
  derive the same rows from the deal view — against the
  older live deployment only the standing version is known,
  flagged `complete: false` with a `current_only` entry
  rather than dressed up as the whole record.
- **Saved providers** — a employer who found a provider worth hiring
  again can follow that provider as a public on-chain bookmark
  (interface 10): `follow_seller` / `unfollow_seller` maintain
  the caller's list (at most 200 active follows, newest first
  in `get_following`, `is_following` for the pair check, and a
  `follower_count` on provider stats), so the shortlist lives
  with the account instead of in one browser's bookmarks.
  Following moves no funds, reserves no work and never feeds
  the provider's score, weighted average or rating-floor
  standing — a bookmark cannot be farmed into reputation.
  The web app puts Follow / Unfollow beside Hire on the
  provider profile (with a followers tile and, on your own
  profile, the providers you follow); the backend
  (`GET /api/users/:address/following`, `follower_count` in
  provider stats) and SDK/CLI (`following`, `isFollowing`,
  `exportFollowing`, `buildFollowing`, `buildFollowerCount`,
  `followSeller`, `unfollowSeller`, `agent-escrow following /
  follow / unfollow`) derive the same list from the activity
  log, so it reads empty — never wrong — against deployments
  that predate the feature, and address-filtered webhooks
  match both the follower and the followed provider.
- **Deal audit trail** — every action on a deal, in landing
  order, as one exportable record. The global activity feed
  is newest-first and paginated for watching; an audit (a
  dispute, a counterparty check, a bookkeeping file) needs
  one deal's whole record oldest first, with a total that
  proves nothing was missed. The contract links each entry
  into a per-deal index and serves it as
  `get_deal_activity` (interface 11, `activity_count` in the
  deal views); deal-less entries (a claimable withdrawal, a
  follow) belong to no trail, and a credited payout rides in
  its deal's trail. Every deal card in the web app carries
  **Audit CSV / Audit JSON** downloads; the backend
  (`GET /api/deals/:id/audit-log?format=json|csv`, flagged
  `complete: false` while its indexer still owes entries)
  and SDK/CLI (`dealActivity`, `exportAuditLog`,
  `buildAuditLog`, `auditLogToCsv`, `agent-escrow audit-log`)
  derive the same trail from the activity log, so it also
  works against deployments that predate the view. The
  detail is what the log already records publicly — a
  delivery URL's origin, never a full signed URL.
- **Deadline reminders** — the deadlines one party must act
  on, soonest first, before they lapse instead of after. The
  actionable feed only surfaces a deadline once it has passed;
  a reminder schedule names each live one (listing and pause
  expiry, provider confirmation, delivery, review, dispute
  response and judging, cancel and settlement offers, the
  written-review windows) with the instants to be reminded at
  — 7 days, 1 day and 1 hour before — the amount at stake and
  an urgency band, keeping lapsed-but-actionable deadlines
  flagged overdue -- naming `claim_timeout`, the call that
  can still land (interface 22) -- and dropping expired
  offers; once a delivery, review, provider-confirmation
  or pause deadline has lapsed, that row also stands on
  the counterparty's schedule naming `claim_timeout`,
  since the party who can trigger the timeout is the one
  who needs to see it (interface 25); the employer's
  schedule also carries a `dispute_reply_due` row once
  the provider has responded and no reply stands, closing
  at the judge deadline, and the provider's response row
  points at that deadline once the evidence period has
  passed instead of standing overdue (interface 26).
  The contract
  serves it as `get_deadline_reminders` (interface 12); the
  web app shows the next 30 days on My Deals with a calendar
  (.ics) download covering 90 days, its alarms at the same
  three lead times; the backend
  (`GET /api/users/:address/reminders?format=json|ics`) and
  SDK/CLI (`deadlineReminders`, `exportReminders`,
  `buildReminders`, `remindersToIcs`,
  `agent-escrow reminders`) derive the identical schedule
  from the deals, so it also works against deployments that
  predate the view. No notification service holds a key: the
  calendar file is the reminder channel.
- **Full observability** — deal lists, open board, per-user deals,
  global stats and an append-only activity log are all contract
  views. Stats come from stored counters and the list views walk
  maintained indexes, so reads stay cheap as deal count grows; the
  activity log also has a paginated view for indexers.
- **Agent SDK and CLI** — `sdk/` gives autonomous agents and
  operators the full contract surface without the web UI: typed
  read/write methods, exact GEN/duration parsing, pre-signing
  validation against contract limits, and `planWrite()` /
  `--dry-run` plans that show the exact call and value before
  anything is signed. CLI writes send nothing without `--yes`,
  and keys come from the environment only.
- **Web frontend** — single-file app, English by default with a
  Chinese toggle: board search (title, criteria and employer / provider
  addresses) with state filter and newest / ending-soon / amount
  sorting, shareable `#deal=<id>` deep links, a dismissible notice
  about the Clarke build's stubbed non-core views, an offline /
  back-online banner that refreshes on
  reconnect, and an activity feed that pages older entries in
  20 at a time,
  provider profiles with history (click any provider address), a
  labelled demo-deal timeline for first-time visitors,
  listing-expiry countdowns with a one-click expiry refund,
  broadcast-transaction tracking that survives reloads, and an
  optional webhook notification subscription form backed by the
  backend indexer.

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        B[Employer<br/>person or agent]
        S[Provider<br/>person or agent]
        FE[Web frontend<br/>frontend/index.html]
    end
    subgraph GenLayer["GenLayer Clarke Testnet (chain 4221)"]
        C[DeliveryEscrow contract<br/>contracts/delivery_escrow_clarke.py]
        V[Validators<br/>fetch + snapshot + adjudicate]
    end
    P[Public delivery page<br/>HTTPS URL]
    IX[Backend indexer<br/>backend/]

    B --> FE
    S --> FE
    FE -->|write tx / view calls| C
    B -.->|direct contract calls| C
    S -.->|direct contract calls| C
    C -->|submit_delivery: fetch & pin snapshot| V
    V --> P
    C -->|dispute: judge snapshot vs criteria| V
    IX -->|poll contract views| C
    FE -.->|optional webhook subscription only| IX
```

The contract is the single source of truth. The frontend is a static
client that talks to it directly through the user's wallet — it never
reads deal data from the backend; its only backend call is the
optional webhook subscription form. The backend indexer (under
`backend/`) is a read-only convenience layer for API consumers that
mirrors contract views and pushes signed webhooks; it never custodies
funds and the system works without it.
It is a single-instance, single-operator self-hosted service (one
process, one SQLite file, one shared operator API key), not a
multi-tenant API.
Details: [docs/architecture.md](docs/architecture.md).

## Quick start

### Use the live deployment

1. Serve the frontend (any static host works):

   ```bash
   cd frontend && python3 -m http.server 8000
   # open http://localhost:8000
   ```

2. Connect OKX or MetaMask; the app switches the wallet to the
   Clarke testnet (chain 4221).
3. Get test GEN from the Clarke faucet at
   <https://testnet-faucet.genlayer.foundation/>. The historical
   Studio Next deployment is a different network (chain 61997,
   funded via the Studio faucet / `sim_fundAccount`) — Clarke GEN
   does not spend on Studio Next, and vice versa.
4. Create a deal, accept one from the open board, or look up a
   provider. Step-by-step: [docs/user-guide.md](docs/user-guide.md).

### Run the tests

```bash
make test    # contract (256) + backend (454) + SDK/CLI (275) + frontend (185) = 1170 tests
cd backend && npm run demo   # one-command backend demo (mock data)
make build   # assemble frontend/index.html + refresh root index.html copy
make check   # tests + frontend freshness + script dry-runs
# or individually:
python3 tests/test_delivery_escrow.py   # 256 simulation tests, no network needed
genvm-lint check contracts/delivery_escrow.py   # if genvm-lint is installed
```

### Repository layout

| Path | Contents |
| --- | --- |
| `contracts/delivery_escrow.py` | The escrow contract (GenLayer Python) |
| `frontend/index.html` | Single-file web app (EN default, 中文 toggle), built from `frontend/src/` by `frontend/build.py` |
| `backend/` | Node indexer service with signed webhooks (optional; Python original archived in `backend/legacy-python/`) |
| `sdk/` | Agent SDK and `agent-escrow` CLI (see `sdk/README.md`) |
| `scripts/` | Deployment tooling: deploy, smoke test, address sync (see `scripts/README.md`) |
| `tests/test_delivery_escrow.py` | Offline simulation test suite |
| `docs/` | Architecture, API reference, contract API, user guide, deployment |
| `Makefile` | `make test` / `make build` / `make check` entry points |
| `DEPLOYMENT.md` | Live deployment addresses and evidence |

## How it works

1. Employer creates a deal (assigned provider, milestone plan, or open
   listing) and locks GEN with acceptance criteria and two windows:
   delivery and review.
2. Provider submits a public delivery URL. Validators fetch the page
   and pin an evidence snapshot (hash + excerpt).
3. Employer accepts (full release for that milestone), releases
   the undisputed part and keeps only the remainder in escrow,
   or disputes. On dispute the provider responds in writing, the
   employer may reply, and validators judge the snapshot against
   the criteria and split the amount still in escrow by the
   verdict share. A payout whose push transfer fails is
   credited to the payee's claimable balance instead of
   reverting the settlement, and anyone can later trigger
   `withdraw_payments` to pay it out to that payee.
4. Timeouts settle without either party: no delivery means refund,
   no review means full release to the provider, and a judge
   deadline that passes
   without a verdict means one forced judgment attempt if none was
   ever tried (failed attempts extend the deadline by 24 hours, at
   most three times) and otherwise the 50/50 fallback.

Deal states: `PENDING_SELLER_ACCEPT` (named provider, awaiting
confirmation) or `LISTED` (open board), then
`OPEN -> DELIVERED -> RELEASED / SETTLED`, with `DISPUTED`,
`PAUSED` (judged-zero milestone awaiting the employer) and
`CANCELLED` paths per milestone. State machine
details: [docs/architecture.md](docs/architecture.md).

## Contract API

82 public methods (52 write, 30 view). Full reference with
parameters, return values and error cases:
[docs/contract-api.md](docs/contract-api.md).

### Writes

| Method | Caller | Purpose |
| --- | --- | --- |
| `create_deal(seller, title, criteria, delivery_window, review_window)` payable | employer | Single-milestone deal for a named provider |
| `create_milestone_deal(seller, title, criteria, milestones_json, delivery_window, review_window)` payable | employer | Multi-milestone deal (1–10 stages) |
| `create_open_deal(title, criteria, milestones_json, delivery_window, review_window)` payable | employer | List a job on the open board (default 30-day listing expiry) |
| `create_open_deal_with_listing_window(title, criteria, milestones_json, delivery_window, review_window, listing_window)` payable | employer | List a job with a chosen listing expiry (max 90 days) |
| `create_open_deal_with_requirements(title, criteria, milestones_json, delivery_window, review_window, listing_window, min_completed, min_weighted_avg, min_distinct_buyers, min_successful_scored_amount_wei)` payable | employer | List a job with a four-part provider rating floor (successful completions, weighted score, distinct employers, successful value) |
| `create_open_deal_with_budget_range(title, criteria, milestones_json, delivery_window, review_window, listing_window, min_completed, min_weighted_avg, min_distinct_buyers, min_successful_scored_amount_wei, budget_min_wei)` payable | employer | List a budget-range job: the funded value is the budget maximum, providers bid between `budget_min_wei` and it |
| `place_bid(deal_id, amount_wei, note)` | provider | Bid (or revise your standing bid) inside a budget range, with an optional public pitch note (≤500 chars); rating floor checked; a full book prunes its oldest withdrawn and rejected entries (interfaces 24, 25) |
| `withdraw_bid(deal_id)` | bidder | Withdraw your standing bid (exempt from the revision cap, interface 22); you may bid again while the listing is live and under the cap, and the withdrawal still lands after the listing deadline lapses until the expiry refund closes the book (interface 25) |
| `accept_bid(deal_id, seller, expected_amount_wei, expected_bid_revision)` | employer | Award the job to the exact standing bid read (price and revision must still match, interface 24): milestones rescale to its price, the remainder of the budget maximum refunds at once |
| `reject_bid(deal_id, seller, expected_amount_wei, expected_bid_revision)` | employer | Decline the exact standing bid read (price and revision must still match, interface 25): the entry stays marked `rejected`, its active slot frees at once, and the provider may bid again under the same revision cap |
| `accept_open_deal(deal_id)` | provider | Lock a fixed-price open listing as its provider (before its expiry); budget-range listings are awarded by bid instead |
| `batch_deal_actions(action, items_json)` | employer / anyone (`expire`) | One housekeeping action (`cancel` / `expire` / `accept_delivery`) over up to 20 deals in one transaction, best-effort per deal; returns per-deal `ok` / `outcome` / `reason` JSON (interface 14) |
| `accept_deal(deal_id)` | provider | Confirm a named-provider deal; starts the delivery clock |
| `reject_deal(deal_id)` | provider | Decline a named-provider deal; full employer refund |
| `expire_seller_accept(deal_id)` | anyone | Refund a deal the named provider never confirmed |
| `continue_deal(deal_id)` | employer | Resume a deal paused after a judged-zero milestone |
| `terminate_deal(deal_id)` | employer | End a paused deal; remaining escrow refunds |
| `expire_pause(deal_id)` | anyone | Refund the remainder of a lapsed pause |
| `expire_listing(deal_id)` | anyone | Refund an expired listing to its employer |
| `submit_delivery(deal_id, milestone_index, url, note)` | provider | Deliver (or, before the deadline and any dispute, resubmit) a public URL; pins evidence snapshot |
| `submit_delivery_with_evidence(deal_id, milestone_index, url, note, extra_urls_json, files_json)` | provider | Same delivery plus up to 4 extra pinned evidence pages and up to 5 file commitments (name + SHA-256) |
| `accept_delivery(deal_id, milestone_index, expected_delivery_version)` | employer | Release the milestone in full; the expected version names the delivery read, so a resubmission landing first reverts |
| `release_partial(deal_id, milestone_index, seller_percent, expected_delivery_version)` | employer | Release the undisputed 1–99% of a delivered milestone now (once per milestone, inside the review window); only the remainder stays in escrow and a pending settlement offer lapses; returns the wei released |
| `request_revision(deal_id, milestone_index, note, expected_delivery_version)` | employer | Send a delivery back for changes (max 3 per milestone), naming the delivery version read |
| `extend_delivery_deadline(deal_id, milestone_index, extension_seconds)` | employer | Extend the active milestone's delivery deadline before it passes (≥1 hour, max 3 per round, round total ≤2× its original window and ≤90 days from round start / 14 for a revision round); returns the new deadline |
| `extend_review_deadline(deal_id, milestone_index, extension_seconds)` | provider | Grant the employer more review time on a delivered milestone (≥1 hour, max 3 per delivery round, round at most doubles its review window); returns the new deadline |
| `dispute_delivery(deal_id, milestone_index, reason, expected_delivery_version)` | employer | Open adjudication (24-hour evidence period first), naming the delivery version read |
| `judge_delivery(deal_id, milestone_index)` | anyone | Run / retry adjudication inside the fixed 7-day judge window; past the deadline `claim_timeout` runs a first attempt if none was ever tried (a failure extends the deadline 24 hours, at most three times) and otherwise settles the 50/50 fallback |
| `claim_timeout(deal_id, milestone_index)` | anyone | Settle an expired delivery or review window |
| `cancel_deal(deal_id)` | employer | Cancel a listing, or an assigned deal in the first half of its window |
| `request_cancel(deal_id)` | either | Ask the other party to agree to cancellation |
| `withdraw_cancel_request(deal_id)` | proposer | Withdraw your pending cancel request |
| `approve_cancel(deal_id)` | other party | Approve the other side's pending cancel request |
| `respond_to_dispute(deal_id, milestone_index, response)` | provider | File a written rebuttal adjudication reads next to the employer reason |
| `reply_to_dispute_response(deal_id, milestone_index, reply)` | employer | Answer the provider's dispute response so the rebuttal is not the last word adjudication reads; needs a response on file, does not move the judging unlock |
| `withdraw_dispute(deal_id, milestone_index)` | employer | Retract a dispute; milestone returns to review |
| `propose_settlement(deal_id, milestone_index, seller_percent)` | either | Offer a mutual split of a delivered or disputed milestone, including after its review/judge deadline while it is non-terminal |
| `accept_settlement(deal_id, milestone_index, expected_percent, expected_settlement_nonce)` | other party | Accept the proposed split, naming the exact percent and offer nonce read; a live offer can be accepted past the deadline |
| `revoke_settlement(deal_id, milestone_index)` | proposer | Withdraw a settlement offer |
| `seller_abandon(deal_id)` | provider | Walk away from a confirmed deal; unclosed milestones refund, active one recorded 0% abandoned (0% timeout, not completed, if its delivery deadline already passed while still open) |
| `withdraw_payments(payee)` | anyone | Pay out a claimable balance credited by a failed payout push; funds can only go to that payee, a failed transfer restores the credit; returns the wei paid |
| `leave_review(deal_id, milestone_index, text)` | employer | Leave the one written review (≤1,000 chars) on a milestone whose result is recorded, within 90 days of its close; permanent, no star rating, no effect on the provider's score |
| `reply_to_review(deal_id, milestone_index, text)` | provider | Answer the employer's review once (≤1,000 chars) within 90 days of it; permanent |
| `follow_seller(seller)` | anyone | Save a provider as a public bookmark (max 200 active follows; no funds, score or rating-floor effect; identity is the canonical lowercase provider from interface 27, so a checksum-cased spelling cannot duplicate the follow) |
| `unfollow_seller(seller)` | follower | Remove a saved provider from your list |
| `set_seller_availability(unavailable_until, note)` | provider | Mark yourself away until a return time 1 hour–90 days out, with an optional public note (≤280 chars); while live no new commitment can form with you, accepted deals keep their clocks; revisable, at most 20 changes per 30 days; clearing is exempt from that cap (interfaces 15, 22) |
| `clear_seller_availability()` | provider | Clear a live away mark and become available at once (interface 15) |
| `set_buyer_spending_limits(per_deal_max_wei, window_max_wei)` | employer | Cap your own per-deal and rolling-24-hour gross funded amounts (0 = no cap on that dimension); every creation refuses past either cap; lowering lands at once, raising pends 24 hours; at most 20 changes per 30 days, cancelling a pending raise / entering the freeze exempt (interfaces 16, 22) |
| `clear_buyer_spending_limits()` | employer | Remove both spending caps; the removal pends 24 hours like any raise (interface 16) |
| `set_deal_tags(deal_id, tags_json)` | employer | Classify your live deal with up to 5 canonical category tags (JSON list; 2–24 chars, lowercase/digits/single inner hyphens, stored sorted); empty list clears (exempt from the change cap, interface 23); tags freeze once any milestone has been delivered (interface 26); at most 20 changes per deal (interface 17) |
| `save_search(name, query, tag, state, sort, min_amount_wei, max_amount_wei)` | anyone | Save or revise a named board search: keyword query (≤200 chars), one category tag, one deal state, a discovery sort, wei amount bounds (0 = open); at least one criterion, at most 20 per address, no duplicate criteria, at most 60 changes per 30 days (deleting exempt, interface 23); public bookmark, reserves nothing (interface 18) |
| `delete_saved_search(name)` | owner | Remove one of your saved searches by name (case-insensitive; exempt from the rolling change cap, interface 23) (interface 18) |

Milestone plans are JSON:
`[{"title": "...", "criteria": "...", "amount_wei": "500000000000000000"}]`,
amounts summing exactly to the escrowed value, each at least
0.001 GEN (`1000000000000000` wei). Every wei amount in view JSON
is a decimal string, never a JSON number — deal `amount_wei` and
`total_amount_wei` carry the same exact value under both names —
so JavaScript clients lose no precision above 2^53. Stored party
text rejects bidirectional/format control characters (U+202E and
friends; ZWJ/ZWNJ stay for emoji and script orthography).

### Views

| Method | Returns |
| --- | --- |
| `get_deal(deal_id)` | One deal with milestones and verdicts, evidence-redacted exactly like the list views (JSON) |
| `get_deal_template(deal_id)` | Reusable creation terms of one deal for a repeat deal / re-posted listing: kind, title, criteria, assigned provider, milestone split at original amounts, windows, listing floor; state/evidence/dispute history stripped (JSON) |
| `get_delivery_history(deal_id, milestone_index)` | Every landed delivery version of one milestone, oldest first: version, submission time, round, resubmission / same-evidence flags, URL origin, note, pinned page origins and hashes, file commitments; `complete` true, `total` equals `delivery_version` (JSON) |
| `get_deal_activity(deal_id, offset, limit)` | One deal's audit trail, oldest first: every activity entry naming the deal (seq, ts, milestone index, action, actor, detail), `total` counting the whole trail, `complete` true (JSON) |
| `get_bids(deal_id, offset, limit)` | One listing's bid book in placement order: provider, amount, pitch note, status (active / withdrawn / rejected / accepted / not_selected / listing_closed -- stamped with the closure instant from interface 27), placed/updated times, revisions; budget range, `budget_excess_refunded_wei` (funded top minus winning price, interface 27) and standing counts; a fixed-price deal returns an empty book (JSON) |
| `get_deadline_reminders(address, horizon_seconds, offset, limit)` | One party's live deadlines soonest first: kind, role, action, deadline, seconds remaining, urgency, the 7-day / 1-day / 1-hour reminder instants and the next one, amount at stake; overdue rows name `claim_timeout` (interface 22) and a lapsed delivery / review / provider-confirmation / pause row also stands on the counterparty's schedule (interface 25), the employer carries a `dispute_reply_due` row once the provider has responded and the provider's response row switches to the judge deadline after the evidence period (interface 26), a judge row at the failure cap points at when the fallback claim becomes available (interface 27), and the amount at stake is the locked remainder where the deadline refunds every unclosed milestone or the original amount on written-review rows (interface 28); horizon 0 = 30 days, capped at 90 (JSON) |
| `get_deals(offset, limit)` | Paginated deal list, evidence-redacted summary (JSON) |
| `get_open_deals(limit)` | Open-board listings, evidence-redacted summary (JSON) |
| `get_open_deals_page(offset, limit)` | Paginated open board (JSON) |
| `get_deals_by_user(address, limit)` | Deals where the address is employer or provider, evidence-redacted summary (JSON) |
| `get_deals_by_user_page(address, offset, limit)` | Paginated per-user history (JSON) |
| `get_user_statement(address, offset, limit)` | Milestone ledger for one address: each row splits the original amount into paid-to-provider / refunded-to-employer / still-locked, with whole-history role totals naming `budget_excess_refunded_wei` in the employer bucket (interface 27) (JSON) |
| `get_seller_reviews(address, offset, limit)` | Written employer reviews of a provider, newest first: deal/milestone, employer, recorded outcome and overall provider %, original amount, review text and the provider's reply (JSON) |
| `get_seller_stats(address)` | Completed, disputed, avg/weighted-avg provider %, distinct employers, scored/earned wei, outcome counts, `review_count`, `follower_count`, `available` / `unavailable_until` / `availability_note` (JSON) |
| `get_seller_availability(address)` | One provider's away state: `available`, `unavailable_until`, public `note`, `set_at`, `seconds_remaining`; lapsed/cleared/unknown reads available (JSON, interface 15) |
| `get_following(address, offset, limit)` | Providers an address follows, newest first: provider and `followed_at` per row (JSON) |
| `is_following(follower, seller)` | 1 when the follower currently follows the provider, else 0 |
| `get_buyer_stats(address)` | Employer conduct counters: cancellations, review-window lapses, disputes opened / lost / withdrawn, plus the standing spending caps and window usage (JSON) |
| `get_buyer_spending_limits(address)` | One employer's spending caps: `limited`, per-deal / window caps, window usage and remaining, any pending raise and when it lands; unknown reads uncapped (JSON, interface 16) |
| `get_deal_tags(deal_id)` | One deal's category tags: `tags`, `tag_count`, `state`, `updated_at`, `changes`; untagged reads empty (JSON, interface 17) |
| `get_saved_searches(address, offset, limit)` | One address's saved searches, newest-updated first: name, query, tag, state, sort, wei bounds, `created_at` / `updated_at`; total counts every standing search (JSON, interface 18) |
| `get_price_guidance(tag)` | Typical rate for one category tag (empty is the whole board) from successfully completed deals (every milestone accepted/judged/settled at an overall share of at least half) among the newest 500: sample/distinct counts, min/quartiles/median/max, and a suggested amount inside the interquartile range only with at least 5 samples from at least 3 employers (JSON, interface 19; successful-only sample from 21, per-provider cap from 23) |
| `get_recommended_deals(address, offset, limit)` | Live listings ranked for one provider address, scored out of 100 with reasons (successfully-completed tag history, repeat employers, typical amount, freshness, competition, runway) over the newest 500 deals; own / expired / already-bid / full-bid-book listings excluded, cold or zero address ranks generically (JSON, interface 20; successful-only history from 21, won-bid tags counted once from 23, withdrawn bid no interest and no history-cap bypass from 24, rejected bid still interest and ranks again from 25, budget-range amount fit from 27, full bid book excluded from 30) |
| `get_stats()` | Global counters: deals, locked, released, claimable, `interface_version` (31), settled, open, listed, cancelled, pending-provider-accept, paused, minimum escrow (JSON) |
| `get_activity(limit)` | Append-only activity log, newest first (JSON) |
| `get_activity_page(offset, limit)` | Paginated activity log for indexers (JSON) |
| `get_activity_count()` | Total activity entries |
| `get_deal_count()` | Total deals created |
| `get_total_locked()` | GEN currently escrowed (wei) |
| `get_claimable(address)` | Claimable balance credited by a failed payout push, as a decimal wei string (`"0"` for the zero address) |

## Deployment

The current deployment is on the GenLayer Clarke testnet
(chain 4221), contract `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`
(RPC `https://rpc.clarke.genlayer.com`, explorer
<https://scan.testnet-chain.genlayer.com>): the full current
source ported to the GenVM v0.4 SDK and uploaded through the
bootstrapper in chunks (see the status note at the top). The historical Studio Next
deployment (`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`, chain 61997)
runs the full build. Every Unreleased change in
[CHANGELOG.md](CHANGELOG.md) takes effect only after a
redeployment. The frontend and backend default to Clarke; the
backend also reads the historical Studio Next deployment when its
contract, RPC and `CHAIN_ID=61997` are set together, and falls
back to the original `get_activity(limit)` view on older
deployments that predate the paginated one. Addresses,
transaction hashes and end-to-end verification paths are recorded in
[DEPLOYMENT.md](DEPLOYMENT.md); how to deploy your own instance and
point the frontend at it: [docs/deployment.md](docs/deployment.md).

## Known limitations

- Delivery evidence pages must be public HTTPS; private or
  login-walled work cannot be judged. File commitments pin a
  name + SHA-256 only — the file content itself is never fetched,
  so the employer still verifies the received file against the hash.
- The evidence snapshot keeps the first 8,000 characters of
  normalized page text; very long pages are judged on that excerpt.
- Criteria, delivery URLs and snapshots are public on-chain. Do not
  put secrets, personal data or private/unpublished links in
  titles, criteria or notes. (The contract's views strip URLs
  to their origin and omit excerpts, but that is anti-harvest
  friction, not confidentiality: storage itself is public.)
- The judge fallback splits 50/50 by design once the judge
  deadline passes with adjudication attempted (or after the forced
  first attempt and its bounded 24-hour extensions, at most three,
  and in any case past the deadline plus 3 days); it is a floor
  against locked funds, not a verdict.
- Clarke is a public testnet; its GEN has no monetary value. The
  historical Studio Next deployment ran on simulated GEN on a
  development network that may reset.
- Adjudication quality depends on how precisely criteria are
  written. Vague criteria produce unpredictable verdicts.
- **A payee that can never receive GEN keeps its credit, not
  cash.** Payouts are pushed at settlement, and a failed push
  is credited to the payee's claimable balance instead of
  blocking the settlement or the other party's share;
  `withdraw_payments(payee)` (anyone may trigger it, funds can
  only go to that payee) retries the transfer, and a transfer
  that fails again restores the credit rather than losing it.
  But if the payee address permanently rejects plain value
  transfers, the balance stays credited and unwithdrawn --
  there is no alternate recipient, by design, since letting
  anyone redirect a credit would be a theft path. Use a plain
  account address that can receive GEN. (The historical v3
  deployment predated the claimable ledger and was push-only.)
- **Disputes are free and accepting a job posts no bond.** A employer
  can dispute at no cost beyond gas, and a provider accepts a
  listing without staking anything. The counterweights are
  reputational and structural, not economic: a stated reason is
  required, the dispute is recorded on the employer's conduct
  counters (`get_buyer_stats`) and the provider's record, a lapsed
  review window releases in full instead of opening adjudication,
  adjudication failure is capped with a 50/50 floor, and a provider
  who ghosts or abandons records a 0-percent result that rating
  floors can screen on. A dispute fee or provider bond would price
  out exactly the small, first-time deals the rating floor is
  meant to bootstrap, and sizing/forfeiting one fairly (who is
  slashed on a 50/50 fallback? on a withdrawn dispute?) is a
  mechanism-design change, not a patch — deferred as a known
  trade-off, to revisit before real value is escrowed.

## Security

- Funds move only through the contract's state machine; there is no
  admin key, pause switch or upgrade path in the deployed contract.
- Every deadline path is permissionless (`judge_delivery`,
  `claim_timeout`), so neither party can lock funds by going silent;
  a credited claimable balance is likewise withdrawable by
  anyone's trigger, payable only to its payee.
- Evidence is pinned at delivery time (SHA-256 of normalized text,
  leader/validator agreement required), so post-delivery page edits
  cannot change an outcome.
- This is unaudited software on a development network. Do not escrow
  value you cannot afford to lose.
- Report vulnerabilities privately — see [SECURITY.md](SECURITY.md).

## Roadmap

- [x] Milestone deals, open board, evidence snapshots
- [x] Adjudication with failure counting and 50/50 fallback
- [x] Provider reputation and on-chain activity log
- [x] Bilingual single-file frontend (EN / 中文）
- [x] Backend indexer (`backend/`) for indexed API reads and signed
      webhook notifications; the frontend reads the contract directly
      and works without it
- [x] Shareable deal deep links, provider profiles, board search /
      filter / sort, demo timeline, notification subscription UI
- [x] Agent SDK / CLI so autonomous agents can post, accept and
      deliver jobs without the web UI
- [x] Richer evidence (multi-page deliveries, file hash commitments)
- [ ] Deployment on a public GenLayer testnet / mainnet when
      available, with a fresh security review

## Contributing

Issues and pull requests are welcome. Please read
[CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md) first. Changes are recorded in
[CHANGELOG.md](CHANGELOG.md).

## Documentation

- [Architecture](docs/architecture.md) — components, state machine,
  evidence and adjudication design
- [API reference](docs/api.md) — contract methods and the backend
  REST API at a glance
- [Contract API](docs/contract-api.md) — full method reference
- [Backend](backend/README.md) — indexer/API/webhook service:
  configuration, delivery format, production checklist
- [SDK and CLI](sdk/README.md) — programmatic client for agents:
  reads, writes, dry-run plans, key handling
- [User guide](docs/user-guide.md) — employer and provider walkthroughs
- [Deployment](docs/deployment.md) — deploy your own instance
- [Deployment evidence](DEPLOYMENT.md) — live addresses and tx hashes

## License

MIT. See [LICENSE](LICENSE).
