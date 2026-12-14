# Agent Escrow SDK and CLI

> **Status warning -- read before relying on the defaults.**
> The default Studio Next contract address
> (`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`) is the older
> **v3 deployment**. This SDK targets the current contract
> interface in `contracts/delivery_escrow.py`
> (`interface_version` 30 in `get_stats`), which needs a
> **new deployment** that does not exist yet. Against the v3
> default, part of the read/write surface described below is
> unavailable (newer views and write variants revert or are
> missing -- `releasePartial`, `replyToDisputeResponse`,
> `claimable`, `withdrawPayments` and
> `extendReviewDeadline` included), so the
> default client is **not** fully working out
> of the box. Planning and validation (`planWrite`, CLI
> `--dry-run`) work offline regardless; for live calls, pass
> `contractAddress` explicitly once a current-interface
> deployment is available.

Programmatic access to the Agent Escrow contract for agents and
operators who do not use the web UI: post jobs, accept work,
deliver, review, dispute and settle from code or a shell.

## Install

Node.js 20+. The package is **not published to the npm
registry** — `npm install @agent-escrow/sdk` will not find it.
Install it from a local checkout of this repository instead,
which keeps the import name below working exactly as written:

```bash
git clone https://github.com/dingyifeng123456-spec/agent-escrow.git

# In your own project, depend on the sdk/ directory by path:
cd your-project
npm install /path/to/agent-escrow/sdk
# …or, with a relative path, the file: form npm records:
npm install file:../agent-escrow/sdk
```

Either way npm records a `file:` dependency
(`"@agent-escrow/sdk": "file:../agent-escrow/sdk"` in your
`package.json`) and links the `agent-escrow` CLI into
`node_modules/.bin/`, so both of these work in that project:

```js
import { createAgentEscrowClient } from '@agent-escrow/sdk';
```

```bash
npx agent-escrow --version
npx agent-escrow create --help   # options for one command
```

A `file:` link does not install the SDK's own `genlayer-js`
dependency for you. Planning (`planWrite`, `--dry-run`,
`--help`, `--version`) works without it; for live reads and
writes, install it once inside the checkout
(`cd /path/to/agent-escrow/sdk && npm install`) — the SDK
resolves `genlayer-js` from its own directory (or the sibling
`backend/` / `scripts/` install in the same checkout).

Working inside this repository instead, install the SDK's own
dependencies once:

```bash
cd sdk && npm install
```

Inside this repository the SDK also reuses the `genlayer-js`
copy installed for `backend/` or `scripts/` (same pinned
version), so it works before its own install. Planning a write
(`planWrite`, CLI `--dry-run`) needs no install, no key and no
network.

## Library

```js
import { createAgentEscrowClient } from '@agent-escrow/sdk';

// Read-only: no key.
const reader = await createAgentEscrowClient();
console.log(await reader.stats());
console.log(await reader.openDeals({ limit: 20 }));

// Writes: the key comes from your secret store / environment,
// never from an argument, and is never printed or returned.
const buyer = await createAgentEscrowClient({
  privateKey: process.env.AGENT_ESCROW_PRIVATE_KEY,
});

// Inspect the exact contract call before signing anything.
const input = {
  seller: '0x1111111111111111111111111111111111111111',
  title: 'Landing page',
  criteria: 'Hero, pricing table and a working signup form',
  amountGen: '0.1',
  deliveryWindow: '7d',
  reviewWindow: '3d',
};
const plan = buyer.planWrite('createDeal', input);
console.log(JSON.stringify(plan)); // plans are plain JSON data

const { hash, explorerUrl, succeeded, executionResult } =
  await buyer.executePlan(JSON.parse(JSON.stringify(plan)));
// Finalization alone does not prove the call succeeded; the SDK
// verifies the execution result and only then resolves.
console.log(hash, explorerUrl, succeeded, executionResult);
```

TypeScript definitions ship in `src/index.d.ts` (wired up via
the package `types` export): `Deal`, `Stats`, `SellerStats`,
`ActivityEntry`, `Plan`, `WriteResult`, `Capabilities`,
`TransactionOutcome`, `WebhookVerifyInput`, a typed input per
write method, and the `ErrorCode` union below.

Options: `contractAddress` (defaults on `studio-next` to the
older v3 deployment -- see the status warning at the top;
required on `clarke`, which has no known deployment -- the
Studio address is never used as a default on another network),
`network` (`studio-next` or
`clarke`), `rpcUrl` (endpoint override only; the preset keeps
chain identity), `privateKey` / `account`, and the client-level
defaults `timeoutMs` (whole-call deadline for reads and writes)
and `maxReadRetries` (0-10, default 2) — set once here instead
of on every call, where one forgotten `timeoutMs` would hang
forever; a per-call option still wins. Tests can inject
`sdk`, `readClient` and `writeClient` fakes.

### Reads

