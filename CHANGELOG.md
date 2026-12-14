# Changelog

All notable changes to this project are documented here. The format
is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) once it
leaves the development network. Contract redeployments are noted
with their addresses; see `DEPLOYMENT.md` for full evidence.

## [Unreleased]

Contract changes below are in `contracts/delivery_escrow.py`
(82 public methods: 52 write, 30 view) and covered by the
simulation suite (now 256 tests), but the live Studio Next
deployment still runs the older v3 source; they take effect only
after a redeployment.

### Fixed

- Round 67 audit (contract 256, backend 454, SDK/CLI 275,
  frontend 185 tests; 1170 total; interface version 31,
  still 82 public methods: 52 write, 30 view): three audit
  lines, no new method, no signature change. Contract:
  evidence-page duplicate detection canonicalises the
  spellings a fetcher itself normalises -- a non-ASCII
  path or query character and its UTF-8 percent-encoding,
  a literal character the fetch layer percent-encodes and
  its escape, a stray percent sign and %25, and a
  backslash path separator -- so one page cannot pin
  twice under two spellings of one request; file
  commitment names must be portable file names (no
  Windows-invalid or alternate-data-stream characters, no
  reserved device name, no trailing dot a Windows
  extraction silently strips into another committed name)
  and duplicate-check by Unicode case folding, the same
  identity the same-evidence and exact-repeat delivery
  checks read; and a judge answer whose verdict category
  contradicts its seller_percent, or whose JSON spelling
  repeats a key, is a failed adjudication instead of a
  payout at whichever field the parser happened to keep.
  Backend: canonical spellings are judged by value, not
  padding (a blank webhook address filter is the no-filter
  the empty spelling already was, and the discovery caps
  measure the trimmed keyword and the wei bound without
  its leading zeros); a CORS preflight names only the
  methods the route it asks about actually serves, so a
  DELETE preflight against a read-only route no longer
  passes CORS only to meet the 405 the preflight exists
  to predict; and an absent optional body under a
  duplicated identity Content-Encoding is the absent body
  it is, not a demand for a JSON Content-Type for bytes
  that never arrived. Frontend and SDK: a repeated deal
  page contributes once everywhere -- the board read and
  the statement, batch, reminder and review derivations
  dedupe by deal id, so an offset-ignored page cannot
  double-count a ledger, chunk one deal twice, or serve
  a row twice -- and the identity and text fields those
  derivations carry are validated as written instead of
  riding through a payload coercion unchecked. All three
  layers carry interface 31: the
  `iriUrlDuplicateCanonicalization`,
  `portableFileCommitmentNames` and
  `consistentJudgeVerdict` capabilities
  (`SUPPORTED_INTERFACE_VERSION` 31), the IRI duplicate
  key and portable-name / case-folding rules in every
  derivation and input mirror, the backend mock stats,
  and the SDK types.

- Round 66 audit (contract 253, backend 451, SDK/CLI 272,
  frontend 181 tests; 1157 total; interface version 30,
  still 82 public methods: 52 write, 30 view): three audit
  lines, no new method, no signature change. Contract:
  stored party text and pinned evidence excerpts are
  canonical Unicode (NFC), so a composed and a decomposed
  spelling of the same word hash, compare and
  duplicate-check as one text -- a saved search, a file
  commitment and an evidence page included, while a
  delivery URL is not rewritten, because its path
  spelling names the resource fetched; file commitment
  names also duplicate-check case-insensitively, so two
  deliverables whose names differ only by case -- one
  file on a case-insensitive filesystem -- cannot both
  be committed; and a budget listing whose active bid
  book stands at the cap drops out of recommended deals
  for an address holding no active bid there, because
  `place_bid` would only refuse it, while the listing
  itself stays on the open board for the buyer to
  decline a bid and free a slot. Backend: the `q`
  keyword search folds Unicode canonical form on both
  sides (schema v12 rebuilds `deals.search_text` with
  the same fold, so rows indexed decomposed match a
  composed query and both spellings share one cursor);
  deleting a subscription, or one orphaned owed delivery
  row, settles those rows as failed in the cumulative
  counters instead of dropping them out of the
  created = delivered + failed + dropped + still-owed
  equation; and a webhook address filter stored padded
  or checksummed before that spelling was normalised
  serves lowercased and matches the party it names, a
  whitespace-only filter reading as no filter.
  Frontend and SDK: count, deadline and percent reads
  judge the spelling as written instead of `Number()`
  coercion, so `true`, `["1800000000"]` or `"0x15180"`
  in a malformed payload renders as the 0 / no row every
  other malformed read falls back to, never as a deal
  id, deadline or delivery version nobody wrote, and a
  payload boolean is true only as written -- `"false"`,
  `"0"` and `[]` no longer read a paused, disputed or
  seller-accepted flag as standing; and the activity
  derivations that rebuild standing state from the log
  (saved searches, following, availability, spending
  limits) judge `seq` as written -- the safe integer the
  activity view carries, deduped -- so a malformed or
  page-overlap-duplicated entry cannot reorder the
  replay or spend a rolling change cap twice. All three
  layers carry interface 30: the
  `unicodeCanonicalText`,
  `caseInsensitiveFileCommitmentNames` and
  `fullBidBookRecommendationExclusion` capabilities
  (`SUPPORTED_INTERFACE_VERSION` 30), the canonical-text,
  file-name and full-book rules in every derivation and
  input mirror, the backend mock stats, and the SDK
  types.

- Round 65 audit (contract 250, backend 448, SDK/CLI 269,
  frontend 178 tests; 1145 total; interface version 29,
  still 82 public methods: 52 write, 30 view): three audit
  lines, no new method, no signature change. Contract:
  re-proposing the percent a live settlement offer already
  stands at refuses -- by either side -- instead of
  spending a proposal, bumping the nonce an acceptance
  binds to and extending the offer (the counterparty who
  agrees accepts it; a lapsed or revoked offer may be
  re-proposed at the same percent as before); an exact
  delivery resubmission -- same URLs in order, same note,
  same file commitments and the same pinned evidence --
  refuses instead of spending a resubmission and bumping
  the delivery version a buyer decision binds to, while a
  same-evidence resubmission under a new note or URL
  spelling still lands; and the canonical lowercase
  identity reaches the log details and profile views
  version 28 missed (bid award/decline, payment
  credit/withdrawal, availability, spending limits and
  saved searches in the log; seller/buyer stats, reviews,
  following, saved searches, statement and reminders in
  the views), however the runtime cases an `Address`.
  Backend: a webhook URL is stored, served, ETagged and
  idempotency-hashed in canonical spelling, so the empty
  query marker and percent-encoded unreserved characters
  name the same receiver they deliver to (a reserved
  encoding stays encoded, uppercase hex), and a row stored
  before the canonical spelling serves as the receiver it
  names; the metrics method dimension is bounded, every
  verb outside the served set counting as `OTHER` instead
  of minting its own permanent series; and the
  derived-export caps (statement, reminders, batch
  actions, reviews) judge the filtered set, so the
  narrowing the 413 itself advises -- role/date, horizon,
  action -- can bring an over-cap history back under the
  cap, while the unfiltered export still refuses past it
  instead of truncating. Frontend and SDK: error
  sanitisation covers the remaining bare provider
  credentials an agent stack quotes back (npm, Hugging
  Face, Shopify, SendGrid, DigitalOcean, Groq, xAI,
  Perplexity, Linear, Supabase, Square, a Google OAuth
  access token), mirrored in the backend redactor, while
  prose naming a prefix stays readable; amount and count
  reads judge the spelling as written instead of
  `BigInt()` / `Number()` coercion, so `"0x10"`, `true` or
  `["10"]` in a malformed payload renders as the 0 / no
  row every other malformed read falls back to, never as
  money, a deadline or a delivery version nobody wrote;
  and dynamic labels fall back to the name itself -- an
  untranslated state or reminder kind no longer reads as
  its raw i18n key, a stored method naming an inherited
  `Object.prototype` member no longer labels itself with
  the member, and `batch_deal_actions` has a label in both
  languages. All three layers carry interface 29: the
  `identicalSettlementOfferRefusal`,
  `identicalDeliveryResubmissionRefusal` and
  `canonicalLogProfileIdentity` capabilities
  (`SUPPORTED_INTERFACE_VERSION` 29), the canonical
  identity rule in every derivation, the backend mock
  stats, and the SDK types.

- Round 64 audit (contract 247, backend 445, SDK/CLI 267,
  frontend 175 tests; 1134 total; interface version 28,
  still 82 public methods: 52 write, 30 view): three audit
  lines, no new method, no signature change. Contract:
  party identity is one canonical lowercase spelling in
  every view and log entry -- deal, template, bid book,
  statement, review list and activity alike -- however the
  runtime cases the sender, so a client joining views by
  exact string cannot split one party into a
  checksum-cased and a lowercase self; reminder
  `amount_wei` names what the deadline actually stakes,
  the whole locked remainder where it refunds every
  unclosed milestone (delivery and an agreed cancellation
  included) and the milestone's original amount, partial
  release included, on the written-review rows;
  re-placing the standing bid exactly refuses as a repeat
  instead of spending a revision and moving the revision
  `accept_bid` binds to; and re-filing the standing
  dispute response or reply word for word refuses instead
  of spending the per-dispute cap on a duplicate history
  entry. Backend: a webhook subscription's event set is
  stored and served in canonical form, so a PATCH that
  only reorders, repeats or spells out the set `*`
  already names moves neither the representation nor its
  ETag; a duplicated `Idempotency-Key` header is refused
  by name as a duplicate singleton instead of a misleading
  embedded-space 400; and error redaction covers the
  double-encoded JSON credential pair and labelled
  mnemonic / seed phrases, while ordinary prose about a
  seed phrase stays readable. Frontend and SDK: error
  sanitisation mirrors the bare provider-credential
  redaction (Stripe, GitHub, AWS, Slack, Google, GitLab
  and OpenAI-style keys, webhook signing secrets, 48-hex
  secrets), so a failure quoting a key with no key name
  or URL around it no longer reaches the banner, toast or
  caller logs verbatim, while publishable keys and
  transaction hashes stay readable; the SDK
  `savedSearchApiPath` judges partial and malformed rows
  instead of throwing a raw TypeError or splicing
  "undefined" into the amount bounds; and the web app's
  `t()` treats prototype member names as missing keys
  instead of returning the inherited member where text is
  expected. All three layers carry interface 28: the
  `canonicalAddressIdentity`, `reminderAmountAtStake`,
  `identicalBidRepeatRefusal` and
  `identicalDisputeFilingRefusal` capabilities
  (`SUPPORTED_INTERFACE_VERSION` 28), the canonical
  identity and reminder-amount rules in every derivation,
  and the SDK types.

- Round 63 audit (contract 243, backend 442, SDK/CLI 265,
  frontend 173 tests; 1123 total; interface version 27,
  still 82 public methods: 52 write, 30 view): three audit
  lines, no new method, no signature change. Contract:
  following compares and stores the canonical lowercase
  seller, so a checksum-cased `Address` string cannot
  duplicate a follow, inflate `follower_count`, or strand
  the unfollow; a bid closed by its listing's expiry or
  cancellation carries that closure instant in
  `updated_at`, like every other bid status transition; a
  judge reminder at the failure cap points at when the
  fallback claim actually becomes available -- the last
  failure in the current dispute, or `judge_next_at` when
  the cap was spent in an earlier withdrawn dispute and
  this dispute's evidence period still gates the split --
  instead of the judge deadline days later; deal views,
  the bid book and the user statement name
  `budget_excess_refunded_wei`, the funded range top minus
  the winning price refunded at bid acceptance, so a
  statement reconciles against what was escrowed and not
  only against the agreed price the milestone rows split;
  and recommended-deals amount fit reads a budget
  listing's whole range against the seller's median
  completed amount, so a range overlapping the fit band
  earns the points a bid inside it would. Backend: a
  webhook PATCH naming the standing secret rotates
  nothing and no longer invalidates the stored creation
  idempotency record, so the creation retry the key
  exists for still replays instead of creating a second
  subscription; the idempotency hash judges the
  normalised write registration stores -- canonical URL,
  event set, lowercased address filter, spelled-out
  defaults, precondition tag sets -- so an equivalent
  spelling replays instead of answering 409, with
  pre-normalisation records still replaying on their
  as-written hash; and error redaction covers bare
  provider-format credentials (Stripe, GitHub, AWS,
  Slack, Google, GitLab and OpenAI-style keys, webhook
  signing secrets, 48-hex secrets) quoted with no key
  name or URL around them, while a Bearer challenge naming its realm and
  publishable keys stay readable. Frontend
  and SDK: error sanitisation closes the double-encoded
  JSON credential pair, escaped-quote values, labelled
  mnemonic / seed phrases and labelled 0x private keys,
  and the web app shows every transport error through
  the same sanitiser; the SDK RPC URL refuses empty
  userinfo / fragment spellings and non-LDH host labels,
  and fee estimates past uint256 are malformed, not a
  fee; CLI flags are pre-validated before the client
  factory (milestone-index cap, safe-integer horizons,
  offsets and created bounds, address and price-guidance
  tag checks on the derived commands); notify URLs rest
  in localStorage only in credential-free form, so a
  receiver query token or pasted userinfo is asked for
  again after a reload instead of persisting; and board
  search reads text fields only, so a missing title no
  longer splices the literal word "undefined" into the
  haystack. All three layers carry interface 27: the
  `canonicalFollowIdentity`, `listingClosedBidStamp`,
  `judgeCapReminderDeadline`, `budgetExcessRefunded` and
  `budgetRangeAmountFit` capabilities
  (`SUPPORTED_INTERFACE_VERSION` 27), the judge-cap
  reminder deadline and budget-range amount fit in every
  derivation, the budget-excess field through statement
  totals, deal normalization, the bid book, OpenAPI and
  the SDK types, the checksum-cased following replay,
  and the backend mock's listing-closed stamp and
  simulated budget excess.

- Round 62 audit (contract 240, backend 439, SDK/CLI 261,
  frontend 169 tests; 1109 total; interface version 26,
  still 82 public methods: 52 write, 30 view): three audit
  lines, no new method, no signature change. Contract:
  deal tags freeze once any milestone has been delivered
  -- setting, changing and clearing alike -- so a buyer
  who has seen the work cannot move a known-good deal
  into a category it was never listed under, or clear
  the tags off a known-bad or low-priced one, and thereby
  select which completed deals price guidance samples
  and recommended-deals history reads for that category;
  the buyer's reminder schedule carries a
  `dispute_reply_due` row once the seller has responded
  and no reply stands, naming
  `reply_to_dispute_response` against the judge deadline
  it closes at, and the seller's response row points at
  that deadline once the evidence period it first
  pointed at has passed instead of standing overdue
  naming a filing that still lands until then;
  evidence-page duplicate detection canonicalises dot
  segments, percent-encoded unreserved characters, an
  empty query marker and IPv6 compression, so a respelled
  repeat is still a repeat (an encoded slash and a
  doubled slash stay distinct); judge share/confidence
  digit spellings are length-bounded before conversion,
  so an unbounded spelling counts as the unreadable
  verdict it is instead of raising past the
  integer-string limit; and accepting a bid no longer
  rewrites withdrawn/rejected tombstones' `updated_at`.
  Backend: price guidance serves its documented empty
  tag as the whole board instead of answering `?tag=`
  with the strict empty-query refusal; duplicate
  singleton headers are refused -- two `Authorization`
  or `Content-Type` lines (Node keeps the first, drops
  the second) and two `x-api-key` lines (comma-joined
  into neither key) no longer resolve by picking a
  winner; and the derived offset-only lists (bid book,
  following, saved searches, reminders, reviews,
  recommendations) carry the `Link` header every store
  list already named, so a header-following client can
  page them. Frontend and SDK: the webhook verifier
  rejects a leading-zero timestamp header even when the
  signature matches the canonical spelling; seller
  availability `unavailableUntil` parses strictly -- an
  ISO date-time naming its offset (date-only reads as
  UTC midnight), never a zone-less spelling read in the
  caller's timezone or an informal field order guessed
  by `Date.parse`; saved-search amount bounds are u256
  wei amounts, not `BigInt` coercions of hex, boolean,
  array or hundred-digit spellings; statement CSV
  formula defence covers the full-width pipe/percent
  and Unicode-minus openers and strips soft-hyphen /
  Mongolian-vowel-separator prefixes before judging; and
  CSV/calendar dates stop at the four-digit year instead
  of spelling a signed six-digit year no importer
  reads. All three layers carry interface 26: the
  `tagFreezeAfterDelivery` and `disputeReplyReminders`
  capabilities (`SUPPORTED_INTERFACE_VERSION` 26), the
  web tag editor freezing only where the deployment
  does, the dispute-reply reminder rows and response
  deadline switch in every derivation, the evidence-URL
  canonicalisation mirrored in the web form and SDK,
  the bid-tombstone replay in the backend mock, and the
  SDK types.

- Round 61 audit (contract 235, backend 436, SDK/CLI 257,
  frontend 166 tests; 1094 total; interface version 25,
  82 public methods: 52 write, 30 view): three audit
  lines, one new method. Contract: `reject_bid` lets the
  buyer decline one standing bid, bound to the exact
  price and revision read like `accept_bid`, so a seller
  revising after the read makes the decline revert; the
  entry stays in the book marked `rejected`, its active
  slot frees at once without spending the seller's
  revision allowance, the seller may bid again under
  the same cap, a full book prunes rejected tombstones
  beside withdrawn ones, and the rejected bid still
  counts as recommendation interest -- no active
  competition, and the listing ranks for that seller
  again. `withdraw_bid` now also lands after the
  listing deadline lapses until the expiry refund
  closes the book, so a bid no longer reads active with
  no way to take it down. Once a delivery, review,
  seller-confirmation or pause deadline has lapsed, the
  reminder row also stands on the counterparty's
  schedule naming `claim_timeout`. A settlement
  accepted at 100 percent from `DISPUTED` now counts
  as a lost dispute on the buyer's record, like
  conceding in full through `accept_delivery`; below
  100 percent, the 50/50 fallback and settlements with
  no buyer dispute standing still do not. Backend: the
  request-target parser no longer lets a query or
  fragment spelling smuggle a route past the fragment
  refusal, and empty userinfo / empty fragment spellings
  in absolute-form targets are refused instead of being
  normalised away; statement and audit CSV formula
  defence covers zero-width prefixes, `|`, `%` and
  full-width openers; webhook receiver URLs with empty
  userinfo are refused and the verifier rejects a
  leading-zero timestamp header even when the signature
  matches the canonical spelling. Frontend and SDK:
  evidence-URL duplicate detection canonicalises host
  case, trailing dots, default ports (including
  zero-padded spellings), empty paths and fragments, so
  a respelled duplicate is still a duplicate; file
  names refuse tab, vertical-tab and C1 control
  characters; statement rows must reconcile to the
  original amount or are refused; the board filter URL
  only writes values it can read back; SDK
  `Retry-After` accepts only delta-seconds and the
  HTTP-date spellings, never an informal zone-less
  date. All three layers carry interface 25: the
  `bidRejection`, `expiredBidWithdrawal`,
  `counterpartyOverdueReminders` and
  `settlementDisputeLost` capabilities
  (`SUPPORTED_INTERFACE_VERSION` 25), the rejected-bid
  derivations in the bid book and recommendations, the
  counterparty overdue reminder rows, the web app's
  reject button and expired-listing withdrawal, the
  SDK `rejectBid` write, client method, CLI
  `reject-bid` command and types, and the backend's
  `bid_rejected` activity, webhook routing and
  dispute-lost replay.

- Round 60 audit (contract 231, backend 433, SDK/CLI 253,
  frontend 162 tests; 1079 total; interface version 24,
  still 81 public methods): three audit lines, no new
  method, one signature change. Contract: `accept_bid`
  binds the exact bid read -- it now takes
  `expected_amount_wei` and `expected_bid_revision`, so
  a seller revising price or note after the buyer read
  the book, including front-running the acceptance
  itself, makes the acceptance revert instead of
  assigning the job at terms the buyer never saw, the
  stale-read binding settlement offers and delivery
  versions already carry; a bid book at the 200-entry
  cap prunes its oldest withdrawn entries to admit a
  new seller instead of refusing every later bid, so
  withdrawn tombstones (a full book is mostly
  tombstones: fifty active bids is the live cap) cannot
  brick a listing holding no live bid at all -- active
  entries never prune and the activity log keeps the
  pruned record; and recommended deals no longer count
  a withdrawn bid as interest, while a successfully
  completed deal the seller won by bidding contributes
  its tags through history alone even when the
  per-buyer history cap leaves that deal uncounted, so
  the cap cannot be bypassed through the interest side.
  The backend, SDK and web derivations replay the
  identical interest rules, `boundBidAcceptance` and
  `bidInterestIntegrity` name interface 24 in the
  capability table, the supported version moves to 24,
  the web accept button gates on the bound signature
  and sends the amount/revision read, the SDK/CLI
  `acceptBid` / `accept-bid` require both, and the web
  ranking panel derives from deal pages below 24
  instead of reading a pre-24 view's wider interest.
  Backend: the date preconditions are refused, never
  silently dropped -- no `Last-Modified` validator is
  ever issued, yet an `If-Unmodified-Since` write or a
  future `If-Modified-Since` read used to land as if
  the guard the caller believed in had run, the same
  silent-guard-drop the ETag preconditions already
  refuse; `Retry-After` parsing is strict -- only
  delta-seconds and the three HTTP-date wire spellings
  name a wait, so informal zone-less spellings are no
  longer honoured on a reading taken in the server's
  local timezone, for webhook and RPC retries alike;
  and webhook URL validation holds hostnames to LDH
  labels, so a subscription naming a host no receiver
  can stand behind (and, under https, no certificate
  can match) is refused at registration instead of
  failing every delivery. Web app: board search and
  the ending-soon sort skip malformed milestone/tag
  rows instead of taking the whole render down on a
  null milestone or a string spliced in as tags;
  count, split and fee reads bound malformed numbers
  (a hundred-thousand-digit counter, a negative or
  unbounded seller share, a fee past uint256) instead
  of rendering or converting at whatever length the
  payload chose; announced wallet info survives hostile
  input -- a throwing getter, an object rdns
  stringifying to a real wallet's, unbounded distinct
  announcements -- without crashing the handler or
  shadowing a real wallet; and the guidance /
  recommendation scan builders de-duplicate before the
  newest-500 window (and the page walk stops on a
  non-advancing offset), so a repeated page cannot
  crowd unique deals out or overstate `scanned_deals`.
  SDK: error-message redaction covers credentials
  under any URL scheme (`postgres://`, `redis://`,
  `mongodb+srv://`, ...), mirroring the backend's
  round-59 line; the guidance/recommendation export
  scans hold the auto-pagination discipline -- a
  repeated or over-long page is a read failure, and
  the builders de-duplicate before the scan window so
  `scanned_deals` counts distinct deals; and
  name/message truncation never splits a surrogate
  pair, so error JSON carries no lone half.
- Round 59 audit (contract 228, backend 430, SDK/CLI 249,
  frontend 158 tests; 1065 total; interface version 23,
  still 81 public methods): three audit lines, no new
  method. Contract: the exit rule reaches the two
  remaining anti-churn caps -- clearing a deal's tags at
  the lifetime change cap and deleting a saved search
  at the rolling change cap both land even when the cap
  is spent, each still recording its change so
  re-tagging / re-saving stays barred and neither
  exemption can cycle (a wrong classification or a
  public name/query is no longer trapped standing);
  price guidance caps one seller's samples at three,
  the mirror of the per-buyer cap, so one seller
  fronted by several buyer addresses cannot paint a
  category's suggested rate alone (the distinct-buyer
  floor counts addresses, not people); and a
  recommended-deals history deal the seller also bid
  on counts its tags once, not once as history and
  again as bid interest, so winning a bid no longer
  weighs one deal's tags twice. The backend, SDK and
  web derivations replay the identical rules (the
  saved-search replay honours an exempt delete, the
  guidance sample caps per seller, the ranking
  de-duplicates a won bid), `discoveryExitActions` and
  `balancedDiscoveryReads` name interface 23 in the
  capability table, the supported version moves to 23,
  and the web panels derive both reads from deal pages
  below 23 instead of reading a pre-23 view's wider
  sample. Backend: header list/parameter splitting is
  quoted-string aware, so a delimiter inside a quoted
  parameter value no longer shreds an `Accept` /
  `Accept-Encoding` range into phantoms that drop its
  `q=0` refusal, and a charset spelling inside another
  `Content-Type` parameter's quoted value is no longer
  judged as the body's own charset; error-message
  redaction covers credentials under any URL scheme
  (`wss://`, `postgres://`, `redis://`, ...) and the
  JSON spelling (`{"apiKey":"..."}`), not only http(s)
  URLs and unquoted pairs; and the rate limiter prunes
  a bounded slice of its bucket map per new client key
  at the cap instead of scanning every bucket, so a
  rotating-address flood no longer makes the limiter
  amplify itself. Web app: the statement, reminder,
  batch and template builders skip malformed rows (a
  null milestone, a non-wei amount, an out-of-range
  percent) instead of taking the export or dialog
  down, and announced wallet info is bounded at
  announce time -- an over-long or malformed rdns is
  refused, the name is capped, and only a bounded
  data-image icon renders. SDK: `buildStatement`
  refuses malformed deal views as `bad_input` instead
  of throwing raw type errors or emitting rows its own
  CSV exporter then refuses; a mistyped CLI flag
  reports the unknown option (with a suggestion) even
  at the end of the line instead of "needs a value";
  and file paths in `--*-file` / `--out` errors are
  truncated like every other caller-supplied name.
- Round 58 audit (contract 227, backend 426, SDK/CLI 246,
  frontend 156 tests; 1055 total; interface version 22,
  still 81 public methods): three audit lines, no new
  method. Contract: the anti-churn caps no longer trap the
  safe-direction exit they guard -- withdrawing a bid at
  the revision cap, clearing an availability mark at the
  change cap, and cancelling a pending spending-limit
  raise or entering the emergency freeze at the change
  cap all land even when the cap is spent, each still
  recording its instant so the exemption cannot cycle and
  a stale bid, a locked-out seller or an unstoppable raise
  cannot be what a spent allowance leaves behind; and
  overdue reminder rows (delivery, review, judging, seller
  confirmation, pause) name `claim_timeout`, the call that
  can still land, instead of the pre-deadline action that
  would only revert, with a judge row at the failure cap
  naming it even before its deadline. The backend, SDK
  and web derivations replay the identical exemptions and
  overdue naming, `safeExitActions` names interface 22 in
  the capability table, and the supported version moves
  to 22. Backend: `Accept` charset parameters are judged
  by value against the UTF-8 representation actually
  served, so a range naming only a non-UTF-8 charset is
  refused and a refusal of one no longer outvotes a bare
  range that accepts what is sent; a zero-delay webhook
  retry re-reads the subscription instead of looping on
  the object captured before the first attempt, so a
  url/secret rotation landing during that attempt is
  honoured by the retry; and the statement / audit-log
  CSV ISO columns survive timestamps past the ISO range
  instead of throwing and failing the whole export. Web
  app: i18n interpolation substitutes values literally in
  one pass, so `$'` / `$$` in a value no longer splice or
  collapse and a placeholder inside an earlier value stays
  literal; the CSV/ICS exporters survive malformed rows
  (null entries, timestamps past the Date range) without
  injecting a second calendar event through a crafted id;
  the CSV formula defence disarms BOM/zero-width-prefixed
  and `|` / `%` / full-width openers; and the review and
  bid builders skip malformed entries instead of taking
  the panel down. SDK: the offline exporters refuse
  malformed rows as `bad_input` instead of throwing raw
  type/range errors, `remindersToIcs` judges its UID
  fields and deadline so a crafted id cannot inject a
  second event, the CSV formula defence matches the web
  app's, and an inapplicable CLI boolean flag refuses at
  any value -- `--yes=false` on a read no longer slips
  past the rule `--yes` itself is refused by.