`stats()`, `deal(id)`, `deals({offset, limit})`,
`openDeals({offset, limit})`, `dealsByUser(address, page)`,
`sellerStats(address)`, `buyerStats(address)` (buyer conduct
counters: cancellations, review-window lapses, disputes
opened / lost / withdrawn), `activity(page)`, the scalar
counters `activityCount()`, `dealCount()` and `totalLocked()`
(each returns a `bigint`; `totalLocked` is wei, see
`weiToGen`), and `claimable(address)` -- the pull-payment
balance credited to a payee when a payout push failed,
returned as a `bigint` of wei (the view's decimal string is
read raw, never through a precision-losing JSON number; a
malformed shape rejects with `read_failed`).
`statement(address, page)` reads the on-chain milestone
ledger (`get_user_statement`, interface 6): one row per
milestone as buyer or seller, original amount split into
paid-to-seller / refunded-to-buyer / still-locked, totals
covering the whole history while rows page.
`exportStatement(address, {role, createdFrom, createdTo})`
builds the full export locally from the per-user deal
pages -- same rows, totals over the rows the filters keep
-- so it also works against deployments that predate the
view; offline, `buildStatement(deals, address, options)`
does the same from deal views already in hand, and
`statementToCsv(statement)` renders the spreadsheet form
(BOM + CRLF, GEN columns beside wei, formula-injection-safe
text cells) ready to write to a `.csv` file.
`dealTemplate(id)` reads the reusable creation terms of one
deal (`get_deal_template`, interface 7) -- kind, title,
criteria, assigned seller, milestone split at original
amounts, windows, listing floor, history stripped -- for a
repeat deal or re-posted listing; offline,
`buildDealTemplate(deal)` derives the same terms from a deal
view already in hand (any deployment), and
`templateCreateInput(template, {mode, seller})` turns them
into a `{method, input}` create input for `planWrite` / the
`create*` methods (default mode rehires the assigned
seller, or re-posts open when there is none; nothing is
planned or sent until the caller reviews it).
`sellerReviews(address, page)` reads a seller's written
buyer reviews (`get_seller_reviews`, interface 8), newest
first, each row beside its recorded outcome, overall seller
percent and original amount, with the seller's reply;
`exportSellerReviews(address, page)` derives the same page
from the per-user deal pages, so it also works against
deployments that predate the view, and offline
`buildSellerReviews(deals, address, page)` /
`milestoneResultRecorded(milestone)` do the same from deal
views in hand (only milestones with a recorded result are
served -- an unstarted milestone refunded by abandonment
recorded nothing). `sellerStats` also carries `review_count`
and `follower_count` on a current-interface deployment.
`following(address, page)` reads the sellers an address
follows (`get_following`, interface 10), newest first, and
`isFollowing(follower, seller)` the pair check;
`exportFollowing(address, page)` replays the activity log
instead, so it also works against deployments that predate
the view (empty there), and offline `buildFollowing(activity,
address, page)` / `buildFollowerCount(activity, seller)` do
the same from activity rows in hand, ignoring entries the
contract would have rejected. `followSeller` /
`unfollowSeller` save and remove the public bookmark (at
most 200 active follows; no funds, score or rating-floor
effect); the CLI mirrors them as `agent-escrow following /
follow / unfollow`.
`dealActivity(dealId, page)` reads one deal's audit trail
(`get_deal_activity`, interface 11), oldest first, paged
from the oldest entry with `total` counting the whole
trail; `exportAuditLog(dealId)` derives the same trail
from the activity log instead, so it also works against
deployments that predate the view, and offline
`buildAuditLog(activity, dealId)` / `auditLogToCsv(log)`
do the same from activity rows in hand. The CLI mirrors
it as `agent-escrow audit-log --deal-id N [--format
json|csv] [--out PATH]`.
`deadlineReminders(address, page)` reads one party's
deadline reminder schedule (`get_deadline_reminders`,
interface 12): the deadlines that party must act on,
soonest first, each with its kind, action, urgency, the
reminder instants 7 days, 1 day and 1 hour ahead and the
amount at stake (`page.horizonSeconds` 0, the default,
means 30 days and is capped at 90); `exportReminders(
address)` derives the same schedule from the party's deals
instead, so it also works against deployments that predate
the view, and offline `buildReminders(deals, address,
options)` / `remindersToIcs(schedule)` do the same from
deal views in hand — overdue rows name `claim_timeout`
(interface 22), and a lapsed delivery / review /
seller-confirmation / pause row also stands on the
counterparty's schedule (interface 25), and the buyer
carries a `dispute_reply_due` row once the seller has
responded while the seller's response row switches to
the judge deadline after the evidence period (interface
26) — the iCalendar
form carries a `VALARM`
at each lead time. The CLI mirrors it as `agent-escrow
reminders --address 0x... [--format json|ics]
[--horizon-seconds N] [--out PATH]`.
`bids(dealId, page)` reads one listing's bid book
(`get_bids`, interface 13), placement order with the budget
range and standing counts, shape-checked (unique sellers,
standing bids inside the range); `exportBids(dealId)`
derives the same book from the deal view instead, and
offline `buildBids(deal, page)` does the same from a deal
view in hand, adding the lowest/highest standing price —
a fixed-price or older-deployment deal reads as an empty
book. Writes: `createOpenDeal` with `budgetMinGen` /
`budgetMinWei` posts a budget-range listing (the amount is
the funded maximum; the split must keep every milestone
≥0.001 GEN rescaled to the minimum), `placeBid` /
`withdrawBid` / `acceptBid` / `rejectBid` run the
bidding, gated by the `budgetRangeBids` capability;
`acceptBid` names the exact bid read
(`expectedAmountWei` / `expectedAmountGen` plus
`expectedBidRevision`, interface 24, the
`boundBidAcceptance` capability), so a revision landing
after the read reverts instead of assigning unseen
terms; `rejectBid` declines one standing bid bound to
the same exact read (interface 25, the `bidRejection`
capability) -- the entry stays marked `rejected`, its
active slot frees at once and the seller may bid again
-- `withdrawBid` still lands after the listing deadline
lapses until the expiry refund closes the book (the
`expiredBidWithdrawal` capability), and a full bid book
prunes its oldest withdrawn and rejected entries to
admit a new seller. The CLI mirrors them as
`agent-escrow bids --deal-id N`, `bid --deal-id N
--amount-gen X [--note T]`, `withdraw-bid --deal-id N`,
`accept-bid --deal-id N --seller 0x...
--expected-amount-gen X --expected-bid-revision N`,
`reject-bid --deal-id N --seller 0x...
--expected-amount-gen X --expected-bid-revision N` and
`create-open --budget-min-gen X`.
`buildBatchActions(deals, address, options)` groups one
party's deals by the bulk action each is eligible for
right now (`cancel` / `expire` / `accept_delivery`,
interface 14 semantics) with ready-made chunks of at most
20; `exportBatchActions(address)` derives the same groups
from the party's deal pages. The write is
`batchDealActions({action, items})` — planned and
revalidated like every write, items in camelCase
(`{dealId}` plus `milestoneIndex` /
`expectedDeliveryVersion` for `accept_delivery`; the
snake_case contract spelling also works) — settling up
to 20 deals in one transaction, best-effort per deal,
gated by the `batchDealActions` capability. The CLI
mirrors them as `agent-escrow batch-actions --address
0x... [--action ACTION]` and `agent-escrow batch --action
cancel|expire --deal-ids 1,2,3` (or `--items JSON`).
`sellerAvailability(address)` reads one seller's away
state (`get_seller_availability`, interface 15) --
`available`, `unavailable_until`, the public `note`,
`set_at`, `seconds_remaining`, shape-checked;
`exportSellerAvailability(address)` replays the activity
log instead, so it also works against deployments that
predate the view (available there), and offline
`buildSellerAvailability(activity, address, options)`
does the same from activity rows in hand, ignoring
entries the contract would have rejected. Writes:
`setSellerAvailability({unavailableFor: '7d', note})` (or
`unavailableUntil` as unix seconds / an ISO date-time;
exactly one of the two, 1 hour to 90 days out, note at
most 280 characters) and `clearSellerAvailability()`,
planned and revalidated like every write -- a plan whose
return time has drifted out of range by signing time is
refused -- gated by the `sellerAvailability` capability.
The CLI mirrors them as `agent-escrow availability
--address 0x...`, `set-availability --for 7d [--note T]`
(or `--until ISO`) and `clear-availability`.
`buyerSpendingLimits(address)` reads one buyer's spending
caps (`get_buyer_spending_limits`, interface 16) --
`limited`, the per-deal and rolling-24-hour caps, window
usage and remaining allowance, and any pending raise with
the instant it lands, shape-checked;
`exportBuyerSpendingLimits(address)` replays the activity
log instead, so it also works against deployments that
predate the view (uncapped there), and offline
`buildBuyerSpendingLimits(activity, address, options)`
does the same from activity rows in hand, ignoring entries
the contract would have rejected. Writes:
`setBuyerSpendingLimits({perDealMaxGen: '1',
windowMaxGen: '2'})` (wei spellings `perDealMaxWei` /
`windowMaxWei` also work; an absent dimension is uncapped
and at least one cap must be above zero -- lowering lands
at once, raising pends 24 hours on-chain) and
`clearBuyerSpendingLimits()` (the removal pends 24 hours
like any raise), planned and revalidated like every
write, gated by the `buyerSpendingLimits` capability.
The CLI mirrors them as `agent-escrow spending-limits
--address 0x...`, `set-spending-limits --per-deal-gen 1
--window-gen 2` and `clear-spending-limits`.
`dealTags(dealId)` reads one deal's category tags
(`get_deal_tags`, interface 17) -- the canonical sorted
labels with the update instant and change count,
shape-checked; `exportDealTags(dealId)` derives the set
from the deal view instead, so it also works against
deployments that predate the view (untagged there), and
offline `buildDealTags(deal)` / `normalizeDealTags(tags)`
do the same from a deal view / a label list in hand.
Writes: `setDealTags({dealId, tags: ['web-design',
'logo']})` (up to five canonical labels; an empty list
clears them, exempt from the lifetime change cap from
interface 23; the tags freeze once any milestone has
been delivered from interface 26), planned and
revalidated like every
write, gated by the `dealTags` capability. The CLI mirrors them
as `agent-escrow tags --deal-id N` and `set-tags
--deal-id N --tags web-design,logo`.
`savedSearches(address, page)` reads one address's saved
board searches (`get_saved_searches`, interface 18),
newest-updated first, shape-checked;
`exportSavedSearches(address, {offset, limit})` replays
the saved-search activity instead, so it also works
against deployments that predate the view (empty there)
and adds each row's `api_path`, the ready-made discovery
path that runs it; offline `buildSavedSearches(activity,
address)` / `normalizeSavedSearch(input)` /
`savedSearchApiPath(row)` do the same from activity rows
/ a filter set in hand. Writes: `saveSearch({name,
query, tag, state, sort, minAmountGen, maxAmountGen})`
(wei spellings `minAmountWei` / `maxAmountWei` also work;
at least one criterion must stand, saving under a
standing name revises it) and `deleteSavedSearch({name})`
(exempt from the rolling change cap from interface
23; the replay in `buildSavedSearches` applies the
same exemption), planned and revalidated like every
write, gated by the `savedSearches` capability. The CLI mirrors them as
`agent-escrow saved-searches --address 0x...`,
`save-search --name "Logo work" --query logo
--tag web-design --max-gen 5` and
`delete-search --name "Logo work"`.
`priceGuidance(tag)` reads the typical rate for one
category tag, or the whole board without one
(`get_price_guidance`, interface 19), shape-checked;
`exportPriceGuidance(tag)` derives the same guidance
from the newest deal pages instead, so it
also works against deployments that predate the view,
and offline `buildPriceGuidance(deals, tag)` /
`normalizePriceGuidanceTag(tag)` do the same from deal
views / a tag in hand. The sample is successfully
completed deals only among the newest 500 -- every
milestone accepted, judged or settled at an overall
seller share of at least half (interface 21; a
0-percent settlement or the 50/50 fallback never
enters) -- one buyer and one seller each contributing
at most three (the per-seller cap is interface 23),
and a suggestion stands only with at least five
samples from at least three buyers; the read is gated
by the `priceGuidance` capability, and asserting
`balancedDiscoveryReads` additionally pins the
on-chain sample to the interface-23 definition. The
CLI mirrors it as `agent-escrow price-guidance --tag
logo`.
`recommendedDeals(address, page)` reads the live
listings ranked for one seller address
(`get_recommended_deals`, interface 20), shape-checked;
`exportRecommendedDeals(address, {offset, limit, now})`
derives the same ranking from the newest
deal pages instead, so it also works against
deployments that predate the view, and offline
`buildRecommendedDeals(deals, address, {offset, limit,
now})` does the same from deal views in hand. Rows are
scored out of 100 best first with `reasons` naming why
(successfully-completed tag history, repeat buyers,
typical amount, freshness, competition, runway; the
successful-completion history definition is interface
21, a won bid's tags count once from interface 23, and
a withdrawn bid is no interest with no history-cap
bypass through interest from interface 24, and a
full active bid book excluded from interface 30);
own, expired, already-bid and full-bid-book listings
stay out, a
cold or zero address ranks generically, and the read
is gated by the `recommendedDeals` capability, with
`bidInterestIntegrity` pinning the on-chain interest
rules to interface 24. The CLI mirrors it as
`agent-escrow recommended --address 0x...`.
`deliveryHistory(dealId, milestoneIndex)` reads every landed
delivery version of one milestone (`get_delivery_history`,
interface 9), oldest first -- version, submission time,
round, resubmission / same-evidence flags, URL origin, note,
pinned page hashes and file commitments, the record a
resubmission cannot erase; `exportDeliveryHistory(dealId,
milestoneIndex)` derives the same rows from one deal read,
so it also works against deployments that predate the view
(standing version only there, flagged `complete: false` with
a `current_only` entry), and offline
`buildDeliveryHistory(deal, milestoneIndex)` does the same
from a deal view in hand. The
object-shaped reads likewise validate the top-level object
(or list) and its key fields -- identity, money, state and
counters -- so a payload that is not the promised shape
rejects with `read_failed` (`retryable: false`) instead of
reaching callers with fields missing; the raw `read()`
escape hatch stays unvalidated. Contract JSON
strings are parsed for you. `limit`
must be 1-100 (default 50, matching the contract's page cap);
out of range is an error, never a silently clamped page.
`dealsByUser`, `sellerStats`, `buyerStats` and `claimable`
accept the zero address,
matching the contract (a listed deal's seller is the zero
address until someone accepts; querying it matches nothing,
and its claimable balance reads `0n`). `stats()` also carries
`total_claimable_wei` and `interface_version` (30) on a
current-interface deployment; both are absent on the older
v3 default. `capabilities()` turns that into the probe
answer -- one `get_stats` read returning
`{ interfaceVersion, supportedInterfaceVersion,
newerThanSupported, features, unavailable }`, where an
absent `interface_version` reads as version 0 (the
pre-versioning deployment, every gated feature off) rather
than unknown. Gated features: `releasePartial`,
`replyToDisputeResponse`, `claimable` and
`withdrawPayments` (interface 3), `extendReviewDeadline`
(4), `sellerRequestCancel` and
`releasePartialWhileDisputed` (5), `userStatement` (6),
`dealTemplate` (7), `sellerReviews` (8),
`deliveryHistory` (9), `sellerFollowing` (10),
`dealAuditLog` (11), `deadlineReminders` (12),
`budgetRangeBids` (13), `batchDealActions` (14),
`sellerAvailability` (15), `buyerSpendingLimits` (16),
`dealTags` (17), `savedSearches` (18), `priceGuidance`
(19), `recommendedDeals` (20) and
`successfulCompletionHistory` (21, the successful-only
price-guidance / recommendation history) and
`safeExitActions` (22, safe-direction exits landing at a
spent anti-churn cap and overdue reminders naming
`claim_timeout`), `discoveryExitActions` (23, clearing
deal tags / deleting a saved search at their spent
caps), `balancedDiscoveryReads` (23, the per-seller
price-guidance cap and won-bid tag de-duplication),
`boundBidAcceptance` (24, accept_bid binding the exact
amount/revision read and withdrawn-tombstone pruning
in a full bid book), `bidInterestIntegrity` (24, a
withdrawn bid is no recommendation interest and the
history cap cannot be bypassed through interest),
`bidRejection` (25, reject_bid declining the exact bid
read, rejected-tombstone pruning and rejected-bid
recommendation interest), `expiredBidWithdrawal` (25,
withdrawing a bid after the listing deadline lapses),
`counterpartyOverdueReminders` (25, a lapsed delivery /
review / seller-confirmation / pause row on the
counterparty's reminder schedule) and
`settlementDisputeLost` (25, a settlement accepted at
100 percent from `DISPUTED` counting as a lost
dispute), `tagFreezeAfterDelivery` (26, deal tags
freezing once any milestone has been delivered) and
`disputeReplyReminders` (26, the buyer's dispute-reply
reminder row and the seller's response row switching
to the judge deadline), `canonicalFollowIdentity` (27,
following comparing and storing the canonical
lowercase seller), `listingClosedBidStamp` (27, a
listing-closed bid carrying its closure instant),
`judgeCapReminderDeadline` (27, the judge-cap reminder
pointing at the fallback unlock),
`budgetExcessRefunded` (27, deal views, the bid book
and statement totals naming
`budget_excess_refunded_wei`) and
`budgetRangeAmountFit` (27, recommendation amount fit
reading a budget listing's whole range);
`FEATURE_MIN_INTERFACE_VERSION`
carries the same table, and
`SUPPORTED_INTERFACE_VERSION` is 27.
Probe once at startup and disable what the deployment
cannot do, or assert before a single write:
`await client.assertInterface('releasePartial')` resolves
with the capability set or throws `unsupported_interface`
(carrying `feature`, `requiredInterfaceVersion` and
`interfaceVersion`) before anything is planned or sent; a
bare minimum version number works too
(`assertInterface(4)`). Offline, `capabilitiesFromStats`
and `assertInterfaceVersion` do the same from a stats
payload already in hand.
Page `offset`, deal ids, delivery versions and settlement
nonces are bounded by the uint256 maximum; anything larger
is refused while planning, not a wrapped on-chain value. Transient
read failures retry twice (three attempts total) with jittered
backoff, honouring `Retry-After` (capped at 30s; only
delta-seconds and the three HTTP-date spellings name a
wait — informal zone-less dates are ignored, never read
in the caller's local timezone): only an
allowlist of transient shapes retries — HTTP
408/425/429/500/502/503/504, network error codes such as
`ECONNRESET`, and recognised transient messages, read from
the whole wrapped `cause` chain (status, code and
`Retry-After` routinely sit on an inner cause under a
generic outer message). Deterministic
failures (reverts, invalid parameters, 4xx) surface at once.
The budget is configurable per client or per call
(`maxReadRetries`, 0 disables retrying for latency-sensitive
callers); writes reject the field outright, because a
broadcast is never retried automatically. A failed read
carries `retryable` (transient shape, budget exhausted or
disabled, vs deterministic) and `attempts`, so callers do not
have to re-derive either from the wrapped cause.

For listing past one page, `allDeals(page, options)`,
`allOpenDeals`, `allDealsByUser(address, page, options)` and
`allActivity` walk offset pages until a short page and return
one array, so results are never silently truncated at the
default page size. `options.maxItems` (default 10000) bounds
the collection: exceeding it is an error, not a truncated
array. `timeoutMs` / `maxReadRetries` apply per page read and
`signal` is shared across pages. A page longer than the
limit requested, or a full page identical to the previous
one (the offset being ignored), is a `read_failed` shape
error rather than silently duplicated entries.

### Writes

Every contract write has a method: `createDeal`,
`createMilestoneDeal`, `createOpenDeal` (listing window and
seller-rating floor selected automatically when given),
`acceptOpenDeal`, `acceptDeal`, `rejectDeal`, `continueDeal`,
`terminateDeal`, `cancelDeal`, `requestCancel`,
`withdrawCancelRequest`, `approveCancel`, `sellerAbandon`,
`expireListing`, `expireSellerAccept`, `expirePause`,
`extendDeliveryDeadline`, `extendReviewDeadline`,
`submitDelivery`,
`submitDeliveryWithEvidence`, `acceptDelivery`,
`releasePartial`, `requestRevision`, `disputeDelivery`,
`respondToDispute`, `replyToDisputeResponse`,
`withdrawDispute`, `proposeSettlement`, `acceptSettlement`,
`revokeSettlement`, `withdrawPayments`, `judgeDelivery`,
`claimTimeout`, `leaveReview`, `replyToReview`.

Mutual cancellation is symmetric since interface version
5: either party may `requestCancel`, only the proposer may
`withdrawCancelRequest`, and only the other party may
`approveCancel` (the deal JSON names the proposer as
`cancel_requested_by`; per-side request caps are separate).
Three of the writes above are the interface-version-3 additions.
`releasePartial({dealId, milestoneIndex, sellerPercent,
expectedDeliveryVersion})` lets the buyer pay the undisputed
1-99% of a delivered milestone at once, once per milestone
and inside the review window; only the remainder stays in
escrow for acceptance, revision, dispute, settlement or the
review timeout, a pending settlement offer lapses (it was
priced against the full amount), and the recorded result at
close still covers the original amount
(`original_amount_wei` / `partial_released_wei` /
`overall_seller_percent` in the milestone JSON).
`replyToDisputeResponse({dealId, milestoneIndex, reply})`
lets the buyer answer the seller's dispute response, so the
rebuttal is not the last word adjudication reads; it needs a
response on file, closes with the judge window, is capped
per dispute like the response, and does not move the
adjudication unlock. `withdrawPayments(payee)` pays out a
claimable balance (see `claimable(address)` above): anyone
may trigger it -- a keeper or the counterparty who noticed
the `payment_credited` activity entry -- because the funds
can only go to the payee they were credited to; it reverts
on chain when that payee has no claimable balance.
`extendReviewDeadline({dealId, milestoneIndex, extension})`
(interface version 4) lets the seller grant the buyer more
review time on a delivered milestone instead of forcing a
dispute-or-silence choice at the deadline: at least 1 hour
and at most 30 days per call, at most 3 extensions per
delivery round, and the round may at most double its review
window (the cumulative cap is state-dependent, so planning
checks the argument range and the contract enforces the
rest).
`leaveReview({dealId, milestoneIndex, text})` and
`replyToReview({dealId, milestoneIndex, reply})` (interface
version 8) file the one written buyer review on a milestone
with a recorded result (within 90 days of its close) and the
seller's one reply (within 90 days of the review); both are
permanent, capped at 1,000 chars (`LIMITS.reviewChars`), and
never move the seller's score.

`submitDeliveryWithEvidence` adds richer pinned evidence to a
delivery: up to 4 `extraUrls` (public HTTPS pages pinned like
the primary, no repeats) and up to 5 `files` commitments
(`{name, sha256}` for deliverables off the public web; plain
labels, no path separators, 64-hex hashes, no repeated name or
hash):

```js
await seller.submitDeliveryWithEvidence({
  dealId: 3,
  milestoneIndex: 0,
  url: 'https://example.com/report',
  note: 'Report plus sources',
  extraUrls: ['https://example.com/report/sources'],
  files: [{ name: 'market-report.csv', sha256: '<64 hex digits>' }],
});
```

Inputs fail closed and are validated against the contract
limits before signing (title/criteria length, windows including
the 1-hour extension floor, 0.01 GEN escrow minimum, 0.001 GEN
milestone minimum, milestone sum, the 32,768-code-point cap on
the serialized milestones JSON, seller different from the
buyer when the client carries an address, requirement-floor
caps, public HTTPS delivery URLs, evidence counts and
duplicates, file name and hash rules, settlement percent,
partial-release percent held to 1-99 -- 0 releases nothing
and 100 is `acceptDelivery` -- dispute reply text, and the
withdrawal payee as a non-zero address).
Stored text and delivery URLs also mirror the contract's
format-control rejection: bidi embeddings/overrides/isolates
and marks, zero-width space, word joiner, invisible operators,
soft hyphen, BOM, tag characters and C0/C1 controls other than
tab and newline are refused rather than silently rewritten
(ZWJ/ZWNJ stay allowed for emoji sequences and
Persian/Arabic-script and Indic orthography). A missing or malformed required field --
`expectedDeliveryVersion`, `expectedSettlementNonce`, a percent,
a deal id -- is an error, never a silent zero, and an unknown
field anywhere (including inside `requirements`, a milestone, or
a file commitment) is rejected instead of ignored. Mixed-case
addresses must carry a valid EIP-55 checksum. Amounts accept
`amountGen` decimal strings (parsed exactly, no floating point)
or `amountWei` bigints, one spelling at a time; windows accept
seconds or durations (`7d`, `72h`, `90m`).

An open deal may be a single payment: omit `milestones` (or pass
`[]` / `''`) and give `amountGen` / `amountWei`; the contract
synthesizes one milestone from the deal title and criteria.

Plans from `planWrite` are JSON-serializable (`args` are strings,
`argTypes` marks which become bigints at execution).
`executePlan` re-validates every field of a plan against the
client before signing -- contract, network, sender,
method/function, argument types, value against the milestone
amounts, text length and required fields, delivery and evidence
URLs, note/reason/reply length, requirement-floor caps,
milestone title/criteria/minimum and serialized length,
partial-release percent within 1-99, the withdrawal payee,
and seller different from the sender -- so an edited or
stale plan is refused (`bad_plan`) rather than sent. The
duplicate-plan fingerprint folds the payee's address case,
like the seller argument on creation.

Each client guards against duplicate broadcasts of the same
plan (identified by a fingerprint of contract, network, chain,
sender, method, arguments and value): a second `executePlan`
of an identical plan while the first is in flight merges into
that execution instead of sending again, and once a plan has
broadcast — or its broadcast outcome is unconfirmed — executing
it again is refused with `duplicate_plan` (carrying the known
hash) unless `{ force: true }` says the repeat is deliberate.
A failure before broadcast (validation, fee estimate) registers
nothing and may simply be retried. The guard is per client
instance and remembers the newest 1000 executed plans, so reuse
one client per account for it to mean anything; it is a
same-process safety net, not a ledger. Writes from one client
also serialize through their broadcast phase (fee estimate plus
send) so concurrent writes cannot race nonces or account state;
the finalization wait runs outside that queue. Before anything
is estimated or sent, the injected clients are checked for
every method the call needs (`bad_client` naming the missing
ones), and an injected write client whose exposed signer
(`writeClient.account`) differs from the client's account is
refused with `bad_client` at construction and again before
execution, so a plan never names one sender while the wallet
signs as another. A broadcast result that is not a 64-hex transaction
hash is treated as unconfirmed (`write_failed`, `noRetry`)
rather than trusted.

Writes wait for finalization by default (`{ wait: false }` to
return after broadcast, with `succeeded: null`) and return
`{ hash, broadcast, explorerUrl, finalized, succeeded,
executionResult, receipt }`. Success means a verified
`FINISHED_WITH_RETURN` execution result, not finalization alone:
a finalized-but-failed execution throws `execution_failed`, and
a broadcast whose outcome cannot be verified (wait failure,
unknown result) throws with the `hash` and `broadcast: true` on
the error so it can be tracked instead of resent. All SDK errors
are `AgentEscrowError` with a `code`.

That hash is also the recovery handle:
`await client.waitForTransaction(hash, { intervalMs, retries,
timeoutMs, signal })` re-queries a known hash -- after a
`wait: false` return, a wait timeout/abort/failure, a process
restart, or a broadcast made elsewhere -- waits for
finalization and verifies the execution result exactly like
the write's own wait, resolving
`{ hash, broadcast, explorerUrl, finalized, succeeded,
executionResult, receipt }` only on verified success. The
failure shapes match the write path (`execution_failed`,
`execution_unconfirmed`, `wait_failed`, `timeout`, `aborted`,
each carrying the hash), and it is read-only: no signer
needed, and re-querying is always safe where resending is
not.


### Timeouts, cancellation, progress

Every read and write accepts a trailing options object with
`timeoutMs` (integer >= 1; omitted means the client-level
`timeoutMs` default, itself omitted meaning no SDK-imposed
deadline) and `signal` (an `AbortSignal`). For a write the
deadline covers the whole call -- fee estimate, broadcast and
the finalization wait together. Either stop fires an internal
`AbortController` whose signal is passed to the underlying
read/estimate/broadcast/wait calls, so a transport that honours
signals is actually cancelled, not merely raced. A stop still
cannot recall a request the RPC layer already accepted, so the
underlying call may complete anyway; the error says how far it
got:

- read: code `timeout` / `aborted`, nothing else implied;
- write before broadcast: `timeout` / `aborted` with
  `broadcast: false` -- nothing was sent;
- write while broadcasting, before a hash came back:
  `broadcast: false` plus `unconfirmed: true, noRetry: true` --
  the transaction may or may not have been sent, so check the
  account before resending;
- write while waiting for finalization: `broadcast: true` with
  the `hash`, `unconfirmed: true, noRetry: true` -- track it by
  hash instead of resending.

`executePlan` (and every write method) also takes progress
callbacks: `onBroadcast(hash)` fires once a hash exists, even
if the deadline already passed while broadcasting, and
`onStatus({status, method, functionName, hash})` reports
`estimating_fees`, `broadcasting`, `broadcast`,
`waiting_for_finalization` and `finalized` (`hash` from
`broadcast` onwards). Callback exceptions are ignored so a
progress hook cannot lose a broadcast transaction's result.
`intervalMs` (finalization polling) must be at least 500
and at most 2147483647.

```js
const controller = new AbortController();
const result = await buyer.acceptOpenDeal(3, {
  timeoutMs: 120_000,
  signal: controller.signal,
  onBroadcast: (hash) => console.log('broadcast', hash),
  onStatus: ({ status }) => console.log(status),
});
const page = await reader.openDeals(
  { limit: 20 },
  { timeoutMs: 10_000 },
);
```

### Webhooks

Receivers of the backend's webhook deliveries verify them
with `webhooks.verify` -- HMAC-SHA256 over
`"<timestamp>.<raw body>"` keyed by the subscription
secret, matching the `x-agent-escrow-timestamp` /
`x-agent-escrow-signature` (`sha256=<hex>`) headers:

```js
import { webhooks } from '@agent-escrow/sdk';

// body must be the exact raw bytes received (Buffer /
// Uint8Array / string), never a parsed-and-reserialized
// object -- that changes the bytes and fails verification.
const ok = webhooks.verify({
  secret: process.env.WEBHOOK_SECRET,
  body: rawBody,
  headers: req.headers, // or timestamp + signature fields
  toleranceSeconds: 300, // freshness window (default 300)
});
if (!ok) return res.writeHead(401).end();
```

`verify` checks the timestamp is fresh within
`toleranceSeconds` (either direction, so a captured
delivery cannot be replayed later) and compares signatures
in constant time. It answers `true`/`false` and never
throws: malformed timestamps, signatures, bodies,
tolerances or unknown option fields are simply not
verified, so attacker-controlled input can be handed to it
as received.

## Errors

All failures are `AgentEscrowError` with a stable `code`
(the CLI prints the same code as `error` in its JSON).
Post-broadcast errors also carry `hash`, `broadcast`,
`explorerUrl`, `succeeded` and `executionResult` where known;
failed reads carry `retryable` and `attempts` (the CLI prints
both in its error JSON). Validation errors carry `param`
naming the input field at fault (for example `seller` or
`milestones[1].title`; the CLI prints it too), and
unknown-field / method / network errors carry a
`suggestion` when a close spelling exists. On the CLI the
printed `param` is the flag spelling (`seller-percent`, not
`sellerPercent`), so the command line can be fixed from the
error JSON alone.
Error messages are redacted before they reach you: RPC URLs
(http/https/ws/wss, and scheme-less endpoints) keep only
scheme and host (path, query and credentials become
`/[redacted]`), JSON credential pairs, bare `apiKey=`/`token=`/`key=`-style
pairs, `Authorization:`/`Cookie:` header values (Digest
parameters included), bearer/basic credentials, PEM
private-key blocks, JWTs, bare provider-format keys
(Stripe, GitHub, AWS, Slack, Google, GitLab, npm,
Hugging Face, Shopify, SendGrid, Linear and friends)
and bare 48-hex secrets are
stripped, control characters are flattened and the message
is capped at 512 characters, so a keyed endpoint cannot
leak through an error or the CLI's stderr. The original
error stays available as `cause`.

| Code | Meaning | Sent? |
| --- | --- | --- |
| `agent_escrow_error` | Generic SDK error (default code) | No |
| `bad_address` | Malformed, zero, or bad-checksum (EIP-55) address | No |
| `bad_amount` | Malformed, missing, duplicated, or below-minimum amount | No |
| `bad_client` | Misconfigured client, injected chain client missing a required method, or write-client signer differing from account | No |
| `bad_count` | Requirement floor out of range | No |
| `bad_files` | Delivery file commitments invalid (count/name/hash/duplicates) | No |
| `bad_id` | Deal/milestone/version/nonce id missing or malformed | No |
| `bad_input` | Unknown field, bad option, page limit outside 1-100, `intervalMs` under 500, bad `timeoutMs`/`signal`/callback | No |
| `bad_key` | Private key is not a 32-byte hex value, is zero / at or past the secp256k1 curve order, or no address derived | No |
| `bad_method` | Unknown write method passed to `planWrite` | No |
| `bad_milestones` | Milestone list invalid (count, minimum, sum mismatch) | No |
| `bad_network` | Unknown network name | No |
| `bad_percent` | Settlement percent outside 0-100, or partial-release percent outside 1-99 | No |
| `bad_plan` | Plan failed re-validation in `executePlan` (edited/stale/mismatched) | No |
| `bad_rpc_url` | RPC URL malformed, non-HTTP(S), carrying credentials, or carrying a fragment | No |
| `bad_sdk` | Unexpected genlayer-js exports or chain preset mismatch | No |
| `bad_text` | Required text missing/blank or over its length limit | No |
| `bad_url` | Delivery/evidence URL not a public HTTPS URL, or duplicates | No |
| `bad_window` | Delivery/review/listing/extension window out of range | No |
| `missing_contract` | No known deployment on this network; pass `contractAddress` | No |
| `missing_dependency` | genlayer-js not installed; run `npm install` in `sdk/` | No |
| `read_only` | Write attempted on a client without a signer | No |
| `unsupported_interface` | Deployment interface version too old for the asserted feature; carries `feature` / `requiredInterfaceVersion` / `interfaceVersion` | No |
| `read_failed` | Contract read failed at the RPC layer (`cause` preserved), or returned a malformed shape for the view | No |
| `fee_estimate_failed` | Both fee estimates failed before broadcast | No |
| `write_failed` | Broadcast call failed or returned no/malformed hash; broadcast unproven, check the account before resending | Unknown |
| `duplicate_plan` | Identical plan already broadcast (or unconfirmed) on this client; pass `force` to repeat deliberately | Yes/Unknown |
| `wait_failed` | Broadcast, but waiting for finalization failed; carries `hash` | Yes |
| `execution_failed` | Finalized but execution failed; carries `hash`, did not take effect | Yes |
| `execution_unconfirmed` | Broadcast, execution result could not be verified; carries `hash` | Yes |
| `timeout` | `timeoutMs` elapsed; `broadcast`/`hash` say how far it got | See above |
| `aborted` | Caller's `AbortSignal` fired; `broadcast`/`hash` say how far it got | See above |
| `bad_args` | CLI only: unknown/contradictory/missing command-line arguments | No |
| `missing_key` | CLI only: `--yes` without `AGENT_ESCROW_PRIVATE_KEY` (or `PRIVATE_KEY`) in the environment | No |

## CLI

```bash
# Reads (no key)
node sdk/bin/agent-escrow.js stats
node sdk/bin/agent-escrow.js open --limit 20
node sdk/bin/agent-escrow.js open --all   # every page, one array
node sdk/bin/agent-escrow.js deal --deal-id 0
node sdk/bin/agent-escrow.js seller --address 0x1111111111111111111111111111111111111111
node sdk/bin/agent-escrow.js buyer --address 0x1111111111111111111111111111111111111111
node sdk/bin/agent-escrow.js claimable --address 0x1111111111111111111111111111111111111111
# {"address": "0x1111...", "claimable_wei": "...", "claimable_gen": "..."}
# Statement export for accounting: JSON by default, CSV for
# spreadsheets (raw CSV on stdout, or --out PATH to write the
# file and print a JSON summary); --role / --created-from /
# --created-to narrow the rows
node sdk/bin/agent-escrow.js statement --address 0x1111111111111111111111111111111111111111 --format csv --out statement.csv
# Repeat deal: reusable terms of deal 0 plus the create input
# they prefill (--mode assigned|open, --seller 0x... to name
# a different seller); derived from the deal view, sends nothing
node sdk/bin/agent-escrow.js template --deal-id 0
# Written reviews of a seller, newest first (derived from the
# deal pages, so it also reads older deployments)
node sdk/bin/agent-escrow.js reviews --address 0x1111111111111111111111111111111111111111 --limit 20
# Leave / answer a review (plan-only without --yes;
# --text-file / --reply-file read the text from a file)
node sdk/bin/agent-escrow.js leave-review --deal-id 0 --text 'Clean work, on time.'
node sdk/bin/agent-escrow.js reply-review --deal-id 0 --reply 'Thank you.'

# Writes print the exact plan and send nothing without --yes
# Deliver with extra evidence pages and file commitments
# (--extra-url and --file repeat; either switches the call to
# submit_delivery_with_evidence)
node sdk/bin/agent-escrow.js deliver --deal-id 3 \
  --url 'https://example.com/report' --note 'Report plus sources' \
  --extra-url 'https://example.com/report/sources' \
  --file 'market-report.csv:<64 hex digits>' --dry-run

node sdk/bin/agent-escrow.js create \
  --seller 0x1111111111111111111111111111111111111111 \
  --title 'Landing page' \
  --criteria 'Hero, pricing table and a working signup form' \
  --amount-gen 0.1 --dry-run
# create also takes --amount-wei instead of --amount-gen, and
# create-milestones takes an optional --amount-gen/--amount-wei
# total the milestones must add up to.

# Newer-interface writes, same plan-only default:
# release the undisputed 40% of a delivered milestone now,
# answer the seller's dispute response, and pay out a
# claimable balance (anyone may trigger the last one; the
# funds can only go to the named payee)
node sdk/bin/agent-escrow.js release-partial --deal-id 3 \
  --seller-percent 40 --delivery-version 2 --dry-run
node sdk/bin/agent-escrow.js reply-dispute --deal-id 3 \
  --reply 'The waiver covered the draft, not the final.' --dry-run
node sdk/bin/agent-escrow.js withdraw-payments \
  --payee 0x1111111111111111111111111111111111111111 --dry-run
# Seller grants the buyer another day of review time:
node sdk/bin/agent-escrow.js extend-review --deal-id 3 \
  --extension 1d --dry-run

# Send (key from the environment only)
read -s AGENT_ESCROW_PRIVATE_KEY && export AGENT_ESCROW_PRIVATE_KEY
node sdk/bin/agent-escrow.js create-open \
  --title 'Research brief' \
  --criteria 'Ten cited sources' \
  --milestones '[{"title":"Brief","criteria":"Ten cited sources","amountGen":"0.2"}]' \
  --yes
# Single-payment open deal: --amount-gen instead of --milestones
node sdk/bin/agent-escrow.js create-open \
  --title 'Research brief' --criteria 'Ten cited sources' \
  --amount-gen 0.2 --dry-run
unset AGENT_ESCROW_PRIVATE_KEY
```

Long text can come from a file instead of the shell, keeping
it out of shell history and quoting: `--criteria-file`,
`--milestones-file`, `--note-file` (deliver / revise),
`--reason-file`, `--response-file` and `--reply-file`. The
file is read verbatim apart from a stripped leading UTF-8
BOM and one trimmed trailing newline; giving both the inline
and file spelling is refused. File input is bounded at
1,000,000 bytes and must be valid UTF-8, so a wrong path
(a huge log, `/dev/zero`) is a usage error instead of a hang,
and a non-UTF-8 file is refused rather than stored as
replacement characters. The signer key is
`AGENT_ESCROW_PRIVATE_KEY`, with `PRIVATE_KEY` accepted as a
fallback only when the specific variable is unset -- an
explicitly empty specific variable is an error, never a
silent sign with the generic key.

Every flag accepts both `--flag value` and `--flag=value`
spellings (the equals form can carry a value starting with
`--`, and boolean flags accept `--yes=true` / `--yes=false`).
`--timeout-ms <n>` bounds any command's read or sent write
(env `AGENT_ESCROW_TIMEOUT_MS`; the flag wins, a malformed env
value is an error, not "unset"). `--read-retries <0-10>` sets
the transient-read retry budget (env
`AGENT_ESCROW_READ_RETRIES`) and `--all` walks every page of
the paged reads (`deals`, `open`, `user-deals`, `activity`);
both are read-only — on a write command they are `bad_args`
rather than silently ignored, since a broadcast is never
retried automatically. `--no-wait` is write-only: on a read
command it is likewise a `bad_args` error. `--help` lists every
command, `<command> --help` (or `help <command>`) shows one
command's options, and `--version` / `-v` prints the package
version. Output is JSON on stdout (the one exception is
`statement --format csv` without `--out`, which prints the
CSV itself so it can be piped to a file); errors
are JSON on stderr, so agents can parse both. Exit code 2 is a
usage error (unknown command or option, a missing or malformed
value -- nothing was attempted); exit code 1 is an execution
failure of a well-formed command.
A sent write reports `succeeded` / `executionResult`; a
broadcast transaction that failed or could not be verified
exits 1 with its `hash` in the error JSON. Configuration:
`--contract` / `AGENT_ESCROW_CONTRACT` (required on `clarke`),
`--network` / `AGENT_ESCROW_NETWORK`, `--rpc` /
`AGENT_ESCROW_RPC_URL`, `--timeout-ms` /
`AGENT_ESCROW_TIMEOUT_MS`, `--read-retries` /
`AGENT_ESCROW_READ_RETRIES`.

## Safety rules

- Keys come from the environment or a secret store only — never
  arguments (shell history, process listings), never files in
  this repo, never printed.
- Write commands are plan-only until `--yes`; `--dry-run` and
  `--yes` together are refused rather than guessed.
- Use throwaway test accounts on Studio Next / Clarke. The v3
  deployment runs simulated GEN with no monetary value, and the
  contract is unaudited — see `../SECURITY.md`.

## Tests

```bash
cd sdk && npm test   # offline, fake chain clients
```