- Round 57 audit (contract 223, backend 423, SDK/CLI 242,
  frontend 152 tests; 1040 total; interface version 21,
  still 81 public methods): three audit lines, no new
  method. Contract: `withdraw_payments` regains its
  public write decorator (the duplicate sat on
  `batch_deal_actions`, so the pull-payment exit was not
  callable at all), batch item integers are bounded to
  the u256 range before anything runs (the JSON form is
  the one place an unbounded integer could enter), and
  price guidance / recommended deals count successful
  completions only -- every milestone accepted, judged
  or settled at an overall seller share of at least
  half, the successful class the rating floor uses. Deal
  state alone read a 0-percent settlement, the 50/50
  fallback, a partly-paid deal whose remainder timed
  out, was abandoned or was cancelled, and a judged-zero
  deal with a terminated remainder -- all SETTLED, all
  refunding the buyer most or all of the price -- as
  completions at the full agreed amount, so a pair could
  paint a category's suggested rate, and a seller's tag /
  repeat-buyer / amount history, with deals that paid the
  seller nothing; the version moves so clients can tell
  which sample definition a deployment serves. The
  backend, SDK and web derivations apply the identical
  test from the milestone record, the
  `successfulCompletionHistory` capability names
  interface 21 (the views themselves stay gated at 19 /
  20), and the web panels derive the successful-only
  answer from deal pages below 21 instead of reading a
  pre-21 view's wider sample. Backend: cancelling a
  subscription, clearing the cache or pruning phantoms
  partitions a deep webhook queue in one pass instead of
  re-filtering it per dropped id (and the fairness scan
  and the drain poll no longer walk or re-prune the
  whole backlog per delivery / poll, which was quadratic
  at the configured bounds); a duplicate activity `seq`
  whose copies disagree on actor / detail / timestamp /
  milestone is counted as a conflict instead of silently
  deduping to whichever copy came first (the detail is
  what address-filtered webhooks route on); and store
  queries reuse a bounded cache of prepared SQLite
  statements instead of preparing from scratch per call.
  Web app: accepting a fixed-price listing no longer
  throws a `ReferenceError` on a bare `floor` before the
  confirmation dialog opens; amount parsing and wei
  formatting bound their input, so a pasted or
  shared-URL hundred-thousand-digit fraction cannot
  freeze the tab (refused, never silently truncated --
  a cut would change the amount being signed); the batch
  dialog's confirmed set is re-judged against a fresh
  grouping before sending, so a deal that moved while
  the dialog stood open cannot settle at terms the
  dialog never showed; accepting a bid re-checks its
  note as well as its price, so a pitch revised under
  the open dialog is not accepted on the old pitch's
  say-so; and the spending-limits dialog names the
  connected account as the buyer it constrains, in both
  languages. SDK: wei strings from a read layer are
  length-judged before any `BigInt` conversion, so a
  malformed hundred-thousand-digit amount is refused
  rather than converted, and caller-supplied names --
  unknown field, method, network, CLI command / option
  -- are truncated before they are echoed into error
  messages and `param`, with plausible typos passing
  through unchanged.

### Added

- Round 56 recommended deals (contract 222, backend 415,
  SDK/CLI 236, frontend 147 tests; 1020 total): the
  ranked shortlist a seller opening the board gets,
  benchmarked on freelance-board best-match ordering.
  The board could be sorted newest, ending soon or by
  amount, but nothing ranked live listings by fit for
  the seller reading them. The contract now serves
  `get_recommended_deals(address, offset, limit)`
  (interface version 20, 81 public methods): every
  LISTED deal among the newest 500 that the address
  could still take or bid on -- not its own listing,
  not expired, no active bid of its own standing --
  scored out of 100, personal points (55) for category
  tags completed under or bid on, repeat buyers and an
  amount near the median completed amount (one buyer
  contributes at most three counted completions to the
  tag / amount history), generic points (45) for
  freshness, low bid competition and listing runway,
  each row naming its reasons and a cold or zero
  address ranking generically. Pure read, gates
  nothing, moves no funds: the web app adds the
  Recommended for you panel above the board (seller
  address or connected wallet, score and reasons per
  row, one-click view on the board, English/Chinese,
  deriving the identical ranking from deal pages below
  interface 20); the backend adds
  `GET /api/users/:address/recommendations` (OpenAPI
  described) derived from the mirrored deals; the SDK
  adds offline `buildRecommendedDeals()` and
  `RECOMMENDATION_REASONS`, the shape-checked
  `recommendedDeals` read and `exportRecommendedDeals`
  derivation, the `recommendedDeals` capability, and
  the CLI `recommended --address` command.
- Round 55 price guidance (contract 219, backend 412,
  SDK/CLI 232, frontend 143 tests; 1006 total): the
  typical rate beside the budget box, benchmarked on
  freelance-board rate guidance. Pricing started from a
  blank amount field even though the board already held
  what similar work closed at. The contract now serves
  `get_price_guidance(tag)` (interface version 19, 80
  public methods): the agreed amount of deals that ran
  to completion (released / settled) among the newest
  500 deals, narrowed to one category tag when named
  (empty is the whole board) -- cancelled deals and
  live asking prices never enter, one buyer contributes
  at most three samples and a self-deal none, and a
  suggested amount (the median inside the interquartile
  range) stands only with at least five samples from at
  least three buyers, the raw statistics standing
  whenever the sample is non-empty. Pure read, gates
  nothing, moves no funds: the web app adds the create
  form's Typical price panel (optional tag, check,
  one-click amount fill, English/Chinese, deriving the
  identical guidance from deal pages below interface
  19); the backend adds `GET /api/price-guidance?tag=`
  (OpenAPI described) derived from the mirrored deals;
  the SDK adds offline `normalizePriceGuidanceTag()` /
  `buildPriceGuidance()`, the shape-checked
  `priceGuidance` read and `exportPriceGuidance`
  derivation, the `priceGuidance` capability, and the
  CLI `price-guidance [--tag TAG]` command.
- Round 54 saved searches (contract 216, backend 409,
  SDK/CLI 228, frontend 138 tests; 991 total): the named
  board search freelance boards let a seller keep,
  benchmarked on saved-search bookmarks. The board could
  be filtered by query, tag, state, sort and amount, but
  every visit re-typed the same filter set. The contract
  now serves `save_search(name, query, tag, state, sort,
  min_amount_wei, max_amount_wei)` /
  `delete_saved_search(name)` /
  `get_saved_searches(address, offset, limit)` (interface
  version 18, 79 public methods): exactly the board's
  filter set, at least one criterion standing, saving
  under a standing name revising it in place, at most 20
  per address, no two with the same criteria, changes
  capped at 60 per rolling 30 days. Public, reserves
  nothing and moves no funds; the activity detail carries
  name/query hex-encoded with the filter fields so the
  other layers replay the identical list: the web app
  adds min/max amount bounds to the board tools and page
  URL plus the Saved searches panel (save the current
  filters, apply or delete in one click, English/Chinese,
  capability-gated below interface 18); the backend adds
  `GET /api/users/:address/saved-searches` (OpenAPI
  described) with each row's ready-made `api_path` and
  owner-routed webhooks; the SDK adds offline
  `normalizeSavedSearch()` / `buildSavedSearches()` /
  `savedSearchApiPath()`, planned `saveSearch` /
  `deleteSavedSearch` writes (revalidated at execution),
  the `savedSearches` capability, and the CLI
  `saved-searches` / `save-search` / `delete-search`
  commands.
- Round 53 deal category tags (contract 213, backend 406,
  SDK/CLI 223, frontend 133 tests; 975 total): the
  classification freelance boards filter by, benchmarked
  on marketplace category tags. A listing could only be
  found by keyword-guessing its title and criteria, so a
  seller looking for one kind of work scanned everything.
  The contract now serves `set_deal_tags(deal_id,
  tags_json)` / `get_deal_tags(deal_id)` (interface
  version 17, 76 public methods): the buyer classifies a
  live deal with up to five canonical labels (2-24
  characters of lowercase letters, digits and single
  inner hyphens, stored sorted, duplicates refused, an
  empty list clears), only while the deal is live -- a
  closed deal's tags are its final record -- with changes
  capped at 20 per deal. Tags ride in every deal view and
  the repeat template, gate nothing and move no funds,
  and the activity detail carries the standing set so the
  other layers replay it: the web app shows filter chips
  with the buyer's editor and an exact board tag filter
  in the page URL (English/Chinese, capability-gated
  below interface 17); the backend mirrors the labels
  into the deal payload, adds `GET /api/deals/:id/tags`
  (OpenAPI described) and exact `?tag=` discovery on
  `/api/deals` and `/api/open`; the SDK adds offline
  `normalizeDealTags()` / `buildDealTags()` /
  `exportDealTags()`, a planned `setDealTags` write
  (revalidated at execution), the `dealTags` capability,
  and the CLI `tags` / `set-tags` commands.
- Round 52 buyer spending limits (contract 209, backend 404,
  SDK/CLI 218, frontend 128 tests; 959 total): the card-style
  ceiling an agent wallet signs under, benchmarked on bank
  card limits and their delayed increases. A buyer handing a
  wallet to an agent had no on-chain bound on what that key
  could fund -- one misbehaving or compromised session could
  escrow the whole balance into deals before anyone noticed.
  The contract now serves
  `set_buyer_spending_limits(per_deal_max_wei,
  window_max_wei)` / `clear_buyer_spending_limits()` /
  `get_buyer_spending_limits(address)` (interface version 16,
  74 public methods): a per-deal cap and a rolling-24-hour
  cap over gross funded amounts (zero disables a dimension),
  enforced in the one creation funnel -- named, milestone,
  open and budget-range-at-its-top creations all revert past
  either cap, naming the cap that binds. Spend is recorded
  in hourly buckets whether or not a cap stands, so a cap set
  mid-window counts the spend already inside it, and refunds
  never restore allowance. Lowering a cap (including the
  first one) lands at once; raising or clearing one pends
  24 hours as a public pending pair, so the constrained key
  cannot lift its own ceiling and spend in the same session;
  naming the standing caps cancels a pending raise, a cap
  below the minimum escrow freezes new deals as an emergency
  stop, identical repeats revert, and changes cap at 20 per
  rolling 30 days. Deals already funded keep their clocks,
  and the caps ride on buyer stats. Creation entries now
  carry `amount_wei` so the other layers replay the window:
  the web app adds the My Deals spending-limits panel (caps,
  usage, pending change with cancel, English/Chinese,
  capability-gated below interface 16) and a pre-signing
  check in the create form; the backend adds
  `GET /api/buyers/:address/spending-limits` (OpenAPI
  described) with caps on buyer stats and address-filtered
  webhooks; the SDK adds offline
  `buildBuyerSpendingLimits()` /
  `exportBuyerSpendingLimits()`, planned
  `setBuyerSpendingLimits` / `clearBuyerSpendingLimits`
  writes (revalidated at execution), the
  `buyerSpendingLimits` capability, and the CLI
  `spending-limits` / `set-spending-limits` /
  `clear-spending-limits` commands.
- Round 51 seller availability (contract 205, backend 400,
  SDK/CLI 214, frontend 124 tests; 943 total): the vacation
  mode freelance marketplaces standardize on. A seller who
  was away kept receiving named deals, bid awards and
  confirmations they could not honour, and buyers learned
  only from a lapsed acceptance window. The contract now
  serves `set_seller_availability(unavailable_until, note)`
  / `clear_seller_availability()` /
  `get_seller_availability(address)` (interface version 15,
  71 public methods): the return time sits 1 hour to 90
  days out, the optional public note caps at 280
  characters, an identical repeat and clearing nothing
  live revert, changes cap at 20 per rolling 30 days, and
  the mark lapses by itself. While it is live no new
  commitment can form with that seller -- `create_deal` /
  `create_milestone_deal` naming them, `accept_deal`,
  `accept_open_deal`, `place_bid` and `accept_bid`
  awarding them all revert -- while deals already
  accepted keep their delivery, review and dispute clocks.
  The state rides on seller stats and every deal view, and
  the activity detail carries the note hex-encoded so the
  other layers replay it unambiguously: the web app adds
  the My Deals away panel (days + note, clear, English/
  Chinese, capability-gated below interface 15), return
  dates on seller profiles and deal cards, and a
  pre-signing check in every commitment flow; the backend
  adds `GET /api/sellers/:address/availability` (OpenAPI
  described) with availability on seller stats and
  address-filtered webhooks; the SDK adds offline
  `buildSellerAvailability()` / `exportSellerAvailability()`,
  planned `setSellerAvailability` / `clearSellerAvailability`
  writes (revalidated at execution), the
  `sellerAvailability` capability, and the CLI
  `availability` / `set-availability` /
  `clear-availability` commands.
- Round 50 bulk deal actions (contract 202, backend 395,
  SDK/CLI 210, frontend 118 tests; 925 total): one
  housekeeping action over many deals in one transaction,
  benchmarked on the select-and-act bulk actions of
  marketplace inboxes. Every cancel, expiry sweep and
  delivery acceptance was one signature per deal, so an
  agent running dozens of deals paid dozens of round
  trips for routine housekeeping. The contract now serves
  `batch_deal_actions(action, items_json)` (interface
  version 14, 68 public methods): `cancel` (the buyer's
  unilateral cancel), `expire` (whichever listing /
  seller-accept / pause deadline lapsed) or
  `accept_delivery` (each milestone named at the delivery
  version read) over up to 20 deals, best-effort per deal
  -- an ineligible deal (wrong party, closed, not yet
  expired, stale version, duplicate, unknown id) reports
  `ok: false` with the single-deal method's reason in the
  `{action, succeeded, failed, results}` return instead
  of reverting the settlements around it, and only a
  malformed batch reverts, before anything runs. The
  single-deal methods and the batch share the same
  internal check-and-settle paths, so eligibility and
  money movement cannot drift. The other layers derive
  the identical eligibility groups from deal views, so
  they also work against the older live deployment (only
  settling needs interface 14): the web app shows a Bulk
  actions bar on My Deals (counts, totals, confirm dialog
  listing every deal, one transaction per 20,
  English/Chinese, capability-gated below interface 14);
  the backend adds `GET /api/users/:address/batch-actions`
  with ready-made chunks whose `items_json` is the exact
  contract argument (OpenAPI described); the SDK adds
  offline `buildBatchActions()` / `exportBatchActions()`,
  planned `batchDealActions` writes (revalidated at
  execution), the `batchDealActions` capability, and the
  CLI `batch-actions` / `batch` commands.
- Round 49 budget-range listings with seller bids (contract
  198, backend 392, SDK/CLI 206, frontend 115 tests; 911
  total): price discovery on the open board, benchmarked on
  the budget-range posting and proposal flow of freelance
  marketplaces. An open listing was fixed-price only, so the
  first seller to accept locked the job at the full funded
  amount and the buyer never saw a competing price or pitch.
  The buyer can now fund the top of a budget range and name
  its bottom (`create_open_deal_with_budget_range`, interface
  version 13, 67 public methods); sellers place one standing
  bid each inside the range with a public pitch note
  (`place_bid`, revisable in place, `withdraw_bid` to step
  back), and the buyer awards the job to the bid they pick
  (`accept_bid`): milestones rescale to the winning price in
  proportion with the last stage taking the rounding
  remainder, the difference from the funded top refunds to
  the buyer at once (through the claimable fallback if the
  push fails), and the other bids close as not selected.
  The rating floor is checked at bid placement and again at
  acceptance, the plain accept path refuses a budget
  listing, cancelling or expiring one closes its book, and
  `get_bids` serves the book (a fixed-price deal returns it
  empty). The other layers carry the same book: the web app
  posts a range from the create form and shows standing bids
  lowest first with place / revise / withdraw / accept
  actions (English/Chinese, capability-gated below interface
  13); the backend mirrors the range and bids in the deal
  payload, adds `GET /api/deals/:id/bids` with standing-price
  bounds (OpenAPI described), and routes bid webhooks to the
  bidder and the winner; the SDK adds `bids()` /
  `exportBids()` / `buildBids()`, planned
  `placeBid` / `withdrawBid` / `acceptBid` writes and a
  budget-range `createOpenDeal`, the `budgetRangeBids`
  capability, and the CLI `bids` / `bid` / `withdraw-bid` /
  `accept-bid` commands plus `create-open --budget-min-gen`.
  A repeat deal re-posts the range (funding the top again,
  split rescaled back up) while a rehire keeps the agreed
  price.
- Round 48 deadline reminder schedule (contract 194, backend
  388, SDK/CLI 201, frontend 107 tests; 890 total): the
  deadlines one party must act on, named before they lapse,
  benchmarked on the due-date reminders escrow and freelance
  platforms send ahead of a delivery, review or offer expiry.
  The actionable feed only surfaces a deadline once it has
  passed, when the choice it guarded may already be gone.
  The contract now serves `get_deadline_reminders(address,
  horizon_seconds, offset, limit)` (interface version 12, 62
  public methods): listing and pause expiry, seller
  confirmation, delivery, review, dispute response and
  judging, cancel and settlement offers, and the
  written-review windows, soonest first, each with its kind,
  role, action, deadline, seconds remaining, urgency band,
  the reminder instants 7 days, 1 day and 1 hour ahead and
  the next one due, and the amount at stake; horizon 0 means
  30 days and is capped at 90, lapsed-but-actionable
  deadlines stay flagged overdue, and expired offers and
  review windows drop out rather than reminding a party to
  call a method that would revert. The other layers derive
  the identical schedule from the deals, so it also works
  against the older live deployment, and the reminder
  channel is a calendar file rather than a notification
  service holding a key: the web app shows the next 30 days
  on My Deals (English/Chinese) with a calendar (.ics)
  download covering 90 days, alarms at the three lead times;
  the backend adds `GET /api/users/:address/reminders`
  (`format=json|ics`, OpenAPI described, 413 past the export
  caps, cancel proposers now carried in the deal payload);
  the SDK adds `deadlineReminders()` for the on-chain view
  (shape-checked: actor, ordering, reminder instants),
  offline `buildReminders()` / `remindersToIcs()`,
  `exportReminders()`, the `deadlineReminders` capability,
  and the CLI `reminders` command (json/ics, `--out`).
- Round 47 deal audit trail export (contract 191, backend
  383, SDK/CLI 195, frontend 101 tests): one deal's complete
  chronological record as an exportable file, benchmarked
  on the transaction history / audit log escrow and work
  platforms hand a party when a deal is questioned. The
  global activity feed is newest-first and paginated for
  watching, and the statement export is money rows; neither
  answers "show me everything that happened on this deal,
  in order, and prove nothing is missing". The contract now
  links every entry naming a deal into a per-deal index and
  serves it as `get_deal_activity(deal_id, offset, limit)`
  (interface version 11, 61 public methods): oldest first,
  `total` counting the whole trail (also `activity_count`
  in the deal views), `complete` always true on-chain, and
  entries in the log's own shape -- the detail is what the
  log already records publicly, a delivery URL's origin,
  never a full signed URL or an excerpt. Deal-less entries
  (a claimable withdrawal, a follow) belong to no trail; a
  credited payout names its deal and rides in that trail.
  The other layers derive the identical trail from the
  activity log, so it also works against the older live
  deployment, flagging coverage they could not prove
  `complete: false` instead of dressing a partial record up
  as the whole audit: the web app puts Audit CSV / Audit
  JSON downloads on every deal card (interface-11 paging,
  global-log fallback, English/Chinese); the backend adds
  `GET /api/deals/:id/audit-log?format=json|csv` (OpenAPI
  described, `complete` false while the indexer owes
  entries, skipped records, or pruned below a floor, 413
  past the 10,000-entry export cap, `activity_count` in the
  deal payload); the SDK adds `dealActivity()` for the
  on-chain view (shape-checked: one deal, seq advancing),
  offline `buildAuditLog()` / `auditLogToCsv()`,
  `exportAuditLog()`, the `dealAuditLog` capability, and
  the CLI `audit-log` command (json/csv, `--out`).
- Round 46 saved sellers (contract 188, backend 379,
  SDK/CLI 190, frontend 96 tests): following a seller as a
  public on-chain bookmark, benchmarked on the saved-seller
  lists work platforms keep for repeat hiring. Hire-again
  reused a deal's terms, but nothing saved the seller
  themselves -- the shortlist lived in one browser's
  bookmarks, invisible to the account, the backend and
  agents. The contract now keeps a per-follower list
  (`follow_seller` / `unfollow_seller` / `get_following` /
  `is_following`, interface version 10, 60 public methods):
  at most 200 active follows, newest first, no self, zero or
  duplicate follows (checksum casing names the same seller),
  at most 20 follow cycles per pair so one pair cannot churn
  the activity log, and a maintained `follower_count` on
  seller stats. Following moves no funds, reserves no work
  and never feeds the score, weighted average or rating
  floor, so bookmarks cannot be farmed into standing; the
  events are deal-less activity (`seller_followed` /
  `seller_unfollowed`, detail `seller=<address>`). The other
  layers derive the identical list by replaying that
  activity, so it reads empty -- never wrong -- against the
  older live deployment: the web app puts Follow / Unfollow
  beside Hire on the seller profile (followers tile,
  capability-gated, English/Chinese) and lists the sellers
  you follow on your own profile; the backend adds
  `GET /api/users/:address/following` (OpenAPI described,
  `follower_count` in seller stats, mock bookmarks, and
  address-filtered webhooks matching both the follower and
  the followed seller); the SDK adds `following()` /
  `isFollowing()` for the on-chain views (shape-checked),
  offline `buildFollowing()` / `buildFollowerCount()`,
  `exportFollowing()`, the `sellerFollowing` capability and
  `followSeller` / `unfollowSeller` writes, mirrored by the
  CLI `following` / `follow` / `unfollow` commands. Two
  latent bugs fell out of wiring it up: SDK activity paging
  keyed pages by `deal_id`, so `allActivity()` mistook a
  deal's second event for a duplicate page (now keyed by
  `seq`), and the seller profile read its reviews and
  buyer-conduct results in swapped order.
- Round 45 delivery version history (contract 185, backend
  374, SDK/CLI 184, frontend 92 tests): the submission record
  behind the standing snapshot, benchmarked on the version
  history work platforms keep for submitted deliverables.
  Until now a resubmission replaced the pinned evidence and
  the earlier version's hash vanished from every view -- the
  dispute filings and revision notes were append-only, but
  the delivery itself, the thing adjudication judges, was
  not. The contract now appends every landed submission to
  the milestone's `delivery_history` and serves it as
  `get_delivery_history(deal_id, milestone_index)`
  (interface version 9, 56 public methods): version,
  submission time, delivery round, resubmission /
  same-evidence flags (a same-evidence landing records its
  own time even though the review clock stands), delivery
  URL origin, note, primary evidence hash, every pinned
  page's origin and hash, and the file commitments --
  origins and hashes only, never a full signed URL or an
  excerpt, so the history is safe in every public view
  exactly as stored, and the deal views carry it on the
  milestone. It is append-only for the milestone's whole
  life (resubmission, revision, dispute and close never
  clear it; a failed submission lands no version) and
  bounded by the submission caps themselves (at most three
  versions in each of at most four rounds); `complete` is
  always true on-chain and `total` equals
  `delivery_version`. The same rows are derived from the
  deal view in the other three layers, so the timeline also
  works against the older live deployment -- there only the
  standing version is known, flagged `complete: false` with
  a `current_only` entry instead of dressed up as the whole
  record: the web app shows the version timeline on the
  milestone card (round / resubmission / same-evidence /
  standing marks, hash copy, incomplete-record note); the
  backend adds `GET /api/deals/:id/delivery-history`
  (OpenAPI described, history normalized with origins
  reduced and hashes carried whole or not at all, mock demo
  deal carrying two versions); the SDK adds
  `deliveryHistory()` for the on-chain view (shape-checked,
  origin-only enforced), offline `buildDeliveryHistory()`,
  `exportDeliveryHistory()`, the `deliveryHistory`
  capability (interface 9), and the CLI `delivery-history`
  command.
- Round 44 written seller reviews (contract 182, backend 370,
  SDK/CLI 179, frontend 88 tests): the trust surface numbers
  alone do not provide, benchmarked on the written feedback
  freelance and escrow platforms tie to completed work. The
  contract gains `leave_review(deal_id, milestone_index, text)`,
  `reply_to_review(deal_id, milestone_index, text)` and
  `get_seller_reviews(address, offset, limit)` (interface
  version 8, 55 public methods): once a milestone's result is
  recorded (`result_recorded`, set where the seller's result is
  booked -- an unstarted milestone refunded by abandonment
  records nothing and cannot be reviewed) the buyer may leave
  one written review of up to 1,000 characters within 90 days
  of the close, and the seller may answer it once within 90
  days of the review. Both are permanent and immutable, carry
  no star rating, and never move the seller's score, weighted
  average or rating-floor standing, so wash reviews cannot
  farm reputation; the feed serves each review beside its
  recorded outcome, overall seller percent and original
  amount, newest first from a maintained per-seller index,
  and `get_seller_stats` gains `review_count`. Activity gains
  `review_left` / `review_replied` (outcome detail, never the
  text). The same feed is derived from the deal views in the
  other three layers, so profiles stay readable against the
  older live deployment: the web app shows reviews on the
  seller profile (on-chain feed when available, history
  derivation otherwise) and on the milestone card, with
  capability-gated (`sellerReviews`, interface 8) Leave
  review / Reply to review actions and draft-stashed modals;
  the backend adds `GET /api/sellers/:address/reviews`
  (OpenAPI described, `review_count` in seller stats); the
  SDK adds `sellerReviews()` for the on-chain view
  (shape-checked), offline `buildSellerReviews()` /
  `milestoneResultRecorded()`, `exportSellerReviews()`,
  `leaveReview` / `replyToReview` write plans, and the CLI
  `reviews` / `leave-review` / `reply-review` commands.
- Round 43 deal template / repeat deal (contract 178,
  backend 366, SDK/CLI 173, frontend 83 tests): repeat work
  no longer starts from a blank form, benchmarked on the
  rehire / duplicate-job flow freelance and escrow platforms
  provide. The contract gains `get_deal_template(deal_id)`
  (interface version 7, 52 public methods): the reusable
  creation terms of one deal -- kind (how it started),
  title, criteria, assigned seller, the milestone split at
  original amounts (a partial release shrinks the live
  remainder, never the template; the split adds up to
  `total_amount_wei`), delivery/review windows, and for a
  deal that started as an open listing its listing window
  and rating floor -- with state, evidence and dispute
  history stripped. The same terms are derived from the
  deal view in the other three layers, so reuse also works
  against the older live deployment: the web app adds Hire
  again / Reuse terms on every deal card (prefills the
  create form for review, confirms before replacing a
  draft, re-posts open instead of hiring yourself, exact
  non-preset windows/floors kept as their own select
  options and in the saved draft); the backend adds `GET
  /api/deals/:id/template` (OpenAPI described); the SDK
  adds `dealTemplate()` for the on-chain view
  (shape-checked, split invariant enforced), offline
  `buildDealTemplate()` / `templateCreateInput()` (a
  ready-to-plan create input, assigned or open), the
  `dealTemplate` capability (interface 7), and the CLI
  `template` command (`--deal-id`, `--mode assigned|open`,
  `--seller`; prints terms plus create input, sends
  nothing).
- Round 42 statement export (contract 175, backend 362,
  SDK/CLI 169, frontend 80 tests): the milestone ledger a
  party reconciles against, benchmarked on the transaction-
  history export escrow and freelance platforms provide.
  The contract gains `get_user_statement(address, offset,
  limit)` (interface version 6, 51 public methods): one row
  per milestone as buyer or assigned seller, newest deal
  first, the original amount split into paid-to-seller /
  refunded-to-buyer / still-locked -- partial releases
  counted as paid from the moment they land, a closed
  remainder split at its closing percent, a cancelled
  remainder refunded in full -- so the three columns always
  add up, with whole-history role totals on every page.
  The same rows are derived from the per-user deal pages in
  the other three layers, so the export also works against
  the older live deployment: the web app adds Export CSV /
  JSON in My Deals (full history paged in first, filters do
  not narrow it, an incomplete fetch is announced instead
  of silently truncating); the backend adds `GET
  /api/users/:address/statement` (JSON, or a CSV download
  with GEN columns, ISO dates and formula-injection-safe
  text cells; `role` and inclusive `created_from` /
  `created_to` filters, totals over the rows kept, a
  10,000-deal cap answered `413 export_too_large`, `Accept`
  judged against the requested form, OpenAPI described);
  the SDK adds `statement()` for the on-chain view
  (shape-checked, split invariant enforced),
  `exportStatement()` / offline `buildStatement()` /
  `statementToCsv()`, the `userStatement` capability
  (interface 6), and the CLI `statement` command
  (`--format json|csv`, `--role`, `--created-from/to`,
  `--out PATH`; raw CSV on stdout without `--out`).
- Round 41 contract pass (contract 172 tests): dispute
  history is append-only for the milestone's whole life —
  reasons join responses and replies in a never-cleared
  history (`dispute_reason_history`), withdrawing and
  re-opening a dispute (directly or after a revision round)
  resets only the live exchange and its per-dispute
  allowances, and the judge prompt reads every filing ever
  made in order, so a withdrawn admission, claim or reason
  cannot be taken back out of adjudication. Reputation
  buckets follow the outcome: a timeout, abandonment or
  recorded cancellation always feeds the weighted
  average's failure bucket and contributes at most 49
  percent to the plain and weighted averages, even when a
  partial release already paid most of the milestone
  before the remainder closed that way — the paid share
  still stands in `overall_seller_percent` and the lifetime
  earned total, but partial-then-abandon (or ghosting a
  revision deadline, or agreeing to cancel) can no longer
  score as a near-full success or hide behind a saturated
  per-buyer success cap. Judged, settled, accepted and
  fallback results are unchanged.
- Round 41 backend pass (backend 358 tests): the webhook
  retry schedule is hour-scale by default — 10 attempts,
  first delay cap 60 seconds doubling to a one-hour ceiling,
  spanning roughly 2-4 hours instead of 5-10 minutes — and
  the configuration bounds allow a day-scale schedule (20
  attempts, one-hour first delay, one-day delay ceiling,
  `Retry-After` honoured up to the same ceiling). A delivery
  dropped at the pending cap now retains its full payload in
  the pruned finished log and can be redelivered once the
  queue drains; only a dropped row written before payload
  retention still answers `409 delivery_dropped`. `GET
  /metrics` gains domain metrics next to the request
  counters, in both the JSON `domain` block and the
  Prometheus `agent_escrow_*` series: webhook queue depth
  (with the pending/delivering and in-process splits),
  oldest pending age, cumulative created/delivered/failed/
  dropped delivery counters persisted across restarts
  (schema v11, seeded from the retained log on upgrade),
  and sync lag in seconds and activity entries. The backend
  mirror also follows the round's contract rules above:
  normalization keeps the append-only dispute filing
  histories (`dispute_reason_history` /
  `dispute_response_history` / `dispute_reply_history`,
  always materialized, empty on older deployments) instead
  of dropping them at the payload whitelist, with the
  OpenAPI milestone schema and the mock source carrying the
  same shape; and seller-stats recomputation caps a timeout,
  abandonment or recorded cancellation at 49 percent in the
  plain and weighted averages and routes it to the weighted
  average's separate 50 GEN per-buyer failure bucket (the
  success bucket stays 10 GEN), even after a majority partial
  release, while `overall_seller_percent` and the lifetime
  earned total still state what was paid.
- Round 41 frontend/SDK pass (SDK/CLI 164, frontend 77
  tests): capability probe -- the web app reads
  `interface_version` from `get_stats` at startup (absent
  field reads as the pre-versioning deployment, an
  unanswered probe disables nothing) and shows actions the
  deployment cannot run (partial release, dispute reply and
  the claimable fallback below interface 3, review
  extension below 4, seller-proposed mutual cancel below 5)
  disabled with the reason on the button and beside the
  action group, in both languages, instead of offering
  them into a revert; the version banner follows the probe
  and hides on a current deployment. The SDK gains the same
  probe as `capabilities()` / `assertInterface(feature)`
  (plus offline `capabilitiesFromStats` /
  `assertInterfaceVersion` and the
  `FEATURE_MIN_INTERFACE_VERSION` table), refusing with
  code `unsupported_interface` before anything is sent;
  `waitForTransaction(hash)` as the public recovery query
  for a known hash -- same finalization wait and execution
  verification as a write's own wait, read-only, every
  failure carrying the hash; and `webhooks.verify()` for
  receivers -- HMAC-SHA256 over `<timestamp>.<raw body>`,
  freshness tolerance (default 300s), constant-time
  comparison, exact raw bytes only (a parsed object is
  refused), answering true/false without ever throwing on
  malformed input.
- Round 40 benchmark pass: containerised backend deployment
  (`backend/Dockerfile`, `.dockerignore`, root
  `docker-compose.yml`) — production image on Node 22 Alpine,
  unprivileged user, SQLite state on a named volume, loopback
  publishing, read-only root filesystem with dropped
  capabilities, `/health` healthcheck, and a CI job that builds
  the image on every change.
- Round 39 benchmark pass (contract 170, backend 344,
  SDK/CLI 151, frontend 73 tests): dispute filings are
  append-only for adjudication (response/reply history is
  fed to the judge in order, revisions cannot erase an
  admission), the by-user deal page walks only the returned
  slice, and interlinear/Mongolian format controls are
  handled like other invisible text. Backend parses ETag
  lists per RFC 9110, refuses silently-ignored preconditions
  on create/simulate, filters activity by deal_id -1,
  rejects zero-address and fragment-bearing webhook inputs,
  and fixes content-negotiation specificity. The SDK bounds
  error sanitization cost, hardens error objects against
  prototype rewriting, rejects overlapping auto-pagination
  and inconsistent deal amounts, and refuses silently
  rewritten RPC URLs. The web app accepts full-width
  numerals in modal fields, names repeated controls for
  screen readers, announces new-tab links, ticks activity
  relative times, and adds radio-group arrow-key support.
- Round 38 benchmark pass (contract 167, backend 333,
  SDK/CLI 141, frontend 66 tests): a deal partially paid
  before a refund path closes now settles instead of
  cancelling, with the overall seller share mirrored;
  same-evidence resubmission no longer wipes the other
  side's live settlement offer; extending the delivery
  deadline extends a live seller cancel request's expiry
  (capped at filing + 3 days). Backend RPC retries walk
  the error cause chain and honour Retry-After, webhook
  test/redeliver evaluate If-Match preconditions (412
  carries the current ETag), bare `+json` media types are
  refused, webhook signature verification fails closed on
  malformed tolerance/timestamps, and forged amount
  cursors are rejected. The SDK redacts secrets from error
  messages, refuses out-of-range private keys and
  whitespace-rewritten RPC URLs offline, bounds numeric
  input length, stops mutating transport objects, checks
  read-shape invariants, and fails auto-pagination on
  duplicate or oversized pages. The web app hands keyboard
  focus over when controls remove themselves, keeps toast
  hover/focus holds independent, associates notification
  form errors with their fields, offers a reload action on
  startup failure, and accepts full-width numerals in
  amounts and search.
- Round 37 benchmark pass (contract 164, backend 323,
  SDK/CLI 132, frontend 60 tests): IPv6 special-use ranges
  (benchmarking, IETF protocol assignments and other
  non-global space) are refused as delivery hosts, matching
  the IPv4 side. Backend request-target handling refuses
  absolute-form authority/Host mismatches, route alias
  spellings, unknown `Expect` (417), `CONNECT`, non-UTF-8
  charsets and invalid UTF-8 bodies, and webhook receivers
  must be global-unicast FQDNs or public IPs. SDK/CLI usage
  errors surface before missing-dependency or key checks
  with flag-named params, long-text files are size-bounded
  UTF-8, and error objects cannot rewrite their own
  name/code/message. The web app fixes contract-error
  mapping order (window lengths, not-yet-expired deadlines,
  either-party actions), keeps the error banner in the
  selected language, and formats durations, timestamps and
  counts readably.
- Round 36 benchmark pass (contract 163, backend 311,
  SDK/CLI 120, frontend 56 tests): lone surrogates and other
  unencodable text can no longer be planted in criteria,
  notes or dispute text to sabotage adjudication into the
  50/50 fallback. Backend webhook delivery settles on a
  `101 Switching Protocols` reply instead of hanging forever
  and leaking its concurrency slot, enforces its own
  deadline, and recovery paging no longer skips outbox rows
  behind orphans. The web app sorts the board by each deal's
  current-state deadline, labels truncated settled scans
  honestly, confirms irreversible subscription deletion,
  keeps drafts with over-limit text, and keeps notification
  status text in the selected language.
- Round 36 SDK/CLI and documentation pass (SDK/CLI 120
  tests): deal reads normalize the live v3 deployment's
  numeric `amount_wei` from the exact `total_amount_wei`
  string instead of rejecting every deal read against the
  default contract; structured error `param` names a real
  input field (never prose such as "escrow" or "unknown")
  and is typed and documented; `checkPlan` refuses
  non-object and unknown-field plans as `bad_plan`;
  `createAgentEscrowClient` validates the contract address,
  account, injected clients and key shape before loading
  genlayer-js, so a malformed value is not masked by
  `missing_dependency`. The CLI gains `--note-file` for
  deliver/revise, per-command help no longer advertises the
  read-only `--read-retries` on writes, `help version` /
  `help help` answer instead of erroring, `claimable`
  echoes the canonical lowercase address, an explicitly
  empty `AGENT_ESCROW_PRIVATE_KEY` no longer falls back to
  a generic `PRIVATE_KEY`, and a malformed environment key
  is a usage error (exit 2). Type definitions catch up with
  interface version 5 (`cancel_requested_by`,
  `review_timeout_released`, dispute/settlement/cancel
  milestone fields, evidence redaction in every view), the
  package ships its LICENSE, and the README / API /
  contract-API / architecture docs now list
  `extend_review_deadline`, the partial-release, dispute-reply
  and claimable surfaces, symmetric mutual cancellation, and
  current test counts.
- Round 35 benchmark pass (contract 160, backend 301,
  SDK/CLI 112, frontend 48 tests): an exhausted judge
  fallback cannot shortcut a re-dispute evidence period,
  delivery extension clears only the buyer's own cancel
  request, deal verdict mirrors carry the overall share
  after partial release, and the judge prompt discounts
  textual self-claims. Backend chain reads carry Age /
  X-Snapshot-At freshness headers (Warning 110 when stale),
  API-key strength is enforced whenever a key is set, and
  request decompression is capped at two layers. The SDK
  rejects a write client whose signer differs from the
  account, validates object-shaped read results, and the
  CLI strips a leading BOM from text files; the web app
  rechecks account and chain immediately before signing,
  guards modals on the wrong chain, and shows timezone
  offsets on deadlines.
- Round 34 benchmark pass (contract 156, backend 296,
  SDK/CLI 107, frontend 44 tests): the judge prompt teaches
  the partial-release conversion (grade the whole milestone,
  return the remainder share) so the released portion cannot
  be paid twice, and buyer dispute-lost records read the
  overall share like seller success does. Documented method
  counts corrected to the real 50 (35 write, 16 view) with a
  drift-guard test. Backend idempotency hashes cover
  `If-Match` / `If-None-Match`, so a keyed retry under a
  different precondition conflicts instead of replaying past
  the declared lock; API-key comparison hashes both sides.
  SDK validation errors carry a structured `param`; the CLI
  reads long text and milestones from `--criteria-file` /
  `--milestones-file` / `--reason-file` / `--response-file` /
  `--reply-file` and reports JSON error detail. The web app
  declares `color-scheme: dark`, stops double-announcing the
  seller-address error, and traps focus over modal links.
- Round 33 benchmark pass (contract 155, backend 295,
  SDK/CLI 105, frontend 43 tests): a seller dispute response
  freezes once the buyer reply is filed, so the text the reply
  answers cannot be swapped for an unanswered claim before
  adjudication. Backend conditional reads honour `If-Match`
  before `If-None-Match` (412 on stale or weak tags, documented
  in OpenAPI). The web app wires interface v5 mutual cancel
  correctly: either party can propose, only the proposer
  withdraws, only the other side approves, with per-side caps.
- Round 32 benchmark pass (contract 154, backend 291,
  SDK/CLI 105, frontend 39 tests): interface v4 is wired end to
  end (SDK/CLI `extendReviewDeadline` / `extend-review`, web app
  seller review-extension flow and locked/paid-out amounts);
  contract interface version 5 keeps granted review extensions
  across dispute withdrawal, allows partial release of the
  undisputed share during a dispute, and lets either party
  propose a mutual cancel. Backend accepts Bearer auth alongside
  the API-key header, decodes compressed request bodies with a
  decompression cap, completes Link pagination (`prev`/`first`),
  returns ETags on writes, and honours `If-None-Match` write
  preconditions.
- Round 31 benchmark pass (contract 151, backend 285,
  SDK/CLI 98, frontend 32 tests): sellers can grant a capped
  review-deadline extension (`extend_review_deadline`, interface
  version 4); deal views carry `locked_amount_wei` /
  `paid_out_amount_wei`; a majority partial release no longer
  pauses the deal when the judged remainder is 0%; post-expiry
  cancels no longer count as buyer cancellations. Backend adds
  RFC 9110 Accept negotiation (406), gzip for large conditional
  reads with per-encoding ETags, `Link: rel="next"` pagination,
  `Location` on 201/202, and single webhook-delivery reads.
  SDK/CLI suggest near-miss names (`did you mean`), expose an
  `onReadRetry` observability hook, and gain `--compact` JSON;
  the web app focuses board search with the `/` shortcut.
- Round 30 integration pass (contract 147, backend 277,
  SDK/CLI 93, frontend 31 tests): interface v3 methods are
  wired end to end — SDK/CLI `releasePartial`,
  `replyToDisputeResponse`, `withdrawPayments` and a
  precision-safe `claimable` read; web app partial-release,
  dispute-reply and claimable-withdrawal flows in both
  languages; backend indexes the four new activity actions,
  original/partial amounts and `total_claimable_wei` without
  poisoning partially released deals.
- Round 29 benchmark pass (contract 147, backend 272,
  SDK/CLI 84, frontend 30 tests): contract gains pull-payment
  fallback for failed pushes (`claimable` ledger,
  `withdraw_payments`), one-shot partial release of the
  undisputed share during review, and a buyer reply step in
  dispute evidence exchange; evidence-prefix dedupe and verdict
  confidence validation tightened; interface version 3.
  Backend rate-limits pre-routing rejections, honours
  Idempotency-Key and If-Match on PATCH/DELETE, rejects
  duplicate JSON fields, and stamps webhook attempts. SDK
  redacts more secret shapes, normalizes receipt enums, caps
  ids at uint256, freezes exported constants, and aligns CLI
  amount flags. Web app validates broadcast hashes and fee
  estimates before persisting or sending, checks consensus
  failure, and hardens deep links, amounts and URL trimming.

- Round 28 benchmark pass (contract 141, backend 261,
  SDK/CLI 78, frontend 23 tests): settlement offers can no
  longer stall keepers indefinitely — third-party pause is
  capped at a cumulative 3-day budget per milestone that
  revoke/re-propose cycles cannot reset; public views and
  activity now expose only the delivery URL origin (path
  tokens stripped, full URL kept in storage for judging);
  review windows start at 24 hours so silence-acceptance
  cannot be sprung in an hour. Backend validates the Host
  header (ALLOWED_HOSTS, DNS-rebinding defense), actionable
  marks settlement-restricted review/judge timeouts, buyer
  stats survive 40k-deal buyers, and search indexes only
  whitelisted text with deduped, capped query words. SDK
  requires a dispute reason, duplicate fingerprints fold
  address case and equivalent variants, in-flight merges
  honour each caller's wait semantics, errors stay typed,
  CLI usage errors exit 2, and the web app counts code
  points and shares clean URLs.
- Round 27 benchmark pass (contract 137, backend 251,
  SDK/CLI 72, frontend 21 tests): backend serves a machine-
  readable OpenAPI 3.1 document at `GET /api/openapi.json`
  (21 paths, 24 operations, enums imported from the same
  lists the router validates against, drift-checked against
  the router's own OPTIONS answers). SDK gains client-level
  `timeoutMs` / `maxReadRetries` defaults (writes refuse the
  retry field and never auto-retry), auto-paging collectors
  (`allDeals` / `allOpenDeals` / `allDealsByUser` /
  `allActivity`, CLI `--all`), and structured `retryable` /
  `attempts` on `read_failed`. Web app gains a record-style
  print stylesheet (light palette, chrome and forms hidden,
  criteria unclamped, external URLs expanded) and
  `<time datetime>` semantics for deadlines and activity.
- Round 26 benchmark pass (contract 137, backend 248,
  SDK/CLI 67, frontend 19 tests): adjudication rejects any
  seller share off the five-step scale as a judge failure
  instead of rounding across reputation thresholds; a live
  mutual settlement offer now beats review/judge timeouts
  (third parties cannot front-run it with `claim_timeout` or
  `judge_delivery`, parties always can). Backend gains
  structured access logs with server-generated request ids, a
  `/metrics` endpoint (Prometheus text or JSON), an offset cap
  of 10000, security headers on every response including early
  400s, and rate-limit headers on success responses.
- CLI `--version` / `-v` (prints the package version) and
  per-command help: `agent-escrow <command> --help` /
  `agent-escrow help <command>` for all 36 commands, with the
  documented options checked against the parser at load time so
  help cannot drift. SDK README now documents the local `file:`
  install (the package is not on the npm registry) matching the
  `@agent-escrow/sdk` import, and `sdk/package.json` carries
  repository/homepage/bugs/keywords metadata.
- My Deals keyword search and a Needs-my-action toggle that
  combines with the role/state filters (it replaces the old
  needs-action entry in the state dropdown). Board and My Deals
  filter state syncs to the URL query string (defaults omitted),
  restores on reload, and follows back/forward navigation.
- Frontend unit tests (`make frontend-test`, in `make test` and
  CI): pure functions in `frontend/src/helpers.js` plus en/zh
  i18n key and placeholder consistency and literal `t("…")` /
  `data-i18n` reference checks.
- Backend `GET /api/actionable?address=&limit=&offset=`: every
  deal/milestone whose deadline has lapsed (listing,
  seller-accept, pause, delivery, review, judge) plus disputes
  whose evidence period/cooldown has elapsed, longest-overdue
  first, each naming the contract method that settles it
  (`claim_timeout` / `judge_delivery`), a `kind` (including
  `judge_first_attempt` and the exhausted-adjudication
  `judge_fallback`), the deadline that opened it, and whether a
  live settlement offer restricts it to the parties. Offset
  paging only (the set is a function of the clock); boundaries
  mirror the contract. The keeper/agent polling surface — the
  backend still only reads.
- Conditional reads on the backend: successful `GET`/`HEAD`
  responses carry a strong `ETag` (SHA-256 of the body) with
  `Cache-Control: private, no-cache`; `If-None-Match` (weak form
  and `*` accepted) answers a bodyless `304` while the
  representation is unchanged. Mutations and errors stay
  `no-store` with no validator.

### Changed

- Evidence redaction now covers `get_deal` too: every public
  contract view strips the delivery URL's query/fragment and
  empties the evidence excerpt (hash kept), so the single-deal
  view no longer bypasses the list redaction by sequential id
  enumeration. The backend applies the same redaction on
  ingest, whatever the source deployment sent. Adjudication
  still reads the stored snapshot; the parties exchange the
  full delivery link out of band.
- Adjudication copy unified with the contract's actual rules
  across README, architecture, user guide and the bilingual web
  app: responding to a dispute never unlocks judging early
  (unlock is the later of dispute + 24h and first response + 6h,
  capped at dispute + 30h), failure cooldowns double (1h/2h/4h),
  3 failures exhaust adjudication and unlock the 50/50 fallback
  at once, and a silent buyer releases in full with no
  adjudication. The web app now also surfaces that
  exhausted-adjudication fallback inside the judge window
  instead of offering a judging button the contract rejects.
- Known limitations documented as deliberate trade-offs, with
  the deferred designs named: push-only payouts with no
  pending-payment ledger (`__on_errored_message__` evaluated and
  not wired up — the handler receives only the refunded value,
  so amount-matching a refund to a payee risks crediting the
  wrong party; the real fix is a pull-payment ledger), and
  zero-cost disputes / zero-bond job acceptance (counterweights
  are reputational and structural; fees/bonds are deferred
  mechanism design). Suites: contract 134, backend 241,
  SDK/CLI 61.

- Incentive-alignment round: a lapsed review window no longer
  opens adjudication. `claim_timeout` on a delivered milestone
  past its review deadline releases it in full to the seller
  (activity `review_timeout_released`, outcome `accepted`,
  `review_timeout_released` set on the milestone) — silence
  counts as acceptance, so a buyer cannot use inaction to force
  a verdict, and no disputed mark lands on the seller. The old
  `review_timeout_disputed` action is no longer produced;
  historical activity entries from the older deployment still
  carry it, and the backend action filter and the frontend
  activity labels accept both spellings. New view
  `get_buyer_stats(address)` (45 public methods: 31 write,
  14 view) reports buyer conduct counters — cancellations the
  buyer initiated, review-window lapses, and disputes opened /
  lost / withdrawn — exposed end to end: SDK `buyerStats()` with
  `BuyerStats` types and a CLI `buyer` read command, backend
  `GET /api/buyers/:address` recomputed from the indexed
  activity log with the same rules (legacy timeout-dispute
  entries are not releases and their outcomes are not the
  buyer's dispute record), and a bilingual buyer-conduct
  summary beside the seller profile in the web app (hidden on
  deployments that predate the view). Backend race hardening:
  webhook disable/delete are judged and committed on fresh
  state before in-memory cancellation, delivery processing
  never records a result over a disabled subscription,
  interrupted final attempts recover, a failed snapshot apply
  rolls the cache clear back, and webhook/delivery cursors page
  by stable keys. SDK duplicate-send protection: identical
  in-flight plans merge into one broadcast, an
  already-broadcast (or unconfirmed) plan is refused unless
  `force` repeats it deliberately, writes serialize through
  broadcast with the wait outside the queue, and a write that
  times out in the queue is never sent. Web app: the
  review-timeout action, confirmation dialog and receipt now
  describe the full release to the seller instead of promising
  adjudication (the legacy disputed read-back is still reported
  honestly), and the hero/review-window copy states that
  silence counts as acceptance. Suites: contract 134, backend
  235, SDK/CLI 61.

### Fixed

- Adversarial-audit round: seller-rating count and amount caps are
  decoupled (small deals first no longer waste a buyer's counted
  value), sub-50-percent results always count in full toward the
  weighted average even after a buyer's cap saturates, an agreed
  cancellation after any delivery or dispute records a result,
  maximum-window and revision rounds can extend past the global
  cap by a bounded allowance, cancel/settlement proposal caps are
  per-milestone/per-round, milestone and file JSON reject
  duplicate keys and unknown fields, file names reject line
  breaks, evidence excerpts are hash-verified in sanitization,
  and third parties cannot force adjudication while a settlement
  offer is pending. Backend: inferred legacy activity totals no
  longer trigger chain resets, far-future webhook timers cannot
  overflow into immediate delivery, unindexed data routes answer
  a uniform 503 with `Retry-After`, search folds non-ASCII case,
  wei strings are canonicalized, and activity action filters are
  validated. SDK/CLI: ambiguous broadcasts are marked
  `unconfirmed`/`noRetry`, reads retry with signal pass-through
  and bigint validation, the CLI prints the transaction hash at
  broadcast, prototype-named inputs fail structurally, and
  amounts are capped at uint256. Web app: disconnecting cannot be
  undone by wallet events, create receipts never claim another
  buyer's deal, offline writes are refused before signing,
  degraded sections are labelled instead of showing dead buttons
  or stale numbers, seller-profile derivation applies the
  per-buyer cap, deal amounts prefer the exact string field,
  form validation mirrors the contract text rules, and delivery
  inputs warn against token-bearing signed URLs. Suites:
  contract 130, backend 222, SDK/CLI 47.

### Added

- Trust-and-version round: the contract rejects duplicate-content
  evidence pages (same pinned hash, or one excerpt a prefix of
  another across the 8,000/4,000-char caps), `get_stats` reports
  `interface_version` plus the seller-payout / buyer-refund split
  of `total_released_wei`, and the backend, SDK types and API docs
  carry those fields (absent/0 on the older v3 deployment). The web
  app shows a dismissible live-v3 version banner, public-on-chain
  warnings at the criteria, delivery and dispute inputs,
  accept-job commitment and dispute-finality text, board search by
  buyer/seller address, an offline banner with refresh on
  recovery, and paginated activity load-more. Backend pending-cap
  tombstones are pruned instead of growing without bound, weak
  caller-supplied webhook secrets are refused, and the webhook
  list gains the same cursor envelope as other lists. The SDK
  warns that its default address is the older v3 deployment,
  mirrors the contract format-control rejection set, caps
  serialized milestones, refuses seller-equals-buyer and fully
  re-validates tampered plans, and adds scalar counter reads.
  Suites: contract 123, backend 210, SDK/CLI 40.

### Added

- Product-audit round: contract evidence items are rebuilt from
  validated fields only (leader extra keys never reach storage),
  integer-valued float judge percents are accepted, and the judge
  prompt carries the delivery deadline and milestone amount.
  Backend lists gain opaque cursor pagination with
  `has_more`/`next_cursor`, errors carry `type`/`param`, all
  `*_at` timestamps are epoch seconds, health reports delivery
  queue depth/age and delivered/failed totals, and secret
  rotation invalidates create idempotency records. The SDK ships
  hand-written TypeScript definitions, timeout/AbortSignal and
  broadcast/status callbacks, and a 1-100 page-limit bound. The
  web app discovers wallets via EIP-6963 with a remembered
  choice, states board search coverage honestly, and verifies
  file commitments locally by SHA-256. Deployment smoke now
  follows the current interface (seller acceptance, expected
  delivery version, dispute response before judging), and
  address sync covers the SDK default and docs. Suites: contract
  122, backend 207, SDK/CLI 34.

### Fixed

- Deal `amount_wei` in view JSON is now a decimal string, identical
  to `total_amount_wei`, instead of a JSON number that lost integer
  precision above 2^53 in JavaScript clients (1 GEN is 10^18 wei).
  Every wei field in view JSON is now a string. The backend already
  preferred `total_amount_wei` and normalized to a string, and the
  frontend stringified the field, so neither needs a change.
- Stored party text (titles, criteria, notes, reasons, responses,
  delivery URLs, file-commitment names) now rejects bidirectional
  and format control characters at input — bidi overrides,
  embeddings, isolates and marks (U+202A–U+202E, U+2066–U+2069,
  U+061C, U+200E/U+200F), zero-width space, word joiner, invisible
  operators, soft hyphen, BOM, tag characters and C0/C1 controls
  other than tab/newline — so a title or criteria cannot visually
  reorder or invisibly split itself for readers. U+200D ZERO WIDTH
  JOINER and U+200C ZERO WIDTH NON-JOINER remain allowed for emoji
  sequences and script orthography, variation selectors stay, and
  CRLF normalizes to LF. Fetched evidence pages and the judge's
  reason have the same controls stripped before storage.
- Reputation wash bound: one buyer now contributes at most 10 GEN
  of counted value to a seller's amount-weighted average and to
  the successful total, on top of the existing three-successful-
  results cap, so one outsized wash deal can no longer outweigh
  the rest of a record or clear a successful-value floor alone
  (a floor above 10 GEN now needs more than one buyer).
  `get_seller_stats` gains `weighted_earned_wei` /
  `weighted_scored_amount_wei` (the capped inputs);
  `earned_wei` / `scored_amount_wei` remain uncapped lifetime
  totals. The backend's recomputed reputation applies the same
  cap (including proportional scaling of a partly counted
  result's earned share) and returns the same weighted fields;
  the contract figures govern rating floors, and the frontend
  reads them directly.
- Documentation counts unified (44 methods: 31 write, 13 view;
  contract 119, backend 181, SDK/CLI 15 tests), the deployment
  smoke timeout path now uses the 1-hour contract-minimum delivery
  window instead of 60 seconds, and the user guide opens with the
  live-v3 deployment status.
- Backend reputation mirror caught up with the 10 GEN per-buyer
  counted-value cap above, `scripts/smoke.mjs` now defaults
  `--timeout-window-seconds` to 3600 (the contract minimum)
  instead of 60, and the documented test counts match the
  suites again (backend 196, SDK/CLI 25).

### Added

- Richer delivery evidence, end to end:
  `submit_delivery_with_evidence` pins the primary page plus up
  to 4 extra public evidence pages (each fetched, snapshotted
  and consensus-checked in the same transaction, extra excerpts
  capped at 4,000 chars, blank or duplicate pages rejected) and
  up to 5 file commitments (name + SHA-256, content never
  fetched) for deliverables that live off the public web.
  Milestone JSON gains `evidence_items` and `delivery_files`;
  list views redact every excerpt and signed query, adjudication
  reads all pinned pages and the commitment list, and the web
  UI, backend and SDK/CLI expose the same flow. Contract suite
  now 119 tests, backend 181, SDK/CLI 15.
- Marketplace discovery fixes from a product audit: the web
  board's default LISTED view now loads the contract's
  `get_open_deals_page` alongside the all-state pages and merges
  by id, so open listings can no longer be buried outside the
  newest 100 deals; load-more follows the active filter's view.
  Backend `/api/deals` and `/api/open` accept `q` keyword search
  (title/criteria/milestone text, LIKE metacharacters escaped),
  exact `min_amount_wei`/`max_amount_wei` bounds,
  `deadline_before`, and `sort` (`newest`, `oldest`,
  `amount_desc`, `amount_asc`, `ending_soon`). Evidence-excerpt
  documentation corrected to the contract's 8,000 characters.
  Backend suite now 175 tests.
- Agent SDK and CLI (`sdk/`): a programmatic client covering
  every contract read and write, so autonomous agents can post,
  accept, deliver, review, dispute and settle without the web
  UI. Exact GEN/duration parsing, pre-signing validation against
  contract limits, `planWrite()` inspection of the exact call and
  value, and a JSON CLI whose writes are plan-only until `--yes`
  (`--dry-run` needs no key, dependency or network; keys come
  from the environment only). `make test`/`make check` run the
  11 offline SDK/CLI tests plus a CLI dry-run.
- Repository tooling cleanup: removed the stale
  `scripts/build_single_file.py` (it assumed the pre-split
  frontend layout and failed against current sources;
  `frontend/build.py` is the only page builder).
  `make build` now also refreshes the root `index.html` copy,
  `make check` fails if the two copies drift and runs the
  deployment scripts' syntax check plus no-key dry-runs
  (new CI job), and `scripts/update-address.mjs` refreshes
  the root copy after rebuilding instead of leaving it on the
  old contract address. Test counts in the docs now match the
  suites (116 contract, 173 backend).
- Backend audit round: subscriptions can be read one at a time
  (`GET /api/webhooks/:id`) and updated in place
  (`PATCH /api/webhooks/:id` — `url`, `events`, `address`,
  `active`, `secret` rotation, same validation as registration).
  Disabling cancels queued/in-flight deliveries and settles
  their rows `failed` while the subscription, secret and log
  survive for re-enabling; test ping/redeliver on a disabled
  subscription answer `409` `subscription_disabled` instead of
  queueing rows that can never send. Subscription lists filter
  by `active`, delivery logs by `status`. Fixes in the same
  round: local-development deliveries to hostname receivers
  (`http://localhost:PORT/...` under `WEBHOOK_ALLOW_PRIVATE=1`)
  no longer fail at connect time; impossible hostnames and port
  0 are refused at webhook registration and in RPC/CORS config;
  `TRUST_PROXY` rate limiting keys on the last
  `X-Forwarded-For` hop, so a client-forged first entry cannot
  rotate buckets behind an appending proxy; nested store
  transactions compose via savepoints instead of rolling back
  the outer transaction; snapshot validation rejects stats
  sub-counts above `deal_count`, non-strict count/wei spellings,
  `milestone_count`/milestone-index mismatches, and snapshots
  over a 100,000-deal sanity ceiling (refused before the chain
  sweep); error redaction covers PEM private-key blocks, Digest
  parameters and compound credential key names; a client
  aborting mid-request is no longer logged as an unhandled
  server error. Backend suite now 173 tests.

- Delivery-deadline extension, end to end: the buyer may extend
  the active milestone's delivery deadline before it passes
  (`extend_delivery_deadline(deal_id, milestone_index,
  extension_seconds)`, returning the new deadline) — at least
  1 hour at a time, at most 3 extensions per delivery round
  (a revision round resets the allowance), never past twice
  the window the round started with nor the round's maximum
  window from its start (90 days, or 14 days for a revision
  round) — see Fixed below — and never reviving a passed deadline,
  which still belongs to `claim_timeout`. Milestones carry
  `delivery_extension_count` / `delivery_extended_seconds`;
  activity logs `delivery_deadline_extended`. Extending clears
  any pending cancel request and does not move the cancellation
  halfway point, which stays anchored to the milestone's first
  activation (see Fixed below). The web app offers 1/3/7-day or custom-hour extensions
  on the active milestone, shows the count used, and reports
  plainly (sending nothing) on deployments without the method.
  The backend keeps the new fields through normalization (older
  payloads materialize `0` / `0`), so an extension reaches
  webhook subscribers as `deal.updated` plus an `activity`
  delivery naming the action; the demo data shows one extension.
  Suites: 116 contract tests, 147 backend tests.
- Audit hardening (contract): list views (`get_deals`,
  `get_open_deals`, `get_deals_by_user` and their paginated
  forms) now strip the delivery URL's query string and
  fragment and empty `evidence_excerpt` (the evidence hash
  stays, field shape unchanged), so signed URLs and pinned
  page text cannot be harvested in bulk; `get_deal` keeps the
  full URL and excerpt. A recorded result counts as
  successful only when accepted, judged, or settled at a
  seller share of at least 50 percent, and one buyer
  contributes at most three successful results (and their
  earned value) to one seller's successful totals — low-share
  and over-cap repeat results still count as completed and
  earned. A dispute opened by a review-window timeout no
  longer sets `ever_disputed` or counts in the seller's
  `disputed` total; only a buyer-opened dispute (including
  one later withdrawn) is attributed to the buyer. Suite: 105
  contract tests.
- Seller-stats parity (backend + frontend): the backend mirror
  (`GET /api/sellers/:address`) and the frontend seller-profile
  history derivation now apply the same rules -- successful only
  at a seller share of at least 50 percent, one buyer
  contributing at most three successful results and their earned
  value to one seller (in closing order), and `disputed` counting
  only buyer-opened disputes (`ever_disputed`), never a
  review-window timeout dispute. Deal normalization materializes
  `ever_disputed` from the dispute source for payloads that
  predate the field. Backend suite: 130 tests.
- Frontend audit fixes: a local transaction history under My Deals
  keeps the last 20 finalized sends from this browser (hash, method,
  deal, time, confirmed/failed) with explorer links and a clear
  action, recorded on both the direct send path and the background
  pending-transaction poller, with the new deal id backfilled after
  creation. Navigating the hash away from `#deal=<id>` now clears the
  shared-deal section (and invalidates any in-flight load) instead of
  leaving the card on screen. The pending-action count also prefixes
  the document title as `(n)`. A first visit with no stored language
  follows `navigator.language` (Chinese browsers get 中文） without
  persisting the auto choice. A failed chain switch during connect
  rolls the account back to its pre-connect state instead of leaving
  a half-connected wallet. Toasts announce through a single live
  region (`#srStatus`); the visual toast element no longer carries
  its own.
- Backend audit fixes: every `GET` route answers `HEAD` with
  the same headers and no body; every `429` (rate limit,
  `OPTIONS` preflight, health bucket, pending-delivery cap on
  test ping / redeliver) carries `Retry-After`, and every
  `401` carries `WWW-Authenticate` naming the `x-api-key`
  header; unknown or duplicate query parameters are a `400`
  on every route, mirroring the POST body field whitelist;
  and on POSIX the SQLite file is created `0600` in a `0700`
  directory (it holds webhook signing secrets), with a
  startup warning for broader pre-existing permissions and a
  broader pre-existing file tightened to `0600`.
  Documentation brought back in step: the `/health` family
  draws from its own rate-limit bucket (it was documented as
  exempt), the test ping is documented as the asynchronous
  `202` it already was, the configuration table and
  `.env.example` cover `RATE_LIMIT_MAX_BUCKETS`,
  `MAX_CONNECTIONS`, `WEBHOOK_MAX_PENDING_PER_WEBHOOK` and
  `WEBHOOK_REQUIRE_HTTPS`, the backend README layout lists
  the p2-p6 suites, and `DEPLOYMENT.md` labels its numbers
  as the v3 deployment-time snapshot against the current
  source. Backend suite: 130 tests.
- Reputation and evidence integrity: `successful_scored_amount_wei`
  now counts the earned share only (a 1-percent settlement no
  longer records the full milestone amount as successful volume),
  in both the contract and the backend mirror. Evidence
  normalization collapses whitespace before truncating, so
  boilerplate cannot push substantive delivery text out of the
  snapshot. Backend seller stats now record abandoned and
  mutual-cancellation milestones as 0-percent results with
  `recorded_count` / `successful_*` fields at contract parity
  (a timeout is recorded, not completed), and deal normalization
  keeps the rating-floor and settlement-nonce fields clients need
  to construct `accept_settlement`. Frontend write safety:
  pending-transaction state syncs across tabs, ambiguous wallet
  errors default to possibly-broadcast (no direct retry), and an
  unknown execution result keeps polling instead of resolving as
  a failure. Webhook deliveries dropped at the pending cap now
  burn their sequence number (tombstone row), so receivers see a
  gap instead of a silently continuous stream, and 3xx receiver
  responses fail immediately instead of retrying a redirect that
  is never followed. Suites: 105 contract tests, 130 backend
  tests.
- Evidence period and forced first adjudication: a dispute opens
  with a 24-hour evidence period (`judge_next_at` = dispute time +
  24h) during which judging is locked, so the seller can file
  `respond_to_dispute` first; that first response unlocks judging
  early. A review-window timeout now only moves the milestone to
  `DISPUTED` (activity `review_timeout_disputed`, returns
  `DISPUTED`) — adjudication is a separate transaction after the
  evidence period. And if the judge deadline passes with
  adjudication never attempted, `claim_timeout` runs it once
  instead of splitting 50/50 unjudged; a failure there (or on a
  retry inside the extension) extends the judge deadline 24 hours
  past the failure, at most three times
  (`judge_deadline_extensions`).
- Seller abandonment: `seller_abandon(deal_id)` lets a confirmed
  seller walk away from an `OPEN` / `DELIVERED` / `DISPUTED` /
  `PAUSED` deal; every unclosed milestone refunds to the buyer
  with outcome `abandoned`, and the active milestone is recorded
  as a 0-percent abandoned result (`abandoned_count` in
  `get_seller_stats`), so abandoning never scores better than
  being judged. Before confirmation `reject_deal` still records
  nothing.
- Milestone minimum: each milestone in `milestones_json` must be
  at least 0.001 GEN (`min_milestone_amount_wei` in `get_stats`),
  on top of the 0.01 GEN per-deal minimum. The frontend validates
  it in the milestone editor (inline hint, sum state, submit check)
  and maps the contract error to the same message.

- Frontend seller-abandon entry point: My Deals shows an Abandon
  action to the confirmed seller in `OPEN` / `DELIVERED` /
  `DISPUTED` / `PAUSED` states, with a confirmation dialog naming
  the exact refund (every unclosed milestone, delivered/disputed
  included) and the 0-percent abandoned rating record. Activity
  labels cover `seller_abandoned` and `review_timeout_disputed`
  (EN + 中文）.
- Frontend dispute receipts respect the evidence period: the
  "start judgment" next step is offered only once judging is
  actually open, and while the period runs (`judge_failures` still
  0) the receipt and milestone card explain that the seller may
  respond and that the response unlocks judging — instead of
  reporting a failed attempt or a cooldown. A review-window timeout
  receipt now says the dispute opened, not that judging failed.
- Frontend review-timeout disputes: `dispute_source` is normalized
  (`buyer` / `review_timeout`, anything else unknown) and a
  review-timeout dispute no longer offers Withdraw — the milestone
  card explains that adjudication or a settlement decides it, and
  the contract's revert message maps to the same explanation.
- Frontend fee transparency: every signing confirmation shows the
  estimated network fee and the total deducted from the wallet
  (escrowed amount plus fee; deal creation estimates the exact
  call), the create form's summary and balance check include the
  estimated fee, and `send()` re-checks value + fee against a fresh
  balance before signing.
- Frontend refresh stability: section renders are
  signature-compared, so the 30-second refresh leaves unchanged
  sections untouched and preserves open `<details>` / expanded
  criteria when it does re-render; board refreshes re-read every
  page already loaded via "load older deals" instead of collapsing
  to the first 100, board search is debounced, dialogs inert the
  background and lock scrolling, and live regions (counts, toast,
  status) are not rewritten with identical text.
- Webhook subscription form sends an `Idempotency-Key` (one key per
  subscription body, kept until creation is confirmed, so retrying
  after a lost response replays the original subscription instead
  of duplicating it). Signature documentation corrected everywhere
  to HMAC-SHA256 over `<timestamp>.<body>` with the
  `x-agent-escrow-timestamp` / `x-agent-escrow-sequence` /
  `x-agent-escrow-delivery` headers shown in the examples.
- Documentation corrections: method and test counts (42 methods,
  94 contract tests, 94 backend tests), complete method signatures
  (`expected_delivery_version`, settlement percent/nonce, the
  four-part rating floor), Studio vs Clarke faucet distinction,
  frontend deployment flow through `frontend/src/config.js` plus
  `frontend/build.py`, a prominent README note that the live
  deployment is the older v3 source and the Features/API describe
  the undeployed source, and architecture diagrams that no longer
  show the frontend reading from the backend.
- CI verifies the frontend build (`python3 frontend/build.py
  --check`) and that the root `index.html` is identical to
  `frontend/index.html`.

- Seller dispute response: `respond_to_dispute` lets the seller
  file (and revise, inside the judge window) a written rebuttal
  that adjudication reads next to the buyer's reason, instead of
  only the pre-dispute delivery note. The frontend shows both
  sides on the milestone card and offers the response action to
  the seller; the backend normalizes the new fields.

- Backend production hardening: `NODE_ENV=production` now
  refuses to start unless `DATA_SOURCE=chain` and `RPC_URL` is
  `https://` (a plain-http loopback RPC needs the explicit
  `RPC_ALLOW_LOOPBACK_HTTP=1` opt-in), and any non-loopback bind
  requires a `WEBHOOK_API_KEY` of at least 16 characters in
  every mode. The activity cursor is computed in SQL once and
  then cached and advanced incrementally, so health probes no
  longer rescan the whole log. Webhook retries default to 8
  attempts with jittered backoff spanning roughly 5-10 minutes
  (backoff waits release the concurrency slot), and a finished
  delivery can be queued again with
  `POST /api/webhooks/:id/deliveries/:delivery_id/redeliver`
  (`202`, new delivery id/sequence, `409` while in flight).
  Every response carries `x-request-id` (caller's token echoed,
  otherwise generated) and error bodies include `request_id`;
  wrong methods answer `405` with an `Allow` header. Docs now
  state the single-instance, single-operator self-hosted shape
  explicitly. Backend suite: 94 tests.

- Webhook outbox durability: idempotency keys expire on read
  (not only when a later write prunes them), delivery pruning
  never deletes pending/delivering rows, startup recovery pages
  through the whole backlog, 408/409/425 responses are retried
  like 429, and `Retry-After` HTTP-dates are honoured (capped).

- Backend parity with the current contract source: the indexer
  and API recognize `PENDING_SELLER_ACCEPT` and `PAUSED` (shared
  state list), normalize the confirmation / rating-floor / pause
  fields and the new stats counters with legacy defaults, the
  mock source carries both new states, `/api/open` excludes
  listings past their deadline like `get_open_deals`, and seller
  reputation returns the weighted average, distinct buyers,
  scored amount and outcome breakdown.

- Paginated board/history views: `get_open_deals_page(offset,
  limit)` and `get_deals_by_user_page(address, offset, limit)`
  tile the same newest-first orders as the original views, whose
  signatures are unchanged. Delivery-URL validation now accepts
  only global-unicast IP literals (shared, benchmarking,
  documentation, multicast, reserved, mapped/translated and
  embedded-address ranges are refused), validates the port, and
  requires an ordinary dotted public hostname.

- Named-seller confirmation: `create_deal` /
  `create_milestone_deal` now start in `PENDING_SELLER_ACCEPT` and
  the delivery clock does not run until the named seller calls
  `accept_deal` (3-day accept window, `accept_deadline` /
  `seller_accepted` in the deal JSON). The seller may
  `reject_deal`, the buyer may cancel at any time while
  confirmation is pending, and past the accept deadline anyone can
  trigger a full buyer refund (`expire_seller_accept`, also via
  `claim_timeout`). Unconfirmed work is never scored.
- Open-listing rating floor: `create_open_deal_with_requirements`
  adds `min_completed` / `min_weighted_avg` parameters (the older
  open-deal signatures are unchanged and list with no floor); a
  seller below the floor cannot `accept_open_deal`.
- Judged-zero pause: a milestone adjudicated at 0 percent with
  milestones remaining pauses the deal (`PAUSED`) instead of
  activating the next milestone; the buyer confirms with
  `continue_deal` or ends the deal with `terminate_deal`
  (remaining escrow refunded), and past the 7-day pause deadline
  anyone can refund the remainder (`expire_pause`, also via
  `claim_timeout`). A mutually agreed 0 percent settlement does
  not pause.
- Minimum escrow: every creation path requires at least 0.01 GEN
  (`min_escrow_amount_wei` in `get_stats`); `get_stats` also gains
  `pending_seller_accept_count` and `paused_count`, both counted
  in `open_count`.
- Dispute exits: the buyer can withdraw a dispute once per
  milestone (`withdraw_dispute`, back to `DELIVERED` with a fresh
  review window; the sticky `ever_disputed` flag is not cleared,
  so the eventual result still counts as disputed) or accept the
  delivery in full while disputed; either side can propose a
  mutual settlement at any integer seller percent (0–100) for the other to
  accept (`propose_settlement` / `accept_settlement` /
  `revoke_settlement`, offers expire after 3 days) — including
  while the milestone is still `DELIVERED` inside its review
  window, which records no dispute. All three close once the
  judge deadline passes.
- Cancel-request lifecycle: requests expire after 3 days (never
  outliving the delivery deadline), the buyer can withdraw one
  (`withdraw_cancel_request`) or re-file after it lapses, and
  approval after expiry or after the delivery deadline is rejected
  so a missed deadline is settled and scored by `claim_timeout`.
- Seller rating depth: amount-weighted average share
  (`weighted_avg_seller_percent` over `scored_amount_wei`),
  `distinct_buyers`, and an outcome breakdown (`accepted_count` /
  `judged_count` / `settlement_count` / `fallback_count` /
  `timeout_count`, mirrored per milestone as `outcome`), so
  fallback splits and missed deadlines are distinguishable from
  verdicts.
- Revision requests: the buyer can send a delivery back for changes
  (`request_revision`, max 3 per milestone) instead of disputing.
  The note is required, the milestone reopens with a window of
  min(delivery window, 14 days), and every request is kept in
  `revision_history`, which the judge prompt reads if the
  milestone is later disputed (`revision_requested` activity
  action).

- Listing expiry: open listings carry a `listing_deadline` (30 days
  by default through the original `create_open_deal` signature, or
  a buyer-chosen window up to 90 days through the new
  `create_open_deal_with_listing_window`). Past the deadline a
  listing can no longer be accepted, drops off `get_open_deals`,
  and anyone can call `expire_listing` to refund the buyer in full
  (`listing_expired` activity action); buyer cancellation keeps
  working at any time. Deal JSON gains `listing_deadline` /
  `listing_expired`; the frontend shows the countdown and an
  expiry-refund action (EN + 中文）, and the backend normalizes the
  new fields with legacy-payload defaults.
- Activity pagination: `get_activity_page(offset, limit)` plus
  `get_activity_count()` for indexers, with the original
  `get_activity(limit)` signature kept for existing clients. The
  backend pages through activity to backfill bursts larger than
  one page and falls back to `get_activity(limit)` on deployments
  without the paginated view.
- Frontend: shareable `#deal=<id>` deep links (copy-link buttons,
  shared-deal spotlight, card highlighting), seller profiles with
  reputation totals and deal history (click any seller address),
  board keyword search with state filter and amount/newest sorting,
  a labelled demo-deal timeline shown before wallet connection, and
  a webhook notification subscription UI (subscribe / test /
  delete against the optional backend, secret shown once, draft
  kept locally when no backend answers).
- Delivery resubmission: before the delivery deadline and any
  dispute, the seller may resubmit to replace a snapshot taken from
  a broken or wrong page (`delivery_resubmitted` activity action);
  the review window restarts. Once disputed, the snapshot is locked.
- Repository documentation set: `docs/` (architecture, contract API
  reference, user guide, deployment guide), `CONTRIBUTING.md`,
  `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue/PR templates and CI.
- Backend indexer service under `backend/`: read-only mirror of
  contract views for fast listing/search, seller reputation and
  signed webhooks; the frontend keeps working against the contract
  alone.
- Frontend sources split under `frontend/src/`, assembled into the
  single-file `frontend/index.html` by `frontend/build.py` with zero
  external dependencies (`--check` verifies freshness).
- Root `Makefile`: `make test` (contract + backend), `make build`
  (frontend), `make check` (both).
- Backend hardening: the Node service is the one supported
  backend (the Python original moved to `backend/legacy-python/`,
  archived and untested), with a committed `package-lock.json`,
  a dedicated Node 22 CI job, and a one-command mock demo
  (`cd backend && npm run demo`). Webhook delivery is a
  persistent outbox — rows commit in the same transaction as the
  snapshot diff, recover after a restart, carry a per-subscription
  sequence number, and are signed over `<timestamp>.<body>` so
  captured deliveries cannot be replayed. Snapshot integrity is
  verified before anything is cached, ghost deals are deleted,
  and changing the data source, chain or contract clears the
  cache.
- Backend operability pass: activity backfill is cursor-based
  (contiguous coverage from `get_activity_count` +
  `get_activity_page`, page budget per poll, gap reported in
  health until caught up; legacy deployments keep the newest-page
  fallback with a recorded floor), RPC reads abort via
  `AbortSignal` at their timeout and transient failures retry
  with jittered exponential backoff, schema-invalid deals/activity
  are skipped and counted (tombstoned where a seq is involved)
  instead of freezing the cache, health is split into
  `/health/live` and freshness/gap-aware `/health/ready` (with
  `/health` as the readiness report), POST endpoints honour
  `Idempotency-Key`, the SQLite schema migrates by
  `PRAGMA user_version` and refuses newer databases, deleting a
  subscription cascade-deletes its delivery log and stops
  queued/in-flight deliveries with existence re-checks before
  each retry, and out-of-range configuration or a failed bind
  fails startup instead of being clamped or hanging.

### Changed

- Judge fallback is deadline-only: the judge window is a fixed
  7 days from the dispute (or review timeout), independent of the
  review window, and the 50/50 fallback unlocks only once it
  passes — failed adjudications no longer bring it forward. Each
  failure starts a 1-hour cooldown (`judge_next_at`), and a
  verdict with confidence below 40 counts as a failure rather
  than a payout. Past the judge deadline `judge_delivery` is
  closed; `claim_timeout` forces one first adjudication attempt
  if none was ever made (extending the deadline on failure, see
  Added) and otherwise settles the fallback.
- Window bounds are realistic: delivery 1 hour–90 days, review
  1 hour–30 days, listing 1 hour–90 days (previously 1 second to
  365 days for delivery/review).
- Cancellation after a delivery needs seller agreement: once a
  milestone has been delivered — including a delivery sent back for
  revision — the buyer cannot cancel it unilaterally, however
  early in the fresh window.
- Resubmissions are capped at 2 per delivery round (a revision
  opens a new round); `delivery_version` counts every submission
  across rounds and `resubmit_count` the replacements in the
  current round.
- Adjudication prompt states criteria priority explicitly: the
  milestone criteria govern, the deal criteria are context only
  and lose on conflict.
- View scaling: `get_stats` is served from stored state counters
  (now also reporting `listed_count` and `cancelled_count`, maintained
  on every transition) and `get_open_deals` / `get_deals_by_user`
  walk maintained linked-list indexes instead of scanning every
  deal. Returned shapes and ordering are unchanged.
- Evidence consensus: leader and validator must agree on both the
  snapshot hash and the excerpt, not the hash alone.
- Delivery URL validation: public HTTPS only — embedded credentials,
  whitespace/control characters, and localhost / private /
  link-local IP literals (dotted, decimal, hex, leading-zero and
  IPv6 forms) are rejected before any fetch.
- Address canonicalization: seller addresses and seller-stats keys
  are stored lowercase, so identity never depends on checksum
  casing; frontend and backend compare addresses case-insensitively.
- Timeout scoring: a missed delivery deadline records a 0-percent
  result in the seller's stats (buyer cancellations still record
  nothing), and a review-window timeout marks the milestone disputed
  before adjudication, so it counts in the seller's disputed total.
  Backend seller reputation applies the same rules.
- Adjudication prompt now includes the deal-level criteria alongside
  the milestone criteria, with untrusted fields escaped as data
  blocks.

### Fixed

- Cancellation halfway point no longer resets on revision: it
  is anchored to the milestone's first activation (new
  `first_activated_at` field in the milestone JSON) plus half
  the original delivery window, and neither a revision round
  nor an extension moves it. Previously the midpoint was
  derived from the current round's start, so a seller could
  deliver late, take a revision, and then cancel by agreement
  inside the revision round's first half with nothing recorded.
  Now that approval records the 0-percent `cancelled` result,
  as any past-halfway agreed cancellation does.
- `seller_abandon` after the delivery deadline records a
  timeout, not an abandonment: with the active milestone still
  `OPEN` past its deadline (a revision round included), the
  refund records exactly what `claim_timeout` would — outcome
  `timeout`, `timeout_count` +1, and no `completed` increment —
  instead of an `abandoned` result that also counted as a
  completion. Abandoning at or before the deadline, or with a
  delivery submitted in time and waiting for review or
  adjudication, still records `abandoned`. The activity action
  remains `seller_abandoned` either way.
- Delivery-deadline extension cap is proportional to the
  original window: a round's total length may not pass twice
  the window it started with, nor the global maximum for its
  kind (90 days, 14 days for a revision round). Previously the
  cap was the global maximum alone, so the buyer could
  unilaterally extend a 1-hour deal to 90 days; it now extends
  to at most 2 hours (a 7-day deal to at most 14 days, a
  60-day deal to at most the 90-day global cap).
- Regression tests for all three fixes; contract suite now
  112 tests.
- Withdrawing a dispute no longer manufactures a fresh review
  window: the dispute pauses the review clock, and withdrawal
  restores the review time that remained when the dispute
  opened (new `review_remaining_at_dispute` milestone field, at
  least one hour, never more than the full window). Previously
  the buyer could dispute at the end of a long review window,
  sit out most of the judge window, withdraw, and gain another
  full review window with no new delivery to review. The
  backend keeps the new field through normalization (older
  payloads materialize `0`), and the web app's withdraw dialog
  states the restored remainder in both languages.
- Invisible-only text is empty: titles, criteria, revision
  notes and dispute responses made only of zero-width/format
  characters are rejected (they read as blank to the other
  party and to the judge prompt, which strips those controls),
  an invisible-only delivery note or dispute reason is stored
  as empty, and a delivery page rendering only invisible
  characters fails as no readable text instead of pinning a
  snapshot the judge reads as blank. Joiners inside real text
  are untouched.
- Milestone amounts, URL ports and judge shares are ASCII
  decimal only: other scripts' digits and superscript forms
  previously parsed into non-canonical amounts or crashed
  validation with a bare `ValueError`; they are now clean
  validation errors (a non-ASCII judge share counts as a judge
  failure, like other unreadable verdicts).
- The deal-level verdict mirror clears when the next milestone
  activates, like the delivery mirror already did: a deal in
  progress no longer reports the previous milestone's verdict,
  share and confidence as its own. Paused and finished deals
  keep their final verdict at deal level.
- Regression tests for all four fixes; contract suite now
  116 tests.

### Security

- Backend secure defaults: loopback bind (a non-loopback bind
  requires `WEBHOOK_API_KEY`), no CORS headers unless
  `CORS_ORIGIN` names an allowlist, per-client token-bucket rate
  limiting, a subscription cap, `application/json`-only POST
  bodies, and zero-address subscription filters rejected.
- Webhook SSRF defence: public `https://` receivers only;
  private, loopback, link-local/metadata, CGNAT, benchmarking,
  documentation, multicast, reserved and NAT64/6to4/Teredo
  targets are rejected at registration, DNS answers are
  re-validated before every delivery, and the connection is
  pinned to the validated address against DNS rebinding.
  `NODE_ENV=production` makes these invariants non-configurable.

## [0.3.0] — Studio Next deployment v3

Contract: `0x51A9D359f55682151F9D33d2E3693A32aE96eCC9`
(chain 61997). Supersedes the two earlier deployments listed in
`DEPLOYMENT.md`.

### Added

- Milestone deals: up to 10 stages per deal, activating in order,
  each delivered/reviewed/disputed/settled independently.
- Open board: `create_open_deal` / `accept_open_deal`, delivery
  clock starts at acceptance.
- Evidence snapshots pinned at delivery (SHA-256 of normalized page
  text + excerpt, leader/validator hash agreement); adjudication
  judges the snapshot only.
- Adjudication failure counting with a 50/50 fallback after three
  failures or the judge deadline — funds cannot lock forever.
- Fair cancellation: listings anytime; assigned deals freely in the
  first half of the delivery window, afterwards by seller consent
  (`request_cancel` / `approve_cancel`); blocked while a delivery
  is pending.
- Seller reputation (`get_seller_stats`), global stats
  (`get_stats`) and an append-only on-chain activity log
  (`get_activity`).
- Bilingual single-file frontend (English default, Chinese toggle):
  live stats, open board, milestone editor, my deals with
  per-milestone actions, seller lookup, settled showcase, activity
  feed.
- 29 offline simulation tests covering happy paths, deadlines,
  cancellation rules and judge-failure fallback.

### Verified on-chain

- Milestone deal: accept milestone 0, dispute + adjudicate
  milestone 1.
- Open-board deal: list, accept, deliver, accept.
- Delivery-timeout refund via `claim_timeout`.
- Final state and transaction hashes recorded in `DEPLOYMENT.md`.

## [0.1.0] — initial prototype

- Single-milestone escrow: create, deliver, accept/dispute,
  adjudicate against criteria on the 0/25/50/75/100 seller-share
  scale, timeout refund.
- First Studio Next deployments (superseded; addresses in
  `DEPLOYMENT.md`).
