import { createHmac, timingSafeEqual } from 'node:crypto';

// Agent Escrow programmatic client.
//
// Design rules mirror the deployment scripts in ../scripts:
//   - private keys come from the caller's environment or secret
//     store, never from command-line arguments, and are never
//     printed or returned;
//   - network presets move chain identity and consensus addresses
//     together -- a custom RPC only changes the endpoint;
//   - every write is described by planWrite() first, so agents and
//     operators can inspect the exact contract call (and value)
//     before anything is signed;
//   - inputs fail closed: a missing or malformed required field,
//     or an unknown field anywhere, is an error -- never a silent
//     zero, default, or ignored typo;
//   - a broadcast transaction is never reported as succeeded on
//     finalization alone: the execution result decides, and every
//     post-broadcast error carries the hash so the transaction can
//     be tracked instead of resent.

// The Studio Next deployment this defaults to is the older v3
// contract. This SDK targets the current contract interface
// (interface_version 31 in get_stats), which needs a new
// deployment: against the v3 default, part of the read/write
// surface is unavailable -- release_partial,
// reply_to_dispute_response, get_claimable,
// withdraw_payments and extend_review_deadline included, and
// deal views carry no locked_amount_wei / paid_out_amount_wei.
// Pass contractAddress explicitly once a current deployment
// exists.
export const DEFAULT_CONTRACT_ADDRESS =
  '0x59BB504e70Aa0042B98463A7749bddCBE6D78c96';

// Known deployments per network. Only Studio Next has one; on any
// other network the contract address must be given explicitly --
// defaulting to the Studio address there would aim writes at an
// unrelated (or nonexistent) contract.
export const KNOWN_DEPLOYMENTS = Object.freeze({
  'studio-next': DEFAULT_CONTRACT_ADDRESS,
});

export const NETWORKS = {
  'studio-next': {
    label: 'GenLayer Studio Next (studioDevnet)',
    chainExport: 'studioDevnet',
    chainId: 61997,
    rpcUrl: 'https://studio-dev.genlayer.com/api',
    explorer: 'https://explorer-studio-dev.genlayer.com',
  },
  clarke: {
    label: 'GenLayer Clarke Testnet (testnetClarke)',
    chainExport: 'testnetClarke',
    chainId: 4221,
    rpcUrl: 'https://rpc.clarke.genlayer.com',
    explorer: 'https://scan.testnet-chain.genlayer.com',
  },
};
// Presets and limits are shared constants, not configuration:
// freezing them (window pairs included, below) keeps one
// caller's mutation from silently re-aiming every other
// client in the process at another chain or limit.
for (const preset of Object.values(NETWORKS)) Object.freeze(preset);
Object.freeze(NETWORKS);

const NETWORK_ALIASES = {
  'studio-next': 'studio-next',
  'studio-dev': 'studio-next',
  studiodevnet: 'studio-next',
  studio_devnet: 'studio-next',
  clarke: 'clarke',
  'testnet-clarke': 'clarke',
  testnetclarke: 'clarke',
};

export const LIMITS = {
  titleChars: 200,
  criteriaChars: 2000,
  noteChars: 1000,
  // Written buyer review and the seller's reply
  // (contract MAX_REVIEW_CHARS).
  reviewChars: 1000,
  // Saved sellers per follower (contract MAX_FOLLOWING).
  maxFollowing: 200,
  // Budget-range bid book (contract MAX_ACTIVE_BIDS /
  // MAX_BID_ENTRIES / MAX_BID_NOTE_CHARS).
  maxActiveBids: 50,
  maxBidEntries: 200,
  bidNoteChars: 500,
  // Bulk deal actions (contract MAX_BATCH_ITEMS /
  // MAX_BATCH_ITEMS_JSON_CHARS).
  maxBatchItems: 20,
  batchItemsJsonChars: 4096,
  // Seller availability (contract MAX_AVAILABILITY_NOTE_CHARS
  // / MIN+MAX_AVAILABILITY_SECONDS /
  // MAX_AVAILABILITY_CHANGES): the return-date note, how far
  // out it may sit, and the rolling change cap.
  availabilityNoteChars: 280,
  availabilityWindow: [3600, 7_776_000],
  maxAvailabilityChanges: 20,
  // Buyer spending limits (contract SPENDING_WINDOW_SECONDS
  // / SPEND_BUCKET_SECONDS /
  // SPENDING_LIMIT_INCREASE_DELAY_SECONDS /
  // MAX_SPENDING_LIMIT_CHANGES): the rolling window, its
  // hourly buckets, the delayed-raise wait, and the
  // rolling change cap.
  spendingWindowSeconds: 86_400,
  spendBucketSeconds: 3600,
  spendingLimitIncreaseDelaySeconds: 86_400,
  maxSpendingLimitChanges: 20,
  // Deal category tags (contract MAX_DEAL_TAGS /
  // MIN+MAX_DEAL_TAG_CHARS / MAX_DEAL_TAGS_JSON_CHARS /
  // MAX_DEAL_TAG_CHANGES).
  maxDealTags: 5,
  dealTagChars: [2, 24],
  dealTagsJsonChars: 512,
  maxDealTagChanges: 20,
  // Saved searches (contract MAX_SAVED_SEARCHES /
  // MAX_SAVED_SEARCH_NAME_CHARS /
  // MAX_SAVED_SEARCH_QUERY_CHARS /
  // MAX_SAVED_SEARCH_CHANGES).
  maxSavedSearches: 20,
  savedSearchNameChars: 40,
  savedSearchQueryChars: 200,
  maxSavedSearchChanges: 60,
  // Price guidance (contract PRICE_GUIDANCE_SCAN_LIMIT /
  // PRICE_GUIDANCE_MIN_SAMPLE /
  // PRICE_GUIDANCE_MIN_DISTINCT_BUYERS /
  // PRICE_GUIDANCE_MAX_PER_BUYER /
  // PRICE_GUIDANCE_MAX_PER_SELLER).
  priceGuidanceScanLimit: 500,
  priceGuidanceMinSample: 5,
  priceGuidanceMinDistinctBuyers: 3,
  priceGuidanceMaxPerBuyer: 3,
  priceGuidanceMaxPerSeller: 3,
  // Recommended deals (contract RECOMMENDATION_SCAN_LIMIT /
  // RECOMMENDATION_MAX_PER_BUYER).
  recommendationScanLimit: 500,
  recommendationMaxPerBuyer: 3,
  urlChars: 500,
  maxMilestones: 10,
  // Serialized milestones_json cap (contract
  // MAX_MILESTONES_JSON_CHARS), in code points: per-field caps
  // alone do not bound it, because JSON escaping can double a
  // criteria full of quotes or backslashes.
  milestonesJsonChars: 32768,
  // Seller-rating floor caps for open deals (contract
  // MAX_MIN_COMPLETED and the weighted-average percent range).
  maxRequirementCount: 10_000,
  maxWeightedAvg: 100,
  // Richer delivery evidence (submit_delivery_with_evidence):
  // extra pinned pages and file commitments per delivery.
  maxExtraEvidencePages: 4,
  maxDeliveryFiles: 5,
  fileNameChars: 120,
  extraUrlsJsonChars: 4096,
  deliveryFilesJsonChars: 4096,
  minEscrowWei: 10_000_000_000_000_000n, // 0.01 GEN
  minMilestoneWei: 1_000_000_000_000_000n, // 0.001 GEN
  // Wei amounts are uint256 on chain; anything past this
  // cannot be escrowed, paid, or stored, so it is refused
  // while planning instead of failing at signing time.
  maxWei: (1n << 256n) - 1n,
  deliveryWindow: [3600, 7_776_000],
  reviewWindow: [86_400, 2_592_000],
  listingWindow: [3600, 7_776_000],
  // extend_delivery_deadline: MIN_DELIVERY_EXTENSION_SECONDS (1h)
  // to the maximum delivery window (90d), per the contract.
  extensionWindow: [3600, 7_776_000],
  // extend_review_deadline: MIN_REVIEW_EXTENSION_SECONDS (1h)
  // to the maximum review window (30d), per the contract. The
  // cumulative cap (at most double the review window, never
  // past 30d plus its allowance) is state-dependent, so only
  // the argument range is checked while planning.
  reviewExtensionWindow: [3600, 2_592_000],
  // Page size cap, matching the contract's MAX_LIST_LIMIT: a
  // larger limit would silently return a shorter page than
  // asked for, so it is rejected instead of clamped.
  maxPageLimit: 100,
  // Finalization polling floor: polling faster than this only
  // hammers the RPC endpoint without finalizing sooner.
  minPollIntervalMs: 500,
};
for (const value of Object.values(LIMITS)) {
  if (Array.isArray(value)) Object.freeze(value);
}
Object.freeze(LIMITS);

// Capability probe: get_stats reports interface_version on
// deployments that carry it (31 in the current contract
// source); the older live deployment omits the field, which
// reads as version 0 -- the pre-versioning baseline, not as
// "unknown". Each feature below names the first interface
// version that supports it, mirroring the contract's own
// version notes, so a client can disable an action up front
// instead of discovering the gap as a revert after signing.
export const SUPPORTED_INTERFACE_VERSION = 31;
export const FEATURE_MIN_INTERFACE_VERSION = Object.freeze({
  // Version 3: partial release, buyer dispute reply, and the
  // claimable pull-payment fallback.
  releasePartial: 3,
  replyToDisputeResponse: 3,
  claimable: 3,
  withdrawPayments: 3,
  // Version 4: seller-granted review extension.
  extendReviewDeadline: 4,
  // Version 5: either party may propose a mutual cancel
  // (before that only the buyer could), and the undisputed
  // portion may be released while a milestone is disputed.
  sellerRequestCancel: 5,
  releasePartialWhileDisputed: 5,
  // Version 6: the on-chain per-address milestone ledger
  // (get_user_statement). The offline export below
  // (exportStatement / buildStatement) needs no version: it
  // derives the same rows from the per-user deal pages every
  // deployment serves.
  userStatement: 6,
  // Version 7: the reusable deal terms view
  // (get_deal_template). The offline derivation below
  // (buildDealTemplate) needs no version: it reads the same
  // terms out of the deal view every deployment serves.
  dealTemplate: 7,
  // Version 8: written buyer reviews (leave_review /
  // reply_to_review) and the seller review feed
  // (get_seller_reviews). The offline derivation below
  // (buildSellerReviews) needs no version: it reads the
  // review fields out of the deal views, which older
  // deployments simply leave empty.
  sellerReviews: 8,
  // Version 9: the append-only delivery version history
  // (get_delivery_history, and delivery_history on the
  // milestone view). The offline derivation below
  // (buildDeliveryHistory) needs no version: it reads the
  // history out of the deal view, and against older
  // deployments names only the standing version, flagged
  // complete: false.
  deliveryHistory: 9,
  // Version 10: saved sellers (follow_seller /
  // unfollow_seller, get_following / is_following, and
  // follower_count in get_seller_stats). The offline
  // derivation below (buildFollowing) needs no version: it
  // replays the bookmark entries in the activity log, which
  // older deployments simply never wrote.
  sellerFollowing: 10,
  // Version 11: the per-deal audit trail
  // (get_deal_activity, and activity_count in the deal
  // views). The offline derivation below (buildAuditLog /
  // exportAuditLog) needs no version: it scopes the activity
  // log every deployment serves to one deal.
  dealAuditLog: 11,
  // Version 12: the deadline reminder schedule
  // (get_deadline_reminders). The offline derivation below
  // (buildReminders / exportReminders) needs no version: it
  // reads the deadlines out of the deal views every
  // deployment serves.
  deadlineReminders: 12,
  // Version 13: budget-range listings
  // (create_open_deal_with_budget_range, place_bid /
  // withdraw_bid / accept_bid, get_bids, and the budget /
  // bid-book fields in the deal views). The offline
  // derivation below (buildBids) needs no version: it reads
  // the book out of the deal view, which older deployments
  // simply leave empty.
  budgetRangeBids: 13,
  // Version 14: bulk deal actions (batch_deal_actions:
  // cancel / expire / accept_delivery over up to 20 deals
  // in one transaction, best-effort per item). The offline
  // derivation below (buildBatchActions) needs no version:
  // it groups eligibility out of the deal views every
  // deployment serves, but settling a chunk needs 14.
  batchDealActions: 14,
  // Version 15: seller availability
  // (set_seller_availability / clear_seller_availability,
  // get_seller_availability, and the availability fields in
  // get_seller_stats and the deal views). The offline
  // derivation below (buildSellerAvailability) needs no
  // version: it replays the availability entries in the
  // activity log, which older deployments never wrote, but
  // setting or clearing a mark needs 15.
  sellerAvailability: 15,
  // Version 16: buyer spending limits
  // (set_buyer_spending_limits / clear_buyer_spending_limits,
  // get_buyer_spending_limits, and the spending fields in
  // get_buyer_stats). The offline derivation below
  // (buildBuyerSpendingLimits) needs no version: it replays
  // the cap and creation entries in the activity log, which
  // older deployments never wrote, but setting or clearing
  // a cap needs 16.
  buyerSpendingLimits: 16,
  // Version 17: deal category tags (set_deal_tags /
  // get_deal_tags, and the tags fields in the deal views
  // and template). The offline derivation below
  // (buildDealTags) needs no version: it reads the labels
  // out of the deal view, which older deployments simply
  // leave empty, but setting tags needs 17.
  dealTags: 17,
  // Version 18: saved searches (save_search /
  // delete_saved_search, get_saved_searches). The offline
  // derivation below (buildSavedSearches) needs no
  // version: it replays the saved-search entries in the
  // activity log, which older deployments never wrote, but
  // saving or deleting a search needs 18.
  savedSearches: 18,
  // Version 19: price guidance (get_price_guidance). The
  // offline derivation below (buildPriceGuidance) needs no
  // version: it reads the successfully completed deals
  // out of the deal views every deployment serves (their
  // tags simply read empty before 17), but the on-chain
  // view needs 19.
  priceGuidance: 19,
  // Version 20: recommended deals
  // (get_recommended_deals). The offline derivation below
  // (buildRecommendedDeals) needs no version: it ranks
  // the live listings out of the deal views every
  // deployment serves (their tags simply read empty
  // before 17), but the on-chain view needs 20.
  recommendedDeals: 20,
  // Version 21: the successful-completion definition both
  // reads share -- every milestone accepted, judged or
  // settled at an overall seller share of at least half.
  // No method is added; the on-chain views at 19 / 20
  // counted any RELEASED / SETTLED deal, so a caller who
  // needs the on-chain sample itself to exclude a
  // 0-percent settlement or the 50/50 fallback asserts
  // this feature (the offline derivations below always
  // apply the successful test).
  successfulCompletionHistory: 21,
  // Version 22: the anti-churn caps no longer trap the
  // safe-direction exit they guard -- withdrawing a bid at
  // the revision cap, clearing an availability mark at the
  // change cap, and cancelling a pending spending-limit
  // raise or entering the emergency freeze at the change
  // cap all land even when the cap is spent -- and overdue
  // reminder rows name claim_timeout. No method is added;
  // the offline derivations below always apply both rules,
  // but a caller who needs the deployment itself to honour
  // the exemptions asserts this feature.
  safeExitActions: 22,
  // Version 23 extends that exit rule to the remaining
  // anti-churn caps -- clearing a deal's tags at the
  // lifetime change cap and deleting a saved search at
  // the rolling change cap both land, each still
  // recording its change so re-tagging / re-saving stays
  // barred -- and balances the two discovery reads:
  // price guidance caps one seller's samples at
  // PRICE_GUIDANCE_MAX_PER_SELLER, and a recommended-
  // deals history deal the seller also bid on counts its
  // tags once, not again as bid interest. No method is
  // added; the offline derivations below always apply
  // both rules, but a caller who needs the deployment
  // itself to honour them asserts these features.
  discoveryExitActions: 23,
  balancedDiscoveryReads: 23,
  // Version 24 binds bid acceptance to the exact bid read
  // and keeps a full bid book biddable: accept_bid takes
  // expected_amount_wei and expected_bid_revision, so a
  // seller revising price or note after the buyer read the
  // book makes the acceptance revert instead of assigning
  // the job at unseen terms, and a book at MAX_BID_ENTRIES
  // prunes its oldest withdrawn entries to admit a new
  // seller. Recommended deals no longer count a withdrawn
  // bid as interest, and a successfully completed deal
  // the seller won by bidding contributes its tags through
  // history alone even when the per-buyer history cap
  // leaves it uncounted, so the cap cannot be bypassed
  // through the interest side. The accept_bid signature
  // changes; no method is added or removed. The offline
  // ranking below always applies the interest rules, but
  // a caller who needs the deployment itself to honour
  // them -- or to accept the bound signature at all --
  // asserts these features.
  boundBidAcceptance: 24,
  bidInterestIntegrity: 24,
  // Version 25 lets the buyer decline the exact bid read
  // (reject_bid, bound by amount and revision like
  // accept_bid), freeing its active slot -- fifty
  // costless bids could otherwise fill the live cap and
  // lock every later seller out -- with the entry staying
  // marked rejected, the seller free to bid again against
  // the same revision cap, a full book pruning rejected
  // tombstones beside withdrawn ones, and the rejected
  // bid still counting as recommendation interest while
  // ranking for that seller again. Withdrawing a bid
  // also lands after the listing deadline while the
  // listing stands unrefunded, so an expired listing does
  // not trap a bid reading active. An overdue delivery,
  // review, seller-confirmation or pause reminder row
  // also stands on the counterparty's schedule once
  // lapsed, naming claim_timeout. And settling at 100
  // percent from DISPUTED counts as a dispute the buyer
  // lost, the same full concession accept_delivery from
  // DISPUTED already counted. One method is added
  // (reject_bid). The offline derivations below always
  // apply the rejected / counterparty rules, but a
  // caller who needs the deployment itself to honour
  // them -- or to decline a bid at all -- asserts these
  // features.
  bidRejection: 25,
  expiredBidWithdrawal: 25,
  counterpartyOverdueReminders: 25,
  settlementDisputeLost: 25,
  // Version 26 freezes deal tags once any milestone has
  // been delivered -- setting, changing and clearing
  // alike -- so a buyer who has seen the work cannot move
  // a known-good deal into a category it was never listed
  // under, or clear the tags off a known-bad or
  // low-priced one, and thereby select which completed
  // deals price guidance samples and recommended-deals
  // history reads for that category. It also completes
  // the dispute-exchange reminders: the buyer's schedule
  // carries a dispute_reply_due row once the seller has
  // responded and no reply stands, naming
  // reply_to_dispute_response against the judge deadline
  // it closes at, and the seller's response row points
  // at that deadline once the evidence period it first
  // pointed at has passed instead of standing overdue
  // naming a filing that still lands until then. No
  // method is added or removed and no signature changes.
  // The offline derivation below always applies the
  // reminder rules, but a caller who needs the
  // deployment itself to honour them -- or to freeze
  // tags at all -- asserts these features.
  tagFreezeAfterDelivery: 26,
  disputeReplyReminders: 26,
  // Version 27 closes five audit gaps: following
  // compares and stores the canonical lowercase seller,
  // so a checksum-cased Address string cannot duplicate
  // a follow, inflate follower_count, or strand the
  // unfollow; a bid closed by its listing's expiry or
  // cancellation carries that closure instant in
  // updated_at, like every other bid status transition;
  // a judge reminder at the failure cap points at when
  // the fallback claim actually becomes available --
  // the last failure in the current dispute, or
  // judge_next_at when the cap was spent in an earlier
  // withdrawn dispute and this dispute's evidence
  // period still gates the split -- instead of the
  // judge deadline days later; deal views, the bid
  // book and the user statement name
  // budget_excess_refunded_wei, the funded range top
  // minus the winning price refunded at bid acceptance,
  // so a statement reconciles against what was
  // escrowed; and recommended-deals amount fit reads a
  // budget listing's whole range against the seller's
  // median completed amount. No method is added or
  // removed and no signature changes. The offline
  // derivations below always apply the reminder,
  // statement and ranking rules, but a caller who needs
  // the deployment itself to honour them asserts these
  // features.
  canonicalFollowIdentity: 27,
  listingClosedBidStamp: 27,
  judgeCapReminderDeadline: 27,
  budgetExcessRefunded: 27,
  budgetRangeAmountFit: 27,
  // Version 28 makes party identity one canonical
  // lowercase spelling in every view and log entry,
  // however the runtime cases the sender; reminder
  // amount_wei names what the deadline stakes (the
  // locked remainder where it refunds every unclosed
  // milestone, the original amount on written-review
  // rows); re-placing the standing bid exactly refuses
  // as a repeat; and re-filing the standing dispute
  // response or reply word for word refuses. No method
  // is added or removed and no signature changes. The
  // offline derivations below always apply the identity
  // and reminder rules, but a caller who needs the
  // deployment itself to honour them asserts these
  // features.
  canonicalAddressIdentity: 28,
  reminderAmountAtStake: 28,
  identicalBidRepeatRefusal: 28,
  identicalDisputeFilingRefusal: 28,
  // Version 29 closes the remaining repeat and identity
  // gaps: re-proposing the percent a live settlement
  // offer already stands at refuses -- by either side --
  // instead of spending a proposal, bumping the nonce an
  // acceptance binds to and extending the offer (the
  // counterparty who agrees accepts it; a lapsed or
  // revoked offer may be re-proposed at the same percent
  // as before); an exact delivery resubmission -- same
  // URLs in order, same note, same file commitments and
  // the same pinned evidence -- refuses instead of
  // spending a resubmission and bumping the delivery
  // version a buyer decision binds to, while a
  // same-evidence resubmission under a new note or URL
  // spelling still lands; and the canonical lowercase
  // identity reaches the log details and profile views
  // version 28 missed (bid award/decline, payment
  // credit/withdrawal, availability, spending limits and
  // saved searches in the log; seller/buyer stats,
  // reviews, following, saved searches, statement and
  // reminders in the views), however the runtime cases
  // an Address. No method is added or removed and no
  // signature changes. The offline derivations below
  // always apply the identity rule, but a caller who
  // needs the deployment itself to honour them asserts
  // these features.
  identicalSettlementOfferRefusal: 29,
  identicalDeliveryResubmissionRefusal: 29,
  canonicalLogProfileIdentity: 29,
  // Version 30 makes text identity canonical under
  // Unicode equivalence and keeps the recommendation
  // shortlist to listings the address can still act on:
  // stored party text and pinned evidence excerpts are
  // NFC, so a composed and a decomposed spelling of the
  // same word hash, compare and duplicate-check as one
  // text (a saved search, a file commitment and an
  // evidence page included; a delivery URL is not
  // rewritten, because its path spelling names the
  // resource fetched); file commitment names also
  // duplicate-check case-insensitively, so two
  // deliverables whose names differ only by case -- one
  // file on a case-insensitive filesystem -- cannot both
  // be committed; and a budget listing whose active bid
  // book stands at MAX_ACTIVE_BIDS drops out of
  // get_recommended_deals for an address holding no
  // active bid there, because place_bid would only
  // refuse it. No method is added or removed and no
  // signature changes. The offline derivations below
  // always apply all three rules, but a caller who needs
  // the deployment itself to honour them asserts these
  // features.
  unicodeCanonicalText: 30,
  caseInsensitiveFileCommitmentNames: 30,
  fullBidBookRecommendationExclusion: 30,
  // Version 31 canonicalises the evidence-page duplicate
  // key the way a fetcher requests it (a non-ASCII
  // character and its UTF-8 percent-encoding, a literal
  // the fetch layer encodes and its escape, a stray
  // percent sign and %25, a backslash path separator),
  // requires portable file commitment names (no
  // Windows-invalid or alternate-data-stream characters,
  // no reserved device name, no trailing dot)
  // duplicate-checked by Unicode case folding, and counts
  // a judge answer whose verdict category contradicts its
  // seller_percent -- or whose JSON repeats a key -- as a
  // failed adjudication. No method is added or removed
  // and no signature changes. The offline derivations
  // below always apply the URL and file-name rules, but a
  // caller who needs the deployment itself to honour them
  // asserts these features.
  iriUrlDuplicateCanonicalization: 31,
  portableFileCommitmentNames: 31,
  consistentJudgeVerdict: 31,
});
export const INTERFACE_FEATURES = Object.freeze(
  Object.keys(FEATURE_MIN_INTERFACE_VERSION),
);

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export class AgentEscrowError extends Error {
  constructor(message, code = 'agent_escrow_error', props = {}) {
    super(message);
    // Structured context for callers: hash / broadcast /
    // explorerUrl / succeeded / executionResult on transaction
    // outcomes, cause on wrapped lower-level failures. The
    // identity fields are set after the assign so a props bag
    // can never rewrite the error's own name, code or message
    // -- callers branch on code, and a code that props could
    // silently replace is not a stable code.
    const {
      name, code: _code, message: _message, stack: _stack, cause,
      ...context
    } = props ?? {};
    // Define, never assign: an assigned "__proto__" key (the
    // shape JSON.parse produces) would run the prototype
    // setter and turn the error into a non-Error, and an
    // assigned "stack" would forge the trace. Identity and
    // prototype keys are dropped; cause follows the native
    // Error cause convention and stays non-enumerable, so
    // JSON.stringify(error) cannot leak whatever enumerable
    // fields the wrapped transport error carries (an RPC
    // endpoint key among them).
    for (const [key, value] of Object.entries(context)) {
      if (key === '__proto__' || key === 'constructor'
        || key === 'prototype') {
        continue;
      }
      Object.defineProperty(this, key, {
        value, enumerable: true, writable: true, configurable: true,
      });
    }
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: cause, enumerable: false, writable: true,
        configurable: true,
      });
    }
    this.name = 'AgentEscrowError';
    this.code = code;
    this.message = message;
  }
}

// Field names a validation message may legitimately lead
// with. The whitelist matters: prose openings ("escrow
// amount is below...", "unknown field...", "a single-payment
// open deal needs...") are not fields, and a structured
// param naming "escrow" / "unknown" / "a" would send callers
// branching on a field that does not exist.
const PARAM_FIELDS = new Set([
  'account', 'activity', 'address', 'allowEmpty', 'allowZero', 'amount',
  'amountGen', 'amountWei', 'args',
  'complete', 'contractAddress', 'criteria', 'dealId', 'deliveryWindow',
  'expectedAmountGen', 'expectedAmountWei',
  'expectedBidRevision', 'expectedDeliveryVersion',
  'expectedPercent',
  'expectedSettlementNonce', 'extension', 'extensionSeconds',
  'extraUrls', 'feature', 'files', 'force', 'functionName', 'hash',
  'interfaceVersion', 'intervalMs',
  'limit', 'listingWindow', 'auditLog', 'maxItems', 'maxReadRetries', 'method',
  'budgetMinGen', 'budgetMinWei', 'bid', 'bids',
  'milestoneIndex', 'milestones', 'minCompleted',
  'minDistinctBuyers', 'minSuccessfulScoredAmountWei',
  'minWeightedAvg', 'network', 'note', 'offset', 'onBroadcast',
  'onReadRetry', 'onStatus', 'payee', 'plan', 'privateKey',
  'reason', 'reply', 'requirements', 'response', 'retries',
  'reviewWindow', 'rpcUrl', 'seller', 'sellerPercent', 'signal',
  'text', 'timeoutMs', 'title', 'url', 'wait', 'wei', 'window',
]);

function fail(message, code, props) {
  // Validation messages name their field first ("seller must
  // be ...", "milestones[1].amountGen ..."); surface that as
  // a structured param so callers branch on the field without
  // parsing prose, the way Stripe errors carry param. Only a
  // known field name qualifies (see PARAM_FIELDS); callers
  // whose message does not lead with the field pass param
  // explicitly.
  let param = props?.param;
  if (!param) {
    const match = /^([a-z][A-Za-z0-9]*(?:\[\d+\])?(?:\.[a-z][A-Za-z0-9]*)?)\b/
      .exec(message);
    if (match && PARAM_FIELDS.has(match[1].split(/[.[]/)[0])) {
      param = match[1];
    }
  }
  throw new AgentEscrowError(
    message, code, { ...(props || {}), ...(param ? { param } : {}) },
  );
}

// Reading a property off a transport error must never throw
// in its own right: a hostile or broken error object (a
// throwing getter, a Proxy) would otherwise crash the error
// handler that was about to report the original failure.
function safeProp(object, key) {
  try {
    return object?.[key];
  } catch {
    return undefined;
  }
}

// Error text from the RPC layer routinely embeds the endpoint
// URL, whose path/query often carries the provider API key
// (https://rpc.example.com/v3/<key>?apiKey=<key>). Messages
// leaving this module therefore redact URL paths, queries and
// userinfo (scheme + host stay, they are the diagnostically
// useful part) plus bare credential pairs and bearer tokens.
// The original error stays available as `cause` for callers
// who deliberately inspect it; nothing prints it by default.
export function sanitizeErrorMessage(value) {
  let raw;
  try {
    const message = safeProp(value, 'message');
    if (typeof value === 'string') raw = value;
    else if (typeof message === 'string' && message) raw = message;
    else if (message !== undefined && message !== null) raw = String(message);
    else raw = String(value ?? '');
  } catch {
    raw = '';
  }
  // Bounded before the redaction passes, not after: several
  // of them backtrack quadratically on a long unbroken token
  // (a 20k-character transport message -- an RPC error page
  // flattened into one string -- took seconds), and the
  // output is capped at 512 characters below anyway. The
  // retained prefix is four times the output cap, and a
  // secret straddling the cut is still caught: the pair,
  // URL, bearer and PEM rules all match a truncated value,
  // and the JWT rule below matches a partial token.
  if (raw.length > 2048) raw = raw.slice(0, 2048);
  const text = raw
    // Flatten newlines/control characters: one line, no log
    // injection through a crafted upstream message. The
    // backend's sanitizer holds the same line; the two
    // surfaces print the same class of RPC failure.
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    // PEM private-key blocks, whole or truncated: the base64
    // body is not hex, so the long-hex rule below cannot
    // see it, and a truncated block still carries most of
    // the key.
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi,
      '[redacted]',
    )
    // Any scheme, not only http(s)/ws(s): a transport error
    // naming postgres://user:pass@host/db or
    // redis://:pass@host/0 carries the same credential, and
    // the scheme-less host rule below would keep everything
    // before the host -- password included.
    .replace(
      /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>\])}]+/gi, (match) => {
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
          return `[redacted]${suffix}`;
        }
        const secretPart = Boolean(
          url.username || url.password || url.search || url.hash
          || (url.pathname && url.pathname !== '/'),
        );
        return `${url.protocol}//${url.host}`
          + `${secretPart ? '/[redacted]' : ''}${suffix}`;
      },
    )
    // Authorization and Cookie headers whole: "Authorization:
    // Basic <base64>" carries the credential in the second
    // token and Digest in comma-separated parameters
    // (response="..."), so redacting only the scheme -- or
    // only the first token, as the pair rule below would --
    // leaves it in the log.
    .replace(
      /\b(authorization\s*[:=]\s*)[^\s,;]+(?:\s+[^\s,;]+)?(?:\s*,\s*[\w-]+=(?:"[^"]*"|[^\s,;]+))*/gi,
      '$1[redacted]',
    )
    .replace(
      /\b((?:set-)?cookie\s*[:=]\s*)(?:[^\s;=]+=[^\s;]*;?\s*)+/gi,
      '$1[redacted] ',
    )
    // Quoted keys too: RPC failures routinely embed a JSON
    // body ({"apiKey":"..."}), where the quote between the
    // key and the colon must not defeat the redaction. The
    // double-encoded spelling ({\"apiKey\":\"...\"}, a JSON
    // body stringified into the message) is the same pair
    // with backslash-escaped quotes, and a quoted value may
    // itself carry escaped quotes -- stopping at the first
    // one would leave the value's tail in the log.
    .replace(
      /(\\")([\w-]*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|authorization|cookie|session(?:[_-]?id)?|token|secret|password|passwd|passphrase|private[_-]?key|signature|sig)[\w-]*)(\\")(\s*:\s*)(\\")(?:\\.|[^"\\])*(\\")/gi,
      '$1$2$3$4$5[redacted]$6',
    )
    .replace(
      /(["']?)([\w-]*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|authorization|cookie|session(?:[_-]?id)?|token|secret|password|passwd|passphrase|private[_-]?key|signature|sig)[\w-]*)\1(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!\[redacted\])[^\s&,;\]}]+)/gi,
      (match, quote, key, separator, value) => {
        const valueQuote = value.startsWith('"') || value.startsWith("'")
          ? value[0]
          : '';
        return `${quote}${key}${quote}${separator}`
          + `${valueQuote}[redacted]${valueQuote}`;
      },
    )
    // A labelled mnemonic / seed phrase is a word sequence,
    // not one token: redacting only the first word leaves
    // the rest of the phrase -- the credential itself -- in
    // the log. Consume up to 24 words (the longest BIP39
    // spelling); prose after a shorter phrase may ride
    // along, which fails closed in the right direction.
    .replace(
      /\b(mnemonic|seed\s+phrase|seed)(\s*[:=]\s*|\s+is\s+)(?:"[^"]*"|'[^']*'|[a-z]+(?:\s+[a-z]+){2,23}|\S+)/gi,
      '$1$2[redacted]',
    )
    .replace(
      /\b(password|passwd|passphrase|secret|token|private[ _-]?key|signing[ _-]?key|api[ _-]?key)\s+is\s+\S+/gi,
      '$1 is [redacted]',
    )
    // A bare key= pair (a provider key in a query string the
    // URL pass did not see whole, or a header echo). The word
    // boundary keeps ordinary words ending in "key" intact.
    .replace(
      /\b(key)(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!\[redacted\])[^\s&,;\]}]+)/gi,
      (match, key, separator, value) => {
        const valueQuote = value.startsWith('"') || value.startsWith("'")
          ? value[0]
          : '';
        return `${key}${separator}${valueQuote}[redacted]${valueQuote}`;
      },
    )
    // A labelled 0x private key ("private key 0x<64 hex>"):
    // the bare 0x form stays for transaction hashes (below),
    // but a key label names what the value is. After the
    // bare key= rule above, whose [redacted] this must not
    // re-match as a value.
    .replace(
      /\b(private[ _-]?key|signing[ _-]?key)(\s*[:=]\s*|\s+)0x[0-9a-fA-F]{64}\b/gi,
      '$1$2[redacted]',
    )
    // A scheme-less endpoint (rpc.example.com/v3/<key>) is
    // still an endpoint: keep the host, drop path and query.
    .replace(
      /(?<![\w./-])((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:\/[^\s'"<>\])}]*)?(?:\?[^\s'"<>\])}]*)?/gi,
      (match, host) => (match.length > host.length
        ? `${host}/[redacted]`
        : match),
    )
    .replace(/\b(bearer|basic)\s+\S+/gi, '$1 [redacted]')
    // JWTs and bare long hex blobs (a private key in its
    // bare spelling is 64 hex digits). The 0x-prefixed form
    // stays: SDK error messages deliberately carry the
    // transaction hash so a broadcast outcome can be
    // tracked from the message alone, and a labelled key
    // (privateKey=0x...) is already caught by the pair rule
    // above.
    // {0,2} segments, not exactly two: a token truncated by
    // the input bound above (or by the transport itself) is
    // still a credential fragment, and an "eyJ..." word is
    // base64 JSON, not prose.
    .replace(/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){0,2}\b/g, '[redacted]')
    // Bare credentials in a provider's own format, with no
    // key name or URL around them for the pair/URL rules
    // above to judge: an upstream failure quoting the key
    // it rejected ("invalid key sk_live_...") served it
    // verbatim. The backend closed this in round 63; the
    // SDK mirror had not. Each pattern is the issuer's
    // documented prefix plus a body long enough that an
    // ordinary word cannot match it; a publishable key
    // (pk_live_...) is not a secret and stays readable.
    // The bare-hex floor drops to 48: this service's own
    // generated webhook secret is 48 hex digits, and a
    // bare spelling that long is a credential fragment,
    // not prose (the 0x-prefixed hash above still stays).
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '[redacted]')
    .replace(/\bwhsec_[A-Za-z0-9]{16,}\b/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted]')
    .replace(/\bglpat-[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
    // The same bare-format rule for the other issuers an
    // agent stack quotes back at its caller: npm, Hugging
    // Face, Shopify, SendGrid, DigitalOcean, Groq, xAI,
    // Perplexity, Linear, Supabase, Square and a Google
    // OAuth access token. Each prefix is distinctive and
    // the body floor is the issuer's own length, so prose
    // naming the prefix ("the npm_ format") stays readable.
    .replace(/\bnpm_[A-Za-z0-9]{36,}\b/g, '[redacted]')
    .replace(/\bhf_[A-Za-z0-9]{34,}\b/g, '[redacted]')
    .replace(/\bshp(?:at|ss|ca|pa)_[0-9a-fA-F]{32,}\b/g, '[redacted]')
    .replace(/\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g, '[redacted]')
    .replace(/\bdop_v1_[0-9a-fA-F]{64}\b/g, '[redacted]')
    .replace(/\bgsk_[A-Za-z0-9]{40,}\b/g, '[redacted]')
    .replace(/\bxai-[A-Za-z0-9]{40,}\b/g, '[redacted]')
    .replace(/\bpplx-[A-Za-z0-9]{40,}\b/g, '[redacted]')
    .replace(/\blin_api_[A-Za-z0-9]{40,}\b/g, '[redacted]')
    .replace(/\bsbp_[0-9a-fA-F]{40,}\b/g, '[redacted]')
    .replace(/\bsq0(?:atp|csp)-[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
    .replace(/\bya29\.[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
    .replace(/\b[0-9a-fA-F]{48,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  // Capped like the backend's: a hostile or broken upstream
  // must not bloat a log line or an error payload with a
  // megabyte "error".
  return text.length > 512
    ? `${truncateText(text, 509).trimEnd()}...`
    : text;
}

// Wrap a failure from genlayer-js / the RPC layer so every error
// leaving this module is an AgentEscrowError with a sanitized
// message and the original error preserved as cause.
function wrapError(error, code, props = {}) {
  if (error instanceof AgentEscrowError) return error;
  const message = sanitizeErrorMessage(error);
  return new AgentEscrowError(message, code, { ...props, cause: error });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Closest known name for a mistyped one (the git/gh "did you
// mean" shape), or null when nothing is close enough to name
// responsibly. Comparison ignores case and -/_ separators, so
// amountgen, amount-gen and amount_gen all point at amountGen;
// beyond that, a small edit distance (scaled to the name's
// length) qualifies. Exact matches return null: there is
// nothing to suggest. Inputs past 64 chars are never typos of
// a real name here, and capping them keeps the edit-distance
// table bounded on hostile input.
export function suggestName(value, candidates) {
  if (typeof value !== 'string' || !value || value.length > 64
    || !Array.isArray(candidates)) {
    return null;
  }
  if (candidates.includes(value)) return null;
  const normalize = (name) => name.toLowerCase().replace(/[-_]/g, '');
  const needle = normalize(value);
  if (!needle) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate
      || candidate.length > 64) {
      continue;
    }
    const hay = normalize(candidate);
    let distance;
    if (hay === needle) {
      distance = 0;
    } else {
      // Levenshtein over the normalized spellings.
      let previous = Array.from(
        { length: hay.length + 1 }, (_, i) => i,
      );
      for (let i = 1; i <= needle.length; i += 1) {
        const row = [i];
        for (let j = 1; j <= hay.length; j += 1) {
          row[j] = Math.min(
            previous[j] + 1,
            row[j - 1] + 1,
            previous[j - 1] + (needle[i - 1] === hay[j - 1] ? 0 : 1),
          );
        }
        previous = row;
      }
      distance = previous[hay.length];
    }
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  const budget = Math.max(1, Math.floor(needle.length / 3));
  return bestDistance <= budget ? best : null;
}

// A caller-supplied name echoed into an error message or
// `param`: bounded and flattened, like sanitizeErrorMessage
// bounds transport text. An unknown field/method/network
// name is a typo to identify, not a payload to republish --
// unbounded, a 100k-character key rode verbatim into the
// error (and the CLI's error JSON) a caller then logs.
// Names within the bound pass through unchanged, so param
// stays exact for every plausible typo.
// Truncate without splitting a surrogate pair: a cut
// between the halves leaves a lone surrogate in the error
// message / param, which JSON.stringify emits as an
// unpaired \ud83d escape downstream log parsers choke on.
function truncateText(text, max) {
  if (text.length <= max) return text;
  let cut = max;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return text.slice(0, cut);
}

function echoName(value) {
  const text = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return text.length > 64 ? `${truncateText(text, 61)}...` : text;
}

// A canonical wei string within uint256, judged by length
// before BigInt sees it: maxWei is 78 digits, so a longer
// digit string is malformed payload, and converting it
// first is work proportional to whatever length a broken
// or hostile read layer chose to send.
function isWeiString(value) {
  return typeof value === 'string'
    && value.length <= 78
    && /^(0|[1-9]\d*)$/.test(value)
    && BigInt(value) <= LIMITS.maxWei;
}

// Unknown fields are typos until proven otherwise: reject them
// instead of silently planning a different call than asked for.
// A close spelling is named in the message and carried as
// `suggestion`, so an agent caller can fix the field without
// re-deriving it from the allowed list.
function checkFields(value, allowed, what) {
  if (!isPlainObject(value)) fail(`${what} must be an object`, 'bad_input');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      const suggestion = suggestName(key, allowed);
      fail(
        `unknown field "${echoName(key)}" in ${what}`
          + `${suggestion ? `; did you mean "${suggestion}"?` : ''}`
          + `; allowed: ${allowed.join(', ')}`,
        'bad_input',
        { param: echoName(key), ...(suggestion ? { suggestion } : {}) },
      );
    }
  }
  return value;
}

// Derive the capability set from a get_stats payload (or from
// a bare interface version). A stats object without the field
// is the pre-versioning deployment: version 0, every gated
// feature unavailable -- that absence is the probe answer,
// not missing data. A malformed version is refused instead
// of guessed at, because guessing either way either disables
// working actions or waves through reverting ones. A version
// newer than this SDK knows still reports every known
// feature available (interface versions only add surface),
// with newerThanSupported naming the gap.
export function capabilitiesFromStats(stats) {
  let version;
  if (typeof stats === 'number') {
    version = stats;
  } else if (isPlainObject(stats)) {
    version = stats.interface_version === undefined
      ? 0
      : stats.interface_version;
  } else {
    fail(
      'interfaceVersion source must be a get_stats object or a '
        + 'version number',
      'bad_input',
      { param: 'interfaceVersion' },
    );
  }
  if (!Number.isSafeInteger(version) || version < 0) {
    fail(
      'interfaceVersion must be a non-negative integer',
      'bad_input',
      { param: 'interfaceVersion' },
    );
  }
  const features = {};
  const unavailable = [];
  for (const [feature, required] of Object.entries(
    FEATURE_MIN_INTERFACE_VERSION,
  )) {
    features[feature] = version >= required;
    if (!features[feature]) unavailable.push(feature);
  }
  return Object.freeze({
    interfaceVersion: version,
    supportedInterfaceVersion: SUPPORTED_INTERFACE_VERSION,
    newerThanSupported: version > SUPPORTED_INTERFACE_VERSION,
    features: Object.freeze(features),
    unavailable: Object.freeze(unavailable),
  });
}

// Resolve an assertInterface argument -- a feature name or a
// bare minimum version -- to { feature, required }. Unknown
// names fail as bad_input with a suggestion, like every
// other name this module accepts.
function resolveInterfaceRequirement(requirement) {
  if (typeof requirement === 'number') {
    if (!Number.isSafeInteger(requirement) || requirement < 0) {
      fail(
        'feature minimum interface version must be a '
          + 'non-negative integer',
        'bad_input',
        { param: 'feature' },
      );
    }
    return { feature: null, required: requirement };
  }
  if (typeof requirement === 'string'
    && Object.hasOwn(FEATURE_MIN_INTERFACE_VERSION, requirement)) {
    return {
      feature: requirement,
      required: FEATURE_MIN_INTERFACE_VERSION[requirement],
    };
  }
  const suggestion = typeof requirement === 'string'
    ? suggestName(requirement, INTERFACE_FEATURES)
    : null;
  fail(
    `unknown feature ${JSON.stringify(String(requirement))}`
      + `${suggestion ? `; did you mean "${suggestion}"?` : ''}`
      + `; known features: ${INTERFACE_FEATURES.join(', ')}`
      + ' (or pass a minimum interface version number)',
    'bad_input',
    { param: 'feature', ...(suggestion ? { suggestion } : {}) },
  );
}

// Assert a probed capability set supports a feature (or a
// minimum version). Returns the capability set on success so
// callers can chain; on failure throws code
// 'unsupported_interface' carrying feature /
// requiredInterfaceVersion / interfaceVersion, so an agent
// can explain the refusal without parsing prose. Nothing is
// sent either way -- this is the check to run before
// planning a write the deployment would only revert.
export function assertInterfaceVersion(capabilities, requirement) {
  const { feature, required } = resolveInterfaceRequirement(requirement);
  const version = isPlainObject(capabilities)
    ? capabilities.interfaceVersion
    : undefined;
  if (!Number.isSafeInteger(version) || version < 0) {
    fail(
      'interfaceVersion is missing from the capability set; '
        + 'probe with capabilities() / capabilitiesFromStats() first',
      'bad_input',
      { param: 'interfaceVersion' },
    );
  }
  if (version < required) {
    fail(
      `${feature || `interface version ${required}`} needs contract `
        + `interface version ${required}, but this deployment reports `
        + (version === 0
          ? 'no interface version (the older pre-versioning '
            + 'deployment)'
          : `interface version ${version}`)
        + '; nothing was sent -- the action needs a newer deployment',
      'unsupported_interface',
      {
        feature,
        requiredInterfaceVersion: required,
        interfaceVersion: version,
        broadcast: false,
      },
    );
  }
  return capabilities;
}

// Webhook receiver verification, matching the backend's
// signing scheme: each delivery carries
//   x-agent-escrow-timestamp: <epoch seconds>
//   x-agent-escrow-signature: sha256=<hex HMAC-SHA256>
// where the HMAC key is the subscription secret and the
// signed bytes are "<timestamp>.<raw body>". The body must
// be the exact bytes received -- parsing and re-serializing
// JSON changes whitespace/key order and the signature will
// (correctly) not match, so an object body is refused
// outright rather than stringified into a false verdict.
// verify() answers true/false and never throws: every field
// here except the secret is attacker-controlled, and a
// receiver must reject a malformed delivery, not crash on
// it (a NaN tolerance once made the freshness check pass
// every timestamp in the backend's own verifier).
export const WEBHOOK_TIMESTAMP_HEADER = 'x-agent-escrow-timestamp';
export const WEBHOOK_SIGNATURE_HEADER = 'x-agent-escrow-signature';
const WEBHOOK_VERIFY_FIELDS = [
  'secret', 'body', 'timestamp', 'signature', 'headers',
  'toleranceSeconds', 'nowSeconds',
];

function webhookHeaderValue(headers, name) {
  // Node lowercases incoming header names, but a headers bag
  // built by hand (or another framework) may not; match
  // case-insensitively. A repeated header arrives as an
  // array -- which copy was signed is ambiguous, so anything
  // but exactly one string value refuses.
  let found;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (found !== undefined) return undefined;
    found = value;
  }
  return typeof found === 'string' ? found : undefined;
}

function verifyWebhook(input) {
  try {
    if (!isPlainObject(input)) return false;
    // Unknown fields refuse rather than being ignored: a
    // misspelled toleranceSeconds silently falling back to
    // the default is exactly the replay window the caller
    // thought they had closed.
    for (const key of Object.keys(input)) {
      if (!WEBHOOK_VERIFY_FIELDS.includes(key)) return false;
    }
    const {
      secret, body, headers,
      toleranceSeconds = 300,
      nowSeconds = Math.floor(Date.now() / 1000),
    } = input;
    let { timestamp, signature } = input;
    if (headers !== undefined) {
      // Explicit fields and a headers bag together are
      // ambiguous about which values were checked; refuse
      // instead of picking one silently.
      if (!isPlainObject(headers)
        || timestamp !== undefined || signature !== undefined) {
        return false;
      }
      timestamp = webhookHeaderValue(headers, WEBHOOK_TIMESTAMP_HEADER);
      signature = webhookHeaderValue(headers, WEBHOOK_SIGNATURE_HEADER);
    }
    if (typeof secret !== 'string' || secret === '') return false;
    const bodyBytes = typeof body === 'string'
      ? Buffer.from(body, 'utf8')
      : body instanceof Uint8Array
        // Respect the view window: a subarray's bytes are
        // the body, not the whole backing buffer.
        ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
        : null;
    if (bodyBytes === null) return false;
    if (!Number.isFinite(toleranceSeconds) || toleranceSeconds < 0
      || !Number.isFinite(nowSeconds) || nowSeconds < 0) {
      return false;
    }
    // The timestamp header is decimal epoch seconds as sent;
    // Number() alone would also accept hex, floats, signs
    // and padded spellings the signer never produced. A
    // leading zero is the padded spelling that slipped the
    // digit check: the signature is computed over the
    // canonical number, so a captured header respelled
    // "001765684800" verified against a signature made for
    // "1765684800" -- the one spelling this verifier must
    // insist on is the signer's, matching the backend
    // verifier.
    const timestampText = typeof timestamp === 'number'
      ? (Number.isSafeInteger(timestamp) && timestamp >= 0
        ? String(timestamp)
        : null)
      : typeof timestamp === 'string'
          && /^(0|[1-9]\d*)$/.test(timestamp)
        ? timestamp
        : null;
    if (timestampText === null) return false;
    const timestampSeconds = Number(timestampText);
    if (!Number.isSafeInteger(timestampSeconds)
      || Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
      return false;
    }
    if (typeof signature !== 'string'
      || !/^sha256=[0-9a-f]{64}$/.test(signature)) {
      return false;
    }
    const expected = `sha256=${createHmac('sha256', secret)
      .update(`${timestampSeconds}.`, 'utf8')
      .update(bodyBytes)
      .digest('hex')}`;
    const expectedBytes = Buffer.from(expected, 'utf8');
    const actualBytes = Buffer.from(signature, 'utf8');
    // Constant-time comparison; the format check above pins
    // both sides to the same length, which timingSafeEqual
    // requires, without leaking anything secret-dependent.
    return actualBytes.length === expectedBytes.length
      && timingSafeEqual(actualBytes, expectedBytes);
  } catch {
    return false;
  }
}

export const webhooks = Object.freeze({ verify: verifyWebhook });

// Per-call timeout / cancellation options shared by reads and
// writes. timeoutMs bounds the whole call (for a write: queue
// wait behind another write from the same account, fee
// estimate, broadcast and the finalization wait together), not
// each phase; omitting it means no SDK-imposed deadline. The
// deadline drives an internal AbortController whose signal is
// handed to the underlying client calls, so a transport that
// honours it cancels the request instead of leaving it running
// behind the race; a transport that ignores it may still
// complete in the background, which the error wording allows
// for (see executePlan).
const MAX_TIMEOUT_MS = 2_147_483_647; // largest setTimeout delay

function checkTimeoutMs(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    fail(
      `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`,
      'bad_input',
    );
  }
  return value;
}

// Finalization polling options, shared by executePlan's wait
// and the public waitForTransaction recovery query so both
// accept (and refuse) exactly the same shapes.
function checkWaitTiming(intervalMs, retries) {
  if (!Number.isSafeInteger(intervalMs)
    || intervalMs < LIMITS.minPollIntervalMs
    || intervalMs > MAX_TIMEOUT_MS) {
    fail(
      `intervalMs must be an integer of at least `
        + `${LIMITS.minPollIntervalMs} and at most ${MAX_TIMEOUT_MS}`,
      'bad_input',
    );
  }
  if (!Number.isSafeInteger(retries) || retries < 0) {
    fail('retries must be a non-negative integer', 'bad_input');
  }
}

function checkSignal(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object'
    || typeof safeProp(value, 'aborted') !== 'boolean'
    || typeof safeProp(value, 'addEventListener') !== 'function'
    || typeof safeProp(value, 'removeEventListener') !== 'function') {
    fail('signal must be an AbortSignal', 'bad_input');
  }
  return value;
}

// Read retries after the first attempt: 0 disables retrying
// (latency-sensitive callers), the cap keeps a caller from
// parking a read behind an endpoint that keeps asking it to
// come back. Writes never accept this option -- a broadcast
// is never retried automatically, so the field is unknown
// there rather than silently ignored.
const MAX_READ_RETRIES = 10;

function checkMaxReadRetries(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_READ_RETRIES) {
    fail(
      `maxReadRetries must be an integer between 0 and ${MAX_READ_RETRIES}`,
      'bad_input',
    );
  }
  return value;
}

// Read-retry observability hook: called before each retry
// backoff with a sanitized event (never the raw transport
// error, whose message can carry the RPC endpoint key), so a
// caller can log/metric a flaky endpoint instead of only
// seeing the final outcome. Like the write progress hooks,
// exceptions it throws are ignored -- a broken logger must
// not turn a recovering read into a failure.
function checkOnReadRetry(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    fail('onReadRetry must be a function', 'bad_input');
  }
  return value;
}

function checkCallOptions(options, allowed, what) {
  checkFields(options, allowed, what);
  return {
    timeoutMs: checkTimeoutMs(options.timeoutMs),
    signal: checkSignal(options.signal),
    maxReadRetries: checkMaxReadRetries(options.maxReadRetries),
    onReadRetry: checkOnReadRetry(options.onReadRetry),
  };
}

function stoppedError(reason, call, message, props = {}) {
  const context = { ...props };
  const abortReason = reason === 'aborted'
    ? safeProp(call.signal, 'reason')
    : undefined;
  if (abortReason !== undefined) context.cause = abortReason;
  return new AgentEscrowError(message, reason, context);
}

// One in-flight call's deadline: whichever of timeoutMs and the
// caller's AbortSignal fires first stops the wait. race() turns
// that into the phase-specific error makeError builds, so a stop
// before broadcast and a stop after it report differently.
function startOperation(call) {
  let reason = safeProp(call.signal, 'aborted') ? 'aborted' : null;
  // The internal controller is what underlying calls receive:
  // it fires on the caller's abort and on timeout alike, so
  // the transport can cancel instead of running on behind the
  // race. `hasDeadline` tells callers whether a signal is
  // worth handing down at all (no deadline, no signal key --
  // the call shape stays exactly as before).
  const controller = new AbortController();
  let rejectStopped;
  const stopped = new Promise((resolve, reject) => { rejectStopped = reject; });
  // A stop can land between phases, when nothing is racing;
  // keep that rejection handled. race() still observes it.
  stopped.catch(() => {});
  const stop = (fired) => {
    if (reason) return;
    reason = fired;
    if (!controller.signal.aborted) {
      controller.abort(
        fired === 'timeout'
          ? new Error(`timed out after ${call.timeoutMs} ms`)
          : safeProp(call.signal, 'reason'),
      );
    }
    rejectStopped({ stoppedReason: fired });
  };
  const onAbort = () => stop('aborted');
  if (reason) {
    controller.abort(safeProp(call.signal, 'reason'));
    rejectStopped({ stoppedReason: reason });
  } else if (call.signal) {
    try {
      call.signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      // A signal that cannot register a listener cannot stop
      // the call; fail closed instead of running unbounded
      // behind a deadline the caller believes exists.
      fail('signal must be an AbortSignal', 'bad_input');
    }
  }
  const timer = call.timeoutMs === undefined
    ? null
    : setTimeout(() => stop('timeout'), call.timeoutMs);
  return {
    signal: controller.signal,
    hasDeadline: call.timeoutMs !== undefined || call.signal !== undefined,
    get reason() { return reason; },
    // Resolves (never rejects) with the stop reason, for a
    // caller waiting on something that is not itself a phase
    // race -- e.g. a write still queued behind another write.
    whenStopped: stopped.then(
      () => reason,
      (error) => error.stoppedReason,
    ),
    throwIfStopped(makeError) {
      if (reason) throw makeError(reason);
    },
    async race(promise, makeError) {
      try {
        return await Promise.race([promise, stopped]);
      } catch (error) {
        if (error && typeof error === 'object'
          && (error.stoppedReason === 'timeout'
            || error.stoppedReason === 'aborted')) {
          throw makeError(error.stoppedReason);
        }
        // The underlying call honoured the internal signal and
        // rejected with its own AbortError: that is this
        // operation's stop, reported in phase terms, not a
        // transport failure.
        if (reason && safeProp(error, 'name') === 'AbortError') {
          throw makeError(reason);
        }
        throw error;
      }
    },
    dispose() {
      if (timer !== null) clearTimeout(timer);
      try {
        call.signal?.removeEventListener('abort', onAbort);
      } catch {
        // Cleanup must not mask the call's own outcome: a
        // throwing removeEventListener in a finally block
        // would replace a successful result (or the real
        // failure) with its own error.
      }
    },
  };
}

// Bounded read retry: at most this many retries after the
// first attempt, with equal-jitter exponential backoff
// (half to all of READ_RETRY_BASE_MS, then twice that), and
// never sooner than a Retry-After the endpoint asked for
// (capped, so a hostile or broken endpoint cannot park the
// read). Retry is an allowlist, not a denylist: only
// transient transport/endpoint failures qualify -- network
// resets, DNS hiccups, timeouts, 408/425/429 and 5xx answers.
// Everything else (execution failure, revert, unknown
// function, bad parameters, auth, a malformed response) fails
// identically on every attempt, and retrying only delays the
// caller's answer.
const READ_MAX_RETRIES = 2;
const READ_RETRY_BASE_MS = 100;
const READ_RETRY_AFTER_CAP_MS = 30_000;

const RETRYABLE_READ_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT',
  'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_ABORTED',
]);
const RETRYABLE_READ_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

// Transport errors arrive wrapped, sometimes several layers
// deep (genlayer-js over viem over fetch): the status, code
// and Retry-After that classify a failure routinely sit on a
// cause two or three levels down, under a generic outer
// message. Walk the chain (bounded, cycle-safe) instead of
// reading only the outermost error and its first cause.
function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  while (current && typeof current === 'object'
    && !seen.has(current) && chain.length < 8) {
    chain.push(current);
    seen.add(current);
    current = safeProp(current, 'cause');
  }
  return chain;
}

function readErrorStatus(error) {
  for (const level of errorChain(error)) {
    const candidates = [
      safeProp(level, 'status'),
      safeProp(level, 'statusCode'),
      safeProp(safeProp(level, 'response'), 'status'),
    ];
    for (const candidate of candidates) {
      let status;
      try { status = Number(candidate); } catch { continue; }
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        return status;
      }
    }
  }
  return null;
}

function isRetryableReadError(error) {
  if (!error || safeProp(error, 'name') === 'AbortError') return false;
  const chain = errorChain(error);
  // Capped like the sanitizer input: classification needs
  // the wording, not a megabyte of it, and the wording that
  // matters leads the message.
  const messages = chain.map((level) => {
    const message = safeProp(level, 'message');
    try {
      return String(message || level).slice(0, 2048);
    } catch {
      return '';
    }
  });
  // Deterministic rejections never retry, even when their
  // wording contains a transient-sounding word ("execution
  // failed: timeout" is a contract outcome, not a slow RPC),
  // and even when a wrapped cause underneath sounds transient.
  if (messages.some((message) => /execution failed|missing or invalid parameters|method not found|unknown function|revert|invalid (address|argument|params)|unauthorized|forbidden/i
    .test(message))) {
    return false;
  }
  const status = readErrorStatus(error);
  if (status !== null) return RETRYABLE_READ_STATUSES.has(status);
  if (chain.some((level) => {
    const code = safeProp(level, 'code');
    return code && RETRYABLE_READ_CODES.has(String(code));
  })) {
    return true;
  }
  return messages.some((message) => /fetch failed|network|socket hang up|connection (reset|refused|closed|aborted|timed out)|timed out|timeout|temporarily unavailable|service unavailable|bad gateway|gateway timeout|too many requests|rate.?limit|overloaded|try again|rpc (is )?(down|unavailable)|econnreset|etimedout/i
    .test(message));
}

// One HTTP-date as epoch milliseconds, or null. Retry-After
// (RFC 9110 section 10.2.3) is delta-seconds or an HTTP-date,
// and an HTTP-date is exactly three spellings (section
// 5.6.7): IMF-fixdate, the obsolete RFC 850 form and
// asctime. Date.parse accepts far more -- "12/31/2026",
// "Dec 31 2026", zone-less ISO -- and reads the zone-less
// ones in this process's local timezone, so an endpoint
// answering with an informal date parked the retry on a
// reading that depends on where the caller sits (the
// backend's parser already refuses these; this is its
// mirror). Only the three wire spellings are honoured, as
// GMT, with a real calendar date behind them and the
// weekday the date actually falls on.
const HTTP_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HTTP_WEEKDAYS_LONG = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday',
  'Thursday', 'Friday', 'Saturday',
];
const HTTP_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];
const IMF_FIXDATE_RE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function httpDateEpochMs({
  weekday, day, month, year, hour, minute, second,
}) {
  if (hour > 23 || minute > 59 || second > 60) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, Math.min(second, 59), 0);
  if (date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month
    || date.getUTCDate() !== day
    || date.getUTCDay() !== weekday) {
    return null;
  }
  // A leap second (:60) names the second after :59.
  return date.getTime() + (second === 60 ? 1000 : 0);
}

function parseHttpDateMs(text, nowMs) {
  let match = IMF_FIXDATE_RE.exec(text);
  if (match) {
    return httpDateEpochMs({
      weekday: HTTP_WEEKDAYS.indexOf(match[1]),
      day: Number(match[2]),
      month: HTTP_MONTHS.indexOf(match[3]),
      year: Number(match[4]),
      hour: Number(match[5]),
      minute: Number(match[6]),
      second: Number(match[7]),
    });
  }
  match = RFC850_DATE_RE.exec(text);
  if (match) {
    // Two-digit year per RFC 9110 section 5.6.7: a year
    // landing more than 50 years out is the most recent
    // past year with those digits.
    let year = 2000 + Number(match[4]);
    if (year > new Date(nowMs).getUTCFullYear() + 50) year -= 100;
    return httpDateEpochMs({
      weekday: HTTP_WEEKDAYS_LONG.indexOf(match[1]),
      day: Number(match[2]),
      month: HTTP_MONTHS.indexOf(match[3]),
      year,
      hour: Number(match[5]),
      minute: Number(match[6]),
      second: Number(match[7]),
    });
  }
  match = ASCTIME_DATE_RE.exec(text);
  if (match) {
    return httpDateEpochMs({
      weekday: HTTP_WEEKDAYS.indexOf(match[1]),
      day: Number(match[3]),
      month: HTTP_MONTHS.indexOf(match[2]),
      year: Number(match[7]),
      hour: Number(match[4]),
      minute: Number(match[5]),
      second: Number(match[6]),
    });
  }
  return null;
}

// Retry-After from wherever the transport put it: a numeric
// retryAfterMs, delta-seconds / HTTP-date retryAfter, or a
// headers bag (Headers-like with get(), or a plain object).
// Capped at READ_RETRY_AFTER_CAP_MS.
function retryAfterMsFor(error, nowMs = Date.now()) {
  if (!error) return null;
  // The header that asked for the wait may sit on a wrapped
  // cause, like the status that classified the failure.
  let raw;
  for (const level of errorChain(error)) {
    const retryAfterMs = safeProp(level, 'retryAfterMs');
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return Math.min(retryAfterMs, READ_RETRY_AFTER_CAP_MS);
    }
    raw = safeProp(level, 'retryAfter') ?? safeProp(level, 'retry_after');
    const headers = safeProp(level, 'headers')
      || safeProp(safeProp(level, 'response'), 'headers');
    if (raw === undefined && headers) {
      try {
        raw = typeof safeProp(headers, 'get') === 'function'
          ? headers.get('retry-after')
          : safeProp(headers, 'retry-after')
            ?? safeProp(headers, 'Retry-After');
      } catch {
        raw = undefined;
      }
    }
    if (raw !== undefined && raw !== null && raw !== '') break;
    raw = undefined;
  }
  if (raw === null || raw === undefined || raw === '') return null;
  let rawText;
  try {
    rawText = String(raw).trim();
  } catch {
    return null;
  }
  if (/^\d+$/.test(rawText)) {
    const seconds = Number(rawText);
    return seconds > 0
      ? Math.min(seconds * 1000, READ_RETRY_AFTER_CAP_MS)
      : null;
  }
  const when = parseHttpDateMs(rawText, nowMs);
  if (when === null) return null;
  const delay = when - nowMs;
  return delay > 0 ? Math.min(delay, READ_RETRY_AFTER_CAP_MS) : null;
}

// Equal jitter: half the exponential cap is fixed, half is
// random, so a fleet of readers does not retry in lockstep
// while the first retry still waits a real interval.
function readRetryDelayMs(attempt, error, random = Math.random) {
  const cap = READ_RETRY_BASE_MS * 2 ** attempt;
  const jittered = cap * (0.5 + random() * 0.5);
  return Math.max(jittered, retryAfterMsFor(error) ?? 0);
}

export function resolveNetwork(name = 'studio-next') {
  if (typeof name !== 'string' || !name.trim()) {
    fail('network must be "studio-next" or "clarke"', 'bad_network');
  }
  const alias = name.trim().toLowerCase();
  // hasOwn, not a bare lookup: "constructor" and friends are
  // inherited Object.prototype members, not network aliases,
  // and must fail like any other unknown name.
  const key = Object.hasOwn(NETWORK_ALIASES, alias)
    ? NETWORK_ALIASES[alias]
    : undefined;
  if (!key) {
    const suggestion = suggestName(alias, Object.keys(NETWORKS));
    fail(
      `unknown network "${echoName(name)}"`
        + `${suggestion ? `; did you mean "${suggestion}"?` : ''}`
        + '; use studio-next or clarke',
      'bad_network',
      { param: 'network', ...(suggestion ? { suggestion } : {}) },
    );
  }
  return { key, ...NETWORKS[key] };
}

// Keccak-256 (the original Keccak padding, not SHA3), implemented
// here so EIP-55 checksum validation needs no dependency and
// works in the plan-only path before genlayer-js is installed.
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];
const MASK64 = (1n << 64n) - 1n;

function rotl64(value, shift) {
  if (shift === 0) return value;
  const bits = BigInt(shift);
  return ((value << bits) | (value >> (64n - bits))) & MASK64;
}

function keccakF1600(state) {
  for (let round = 0; round < 24; round += 1) {
    const column = [];
    for (let x = 0; x < 5; x += 1) {
      column[x] = state[x] ^ state[x + 5] ^ state[x + 10]
        ^ state[x + 15] ^ state[x + 20];
    }
    const delta = [];
    for (let x = 0; x < 5; x += 1) {
      delta[x] = column[(x + 4) % 5] ^ rotl64(column[(x + 1) % 5], 1);
    }
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) state[x + 5 * y] ^= delta[x];
    }
    const moved = new Array(25).fill(0n);
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        moved[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(
          state[x + 5 * y],
          KECCAK_ROT[x][y],
        );
      }
    }
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        state[x + 5 * y] = moved[x + 5 * y]
          ^ ((~moved[((x + 1) % 5) + 5 * y] & MASK64)
            & moved[((x + 2) % 5) + 5 * y]);
      }
    }
    state[0] ^= KECCAK_RC[round];
  }
}

function keccak256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const rate = 136; // 1088-bit rate for a 256-bit digest
  const padded = new Uint8Array(
    Math.ceil((bytes.length + 1) / rate) * rate,
  );
  padded.set(bytes);
  padded[bytes.length] |= 0x01;
  padded[padded.length - 1] |= 0x80;
  const state = new Array(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let i = 0; i < rate; i += 1) {
      const lane = Math.floor(i / 8);
      state[lane] ^= BigInt(padded[offset + i]) << BigInt(8 * (i % 8));
    }
    keccakF1600(state);
  }
  let hex = '';
  for (let i = 0; i < 32; i += 1) {
    const byte = Number((state[Math.floor(i / 8)] >> BigInt(8 * (i % 8))) & 0xffn);
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

// EIP-55 checksummed form of a 0x address.
export function toChecksumAddress(value, field = 'address') {
  if (typeof value !== 'string' || !ADDRESS_RE.test(value.trim())) {
    fail(`${field} must be a 0x address with 40 hex digits`, 'bad_address');
  }
  const lower = value.trim().slice(2).toLowerCase();
  const hash = keccak256Hex(lower);
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

export function checkAddress(value, field = 'address', options = {}) {
  checkFields(options, ['allowZero'], 'checkAddress options');
  const { allowZero = false } = options;
  // A truthy non-boolean ("false" the string included) must
  // not quietly allow the zero address.
  if (typeof allowZero !== 'boolean') {
    fail('allowZero must be a boolean', 'bad_input');
  }
  if (typeof value !== 'string') {
    fail(`${field} must be a 0x address with 40 hex digits`, 'bad_address');
  }
  const text = value.trim();
  if (!ADDRESS_RE.test(text)) {
    fail(`${field} must be a 0x address with 40 hex digits`, 'bad_address');
  }
  if (!allowZero && text.toLowerCase() === ZERO_ADDRESS) {
    fail(`${field} must not be the zero address`, 'bad_address');
  }
  // All-lowercase and all-uppercase spellings carry no checksum
  // and are accepted as written. A mixed-case spelling claims an
  // EIP-55 checksum; a wrong one means a mistyped address, so it
  // is rejected instead of being quietly normalized.
  const hex = text.slice(2);
  const mixedCase = /[a-f]/.test(hex) && /[A-F]/.test(hex);
  if (mixedCase && text !== toChecksumAddress(text, field)) {
    fail(
      `${field} has an invalid EIP-55 checksum; re-copy the address ` +
        'instead of retyping it',
      'bad_address',
    );
  }
  return text;
}

export function checkRpcUrl(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    fail('rpcUrl must be a valid URL string', 'bad_rpc_url');
  }
  const text = value.trim();
  if (/[\s\u0000-\u001f\u007f]/.test(text)
    || text.includes('\\')
    || !/^https?:\/\//i.test(text)) {
    // The URL parser silently strips tabs/newlines,
    // percent-encodes spaces, treats backslashes as slashes
    // and supplies a missing "//" ("https:host" parses as
    // "https://host/"), any of which would aim reads (and
    // signed writes) at an endpoint spelled differently
    // from the one the operator wrote.
    fail('rpcUrl must be a valid URL', 'bad_rpc_url');
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    // No echo of the value: a malformed RPC URL can still
    // carry a provider key in its path or query.
    fail('rpcUrl must be a valid URL', 'bad_rpc_url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('rpcUrl must start with http:// or https://', 'bad_rpc_url');
  }
  // Judged on the spelling as written, not only the parsed
  // form: an empty userinfo ("https://@host") and an empty
  // fragment marker ("https://host/#") parse to no username
  // and no hash, so the parsed checks alone wave both
  // through -- the same empty spellings the backend refuses
  // in webhook receiver URLs. An "@" in the path or query
  // is ordinary data and stays.
  const authority = text.slice(text.indexOf('://') + 3)
    .split(/[/?#]/, 1)[0];
  if (url.username || url.password || authority.includes('@')) {
    fail('rpcUrl must not contain credentials', 'bad_rpc_url');
  }
  if (url.hash || text.includes('#')) {
    // A fragment is never sent to a server; in an RPC
    // endpoint it is a paste error (often half of a copied
    // explorer link), not configuration.
    fail('rpcUrl must not contain a fragment', 'bad_rpc_url');
  }
  if (url.port && Number(url.port) === 0) {
    // Port 0 is "any free port" to a listener and nothing a
    // client can connect to; the backend refuses it in
    // webhook/RPC hosts for the same reason.
    fail('rpcUrl port 0 is not a connectable endpoint', 'bad_rpc_url');
  }
  // Hostnames are held to LDH labels, like the backend's
  // webhook hosts and the web form's delivery hosts: the URL
  // parser happily keeps an underscore, a wildcard, an empty
  // label or a hyphen-edged label, none of which a DNS name
  // or (under https) a certificate can stand behind, so the
  // endpoint could only fail at connect time. Localhost, a
  // single intranet label, an IP literal and a trailing dot
  // stay valid; an IDN host arrives here already punycoded.
  if (!url.hostname.startsWith('[')) {
    const host = url.hostname.replace(/\.$/, '');
    const labels = host.split('.');
    if (!host || host.length > 253
      || labels.some((label) => !label || label.length > 63
        || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))) {
      fail('rpcUrl host is malformed', 'bad_rpc_url');
    }
  }
  return url.toString();
}

// Expand a JS number's exponent spelling ("1e-7", "1.5e+21")
// into plain decimal digits, exactly as written: String(n)
// is the shortest decimal that round-trips, and expanding it
// digit by digit keeps the parse free of floating point.
// String input is not expanded -- a string amount must be
// plain decimal, so "1e-7" as text stays an error rather
// than a second spelling of the same amount.
function expandExponent(text) {
  const match = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (!match) return text;
  const digits = match[1] + (match[2] || '');
  const point = match[1].length + Number(match[3]);
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + '0'.repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

// Parse a GEN decimal amount into wei without floating point.
// A number input is read through its shortest decimal spelling
// (exponent form expanded, see above); a string input must be
// plain decimal digits with an optional fraction.
export function genToWei(text, field = 'amount') {
  if (typeof text !== 'string' && typeof text !== 'number') {
    fail(`${field} must be a decimal GEN amount, e.g. 0.01`, 'bad_amount');
  }
  if (typeof text === 'number' && !Number.isFinite(text)) {
    fail(`${field} must be a decimal GEN amount, e.g. 0.01`, 'bad_amount');
  }
  const cleaned = typeof text === 'number'
    ? expandExponent(String(text))
    : text.trim();
  // Bounded before BigInt sees it: a valid amount is at
  // most ~79 characters (uint256 wei in GEN, 18 decimals),
  // so a longer digit string is a paste error, not a sum
  // to convert at whatever length the caller supplied.
  if (cleaned.length > 200) {
    fail(`${field} must be a decimal GEN amount, e.g. 0.01`, 'bad_amount');
  }
  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    fail(`${field} must be a decimal GEN amount, e.g. 0.01`, 'bad_amount');
  }
  const [whole, fraction = ''] = cleaned.split('.');
  if (fraction.length > 18) fail(`${field} has more than 18 decimal places`, 'bad_amount');
  const wei = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0') || '0');
  if (wei <= 0n) fail(`${field} must be greater than zero`, 'bad_amount');
  if (wei > LIMITS.maxWei) {
    fail(`${field} exceeds the uint256 maximum wei amount`, 'bad_amount');
  }
  return wei;
}

// Strict non-negative integer: bigint, safe-integer number, or a
// decimal digit string. Missing values, null, empty strings,
// booleans, floats and hex spellings are errors -- BigInt('')
// and Number(null) quietly becoming 0 is exactly how a missing
// expectedDeliveryVersion or nonce used to slip through.
function checkUint(value, field, code = 'bad_id') {
  if (typeof value === 'bigint') {
    if (value < 0n) fail(`${field} must not be negative`, code);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(`${field} must be a non-negative integer`, code);
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    // Same bound as genToWei: every caller judges the
    // result against a cap far below 200 digits, so a
    // longer string is refused before conversion.
    if (value.trim().length > 200) {
      fail(`${field} is out of range`, code);
    }
    return BigInt(value.trim());
  }
  fail(`${field} is required and must be a non-negative integer`, code);
}

export function weiToGen(wei) {
  const value = checkUint(wei, 'wei', 'bad_amount');
  if (value > LIMITS.maxWei) {
    fail('wei exceeds the uint256 maximum wei amount', 'bad_amount');
  }
  const whole = value / 10n ** 18n;
  const fraction = (value % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

// ---- statement export -------------------------------------------
//
// One row per milestone of every deal where an address is buyer
// or assigned seller, with the original amount split into
// paid-to-seller, refunded-to-buyer and still-locked -- the
// ledger an operator reconciles against, and the shape the
// contract's get_user_statement (interface 6) returns. The
// split is derived, never stored: a partial release counts as
// paid from the moment it lands, a closed remainder splits at
// its closing percent, a cancelled remainder refunds in full,
// and an open remainder is locked. The three columns always
// add up to the original amount.

export const STATEMENT_CSV_COLUMNS = Object.freeze([
  'deal_id', 'deal_title', 'milestone_index', 'milestone_title',
  'role', 'counterparty', 'deal_state', 'milestone_state', 'outcome',
  'original_amount_gen', 'paid_to_seller_gen',
  'refunded_to_buyer_gen', 'locked_gen',
  'original_amount_wei', 'partial_released_wei',
  'paid_to_seller_wei', 'refunded_to_buyer_wei', 'locked_wei',
  'overall_seller_percent', 'created_at', 'created_at_iso',
  'closed_at', 'closed_at_iso',
]);

function checkStatementOptions(options, what) {
  checkFields(
    options ?? {},
    ['role', 'createdFrom', 'createdTo'],
    `${what} options`,
  );
  const role = options?.role ?? 'all';
  if (!['all', 'buyer', 'seller'].includes(role)) {
    fail('role must be all, buyer or seller', 'bad_input', { param: 'role' });
  }
  const bound = (value, field) => {
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(
        `${field} must be a unix-second timestamp`,
        'bad_input',
        { param: field },
      );
    }
    return value;
  };
  const createdFrom = bound(options?.createdFrom, 'createdFrom');
  const createdTo = bound(options?.createdTo, 'createdTo');
  if (createdFrom !== undefined && createdTo !== undefined
    && createdFrom > createdTo) {
    fail(
      'createdFrom must not be after createdTo',
      'bad_input',
      { param: 'createdFrom' },
    );
  }
  return { role, createdFrom, createdTo };
}

function statementWei(value, field) {
  if (!isWeiString(value)) {
    fail(
      `deal milestone "${field}" is not a wei string`,
      'bad_input',
      { param: 'deals' },
    );
  }
  return BigInt(value);
}

// Build a statement from deal views (the shape dealsByUser /
// allDealsByUser return), newest first as given. Totals cover
// exactly the rows the role/date filters keep. Pure: no
// network, so it also serves deployments that predate
// get_user_statement.
export function buildStatement(deals, address, options = {}) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  const { role: roleFilter, createdFrom, createdTo } =
    checkStatementOptions(options, 'buildStatement');
  if (!Array.isArray(deals)) {
    fail('deals must be an array of deal views', 'bad_input', {
      param: 'deals',
    });
  }
  const rows = [];
  // One row set per deal id, first spelling wins: a
  // repeated page (offset ignored upstream) otherwise
  // double-counts the ledger and the budget excess, the
  // same identity price guidance already dedupes by.
  const seenDealIds = new Set();
  const totals = {
    buyer: {
      milestone_count: 0, closed_count: 0, original: 0n,
      paid: 0n, refunded: 0n, locked: 0n, excess: 0n,
    },
    seller: {
      milestone_count: 0, closed_count: 0, original: 0n,
      paid: 0n, refunded: 0n, locked: 0n, excess: 0n,
    },
  };
  for (const deal of deals) {
    if (!isPlainObject(deal) || !Array.isArray(deal.milestones)) {
      fail('deals entries must be deal views with milestones', 'bad_input', {
        param: 'deals',
      });
    }
    if (Number.isSafeInteger(deal.deal_id) && deal.deal_id >= 0) {
      if (seenDealIds.has(deal.deal_id)) continue;
      seenDealIds.add(deal.deal_id);
    }
    const isBuyer = typeof deal.buyer === 'string'
      && deal.buyer.toLowerCase() === checked;
    const isSeller = deal.seller_assigned === true
      && typeof deal.seller === 'string'
      && deal.seller.toLowerCase() === checked;
    if (!isBuyer && !isSeller) continue;
    if (!Number.isSafeInteger(deal.deal_id) || deal.deal_id < 0) {
      fail('deal "deal_id" is not a count', 'bad_input', {
        param: 'deals',
      });
    }
    const role = isBuyer ? 'buyer' : 'seller';
    if (roleFilter !== 'all' && role !== roleFilter) continue;
    // The row shape is promised to exporters and JSON
    // consumers: a missing/non-string counterparty used to
    // throw a raw TypeError here, and a non-string title or
    // a wordy timestamp rode into the row to fail (or
    // silently mis-sort) downstream. Refuse as bad_input,
    // like every other offline builder.
    const counterparty = role === 'buyer' ? deal.seller : deal.buyer;
    if (typeof counterparty !== 'string') {
      fail(
        `deal "${role === 'buyer' ? 'seller' : 'buyer'}" `
          + 'is not an address string',
        'bad_input',
        { param: 'deals' },
      );
    }
    for (const field of ['title', 'state']) {
      if (deal[field] !== undefined && typeof deal[field] !== 'string') {
        fail(`deal "${field}" is not text`, 'bad_input', {
          param: 'deals',
        });
      }
    }
    const createdAt = deal.created_at || 0;
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
      fail('deal "created_at" is not a timestamp', 'bad_input', {
        param: 'deals',
      });
    }
    if (createdFrom !== undefined && createdAt < createdFrom) continue;
    if (createdTo !== undefined && createdAt > createdTo) continue;
    if (role === 'buyer') {
      // Once per deal, not per milestone (interface 27):
      // the funded range top above the winning price,
      // refunded at bid acceptance, derived from the
      // range and the agreed price so pre-27 deal views
      // reconcile too. Buyer bucket only -- the excess
      // was never the seller's money.
      const budgetMin = deal.budget_min_wei === undefined
        ? 0n
        : statementWei(deal.budget_min_wei, 'budget_min_wei');
      if (budgetMin > 0n && deal.seller_assigned === true) {
        const budgetMax = statementWei(
          deal.budget_max_wei, 'budget_max_wei',
        );
        const statedAmount = deal.total_amount_wei
          ?? deal.amount_wei;
        if (isWeiString(statedAmount)) {
          const price = BigInt(statedAmount);
          if (budgetMax > price) {
            totals.buyer.excess += budgetMax - price;
          }
        } else if (isWeiString(
          deal.budget_excess_refunded_wei,
        )) {
          totals.buyer.excess
            += BigInt(deal.budget_excess_refunded_wei);
        }
      }
    }
    for (const [position, milestone] of deal.milestones.entries()) {
      if (!isPlainObject(milestone)) {
        fail('deal milestones must be milestone views', 'bad_input', {
          param: 'deals',
        });
      }
      for (const field of ['title', 'state', 'outcome']) {
        if (milestone[field] !== undefined
          && typeof milestone[field] !== 'string') {
          fail(
            `deal milestone "${field}" is not text`,
            'bad_input',
            { param: 'deals' },
          );
        }
      }
      const closedAt = milestone.closed_at || 0;
      if (!Number.isSafeInteger(closedAt) || closedAt < 0) {
        fail(
          'deal milestone "closed_at" is not a timestamp',
          'bad_input',
          { param: 'deals' },
        );
      }
      const overallPercent = milestone.overall_seller_percent || 0;
      if (!Number.isSafeInteger(overallPercent)
        || overallPercent < 0 || overallPercent > 100) {
        fail(
          'deal milestone "overall_seller_percent" is not a percent',
          'bad_input',
          { param: 'deals' },
        );
      }
      const remainder = statementWei(milestone.amount_wei, 'amount_wei');
      const statedOriginal = milestone.original_amount_wei
        && milestone.original_amount_wei !== '0'
        ? statementWei(
          milestone.original_amount_wei, 'original_amount_wei',
        )
        : null;
      // The ledger columns must add up to the original:
      // original is remainder + partial by contract
      // invariant. All three fields present yet disagreeing
      // is a malformed view, refused like every other
      // offline-builder shape error instead of exporting
      // paid + refunded beside an original they do not sum
      // to. A partial field the payload omits (older shape)
      // is the one reading the invariant allows: the
      // difference already paid out.
      let partial;
      if (milestone.partial_released_wei === undefined) {
        if (statedOriginal !== null && statedOriginal < remainder) {
          fail(
            'deal milestone "original_amount_wei" is below '
              + '"amount_wei"',
            'bad_input',
            { param: 'deals' },
          );
        }
        partial = statedOriginal === null
          ? 0n : statedOriginal - remainder;
      } else {
        partial = statementWei(
          milestone.partial_released_wei, 'partial_released_wei',
        );
        if (statedOriginal !== null
          && statedOriginal !== remainder + partial) {
          fail(
            'deal milestone "original_amount_wei" does not equal '
              + '"amount_wei" + "partial_released_wei"',
            'bad_input',
            { param: 'deals' },
          );
        }
      }
      const original = remainder + partial;
      const state = milestone.state || '';
      let paid; let refunded; let locked;
      if (state === 'RELEASED' || state === 'SETTLED') {
        const percent = milestone.seller_percent || 0;
        if (!Number.isSafeInteger(percent) || percent < 0 || percent > 100) {
          fail(
            'deal milestone "seller_percent" is not a percent',
            'bad_input',
            { param: 'deals' },
          );
        }
        const closing = remainder * BigInt(percent) / 100n;
        paid = partial + closing;
        refunded = remainder - closing;
        locked = 0n;
      } else if (state === 'CANCELLED') {
        paid = partial; refunded = remainder; locked = 0n;
      } else {
        paid = partial; refunded = 0n; locked = remainder;
      }
      rows.push({
        deal_id: deal.deal_id,
        deal_title: deal.title || '',
        milestone_index: milestone.index === undefined
          ? position
          : reviewCount(milestone.index, 'index'),
        milestone_title: milestone.title || '',
        role,
        counterparty: counterparty.toLowerCase(),
        deal_state: deal.state,
        milestone_state: state,
        outcome: milestone.outcome || '',
        original_amount_wei: original.toString(),
        partial_released_wei: partial.toString(),
        paid_to_seller_wei: paid.toString(),
        refunded_to_buyer_wei: refunded.toString(),
        locked_wei: locked.toString(),
        overall_seller_percent: overallPercent,
        created_at: createdAt,
        closed_at: closedAt,
      });
      const bucket = totals[role];
      bucket.milestone_count += 1;
      if (['RELEASED', 'SETTLED', 'CANCELLED'].includes(state)) {
        bucket.closed_count += 1;
      }
      bucket.original += original;
      bucket.paid += paid;
      bucket.refunded += refunded;
      bucket.locked += locked;
    }
  }
  const totalsOut = {};
  for (const [role, bucket] of Object.entries(totals)) {
    totalsOut[role] = {
      milestone_count: bucket.milestone_count,
      closed_count: bucket.closed_count,
      original_amount_wei: bucket.original.toString(),
      paid_to_seller_wei: bucket.paid.toString(),
      refunded_to_buyer_wei: bucket.refunded.toString(),
      locked_wei: bucket.locked.toString(),
      budget_excess_refunded_wei: bucket.excess.toString(),
    };
  }
  return { address: checked, total_rows: rows.length, rows, totals: totalsOut };
}

// One CSV cell: RFC 4180 quoting plus spreadsheet
// formula-injection defence -- a counterparty-written title
// ("=HYPERLINK(...)", "+2+2") opens as text, not as a formula,
// in the spreadsheet the export lands in. Pure numbers stay
// bare.
// A unix-second value a Date can actually hold: safe-integer
// alone admits 9007199254740991, whose Date is Invalid and
// whose toISOString throws a raw RangeError out of an
// exporter that promises AgentEscrowError on bad input.
function isDateSeconds(value) {
  return Number.isSafeInteger(value) && value >= 0
    && !Number.isNaN(new Date(value * 1000).getTime());
}

// Last instant a four-digit year spells (9999-12-31T23:59:59Z).
// Past it toISOString switches to a signed six-digit year
// ("+010000-01-01..."), which no CSV date column or iCalendar
// DATE-TIME accepts -- the epoch column beside it still states
// the value exactly, so the CSV exporters leave the
// human-readable twin blank and the calendar exporter refuses
// the row, instead of writing a date no importer can read.
// The backend exporters cap the same way.
const MAX_ISO_SECONDS = 253402300799;

function statementCsvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  // Leading invisibles (BOM, zero-width, soft hyphen,
  // Mongolian vowel separator, controls) do not disarm a
  // formula in every spreadsheet, and | / % open DDE-style
  // entries in some; full-width spellings and the Unicode
  // minus are normalized by others -- the same opener set
  // the backend exporter disarms. All read as text once
  // prefixed.
  if (/^[\s\u0000-\u001f\u007f\u00ad\u180e\u200b-\u200f\u2060\ufeff]*[=+\-@|%\uff1d\uff0b\uff0d\uff20\uff5c\uff05\u2212]/.test(text)
    && !/^-?\d+(\.\d+)?$/.test(text.trim())) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text)
    ? `"${text.replace(/"/g, '""')}"`
    : text;
}

// Statement -> CSV text (BOM + CRLF, GEN columns beside the
// wei columns, ISO dates beside the unix seconds), ready to
// write to a .csv file.
export function statementToCsv(statement) {
  if (!isPlainObject(statement) || !Array.isArray(statement.rows)) {
    fail('statement must be a statement object with rows', 'bad_input', {
      param: 'statement',
    });
  }
  const iso = (seconds) => (seconds > 0
    && seconds <= MAX_ISO_SECONDS
    ? new Date(seconds * 1000).toISOString()
    : '');
  const lines = [STATEMENT_CSV_COLUMNS.join(',')];
  for (const row of statement.rows) {
    if (!isPlainObject(row)
      || (row.created_at !== undefined && row.created_at !== null
        && !isDateSeconds(row.created_at))
      || (row.closed_at !== undefined && row.closed_at !== null
        && !isDateSeconds(row.closed_at))) {
      fail('statement rows must be statement row objects',
        'bad_input', { param: 'statement' });
    }
    const values = {
      ...row,
      original_amount_gen: weiToGen(row.original_amount_wei),
      paid_to_seller_gen: weiToGen(row.paid_to_seller_wei),
      refunded_to_buyer_gen: weiToGen(row.refunded_to_buyer_wei),
      locked_gen: weiToGen(row.locked_wei),
      created_at_iso: iso(row.created_at),
      closed_at_iso: iso(row.closed_at),
    };
    lines.push(
      STATEMENT_CSV_COLUMNS
        .map((column) => statementCsvCell(values[column]))
        .join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// ---- deal template / repeat deal ----------------------------------
//
// The reusable creation terms of one deal -- title, criteria,
// the milestone split at each milestone's ORIGINAL amount, the
// delivery / review windows, and for a deal that started as an
// open listing its listing window and rating floor -- the
// shape the contract's get_deal_template (interface 7)
// returns. Repeat work (rehire the same seller, re-post the
// same listing) prefills from this instead of retyping a
// milestone split and drifting from the terms that worked.
// State, delivery evidence, dispute filings and verdicts are
// stripped: how the source deal went must not leak into the
// next deal's terms. A partial release shrinks a milestone's
// live remainder, never its template amount, and the
// milestone amounts always add up to total_amount_wei.

function templateWei(value, field) {
  if (!isWeiString(value)) {
    fail(
      `deal milestone "${field}" is not a wei string`,
      'bad_input',
      { param: 'deal' },
    );
  }
  return BigInt(value);
}

function templateText(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    fail(`deal "${field}" is not text`, 'bad_input', {
      param: 'deal',
    });
  }
  return value;
}

function templateCount(value, field) {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`deal "${field}" is not a count`, 'bad_input', { param: 'deal' });
  }
  return value;
}

// Build a template from a deal view (the shape deal() /
// deals() return). Pure: no network, so it also serves
// deployments that predate get_deal_template.
export function buildDealTemplate(deal) {
  if (!isPlainObject(deal) || !Array.isArray(deal.milestones)
    || deal.milestones.length === 0) {
    fail('deal must be a deal view with milestones', 'bad_input', {
      param: 'deal',
    });
  }
  const milestones = deal.milestones.map((milestone, position) => {
    if (!isPlainObject(milestone)) {
      fail('deal milestones must be milestone views', 'bad_input', {
        param: 'deal',
      });
    }
    const remainder = templateWei(milestone.amount_wei, 'amount_wei');
    const partial = milestone.partial_released_wei === undefined
      ? 0n
      : templateWei(
        milestone.partial_released_wei, 'partial_released_wei',
      );
    const original = milestone.original_amount_wei
      && milestone.original_amount_wei !== '0'
      ? templateWei(
        milestone.original_amount_wei, 'original_amount_wei',
      )
      : remainder + partial;
    // Original is remainder + partial by contract invariant.
    // A partial field the payload omits (older shape) leaves
    // the stated original authoritative; all three present
    // yet disagreeing would template a milestone amount no
    // reading of the source deal supports.
    if (milestone.partial_released_wei !== undefined
      && milestone.original_amount_wei
      && milestone.original_amount_wei !== '0'
      && original !== remainder + partial) {
      fail(
        'deal milestone "original_amount_wei" does not equal '
          + '"amount_wei" + "partial_released_wei"',
        'bad_input',
        { param: 'deal' },
      );
    }
    return {
      index: milestone.index === undefined
        ? position
        : templateCount(milestone.index, 'index'),
      title: templateText(milestone.title, 'title'),
      criteria: templateText(milestone.criteria, 'criteria'),
      amount_wei: original.toString(),
    };
  });
  const total = milestones.reduce(
    (sum, milestone) => sum + BigInt(milestone.amount_wei), 0n,
  );
  const listingDeadline = templateCount(
    deal.listing_deadline, 'listing_deadline',
  );
  const createdAt = templateCount(deal.created_at, 'created_at');
  return {
    // -1 names "no source named", as buildBids /
    // buildDealTags already spell an absent id; a present
    // but malformed id is refused, never carried into a
    // template a caller would rehire against.
    source_deal_id: deal.deal_id === undefined
      ? -1
      : templateCount(deal.deal_id, 'deal_id'),
    // How the source deal started, not where it ended up: a
    // listing a seller took still templates as "open" with its
    // floor, while seller / seller_assigned name who took it
    // so a rehire can prefill them instead.
    kind: listingDeadline > 0 ? 'open' : 'assigned',
    title: templateText(deal.title, 'title'),
    criteria: templateText(deal.criteria, 'criteria'),
    seller: typeof deal.seller === 'string'
      ? deal.seller.toLowerCase()
      : ZERO_ADDRESS,
    seller_assigned: deal.seller_assigned === true,
    total_amount_wei: total.toString(),
    delivery_window_seconds: templateCount(
      deal.delivery_window_seconds ?? deal.delivery_window,
      'delivery_window_seconds',
    ),
    review_window_seconds: templateCount(
      deal.review_window_seconds ?? deal.review_window,
      'review_window_seconds',
    ),
    listing_window_seconds: listingDeadline > createdAt
      ? listingDeadline - createdAt
      : 0,
    min_completed: templateCount(deal.min_completed, 'min_completed'),
    min_weighted_avg: templateCount(
      deal.min_weighted_avg, 'min_weighted_avg',
    ),
    min_distinct_buyers: templateCount(
      deal.min_distinct_buyers, 'min_distinct_buyers',
    ),
    min_successful_scored_amount_wei:
      deal.min_successful_scored_amount_wei === undefined
        ? '0'
        : templateWei(
          deal.min_successful_scored_amount_wei,
          'min_successful_scored_amount_wei',
        ).toString(),
    // The range the source listing offered, when it was one:
    // milestones above sum to the price actually agreed, so
    // templateCreateInput rescales them back up to
    // budget_max_wei for a re-posted range listing.
    budget_min_wei: deal.budget_min_wei === undefined
      ? '0'
      : templateWei(deal.budget_min_wei, 'budget_min_wei').toString(),
    budget_max_wei: deal.budget_max_wei === undefined
      ? '0'
      : templateWei(deal.budget_max_wei, 'budget_max_wei').toString(),
    // The classification rides with the terms (interface
    // 17); the buyer re-applies it with setDealTags.
    tags: canonicalDealTags(deal.tags),
    milestones,
  };
}

// ---- deal category tags -------------------------------------------
//
// The buyer's public classification of a deal
// (set_deal_tags / get_deal_tags, interface 17): up to five
// canonical labels a board filters by exactly. One
// category, one spelling -- lowercase letters, digits and
// single inner hyphens, stored sorted -- the rule every
// layer enforces.

export const DEAL_TAG_RE =
  /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$/;

// Strict form for writes: the canonical sorted set the
// contract will store, or a bad_input refusal naming the
// label the contract would refuse (malformed, duplicate
// after normalization, past the cap). An empty list is the
// clear.
export function normalizeDealTags(tags) {
  if (!Array.isArray(tags)) {
    fail('tags must be a list of tag strings', 'bad_input', {
      param: 'tags',
    });
  }
  if (tags.length > LIMITS.maxDealTags) {
    fail(
      `a deal carries at most ${LIMITS.maxDealTags} tags`,
      'bad_input', { param: 'tags' },
    );
  }
  const canonical = [];
  for (const entry of tags) {
    const tag = typeof entry === 'string'
      ? entry.trim().toLowerCase() : '';
    if (!DEAL_TAG_RE.test(tag)) {
      fail(
        'each tag must be 2-24 characters of lowercase '
          + 'letters, digits and single inner hyphens',
        'bad_input', { param: 'tags' },
      );
    }
    if (canonical.includes(tag)) {
      fail('tags must not repeat', 'bad_input', { param: 'tags' });
    }
    canonical.push(tag);
  }
  canonical.sort();
  return canonical;
}

// Lenient form for reads: valid labels only, deduplicated
// and sorted -- a foreign label drops out instead of being
// repaired into a category nobody chose.
function canonicalDealTags(value) {
  if (!Array.isArray(value)) return [];
  const tags = [];
  for (const entry of value) {
    if (tags.length >= LIMITS.maxDealTags) break;
    if (typeof entry !== 'string') continue;
    const tag = entry.trim().toLowerCase();
    if (!DEAL_TAG_RE.test(tag) || tags.includes(tag)) continue;
    tags.push(tag);
  }
  tags.sort();
  return tags;
}

// Build one deal's tag set from a deal view (the shape
// deal() returns), with the contract get_deal_tags
// semantics. Pure: no network, so it also serves
// deployments that predate tags -- their deals carry no
// labels and it reads empty.
export function buildDealTags(deal) {
  if (!isPlainObject(deal)) {
    fail('deal must be a deal view object', 'bad_input', {
      param: 'deal',
    });
  }
  const tags = canonicalDealTags(deal.tags);
  return {
    deal_id: Number.isSafeInteger(deal.deal_id) ? deal.deal_id : -1,
    state: typeof deal.state === 'string' ? deal.state : '',
    tags,
    tag_count: tags.length,
  };
}

// Whether a deal ran to a successful completion -- the
// contract _deal_successfully_completed test (interface
// 21) the price-guidance sample and the recommendation
// history read: every milestone closed RELEASED /
// SETTLED with an accepted, judged or settlement
// outcome at an overall seller share of at least half.
// Deal state alone is not completion: a 0-percent
// settlement, the 50/50 fallback and a partly-paid deal
// whose remainder timed out, was abandoned or was
// cancelled all read SETTLED with most or all of the
// price back with the buyer. Rows missing the milestone
// record, or carrying a malformed outcome / share,
// never count.
function dealSuccessfullyCompleted(deal) {
  if (!isPlainObject(deal)) return false;
  if (deal.seller_assigned === false) return false;
  const milestones = deal.milestones;
  if (!Array.isArray(milestones) || !milestones.length) {
    return false;
  }
  return milestones.every((milestone) => {
    if (!isPlainObject(milestone)) return false;
    if (milestone.state !== 'RELEASED'
      && milestone.state !== 'SETTLED') return false;
    if (!['accepted', 'judged', 'settlement']
      .includes(milestone.outcome)) return false;
    const overall = milestone.overall_seller_percent;
    return Number.isSafeInteger(overall)
      && overall >= 50 && overall <= 100;
  });
}

// ---- price guidance ----------------------------------------------
//
// The typical rate for one category (get_price_guidance,
// interface 19; successful-completion sample from
// interface 21, per-seller sample cap from interface
// 23): what similar work actually closed at,
// the guidance freelance boards show beside the budget
// box. The sample is the agreed amount of deals that ran
// to a successful completion among the newest
// LIMITS.priceGuidanceScanLimit deals, narrowed to one
// category tag when named. A merely SETTLED deal never
// enters on state alone, and cancelled deals never enter
// (their price was never tested) and live listings never
// enter (an asking price is not a market rate). A
// self-deal contributes nothing, one buyer contributes
// at most LIMITS.priceGuidanceMaxPerBuyer samples and
// one seller at most LIMITS.priceGuidanceMaxPerSeller,
// their newest, so neither a wash pair nor one seller
// fronted by several buyer addresses can paint a
// category's rate alone; a suggestion stands only once
// the sample clears
// its size and distinct-buyer floors. Guidance gates
// nothing and moves no funds.

// Strict form: one canonical category tag, or '' for the
// whole board (absent / empty / whitespace), or a
// bad_input refusal naming the tag the contract would
// refuse.
export function normalizePriceGuidanceTag(tag) {
  if (tag === undefined || tag === null) return '';
  if (typeof tag !== 'string') {
    fail('tag must be text', 'bad_input', { param: 'tag' });
  }
  const clean = tag.trim().toLowerCase();
  if (!clean) return '';
  if (!DEAL_TAG_RE.test(clean)) {
    fail(
      'tag must be 2-24 characters of lowercase letters, '
        + 'digits and single inner hyphens',
      'bad_input', { param: 'tag' },
    );
  }
  return clean;
}

// Build the guidance from deal views (the shape deals()
// returns), with the contract get_price_guidance
// semantics. Pure: no network, so it also serves
// deployments that predate the view. Rows the contract
// could never have written -- a malformed party, a zero
// or non-canonical amount, a duplicate deal id -- are
// ignored rather than repaired.
export function buildPriceGuidance(deals, tag) {
  if (!Array.isArray(deals)) {
    fail('deals must be a list of deal views', 'bad_input', {
      param: 'deals',
    });
  }
  const cleanTag = normalizePriceGuidanceTag(tag);
  // Dedupe before the scan slice, not inside it: a repeated
  // page (offset ignored upstream) otherwise crowds unique
  // deals out of the newest-500 window and scanned_deals
  // reports 500 for a scan that saw 100 distinct deals.
  const seenIds = new Set();
  const rows = deals
    .filter((deal) => isPlainObject(deal)
      && Number.isSafeInteger(deal.deal_id)
      && deal.deal_id >= 0)
    .sort((a, b) => b.deal_id - a.deal_id)
    .filter((deal) => !seenIds.has(deal.deal_id)
      && seenIds.add(deal.deal_id));
  const amounts = [];
  const buyers = new Set();
  const sellers = new Set();
  const perBuyer = new Map();
  const perSeller = new Map();
  for (const deal of rows.slice(
    0, LIMITS.priceGuidanceScanLimit,
  )) {
    if (deal.state !== 'RELEASED' && deal.state !== 'SETTLED') {
      continue;
    }
    if (!dealSuccessfullyCompleted(deal)) continue;
    const buyer = typeof deal.buyer === 'string'
      && ADDRESS_RE.test(deal.buyer)
      ? deal.buyer.toLowerCase() : null;
    const seller = typeof deal.seller === 'string'
      && ADDRESS_RE.test(deal.seller)
      ? deal.seller.toLowerCase() : null;
    if (!buyer || !seller
      || buyer === ZERO_ADDRESS || seller === ZERO_ADDRESS
      || buyer === seller) continue;
    if (cleanTag
      && !canonicalDealTags(deal.tags).includes(cleanTag)) {
      continue;
    }
    const rawAmount = deal.total_amount_wei ?? deal.amount_wei;
    if (typeof rawAmount !== 'string'
      || !/^[1-9]\d{0,77}$/.test(rawAmount)) continue;
    if ((perBuyer.get(buyer) || 0)
      >= LIMITS.priceGuidanceMaxPerBuyer) continue;
    if ((perSeller.get(seller) || 0)
      >= LIMITS.priceGuidanceMaxPerSeller) continue;
    perBuyer.set(buyer, (perBuyer.get(buyer) || 0) + 1);
    perSeller.set(seller, (perSeller.get(seller) || 0) + 1);
    buyers.add(buyer);
    sellers.add(seller);
    amounts.push(BigInt(rawAmount));
  }
  amounts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const count = amounts.length;
  const nearestRank = (percent) => {
    if (!count) return 0n;
    const rank = Math.max(1, Math.ceil((percent * count) / 100));
    return amounts[rank - 1];
  };
  let median = 0n;
  if (count) {
    const middle = Math.floor(count / 2);
    median = count % 2
      ? amounts[middle]
      : (amounts[middle - 1] + amounts[middle]) / 2n;
  }
  const p25 = nearestRank(25);
  const p75 = nearestRank(75);
  const enough = count >= LIMITS.priceGuidanceMinSample
    && buyers.size >= LIMITS.priceGuidanceMinDistinctBuyers;
  return {
    tag: cleanTag,
    scanned_deals: Math.min(
      rows.length, LIMITS.priceGuidanceScanLimit,
    ),
    scan_limit: LIMITS.priceGuidanceScanLimit,
    sample_count: count,
    distinct_buyers: buyers.size,
    distinct_sellers: sellers.size,
    min_amount_wei: (count ? amounts[0] : 0n).toString(),
    p25_amount_wei: p25.toString(),
    median_amount_wei: median.toString(),
    p75_amount_wei: p75.toString(),
    max_amount_wei: (count ? amounts[count - 1] : 0n).toString(),
    enough_data: enough,
    suggested_amount_wei: (enough ? median : 0n).toString(),
    suggested_min_wei: (enough ? p25 : 0n).toString(),
    suggested_max_wei: (enough ? p75 : 0n).toString(),
  };
}

// ---- recommended deals --------------------------------------------
//
// The ranked live listings for one seller address
// (get_recommended_deals, interface 20;
// successful-completion history from interface 21,
// won-bid tag de-duplication from interface 23, and
// withdrawn-bid / history-cap interest rules from
// interface 24, a buyer-rejected bid still counting
// as interest from interface 25, and a budget listing
// whose active bid book stands at the cap dropping out
// from interface 30):
// the best-match shortlist freelance boards put in
// front of a worker. Every LISTED deal among the
// newest LIMITS.recommendationScanLimit deals that the
// address could still take or bid on -- not its own
// listing, not expired, no active bid of its own
// standing, no full active bid book -- scored out of
// 100. Personal points (55):
// category tags successfully completed under (so a
// 0-percent settlement or a fallback earns no history)
// or bid on (up to 30; a withdrawn bid is no interest
// -- a buyer-rejected bid still is, and ranks for that
// seller again since they may re-bid --,
// and a successfully completed deal the seller also
// bid on counts its tags through history alone --
// counted or left out by the per-buyer cap -- never
// again as bid interest), repeat buyers (up to 15)
// and an
// amount near the median successfully completed amount
// (up to 10), one buyer contributing at most
// LIMITS.recommendationMaxPerBuyer counted completions
// to the tag / amount history. Generic points (45):
// freshness, low bid competition and listing runway.
// Each row names its reasons; a cold or zero address
// ranks on the generic half alone. Ranking gates nothing
// and moves no funds.

export const RECOMMENDATION_REASONS = Object.freeze([
  'tag_match', 'repeat_buyer', 'amount_fit', 'fresh',
  'low_competition', 'long_runway',
]);

// Build the ranking from deal views (the shape deals()
// returns), with the contract get_recommended_deals
// semantics. Pure: no network, so it also serves
// deployments that predate the view. options.now is unix
// seconds (absent reads the wall clock; 0 is no readable
// clock, the contract's neutral freshness / runway).
// Rows the contract could never have written -- a
// malformed party, a zero or non-canonical amount, a
// duplicate deal id -- are ignored rather than repaired.
export function buildRecommendedDeals(deals, address, options = {}) {
  const viewer = checkAddress(address, 'address', {
    allowZero: true,
  }).toLowerCase();
  checkFields(
    options ?? {}, ['offset', 'limit', 'now'],
    'buildRecommendedDeals options',
  );
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  const now = options?.now
    ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    fail('offset must be a non-negative integer', 'bad_input', {
      param: 'offset',
    });
  }
  if (!Number.isSafeInteger(limit) || limit < 1
    || limit > LIMITS.maxPageLimit) {
    fail(
      'limit must be an integer between 1 and '
        + LIMITS.maxPageLimit,
      'bad_input', { param: 'limit' },
    );
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    fail('now must be a non-negative integer', 'bad_input', {
      param: 'now',
    });
  }
  if (!Array.isArray(deals)) {
    fail('deals must be a list of deal views', 'bad_input', {
      param: 'deals',
    });
  }
  const seenIds = new Set();
  const rows = deals
    .filter((deal) => isPlainObject(deal)
      && Number.isSafeInteger(deal.deal_id)
      && deal.deal_id >= 0)
    .sort((a, b) => b.deal_id - a.deal_id)
    .filter((deal) => !seenIds.has(deal.deal_id)
      && seenIds.add(deal.deal_id));
  const day = 86400;
  const stamp = (value) => (
    Number.isSafeInteger(value) && value > 0 ? value : 0
  );
  const tagCounts = new Map();
  const buyerRepeats = new Map();
  const countedPerBuyer = new Map();
  const historyAmounts = [];
  let historyDeals = 0;
  let interestDeals = 0;
  const candidates = [];
  for (const deal of rows.slice(
    0, LIMITS.recommendationScanLimit,
  )) {
    const buyer = typeof deal.buyer === 'string'
      && ADDRESS_RE.test(deal.buyer)
      ? deal.buyer.toLowerCase() : null;
    const seller = typeof deal.seller === 'string'
      && ADDRESS_RE.test(deal.seller)
      ? deal.seller.toLowerCase() : null;
    const amount = deal.total_amount_wei ?? deal.amount_wei;
    if (!buyer || buyer === ZERO_ADDRESS
      || typeof amount !== 'string'
      || !/^[1-9]\d{0,77}$/.test(amount)) continue;
    const tags = canonicalDealTags(deal.tags);
    const historyCandidate = viewer !== ZERO_ADDRESS
      && seller === viewer && buyer !== viewer
      && (deal.state === 'RELEASED'
        || deal.state === 'SETTLED')
      && dealSuccessfullyCompleted(deal);
    if (historyCandidate) {
      buyerRepeats.set(buyer, (buyerRepeats.get(buyer) || 0) + 1);
      if ((countedPerBuyer.get(buyer) || 0)
        < LIMITS.recommendationMaxPerBuyer) {
        countedPerBuyer.set(
          buyer, (countedPerBuyer.get(buyer) || 0) + 1,
        );
        historyDeals += 1;
        historyAmounts.push(BigInt(amount));
        for (const tag of tags) {
          tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
        }
      }
    }
    const bids = Array.isArray(deal.bids) ? deal.bids : [];
    const viewerBid = viewer === ZERO_ADDRESS ? null
      : bids.find((bid) => isPlainObject(bid)
        && typeof bid.seller === 'string'
        && bid.seller.toLowerCase() === viewer) || null;
    const activeBids = bids.filter(
      (bid) => isPlainObject(bid) && bid.status === 'active',
    ).length;
    if (viewerBid && viewerBid.status !== 'withdrawn'
      && buyer !== viewer) {
      interestDeals += 1;
      // One deal, one tag signal (interfaces 23, 24): a
      // successfully completed deal won by bidding
      // contributes its tags through history alone, and
      // a history deal the per-buyer cap left uncounted
      // must not re-enter through the interest side. A
      // withdrawn bid is no interest at all; a rejected
      // one still is (interface 25): the interest was
      // real, only the seller's own withdrawal revokes
      // the signal.
      if (!historyCandidate) {
        for (const tag of tags) {
          tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
        }
      }
    }
    if (deal.state !== 'LISTED' || buyer === viewer) continue;
    const deadline = stamp(deal.listing_deadline);
    if (now > 0 && deadline > 0 && now > deadline) continue;
    if (viewerBid && viewerBid.status === 'active') continue;
    if (typeof deal.budget_min_wei === 'string'
      && /^[1-9]\d{0,77}$/.test(deal.budget_min_wei)
      && activeBids >= LIMITS.maxActiveBids) continue;
    candidates.push({
      deal, buyer, amount, tags, activeBids, deadline,
    });
  }
  let median = 0n;
  if (historyAmounts.length) {
    const ordered = [...historyAmounts]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const middle = Math.floor(ordered.length / 2);
    median = ordered.length % 2
      ? ordered[middle]
      : (ordered[middle - 1] + ordered[middle]) / 2n;
  }
  const ranked = candidates.map(({
    deal, buyer, amount, tags, activeBids, deadline,
  }) => {
    const matched = tags.filter((tag) => tagCounts.has(tag));
    const tagPoints = Math.min(30, matched.reduce(
      (sum, tag) => sum + Math.min(tagCounts.get(tag), 3) * 5,
      0,
    ));
    const repeats = buyerRepeats.get(buyer) || 0;
    const repeatPoints = repeats >= 3 ? 15
      : repeats === 2 ? 12 : repeats === 1 ? 8 : 0;
    const value = BigInt(amount);
    // A budget listing is biddable across its whole range,
    // so amount fit reads the interval, not the funded top
    // amount_wei carries while listed (interface 27): a
    // range overlapping the fit band holds a bid at a
    // fitting price. A fixed listing's interval is its
    // price, which reduces to the plain comparison.
    const budgetMin = typeof deal.budget_min_wei === 'string'
      && /^[1-9]\d{0,77}$/.test(deal.budget_min_wei)
      ? deal.budget_min_wei : '0';
    const budgetMax = typeof deal.budget_max_wei === 'string'
      && /^[1-9]\d{0,77}$/.test(deal.budget_max_wei)
      ? deal.budget_max_wei : '0';
    const amountLow = budgetMin !== '0'
      ? BigInt(budgetMin) : value;
    const amountHigh = budgetMax !== '0'
      ? BigInt(budgetMax) : value;
    let amountPoints = 0;
    if (median > 0n) {
      if (2n * amountHigh >= median
        && amountLow <= 2n * median) {
        amountPoints = 10;
      } else if (4n * amountHigh >= median
        && amountLow <= 4n * median) {
        amountPoints = 5;
      }
    }
    const created = stamp(deal.created_at);
    let freshPoints = 7;
    if (now > 0 && created > 0 && created <= now) {
      const age = now - created;
      freshPoints = age <= day ? 15
        : age <= 3 * day ? 12
          : age <= 7 * day ? 9
            : age <= 14 * day ? 6
              : age <= 30 * day ? 3 : 0;
    }
    const competitionPoints = activeBids === 0 ? 15
      : activeBids === 1 ? 12
        : activeBids === 2 ? 9
          : activeBids <= 4 ? 6
            : activeBids <= 9 ? 3 : 0;
    let runwayPoints = 9;
    if (now > 0 && deadline > 0) {
      const left = deadline - now;
      runwayPoints = left >= 7 * day ? 15
        : left >= 3 * day ? 12
          : left >= day ? 9
            : left >= 43200 ? 6 : 3;
    }
    const reasons = [];
    if (tagPoints > 0) reasons.push('tag_match');
    if (repeatPoints > 0) reasons.push('repeat_buyer');
    if (amountPoints > 0) reasons.push('amount_fit');
    if (freshPoints >= 9) reasons.push('fresh');
    if (activeBids <= 2) reasons.push('low_competition');
    if (runwayPoints >= 12) reasons.push('long_runway');
    return {
      deal_id: deal.deal_id,
      title: typeof deal.title === 'string' ? deal.title : '',
      buyer,
      amount_wei: amount,
      budget_min_wei: budgetMin,
      budget_max_wei: budgetMax,
      is_budget_range: budgetMin !== '0',
      tags,
      matched_tags: matched,
      score: tagPoints + repeatPoints + amountPoints
        + freshPoints + competitionPoints + runwayPoints,
      reasons,
      buyer_repeat_deals: repeats,
      active_bid_count: activeBids,
      created_at: created,
      listing_deadline: deadline,
    };
  }).sort((a, b) => b.score - a.score
    || b.created_at - a.created_at
    || b.deal_id - a.deal_id);
  return {
    address: viewer,
    scanned_deals: Math.min(
      rows.length, LIMITS.recommendationScanLimit,
    ),
    scan_limit: LIMITS.recommendationScanLimit,
    history_deals: historyDeals,
    interest_deals: interestDeals,
    personalized: historyDeals > 0 || interestDeals > 0,
    total: ranked.length,
    offset,
    limit,
    recommendations: ranked.slice(offset, offset + limit),
  };
}

// ---- saved searches -----------------------------------------------
//
// One address's named board filters (save_search /
// delete_saved_search, interface 18): the saved-search
// bookmark a seller who checks the same kind of work every
// day keeps. A saved search is exactly the board's filter
// set -- keyword query, one category tag, one deal state,
// a sort order and a wei amount range (zero leaves a bound
// open) -- so each row also carries the ready-made
// discovery path that runs it. Public, and purely a
// bookmark: nothing is reserved and no funds move.

export const SAVED_SEARCH_SORTS = Object.freeze([
  'newest', 'oldest', 'amount_desc', 'amount_asc',
  'ending_soon',
]);
export const SAVED_SEARCH_STATES = Object.freeze([
  'LISTED', 'PENDING_SELLER_ACCEPT', 'OPEN', 'DELIVERED',
  'DISPUTED', 'PAUSED', 'RELEASED', 'SETTLED', 'CANCELLED',
]);

const SAVED_SEARCH_FIELDS = [
  'name', 'query', 'tag', 'state', 'sort',
  'minAmountWei', 'minAmountGen',
  'maxAmountWei', 'maxAmountGen',
];

// Strict form for writes: the canonical criteria the
// contract will store, or a bad_input refusal naming the
// field the contract would refuse. Amount bounds take wei
// or GEN spellings, one per bound; absent or zero leaves
// the bound open. At least one real criterion must stand
// -- a name and a sort order alone would save the whole
// board, which needs no bookmark.
export function normalizeSavedSearch(input) {
  if (!isPlainObject(input)) {
    fail('saved search must be an object', 'bad_input', {
      param: 'savedSearch',
    });
  }
  checkFields(input, SAVED_SEARCH_FIELDS, 'saved search');
  const name = checkText(
    input.name, 'name', LIMITS.savedSearchNameChars,
  );
  if (name.includes('\n')) {
    fail('name must be one line', 'bad_input', {
      param: 'name',
    });
  }
  const query = checkText(
    input.query, 'query', LIMITS.savedSearchQueryChars,
    { required: false },
  ).split(/\s+/).filter(Boolean).join(' ');
  let tag = '';
  if (input.tag !== undefined) {
    if (typeof input.tag !== 'string') {
      fail('tag must be text', 'bad_input', { param: 'tag' });
    }
    tag = input.tag.trim().toLowerCase();
    if (tag && !DEAL_TAG_RE.test(tag)) {
      fail(
        'tag must be 2-24 characters of lowercase letters, '
          + 'digits and single inner hyphens',
        'bad_input', { param: 'tag' },
      );
    }
  }
  let state = '';
  if (input.state !== undefined) {
    if (typeof input.state !== 'string') {
      fail('state must be text', 'bad_input', {
        param: 'state',
      });
    }
    state = input.state.trim().toUpperCase();
    if (state === 'ALL') state = '';
    if (state && !SAVED_SEARCH_STATES.includes(state)) {
      fail(
        'state must be a deal state or empty',
        'bad_input', { param: 'state' },
      );
    }
  }
  let sort = 'newest';
  if (input.sort !== undefined) {
    if (typeof input.sort !== 'string') {
      fail('sort must be text', 'bad_input', { param: 'sort' });
    }
    sort = input.sort.trim().toLowerCase() || 'newest';
    if (!SAVED_SEARCH_SORTS.includes(sort)) {
      fail(
        `sort must be one of ${SAVED_SEARCH_SORTS.join(', ')}`,
        'bad_input', { param: 'sort' },
      );
    }
  }
  const bound = (weiField, genField) => {
    const given = [weiField, genField]
      .filter((key) => input[key] !== undefined);
    if (given.length > 1) {
      fail(
        `saved search takes only one of ${weiField} / `
          + genField,
        'bad_amount', { param: given[1] },
      );
    }
    if (given.length === 0) return 0n;
    return given[0] === weiField
      ? checkWei(input[weiField], weiField)
      : genToWei(input[genField], genField);
  };
  const min = bound('minAmountWei', 'minAmountGen');
  const max = bound('maxAmountWei', 'maxAmountGen');
  if (min > 0n && max > 0n && min > max) {
    fail(
      'minAmountWei must not exceed maxAmountWei',
      'bad_amount', { param: 'minAmountWei' },
    );
  }
  if (!query && !tag && !state && min === 0n && max === 0n) {
    fail(
      'a saved search needs at least one criterion: query, '
        + 'tag, state or an amount bound',
      'bad_input', { param: 'query' },
    );
  }
  return {
    name,
    query,
    tag,
    state,
    sort,
    min_amount_wei: min.toString(),
    max_amount_wei: max.toString(),
  };
}

function savedSearchCriteria(row) {
  return [
    row.query.normalize('NFC').toLowerCase(),
    row.tag, row.state, row.sort,
    row.min_amount_wei, row.max_amount_wei,
  ].join('\n');
}

// The discovery path that runs one saved search: the same
// parameters the backend's /api/deals already serves,
// defaults omitted.
export function savedSearchApiPath(row) {
  // Judged like every other offline builder: a partial row
  // (a filter set in hand, bounds not yet spelled out)
  // reads its absent bounds as open, and a malformed one
  // refuses with the field named -- splicing the literal
  // word "undefined" into min_amount_wei, or serving a
  // state/sort/bound the discovery endpoint can only 400,
  // helps nobody. Extra row fields (name, timestamps, the
  // api_path itself) are the standing row's own and pass.
  if (!isPlainObject(row)) {
    fail('saved search row must be an object', 'bad_input', {
      param: 'savedSearch',
    });
  }
  const text = (field) => {
    const value = row[field];
    if (value === undefined || value === '') return '';
    if (typeof value !== 'string') {
      fail(`${field} must be text`, 'bad_input', { param: field });
    }
    return value;
  };
  const query = text('query');
  const tag = text('tag');
  if (tag && !DEAL_TAG_RE.test(tag)) {
    fail(
      'tag must be 2-24 characters of lowercase letters, '
        + 'digits and single inner hyphens',
      'bad_input', { param: 'tag' },
    );
  }
  const state = text('state');
  if (state && !SAVED_SEARCH_STATES.includes(state)) {
    fail('state must be a deal state or empty', 'bad_input', {
      param: 'state',
    });
  }
  const sort = text('sort');
  if (sort && !SAVED_SEARCH_SORTS.includes(sort)) {
    fail(
      `sort must be one of ${SAVED_SEARCH_SORTS.join(', ')}`,
      'bad_input', { param: 'sort' },
    );
  }
  const bound = (field) => {
    if (row[field] === undefined) return 0n;
    try {
      return checkWei(row[field], field);
    } catch (error) {
      // checkWei names the field in prose; the snake_case
      // spelling is not a PARAM_FIELDS entry, so attach the
      // structured param callers branch on here.
      if (error instanceof AgentEscrowError && !error.param) {
        error.param = field;
      }
      throw error;
    }
  };
  const min = bound('min_amount_wei');
  const max = bound('max_amount_wei');
  if (min > 0n && max > 0n && min > max) {
    fail(
      'min_amount_wei must not exceed max_amount_wei',
      'bad_amount', { param: 'min_amount_wei' },
    );
  }
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (tag) params.set('tag', tag);
  if (state) params.set('state', state);
  if (min > 0n) params.set('min_amount_wei', min.toString());
  if (max > 0n) params.set('max_amount_wei', max.toString());
  if (sort && sort !== 'newest') params.set('sort', sort);
  const search = params.toString();
  return '/api/deals' + (search ? `?${search}` : '');
}

function decodeSavedSearchText(hex, maxChars) {
  if (hex === null) return null;
  if (hex === '') return '';
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true })
      .decode(bytes);
  } catch {
    return null;
  }
  // Canonical Unicode form (interface 30): a legacy entry
  // spelled decomposed names the same search as the
  // composed spelling, so the replay serves and matches
  // the one identity.
  const canonical = text.normalize('NFC');
  if ([...canonical].length > maxChars) return null;
  return canonical;
}

// Activity entries in replay order for the derivations
// that rebuild standing state from the log (saved
// searches, following, availability, spending limits):
// seq is the log's own identity, judged as written --
// the safe integer the activity view carries, never a
// Number() coercion of true, ["2"], "2" or "0x2" naming
// a position the contract never wrote -- and deduped,
// so a malformed or page-overlap-duplicated entry
// cannot reorder the replay (an unfollow landing before
// the follow it removes) or spend a rolling change cap
// twice. The audit log already judges its trail this
// way; a non-object entry is still the caller's error.
function orderedActivity(activity) {
  const seen = new Set();
  const ordered = [];
  for (const entry of activity) {
    if (!isPlainObject(entry)) {
      fail('activity entries must be objects', 'bad_input', {
        param: 'activity',
      });
    }
    if (!Number.isSafeInteger(entry.seq) || entry.seq < 0
      || seen.has(entry.seq)) continue;
    seen.add(entry.seq);
    ordered.push(entry);
  }
  return ordered.sort((a, b) => a.seq - b.seq);
}

// Build one owner's saved searches from activity entries
// (the shape activity() / allActivity() return),
// newest-updated first, with the contract
// get_saved_searches semantics plus each row's api_path.
// options.offset / options.limit page the rows the way the
// view does; total counts every standing search. Entries
// apply in seq order; anything the contract would have
// refused (a save by someone else, malformed fields, an
// identical repeat, duplicate criteria, a save past the
// cap, a delete of a search that does not stand, a save
// past the rolling cap) is ignored rather than repaired.
// Deleting is exempt from that cap (interface 23) but
// still records its instant, so re-saving stays barred.
// Pure: no network, so it also serves deployments that
// predate saved searches -- their log carries none and
// the list reads empty.
export function buildSavedSearches(activity, address, options = {}) {
  const checked = checkAddress(address, 'address', {
    allowZero: true,
  }).toLowerCase();
  checkFields(
    options ?? {}, ['offset', 'limit'],
    'buildSavedSearches options',
  );
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    fail('offset must be a non-negative integer', 'bad_input', {
      param: 'offset',
    });
  }
  if (!Number.isSafeInteger(limit) || limit < 1
    || limit > LIMITS.maxPageLimit) {
    fail(
      `limit must be an integer between 1 and `
        + LIMITS.maxPageLimit,
      'bad_input', { param: 'limit' },
    );
  }
  if (!Array.isArray(activity)) {
    fail('activity must be an array of activity entries', 'bad_input', {
      param: 'activity',
    });
  }
  const ordered = orderedActivity(activity);
  let searches = [];
  const changes = [];
  for (const entry of ordered) {
    if (!isPlainObject(entry)) {
      fail('activity entries must be objects', 'bad_input', {
        param: 'activity',
      });
    }
    if (entry.action !== 'search_saved'
      && entry.action !== 'search_deleted') continue;
    const actor = typeof entry.actor === 'string'
      && ADDRESS_RE.test(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    const named = availabilityDetailField(entry.detail, 'owner');
    if (!actor || !named || !ADDRESS_RE.test(named)) continue;
    if (actor === ZERO_ADDRESS) continue;
    if (actor !== checked
      || named.toLowerCase() !== checked) continue;
    const ts = Number.isSafeInteger(entry.ts) && entry.ts > 0
      ? entry.ts
      : 0;
    if (!ts) continue;
    while (changes.length
      && changes[0] <= ts - 30 * 24 * 60 * 60) {
      changes.shift();
    }
    const name = decodeSavedSearchText(
      availabilityDetailField(entry.detail, 'name_hex'),
      LIMITS.savedSearchNameChars,
    );
    if (!name || name !== name.trim() || name.includes('\n')) {
      continue;
    }
    const standing = searches.find(
      (row) => row.name.toLowerCase() === name.toLowerCase(),
    );
    if (entry.action === 'search_deleted') {
      if (!standing) continue;
      // Exempt from the change cap (interface 23); the
      // instant still records below.
      searches = searches.filter((row) => row !== standing);
      changes.push(ts);
      continue;
    }
    if (changes.length >= LIMITS.maxSavedSearchChanges) {
      continue;
    }
    const query = decodeSavedSearchText(
      availabilityDetailField(entry.detail, 'query_hex'),
      LIMITS.savedSearchQueryChars,
    );
    if (query === null
      || query !== query.split(/\s+/).filter(Boolean).join(' ')) {
      continue;
    }
    const tagRaw = availabilityDetailField(entry.detail, 'tag');
    const tag = tagRaw === 'none' ? '' : tagRaw;
    if (tag === null || (tag && !DEAL_TAG_RE.test(tag))) {
      continue;
    }
    const stateRaw = availabilityDetailField(entry.detail, 'state');
    const state = stateRaw === 'any' ? '' : stateRaw;
    if (state === null
      || (state && !SAVED_SEARCH_STATES.includes(state))) {
      continue;
    }
    const sort = availabilityDetailField(entry.detail, 'sort');
    if (!SAVED_SEARCH_SORTS.includes(sort)) continue;
    const min = availabilityDetailField(
      entry.detail, 'min_amount_wei');
    const max = availabilityDetailField(
      entry.detail, 'max_amount_wei');
    if (!/^\d{1,78}$/.test(min || '')
      || !/^\d{1,78}$/.test(max || '')) continue;
    if (min.replace(/^0+(?=\d)/, '') !== min
      || max.replace(/^0+(?=\d)/, '') !== max) continue;
    if (min !== '0' && max !== '0'
      && BigInt(min) > BigInt(max)) continue;
    if (!query && !tag && !state && min === '0' && max === '0') {
      continue;
    }
    const row = {
      name,
      query,
      tag,
      state,
      sort,
      min_amount_wei: min,
      max_amount_wei: max,
      created_at: standing && standing.created_at > 0
        ? standing.created_at
        : ts,
      updated_at: ts,
    };
    if (standing && standing.name === name
      && standing.query === query
      && savedSearchCriteria(standing)
        === savedSearchCriteria(row)) {
      continue;
    }
    if (searches.some((other) => other !== standing
      && savedSearchCriteria(other)
        === savedSearchCriteria(row))) continue;
    if (!standing
      && searches.length >= LIMITS.maxSavedSearches) continue;
    searches = searches.filter((other) => other !== standing);
    searches.unshift(row);
    changes.push(ts);
  }
  const rows = searches.map((row) => ({
    ...row,
    api_path: savedSearchApiPath(row),
  }));
  return {
    owner: checked,
    total: rows.length,
    offset,
    limit,
    searches: rows.slice(offset, offset + limit),
  };
}

// ---- budget-range bid book ----------------------------------------
//
// The bids behind a budget-range listing
// (create_open_deal_with_budget_range / place_bid /
// accept_bid, interface 13; reject_bid declines the
// exact bid read from interface 25): the buyer funded
// the top of
// the range, sellers bid inside it, and the buyer picks one
// bid instead of the first seller locking the job at the
// full amount. The book rides in the deal view; get_bids
// serves it paginated.

export const BID_STATUSES = Object.freeze([
  'active', 'withdrawn', 'rejected', 'accepted',
  'not_selected', 'listing_closed',
]);

function bidWei(value, field) {
  if (value === undefined || value === null) return 0n;
  if (typeof value === 'string' && value.trim().length <= 100
    && /^\d+$/.test(value.trim())) {
    const parsed = BigInt(value.trim());
    if (parsed <= LIMITS.maxWei) return parsed;
  }
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  fail(`deal "${field}" is not a wei amount`, 'bad_input', {
    param: 'deal',
  });
}

// Build one listing's bid book from a deal view (the shape
// deal() returns), placement order with statuses, plus the
// standing-bid summary a buyer compares by: active_count
// and the lowest / highest standing price (null when none
// stand). options.offset / options.limit page the entries
// the way get_bids does; total counts the whole book.
// Entries the contract would never write (a malformed or
// repeated seller, a zero price, an unknown status) drop
// out rather than being repaired into bids nobody placed.
// Pure: no network, so it also serves deployments that
// predate the range -- their deals carry no book and it
// reads empty with zero range fields.
export function buildBids(deal, options = {}) {
  if (!isPlainObject(deal)) {
    fail('deal must be a deal view object', 'bad_input', {
      param: 'deal',
    });
  }
  checkFields(options ?? {}, ['offset', 'limit'], 'buildBids options');
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    fail('offset must be a non-negative integer', 'bad_input', {
      param: 'offset',
    });
  }
  if (!Number.isSafeInteger(limit) || limit < 1
    || limit > LIMITS.maxPageLimit) {
    fail(
      `limit must be an integer between 1 and ${LIMITS.maxPageLimit}`,
      'bad_input',
      { param: 'limit' },
    );
  }
  const budgetMin = bidWei(deal.budget_min_wei, 'budget_min_wei');
  const budgetMax = bidWei(deal.budget_max_wei, 'budget_max_wei');
  const bids = [];
  const seen = new Set();
  for (const entry of Array.isArray(deal.bids) ? deal.bids : []) {
    if (bids.length >= LIMITS.maxBidEntries) break;
    if (!isPlainObject(entry)) continue;
    const seller = typeof entry.seller === 'string'
      && ADDRESS_RE.test(entry.seller)
      ? entry.seller.toLowerCase()
      : null;
    if (!seller || seller === ZERO_ADDRESS || seen.has(seller)) continue;
    let amount;
    try {
      amount = bidWei(entry.amount_wei, 'amount_wei');
    } catch {
      continue;
    }
    if (amount <= 0n) continue;
    if (!BID_STATUSES.includes(entry.status)) continue;
    seen.add(seller);
    bids.push({
      seller,
      amount_wei: amount.toString(),
      note: typeof entry.note === 'string' ? entry.note : '',
      status: entry.status,
      placed_at: Number.isSafeInteger(entry.placed_at)
        && entry.placed_at > 0 ? entry.placed_at : 0,
      updated_at: Number.isSafeInteger(entry.updated_at)
        && entry.updated_at > 0 ? entry.updated_at : 0,
      revisions: Number.isSafeInteger(entry.revisions)
        && entry.revisions > 0 ? entry.revisions : 0,
    });
  }
  const active = bids.filter((bid) => bid.status === 'active');
  let lowest = null;
  let highest = null;
  for (const bid of active) {
    const amount = BigInt(bid.amount_wei);
    if (lowest === null || amount < lowest) lowest = amount;
    if (highest === null || amount > highest) highest = amount;
  }
  // Funded top minus winning price, refunded at bid
  // acceptance (interface 27): derived from the range
  // and the agreed price so a pre-27 deal view
  // reconciles too; a stated field stands only when the
  // price itself is not carried.
  const statedAmount = deal.total_amount_wei
    ?? deal.amount_wei;
  let budgetExcess = 0n;
  if (budgetMin > 0n && deal.seller_assigned === true) {
    if (isWeiString(statedAmount)) {
      const price = BigInt(statedAmount);
      budgetExcess = budgetMax > price
        ? budgetMax - price : 0n;
    } else if (isWeiString(deal.budget_excess_refunded_wei)) {
      budgetExcess = BigInt(deal.budget_excess_refunded_wei);
    }
  }
  return {
    deal_id: Number.isSafeInteger(deal.deal_id) ? deal.deal_id : -1,
    state: typeof deal.state === 'string' ? deal.state : '',
    budget_min_wei: budgetMin.toString(),
    budget_max_wei: budgetMax.toString(),
    is_budget_range: budgetMin > 0n,
    budget_excess_refunded_wei: budgetExcess.toString(),
    total: bids.length,
    active_count: active.length,
    lowest_active_wei: lowest === null ? null : lowest.toString(),
    highest_active_wei: highest === null ? null : highest.toString(),
    offset,
    limit,
    bids: bids.slice(offset, offset + limit),
  };
}

// ---- written seller reviews ---------------------------------------
//
// The qualitative half of a seller's record: one immutable
// buyer review per recorded milestone result, with the
// seller's one reply beside it -- the rows the contract's
// get_seller_reviews (interface 8) returns, newest first,
// outcome and overall percent beside the text so the words
// can never contradict the share that was paid. Reviews move
// no reputation number.

// Whether a milestone view's result was recorded against the
// seller -- the same derivation the contract, backend and
// frontend apply. The stored flag decides when present;
// views from deployments predating it derive: released /
// settled recorded their close, a timeout or
// recorded-cancellation outcome was only ever stamped on the
// one active milestone that recorded, and an abandoned
// outcome recorded only when the milestone had actually
// activated (an abandonment stamps every refunded milestone,
// started or not).
export function milestoneResultRecorded(milestone) {
  if (!isPlainObject(milestone)) return false;
  if (typeof milestone.result_recorded === 'boolean') {
    return milestone.result_recorded;
  }
  const state = typeof milestone.state === 'string'
    ? milestone.state.toUpperCase()
    : '';
  if (state === 'RELEASED' || state === 'SETTLED') return true;
  if (milestone.outcome === 'timeout'
    || milestone.outcome === 'cancelled') return true;
  if (milestone.outcome === 'abandoned') {
    return Number.isSafeInteger(milestone.first_activated_at)
      && milestone.first_activated_at > 0;
  }
  return false;
}

function reviewCount(value, field) {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(
      `deal milestone "${field}" is not a count`,
      'bad_input',
      { param: 'deals' },
    );
  }
  return value;
}

// Build a seller's review feed from deal views (the shape
// dealsByUser / allDealsByUser return), newest first.
// options.offset / options.limit page the rows the way
// get_seller_reviews does (limit at most the contract page
// cap); total counts every review. Pure: no network, so it
// also serves deployments that predate get_seller_reviews --
// their milestones simply carry no review text yet.
export function buildSellerReviews(deals, address, options = {}) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  checkFields(options ?? {}, ['offset', 'limit'], 'buildSellerReviews options');
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    fail('offset must be a non-negative integer', 'bad_input', {
      param: 'offset',
    });
  }
  if (!Number.isSafeInteger(limit) || limit < 1
    || limit > LIMITS.maxPageLimit) {
    fail(
      `limit must be an integer between 1 and ${LIMITS.maxPageLimit}`,
      'bad_input',
      { param: 'limit' },
    );
  }
  if (!Array.isArray(deals)) {
    fail('deals must be an array of deal views', 'bad_input', {
      param: 'deals',
    });
  }
  const rows = [];
  const seenDealIds = new Set();
  for (const deal of deals) {
    if (!isPlainObject(deal) || !Array.isArray(deal.milestones)) {
      fail('deals entries must be deal views with milestones', 'bad_input', {
        param: 'deals',
      });
    }
    // One review set per deal id: a repeated page
    // otherwise serves every review twice and inflates
    // the total a profile pages by.
    if (Number.isSafeInteger(deal.deal_id) && deal.deal_id >= 0) {
      if (seenDealIds.has(deal.deal_id)) continue;
      seenDealIds.add(deal.deal_id);
    }
    if (deal.seller_assigned !== true
      || typeof deal.seller !== 'string'
      || deal.seller.toLowerCase() !== checked) {
      continue;
    }
    if (!Number.isSafeInteger(deal.deal_id) || deal.deal_id < 0) {
      fail('deal "deal_id" is not a count', 'bad_input', {
        param: 'deals',
      });
    }
    for (const field of ['title', 'buyer']) {
      if (deal[field] !== undefined
        && typeof deal[field] !== 'string') {
        fail(`deal "${field}" is not text`, 'bad_input', {
          param: 'deals',
        });
      }
    }
    deal.milestones.forEach((milestone, position) => {
      if (!isPlainObject(milestone)) {
        fail('deal milestones must be milestone views', 'bad_input', {
          param: 'deals',
        });
      }
      const text = milestone.review_text;
      if (text === undefined || text === '') return;
      if (typeof text !== 'string') {
        fail(
          'deal milestone "review_text" is not text',
          'bad_input',
          { param: 'deals' },
        );
      }
      // A review text on an unrecorded milestone (which the
      // contract never writes) is not served as if it
      // reviewed a result.
      if (!milestoneResultRecorded(milestone)) return;
      const remainder = statementWei(milestone.amount_wei, 'amount_wei');
      const partial = milestone.partial_released_wei === undefined
        ? 0n
        : statementWei(
          milestone.partial_released_wei, 'partial_released_wei',
        );
      const original = milestone.original_amount_wei
        && milestone.original_amount_wei !== '0'
        ? statementWei(
          milestone.original_amount_wei, 'original_amount_wei',
        )
        : remainder + partial;
      const percent = milestone.overall_seller_percent ?? 0;
      if (!Number.isSafeInteger(percent) || percent < 0 || percent > 100) {
        fail(
          'deal milestone "overall_seller_percent" is not a percent',
          'bad_input',
          { param: 'deals' },
        );
      }
      for (const field of [
        'title', 'outcome', 'review_reply_text',
      ]) {
        if (milestone[field] !== undefined
          && typeof milestone[field] !== 'string') {
          fail(
            `deal milestone "${field}" is not text`,
            'bad_input',
            { param: 'deals' },
          );
        }
      }
      rows.push({
        deal_id: deal.deal_id,
        deal_title: deal.title || '',
        milestone_index: milestone.index === undefined
          ? position
          : reviewCount(milestone.index, 'index'),
        milestone_title: milestone.title || '',
        buyer: typeof deal.buyer === 'string'
          ? deal.buyer.toLowerCase()
          : deal.buyer,
        seller: checked,
        outcome: milestone.outcome || '',
        overall_seller_percent: percent,
        original_amount_wei: original.toString(),
        closed_at: reviewCount(milestone.closed_at, 'closed_at'),
        review_text: text,
        review_at: reviewCount(milestone.review_at, 'review_at'),
        review_reply_text: milestone.review_reply_text || '',
        review_reply_at: reviewCount(
          milestone.review_reply_at, 'review_reply_at',
        ),
      });
    });
  }
  // Newest first; deal and milestone break same-second ties
  // the way the contract's prepend index orders them.
  rows.sort((a, b) => b.review_at - a.review_at
    || b.deal_id - a.deal_id
    || b.milestone_index - a.milestone_index);
  return {
    seller: checked,
    total: rows.length,
    offset,
    limit,
    reviews: rows.slice(offset, offset + limit),
  };
}

// ---- saved sellers ------------------------------------------------
//
// The following list behind follow_seller / unfollow_seller
// (interface 10): a public bookmark for repeat hiring, at
// most LIMITS.maxFollowing sellers per follower, newest
// follow first -- the rows the contract's get_following
// returns. It moves no reputation number and clears no
// rating floor.

function followedSellerOf(entry) {
  const match = /(?:^|\s)seller=(0x[0-9a-fA-F]{40})(?:\s|$)/
    .exec(typeof entry.detail === 'string' ? entry.detail : '');
  return match ? match[1].toLowerCase() : null;
}

// Replay bookmark activity into follower -> Map(seller ->
// {seller, followed_at, seq}). Entries apply in seq order;
// anything the contract would have refused (a self-follow,
// a duplicate, an unfollow of a seller not followed, a
// follow past the cap, a malformed party) is ignored rather
// than repaired, so a poisoned entry cannot invent a
// bookmark nobody made.
function replayFollows(activity) {
  if (!Array.isArray(activity)) {
    fail('activity must be an array of activity entries', 'bad_input', {
      param: 'activity',
    });
  }
  const byFollower = new Map();
  const ordered = orderedActivity(activity);
  for (const entry of ordered) {
    if (!isPlainObject(entry)) {
      fail('activity entries must be objects', 'bad_input', {
        param: 'activity',
      });
    }
    if (entry.action !== 'seller_followed'
      && entry.action !== 'seller_unfollowed') continue;
    const follower = typeof entry.actor === 'string'
      && ADDRESS_RE.test(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    const seller = followedSellerOf(entry);
    if (!follower || !seller) continue;
    if (follower === ZERO_ADDRESS || seller === ZERO_ADDRESS) continue;
    if (follower === seller) continue;
    let follows = byFollower.get(follower);
    if (!follows) {
      follows = new Map();
      byFollower.set(follower, follows);
    }
    if (entry.action === 'seller_followed') {
      if (follows.has(seller)) continue;
      if (follows.size >= LIMITS.maxFollowing) continue;
      follows.set(seller, {
        seller,
        followed_at: Number.isSafeInteger(entry.ts) && entry.ts > 0
          ? entry.ts
          : 0,
        seq: Number.isSafeInteger(entry.seq) ? entry.seq : 0,
      });
    } else {
      follows.delete(seller);
    }
  }
  return byFollower;
}

// Build one follower's saved-seller list from activity
// entries (the shape activity() / allActivity() return),
// newest follow first. options.offset / options.limit page
// the rows the way get_following does; total counts every
// active follow. Pure: no network, so it also serves
// deployments that predate get_following -- their log
// carries no bookmarks yet and the list reads empty.
export function buildFollowing(activity, address, options = {}) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  checkFields(options ?? {}, ['offset', 'limit'], 'buildFollowing options');
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    fail('offset must be a non-negative integer', 'bad_input', {
      param: 'offset',
    });
  }
  if (!Number.isSafeInteger(limit) || limit < 1
    || limit > LIMITS.maxPageLimit) {
    fail(
      `limit must be an integer between 1 and ${LIMITS.maxPageLimit}`,
      'bad_input',
      { param: 'limit' },
    );
  }
  const follows = replayFollows(activity).get(checked);
  const rows = follows
    ? [...follows.values()]
      .sort((a, b) => b.seq - a.seq || b.followed_at - a.followed_at)
      .map(({ seller, followed_at }) => ({ seller, followed_at }))
    : [];
  return {
    follower: checked,
    total: rows.length,
    offset,
    limit,
    following: rows.slice(offset, offset + limit),
  };
}

// How many followers currently save this seller -- the
// follower_count get_seller_stats reports (interface 10),
// derived from the same bookmark activity. A bookmark
// count only; it feeds no reputation number.
export function buildFollowerCount(activity, address) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  let count = 0;
  for (const follows of replayFollows(activity).values()) {
    if (follows.has(checked)) count += 1;
  }
  return count;
}

// ---- seller availability ------------------------------------------
//
// The standing unavailable mark behind
// set_seller_availability / clear_seller_availability
// (interface 15): while it stands no new commitment can
// form around that seller (naming them in a deal,
// confirming, taking a listing, bidding, awarding a bid);
// deals already accepted keep their clocks. The note rides
// in the activity detail hex-encoded (note_hex=), the
// spelling the contract writes.

function availabilityDetailField(detail, name) {
  const match = new RegExp(`(?:^|\\s)${name}=([^\\s]*)(?:\\s|$)`)
    .exec(typeof detail === 'string' ? detail : '');
  return match ? match[1] : null;
}

function decodeAvailabilityNote(hex) {
  if (hex === null) return null;
  if (hex === '') return '';
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  let note;
  try {
    note = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if ([...note].length > LIMITS.availabilityNoteChars) return null;
  return note;
}

// Build one seller's standing availability mark from
// activity entries (the shape activity() / allActivity()
// return), judged at options.nowSeconds (default: now) the
// way get_seller_availability judges it. Entries apply in
// seq order; anything the contract would have refused (a
// mark set by someone else, a return date outside the
// window, an over-long note, an identical re-set, a clear
// with no live mark, a set past the rolling cap) is
// ignored rather than repaired. Clearing a standing mark
// is exempt from that cap (interface 22) but still records
// a change instant. Pure: no network, so it
// also serves deployments that predate the mark -- their
// log carries none and every seller reads as available.
export function buildSellerAvailability(activity, address, options = {}) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  checkFields(
    options ?? {}, ['nowSeconds'], 'buildSellerAvailability options',
  );
  const now = options?.nowSeconds
    ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 0) {
    fail('nowSeconds must be a non-negative integer', 'bad_input', {
      param: 'nowSeconds',
    });
  }
  if (!Array.isArray(activity)) {
    fail('activity must be an array of activity entries', 'bad_input', {
      param: 'activity',
    });
  }
  const ordered = orderedActivity(activity);
  let mark = null;
  const changes = [];
  for (const entry of ordered) {
    if (!isPlainObject(entry)) {
      fail('activity entries must be objects', 'bad_input', {
        param: 'activity',
      });
    }
    if (entry.action !== 'seller_availability_set'
      && entry.action !== 'seller_availability_cleared') continue;
    const actor = typeof entry.actor === 'string'
      && ADDRESS_RE.test(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    const named = availabilityDetailField(entry.detail, 'seller');
    if (!actor || !named || !ADDRESS_RE.test(named)) continue;
    if (actor === ZERO_ADDRESS) continue;
    if (actor !== checked || named.toLowerCase() !== checked) continue;
    const ts = Number.isSafeInteger(entry.ts) && entry.ts > 0
      ? entry.ts
      : 0;
    if (!ts) continue;
    while (changes.length
      && changes[0] <= ts - 30 * 24 * 60 * 60) {
      changes.shift();
    }
    if (entry.action === 'seller_availability_cleared') {
      // Exempt from the change cap (interface 22), but the
      // instant still records against it.
      if (!mark || mark.unavailable_until <= ts) continue;
      mark = null;
      changes.push(ts);
      continue;
    }
    if (changes.length >= LIMITS.maxAvailabilityChanges) continue;
    const untilRaw = availabilityDetailField(
      entry.detail, 'unavailable_until');
    if (!/^\d+$/.test(untilRaw || '')) continue;
    const until = Number(untilRaw);
    if (!Number.isSafeInteger(until)) continue;
    if (until - ts < LIMITS.availabilityWindow[0]
      || until - ts > LIMITS.availabilityWindow[1]) continue;
    const note = decodeAvailabilityNote(
      availabilityDetailField(entry.detail, 'note_hex'));
    if (note === null) continue;
    if (mark && mark.unavailable_until > ts
      && mark.unavailable_until === until && mark.note === note) {
      continue;
    }
    mark = { unavailable_until: until, note, set_at: ts };
    changes.push(ts);
  }
  if (!mark || mark.unavailable_until <= now) {
    return {
      seller: checked,
      available: true,
      unavailable: false,
      unavailable_until: 0,
      note: '',
      set_at: 0,
      seconds_remaining: 0,
    };
  }
  return {
    seller: checked,
    available: false,
    unavailable: true,
    unavailable_until: mark.unavailable_until,
    note: mark.note,
    set_at: mark.set_at,
    seconds_remaining: mark.unavailable_until - now,
  };
}


// ---- buyer spending limits ----------------------------------------
//
// The per-deal and rolling-24-hour caps behind
// set_buyer_spending_limits / clear_buyer_spending_limits
// (interface 16): the card-style ceiling an agent wallet
// signs under. Lowering a cap lands at the entry's instant;
// raising or clearing one lands 24 hours later as a pending
// pair, so the key the cap constrains cannot lift it and
// spend in the same session. The window counts gross funded
// amounts (the amount_wei creation entries carry) in hourly
// buckets; a refund never hands allowance back.

function spendingWeiField(detail, name) {
  const raw = availabilityDetailField(detail, name);
  if (raw === null || raw.length > 78 || !/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = BigInt(raw);
  return parsed <= LIMITS.maxWei ? parsed : null;
}

function isSpendingRaise(current, next) {
  // Zero is no cap: from a cap, zero (or anything above it)
  // raises; from no cap, any finite cap lowers.
  return current > 0n && (next === 0n || next > current);
}

// Build one buyer's standing spending caps and window usage
// from activity entries, judged at options.nowSeconds
// (default: now) the way get_buyer_spending_limits judges
// them. Entries apply in seq order; anything the contract
// would have refused (a cap set by someone else, a pending
// instant that does not match the delay rule, an identical
// re-set, a clear with nothing standing, a change past the
// rolling cap, a creation past the standing caps) is
// ignored rather than repaired. Cancelling a pending raise
// and entering the emergency freeze are exempt from that
// cap (interface 22) but still record a change instant.
// Pure: no network, so it
// also serves deployments that predate the caps -- their
// log carries none and every buyer reads uncapped, with
// usage only from creations that carried amount_wei.
export function buildBuyerSpendingLimits(activity, address, options = {}) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  checkFields(
    options ?? {}, ['nowSeconds'], 'buildBuyerSpendingLimits options',
  );
  const now = options?.nowSeconds
    ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 0) {
    fail('nowSeconds must be a non-negative integer', 'bad_input', {
      param: 'nowSeconds',
    });
  }
  if (!Array.isArray(activity)) {
    fail('activity must be an array of activity entries', 'bad_input', {
      param: 'activity',
    });
  }
  const ordered = orderedActivity(activity);
  let perDeal = 0n;
  let window = 0n;
  let pending = null;
  let pendingAt = 0;
  let setAt = 0;
  const changes = [];
  const buckets = new Map();
  const promote = (at) => {
    if (pending && pendingAt > 0 && pendingAt <= at) {
      perDeal = pending[0];
      window = pending[1];
      pending = null;
      pendingAt = 0;
    }
  };
  const usedAt = (at) => {
    let used = 0n;
    for (const [start, amount] of buckets) {
      if (start + LIMITS.spendBucketSeconds
        > at - LIMITS.spendingWindowSeconds) {
        used += amount;
      }
    }
    return used;
  };
  for (const entry of ordered) {
    if (!isPlainObject(entry)) {
      fail('activity entries must be objects', 'bad_input', {
        param: 'activity',
      });
    }
    const isLimit = entry.action === 'buyer_spending_limits_set'
      || entry.action === 'buyer_spending_limits_cleared';
    const isCreate = entry.action === 'deal_created'
      || entry.action === 'open_deal_created';
    if (!isLimit && !isCreate) continue;
    const actor = typeof entry.actor === 'string'
      && ADDRESS_RE.test(entry.actor)
      ? entry.actor.toLowerCase()
      : null;
    if (!actor || actor === ZERO_ADDRESS || actor !== checked) continue;
    const ts = Number.isSafeInteger(entry.ts) && entry.ts > 0
      ? entry.ts
      : 0;
    if (!ts) continue;
    promote(ts);
    if (isCreate) {
      const amount = spendingWeiField(entry.detail, 'amount_wei');
      if (amount === null || amount === 0n) continue;
      if (perDeal > 0n && amount > perDeal) continue;
      if (window > 0n && usedAt(ts) + amount > window) continue;
      const start = Math.floor(ts / LIMITS.spendBucketSeconds)
        * LIMITS.spendBucketSeconds;
      buckets.set(start, (buckets.get(start) || 0n) + amount);
      continue;
    }
    const named = availabilityDetailField(entry.detail, 'buyer');
    if (!named || !ADDRESS_RE.test(named)
      || named.toLowerCase() !== checked) continue;
    const nextPerDeal = spendingWeiField(
      entry.detail, 'per_deal_max_wei');
    const nextWindow = spendingWeiField(
      entry.detail, 'window_max_wei');
    const nextPendingAt = availabilityDetailField(
      entry.detail, 'pending_effective_at');
    if (nextPerDeal === null || nextWindow === null
      || !/^\d+$/.test(nextPendingAt || '')) continue;
    if (entry.action === 'buyer_spending_limits_cleared'
      && (nextPerDeal !== 0n || nextWindow !== 0n)) continue;
    if (entry.action === 'buyer_spending_limits_cleared'
      && perDeal === 0n && window === 0n && !pending) continue;
    if (pending && nextPerDeal === pending[0]
      && nextWindow === pending[1]) continue;
    if (!pending && nextPerDeal === perDeal
      && nextWindow === window) continue;
    const raisePerDeal = isSpendingRaise(perDeal, nextPerDeal);
    const raiseWindow = isSpendingRaise(window, nextWindow);
    const raise = raisePerDeal || raiseWindow;
    const expectedPendingAt = raise
      ? ts + LIMITS.spendingLimitIncreaseDelaySeconds
      : 0;
    if (Number(nextPendingAt) !== expectedPendingAt) continue;
    // Safe-direction exemptions (interface 22), mirroring
    // the contract: cancelling a pending raise, or entering
    // the emergency freeze from a state not already frozen.
    const cancelsPending = Boolean(pending)
      && nextPerDeal === perDeal && nextWindow === window;
    const entersFreeze = !raisePerDeal && !raiseWindow
      && nextPerDeal > 0n && nextPerDeal < LIMITS.minEscrowWei
      && !(perDeal > 0n && perDeal < LIMITS.minEscrowWei);
    while (changes.length
      && changes[0] <= ts - 30 * 24 * 60 * 60) {
      changes.shift();
    }
    if (!cancelsPending && !entersFreeze
      && changes.length >= LIMITS.maxSpendingLimitChanges) continue;
    perDeal = isSpendingRaise(perDeal, nextPerDeal)
      ? perDeal : nextPerDeal;
    window = isSpendingRaise(window, nextWindow)
      ? window : nextWindow;
    pending = raise ? [nextPerDeal, nextWindow] : null;
    pendingAt = expectedPendingAt;
    setAt = ts;
    changes.push(ts);
  }
  promote(now);
  const used = usedAt(now);
  return {
    buyer: checked,
    limited: perDeal > 0n || window > 0n,
    per_deal_max_wei: perDeal.toString(),
    window_max_wei: window.toString(),
    window_seconds: LIMITS.spendingWindowSeconds,
    window_used_wei: used.toString(),
    window_remaining_wei: window > 0n
      ? (window > used ? window - used : 0n).toString()
      : null,
    pending_per_deal_max_wei: pending
      ? pending[0].toString() : null,
    pending_window_max_wei: pending
      ? pending[1].toString() : null,
    pending_effective_at: pendingAt,
    set_at: setAt,
  };
}

// ---- deal audit trail ---------------------------------------------
//
// Every activity entry naming one deal, oldest first -- the
// chronological record the contract's get_deal_activity
// (interface 11) returns, and the export an auditor or a
// counterparty dispute is settled from. The global activity
// feed is newest-first and paginated for watching; scoping
// it to one deal and reversing it into landing order, with
// a total and first/last seq to check completeness against,
// is the audit form. Deal-less entries (a claimable
// withdrawal, a follow) belong to no trail; a credited
// payout names its deal and rides in that trail. The detail
// is what the log already records publicly -- a delivery
// URL's origin, never a full signed URL or an excerpt.

export const AUDIT_LOG_CSV_COLUMNS = Object.freeze([
  'seq', 'ts', 'ts_iso', 'deal_id', 'milestone_index',
  'action', 'actor', 'detail',
]);

// Build one deal's audit trail from activity entries (the
// shape activity() / allActivity() return), oldest first.
// Entries naming another deal, repeating a seq already kept,
// or carrying a malformed seq are dropped rather than
// repaired: an export that invented or doubled a row would
// be worse than a short one. options.complete is the
// caller's coverage verdict (a walk that may have missed
// pages); it defaults to true for a caller holding the
// whole log. Pure: no network, so it also serves
// deployments that predate get_deal_activity.
export function buildAuditLog(activity, dealId, options = {}) {
  const id = Number(checkId(dealId));
  checkFields(options ?? {}, ['complete'], 'buildAuditLog options');
  if (options?.complete !== undefined
    && typeof options.complete !== 'boolean') {
    fail('complete must be a boolean', 'bad_input', {
      param: 'complete',
    });
  }
  if (!Array.isArray(activity)) {
    fail('activity must be an array of activity entries', 'bad_input', {
      param: 'activity',
    });
  }
  const seen = new Set();
  const entries = [];
  for (const entry of activity) {
    if (!isPlainObject(entry)) {
      fail('activity entries must be objects', 'bad_input', {
        param: 'activity',
      });
    }
    if (entry.deal_id !== id) continue;
    if (!Number.isSafeInteger(entry.seq) || entry.seq < 0) continue;
    if (seen.has(entry.seq)) continue;
    seen.add(entry.seq);
    entries.push({
      seq: entry.seq,
      ts: Number.isSafeInteger(entry.ts) && entry.ts > 0
        ? entry.ts
        : 0,
      deal_id: id,
      milestone_index: Number.isSafeInteger(entry.milestone_index)
        ? entry.milestone_index
        : -1,
      action: typeof entry.action === 'string' ? entry.action : '',
      actor: typeof entry.actor === 'string'
        ? entry.actor.toLowerCase()
        : '',
      detail: typeof entry.detail === 'string' ? entry.detail : '',
    });
  }
  entries.sort((a, b) => a.seq - b.seq);
  return {
    deal_id: id,
    total: entries.length,
    complete: options?.complete !== false,
    first_seq: entries.length ? entries[0].seq : null,
    last_seq: entries.length ? entries[entries.length - 1].seq : null,
    entries,
  };
}

// Audit trail -> CSV text (BOM + CRLF, ISO date beside the
// unix seconds, formula-injection-safe text cells), ready
// to write to a .csv file.
export function auditLogToCsv(auditLog) {
  if (!isPlainObject(auditLog) || !Array.isArray(auditLog.entries)) {
    fail('auditLog must be an audit log object with entries',
      'bad_input', { param: 'auditLog' });
  }
  const iso = (seconds) => (seconds > 0
    && seconds <= MAX_ISO_SECONDS
    ? new Date(seconds * 1000).toISOString()
    : '');
  const lines = [AUDIT_LOG_CSV_COLUMNS.join(',')];
  for (const entry of auditLog.entries) {
    if (!isPlainObject(entry)
      || (entry.ts !== undefined && entry.ts !== null
        && !isDateSeconds(entry.ts))) {
      fail('auditLog entries must be audit log entry objects',
        'bad_input', { param: 'auditLog' });
    }
    const values = { ...entry, ts_iso: iso(entry.ts) };
    lines.push(
      AUDIT_LOG_CSV_COLUMNS
        .map((column) => statementCsvCell(values[column]))
        .join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// ---- deadline reminder schedule -----------------------------------
//
// One party's live deadlines, soonest first -- the rows the
// contract's get_deadline_reminders (interface 12) returns.
// The actionable surface names what already lapsed; this
// names what is about to, with the instants a reminder
// should fire (7 days, 1 day and 1 hour before), so an
// agent or a calendar can warn the party while the choice
// the deadline guards is still theirs. Only deadlines the
// queried address must act on are listed. Lapsed but still
// actionable deadlines stay, flagged overdue, naming
// claim_timeout -- the call that can still land -- rather
// than the pre-deadline action that would now only revert
// (interface 22; a listing expiry keeps cancel_deal, and a
// judge row at the failure cap names claim_timeout even
// before its deadline). From interface 25 an overdue
// delivery, review, seller-confirmation or pause row also
// stands on the counterparty's schedule once the deadline
// has lapsed: before it only the party who owed the
// action could act, after it either party may claim the
// timeout and the waiting party is the one with reason
// to. From interface 26 the buyer's schedule also
// carries a dispute_reply_due row once the seller has
// responded and no reply stands, closing at the judge
// deadline, and the seller's response row points at
// that deadline once the evidence period has passed
// instead of standing overdue. Deadlines whose action
// itself expired (a settlement offer, a cancel
// request, a written-review window) drop out.

export const REMINDER_LEAD_SECONDS = Object.freeze([
  7 * 86400, 86400, 3600,
]);
export const DEFAULT_REMINDER_HORIZON_SECONDS = 30 * 86400;
export const MAX_REMINDER_HORIZON_SECONDS = 90 * 86400;
export const REMINDER_KINDS = Object.freeze([
  'listing_expiry', 'seller_accept_due', 'pause_expiry',
  'delivery_due', 'review_due', 'dispute_response_due',
  'dispute_reply_due', 'judge_due', 'cancel_request_expiry',
  'settlement_offer_expiry', 'review_write_due',
  'review_reply_due',
]);
const REMINDER_CLOSED_STATES = ['RELEASED', 'SETTLED', 'CANCELLED'];
const REVIEW_WINDOW_SECONDS = 90 * 86400;

function reminderOptions(options, what) {
  checkFields(
    options ?? {},
    ['nowSeconds', 'horizonSeconds', 'offset', 'limit'],
    `${what} options`,
  );
  const nowSeconds = options?.nowSeconds
    ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) {
    fail('nowSeconds must be a unix-second timestamp', 'bad_input', {
      param: 'nowSeconds',
    });
  }
  const rawHorizon = options?.horizonSeconds ?? 0;
  if (!Number.isSafeInteger(rawHorizon) || rawHorizon < 0) {
    fail(
      'horizonSeconds must be a non-negative integer',
      'bad_input',
      { param: 'horizonSeconds' },
    );
  }
  const horizonSeconds = rawHorizon <= 0
    ? DEFAULT_REMINDER_HORIZON_SECONDS
    : Math.min(rawHorizon, MAX_REMINDER_HORIZON_SECONDS);
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    fail('offset must be a non-negative integer', 'bad_input', {
      param: 'offset',
    });
  }
  // The on-chain view pages at the contract cap; the
  // offline derivation may read wider so a calendar
  // export is the whole schedule, not its first page.
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
    fail(
      'limit must be an integer between 1 and 10000',
      'bad_input',
      { param: 'limit' },
    );
  }
  return { nowSeconds, horizonSeconds, offset, limit };
}

function reminderCount(value, field) {
  if (value === undefined || value === null) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`deal "${field}" is not a timestamp`, 'bad_input', {
      param: 'deals',
    });
  }
  return value;
}

function reminderText(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    fail(`deal "${field}" is not text`, 'bad_input', {
      param: 'deals',
    });
  }
  return value;
}

// Build one party's reminder schedule from deal views (the
// shape dealsByUser / allDealsByUser return), soonest
// first. options.horizonSeconds reads 30 days by default
// and clamps at 90, like the contract view; offset/limit
// page the rows, total counts the whole schedule inside
// the horizon. Pure: no network, so it also serves
// deployments that predate get_deadline_reminders.
export function buildReminders(deals, address, options = {}) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  const { nowSeconds: now, horizonSeconds: horizon, offset, limit } =
    reminderOptions(options, 'buildReminders');
  if (!Array.isArray(deals)) {
    fail('deals must be an array of deal views', 'bad_input', {
      param: 'deals',
    });
  }
  const rows = [];
  const seenDealIds = new Set();
  for (const deal of deals) {
    if (!isPlainObject(deal) || !Array.isArray(deal.milestones)) {
      fail('deals entries must be deal views with milestones',
        'bad_input', { param: 'deals' });
    }
    // One schedule per deal id, and only a safe id names a
    // deal: a repeated page otherwise duplicates every
    // row (and every calendar UID), and a malformed id
    // sorted as NaN into a schedule no exporter accepts.
    if (!Number.isSafeInteger(deal.deal_id) || deal.deal_id < 0
      || seenDealIds.has(deal.deal_id)) {
      continue;
    }
    seenDealIds.add(deal.deal_id);
    const buyer = typeof deal.buyer === 'string'
      ? deal.buyer.toLowerCase() : '';
    const seller = typeof deal.seller === 'string'
      ? deal.seller.toLowerCase() : '';
    const isBuyer = buyer === checked;
    const isSeller = deal.seller_assigned === true
      && seller === checked;
    if (!isBuyer && !isSeller) continue;
    const role = isBuyer ? 'buyer' : 'seller';
    const counterparty = role === 'buyer' ? seller : buyer;
    const locked = deal.milestones.reduce((sum, milestone) => (
      milestone && !REMINDER_CLOSED_STATES.includes(
        String(milestone.state || '').toUpperCase())
        ? sum + statementWei(milestone.amount_wei, 'amount_wei')
        : sum
    ), 0n);
    const add = (milestone, kind, action, deadline, amountWei,
      hardExpiry = false, overdueAction = null) => {
      const at = reminderCount(deadline, kind);
      if (at <= 0 || at > now + horizon) return;
      if (hardExpiry && now > at) return;
      if (overdueAction && now > at) action = overdueAction;
      const remaining = at - now;
      const remindAt = REMINDER_LEAD_SECONDS
        .map((lead) => at - lead)
        .filter((instant) => instant > 0);
      let nextRemindAt = remindAt.find(
        (instant) => instant > now,
      ) ?? 0;
      if (nextRemindAt === 0 && at > now) nextRemindAt = now;
      rows.push({
        deal_id: deal.deal_id,
        deal_title: reminderText(deal.title, 'title'),
        milestone_index: milestone
          ? (milestone.index === undefined
            ? deal.milestones.indexOf(milestone)
            : reviewCount(milestone.index, 'index'))
          : -1,
        milestone_title: milestone
          ? reminderText(milestone.title, 'title')
          : '',
        kind,
        role,
        actor: checked,
        counterparty,
        action,
        deadline: at,
        seconds_remaining: remaining,
        overdue: now > at,
        urgency: remaining < 0
          ? 'overdue'
          : remaining <= 3600
            ? 'within_1h'
            : remaining <= 86400
              ? 'within_24h'
              : remaining <= 7 * 86400
                ? 'within_7d'
                : 'scheduled',
        remind_at: remindAt,
        next_remind_at: nextRemindAt,
        amount_wei: amountWei.toString(),
        deal_state: reminderText(deal.state, 'state'),
        milestone_state: milestone
          ? reminderText(milestone.state, 'state')
          : '',
      });
    };
    const state = typeof deal.state === 'string'
      ? deal.state.toUpperCase() : '';
    if (state === 'LISTED' && role === 'buyer') {
      add(null, 'listing_expiry', 'cancel_deal',
        deal.listing_deadline, locked);
    }
    // The party who owes the pre-deadline action carries
    // the row from the start; the counterparty joins once
    // the deadline has lapsed (interface 25), when
    // claim_timeout is theirs to make as much as the
    // silent party's. A malformed deadline proves no
    // lapse, so no counterparty row is invented from it;
    // add() still judges the party's own row, as before.
    const lapsed = (deadline) => Number.isSafeInteger(deadline)
      && deadline > 0 && now > deadline;
    if (state === 'PENDING_SELLER_ACCEPT'
      && (role === 'seller'
        || lapsed(deal.accept_deadline
          ?? deal.seller_accept_deadline))) {
      add(null, 'seller_accept_due', 'accept_deal',
        deal.accept_deadline ?? deal.seller_accept_deadline, locked,
        false, 'claim_timeout');
    }
    if (deal.paused === true
      && (role === 'buyer' || lapsed(deal.pause_deadline))) {
      add(null, 'pause_expiry', 'continue_deal',
        deal.pause_deadline, locked, false, 'claim_timeout');
    }
    if (deal.cancel_requested === true
      && deal.seller_assigned === true) {
      // No proposer on file predates either-side proposals,
      // when only the buyer could file.
      const proposer = (typeof deal.cancel_requested_by === 'string'
        && deal.cancel_requested_by
        ? deal.cancel_requested_by : buyer).toLowerCase();
      const active = deal.milestones.find(
        (m) => m && !REMINDER_CLOSED_STATES.includes(
          String(m.state || '').toUpperCase()),
      );
      if (proposer && proposer !== checked && active) {
        add(active, 'cancel_request_expiry', 'approve_cancel',
          deal.cancel_request_expires_at, locked, true);
      }
    }
    for (const milestone of deal.milestones) {
      if (!isPlainObject(milestone)) {
        fail('deal milestones must be milestone views', 'bad_input', {
          param: 'deals',
        });
      }
      const amount = statementWei(milestone.amount_wei, 'amount_wei');
      // Written-review rows name the original amount,
      // partial release included (interface 28).
      const originalAmount = milestone.original_amount_wei
        && milestone.original_amount_wei !== '0'
        ? statementWei(
          milestone.original_amount_wei, 'original_amount_wei',
        )
        : amount;
      const mState = String(milestone.state || '').toUpperCase();
      if (mState === 'OPEN'
        && (role === 'seller'
          || lapsed(milestone.delivery_deadline))) {
        add(milestone, 'delivery_due', 'submit_delivery',
          milestone.delivery_deadline, locked,
          false, 'claim_timeout');
      } else if (mState === 'DELIVERED'
        && (role === 'buyer'
          || lapsed(milestone.review_deadline))) {
        add(milestone, 'review_due', 'accept_delivery',
          milestone.review_deadline, amount,
          false, 'claim_timeout');
      } else if (mState === 'DISPUTED') {
        if (role === 'seller'
          && !(typeof milestone.dispute_response === 'string'
            && milestone.dispute_response)) {
          const judgeDeadline = reminderCount(
            milestone.judge_deadline, 'judge_deadline',
          );
          if (!(judgeDeadline > 0 && now > judgeDeadline)) {
            // Due before adjudication unlocks, but the
            // filing still lands until the judge deadline:
            // once the unlock has passed the row points at
            // that last filing moment instead of standing
            // overdue (interface 26).
            const unlock = reminderCount(
              milestone.judge_next_at, 'judge_next_at',
            );
            add(milestone, 'dispute_response_due',
              'respond_to_dispute',
              now <= unlock ? unlock : judgeDeadline, amount);
          }
        }
        if (role === 'buyer'
          && typeof milestone.dispute_response === 'string'
          && milestone.dispute_response
          && !(typeof milestone.dispute_reply === 'string'
            && milestone.dispute_reply)) {
          // The exchange's last filing is the buyer's, and
          // it closes at the judge deadline (interface
          // 26); past it the reply reverts, so the row
          // drops out and the judge row remains.
          add(milestone, 'dispute_reply_due',
            'reply_to_dispute_response',
            milestone.judge_deadline, amount, true);
        }
        // At the failure cap (contract MAX_JUDGE_FAILURES)
        // adjudication is exhausted and only the fallback
        // claim remains, whatever the clock says. From
        // interface 27 the row then points at when that
        // claim becomes available, not the judge deadline
        // days later: the last failure, when the cap was
        // reached inside this dispute, or judge_next_at,
        // when the cap was spent in an earlier withdrawn
        // dispute and this dispute's evidence period still
        // gates the split.
        const failures = Number.isSafeInteger(
          milestone.judge_failures,
        ) ? milestone.judge_failures : 0;
        let judgeRowDeadline = milestone.judge_deadline;
        if (failures >= 3) {
          const lastFailure = reminderCount(
            milestone.last_judge_failure_at,
            'last_judge_failure_at',
          );
          const disputedAt = reminderCount(
            milestone.disputed_at, 'disputed_at',
          );
          const unlock = reminderCount(
            milestone.judge_next_at, 'judge_next_at',
          );
          if (disputedAt > 0 && lastFailure <= disputedAt
            && unlock > 0) {
            judgeRowDeadline = unlock;
          } else if (lastFailure > 0) {
            judgeRowDeadline = lastFailure;
          }
        }
        add(milestone, 'judge_due',
          failures >= 3 ? 'claim_timeout' : 'judge_delivery',
          judgeRowDeadline, amount,
          false, 'claim_timeout');
      }
      const proposer = (typeof milestone.settlement_proposer
        === 'string' ? milestone.settlement_proposer : '')
        .toLowerCase();
      if (proposer && proposer !== checked
        && !REMINDER_CLOSED_STATES.includes(mState)
        && deal.seller_assigned === true) {
        add(milestone, 'settlement_offer_expiry',
          'accept_settlement', milestone.settlement_expires_at,
          amount, true);
      }
      if (role === 'buyer' && deal.seller_assigned === true
        && milestoneResultRecorded(milestone)
        && !(typeof milestone.review_text === 'string'
          && milestone.review_text)
        && reminderCount(milestone.closed_at, 'closed_at') > 0) {
        add(milestone, 'review_write_due', 'leave_review',
          milestone.closed_at + REVIEW_WINDOW_SECONDS,
          originalAmount, true);
      }
      if (role === 'seller' && deal.seller_assigned === true
        && typeof milestone.review_text === 'string'
        && milestone.review_text
        && !(typeof milestone.review_reply_text === 'string'
          && milestone.review_reply_text)
        && reminderCount(milestone.review_at, 'review_at') > 0) {
        add(milestone, 'review_reply_due', 'reply_to_review',
          milestone.review_at + REVIEW_WINDOW_SECONDS,
          originalAmount, true);
      }
    }
  }
  rows.sort((a, b) => (a.deadline - b.deadline)
    || (a.deal_id - b.deal_id)
    || (a.milestone_index - b.milestone_index)
    || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  return {
    address: checked,
    now,
    horizon_seconds: horizon,
    total: rows.length,
    offset,
    limit,
    reminders: rows.slice(offset, offset + limit),
  };
}

// Reminder schedule -> iCalendar text: one VEVENT per
// deadline with a VALARM at each lead instant, ready to
// write to a .ics file a calendar app imports. Text is
// escaped per RFC 5545 and lines fold at 75 octets, so a
// counterparty-written title can neither break the file
// nor inject a second event.

// Bulk deal actions (interface 14): the housekeeping
// actions batch_deal_actions settles in one transaction.
export const BATCH_ACTIONS = Object.freeze([
  'cancel', 'expire', 'accept_delivery',
]);

// Counts/deadlines and wei amounts as written, or the
// zero that reads as "none stands": Number()/BigInt()
// alone coerced far more -- true as 1, ["10"] as 10,
// "0x10" as 16 -- so a malformed deal row could name a
// deadline, a delivery version or a refundable amount
// the contract never wrote, and the batch bar offered
// (and chunked) an action on those invented terms. The
// deal view carries counts as numbers and wei as decimal
// strings; those are the spellings judged here, the same
// rule bidWei and the saved-search bounds already hold.
function batchCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function batchWei(value) {
  if (typeof value === 'bigint') {
    return value > 0n && value <= LIMITS.maxWei ? value : 0n;
  }
  if (Number.isSafeInteger(value) && value > 0) {
    return BigInt(value);
  }
  if (typeof value === 'string' && value.trim().length <= 78
    && /^\d+$/.test(value.trim())) {
    const parsed = BigInt(value.trim());
    return parsed > 0n && parsed <= LIMITS.maxWei ? parsed : 0n;
  }
  return 0n;
}

// One party's deals grouped by the bulk action each is
// eligible for right now, with ready-made chunks of at
// most LIMITS.maxBatchItems: chunk.items feeds
// planWrite('batchDealActions', { action, items }) and
// chunk.items_json is the exact contract argument.
// Eligibility mirrors the contract (see the backend's
// batch-actions derivation for the same rules): cancel is
// the buyer's alone inside its window, expire is a lapsed
// listing / seller-accept / pause deadline on a deal the
// address is party to, accept_delivery is a delivered
// milestone inside its review window or a disputed one
// inside its judge window, named at its current delivery
// version. options: { nowSeconds, action }.
export function buildBatchActions(deals, address, options = {}) {
  const checked = checkAddress(address, 'address', { allowZero: true })
    .toLowerCase();
  checkFields(options ?? {}, ['nowSeconds', 'action'],
    'buildBatchActions options');
  const now = batchCount(options?.nowSeconds)
    || Math.floor(Date.now() / 1000);
  const wanted = options?.action === undefined
    ? BATCH_ACTIONS
    : BATCH_ACTIONS.filter((a) => a === options.action);
  if (options?.action !== undefined && !wanted.length) {
    fail('action must be one of cancel, expire, accept_delivery',
      'bad_input', { param: 'action' });
  }
  if (!Array.isArray(deals)) {
    fail('deals must be an array of deal views', 'bad_input', {
      param: 'deals',
    });
  }
  const found = { cancel: [], expire: [], accept_delivery: [] };
  const seenDealIds = new Set();
  for (const deal of deals) {
    if (!isPlainObject(deal) || !Array.isArray(deal.milestones)) {
      fail('deals entries must be deal views with milestones',
        'bad_input', { param: 'deals' });
    }
    const dealId = deal.deal_id;
    if (!Number.isSafeInteger(dealId) || dealId < 0) continue;
    // One item per deal id: a repeated page otherwise
    // chunks the same deal twice, and the chunk builder
    // then refuses the whole grouping as a duplicate plan
    // instead of offering the action once.
    if (seenDealIds.has(dealId)) continue;
    seenDealIds.add(dealId);
    const buyer = typeof deal.buyer === 'string'
      ? deal.buyer.toLowerCase() : '';
    const seller = typeof deal.seller === 'string'
      ? deal.seller.toLowerCase() : '';
    const isBuyer = buyer === checked;
    const isParty = isBuyer
      || (deal.seller_assigned === true && seller === checked);
    if (!isParty) continue;
    const milestones = deal.milestones;
    const state = typeof deal.state === 'string'
      ? deal.state.toUpperCase() : '';
    const mState = (m) => String(m?.state || '').toUpperCase();
    const waiting = milestones.some(
      (m) => ['DELIVERED', 'DISPUTED'].includes(mState(m)));
    const refundable = milestones
      .filter((m) => ['OPEN', 'PENDING'].includes(mState(m)))
      .reduce((sum, m) => sum + batchWei(m.amount_wei), 0n);
    const base = {
      deal_id: dealId,
      deal_title: typeof deal.title === 'string' ? deal.title : '',
      state: typeof deal.state === 'string' ? deal.state : '',
    };
    if (isBuyer && wanted.includes('cancel') && !waiting) {
      let eligible = false;
      if (deal.seller_assigned !== true) {
        eligible = state === 'LISTED';
      } else if (deal.seller_accepted !== true) {
        eligible = state === 'PENDING_SELLER_ACCEPT';
      } else if (deal.paused !== true) {
        const active = milestones.find((m) => mState(m) === 'OPEN');
        if (active && batchCount(active.delivery_version) === 0) {
          const anchor = batchCount(active.first_activated_at)
            || batchCount(active.activated_at);
          const windowSeconds = batchCount(
            deal.delivery_window_seconds ?? deal.delivery_window);
          eligible = anchor > 0 && windowSeconds > 0
            && now <= anchor + Math.floor(windowSeconds / 2);
        }
      }
      if (eligible) {
        found.cancel.push({
          ...base, amount_wei: refundable.toString(),
        });
      }
    }
    if (wanted.includes('expire') && !waiting) {
      let kind = null;
      if (deal.seller_assigned !== true && state === 'LISTED'
        && batchCount(deal.listing_deadline) > 0
        && now > batchCount(deal.listing_deadline)) {
        kind = 'listing_expired';
      } else if (deal.seller_assigned === true
        && deal.seller_accepted !== true
        && state === 'PENDING_SELLER_ACCEPT'
        && now > batchCount(deal.accept_deadline)) {
        kind = 'seller_accept_expired';
      } else if (deal.paused === true && state === 'PAUSED'
        && now > batchCount(deal.pause_deadline)) {
        kind = 'pause_expired';
      }
      if (kind) {
        found.expire.push({
          ...base, kind, amount_wei: refundable.toString(),
        });
      }
    }
    if (isBuyer && wanted.includes('accept_delivery')) {
      for (let i = 0; i < milestones.length; i += 1) {
        const m = milestones[i];
        const ms = mState(m);
        if (ms !== 'DELIVERED' && ms !== 'DISPUTED') continue;
        const deadline = ms === 'DISPUTED'
          ? batchCount(m.judge_deadline)
          : batchCount(m.review_deadline);
        if (deadline > 0 && now <= deadline) {
          found.accept_delivery.push({
            ...base,
            milestone_index: Number.isSafeInteger(m.index)
              && m.index >= 0 ? m.index : i,
            milestone_state: ms,
            expected_delivery_version:
              batchCount(m.delivery_version),
            amount_wei: batchWei(m.amount_wei).toString(),
          });
        }
        break;
      }
    }
  }
  const groups = wanted.map((action) => {
    const items = found[action]
      .sort((a, b) => a.deal_id - b.deal_id);
    const chunks = [];
    for (let i = 0; i < items.length; i += LIMITS.maxBatchItems) {
      const slice = items.slice(i, i + LIMITS.maxBatchItems);
      const planItems = slice.map((item) => (
        action === 'accept_delivery'
          ? {
            dealId: item.deal_id,
            milestoneIndex: item.milestone_index,
            expectedDeliveryVersion:
              item.expected_delivery_version,
          }
          : { dealId: item.deal_id }
      ));
      chunks.push({
        count: slice.length,
        total_amount_wei: slice.reduce(
          (sum, item) => sum + BigInt(item.amount_wei), 0n,
        ).toString(),
        items: planItems,
        items_json: JSON.stringify(
          normalizeBatchItems(action, planItems)),
      });
    }
    return {
      action,
      total: items.length,
      total_amount_wei: items.reduce(
        (sum, item) => sum + BigInt(item.amount_wei), 0n,
      ).toString(),
      items,
      chunks,
    };
  });
  return {
    address: checked,
    max_batch_items: LIMITS.maxBatchItems,
    groups,
  };
}

// Validate one batch's items and return them in the
// contract's canonical shape ({deal_id} plus, for
// accept_delivery, milestone_index and
// expected_delivery_version). Plan input spells fields
// camelCase (dealId ...); the snake_case contract
// spelling is accepted too so a backend chunk's
// items_json parses back through the same check, but one
// item carrying both spellings of a field is refused --
// which value the signer meant must never be a guess.
// Duplicates refuse here rather than reporting per item:
// a plan the caller built twice is a caller bug, and the
// contract's per-item duplicate reason is for races, not
// for signing a known-dead item.
function normalizeBatchItems(action, items) {
  if (!BATCH_ACTIONS.includes(action)) {
    fail('action must be one of cancel, expire, accept_delivery',
      'bad_input', { param: 'action' });
  }
  if (!Array.isArray(items) || !items.length) {
    fail('items must be a non-empty array', 'bad_input', {
      param: 'items',
    });
  }
  if (items.length > LIMITS.maxBatchItems) {
    fail(
      `a batch holds at most ${LIMITS.maxBatchItems} deals; `
        + 'chunk the queue (buildBatchActions chunks for you)',
      'bad_input', { param: 'items' },
    );
  }
  const fields = action === 'accept_delivery'
    ? [['deal_id', 'dealId'],
      ['milestone_index', 'milestoneIndex'],
      ['expected_delivery_version', 'expectedDeliveryVersion']]
    : [['deal_id', 'dealId']];
  const seen = new Set();
  return items.map((item, index) => {
    if (!isPlainObject(item)) {
      fail(`items[${index}] must be an object`, 'bad_input', {
        param: 'items',
      });
    }
    const allowed = new Set(fields.flat());
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) {
        fail(`items[${index}] has unknown field ${echoName(key)}`,
          'bad_input', { param: 'items' });
      }
    }
    const out = {};
    for (const [snake, camel] of fields) {
      const hasSnake = item[snake] !== undefined;
      const hasCamel = item[camel] !== undefined;
      if (hasSnake && hasCamel) {
        fail(`items[${index}] carries both ${snake} and ${camel}`,
          'bad_input', { param: 'items' });
      }
      if (!hasSnake && !hasCamel) {
        fail(`items[${index}] is missing ${camel}`, 'bad_input', {
          param: 'items',
        });
      }
      const value = hasSnake ? item[snake] : item[camel];
      if (!Number.isSafeInteger(value) || value < 0) {
        fail(`items[${index}].${camel} must be a non-negative `
          + 'integer', 'bad_input', { param: 'items' });
      }
      out[snake] = value;
    }
    if (seen.has(out.deal_id)) {
      fail(`items lists deal ${out.deal_id} twice`, 'bad_input', {
        param: 'items',
      });
    }
    seen.add(out.deal_id);
    return out;
  });
}

export function remindersToIcs(schedule, options = {}) {
  checkFields(options ?? {}, ['nowSeconds'], 'remindersToIcs options');
  if (!isPlainObject(schedule) || !Array.isArray(schedule.reminders)) {
    fail('schedule must be a reminder schedule with reminders',
      'bad_input', { param: 'schedule' });
  }
  const now = options?.nowSeconds ?? schedule.now
    ?? Math.floor(Date.now() / 1000);
  if (!isDateSeconds(now) || now <= 0 || now > MAX_ISO_SECONDS) {
    fail('nowSeconds must be a unix-second timestamp', 'bad_input', {
      param: 'nowSeconds',
    });
  }
  const escape = (text) => String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    // Other C0/C1 controls are not valid iCalendar text; a
    // title carrying one must not smuggle raw bytes into the
    // calendar a party imports.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ');
  const stamp = (seconds) => new Date(seconds * 1000).toISOString()
    .replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const fold = (line) => {
    const bytes = new TextEncoder().encode(line);
    if (bytes.length <= 75) return line;
    const parts = [];
    let start = 0;
    let budget = 75;
    while (start < bytes.length) {
      let end = Math.min(start + budget, bytes.length);
      while (end > start && end < bytes.length
        && (bytes[end] & 0xc0) === 0x80) {
        end -= 1;
      }
      parts.push(new TextDecoder().decode(bytes.subarray(start, end)));
      start = end;
      budget = 74;
    }
    return parts.join('\r\n ');
  };
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Agent Escrow//Deadline Reminders//EN',
    'CALSCALE:GREGORIAN',
  ];
  for (const row of schedule.reminders) {
    // The UID fields are interpolated unescaped, so they are
    // judged as strictly as the deadline: a crafted deal_id
    // carrying CRLF would otherwise inject a second VEVENT
    // into the imported calendar.
    if (!isPlainObject(row)
      || !Number.isSafeInteger(row.deal_id) || row.deal_id < 0
      || !Number.isSafeInteger(row.milestone_index)
      || row.milestone_index < -1
      || !isDateSeconds(row.deadline) || row.deadline <= 0
      || row.deadline > MAX_ISO_SECONDS
      || !REMINDER_KINDS.includes(row.kind)) {
      fail('schedule reminders must be reminder rows', 'bad_input', {
        param: 'schedule',
      });
    }
    const title = row.deal_title || `Deal #${row.deal_id}`;
    const summary = `${row.kind.replace(/_/g, ' ')}: ${title}`;
    const description = [
      `Deal #${row.deal_id}`
        + (row.milestone_index >= 0
          ? ` milestone ${row.milestone_index + 1}` : ''),
      `Action: ${row.action}`,
      `Role: ${row.role}`,
      `Amount at stake (wei): ${row.amount_wei}`,
    ].join('\n');
    lines.push(
      'BEGIN:VEVENT',
      `UID:agent-escrow-${row.deal_id}-${row.milestone_index}`
        + `-${row.kind}-${row.deadline}@agent-escrow`,
      `DTSTAMP:${stamp(now)}`,
      `DTSTART:${stamp(row.deadline)}`,
      `DTEND:${stamp(row.deadline)}`,
      `SUMMARY:${escape(summary)}`,
      `DESCRIPTION:${escape(description)}`,
    );
    for (const trigger of ['-P7D', '-P1D', '-PT1H']) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `TRIGGER:${trigger}`,
        `DESCRIPTION:${escape(summary)}`,
        'END:VALARM',
      );
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

// ---- delivery version history ------------------------------------
//
// Every landed submission of one milestone, oldest first --
// the rows the contract's get_delivery_history (interface 9)
// returns. Replacing a snapshot moves what adjudication
// reads, never this record, so what was delivered at each
// version, and when, stays provable after the snapshot moves.
// Origins and hashes only: a full signed URL or an excerpt
// never rides this surface.

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function historyOrigin(value, field) {
  if (typeof value !== 'string') {
    fail(`deal milestone "${field}" is not text`, 'bad_input', {
      param: 'deal',
    });
  }
  if (value === '') return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(`deal milestone "${field}" is not a URL origin`, 'bad_input', {
      param: 'deal',
    });
  }
  // Origin only, exactly as the contract records it: a value
  // carrying a path, query or fragment is not a history entry
  // any deployment produced, and handing it on would leak
  // the signed link the redaction exists to keep back.
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    || parsed.origin !== value) {
    fail(`deal milestone "${field}" is not a URL origin`, 'bad_input', {
      param: 'deal',
    });
  }
  return value;
}

function historyHash(value, field) {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    fail(
      `deal milestone "${field}" is not a SHA-256 hash`,
      'bad_input',
      { param: 'deal' },
    );
  }
  return value;
}

function historyEntry(entry) {
  if (!isPlainObject(entry)) {
    fail('delivery history entries must be objects', 'bad_input', {
      param: 'deal',
    });
  }
  for (const field of ['resubmission', 'same_evidence']) {
    if (typeof entry[field] !== 'boolean') {
      fail(
        `deal milestone "${field}" is not a boolean`,
        'bad_input',
        { param: 'deal' },
      );
    }
  }
  if (typeof entry.delivery_note !== 'string') {
    fail(
      'deal milestone "delivery_note" is not text',
      'bad_input',
      { param: 'deal' },
    );
  }
  if (!Array.isArray(entry.evidence_pages)
    || !Array.isArray(entry.delivery_files)) {
    fail(
      'delivery history entry evidence is not a list',
      'bad_input',
      { param: 'deal' },
    );
  }
  return {
    version: reviewCount(entry.version, 'version'),
    submitted_at: reviewCount(entry.submitted_at, 'submitted_at'),
    round: reviewCount(entry.round, 'round'),
    resubmission: entry.resubmission,
    same_evidence: entry.same_evidence,
    delivery_url_origin: historyOrigin(
      entry.delivery_url_origin, 'delivery_url_origin',
    ),
    delivery_note: entry.delivery_note,
    evidence_hash: historyHash(entry.evidence_hash, 'evidence_hash'),
    evidence_pages: entry.evidence_pages.map((page) => {
      if (!isPlainObject(page)) {
        fail(
          'delivery history evidence pages must be objects',
          'bad_input',
          { param: 'deal' },
        );
      }
      return {
        url_origin: historyOrigin(page.url_origin, 'url_origin'),
        evidence_hash: historyHash(page.evidence_hash, 'evidence_hash'),
      };
    }),
    delivery_files: entry.delivery_files.map((file) => {
      if (!isPlainObject(file) || typeof file.name !== 'string') {
        fail(
          'delivery history files must be name/hash objects',
          'bad_input',
          { param: 'deal' },
        );
      }
      return {
        name: file.name,
        sha256: historyHash(file.sha256, 'sha256'),
      };
    }),
  };
}

function originOfUrl(value) {
  if (typeof value !== 'string' || value === '') return '';
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
      ? parsed.origin
      : '';
  } catch {
    return '';
  }
}

// Build one milestone's delivery version history from a deal
// view (the shape deal() returns), oldest first. Pure: no
// network, so it also serves deployments that predate
// get_delivery_history -- their milestones carry no history
// field, so only the standing version can be named there,
// flagged current_only with complete: false rather than
// dressing the one visible snapshot up as the whole record.
export function buildDeliveryHistory(deal, milestoneIndex = 0) {
  if (!isPlainObject(deal) || !Array.isArray(deal.milestones)) {
    fail('deal must be a deal view with milestones', 'bad_input', {
      param: 'deal',
    });
  }
  if (!Number.isSafeInteger(milestoneIndex) || milestoneIndex < 0) {
    fail(
      'milestoneIndex must be a non-negative integer',
      'bad_input',
      { param: 'milestoneIndex' },
    );
  }
  const milestone = deal.milestones[milestoneIndex];
  if (!isPlainObject(milestone)) {
    fail(
      `deal has no milestone ${milestoneIndex}`,
      'bad_input',
      { param: 'milestoneIndex' },
    );
  }
  const deliveryVersion = reviewCount(
    milestone.delivery_version, 'delivery_version',
  );
  const base = {
    deal_id: deal.deal_id,
    milestone_index: milestoneIndex,
    delivery_version: deliveryVersion,
  };
  const recorded = milestone.delivery_history;
  if (recorded !== undefined && !Array.isArray(recorded)) {
    fail(
      'deal milestone "delivery_history" is not a list',
      'bad_input',
      { param: 'deal' },
    );
  }
  if (Array.isArray(recorded) && recorded.length > 0) {
    const versions = recorded.map(historyEntry);
    // Complete only when the record names every counted
    // submission in order; anything else is served as it
    // stands, flagged incomplete.
    const complete = versions.length === deliveryVersion
      && versions.every(
        (entry, position) => entry.version === position + 1,
      );
    return { ...base, total: versions.length, complete, versions };
  }
  if (deliveryVersion === 0) {
    return { ...base, total: 0, complete: true, versions: [] };
  }
  const items = Array.isArray(milestone.evidence_items)
    ? milestone.evidence_items
    : [];
  const pages = items
    .filter((item) => isPlainObject(item))
    .map((item) => ({
      url_origin: originOfUrl(item.url),
      evidence_hash: typeof item.evidence_hash === 'string'
        ? item.evidence_hash
        : '',
    }));
  if (pages.length === 0 && milestone.evidence_hash) {
    pages.push({
      url_origin: originOfUrl(milestone.delivery_url),
      evidence_hash: milestone.evidence_hash,
    });
  }
  return {
    ...base,
    total: 1,
    complete: false,
    versions: [{
      version: deliveryVersion,
      submitted_at: reviewCount(milestone.delivered_at, 'delivered_at'),
      round: reviewCount(milestone.revision_count, 'revision_count') + 1,
      resubmission: reviewCount(
        milestone.resubmit_count, 'resubmit_count',
      ) > 0,
      same_evidence: false,
      delivery_url_origin: originOfUrl(milestone.delivery_url),
      delivery_note: typeof milestone.delivery_note === 'string'
        ? milestone.delivery_note
        : '',
      evidence_hash: typeof milestone.evidence_hash === 'string'
        ? milestone.evidence_hash
        : '',
      evidence_pages: pages,
      delivery_files: Array.isArray(milestone.delivery_files)
        ? milestone.delivery_files
        : [],
      current_only: true,
    }],
  };
}

// Turn a template into a create input for planWrite / the
// create* methods: { method, input }, where method is
// 'createDeal' | 'createMilestoneDeal' | 'createOpenDeal'.
// The default mode rehires the assigned seller when there is
// one and re-posts open otherwise; options.mode forces
// 'assigned' or 'open', and options.seller overrides the
// named seller (required when the template has none, e.g.
// re-posting an unclaimed listing as a named deal). Nothing
// is planned or sent here -- the caller reviews the input,
// edits what changed, and only then signs, exactly like a
// hand-written create.
export function templateCreateInput(template, options = {}) {
  checkFields(options ?? {}, ['mode', 'seller'], 'templateCreateInput options');
  if (!isPlainObject(template)
    || !Array.isArray(template.milestones)
    || template.milestones.length === 0) {
    fail('template must be a deal template with milestones', 'bad_input', {
      param: 'template',
    });
  }
  const mode = options?.mode
    ?? (template.seller_assigned ? 'assigned' : 'open');
  if (!['assigned', 'open'].includes(mode)) {
    fail('mode must be assigned or open', 'bad_input', { param: 'mode' });
  }
  const milestones = template.milestones.map((milestone) => ({
    title: milestone.title || '',
    criteria: milestone.criteria || '',
    amountWei: templateWei(milestone.amount_wei, 'amount_wei')
      .toString(),
  }));
  const total = milestones.reduce(
    (sum, milestone) => sum + BigInt(milestone.amountWei), 0n,
  );
  if (template.total_amount_wei !== undefined
    && templateWei(template.total_amount_wei, 'total_amount_wei') !== total) {
    fail(
      'template milestone amounts do not add up to total_amount_wei',
      'bad_input',
      { param: 'template' },
    );
  }
  const base = {
    title: template.title || '',
    criteria: template.criteria || '',
    amountWei: total.toString(),
  };
  if (template.delivery_window_seconds) {
    base.deliveryWindow = template.delivery_window_seconds;
  }
  if (template.review_window_seconds) {
    base.reviewWindow = template.review_window_seconds;
  }
  if (mode === 'open') {
    const input = { ...base, milestones };
    // A source that listed at a budget range re-posts as
    // one: fund the top again, rescale the milestone split
    // from the agreed price back up to it in proportion
    // (last milestone takes the rounding remainder, the
    // contract's own scaling), and carry the range bottom.
    // A range whose top the agreed price already reached
    // still re-posts as a range -- the next buyer may get
    // bids below it again.
    const budgetMin = template.budget_min_wei === undefined
      ? 0n
      : templateWei(template.budget_min_wei, 'budget_min_wei');
    const budgetMax = template.budget_max_wei === undefined
      ? 0n
      : templateWei(template.budget_max_wei, 'budget_max_wei');
    if (budgetMin > 0n) {
      if (budgetMax <= budgetMin || total <= 0n) {
        fail(
          'template budget range is malformed',
          'bad_input',
          { param: 'template' },
        );
      }
      let running = 0n;
      input.milestones = milestones.map((milestone, index) => {
        const amount = index === milestones.length - 1
          ? budgetMax - running
          : (BigInt(milestone.amountWei) * budgetMax) / total;
        running += amount;
        return { ...milestone, amountWei: amount.toString() };
      });
      input.amountWei = budgetMax.toString();
      input.budgetMinWei = budgetMin.toString();
    }
    if (template.listing_window_seconds) {
      input.listingWindow = template.listing_window_seconds;
    }
    const requirements = {
      minCompleted: template.min_completed || 0,
      minWeightedAvg: template.min_weighted_avg || 0,
      minDistinctBuyers: template.min_distinct_buyers || 0,
      minSuccessfulScoredAmountWei:
        template.min_successful_scored_amount_wei || '0',
    };
    if (requirements.minCompleted > 0
      || requirements.minWeightedAvg > 0
      || requirements.minDistinctBuyers > 0
      || BigInt(requirements.minSuccessfulScoredAmountWei) > 0n) {
      input.requirements = requirements;
    }
    return { method: 'createOpenDeal', input };
  }
  const seller = options?.seller ?? template.seller;
  if (!seller || String(seller).toLowerCase() === ZERO_ADDRESS) {
    fail(
      'template has no assigned seller; pass options.seller '
        + 'or mode: "open"',
      'bad_input',
      { param: 'seller' },
    );
  }
  const input = { seller, ...base };
  // A single milestone that merely restates the deal is the
  // single-payment form; a milestone with its own title or
  // criteria is a milestone deal and keeps its split.
  if (milestones.length === 1
    && milestones[0].title === base.title
    && milestones[0].criteria === base.criteria) {
    return { method: 'createDeal', input };
  }
  return { method: 'createMilestoneDeal', input: { ...input, milestones } };
}

// Accept seconds as a number/bigint, or a duration string such as
// "7d", "72h", "90m", "3600s" (a bare numeric string is seconds).
export function parseDuration(value, field = 'window') {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      fail(`${field} is out of range`, 'bad_window');
    }
    return Number(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(`${field} must be a whole number of seconds`, 'bad_window');
    }
    return value;
  }
  if (typeof value !== 'string') {
    fail(`${field} must be seconds or a duration like 7d, 72h, 90m`, 'bad_window');
  }
  const text = value.trim().toLowerCase();
  const match = /^(\d+)(s|m|h|d)?$/.exec(text);
  if (!match) {
    fail(`${field} must be seconds or a duration like 7d, 72h, 90m`, 'bad_window');
  }
  const multiplier = { s: 1, m: 60, h: 3600, d: 86400 }[match[2] || 's'];
  // Bounded before conversion, like the other numeric
  // inputs: past 16 significant digits the value is beyond
  // the safe-integer range whatever the unit.
  const digits = match[1].replace(/^0+/, '') || '0';
  if (digits.length > 16) fail(`${field} is out of range`, 'bad_window');
  const seconds = Number(digits) * multiplier;
  if (!Number.isSafeInteger(seconds)) fail(`${field} is out of range`, 'bad_window');
  return seconds;
}

function checkWindow(value, field, [min, max]) {
  const seconds = parseDuration(value, field);
  if (seconds < min || seconds > max) {
    fail(`${field} must be between ${min} and ${max} seconds`, 'bad_window');
  }
  return seconds;
}

// The return instant for set_seller_availability: unix
// seconds (number, bigint, or the canonical digit string
// the CLI's --until carries) or an ISO date-time string,
// judged against the planning clock the way the contract
// judges it against the transaction clock -- at least an
// hour out, at most 90 days. A date-only string reads as
// UTC midnight. A date-time must name its offset (Z or
// +/-HH:MM): Date.parse read a zone-less spelling in the
// caller's local timezone -- the same instant naming a
// different return hour on every machine -- honoured
// informal spellings ("12/31/2026", an HTTP-date) whose
// field order is a locale guess, and rolled an impossible
// calendar date (Feb 31) into March instead of refusing
// it, so the spelling is judged here, strictly, like the
// Retry-After HTTP-dates.
function parseAvailabilityInstant(text) {
  if (/^(0|[1-9]\d*)$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : NaN;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?([Zz]|[+-]\d{2}:\d{2}))?$/.exec(text);
  if (!match) return NaN;
  const [, year, month, day, hour = '0', minute = '0',
    second = '0', zone] = match;
  const [y, mo, d, h, mi, s] = [year, month, day, hour, minute,
    second].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31
    || h > 23 || mi > 59 || s > 59) return NaN;
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, s);
  const roundTrip = new Date(utcMs);
  if (roundTrip.getUTCFullYear() !== y
    || roundTrip.getUTCMonth() !== mo - 1
    || roundTrip.getUTCDate() !== d) return NaN;
  let offsetMs = 0;
  if (zone && zone.toUpperCase() !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59
      || (offsetHour === 14 && offsetMinute !== 0)) return NaN;
    offsetMs = (zone[0] === '-' ? -1 : 1)
      * (offsetHour * 60 + offsetMinute) * 60000;
  }
  // A fraction of a second never moves the whole-second
  // instant the contract stores.
  return Math.floor((utcMs - offsetMs) / 1000);
}

function checkAvailabilityUntil(value, now) {
  let until;
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      fail('unavailableUntil is out of range', 'bad_window', {
        param: 'unavailableUntil',
      });
    }
    until = Number(value);
  } else if (typeof value === 'number') {
    until = value;
  } else if (typeof value === 'string' && value.trim()) {
    until = parseAvailabilityInstant(value.trim());
  } else {
    until = NaN;
  }
  if (!Number.isSafeInteger(until)) {
    fail(
      'unavailableUntil must be unix seconds or an ISO '
        + 'date-time',
      'bad_window',
      { param: 'unavailableUntil' },
    );
  }
  const [min, max] = LIMITS.availabilityWindow;
  if (until - now < min || until - now > max) {
    fail(
      `unavailableUntil must be between ${min} and ${max} `
        + 'seconds from now',
      'bad_window',
      { param: 'unavailableUntil' },
    );
  }
  return until;
}

// The contract refuses text made only of whitespace and format
// controls: invisible criteria, notes and file names are not
// criteria, notes or names. Optional text in that form stores
// as empty instead.
function hasSubstantiveText(text) {
  return /[^\s\p{Cf}\p{Cc}]/u.test(text);
}

// Mirror of the contract's _REJECTED_FORMAT_CONTROLS: bidi
// embeddings/overrides/isolates and marks (U+202A-U+202E,
// U+2066-U+2069, U+061C, U+200E/U+200F) can visually reorder
// stored text so it reads as something it is not; zero-width
// space, word joiner, invisible operators, soft hyphen, BOM,
// tag characters and invisible fillers can split words or
// smuggle hidden text; C0/C1 controls (tab and newline
// excepted) have no place in deal text either. U+200D ZERO
// WIDTH JOINER and U+200C ZERO WIDTH NON-JOINER are deliberately
// allowed -- emoji sequences and Persian/Arabic-script and
// Indic orthography need them, and they cannot reorder
// surrounding text. Variation selectors stay for the same
// reason.
const REJECTED_FORMAT_SINGLES = new Set([
  0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e,
  0x200b, 0x200e, 0x200f, 0x2028, 0x2029, 0x2800, 0x3164, 0xffa0,
  0xfffc, 0xfeff, 0xe0001,
]);

function isRejectedFormatControl(code) {
  return REJECTED_FORMAT_SINGLES.has(code)
    || (code < 0x20 && code !== 0x09 && code !== 0x0a) // C0, tab/LF excepted
    || (code >= 0x7f && code < 0xa0) // DEL + C1
    || (code >= 0x202a && code <= 0x202e) // bidi embeddings/override
    || (code >= 0x2060 && code <= 0x2064) // word joiner, invisible operators
    || (code >= 0x2066 && code <= 0x206f) // bidi isolates, deprecated formats
    || (code >= 0xe0020 && code < 0xe0080); // tag characters
}

function rejectFormatControls(text, field, code = 'bad_text') {
  for (const char of text) {
    if (isRejectedFormatControl(char.codePointAt(0))) {
      fail(
        `${field} must not contain bidirectional or format ` +
          'control characters',
        code,
      );
    }
  }
}

// Trim exactly what the contract's strip() trims (Python
// whitespace), no more: String.prototype.trim also removes
// U+FEFF, which the contract keeps and then rejects as a format
// control, so trimming with it would silently accept a
// BOM-prefixed title or URL the contract refuses.
const CONTRACT_WHITESPACE =
  /^[\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

function checkText(value, field, maxChars, { required = true } = {}) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string') {
    fail(`${field} is required and must be text`, 'bad_text');
  }
  // Normalize line endings first, as the contract does: a
  // criteria list pasted from a Windows editor is not a
  // format-control attack. Every other rejected control is
  // refused outright rather than silently rewritten, so what a
  // party signs is what every reader sees.
  // Party text is canonical Unicode (NFC, interface 30),
  // as the contract stores it: a composed and a decomposed
  // spelling of one word are one text, so the plan signs
  // the spelling every reader and duplicate check sees.
  // (Delivery URLs never pass through here; their path
  // spelling names the fetched resource.)
  const text = value
    .replace(/\r\n|\r/g, '\n')
    .replace(CONTRACT_WHITESPACE, '')
    .normalize('NFC');
  // Length first, on the UTF-16 length: past twice the cap
  // the code-point count is over the cap whatever the text
  // holds, and refusing there keeps a megabyte paste from
  // being scanned character by character (and spread into
  // an array) only to be rejected at the end.
  if (text.length > maxChars * 2) {
    fail(`${field} must be at most ${maxChars} characters`, 'bad_text');
  }
  if (!hasSubstantiveText(text)) {
    if (required) fail(`${field} is required`, 'bad_text');
    // An invisible-only optional note is no note; it stores
    // as empty instead of invisible characters.
    return '';
  }
  rejectFormatControls(text, field);
  if ([...text].length > maxChars) {
    fail(`${field} must be at most ${maxChars} characters`, 'bad_text');
  }
  return text;
}

function checkId(value, field = 'dealId') {
  const id = checkUint(value, field, 'bad_id');
  // Ids, versions and nonces are uint256 contract arguments:
  // past the maximum the call cannot even be encoded, so it
  // is refused while planning (like amounts and page offsets)
  // instead of failing inside the signing/RPC layer.
  if (id > LIMITS.maxWei) {
    fail(`${field} exceeds the uint256 maximum`, 'bad_id');
  }
  return id;
}

function checkIndex(value, field = 'milestoneIndex') {
  const index = checkId(value, field);
  if (index > 999n) fail(`${field} is out of range`, 'bad_id');
  return index;
}

// Optional milestone index: absent means the first milestone,
// but an explicit null / empty / malformed value is an error.
function optionalIndex(value) {
  return value === undefined ? 0n : checkIndex(value);
}

function checkPercent(value, field = 'sellerPercent') {
  const percent = checkUint(value, field, 'bad_percent');
  if (percent > 100n) {
    fail(`${field} must be an integer between 0 and 100`, 'bad_percent');
  }
  return percent;
}

// release_partial pays the undisputed portion only: 0 would
// release nothing and 100 is accept_delivery, so the contract
// bounds the share to 1-99. Refusing both ends here keeps a
// caller who meant "accept in full" (or "release nothing")
// from signing a call that can only revert.
function checkPartialReleasePercent(value, field = 'sellerPercent') {
  const percent = checkUint(value, field, 'bad_percent');
  if (percent < 1n || percent > 99n) {
    fail(
      `${field} must be an integer between 1 and 99 for a partial ` +
        'release; acceptDelivery releases in full',
      'bad_percent',
    );
  }
  return percent;
}

// Requirement floors: absent (undefined) disables that part of
// the floor; anything present must be a real count.
function checkCount(value, field, max = LIMITS.maxRequirementCount) {
  if (value === undefined) return 0n;
  const count = checkUint(value, field, 'bad_count');
  if (count > BigInt(max)) {
    fail(`${field} must be an integer between 0 and ${max}`, 'bad_count');
  }
  return count;
}

function checkWei(value, field) {
  const wei = checkUint(value, field, 'bad_amount');
  if (wei > LIMITS.maxWei) {
    fail(`${field} exceeds the uint256 maximum wei amount`, 'bad_amount');
  }
  return wei;
}

// Exactly one amount spelling may be given. Returns the wei
// value, or undefined when no amount field is present at all
// (the caller decides whether that is allowed).
function resolveAmountWei(input, what) {
  const given = ['amountWei', 'amountGen', 'amount']
    .filter((key) => Object.hasOwn(input, key) && input[key] !== undefined);
  if (given.length > 1) {
    fail(
      `${what} takes only one of amountWei / amountGen / amount, ` +
        `got ${given.join(' + ')}`,
      'bad_amount',
      { param: given[1] },
    );
  }
  if (given.length === 0) return undefined;
  if (given[0] === 'amountWei') return checkWei(input.amountWei, 'amountWei');
  return genToWei(input[given[0]], given[0]);
}

const MILESTONE_FIELDS = ['title', 'criteria', 'amountWei', 'amountGen', 'amount'];

// With { allowEmpty: true } (open deals only, mirroring the
// contract's allow_empty path) an absent / empty-string / empty
// array milestones value means a single payment of totalWei
// under the deal title and criteria; the caller then sends an
// empty milestones_json and the contract synthesizes the one
// milestone. totalWei is required in that case.
export function normalizeMilestones(milestones, totalWei, options = {}) {
  checkFields(options, ['allowEmpty'], 'normalizeMilestones options');
  const { allowEmpty = false } = options;
  if (typeof allowEmpty !== 'boolean') {
    fail('allowEmpty must be a boolean', 'bad_input');
  }
  const checkedTotal = totalWei === undefined
    ? undefined
    : checkWei(totalWei, 'amountWei');
  const empty = milestones === undefined || milestones === ''
    || (Array.isArray(milestones) && milestones.length === 0);
  if (empty) {
    if (!allowEmpty) {
      fail('milestones must be a non-empty array', 'bad_milestones');
    }
    if (checkedTotal === undefined) {
      fail(
        'a single-payment open deal needs amountGen or amountWei ' +
          'when milestones is empty',
        'bad_amount',
        { param: 'amountGen' },
      );
    }
    return { milestones: [], totalWei: checkedTotal, empty: true };
  }
  if (!Array.isArray(milestones)) {
    fail('milestones must be a non-empty array', 'bad_milestones');
  }
  if (milestones.length > LIMITS.maxMilestones) {
    fail(`at most ${LIMITS.maxMilestones} milestones per deal`, 'bad_milestones', { param: 'milestones' });
  }
  let sum = 0n;
  const normalized = milestones.map((milestone, index) => {
    checkFields(milestone, MILESTONE_FIELDS, `milestones[${index}]`);
    const amountWei = resolveAmountWei(milestone, `milestones[${index}]`);
    if (amountWei === undefined) {
      fail(
        `milestones[${index}] needs amountGen or amountWei`,
        'bad_milestones',
      );
    }
    if (amountWei < LIMITS.minMilestoneWei) {
      fail(
        `milestones[${index}] is below the 0.001 GEN milestone minimum`,
        'bad_milestones',
      );
    }
    sum += amountWei;
    if (sum > LIMITS.maxWei) {
      fail('milestone amounts exceed the uint256 maximum wei amount', 'bad_amount');
    }
    return {
      title: checkText(milestone.title, `milestones[${index}].title`, LIMITS.titleChars),
      criteria: checkText(
        milestone.criteria,
        `milestones[${index}].criteria`,
        LIMITS.criteriaChars,
      ),
      amount_wei: amountWei.toString(),
    };
  });
  if (checkedTotal !== undefined && sum !== checkedTotal) {
    fail(
      `milestone amounts sum to ${weiToGen(sum)} GEN, not the escrowed ` +
        `${weiToGen(checkedTotal)} GEN`,
      'bad_milestones',
      { param: 'milestones' },
    );
  }
  // The contract caps the serialized milestones_json itself, in
  // code points. Per-field caps do not imply it: JSON escaping
  // doubles every quote or backslash in a criteria, so ten
  // maximum-length criteria can serialize past the cap.
  if ([...JSON.stringify(normalized)].length > LIMITS.milestonesJsonChars) {
    fail(
      `milestones serialize to more than ${LIMITS.milestonesJsonChars} ` +
        'characters; shorten the milestone titles or criteria',
      'bad_milestones',
      { param: 'milestones' },
    );
  }
  return { milestones: normalized, totalWei: sum, empty: false };
}

// Mirror of the contract's delivery-URL check: validators fetch
// this URL, so it must name a public https host -- no embedded
// credentials, no whitespace or control characters, a well-formed
// port, and no localhost / private / reserved IP literal or
// local suffix. The trimmed text is returned as written, exactly
// what the contract stores; extra evidence pages go through the
// same check as the primary.
export function checkDeliveryUrl(value, field = 'url') {
  if (typeof value !== 'string') fail(`${field} must be a URL string`, 'bad_url');
  // Same trim as checkText: a BOM the contract would reject must
  // not be trimmed away here either.
  const url = value.replace(CONTRACT_WHITESPACE, '');
  if (url.length > LIMITS.urlChars * 2) {
    fail(
      `${field} must be at most ${LIMITS.urlChars} characters`,
      'bad_url',
    );
  }
  if (!hasSubstantiveText(url)) fail(`${field} is required`, 'bad_url');
  // The contract runs the URL through its text check first, so
  // the format-control rejection set applies here too -- a bidi
  // override or zero-width character in a delivery URL is
  // refused, not fetched.
  rejectFormatControls(url, field, 'bad_url');
  if ([...url].length > LIMITS.urlChars) {
    fail(`${field} must be at most ${LIMITS.urlChars} characters`, 'bad_url');
  }
  if (!url.startsWith('https://')) fail(`${field} must start with https://`, 'bad_url');
  for (const char of url) {
    const code = char.codePointAt(0);
    if (code <= 32 || code === 127) {
      fail(`${field} must not contain whitespace or control characters`, 'bad_url');
    }
  }
  let authority = url.slice('https://'.length);
  for (const separator of ['/', '?', '#']) {
    const cut = authority.indexOf(separator);
    if (cut >= 0) authority = authority.slice(0, cut);
  }
  if (!authority) fail(`${field} must name a host`, 'bad_url');
  if (authority.includes('@')) fail(`${field} must not embed credentials`, 'bad_url');
  const badPort = (port) => port === '' || !/^\d+$/.test(port)
    || port.length > 5 || Number(port) < 1 || Number(port) > 65535;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0) fail(`${field} host is malformed`, 'bad_url');
    const host = authority.slice(1, end).toLowerCase();
    const rest = authority.slice(end + 1);
    if (rest && (!rest.startsWith(':') || badPort(rest.slice(1)))) {
      fail(`${field} host is malformed`, 'bad_url');
    }
    // Embedded-IPv4 spellings (mapped/translated forms).
    if (host.includes('.')) fail(`${field} host must be public`, 'bad_url');
    if ((host.match(/::/g) || []).length > 1) {
      fail(`${field} host is malformed`, 'bad_url');
    }
    let groups;
    if (host.includes('::')) {
      const [left, right] = host.split('::');
      const leftGroups = left ? left.split(':') : [];
      const rightGroups = right ? right.split(':') : [];
      const missing = 8 - leftGroups.length - rightGroups.length;
      if (missing < 1) fail(`${field} host is malformed`, 'bad_url');
      groups = [...leftGroups, ...Array(missing).fill('0'), ...rightGroups];
    } else {
      groups = host.split(':');
    }
    if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) {
      fail(`${field} host is malformed`, 'bad_url');
    }
    const values = groups.map((g) => parseInt(g, 16));
    // Global unicast only (2000::/3), minus the documentation,
    // Teredo and 6to4 ranges inside it.
    if ((values[0] & 0xe000) !== 0x2000
      || (values[0] === 0x2001 && (values[1] === 0x0db8 || values[1] === 0))
      || values[0] === 0x2002) {
      fail(`${field} host must be public`, 'bad_url');
    }
    return url;
  }
  if ((authority.match(/:/g) || []).length > 1) {
    fail(`${field} host is malformed`, 'bad_url');
  }
  let host = authority;
  if (authority.includes(':')) {
    const [name, port] = authority.split(':');
    if (badPort(port)) fail(`${field} port is malformed`, 'bad_url');
    host = name;
  }
  host = host.toLowerCase().replace(/\.+$/, '');
  if (!host || host.length > 253) fail(`${field} host is malformed`, 'bad_url');
  if (/^\d+$/.test(host) || host.startsWith('0x')) {
    // Decimal/hex single-number IP spellings bypass dotted checks.
    fail(`${field} host must be public`, 'bad_url');
  }
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((part) => /^\d+$/.test(part))) {
    if (parts.some((part) => part.length > 1 && part.startsWith('0'))) {
      fail(`${field} host is malformed`, 'bad_url');
    }
    const octets = parts.map(Number);
    if (octets.some((octet) => octet > 255)) {
      fail(`${field} host is malformed`, 'bad_url');
    }
    const [a, b, c] = octets;
    if ([0, 10, 127].includes(a) || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 192 && b === 88 && c === 99)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)) {
      fail(`${field} host must be public`, 'bad_url');
    }
    return url;
  }
  if (parts.length < 2) fail(`${field} host must be a public domain name`, 'bad_url');
  if (['local', 'internal', 'home', 'lan', 'corp', 'intranet', 'onion',
    'localhost', 'invalid', 'example', 'test'].includes(parts[parts.length - 1])) {
    fail(`${field} host must be public`, 'bad_url');
  }
  for (const label of parts) {
    if (!label || label.length > 63 || label.startsWith('-')
      || label.endsWith('-') || !/^[a-z0-9-]+$/.test(label)) {
      fail(`${field} host is malformed`, 'bad_url');
    }
  }
  if (/^\d+$/.test(parts[parts.length - 1])) {
    fail(`${field} host is malformed`, 'bad_url');
  }
  return url;
}

// Canonical spelling of a validated delivery URL, for
// duplicate detection only -- the contract's
// _url_duplicate_key, mirrored: host case, a trailing dot
// on the host, the default HTTPS port (any zero-padded
// spelling), an empty path, an empty query marker and a
// fragment do not name a different page, so
// https://EXAMPLE.com./work#top repeats
// https://example.com:443/work and the contract rejects
// the pair. Neither do the spellings a fetcher
// normalises before requesting anything (interface 26):
// dot segments, a percent-encoded unreserved character
// (an encoded reserved character stays encoded,
// uppercased), or IPv6 compression. The
// internationalised spellings fetch the same way
// (interface 31): a non-ASCII path or query character
// is requested as its UTF-8 percent-encoding (composed
// and decomposed spellings encode differently and stay
// distinct -- a URL is not rewritten to NFC), a literal
// character the fetch layer percent-encodes names its
// escape, a stray percent sign is requested as %25, and
// a backslash in the path is a separator (in the query
// it is data, spelled as its escape). Path and query
// otherwise keep their exact spelling; the stored URL
// is never rewritten.
function urlDuplicateKey(url) {
  const rest = url.slice('https://'.length).split('#')[0];
  let authority = rest;
  let suffix = '';
  for (const separator of ['/', '?']) {
    const cut = rest.indexOf(separator);
    if (cut >= 0 && (!suffix || cut < authority.length)) {
      authority = rest.slice(0, cut);
      suffix = rest.slice(cut);
    }
  }
  if (!suffix) suffix = '/';
  else if (suffix.startsWith('?')) suffix = `/${suffix}`;
  // An empty query marker names no query; a question mark
  // inside a standing query is data.
  if (suffix.includes('?') && suffix.split('?')[1] === '') {
    suffix = suffix.slice(0, -1) || '/';
  }
  const querySplit = suffix.indexOf('?');
  suffix = querySplit >= 0
    ? suffix.slice(0, querySplit).replace(/\\/g, '/')
      + suffix.slice(querySplit)
    : suffix.replace(/\\/g, '/');
  let canonical = '';
  for (let i = 0; i < suffix.length;) {
    const hex = suffix.slice(i + 1, i + 3);
    if (suffix[i] === '%' && /^[0-9a-fA-F]{2}$/.test(hex)) {
      const byte = parseInt(hex, 16);
      const ch = String.fromCharCode(byte);
      canonical += byte < 128 && /[A-Za-z0-9\-._~]/.test(ch)
        ? ch : `%${hex.toUpperCase()}`;
      i += 3;
    } else if (suffix[i] === '%') {
      canonical += '%25';
      i += 1;
    } else {
      const ch = String.fromCodePoint(suffix.codePointAt(i));
      if (ch.codePointAt(0) > 127) {
        for (const byte of new TextEncoder().encode(ch)) {
          canonical += `%${byte.toString(16).toUpperCase()
            .padStart(2, '0')}`;
        }
      } else if ('"<>`^{}|\\'.includes(ch)) {
        canonical += `%${ch.charCodeAt(0).toString(16)
          .toUpperCase().padStart(2, '0')}`;
      } else {
        canonical += ch;
      }
      i += ch.length;
    }
  }
  suffix = canonical;
  const queryAt = suffix.indexOf('?');
  let path = queryAt >= 0 ? suffix.slice(0, queryAt) : suffix;
  const query = queryAt >= 0 ? suffix.slice(queryAt) : '';
  const segments = [''];
  const parts = path.split('/').slice(1);
  parts.forEach((segment, index) => {
    const last = index === parts.length - 1;
    if (segment === '.') {
      if (last) segments.push('');
      return;
    }
    if (segment === '..') {
      if (segments.length > 1) segments.pop();
      if (last) segments.push('');
      return;
    }
    segments.push(segment);
  });
  path = segments.join('/') || '/';
  suffix = path + query;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    let host = authority.slice(1, end).toLowerCase();
    let port = authority.slice(end + 1);
    if (port.startsWith(':') && /^\d+$/.test(port.slice(1))) {
      port = Number(port.slice(1)) === 443
        ? '' : `:${Number(port.slice(1))}`;
    }
    let groups;
    if (host.includes('::')) {
      const [left, right] = host.split('::');
      const leftGroups = left ? left.split(':') : [];
      const rightGroups = right ? right.split(':') : [];
      groups = [...leftGroups,
        ...Array(8 - leftGroups.length - rightGroups.length)
          .fill('0'),
        ...rightGroups];
    } else groups = host.split(':');
    host = `[${groups.map((g) => parseInt(g, 16).toString(16))
      .join(':')}]`;
    authority = host + port;
  } else if (authority.includes(':')) {
    const cut = authority.lastIndexOf(':');
    const host = authority.slice(0, cut).toLowerCase()
      .replace(/\.+$/, '');
    const port = authority.slice(cut + 1);
    authority = host + (/^\d+$/.test(port)
      ? (Number(port) === 443 ? '' : `:${Number(port)}`)
      : `:${port}`);
  } else {
    authority = authority.toLowerCase().replace(/\.+$/, '');
  }
  return `https://${authority}${suffix}`;
}

// Extra evidence pages for submitDeliveryWithEvidence: at most
// 4 public https URLs, each validated like the primary, with no
// repeat of the primary or of each other -- the contract rejects
// duplicates rather than silently dropping them, and so does
// this. A repeat is judged on the canonical spelling above,
// not the exact string: exact comparison waved a respelled
// repeat of the primary through to a signing that could only
// revert. Returns the cleaned list in order.
export function normalizeExtraEvidenceUrls(primaryUrl, extraUrls = []) {
  if (extraUrls === undefined) return [];
  if (!Array.isArray(extraUrls)) {
    fail('extraUrls must be an array of URL strings', 'bad_url');
  }
  if (extraUrls.length > LIMITS.maxExtraEvidencePages) {
    fail(
      `at most ${LIMITS.maxExtraEvidencePages} extra evidence pages per delivery`,
      'bad_url',
      { param: 'extraUrls' },
    );
  }
  if (extraUrls.length === 0) return [];
  const seen = new Set([
    urlDuplicateKey(checkDeliveryUrl(primaryUrl)),
  ]);
  return extraUrls.map((entry, index) => {
    const clean = checkDeliveryUrl(entry, `extraUrls[${index}]`);
    const key = urlDuplicateKey(clean);
    if (seen.has(key)) {
      fail('extra evidence pages must not repeat a URL', 'bad_url', { param: 'extraUrls' });
    }
    seen.add(key);
    return clean;
  });
}

// Unicode case folding, the caseless identity a
// case-insensitive filesystem reads (interface 31):
// lowercasing plus the foldings it misses -- ß/ẞ to ss,
// final sigma to sigma, long s, micro sign, ligatures.
function fileNameFold(name) {
  return name.toLowerCase()
    .replace(/ß/g, 'ss').replace(/ς/g, 'σ')
    .replace(/ſ/g, 's').replace(/µ/g, 'μ')
    .replace(/ﬀ/g, 'ff').replace(/ﬁ/g, 'fi')
    .replace(/ﬂ/g, 'fl').replace(/ﬃ/g, 'ffi')
    .replace(/ﬄ/g, 'ffl').replace(/ﬅ/g, 'st')
    .replace(/ﬆ/g, 'st');
}

// File commitments for submitDeliveryWithEvidence: at most 5
// {name, sha256} pairs for deliverables off the public web.
// Names are portable file names (at most 120 characters, no
// path separators, no Windows-invalid or alternate-data-
// stream characters, no reserved device name, no trailing
// dot, interface 31); hashes fold to 64 lowercase hex.
// Repeated names -- judged in canonical Unicode form
// (checkText) and by Unicode case folding -- or hashes are
// rejected, mirroring the contract.
export function normalizeDeliveryFiles(files = []) {
  if (files === undefined) return [];
  if (!Array.isArray(files)) {
    fail('files must be an array of {name, sha256} objects', 'bad_files');
  }
  if (files.length > LIMITS.maxDeliveryFiles) {
    fail(
      `at most ${LIMITS.maxDeliveryFiles} file commitments per delivery`,
      'bad_files',
      { param: 'files' },
    );
  }
  const seenNames = new Set();
  const seenHashes = new Set();
  return files.map((entry, index) => {
    if (!isPlainObject(entry)) {
      fail(`files[${index}] must be a {name, sha256} object`, 'bad_files');
    }
    checkFields(entry, ['name', 'sha256'], `files[${index}]`);
    if (typeof entry.name !== 'string') {
      fail(`files[${index}].name must be text`, 'bad_files');
    }
    // A file name is a one-line label: the contract refuses
    // tab/newline and every other C0/C1 control in the raw
    // spelling, even though prose text may carry tab and
    // newline (checkText lets both through, and trims a
    // trailing one away). Without this, a tabbed name
    // planned cleanly and reverted at signing.
    if (/[\u0000-\u001f\u007f-\u009f]/.test(entry.name)) {
      fail(
        'file name must not contain newline, tab or control characters',
        'bad_files',
        { param: `files[${index}].name` },
      );
    }
    const name = checkText(entry.name, `files[${index}].name`, LIMITS.fileNameChars);
    if (name.includes('/') || name.includes('\\')) {
      fail('file name must not contain path separators', 'bad_files', { param: `files[${index}].name` });
    }
    if (/[<>:"|?*]/.test(name)) {
      fail(
        'file name must not contain characters a filesystem cannot store',
        'bad_files', { param: `files[${index}].name` },
      );
    }
    if (name.endsWith('.')) {
      fail('file name must not end with a dot', 'bad_files', {
        param: `files[${index}].name`,
      });
    }
    const stem = name.split('.')[0].replace(/[. ]+$/, '')
      .toLowerCase();
    if (['con', 'prn', 'aux', 'nul', 'conin$', 'conout$']
      .includes(stem)
      || (/^(?:com|lpt)[1-9]$/.test(stem))) {
      fail('file name must not be a reserved device name', 'bad_files', {
        param: `files[${index}].name`,
      });
    }
    if (typeof entry.sha256 !== 'string') {
      fail(`files[${index}].sha256 must be text`, 'bad_files');
    }
    const sha256 = entry.sha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      fail('file sha256 must be 64 hex characters', 'bad_files', { param: `files[${index}].sha256` });
    }
    if (seenNames.has(fileNameFold(name))) {
      fail('file commitments must not repeat a name', 'bad_files', { param: 'files' });
    }
    if (seenHashes.has(sha256)) {
      fail('file commitments must not repeat a sha256', 'bad_files', { param: 'files' });
    }
    seenNames.add(fileNameFold(name));
    seenHashes.add(sha256);
    return { name, sha256 };
  });
}

function parseMaybe(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// An injected write client may expose the signer it was built
// with (genlayer-js / viem clients carry it as `.account`, an
// account object or a bare address). When it does, that signer
// must be the client's account: otherwise plans, fingerprints
// and the duplicate guard all name one sender while the wallet
// signs as another. Comparison is case-insensitive -- the same
// address in checksummed and lowercase spelling is one signer.
// A client that exposes no signer is left alone (the account is
// handed to writeContract per call); a signer that is present
// but unreadable or malformed fails closed as bad_client.
function checkWriteClientSigner(account, writeClient) {
  if (!account || !writeClient) return;
  let signer;
  try {
    signer = writeClient.account;
  } catch {
    fail(
      'writeClient.account could not be read; refusing to sign ' +
        'through a client whose signer cannot be verified',
      'bad_client',
      { broadcast: false },
    );
  }
  if (signer === undefined || signer === null) return;
  let signerAddress;
  try {
    signerAddress = typeof signer === 'string'
      ? signer
      : (signer && typeof signer === 'object' ? signer.address : undefined);
  } catch {
    signerAddress = undefined;
  }
  if (typeof signerAddress !== 'string'
    || !ADDRESS_RE.test(signerAddress.trim())) {
    fail(
      'writeClient.account does not expose a signer address; ' +
        'refusing to sign through a client whose signer cannot ' +
        'be verified against account',
      'bad_client',
      { broadcast: false },
    );
  }
  if (signerAddress.trim().toLowerCase()
    !== String(account.address).trim().toLowerCase()) {
    fail(
      `writeClient signer ${signerAddress.trim()} does not match ` +
        `account ${account.address}; the client would sign as a ` +
        'different sender than its plans name -- build the write ' +
        'client with the same account, or pass that signer as ' +
        'account; nothing was sent',
      'bad_client',
      { broadcast: false },
    );
  }
}

// Object-shaped reads (stats, deal, seller/buyer stats, and the
// deal/activity list views) enforce the shape their view
// promises, like scalarCount enforces its bigint: a JSON string
// that parses to a number, an array, a missing counter or a
// wei amount travelling as a precision-losing number means the
// read layer did not return what the view promises, and handing
// it on would let callers branch on fields that were never
// there. Only key fields are checked -- identity, money, state
// and counters -- so fields a newer deployment adds (or an
// older one lacks, where the types mark them optional) do not
// break the read; an optional field that is present must still
// have the right type. The raw read() escape hatch stays
// unvalidated. A malformed shape fails identically on every
// retry, hence retryable: false.
function badReadShape(what, detail) {
  fail(
    `${what} returned a malformed payload (${detail}); refusing ` +
      'to hand back a shape the view does not promise',
    'read_failed',
    { retryable: false, attempts: 1 },
  );
}

const READ_FIELD_CHECKS = {
  count: (value) => Number.isSafeInteger(value) && value >= 0,
  // -1 marks "no deal / no milestone" in activity entries.
  index: (value) => Number.isSafeInteger(value) && value >= -1,
  wei: (value) => isWeiString(value),
  address: (value) => typeof value === 'string'
    && ADDRESS_RE.test(value),
  text: (value) => typeof value === 'string',
  state: (value) => typeof value === 'string' && value.length > 0,
  bool: (value) => typeof value === 'boolean',
  // A wei amount that is null when it does not apply (the
  // spending window's remaining allowance while uncapped,
  // a pending cap pair while nothing pends).
  weiOrNull: (value) => value === null || isWeiString(value),
};

// fields: [name, kind] or [name, kind, 'optional'].
function checkObjectRead(what, value, fields) {
  if (!isPlainObject(value)) {
    badReadShape(what, `expected an object, got ${
      Array.isArray(value) ? 'an array' : typeof value}`);
  }
  for (const [field, kind, optional] of fields) {
    if (value[field] === undefined) {
      if (!optional) badReadShape(what, `missing "${field}"`);
      continue;
    }
    if (!READ_FIELD_CHECKS[kind](value[field])) {
      badReadShape(what, `"${field}" has the wrong type`);
    }
  }
  return value;
}

function checkListRead(what, value, checkItem) {
  if (!Array.isArray(value)) {
    badReadShape(what, `expected an array, got ${
      value === null ? 'null' : typeof value}`);
  }
  // Map, not forEach: a checker may normalize an entry
  // into a copy (the legacy numeric amount_wei), and the
  // normalized copy is what the caller must receive.
  return value.map((item) => checkItem(item) ?? item);
}

function checkStatsRead(value) {
  return checkObjectRead('get_stats', value, [
    ['deal_count', 'count'],
    ['total_locked_wei', 'wei'],
    ['total_released_wei', 'wei'],
    ['total_paid_to_sellers_wei', 'wei', 'optional'],
    ['total_refunded_to_buyers_wei', 'wei', 'optional'],
    ['total_claimable_wei', 'wei', 'optional'],
    ['interface_version', 'count', 'optional'],
    ['settled_count', 'count'],
    ['open_count', 'count'],
    ['listed_count', 'count'],
    ['cancelled_count', 'count'],
    ['pending_seller_accept_count', 'count'],
    ['paused_count', 'count'],
    ['min_escrow_amount_wei', 'wei'],
    ['min_milestone_amount_wei', 'wei'],
  ]);
}

function checkDealRead(what, value) {
  // The live v3 deployment returns deal amount_wei as a JSON
  // number (precision-losing above 2^53) alongside the exact
  // total_amount_wei string; the current source returns both
  // as strings. Normalize the legacy spelling from the exact
  // duplicate instead of rejecting every deal read against
  // the default deployment -- or handing callers the lossy
  // number the Deal type says is a string.
  if (isPlainObject(value) && typeof value.amount_wei === 'number'
    && typeof value.total_amount_wei === 'string'
    && /^(0|[1-9]\d*)$/.test(value.total_amount_wei)) {
    // A copy, not a mutation: the transport may hand back a
    // frozen object, and rewriting the caller's payload in
    // place is a side effect no read should have.
    value = { ...value, amount_wei: value.total_amount_wei };
  }
  checkObjectRead(what, value, [
    ['deal_id', 'count'],
    ['buyer', 'address'],
    ['seller', 'address'],
    ['seller_assigned', 'bool'],
    // Standing availability mark (interface 15), optional
    // across deployments, typed when present.
    ['seller_available', 'bool', 'optional'],
    ['seller_unavailable_until', 'count', 'optional'],
    ['seller_availability_note', 'text', 'optional'],
    // Category tags (interface 17), optional across
    // deployments, shape-checked below when present.
    ['tag_count', 'count', 'optional'],
    ['amount_wei', 'wei'],
    ['total_amount_wei', 'wei'],
    ['locked_amount_wei', 'wei', 'optional'],
    ['paid_out_amount_wei', 'wei', 'optional'],
    // Budget excess refunded at bid acceptance
    // (interface 27), optional across deployments.
    ['budget_excess_refunded_wei', 'wei', 'optional'],
    ['title', 'text'],
    ['state', 'state'],
    ['seller_percent', 'count', 'optional'],
    ['milestone_count', 'count'],
    ['active_milestone_index', 'index'],
    ['created_at', 'count'],
  ]);
  // Money invariants the view documents: amount_wei is the
  // same value as total_amount_wei, and locked + paid out
  // are the two halves of that total. A payload breaking
  // either is not a deal view any deployment produced, and
  // handing it on would let a caller act on escrow figures
  // that do not add up.
  if (value.amount_wei !== value.total_amount_wei) {
    badReadShape(
      what,
      '"amount_wei" does not match "total_amount_wei"',
    );
  }
  if (value.seller_percent !== undefined && value.seller_percent > 100) {
    badReadShape(what, '"seller_percent" is past 100');
  }
  // The availability fields move together on-chain: an
  // unavailable seller names a return instant, an available
  // one carries neither instant nor note.
  if (value.seller_available === false
    && !(value.seller_unavailable_until > 0)) {
    badReadShape(
      what,
      '"seller_available" is false with no return instant',
    );
  }
  if (value.seller_available === true
    && ((value.seller_unavailable_until ?? 0) !== 0
      || (value.seller_availability_note ?? '') !== '')) {
    badReadShape(
      what,
      '"seller_available" is true beside a standing mark',
    );
  }
  if (value.tags !== undefined) {
    const canonical = canonicalDealTags(value.tags);
    if (!Array.isArray(value.tags)
      || JSON.stringify(canonical) !== JSON.stringify(value.tags)
      || (value.tag_count !== undefined
        && value.tag_count !== canonical.length)) {
      badReadShape(
        what,
        '"tags" is not the canonical sorted tag set',
      );
    }
  } else if (value.tag_count !== undefined
    && value.tag_count !== 0) {
    badReadShape(what, '"tag_count" without "tags"');
  }
  const totalWei = BigInt(value.total_amount_wei);
  for (const field of ['locked_amount_wei', 'paid_out_amount_wei']) {
    if (value[field] !== undefined && BigInt(value[field]) > totalWei) {
      badReadShape(what, `"${field}" exceeds "total_amount_wei"`);
    }
  }
  if (value.locked_amount_wei !== undefined
    && value.paid_out_amount_wei !== undefined
    && BigInt(value.locked_amount_wei)
      + BigInt(value.paid_out_amount_wei) !== totalWei) {
    badReadShape(
      what,
      '"locked_amount_wei" + "paid_out_amount_wei" does not ' +
        'add up to "total_amount_wei"',
    );
  }
  if (!Array.isArray(value.milestones)) {
    badReadShape(what, '"milestones" has the wrong type');
  }
  if (value.milestones.length !== value.milestone_count) {
    badReadShape(
      what,
      '"milestone_count" does not match the milestones list',
    );
  }
  value.milestones.forEach((milestone, position) => {
    checkObjectRead(`${what} milestone`, milestone, [
      ['index', 'count'],
      ['title', 'text'],
      ['amount_wei', 'wei'],
      ['state', 'state'],
      // Optional across deployments, but money and percent
      // fields that are present must carry money/percent
      // values: a partial-release figure travelling as a
      // number, or a percent past 100, is the same malformed
      // payload the top-level checks refuse.
      ['original_amount_wei', 'wei', 'optional'],
      ['partial_released_wei', 'wei', 'optional'],
      ['partial_release_percent', 'count', 'optional'],
      ['partial_release_count', 'count', 'optional'],
      ['overall_seller_percent', 'count', 'optional'],
      ['seller_percent', 'count', 'optional'],
      // Written review fields (interface 8), optional across
      // deployments, typed when present like the money fields.
      ['result_recorded', 'bool', 'optional'],
      ['review_text', 'text', 'optional'],
      ['review_at', 'count', 'optional'],
      ['review_reply_text', 'text', 'optional'],
      ['review_reply_at', 'count', 'optional'],
    ]);
    for (const field of [
      'partial_release_percent', 'overall_seller_percent',
      'seller_percent',
    ]) {
      if (milestone[field] !== undefined && milestone[field] > 100) {
        badReadShape(what, `milestone "${field}" is past 100`);
      }
    }
    if (milestone.partial_release_count !== undefined
      && milestone.partial_release_count > 1) {
      badReadShape(what, 'milestone "partial_release_count" is past 1');
    }
    if (milestone.original_amount_wei !== undefined) {
      const originalWei = BigInt(milestone.original_amount_wei);
      if (BigInt(milestone.amount_wei) > originalWei
        || (milestone.partial_released_wei !== undefined
          && BigInt(milestone.partial_released_wei) > originalWei)) {
        badReadShape(
          what,
          'milestone amounts exceed "original_amount_wei"',
        );
      }
    }
    // Milestones are stored and served in index order; a
    // duplicate or out-of-order index means the list does
    // not name the stages a caller would act on by index.
    if (milestone.index !== position) {
      badReadShape(
        what,
        '"milestones" are not in index order',
      );
    }
    // Delivery version history (interface 9), optional across
    // deployments, shape-checked when present: entries in
    // version order, origins and hashes only, never more
    // versions than the counter names.
    if (milestone.delivery_history !== undefined) {
      checkDeliveryVersions(
        `${what} milestone`, milestone.delivery_history,
      );
      if (milestone.delivery_version !== undefined
        && milestone.delivery_history.length
          > milestone.delivery_version) {
        badReadShape(
          what,
          'milestone "delivery_history" is longer than '
            + '"delivery_version"',
        );
      }
    }
  });
  // -1 names "no active milestone"; anything else must
  // name a milestone the deal actually carries.
  if (value.active_milestone_index >= value.milestone_count) {
    badReadShape(
      what,
      '"active_milestone_index" is outside the milestones list',
    );
  }
  return value;
}

function checkSellerStatsRead(value) {
  checkObjectRead('get_seller_stats', value, [
    ['seller', 'address'],
    ['completed', 'count'],
    ['recorded_count', 'count'],
    ['successful_count', 'count'],
    ['successful_distinct_buyers', 'count'],
    ['successful_scored_amount_wei', 'wei'],
    ['disputed', 'count'],
    ['total_seller_percent', 'count'],
    ['avg_seller_percent', 'count'],
    ['weighted_avg_seller_percent', 'count'],
    ['distinct_buyers', 'count'],
    ['scored_amount_wei', 'wei'],
    ['earned_wei', 'wei'],
    ['weighted_scored_amount_wei', 'wei'],
    ['weighted_earned_wei', 'wei'],
    ['accepted_count', 'count'],
    ['judged_count', 'count'],
    ['settlement_count', 'count'],
    ['fallback_count', 'count'],
    ['timeout_count', 'count'],
    ['abandoned_count', 'count'],
    ['cancelled_count', 'count'],
    // Written reviews (interface 8); older deployments omit it.
    ['review_count', 'count', 'optional'],
    ['follower_count', 'count', 'optional'],
    // Standing availability mark (interface 15); older
    // deployments omit the trio.
    ['available', 'bool', 'optional'],
    ['unavailable_until', 'count', 'optional'],
    ['availability_note', 'text', 'optional'],
  ]);
  // Cross-field invariants the contract's arithmetic
  // guarantees: a percent average past 100, or more
  // successful/completed results than recorded ones, is a
  // payload no deployment produced -- handing it on would
  // let a rating floor be judged against invented numbers.
  if (value.avg_seller_percent > 100
      || value.weighted_avg_seller_percent > 100
      || value.successful_count > value.recorded_count
      || value.completed > value.recorded_count
      || (value.review_count !== undefined
        && value.review_count > value.recorded_count)
      || value.successful_distinct_buyers > value.distinct_buyers
      || (value.available === false
        && !(value.unavailable_until > 0))
      || (value.available === true
        && ((value.unavailable_until ?? 0) !== 0
          || (value.availability_note ?? '') !== ''))) {
    badReadShape(
      'get_seller_stats',
      'counters are inconsistent with each other',
    );
  }
  return value;
}

function checkBuyerStatsRead(value) {
  checkObjectRead('get_buyer_stats', value, [
    ['buyer', 'address'],
    ['cancellation_count', 'count'],
    ['review_timeout_count', 'count'],
    ['dispute_initiated_count', 'count'],
    ['dispute_lost_count', 'count'],
    ['dispute_withdrawn_count', 'count'],
    // Standing spending caps (interface 16); older
    // deployments omit the group.
    ['spending_limited', 'bool', 'optional'],
    ['spending_per_deal_max_wei', 'wei', 'optional'],
    ['spending_window_max_wei', 'wei', 'optional'],
    ['spending_window_used_wei', 'wei', 'optional'],
    ['spending_window_remaining_wei', 'weiOrNull', 'optional'],
    ['spending_pending_effective_at', 'count', 'optional'],
  ]);
  // Lost and withdrawn disputes are outcomes of disputes
  // the buyer opened; more outcomes than openings is a
  // payload no deployment produced (the seller-side
  // counters hold the same line).
  if ((value.spending_limited !== undefined
      && value.spending_limited
        !== (BigInt(value.spending_per_deal_max_wei ?? '0') > 0n
          || BigInt(value.spending_window_max_wei ?? '0') > 0n))
    || (value.spending_window_max_wei !== undefined
      && BigInt(value.spending_window_max_wei) === 0n
      && value.spending_window_remaining_wei !== null
      && value.spending_window_remaining_wei !== undefined)) {
    badReadShape(
      'get_buyer_stats',
      'spending fields do not agree with each other',
    );
  }
  if (value.dispute_lost_count + value.dispute_withdrawn_count
    > value.dispute_initiated_count) {
    badReadShape(
      'get_buyer_stats',
      'counters are inconsistent with each other',
    );
  }
  return value;
}

function checkStatementRead(value) {
  checkObjectRead('get_user_statement', value, [
    ['address', 'address'],
    ['total_rows', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
  ]);
  if (!Array.isArray(value.rows)) {
    badReadShape('get_user_statement', '"rows" has the wrong type');
  }
  if (value.rows.length > value.total_rows) {
    badReadShape(
      'get_user_statement', '"rows" is longer than "total_rows"',
    );
  }
  for (const row of value.rows) {
    checkObjectRead('get_user_statement row', row, [
      ['deal_id', 'count'],
      ['deal_title', 'text'],
      ['milestone_index', 'count'],
      ['milestone_title', 'text'],
      ['role', 'state'],
      ['counterparty', 'address'],
      ['deal_state', 'state'],
      ['milestone_state', 'state'],
      ['outcome', 'text'],
      ['original_amount_wei', 'wei'],
      ['partial_released_wei', 'wei'],
      ['paid_to_seller_wei', 'wei'],
      ['refunded_to_buyer_wei', 'wei'],
      ['locked_wei', 'wei'],
      ['overall_seller_percent', 'count'],
      ['created_at', 'count'],
      ['closed_at', 'count'],
    ]);
    if (!['buyer', 'seller'].includes(row.role)) {
      badReadShape('get_user_statement row', '"role" is not a role');
    }
    if (row.overall_seller_percent > 100) {
      badReadShape(
        'get_user_statement row',
        '"overall_seller_percent" is past 100',
      );
    }
    // The ledger invariant: a row whose split does not add up
    // to its original amount is not a statement any deployment
    // produced, and exporting it would misstate the position.
    if (BigInt(row.paid_to_seller_wei)
      + BigInt(row.refunded_to_buyer_wei)
      + BigInt(row.locked_wei)
      !== BigInt(row.original_amount_wei)) {
      badReadShape(
        'get_user_statement row',
        'paid + refunded + locked does not add up to the '
          + 'original amount',
      );
    }
  }
  if (!isPlainObject(value.totals)) {
    badReadShape('get_user_statement', '"totals" has the wrong type');
  }
  for (const role of ['buyer', 'seller']) {
    checkObjectRead(`get_user_statement totals.${role}`, value.totals[role], [
      ['milestone_count', 'count'],
      ['closed_count', 'count'],
      ['original_amount_wei', 'wei'],
      ['paid_to_seller_wei', 'wei'],
      ['refunded_to_buyer_wei', 'wei'],
      ['locked_wei', 'wei'],
      // Interface 27; absent on a pre-27 page.
      ['budget_excess_refunded_wei', 'wei', 'optional'],
    ]);
  }
  return value;
}

function checkDealTemplateRead(value) {
  checkObjectRead('get_deal_template', value, [
    ['source_deal_id', 'count'],
    ['kind', 'state'],
    ['title', 'text'],
    ['criteria', 'text'],
    ['seller', 'address'],
    ['seller_assigned', 'bool'],
    ['total_amount_wei', 'wei'],
    ['delivery_window_seconds', 'count'],
    ['review_window_seconds', 'count'],
    ['listing_window_seconds', 'count'],
    ['min_completed', 'count'],
    ['min_weighted_avg', 'count'],
    ['min_distinct_buyers', 'count'],
    ['min_successful_scored_amount_wei', 'wei'],
  ]);
  if (!['assigned', 'open'].includes(value.kind)) {
    badReadShape('get_deal_template', '"kind" is not a template kind');
  }
  if (value.min_weighted_avg > 100) {
    badReadShape('get_deal_template', '"min_weighted_avg" is past 100');
  }
  if (!Array.isArray(value.milestones)
    || value.milestones.length === 0
    || value.milestones.length > LIMITS.maxMilestones) {
    badReadShape('get_deal_template', '"milestones" has the wrong type');
  }
  let total = 0n;
  value.milestones.forEach((milestone, position) => {
    checkObjectRead('get_deal_template milestone', milestone, [
      ['index', 'count'],
      ['title', 'text'],
      ['criteria', 'text'],
      ['amount_wei', 'wei'],
    ]);
    if (milestone.index !== position) {
      badReadShape(
        'get_deal_template',
        '"milestones" are not in index order',
      );
    }
    total += BigInt(milestone.amount_wei);
  });
  // The template invariant: a split that does not add up to
  // the total would prefill a repeat deal at the wrong price.
  if (total !== BigInt(value.total_amount_wei)) {
    badReadShape(
      'get_deal_template',
      'milestone amounts do not add up to "total_amount_wei"',
    );
  }
  return value;
}

const REVIEW_OUTCOMES = [
  'accepted', 'judged', 'settlement', 'fallback', 'timeout',
  'abandoned', 'cancelled',
];

function checkSellerReviewsRead(value) {
  checkObjectRead('get_seller_reviews', value, [
    ['seller', 'address'],
    ['total', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
  ]);
  if (!Array.isArray(value.reviews)) {
    badReadShape('get_seller_reviews', '"reviews" has the wrong type');
  }
  if (value.reviews.length > value.total
    || value.reviews.length > value.limit) {
    badReadShape(
      'get_seller_reviews',
      '"reviews" is longer than "total" or "limit"',
    );
  }
  for (const row of value.reviews) {
    checkObjectRead('get_seller_reviews row', row, [
      ['deal_id', 'count'],
      ['deal_title', 'text'],
      ['milestone_index', 'count'],
      ['milestone_title', 'text'],
      ['buyer', 'address'],
      ['seller', 'address'],
      ['outcome', 'state'],
      ['overall_seller_percent', 'count'],
      ['original_amount_wei', 'wei'],
      ['closed_at', 'count'],
      ['review_text', 'state'],
      ['review_at', 'count'],
      ['review_reply_text', 'text'],
      ['review_reply_at', 'count'],
    ]);
    // A review only ever stands on a recorded outcome, for
    // the seller the page names, written after the close and
    // answered (if at all) after it landed; anything else is
    // a payload no deployment produced.
    if (!REVIEW_OUTCOMES.includes(row.outcome)
      || row.overall_seller_percent > 100
      || row.seller.toLowerCase() !== value.seller.toLowerCase()
      || row.review_at < row.closed_at
      || (row.review_reply_at !== 0
        && row.review_reply_at < row.review_at)
      || (row.review_reply_text === '')
        !== (row.review_reply_at === 0)) {
      badReadShape(
        'get_seller_reviews row',
        'review fields are inconsistent with each other',
      );
    }
  }
  return value;
}

function checkDeliveryVersions(what, versions) {
  if (!Array.isArray(versions)) {
    badReadShape(what, '"versions" has the wrong type');
  }
  versions.forEach((entry, position) => {
    checkObjectRead(`${what} version`, entry, [
      ['version', 'count'],
      ['submitted_at', 'count'],
      ['round', 'count'],
      ['resubmission', 'bool'],
      ['same_evidence', 'bool'],
      ['delivery_url_origin', 'text'],
      ['delivery_note', 'text'],
      ['evidence_hash', 'text'],
    ]);
    // Versions land in order and are never renumbered; an
    // entry out of sequence, a hash that is not a hash, or an
    // origin carrying a path/query is a payload no deployment
    // produced -- and the last would leak the signed link
    // the redaction keeps back.
    if (entry.version !== position + 1
      || !SHA256_HEX_RE.test(entry.evidence_hash)) {
      badReadShape(what, 'version entries are inconsistent');
    }
    for (const origin of [entry.delivery_url_origin]) {
      if (origin !== '' && originOfUrl(origin) !== origin) {
        badReadShape(what, '"delivery_url_origin" is not an origin');
      }
    }
    if (!Array.isArray(entry.evidence_pages)
      || !Array.isArray(entry.delivery_files)) {
      badReadShape(what, 'version evidence has the wrong type');
    }
    for (const page of entry.evidence_pages) {
      checkObjectRead(`${what} version page`, page, [
        ['url_origin', 'text'],
        ['evidence_hash', 'text'],
      ]);
      if (!SHA256_HEX_RE.test(page.evidence_hash)
        || (page.url_origin !== ''
          && originOfUrl(page.url_origin) !== page.url_origin)) {
        badReadShape(what, 'version page is inconsistent');
      }
    }
    for (const file of entry.delivery_files) {
      checkObjectRead(`${what} version file`, file, [
        ['name', 'state'],
        ['sha256', 'text'],
      ]);
      if (!SHA256_HEX_RE.test(file.sha256)) {
        badReadShape(what, 'version file hash is malformed');
      }
    }
  });
  return versions;
}

function checkDeliveryHistoryRead(value) {
  checkObjectRead('get_delivery_history', value, [
    ['deal_id', 'count'],
    ['milestone_index', 'count'],
    ['delivery_version', 'count'],
    ['total', 'count'],
    ['complete', 'bool'],
  ]);
  checkDeliveryVersions('get_delivery_history', value.versions);
  // The on-chain history records every landing: total counts
  // the entries served, and complete stands exactly when
  // they name every counted submission.
  if (value.total !== value.versions.length
    || value.total > value.delivery_version
    || value.complete !== (value.total === value.delivery_version)) {
    badReadShape(
      'get_delivery_history',
      'total / complete do not match the versions served',
    );
  }
  return value;
}

function checkFollowingRead(value) {
  checkObjectRead('get_following', value, [
    ['follower', 'address'],
    ['total', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
  ]);
  if (!Array.isArray(value.following)) {
    badReadShape('get_following', '"following" has the wrong type');
  }
  if (value.total > LIMITS.maxFollowing
    || value.following.length > value.total
    || value.following.length > value.limit) {
    badReadShape(
      'get_following',
      '"following" is longer than "total", "limit" or the cap',
    );
  }
  const seen = new Set();
  for (const row of value.following) {
    checkObjectRead('get_following row', row, [
      ['seller', 'address'],
      ['followed_at', 'count'],
    ]);
    const seller = row.seller.toLowerCase();
    // A seller is followed once, never by themselves and
    // never the zero address; anything else is a payload no
    // deployment produced.
    if (seen.has(seller) || seller === ZERO_ADDRESS
      || seller === value.follower.toLowerCase()) {
      badReadShape(
        'get_following row',
        'follow rows are duplicated or name an impossible pair',
      );
    }
    seen.add(seller);
  }
  return value;
}

function checkSellerAvailabilityRead(value) {
  checkObjectRead('get_seller_availability', value, [
    ['seller', 'address'],
    ['available', 'bool'],
    ['unavailable', 'bool'],
    ['unavailable_until', 'count'],
    ['note', 'text'],
    ['set_at', 'count'],
    ['seconds_remaining', 'count'],
  ]);
  // The two booleans are one fact, and the fields move
  // together: a standing mark names its return instant and
  // when it was set; an available seller carries none of
  // them. Anything else is a payload no deployment produced.
  if (value.available === value.unavailable
    || (value.unavailable
      && (value.unavailable_until === 0 || value.set_at === 0
        || value.set_at >= value.unavailable_until
        || [...value.note].length
          > LIMITS.availabilityNoteChars))
    || (value.available
      && (value.unavailable_until !== 0 || value.note !== ''
        || value.set_at !== 0
        || value.seconds_remaining !== 0))) {
    badReadShape(
      'get_seller_availability',
      'availability fields do not agree with each other',
    );
  }
  return value;
}

function checkBuyerSpendingLimitsRead(value) {
  checkObjectRead('get_buyer_spending_limits', value, [
    ['buyer', 'address'],
    ['limited', 'bool'],
    ['per_deal_max_wei', 'wei'],
    ['window_max_wei', 'wei'],
    ['window_seconds', 'count'],
    ['window_used_wei', 'wei'],
    ['window_remaining_wei', 'weiOrNull'],
    ['pending_per_deal_max_wei', 'weiOrNull'],
    ['pending_window_max_wei', 'weiOrNull'],
    ['pending_effective_at', 'count'],
    ['set_at', 'count'],
  ]);
  // The fields move together: limited is exactly a nonzero
  // cap, remaining exists exactly under a window cap and
  // never exceeds it, and the pending pair and its instant
  // stand or fall together. Anything else is a payload no
  // deployment produced.
  const perDeal = BigInt(value.per_deal_max_wei);
  const window = BigInt(value.window_max_wei);
  const used = BigInt(value.window_used_wei);
  if (value.limited !== (perDeal > 0n || window > 0n)
    || value.window_seconds !== LIMITS.spendingWindowSeconds
    || (window === 0n) !== (value.window_remaining_wei === null)
    || (window > 0n
      && BigInt(value.window_remaining_wei)
        !== (window > used ? window - used : 0n))
    || (value.pending_per_deal_max_wei === null)
      !== (value.pending_window_max_wei === null)
    || (value.pending_per_deal_max_wei === null)
      !== (value.pending_effective_at === 0)) {
    badReadShape(
      'get_buyer_spending_limits',
      'spending fields do not agree with each other',
    );
  }
  return value;
}

function checkDealTagsRead(value) {
  checkObjectRead('get_deal_tags', value, [
    ['deal_id', 'count'],
    ['state', 'state'],
    ['tag_count', 'count'],
    ['updated_at', 'count'],
    ['changes', 'count'],
  ]);
  const canonical = canonicalDealTags(value.tags);
  if (!Array.isArray(value.tags)
    || JSON.stringify(canonical) !== JSON.stringify(value.tags)
    || value.tag_count !== canonical.length
    || value.changes > LIMITS.maxDealTagChanges
    || (canonical.length > 0 && value.updated_at === 0)) {
    badReadShape(
      'get_deal_tags',
      'tags, count and change counters disagree',
    );
  }
  return value;
}

function checkPriceGuidanceRead(value) {
  checkObjectRead('get_price_guidance', value, [
    ['tag', 'text'],
    ['scanned_deals', 'count'],
    ['scan_limit', 'count'],
    ['sample_count', 'count'],
    ['distinct_buyers', 'count'],
    ['distinct_sellers', 'count'],
    ['min_amount_wei', 'wei'],
    ['p25_amount_wei', 'wei'],
    ['median_amount_wei', 'wei'],
    ['p75_amount_wei', 'wei'],
    ['max_amount_wei', 'wei'],
    ['enough_data', 'bool'],
    ['suggested_amount_wei', 'wei'],
    ['suggested_min_wei', 'wei'],
    ['suggested_max_wei', 'wei'],
  ]);
  // The statistics must agree with each other the way the
  // contract computes them: a canonical tag, the scan
  // window the contract bounds, ordered quartiles, and a
  // suggestion that stands exactly when the sample clears
  // its floors. Anything else is a payload no deployment
  // produced.
  let tag;
  try {
    tag = normalizePriceGuidanceTag(value.tag);
  } catch {
    badReadShape(
      'get_price_guidance', '"tag" is not a canonical label',
    );
  }
  const min = BigInt(value.min_amount_wei);
  const p25 = BigInt(value.p25_amount_wei);
  const median = BigInt(value.median_amount_wei);
  const p75 = BigInt(value.p75_amount_wei);
  const max = BigInt(value.max_amount_wei);
  const enough = value.sample_count
      >= LIMITS.priceGuidanceMinSample
    && value.distinct_buyers
      >= LIMITS.priceGuidanceMinDistinctBuyers;
  if (tag !== value.tag
    || value.scan_limit !== LIMITS.priceGuidanceScanLimit
    || value.scanned_deals > value.scan_limit
    || value.sample_count > value.scanned_deals
    || value.distinct_buyers > value.sample_count
    || value.distinct_sellers > value.sample_count
    || (value.sample_count === 0
      && (min !== 0n || median !== 0n || max !== 0n))
    || !(min <= p25 && p25 <= median
      && median <= p75 && p75 <= max)
    || value.enough_data !== enough
    || BigInt(value.suggested_amount_wei)
      !== (enough ? median : 0n)
    || BigInt(value.suggested_min_wei) !== (enough ? p25 : 0n)
    || BigInt(value.suggested_max_wei) !== (enough ? p75 : 0n)) {
    badReadShape(
      'get_price_guidance',
      'guidance statistics do not agree with each other',
    );
  }
  return value;
}

function checkRecommendedDealsRead(value) {
  checkObjectRead('get_recommended_deals', value, [
    ['address', 'address'],
    ['scanned_deals', 'count'],
    ['scan_limit', 'count'],
    ['history_deals', 'count'],
    ['interest_deals', 'count'],
    ['personalized', 'bool'],
    ['total', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
  ]);
  // The ranking must agree with itself the way the
  // contract computes it: the bounded scan window, a
  // personalized flag that matches the history counts,
  // and rows in score order carrying canonical tags and
  // reasons in their fixed order. Anything else is a
  // payload no deployment produced.
  if (!Array.isArray(value.recommendations)
    || value.scan_limit !== LIMITS.recommendationScanLimit
    || value.scanned_deals > value.scan_limit
    || value.limit > LIMITS.maxPageLimit
    || value.personalized
      !== (value.history_deals > 0
        || value.interest_deals > 0)
    || value.recommendations.length
      > Math.min(
        value.limit,
        Math.max(value.total - value.offset, 0),
      )) {
    badReadShape(
      'get_recommended_deals',
      'ranking header does not agree with itself',
    );
  }
  const seen = new Set();
  let previous = null;
  for (const row of value.recommendations) {
    checkObjectRead('get_recommended_deals row', row, [
      ['deal_id', 'count'],
      ['title', 'text'],
      ['buyer', 'address'],
      ['amount_wei', 'wei'],
      ['budget_min_wei', 'wei'],
      ['budget_max_wei', 'wei'],
      ['is_budget_range', 'bool'],
      ['score', 'count'],
      ['buyer_repeat_deals', 'count'],
      ['active_bid_count', 'count'],
      ['created_at', 'count'],
      ['listing_deadline', 'count'],
    ]);
    const tags = canonicalDealTags(row.tags);
    const matched = canonicalDealTags(row.matched_tags);
    if (seen.has(row.deal_id)
      || row.buyer.toLowerCase() === ZERO_ADDRESS
      || row.buyer.toLowerCase()
        === value.address.toLowerCase()
      || BigInt(row.amount_wei) === 0n
      || row.is_budget_range
        !== (row.budget_min_wei !== '0')
      || row.title !== row.title.normalize('NFC')
      || (row.is_budget_range
        && row.active_bid_count >= LIMITS.maxActiveBids)
      || row.score > 100
      || !Array.isArray(row.tags)
      || JSON.stringify(tags) !== JSON.stringify(row.tags)
      || !Array.isArray(row.matched_tags)
      || JSON.stringify(matched)
        !== JSON.stringify(row.matched_tags)
      || matched.some((tag) => !tags.includes(tag))
      || !Array.isArray(row.reasons)
      || row.reasons.some(
        (reason) => !RECOMMENDATION_REASONS.includes(reason),
      )
      || JSON.stringify(row.reasons) !== JSON.stringify(
        RECOMMENDATION_REASONS.filter(
          (reason) => row.reasons.includes(reason),
        ),
      )
      || (previous && (previous.score < row.score
        || (previous.score === row.score
          && (previous.created_at < row.created_at
            || (previous.created_at === row.created_at
              && previous.deal_id < row.deal_id)))))) {
      badReadShape(
        'get_recommended_deals',
        'recommendation rows do not agree with the ranking',
      );
    }
    seen.add(row.deal_id);
    previous = row;
  }
  return value;
}

function checkSavedSearchesRead(value) {
  checkObjectRead('get_saved_searches', value, [
    ['owner', 'address'],
    ['total', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
  ]);
  if (!Array.isArray(value.searches)
    || value.total > LIMITS.maxSavedSearches
    || value.searches.length > value.total
    || value.searches.length > value.limit) {
    badReadShape(
      'get_saved_searches',
      '"searches" is longer than "total", "limit" or the cap',
    );
  }
  const names = new Set();
  const criteria = new Set();
  for (const row of value.searches) {
    checkObjectRead('get_saved_searches row', row, [
      ['name', 'text'],
      ['query', 'text'],
      ['tag', 'text'],
      ['state', 'text'],
      ['sort', 'text'],
      ['min_amount_wei', 'wei'],
      ['max_amount_wei', 'wei'],
      ['created_at', 'count'],
      ['updated_at', 'count'],
    ]);
    // Every row is the canonical criteria the write stores,
    // under a name no other row carries, with criteria no
    // other row repeats and stamps that move together.
    // Anything else is a payload no deployment produced.
    let canonical;
    try {
      canonical = normalizeSavedSearch({
        name: row.name,
        query: row.query,
        tag: row.tag,
        state: row.state,
        sort: row.sort,
        minAmountWei: row.min_amount_wei,
        maxAmountWei: row.max_amount_wei,
      });
    } catch {
      badReadShape(
        'get_saved_searches row',
        'a saved search row is not canonical criteria',
      );
    }
    if (canonical.name !== row.name
      || canonical.query !== row.query
      || canonical.tag !== row.tag
      || canonical.state !== row.state
      || canonical.sort !== row.sort
      || canonical.min_amount_wei !== row.min_amount_wei
      || canonical.max_amount_wei !== row.max_amount_wei
      || row.created_at === 0
      || row.updated_at < row.created_at) {
      badReadShape(
        'get_saved_searches row',
        'a saved search row is not canonical criteria',
      );
    }
    const nameKey = row.name.toLowerCase();
    const identity = savedSearchCriteria(row);
    if (names.has(nameKey) || criteria.has(identity)) {
      badReadShape(
        'get_saved_searches row',
        'saved search rows repeat a name or criteria',
      );
    }
    names.add(nameKey);
    criteria.add(identity);
  }
  return value;
}

function checkBidsRead(value) {
  checkObjectRead('get_bids', value, [
    ['deal_id', 'count'],
    ['state', 'state'],
    ['budget_min_wei', 'wei'],
    ['budget_max_wei', 'wei'],
    ['is_budget_range', 'bool'],
    // Interface 27; absent on a pre-27 page.
    ['budget_excess_refunded_wei', 'wei', 'optional'],
    ['total', 'count'],
    ['active_count', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
  ]);
  if (!Array.isArray(value.bids)) {
    badReadShape('get_bids', '"bids" has the wrong type');
  }
  if (value.total > LIMITS.maxBidEntries
    || value.active_count > LIMITS.maxActiveBids
    || value.active_count > value.total
    || value.bids.length > value.total
    || value.bids.length > value.limit
    || value.is_budget_range !== (value.budget_min_wei !== '0')) {
    badReadShape(
      'get_bids',
      'counts disagree with the book, the page or the range',
    );
  }
  const seen = new Set();
  let activeInPage = 0;
  for (const row of value.bids) {
    checkObjectRead('get_bids row', row, [
      ['seller', 'address'],
      ['amount_wei', 'wei'],
      ['note', 'text'],
      ['status', 'state'],
      ['placed_at', 'count'],
      ['updated_at', 'count'],
      ['revisions', 'count'],
    ]);
    const seller = row.seller.toLowerCase();
    // One entry per seller, never the zero address, never a
    // zero price or an unknown status; a standing bid sits
    // inside the funded range. Anything else is a payload
    // no deployment produced.
    if (seen.has(seller) || seller === ZERO_ADDRESS
      || row.amount_wei === '0'
      || !BID_STATUSES.includes(row.status)) {
      badReadShape(
        'get_bids row',
        'bid rows are duplicated or name an impossible bid',
      );
    }
    if (row.status === 'active') {
      activeInPage += 1;
      const amount = BigInt(row.amount_wei);
      if (amount < BigInt(value.budget_min_wei)
        || amount > BigInt(value.budget_max_wei)) {
        badReadShape(
          'get_bids row',
          'a standing bid sits outside the budget range',
        );
      }
    }
    seen.add(seller);
  }
  if (activeInPage > value.active_count) {
    badReadShape(
      'get_bids',
      'the page holds more standing bids than active_count',
    );
  }
  return value;
}

function checkActivityRead(value) {
  return checkListRead('get_activity_page', value, (entry) => {
    checkObjectRead('get_activity_page entry', entry, [
      ['seq', 'count'],
      ['ts', 'count'],
      ['deal_id', 'index'],
      ['milestone_index', 'index'],
      ['action', 'state'],
      ['actor', 'address'],
      ['detail', 'text'],
    ]);
  });
}

function checkDealActivityRead(value) {
  checkObjectRead('get_deal_activity', value, [
    ['deal_id', 'count'],
    ['total', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
    ['complete', 'bool'],
  ]);
  if (!Array.isArray(value.entries)) {
    badReadShape('get_deal_activity', '"entries" has the wrong type');
  }
  if (value.entries.length > value.total
    || value.entries.length > value.limit
    || value.complete !== true) {
    badReadShape(
      'get_deal_activity',
      '"entries" is longer than "total" or "limit", or the '
        + 'on-chain trail does not stand complete',
    );
  }
  let previousSeq = -1;
  for (const entry of value.entries) {
    checkObjectRead('get_deal_activity entry', entry, [
      ['seq', 'count'],
      ['ts', 'count'],
      ['deal_id', 'count'],
      ['milestone_index', 'index'],
      ['action', 'state'],
      ['actor', 'address'],
      ['detail', 'text'],
    ]);
    // The trail is one deal's record in landing order: an
    // entry naming another deal, or a seq that does not
    // advance, is a payload no deployment produced.
    if (entry.deal_id !== value.deal_id || entry.seq <= previousSeq) {
      badReadShape(
        'get_deal_activity entry',
        'entries name another deal or do not advance by seq',
      );
    }
    previousSeq = entry.seq;
  }
  return value;
}

function checkRemindersRead(value) {
  checkObjectRead('get_deadline_reminders', value, [
    ['address', 'address'],
    ['now', 'count'],
    ['horizon_seconds', 'count'],
    ['total', 'count'],
    ['offset', 'count'],
    ['limit', 'count'],
  ]);
  if (!Array.isArray(value.reminders)) {
    badReadShape(
      'get_deadline_reminders', '"reminders" has the wrong type',
    );
  }
  if (value.reminders.length > value.total
    || value.reminders.length > value.limit
    || value.horizon_seconds > MAX_REMINDER_HORIZON_SECONDS) {
    badReadShape(
      'get_deadline_reminders',
      '"reminders" is longer than "total" or "limit", or the '
        + 'horizon is past the cap',
    );
  }
  let previousDeadline = -1;
  for (const row of value.reminders) {
    checkObjectRead('get_deadline_reminders row', row, [
      ['deal_id', 'count'],
      ['deal_title', 'text'],
      ['milestone_index', 'index'],
      ['milestone_title', 'text'],
      ['kind', 'state'],
      ['role', 'state'],
      ['actor', 'address'],
      ['counterparty', 'address'],
      ['action', 'state'],
      ['deadline', 'count'],
      ['overdue', 'bool'],
      ['urgency', 'state'],
      ['next_remind_at', 'count'],
      ['amount_wei', 'wei'],
      ['deal_state', 'text'],
      ['milestone_state', 'text'],
    ]);
    // The schedule is the queried party's own, soonest
    // first, with the fixed lead instants: a row naming
    // another actor, an unknown kind, a deadline out of
    // order or a remind_at that is not deadline-minus-leads
    // is a payload no deployment produced.
    const expectedRemindAt = REMINDER_LEAD_SECONDS
      .map((lead) => row.deadline - lead)
      .filter((instant) => instant > 0);
    if (!REMINDER_KINDS.includes(row.kind)
      || !['buyer', 'seller'].includes(row.role)
      || row.actor.toLowerCase() !== value.address.toLowerCase()
      || row.deadline < previousDeadline
      || !Number.isSafeInteger(row.seconds_remaining)
      || row.seconds_remaining !== row.deadline - value.now
      || !Array.isArray(row.remind_at)
      || row.remind_at.length !== expectedRemindAt.length
      || row.remind_at.some(
        (instant, i) => instant !== expectedRemindAt[i],
      )) {
      badReadShape(
        'get_deadline_reminders row',
        'reminder rows are inconsistent with the schedule',
      );
    }
    previousDeadline = row.deadline;
  }
  return value;
}

function accountFactory(sdk) {
  if (typeof sdk?.createAccount === 'function') return sdk.createAccount;
  if (typeof sdk?.privateKeyToAccount === 'function') return sdk.privateKeyToAccount;
  if (typeof sdk?.accounts?.createAccount === 'function') {
    return sdk.accounts.createAccount;
  }
  fail(
    'unexpected genlayer-js exports: createAccount not found; ' +
      'check the installed version (sdk/package.json pins 2.2.1)',
    'bad_sdk',
  );
}

function checkPrivateKeyShape(privateKey) {
  if (typeof privateKey !== 'string') {
    fail(
      'privateKey is not a 32-byte hex value', 'bad_key',
      { param: 'privateKey' },
    );
  }
  const text = privateKey.trim();
  const hex = text.startsWith('0x') || text.startsWith('0X') ? text.slice(2) : text;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    fail(
      'privateKey is not a 32-byte hex value', 'bad_key',
      { param: 'privateKey' },
    );
  }
  // Shape is not validity: zero and values at or past the
  // secp256k1 curve order are not keys any signer can use,
  // and refusing them here fails the same way whether or
  // not genlayer-js is installed to derive (or reject) an
  // address from them.
  const scalar = BigInt(`0x${hex}`);
  const curveOrder =
    0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  if (scalar === 0n || scalar >= curveOrder) {
    fail(
      'privateKey is not a valid secp256k1 secret', 'bad_key',
      { param: 'privateKey' },
    );
  }
  return hex;
}

export function accountFromPrivateKey(sdk, privateKey) {
  const hex = checkPrivateKeyShape(privateKey);
  let account;
  try {
    account = accountFactory(sdk)(`0x${hex.toLowerCase()}`);
  } catch (error) {
    if (error instanceof AgentEscrowError) throw error;
    fail('genlayer-js did not derive an address from the supplied key', 'bad_key', {
      param: 'privateKey', cause: error,
    });
  }
  if (!account || typeof account.address !== 'string'
    || !ADDRESS_RE.test(account.address)) {
    fail('genlayer-js did not derive an address from the supplied key', 'bad_key', { param: 'privateKey' });
  }
  // A derived address with a broken checksum means the SDK
  // returned something unexpected; do not sign as it.
  checkAddress(account.address, 'account address');
  return account;
}

function makeChainClient(sdk, network, rpcUrl, account) {
  const base = sdk?.chains?.[network.chainExport];
  if (typeof sdk?.createClient !== 'function' || !base) {
    fail(
      `unexpected genlayer-js exports: createClient/${network.chainExport} ` +
        'not found; check the installed version (sdk/package.json pins 2.2.1)',
      'bad_sdk',
    );
  }
  if (Number(base.id) !== network.chainId) {
    fail(
      `${network.chainExport} preset reports chain ID ${base.id}, expected ` +
        `${network.chainId}; refusing to sign against a mismatched preset`,
      'bad_sdk',
    );
  }
  const chain = rpcUrl
    ? { ...base, rpcUrls: { default: { http: [rpcUrl] } } }
    : base;
  try {
    return sdk.createClient(account ? { chain, account } : { chain });
  } catch (error) {
    throw wrapError(error, 'bad_sdk');
  }
}

async function loadSdk() {
  try {
    return await import('genlayer-js');
  } catch {
    // In this repository the backend and deployment scripts pin the
    // same genlayer-js version; reuse an installed copy so the SDK
    // works before its own `npm install`.
  }
  try {
    const { createRequire } = await import('node:module');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const sdkDir = dirname(dirname(fileURLToPath(import.meta.url)));
    for (const sibling of ['backend', 'scripts']) {
      try {
        const requireFrom = createRequire(join(sdkDir, '..', sibling, 'package.json'));
        return await import(requireFrom.resolve('genlayer-js'));
      } catch {
        // try the next sibling
      }
    }
  } catch {
    // fall through to the install hint
  }
  fail(
    'genlayer-js is not installed. Run `npm install` in sdk/ and retry.',
    'missing_dependency',
  );
}

// A fee estimate is only usable in the shape genlayer-js
// promises (TransactionFeeEstimate): an object carrying a
// distribution and a non-negative feeValue, with
// messageAllocations an array when present. Anything else --
// null, a missing field, a feeValue that is not a whole
// non-negative amount -- is a failed estimate, never a set of
// undefined fee fields handed to writeContract to fail (or
// worse, send) in some shape nobody approved.
function checkFeeEstimate(estimate, what) {
  const feeValue = estimate?.feeValue;
  // Past uint256 (78 digits, its longest spelling) the
  // estimate is malformed, not a fee -- the bound the web
  // form's feeEstimateWei already holds: an unbounded digit
  // string was handed to writeContract as the fee nobody
  // approved, at whatever length the transport chose.
  const feeOk = (typeof feeValue === 'bigint'
      && feeValue >= 0n && feeValue <= LIMITS.maxWei)
    || (typeof feeValue === 'number'
      && Number.isSafeInteger(feeValue) && feeValue >= 0)
    || (typeof feeValue === 'string' && feeValue.length <= 78
      && /^\d+$/.test(feeValue) && BigInt(feeValue) <= LIMITS.maxWei);
  if (!isPlainObject(estimate)
    || estimate.distribution === undefined
    || estimate.distribution === null
    || !feeOk
    || (estimate.messageAllocations !== undefined
      && !Array.isArray(estimate.messageAllocations))) {
    fail(
      `${what} returned a malformed fee estimate (expected an ` +
        'object with distribution and a non-negative feeValue); ' +
        'nothing was sent',
      'fee_estimate_failed',
      { broadcast: false },
    );
  }
  return estimate;
}

async function feesForWrite(client, base) {
  try {
    const estimate = checkFeeEstimate(
      await client.estimateTransactionFeesForWrite(base),
      'estimateTransactionFeesForWrite',
    );
    return {
      distribution: estimate.distribution,
      messageAllocations: estimate.messageAllocations,
      feeValue: estimate.feeValue,
    };
  } catch (error) {
    // A write-specific estimate that fails because the call
    // itself would revert must stop the send: falling back to
    // the generic estimate would broadcast a known-reverting
    // transaction and burn the fee. Only transport/shape
    // failures fall back to the generic estimate.
    if (/revert|only a listed|buyer cannot|listing has expired|budget-range|deal does not exist|not waiting for|minimum (successful|weighted|distinct)/i
      .test(sanitizeErrorMessage(error))) {
      throw wrapError(error, 'fee_estimate_failed', { broadcast: false });
    }
    let estimate;
    try {
      estimate = checkFeeEstimate(
        await client.estimateTransactionFees(
          base?.signal ? { signal: base.signal } : undefined,
        ),
        'estimateTransactionFees',
      );
    } catch (fallbackError) {
      throw wrapError(fallbackError, 'fee_estimate_failed', { broadcast: false });
    }
    return {
      distribution: estimate.distribution,
      feeValue: estimate.feeValue,
      estimateWarning: sanitizeErrorMessage(error),
    };
  }
}

// Finalization is not success: a transaction can finalize with
// FINISHED_WITH_ERROR (contract revert), TIMEOUT,
// NONDET_DISAGREE or DETERMINISTIC_VIOLATION, in which case
// nothing took effect. Success is reported only on a verified
// FINISHED_WITH_RETURN execution result (mirrors the web UI's
// receipt check); a missing/unknown result is "unconfirmed",
// never success and never a plain failure that invites a resend.
const EXECUTION_RESULT_NAMES = {
  0: 'NOT_VOTED',
  1: 'FINISHED_WITH_RETURN',
  2: 'FINISHED_WITH_ERROR',
  3: 'TIMEOUT',
  4: 'NONDET_DISAGREE',
  5: 'DETERMINISTIC_VIOLATION',
};
const EXECUTION_FAILURE_NAMES = new Set([
  'FINISHED_WITH_ERROR',
  'TIMEOUT',
  'NONDET_DISAGREE',
  'DETERMINISTIC_VIOLATION',
]);
const CONSENSUS_FAILURE_NAMES = new Set([
  'DISAGREE',
  'MAJORITY_DISAGREE',
  'NO_MAJORITY',
  'MAJORITY_TIMEOUT',
  'DETERMINISTIC_VIOLATION',
]);
const CONSENSUS_RESULT_NAMES = {
  0: 'IDLE',
  1: 'MAJORITY_AGREE',
  2: 'MAJORITY_DISAGREE',
  3: 'MAJORITY_TIMEOUT',
  4: 'DETERMINISTIC_VIOLATION',
  5: 'NO_MAJORITY',
};

// Receipt enum names arrive in the chain's spelling, but the
// transport layers between here and the chain do not all
// preserve case or padding. Normalize before comparing, so a
// verified outcome is never reported unconfirmed (or a
// consensus failure read as success) over casing alone.
function normalizedEnumName(value) {
  return typeof value === 'string' && value.trim()
    ? value.trim().toUpperCase()
    : null;
}

export function executionResultName(receipt) {
  if (!isPlainObject(receipt)) return null;
  const named = normalizedEnumName(receipt.txExecutionResultName);
  const numeric = receipt.txExecutionResult;
  const fromNumeric = (typeof numeric === 'number'
      || typeof numeric === 'bigint'
      || (typeof numeric === 'string' && /^\d+$/.test(numeric)))
    ? EXECUTION_RESULT_NAMES[Number(numeric)] || null
    : null;
  // Name and number disagreeing is a malformed transport: the
  // numeric chain value wins, so a RETURN name can never mask
  // a FINISHED_WITH_ERROR number.
  if (named && fromNumeric && named !== fromNumeric) return fromNumeric;
  return named || fromNumeric
    || normalizedEnumName(receipt.executionResult);
}

function consensusResultName(receipt) {
  if (!isPlainObject(receipt)) return null;
  const named = normalizedEnumName(receipt.resultName);
  const numeric = receipt.result;
  const fromNumeric = (typeof numeric === 'number'
      || typeof numeric === 'bigint'
      || (typeof numeric === 'string' && /^\d+$/.test(numeric)))
    ? CONSENSUS_RESULT_NAMES[Number(numeric)] || null
    : null;
  if (named && fromNumeric && named !== fromNumeric) return fromNumeric;
  return named || fromNumeric;
}

function receiptErrorDetail(receipt) {
  try {
    const leaders = receipt?.consensus_data?.leader_receipt;
    const first = Array.isArray(leaders) ? leaders[0] : null;
    const raw = first
      && (first.genvm_result || first.execution_result || first.result);
    const text = typeof raw === 'string'
      ? raw
      : (raw && typeof raw === 'object'
        ? String(raw.error || raw.message || raw.stderr || '')
        : '');
    // Sanitized like every other message leaving this
    // module: the leader's error text can embed the
    // endpoint it fetched (key and all), and this detail
    // rides inside the execution_failed message.
    return truncateText(sanitizeErrorMessage(text), 180);
  } catch {
    return '';
  }
}

function receiptIsFinalized(receipt) {
  if (!isPlainObject(receipt)) return false;
  if (normalizedEnumName(receipt.lifecycle?.state) === 'FINALIZED') {
    return true;
  }
  const status = receipt.statusName ?? receipt.status;
  if (status === undefined || status === null) return null; // not stated
  // The numeric status may arrive as a bigint (u256-flavoured
  // transports) or a digit string, not only a JS number.
  if (typeof status === 'bigint') return status === 7n;
  return status === 7 || status === '7'
    || normalizedEnumName(status) === 'FINALIZED';
}

// Classify a finalized receipt. Returns
// { succeeded, executionResult, consensusResult } on verified
// success; throws AgentEscrowError (carrying hash/broadcast)
// for a verified execution failure or an unconfirmed outcome.
export function assertExecutionSucceeded(receipt, { hash, explorerUrl } = {}) {
  const executionResult = executionResultName(receipt);
  const consensusResult = consensusResultName(receipt);
  const context = {
    hash,
    broadcast: true,
    explorerUrl,
    executionResult,
    consensusResult,
  };
  if (executionResult === 'FINISHED_WITH_RETURN'
    && receiptIsFinalized(receipt) !== false
    && !CONSENSUS_FAILURE_NAMES.has(consensusResult)) {
    return { succeeded: true, executionResult, consensusResult };
  }
  if (EXECUTION_FAILURE_NAMES.has(executionResult)
    || CONSENSUS_FAILURE_NAMES.has(consensusResult)) {
    const detail = receiptErrorDetail(receipt);
    fail(
      `transaction ${hash} finalized but execution failed ` +
        `(${executionResult || consensusResult}), so it did not take ` +
        'effect; review the current state before deciding what to ' +
        `do next -- do not resend blindly${detail ? `: ${detail}` : ''}`,
      'execution_failed',
      { ...context, succeeded: false, executionFailed: true, noRetry: true },
    );
  }
  fail(
    `transaction ${hash} was broadcast but its execution result ` +
      'could not be verified; track it by hash instead of resending',
    'execution_unconfirmed',
    { ...context, succeeded: null, unconfirmed: true, noRetry: true },
  );
}

const CLIENT_FIELDS = [
  'contractAddress', 'network', 'rpcUrl', 'account', 'readClient', 'writeClient',
  'timeoutMs', 'maxReadRetries', 'onReadRetry',
];

const REQUIREMENT_FIELDS = [
  'minCompleted', 'minWeightedAvg', 'minDistinctBuyers',
  'minSuccessfulScoredAmountWei',
];

const PLAN_FIELDS = [
  'contractAddress', 'network', 'chainId', 'from', 'method',
  'functionName', 'args', 'argTypes', 'valueWei', 'valueGen',
];

// One spec per write method: the input fields planWrite accepts
// (anything else is rejected), the contract function(s) it may
// plan with their argument types, and whether it escrows value.
// executePlan checks a plan against the same table.
const S = 'string';
const B = 'bigint';
const AMOUNT_FIELDS = ['amountWei', 'amountGen', 'amount'];
const WINDOW_FIELDS = ['deliveryWindow', 'reviewWindow'];
const DEAL_FIELD = ['dealId'];
const MILESTONE_FIELDS_INPUT = ['dealId', 'milestoneIndex'];
const WRITE_SPECS = {
  createDeal: {
    fields: ['seller', 'title', 'criteria', ...AMOUNT_FIELDS, ...WINDOW_FIELDS],
    variants: { create_deal: [S, S, S, B, B] },
    payable: true,
  },
  createMilestoneDeal: {
    fields: [
      'seller', 'title', 'criteria', 'milestones',
      ...AMOUNT_FIELDS, ...WINDOW_FIELDS,
    ],
    variants: { create_milestone_deal: [S, S, S, S, B, B] },
    payable: true,
  },
  createOpenDeal: {
    fields: [
      'title', 'criteria', 'milestones', ...AMOUNT_FIELDS,
      ...WINDOW_FIELDS, 'listingWindow', 'requirements',
      // Budget range (interface 13): amountGen / amountWei
      // funds the top of the range, budgetMinGen /
      // budgetMinWei names its bottom.
      'budgetMinGen', 'budgetMinWei',
    ],
    variants: {
      create_open_deal: [S, S, S, B, B],
      create_open_deal_with_listing_window: [S, S, S, B, B, B],
      create_open_deal_with_requirements: [S, S, S, B, B, B, B, B, B, B],
      create_open_deal_with_budget_range:
        [S, S, S, B, B, B, B, B, B, B, B],
    },
    payable: true,
  },
  // Budget-range bids (interface 13): place / revise one
  // bid inside the funded range, withdraw it, or (buyer)
  // accept one seller's standing bid at their price.
  placeBid: {
    fields: ['dealId', ...AMOUNT_FIELDS, 'note'],
    variants: { place_bid: [B, B, S] },
  },
  withdrawBid: { fields: DEAL_FIELD, variants: { withdraw_bid: [B] } },
  acceptBid: {
    // Interface 24: the acceptance names the exact bid
    // read -- its price and revision count -- so a
    // revision landing after the read reverts instead of
    // assigning unseen terms.
    fields: [
      'dealId', 'seller', 'expectedAmountWei',
      'expectedAmountGen', 'expectedBidRevision',
    ],
    variants: { accept_bid: [B, S, B, B] },
  },
  rejectBid: {
    // Interface 25: the decline names the exact bid read
    // the same way, so a revision landing after the read
    // reverts instead of rejecting unseen terms; the
    // entry stays marked rejected and its active slot
    // frees at once.
    fields: [
      'dealId', 'seller', 'expectedAmountWei',
      'expectedAmountGen', 'expectedBidRevision',
    ],
    variants: { reject_bid: [B, S, B, B] },
  },
  acceptOpenDeal: { fields: DEAL_FIELD, variants: { accept_open_deal: [B] } },
  acceptDeal: { fields: DEAL_FIELD, variants: { accept_deal: [B] } },
  rejectDeal: { fields: DEAL_FIELD, variants: { reject_deal: [B] } },
  continueDeal: { fields: DEAL_FIELD, variants: { continue_deal: [B] } },
  terminateDeal: { fields: DEAL_FIELD, variants: { terminate_deal: [B] } },
  cancelDeal: { fields: DEAL_FIELD, variants: { cancel_deal: [B] } },
  requestCancel: { fields: DEAL_FIELD, variants: { request_cancel: [B] } },
  withdrawCancelRequest: {
    fields: DEAL_FIELD,
    variants: { withdraw_cancel_request: [B] },
  },
  approveCancel: { fields: DEAL_FIELD, variants: { approve_cancel: [B] } },
  sellerAbandon: { fields: DEAL_FIELD, variants: { seller_abandon: [B] } },
  expireListing: { fields: DEAL_FIELD, variants: { expire_listing: [B] } },
  expireSellerAccept: {
    fields: DEAL_FIELD,
    variants: { expire_seller_accept: [B] },
  },
  expirePause: { fields: DEAL_FIELD, variants: { expire_pause: [B] } },
  extendDeliveryDeadline: {
    fields: [...MILESTONE_FIELDS_INPUT, 'extension', 'extensionSeconds'],
    variants: { extend_delivery_deadline: [B, B, B] },
  },
  extendReviewDeadline: {
    fields: [...MILESTONE_FIELDS_INPUT, 'extension', 'extensionSeconds'],
    variants: { extend_review_deadline: [B, B, B] },
  },
  submitDelivery: {
    fields: [...MILESTONE_FIELDS_INPUT, 'url', 'note'],
    variants: { submit_delivery: [B, B, S, S] },
  },
  submitDeliveryWithEvidence: {
    fields: [...MILESTONE_FIELDS_INPUT, 'url', 'note', 'extraUrls', 'files'],
    variants: { submit_delivery_with_evidence: [B, B, S, S, S, S] },
  },
  acceptDelivery: {
    fields: [...MILESTONE_FIELDS_INPUT, 'expectedDeliveryVersion'],
    variants: { accept_delivery: [B, B, B] },
  },
  releasePartial: {
    fields: [
      ...MILESTONE_FIELDS_INPUT, 'sellerPercent',
      'expectedDeliveryVersion',
    ],
    variants: { release_partial: [B, B, B, B] },
  },
  requestRevision: {
    fields: [...MILESTONE_FIELDS_INPUT, 'note', 'expectedDeliveryVersion'],
    variants: { request_revision: [B, B, S, B] },
  },
  disputeDelivery: {
    fields: [...MILESTONE_FIELDS_INPUT, 'reason', 'expectedDeliveryVersion'],
    variants: { dispute_delivery: [B, B, S, B] },
  },
  respondToDispute: {
    fields: [...MILESTONE_FIELDS_INPUT, 'response'],
    variants: { respond_to_dispute: [B, B, S] },
  },
  replyToDisputeResponse: {
    fields: [...MILESTONE_FIELDS_INPUT, 'reply'],
    variants: { reply_to_dispute_response: [B, B, S] },
  },
  // Written buyer review of a recorded result, and the
  // seller's one reply (interface 8): both immutable, each
  // inside its 90-day window, neither moves a reputation
  // number.
  leaveReview: {
    fields: [...MILESTONE_FIELDS_INPUT, 'text'],
    variants: { leave_review: [B, B, S] },
  },
  replyToReview: {
    fields: [...MILESTONE_FIELDS_INPUT, 'reply'],
    variants: { reply_to_review: [B, B, S] },
  },
  withdrawDispute: {
    fields: MILESTONE_FIELDS_INPUT,
    variants: { withdraw_dispute: [B, B] },
  },
  proposeSettlement: {
    fields: [...MILESTONE_FIELDS_INPUT, 'sellerPercent'],
    variants: { propose_settlement: [B, B, B] },
  },
  acceptSettlement: {
    fields: [
      ...MILESTONE_FIELDS_INPUT, 'expectedPercent', 'expectedSettlementNonce',
    ],
    variants: { accept_settlement: [B, B, B, B] },
  },
  revokeSettlement: {
    fields: MILESTONE_FIELDS_INPUT,
    variants: { revoke_settlement: [B, B] },
  },
  // Anyone may trigger the payout; the funds can only go to
  // the payee they were credited to, so the sole argument is
  // that payee -- there is no amount or recipient to redirect.
  withdrawPayments: {
    fields: ['payee'],
    variants: { withdraw_payments: [S] },
  },
  // Saved-seller bookmark (interface 10): the seller is the
  // whole call -- following reserves nothing and moves no
  // funds, so there is no amount to redirect.
  followSeller: {
    fields: ['seller'],
    variants: { follow_seller: [S] },
  },
  unfollowSeller: {
    fields: ['seller'],
    variants: { unfollow_seller: [S] },
  },
  judgeDelivery: {
    fields: MILESTONE_FIELDS_INPUT,
    variants: { judge_delivery: [B, B] },
  },
  claimTimeout: {
    fields: MILESTONE_FIELDS_INPUT,
    variants: { claim_timeout: [B, B] },
  },
  // Bulk deal actions (interface 14): one action over up
  // to 20 deals, best-effort per item on-chain.
  batchDealActions: {
    fields: ['action', 'items'],
    variants: { batch_deal_actions: [S, S] },
  },
  // Seller availability (interface 15): mark yourself
  // unavailable for new work until an instant (or for a
  // duration), with an optional public note, or clear the
  // mark early. No funds move either way.
  setSellerAvailability: {
    fields: ['unavailableUntil', 'unavailableFor', 'note'],
    variants: { set_seller_availability: [B, S] },
  },
  clearSellerAvailability: {
    fields: [],
    variants: { clear_seller_availability: [] },
  },
  // Buyer spending limits (interface 16): cap your own
  // per-deal and rolling-24-hour funded amounts (zero or
  // absent disables a dimension), or clear both caps.
  // Lowering lands at once; raising or clearing pends 24
  // hours on-chain. No funds move either way.
  setBuyerSpendingLimits: {
    fields: [
      'perDealMaxWei', 'perDealMaxGen',
      'windowMaxWei', 'windowMaxGen',
    ],
    variants: { set_buyer_spending_limits: [B, B] },
  },
  clearBuyerSpendingLimits: {
    fields: [],
    variants: { clear_buyer_spending_limits: [] },
  },
  // Deal category tags (interface 17): classify your own
  // live deal with up to five canonical labels; an empty
  // list clears them. No funds move either way.
  setDealTags: {
    fields: ['dealId', 'tags'],
    variants: { set_deal_tags: [B, S] },
  },
  // Saved searches (interface 18): save or revise one of
  // your named board filters, or delete it by name. No
  // funds move either way.
  saveSearch: {
    fields: SAVED_SEARCH_FIELDS,
    variants: { save_search: [S, S, S, S, S, B, B] },
  },
  deleteSavedSearch: {
    fields: ['name'],
    variants: { delete_saved_search: [S] },
  },
};

export class AgentEscrowClient {
  constructor(options = {}) {
    checkFields(options, CLIENT_FIELDS, 'client options');
    const {
      contractAddress,
      network = 'studio-next',
      rpcUrl,
      account = null,
      readClient = null,
      writeClient = null,
      timeoutMs,
      maxReadRetries,
      onReadRetry,
    } = options;
    // Client-level defaults (the Stripe SDK shape): a deadline
    // and a read-retry budget set once, instead of repeated on
    // every call where one forgotten timeoutMs hangs forever.
    // A per-call option still wins over the client default.
    this.timeoutMs = checkTimeoutMs(timeoutMs);
    this.maxReadRetries = checkMaxReadRetries(maxReadRetries);
    this.onReadRetry = checkOnReadRetry(onReadRetry);
    this.network = resolveNetwork(network);
    if (contractAddress === undefined) {
      const known = KNOWN_DEPLOYMENTS[this.network.key];
      if (!known) {
        fail(
          `no known Agent Escrow deployment on ${this.network.key}; ` +
            'pass contractAddress explicitly (the Studio Next ' +
            'address is never used as a default on another network)',
          'missing_contract',
        );
      }
      this.contractAddress = known;
    } else {
      this.contractAddress = checkAddress(contractAddress, 'contractAddress');
    }
    this.rpcUrl = checkRpcUrl(rpcUrl);
    if (account !== null) {
      if (!isPlainObject(account)) fail('account must be an object', 'bad_client');
      checkAddress(account.address, 'account address');
    }
    for (const [name, client] of [['readClient', readClient], ['writeClient', writeClient]]) {
      if (client !== null && (typeof client !== 'object' || !client)) {
        fail(`${name} must be a chain client object`, 'bad_client');
      }
    }
    // Fail at construction, not at signing time, when the
    // injected write client would sign as someone else.
    // executePlan re-checks, in case either side is swapped
    // after construction.
    checkWriteClientSigner(account, writeClient);
    this.account = account;
    this.readClient = readClient;
    this.writeClient = writeClient;
    // Duplicate-write guard, per client instance (reuse one
    // client per account for it to mean anything): plans in
    // flight by fingerprint, plans already broadcast by
    // fingerprint, and the tail of this account's write queue.
    this._inflightPlans = new Map();
    this._executedPlans = new Map();
    this._writeQueueTail = Promise.resolve();
  }

  get address() {
    return this.account?.address || null;
  }

  requireAccount() {
    if (!this.account || !this.writeClient) {
      fail(
        'this client is read-only; pass privateKey (from your secret ' +
          'store) to createAgentEscrowClient to enable writes',
        'read_only',
      );
    }
    return this.account;
  }

  // options: { timeoutMs, signal, maxReadRetries, onReadRetry } -- see
  // startOperation. A stopped read throws code 'timeout' or
  // 'aborted'. timeoutMs / maxReadRetries fall back to the
  // client-level defaults when the call does not set them.
  //
  // Reads are idempotent, so a transient RPC failure is
  // retried a bounded number of times (3 attempts total,
  // jittered backoff honouring Retry-After) inside the same
  // deadline: timeoutMs / signal bound the whole call, retries
  // included, and a stop during the backoff ends the call
  // instead of firing one more attempt. Only allowlisted
  // transient failures retry (see isRetryableReadError). When
  // a deadline exists, the operation's AbortSignal is handed
  // to the read client, so a transport that honours it
  // cancels the underlying request on timeout/abort instead
  // of leaving it running behind the race.
  //
  // _readRaw returns the transport value untouched; read()
  // additionally parses a JSON string. The split matters for
  // get_claimable, whose decimal-wei string JSON.parse would
  // turn into a precision-losing number (1 GEN is 10^18 wei).
  async read(functionName, args = [], options = {}) {
    return parseMaybe(await this._readRaw(functionName, args, options));
  }

  async _readRaw(functionName, args = [], options = {}) {
    // Fail closed like every other input: a non-string
    // function name or non-array args would otherwise reach
    // the transport and fail there in an unshaped way (or,
    // with a lenient fake, silently read something else).
    if (typeof functionName !== 'string' || !functionName.trim()
      || functionName.trim() !== functionName
      || /\s/.test(functionName)) {
      // Surrounding or embedded whitespace is a paste error,
      // not a contract function name; sending it as written
      // would fail inside the transport in an unshaped way.
      fail(
        'functionName must be a non-empty string without whitespace',
        'bad_input',
      );
    }
    if (!Array.isArray(args)) {
      fail('args must be an array', 'bad_input');
    }
    const call = checkCallOptions(
      options,
      ['timeoutMs', 'signal', 'maxReadRetries', 'onReadRetry'],
      'read options',
    );
    if (call.timeoutMs === undefined) call.timeoutMs = this.timeoutMs;
    const maxRetries = call.maxReadRetries ?? this.maxReadRetries
      ?? READ_MAX_RETRIES;
    const onReadRetry = call.onReadRetry ?? this.onReadRetry;
    if (!this.readClient || typeof this.readClient.readContract !== 'function') {
      fail(
        'read client is not configured (readContract missing)',
        'bad_client',
      );
    }
    const stopped = (reason) => stoppedError(
      reason,
      call,
      reason === 'timeout'
        ? `read timed out after ${call.timeoutMs} ms; the underlying ` +
          'request may still complete'
        : 'read aborted; the underlying request may still complete',
    );
    const operation = startOperation(call);
    try {
      for (let attempt = 0; ; attempt += 1) {
        operation.throwIfStopped(stopped);
        try {
          const raw = await operation.race(
            this.readClient.readContract({
              address: this.contractAddress,
              functionName,
              args,
              ...(operation.hasDeadline
                ? { signal: operation.signal }
                : {}),
            }),
            stopped,
          );
          return raw;
        } catch (error) {
          if (error instanceof AgentEscrowError) throw error;
          if (attempt >= maxRetries || !isRetryableReadError(error)) {
            // retryable says whether this failure shape is
            // transient (budget exhausted or disabled) or
            // deterministic, and attempts how many tries were
            // made -- callers should not have to re-derive
            // either from the wrapped cause's message.
            throw wrapError(error, 'read_failed', {
              retryable: isRetryableReadError(error),
              attempts: attempt + 1,
            });
          }
          const delayMs = readRetryDelayMs(attempt, error);
          if (onReadRetry) {
            try {
              onReadRetry({
                functionName,
                attempt: attempt + 1,
                nextAttempt: attempt + 2,
                maxRetries,
                delayMs: Math.round(delayMs),
                // Sanitized like every message leaving this
                // module: the raw error can embed the RPC
                // endpoint (and its key) a logger would print.
                error: sanitizeErrorMessage(error),
              });
            } catch {
              // Observability hooks never change the outcome.
            }
          }
          // Not unref'd: this timer may be the only handle
          // left in a short-lived script awaiting the read,
          // and the call must settle rather than the process
          // exiting mid-retry.
          await operation.race(
            new Promise((resolve) => { setTimeout(resolve, delayMs); }),
            stopped,
          );
        }
      }
    } finally {
      operation.dispose();
    }
  }

  // Object-shaped reads validate the top-level object and its
  // key fields (see checkObjectRead); a malformed payload
  // rejects with code 'read_failed', retryable: false.
  stats(options) {
    return this.read('get_stats', [], options).then(checkStatsRead);
  }

  // Capability probe: one get_stats read, answered as the
  // feature set this deployment supports (see
  // capabilitiesFromStats). Probe once at startup and gate
  // the newer actions on it, instead of offering writes the
  // deployment can only revert. Read options
  // (timeoutMs / signal / maxReadRetries / onReadRetry)
  // apply as for stats().
  async capabilities(options) {
    return capabilitiesFromStats(await this.stats(options));
  }

  // Probe, then assert a feature (name or minimum interface
  // version) is available; resolves with the capability set,
  // or throws 'unsupported_interface' before anything is
  // planned or sent. Each call probes afresh -- cache the
  // capabilities() result and use assertInterfaceVersion()
  // when asserting repeatedly against one probe.
  async assertInterface(requirement, options) {
    // Validate the requirement before the probe read, so a
    // mistyped feature name fails as itself instead of after
    // (or masked by) a network round trip.
    resolveInterfaceRequirement(requirement);
    return assertInterfaceVersion(
      await this.capabilities(options), requirement,
    );
  }

  deal(dealId, options) {
    const id = checkId(dealId);
    return this.read('get_deal', [id], options)
      .then((value) => checkDealRead('get_deal', value));
  }

  // The reusable creation terms of one deal
  // (get_deal_template, interface 7): what a repeat deal or
  // re-posted listing prefills from. Deployments that predate
  // the view reject the read; buildDealTemplate(deal) derives
  // the same terms from the deal view and works everywhere,
  // and templateCreateInput turns either into a create input.
  dealTemplate(dealId, options) {
    const id = checkId(dealId);
    return this.read('get_deal_template', [id], options)
      .then(checkDealTemplateRead);
  }

  pageArgs(page) {
    checkFields(page, ['offset', 'limit'], 'pagination');
    const { offset = 0, limit = 50 } = page;
    const checkedLimit = checkUint(limit, 'limit');
    if (checkedLimit < 1n || checkedLimit > BigInt(LIMITS.maxPageLimit)) {
      fail(
        `limit must be between 1 and ${LIMITS.maxPageLimit}`,
        'bad_input',
      );
    }
    const checkedOffset = checkUint(offset, 'offset');
    if (checkedOffset > LIMITS.maxWei) {
      // offset is a uint256 contract argument; past the
      // maximum it cannot be encoded, so refuse it here
      // instead of failing inside the RPC layer.
      fail('offset exceeds the uint256 maximum', 'bad_input');
    }
    return [checkedOffset, checkedLimit];
  }

  deals(page = {}, options) {
    return this.read('get_deals', this.pageArgs(page), options)
      .then((value) => checkListRead(
        'get_deals', value,
        (item) => checkDealRead('get_deals entry', item),
      ));
  }

  openDeals(page = {}, options) {
    return this.read('get_open_deals_page', this.pageArgs(page), options)
      .then((value) => checkListRead(
        'get_open_deals_page', value,
        (item) => checkDealRead('get_open_deals_page entry', item),
      ));
  }

  // The per-user views tolerate the zero address, matching the
  // contract: a listed deal's seller is the zero address until
  // someone accepts, and querying it simply matches nothing /
  // reports empty stats instead of erroring.
  dealsByUser(address, page = {}, options) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    return this.read('get_deals_by_user_page', [
      checked,
      ...this.pageArgs(page),
    ], options).then((value) => checkListRead(
      'get_deals_by_user_page', value,
      (item) => checkDealRead('get_deals_by_user_page entry', item),
    ));
  }

  sellerStats(address, options) {
    const checked = checkAddress(address, 'seller', { allowZero: true });
    return this.read('get_seller_stats', [checked], options)
      .then(checkSellerStatsRead);
  }

  // Buyer conduct counters (cancellations, review-window
  // lapses released to the seller, disputes opened / lost /
  // withdrawn), so a seller can judge who they are dealing
  // with before accepting work. The zero address is accepted,
  // matching the contract; an unknown buyer reads all zeros.
  // Deployments that predate get_buyer_stats reject the read.
  buyerStats(address, options) {
    const checked = checkAddress(address, 'buyer', { allowZero: true });
    return this.read('get_buyer_stats', [checked], options)
      .then(checkBuyerStatsRead);
  }

  // The on-chain milestone ledger for one address
  // (get_user_statement, interface 6): rows page with
  // offset/limit, totals always cover the whole history.
  // Deployments that predate the view reject the read;
  // exportStatement below derives the same rows from the
  // per-user deal pages and works everywhere.
  statement(address, page = {}, options) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    return this.read('get_user_statement', [
      checked,
      ...this.pageArgs(page),
    ], options).then(checkStatementRead);
  }

  // Full statement export for one address: walk every
  // per-user deal page and build the ledger locally, with
  // optional role / created-date filters (totals cover the
  // rows kept). Works against any deployment, including the
  // older live one. Read options (timeoutMs, signal,
  // maxReadRetries, onReadRetry, maxItems) apply per page,
  // as on allDealsByUser.
  async exportStatement(address, options = {}) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    const {
      role, createdFrom, createdTo, ...readOptions
    } = options ?? {};
    // Validate the filters before the first page read, so a
    // typo fails without a network round trip.
    checkStatementOptions(
      { role, createdFrom, createdTo }, 'exportStatement',
    );
    const deals = await this.allDealsByUser(
      checked, { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildStatement(deals, checked, {
      role, createdFrom, createdTo,
    });
  }

  // The written buyer reviews of a seller, newest first
  // (get_seller_reviews, interface 8): one row per reviewed
  // milestone with the recorded outcome and overall percent
  // beside the text and the seller's reply. Deployments that
  // predate the view reject the read; exportSellerReviews
  // below derives the same rows from the per-user deal pages
  // and works everywhere. The zero address is accepted,
  // matching the contract, and reads an empty feed.
  sellerReviews(address, page = {}, options) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    return this.read('get_seller_reviews', [
      checked,
      ...this.pageArgs(page),
    ], options).then(checkSellerReviewsRead);
  }

  // Full review feed for one seller: walk every per-user
  // deal page and build the rows locally, paging the result
  // with options.offset / options.limit like sellerReviews.
  // Works against any deployment, including the older live
  // one (whose milestones carry no review text yet). Read
  // options (timeoutMs, signal, maxReadRetries, onReadRetry,
  // maxItems) apply per page, as on allDealsByUser.
  async exportSellerReviews(address, options = {}) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    const { offset, limit, ...readOptions } = options ?? {};
    // Validate the page before the first read, so a typo
    // fails without a network round trip.
    buildSellerReviews([], checked, { offset, limit });
    const deals = await this.allDealsByUser(
      checked, { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildSellerReviews(deals, checked, { offset, limit });
  }

  // Every landed delivery version of one milestone, oldest
  // first (get_delivery_history, interface 9): version, time,
  // round, resubmission / same-evidence flags, URL origin,
  // note, pinned page hashes and file commitments -- the
  // record a resubmission cannot erase. Deployments that
  // predate the view reject the read; exportDeliveryHistory
  // below derives the same rows from the deal view and works
  // everywhere.
  deliveryHistory(dealId, milestoneIndex = 0, options) {
    const id = checkId(dealId);
    const index = checkIndex(milestoneIndex);
    return this.read('get_delivery_history', [id, index], options)
      .then(checkDeliveryHistoryRead);
  }

  // The same history derived from one deal read: complete
  // against deployments carrying the history, and against
  // older ones the standing version only, flagged
  // complete: false with a current_only entry. Read options
  // apply as for deal().
  async exportDeliveryHistory(dealId, milestoneIndex = 0, options) {
    const index = Number(checkIndex(milestoneIndex));
    const deal = await this.deal(dealId, options);
    return buildDeliveryHistory(deal, index);
  }

  // One follower's saved sellers, newest follow first
  // (get_following, interface 10): at most
  // LIMITS.maxFollowing bookmarks, total counts them all.
  // Deployments that predate the view reject the read;
  // exportFollowing below replays the bookmark activity and
  // works everywhere. The zero address is accepted,
  // matching the contract, and follows nobody.
  following(address, page = {}, options) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    return this.read('get_following', [
      checked,
      ...this.pageArgs(page),
    ], options).then(checkFollowingRead);
  }

  // Whether one address currently follows a seller
  // (is_following, interface 10), as a boolean. The view
  // returns a u256 0/1; anything else means the read layer
  // did not return what the view promises.
  isFollowing(follower, seller, options) {
    const who = checkAddress(follower, 'follower', { allowZero: true });
    const target = checkAddress(seller, 'seller', { allowZero: true });
    return this._readRaw('is_following', [who, target], options)
      .then((raw) => {
        if (raw !== 0n && raw !== 1n) {
          fail(
            `is_following returned ${typeof raw}, expected a ` +
              'bigint 0 or 1',
            'read_failed',
            { retryable: false, attempts: 1 },
          );
        }
        return raw === 1n;
      });
  }

  // The same list derived from the activity log: walk every
  // activity page and replay the bookmark entries, paging
  // the result with options.offset / options.limit like
  // following(). Works against any deployment, including
  // the older live one (whose log carries no bookmarks).
  // Read options (timeoutMs, signal, maxReadRetries,
  // onReadRetry, maxItems) apply per page, as on
  // allActivity.
  async exportFollowing(address, options = {}) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    const { offset, limit, ...readOptions } = options ?? {};
    // Validate the page before the first read, so a typo
    // fails without a network round trip.
    buildFollowing([], checked, { offset, limit });
    const activity = await this.allActivity(
      { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildFollowing(activity, checked, { offset, limit });
  }

  // One seller's standing availability mark
  // (get_seller_availability, interface 15): whether new
  // work can form around them right now, and the return
  // instant and public note when it cannot. Deployments
  // that predate the view reject the read;
  // exportSellerAvailability below replays the activity
  // log and works everywhere. The zero address is
  // accepted, matching the contract, and reads available.
  sellerAvailability(address, options) {
    const checked = checkAddress(address, 'seller', { allowZero: true });
    return this.read('get_seller_availability', [checked], options)
      .then(checkSellerAvailabilityRead);
  }

  // The same mark derived from the activity log: walk
  // every activity page and replay the availability
  // entries, judged at options.nowSeconds (default: now).
  // Works against any deployment, including the older live
  // one (whose log carries no marks). Read options apply
  // per page, as on allActivity.
  async exportSellerAvailability(address, options = {}) {
    const checked = checkAddress(address, 'seller', { allowZero: true });
    const { nowSeconds, ...readOptions } = options ?? {};
    buildSellerAvailability([], checked, { nowSeconds });
    const activity = await this.allActivity(
      { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildSellerAvailability(activity, checked, { nowSeconds });
  }

  // One buyer's standing spending caps and window usage
  // (get_buyer_spending_limits, interface 16): the ceiling
  // their next funded deal signs under, and any pending
  // raise with the instant it lands. Deployments that
  // predate the view reject the read;
  // exportBuyerSpendingLimits below replays the activity
  // log and works everywhere. The zero address is
  // accepted, matching the contract, and reads uncapped.
  buyerSpendingLimits(address, options) {
    const checked = checkAddress(address, 'buyer', { allowZero: true });
    return this.read('get_buyer_spending_limits', [checked], options)
      .then(checkBuyerSpendingLimitsRead);
  }

  // The same caps derived from the activity log: walk
  // every activity page and replay the cap and creation
  // entries, judged at options.nowSeconds (default: now).
  // Works against any deployment, including the older live
  // one (whose log carries no caps). Read options apply
  // per page, as on allActivity.
  async exportBuyerSpendingLimits(address, options = {}) {
    const checked = checkAddress(address, 'buyer', { allowZero: true });
    const { nowSeconds, ...readOptions } = options ?? {};
    buildBuyerSpendingLimits([], checked, { nowSeconds });
    const activity = await this.allActivity(
      { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildBuyerSpendingLimits(activity, checked, { nowSeconds });
  }

  // One deal's standing category tags (get_deal_tags,
  // interface 17): the buyer's public classification, with
  // the update instant and change count. Deployments that
  // predate the view reject the read; exportDealTags below
  // derives the set from the deal view and works
  // everywhere.
  dealTags(dealId, options) {
    const id = checkId(dealId);
    return this.read('get_deal_tags', [id], options)
      .then(checkDealTagsRead);
  }

  // The same set derived from the deal view. Works against
  // any deployment: older deal views carry no labels and
  // it reads empty.
  async exportDealTags(dealId, options = {}) {
    const deal = await this.deal(dealId, options);
    return buildDealTags(deal);
  }

  // The typical rate for one category tag, or the whole
  // board when the tag is empty/absent
  // (get_price_guidance, interface 19):
  // successfully-completed-deal sample statistics with
  // a suggestion once the sample clears its floors. The
  // on-chain sample itself reads successful-only from
  // interface 21 and per-seller-capped from interface 23
  // (assert balancedDiscoveryReads when that matters);
  // deployments that predate the view reject the read,
  // and exportPriceGuidance below derives the same
  // guidance from the deal pages against any deployment.
  priceGuidance(tag, options) {
    const clean = normalizePriceGuidanceTag(tag);
    return this.read('get_price_guidance', [clean], options)
      .then(checkPriceGuidanceRead);
  }

  // The same guidance derived from the newest deal
  // pages (the contract's scan window, paged
  // at the list cap). Works against any deployment.
  // Read options apply per page, as on deals().
  // The newest scanLimit deals, paged at the list cap, with
  // the same page discipline _collectPages holds: a page
  // longer than asked for, or one repeating a deal already
  // collected (offset ignored, list shifted mid-walk), is a
  // read failure -- deriving guidance or a ranking from a
  // duplicated window silently answers from fewer distinct
  // deals than scanned_deals would claim.
  async _scanDeals(scanLimit, options) {
    const deals = [];
    const seenIds = new Set();
    while (deals.length < scanLimit) {
      const limit = Math.min(
        LIMITS.maxPageLimit, scanLimit - deals.length,
      );
      const page = await this.deals(
        { offset: deals.length, limit }, options,
      );
      if (page.length > limit) {
        fail(
          `deals page returned ${page.length} entries, more `
            + `than the limit of ${limit} requested`,
          'read_failed',
          { retryable: false, attempts: 1 },
        );
      }
      for (const deal of page) {
        const id = deal?.deal_id;
        if (id === undefined || id === null) continue;
        if (seenIds.has(id)) {
          fail(
            `deals page at offset ${deals.length} repeats `
              + `entry ${id}; the page source is not `
              + 'advancing cleanly -- restart the walk',
            'read_failed',
            { retryable: false, attempts: 1 },
          );
        }
        seenIds.add(id);
      }
      deals.push(...page);
      if (page.length < limit) break;
    }
    return deals;
  }

  async exportPriceGuidance(tag, options = {}) {
    const clean = normalizePriceGuidanceTag(tag);
    const deals = await this._scanDeals(
      LIMITS.priceGuidanceScanLimit, options,
    );
    return buildPriceGuidance(deals, clean);
  }

  // The ranked live listings for one seller address
  // (get_recommended_deals, interface 20): scored out of
  // 100 with reasons, best first, total counting every
  // eligible listing in the scan window. The on-chain
  // history reads successful-only from interface 21,
  // counts a won bid's tags once from interface 23, and
  // reads a withdrawn bid as no interest (with no
  // history-cap bypass through interest) from
  // interface 24 (assert bidInterestIntegrity when
  // that matters) and a buyer-rejected bid as interest
  // ranking again from interface 25 (assert
  // bidRejection when that matters);
  // deployments that predate the view reject the read,
  // and exportRecommendedDeals below derives the same
  // ranking from the deal pages against any deployment.
  // The zero address is
  // accepted, matching the contract, and ranks
  // generically.
  recommendedDeals(address, page = {}, options) {
    const checked = checkAddress(address, 'address', {
      allowZero: true,
    });
    return this.read('get_recommended_deals', [
      checked,
      ...this.pageArgs(page),
    ], options).then(checkRecommendedDealsRead);
  }

  // The same ranking derived from the newest deal pages
  // (the contract's scan window, paged
  // at the list cap),
  // paging the result with options.offset / options.limit
  // like recommendedDeals(); options.now pins the clock
  // the freshness / runway points read. Works against any
  // deployment. Read options apply per page, as on
  // deals().
  async exportRecommendedDeals(address, options = {}) {
    const checked = checkAddress(address, 'address', {
      allowZero: true,
    });
    const { offset, limit, now, ...readOptions } = options ?? {};
    buildRecommendedDeals([], checked, { offset, limit, now });
    const deals = await this._scanDeals(
      LIMITS.recommendationScanLimit, readOptions,
    );
    return buildRecommendedDeals(deals, checked, {
      offset, limit, now,
    });
  }

  // One address's saved searches, newest-updated first
  // (get_saved_searches, interface 18): at most
  // LIMITS.maxSavedSearches named board filters, total
  // counts them all. Deployments that predate the view
  // reject the read; exportSavedSearches below replays the
  // saved-search activity and works everywhere (and adds
  // each row's api_path). The zero address is accepted,
  // matching the contract, and has none.
  savedSearches(address, page = {}, options) {
    const checked = checkAddress(address, 'address', {
      allowZero: true,
    });
    return this.read('get_saved_searches', [
      checked,
      ...this.pageArgs(page),
    ], options).then(checkSavedSearchesRead);
  }

  // The same list derived from the activity log: walk
  // every activity page and replay the saved-search
  // entries, paging the result with options.offset /
  // options.limit like savedSearches(). Works against any
  // deployment, including the older live one (whose log
  // carries no saved searches). Read options apply per
  // page, as on allActivity.
  async exportSavedSearches(address, options = {}) {
    const checked = checkAddress(address, 'address', {
      allowZero: true,
    });
    const { offset, limit, ...readOptions } = options ?? {};
    buildSavedSearches([], checked, { offset, limit });
    const activity = await this.allActivity(
      { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildSavedSearches(activity, checked, {
      offset, limit,
    });
  }

  // One deal's audit trail, oldest entry first
  // (get_deal_activity, interface 11): offset pages from
  // the oldest entry, total counts the whole trail, so
  // paging until offset + entries reaches total is provably
  // the complete record. Deployments that predate the view
  // reject the read; exportAuditLog below scopes the
  // activity log and works everywhere.
  dealActivity(dealId, page = {}, options) {
    const id = checkId(dealId);
    return this.read('get_deal_activity', [
      id,
      ...this.pageArgs(page),
    ], options).then(checkDealActivityRead);
  }

  // The whole trail in one export object, derived from the
  // activity log: walk every activity page and scope it to
  // the deal, oldest first, with total and first/last seq.
  // Works against any deployment, including the older live
  // one. Read options (timeoutMs, signal, maxReadRetries,
  // onReadRetry, maxItems) apply per page, as on
  // allActivity; exceeding maxItems is an error, never a
  // silently truncated audit record.
  async exportAuditLog(dealId, options = {}) {
    const id = checkId(dealId);
    const activity = await this.allActivity(
      { offset: 0, limit: LIMITS.maxPageLimit }, options,
    );
    return buildAuditLog(activity, id);
  }

  // One party's deadline reminder schedule, soonest first
  // (get_deadline_reminders, interface 12):
  // page.horizonSeconds reads 30 days by default and
  // clamps at 90; offset/limit page the rows and total
  // counts the whole schedule inside the horizon.
  // Deployments that predate the view reject the read;
  // exportReminders below derives the same rows from the
  // per-user deal pages and works everywhere. The zero
  // address is accepted, matching the contract, and has
  // no schedule.
  deadlineReminders(address, page = {}, options) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    checkFields(
      page ?? {},
      ['horizonSeconds', 'offset', 'limit'],
      'deadlineReminders page',
    );
    const { horizonSeconds, ...paging } = page ?? {};
    // Validate the horizon before the first read, so a
    // typo fails without a network round trip.
    reminderOptions({ horizonSeconds }, 'deadlineReminders');
    return this.read('get_deadline_reminders', [
      checked,
      BigInt(horizonSeconds ?? 0),
      ...this.pageArgs(paging),
    ], options).then(checkRemindersRead);
  }

  // The same schedule derived from the per-user deal
  // pages: walk every page and build the rows locally,
  // paging the result with options.offset / options.limit
  // and reading options.horizonSeconds ahead from
  // options.nowSeconds (default: now). Works against any
  // deployment, including the older live one. Read
  // options (timeoutMs, signal, maxReadRetries,
  // onReadRetry, maxItems) apply per page, as on
  // allDealsByUser.
  async exportReminders(address, options = {}) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    const {
      nowSeconds, horizonSeconds, offset, limit, ...readOptions
    } = options ?? {};
    // Validate the schedule options before the first read.
    buildReminders([], checked, {
      nowSeconds, horizonSeconds, offset, limit,
    });
    const deals = await this.allDealsByUser(
      checked, { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildReminders(deals, checked, {
      nowSeconds, horizonSeconds, offset, limit,
    });
  }

  // One budget-range listing's bid book, placement order
  // (get_bids, interface 13): total counts every entry,
  // active_count the bids still standing. A fixed-price
  // deal answers an empty book with zero range fields.
  // Deployments that predate the view reject the read;
  // exportBids below derives the book from the deal view
  // and works everywhere.
  bids(dealId, page = {}, options) {
    const id = checkId(dealId);
    return this.read('get_bids', [
      id,
      ...this.pageArgs(page),
    ], options).then(checkBidsRead);
  }

  // The same book derived from the deal view, with the
  // standing-bid summary (lowest / highest active price)
  // buildBids adds. Works against any deployment: older
  // deal views carry no book and it reads empty.
  async exportBids(dealId, options = {}) {
    const { offset, limit, ...readOptions } = options ?? {};
    // Validate the page before the first read, so a typo
    // fails without a network round trip.
    buildBids({}, { offset, limit });
    const deal = await this.deal(dealId, readOptions);
    return buildBids(deal, { offset, limit });
  }

  // The bulk-action groups for one address, derived from
  // the per-user deal pages (buildBatchActions): which of
  // the address's deals a cancel / expire /
  // accept_delivery batch could settle right now, chunked
  // for batchDealActions. Works against any deployment;
  // settling a chunk needs interface 14. options.action
  // narrows to one group, options.nowSeconds pins the
  // eligibility clock.
  async exportBatchActions(address, options = {}) {
    const checked = checkAddress(address, 'address', { allowZero: true });
    const { nowSeconds, action, ...readOptions } = options ?? {};
    buildBatchActions([], checked, { nowSeconds, action });
    const deals = await this.allDealsByUser(
      checked, { offset: 0, limit: LIMITS.maxPageLimit }, readOptions,
    );
    return buildBatchActions(deals, checked, { nowSeconds, action });
  }

  activity(page = {}, options) {
    return this.read('get_activity_page', this.pageArgs(page), options)
      .then(checkActivityRead);
  }

  // Auto-pagination (Stripe autoPaging / gh --paginate shape):
  // walk offset pages until a short page, so a listing past
  // the first page is never silently truncated at the default
  // page size. timeoutMs / signal / maxReadRetries apply per
  // page read; the signal is shared, so aborting stops the
  // walk between pages. maxItems (default 10000) bounds the
  // collection: exceeding it is an error, never a silently
  // truncated array -- raise it or page manually. A page that
  // is not an array is a read failure, not an empty result.
  async _collectPages(fetchPage, page, options, what, idField = 'deal_id') {
    const { maxItems = 10_000, ...readOptions } = options ?? {};
    checkFields(
      options ?? {},
      ['timeoutMs', 'signal', 'maxReadRetries', 'onReadRetry', 'maxItems'],
      `${what} options`,
    );
    if (!Number.isSafeInteger(maxItems) || maxItems < 1
      || maxItems > 1_000_000) {
      fail('maxItems must be an integer between 1 and 1000000', 'bad_input');
    }
    const [startOffset, limit] = this.pageArgs(page);
    const collected = [];
    let offset = startOffset;
    const seenIds = new Set();
    for (;;) {
      const items = await fetchPage(
        { offset, limit },
        readOptions,
      );
      if (!Array.isArray(items)) {
        fail(`${what} page was not an array`, 'read_failed', {
          retryable: false,
          attempts: 1,
        });
      }
      if (BigInt(items.length) > limit) {
        // A page longer than the limit asked for is not the
        // page the view promises (the contract caps pages at
        // the limit); accepting it would silently shift
        // every later offset.
        fail(
          `${what} page returned ${items.length} entries, more ` +
            `than the limit of ${limit} requested`,
          'read_failed',
          { retryable: false, attempts: 1 },
        );
      }
      // A repeated entry -- the same full page served again
      // (offset ignored), a page overlapping the previous
      // one (the list shifted under the walk, as a newest-
      // first deal list does when a deal lands mid-walk), or
      // a duplicate inside one page -- means the walk is no
      // longer collecting the list it started on. Collecting
      // the duplicate twice (and silently missing whatever
      // shifted out) is worse than failing: the caller can
      // restart the walk. Identity is the deal_id every
      // deal page carries -- and the seq for activity,
      // whose entries repeat deal_ids by design (one deal,
      // many events; deal-less entries all carry -1).
      for (const item of items) {
        const id = item?.[idField];
        if (id === undefined || id === null) continue;
        if (seenIds.has(id)) {
          fail(
            `${what} page at offset ${offset} repeats entry ` +
              `${id}; the page source is not advancing ` +
              'cleanly -- restart the walk',
            'read_failed',
            { retryable: false, attempts: 1 },
          );
        }
        seenIds.add(id);
      }
      if (collected.length + items.length > maxItems) {
        fail(
          `${what} has more than maxItems (${maxItems}) entries; ` +
            'raise maxItems or page manually with offset/limit',
          'bad_input',
        );
      }
      collected.push(...items);
      if (BigInt(items.length) < limit) return collected;
      offset += BigInt(items.length);
      if (offset > LIMITS.maxWei) {
        fail('offset exceeds the uint256 maximum', 'bad_input');
      }
    }
  }

  async allDeals(page = {}, options) {
    return this._collectPages(
      (p, o) => this.deals(p, o), page, options, 'deals',
    );
  }

  async allOpenDeals(page = {}, options) {
    return this._collectPages(
      (p, o) => this.openDeals(p, o), page, options, 'open deals',
    );
  }

  async allDealsByUser(address, page = {}, options) {
    // Validate before the first page so a bad address fails
    // without a network round trip.
    const checked = checkAddress(address, 'address', { allowZero: true });
    return this._collectPages(
      (p, o) => this.dealsByUser(checked, p, o),
      page, options, 'user deals',
    );
  }

  async allActivity(page = {}, options) {
    return this._collectPages(
      (p, o) => this.activity(p, o), page, options, 'activity', 'seq',
    );
  }

  // Scalar counters. Each returns the contract's u256 as a
  // bigint; totalLocked is wei (see weiToGen). The bigint is
  // enforced, not assumed: a number, a decimal string, or a
  // negative / over-uint256 value means the read layer did
  // not return what the view promises, and passing it on
  // would hand callers a count that silently lost precision
  // (or was never a count at all).
  async scalarCount(functionName, options) {
    const value = await this.read(functionName, [], options);
    if (typeof value !== 'bigint' || value < 0n || value > LIMITS.maxWei) {
      fail(
        `${functionName} returned ${typeof value}, expected a ` +
          'non-negative bigint within uint256',
        'read_failed',
        // A malformed shape fails identically on every retry,
        // like the non-array page in _collectPages.
        { retryable: false, attempts: 1 },
      );
    }
    return value;
  }

  activityCount(options) {
    return this.scalarCount('get_activity_count', options);
  }

  dealCount(options) {
    return this.scalarCount('get_deal_count', options);
  }

  totalLocked(options) {
    return this.scalarCount('get_total_locked', options);
  }

  // Claimable pull-payment balance of a payee, in wei as a
  // bigint: nonzero only when a payout push to this address
  // failed and was credited instead (activity
  // payment_credited); withdrawPayments pays it out. The
  // zero address is accepted and reports zero, matching the
  // contract. The view returns a decimal wei string, so the
  // raw read is used and the shape enforced like
  // scalarCount's bigint: a JSON number, a negative or
  // over-uint256 value, or any non-digit spelling means the
  // read layer did not return what the view promises.
  // Deployments that predate get_claimable reject the read.
  claimable(address, options) {
    // Address validation throws synchronously, like
    // sellerStats / buyerStats, before any read is sent.
    const checked = checkAddress(address, 'address', { allowZero: true });
    return this._readRaw('get_claimable', [checked], options)
      .then((raw) => {
        if (!isWeiString(raw)) {
          fail(
            `get_claimable returned ${typeof raw}, expected a ` +
              'decimal wei string within uint256',
            'read_failed',
            { retryable: false, attempts: 1 },
          );
        }
        return BigInt(raw);
      });
  }

  // Build the exact contract call a write method will send. Pure:
  // no network, no signing. Agents should log or approve this plan
  // before calling executePlan()/the write method itself.
  //
  // The plan is plain JSON data (no BigInt anywhere): args are
  // strings, argTypes says which of them executePlan must turn
  // back into bigints, and valueWei/valueGen are strings. It can
  // be stored, shown to a human, and parsed back for execution.
  planWrite(method, input = {}) {
    // hasOwn: "constructor" / "toString" are inherited
    // Object.prototype members, not write methods, and a bare
    // lookup would hand back a function to crash on instead
    // of this structured error.
    const spec = Object.hasOwn(WRITE_SPECS, method)
      ? WRITE_SPECS[method]
      : undefined;
    if (!spec) {
      const suggestion = suggestName(method, Object.keys(WRITE_SPECS));
      fail(
        `unknown write method "${echoName(method)}"`
          + `${suggestion ? `; did you mean "${suggestion}"?` : ''}`,
        'bad_method',
        { param: 'method', ...(suggestion ? { suggestion } : {}) },
      );
    }
    checkFields(input, spec.fields, `${method} input`);
    const plan = (functionName, args, valueWei = 0n) => ({
      contractAddress: this.contractAddress,
      network: this.network.key,
      chainId: this.network.chainId,
      from: this.address,
      method,
      functionName,
      args: args.map((arg) => (typeof arg === 'bigint' ? arg.toString() : arg)),
      argTypes: [...spec.variants[functionName]],
      valueWei: valueWei.toString(),
      valueGen: weiToGen(valueWei),
    });
    // A window field defaults only when absent; an explicit null
    // or malformed value is an error, not the default.
    const windowArg = (value, field, limits, fallback) => BigInt(checkWindow(
      value === undefined ? fallback : value,
      field,
      limits,
    ));
    const amountParam = () => ['amountWei', 'amountGen', 'amount']
      .find((key) => input[key] !== undefined) || 'amountGen';
    const escrowAmount = () => {
      const valueWei = resolveAmountWei(input, method);
      if (valueWei === undefined) {
        fail(
          `${method} needs amountGen or amountWei`, 'bad_amount',
          { param: 'amountGen' },
        );
      }
      if (valueWei < LIMITS.minEscrowWei) {
        fail(
          'escrow amount is below the 0.01 GEN minimum', 'bad_amount',
          { param: amountParam() },
        );
      }
      return valueWei;
    };

    // The contract refuses buyer == seller. That is only
    // checkable when the client carries the buyer's address; a
    // plan built without an account (CLI --dry-run) has no buyer
    // to compare yet, and checkPlan enforces it against the
    // signing account before anything is sent.
    const checkedSeller = () => {
      const seller = checkAddress(input.seller, 'seller');
      if (this.address
        && seller.toLowerCase() === this.address.toLowerCase()) {
        fail(
          'seller must differ from the buyer (this client\'s account)',
          'bad_address',
        );
      }
      return seller;
    };

    switch (method) {
      case 'createDeal':
        return plan('create_deal', [
          checkedSeller(),
          checkText(input.title, 'title', LIMITS.titleChars),
          checkText(input.criteria, 'criteria', LIMITS.criteriaChars),
          windowArg(input.deliveryWindow, 'deliveryWindow', LIMITS.deliveryWindow, '7d'),
          windowArg(input.reviewWindow, 'reviewWindow', LIMITS.reviewWindow, '3d'),
        ], escrowAmount());
      case 'createMilestoneDeal': {
        const { milestones, totalWei } = normalizeMilestones(
          input.milestones,
          resolveAmountWei(input, method),
        );
        if (totalWei < LIMITS.minEscrowWei) {
          fail(
            'escrow amount is below the 0.01 GEN minimum', 'bad_amount',
            {
              param: input.amountGen === undefined
                && input.amountWei === undefined
                && input.amount === undefined
                ? 'milestones' : amountParam(),
            },
          );
        }
        return plan('create_milestone_deal', [
          checkedSeller(),
          checkText(input.title, 'title', LIMITS.titleChars),
          checkText(input.criteria, 'criteria', LIMITS.criteriaChars),
          JSON.stringify(milestones),
          windowArg(input.deliveryWindow, 'deliveryWindow', LIMITS.deliveryWindow, '7d'),
          windowArg(input.reviewWindow, 'reviewWindow', LIMITS.reviewWindow, '3d'),
        ], totalWei);
      }
      case 'createOpenDeal': {
        // Empty milestones (absent, '', or []) is the
        // single-payment form: amountGen/amountWei carries the
        // whole escrow and an empty milestones_json tells the
        // contract to synthesize one milestone from the deal
        // title and criteria.
        const { milestones, totalWei, empty } = normalizeMilestones(
          input.milestones,
          resolveAmountWei(input, method),
          { allowEmpty: true },
        );
        if (totalWei < LIMITS.minEscrowWei) {
          fail(
            'escrow amount is below the 0.01 GEN minimum', 'bad_amount',
            {
              param: input.amountGen === undefined
                && input.amountWei === undefined
                && input.amount === undefined
                ? 'milestones' : amountParam(),
            },
          );
        }
        const title = checkText(input.title, 'title', LIMITS.titleChars);
        const criteria = checkText(input.criteria, 'criteria', LIMITS.criteriaChars);
        const milestonesJson = empty ? '' : JSON.stringify(milestones);
        const delivery = windowArg(
          input.deliveryWindow, 'deliveryWindow', LIMITS.deliveryWindow, '7d',
        );
        const review = windowArg(
          input.reviewWindow, 'reviewWindow', LIMITS.reviewWindow, '3d',
        );
        const floors = input.requirements === undefined
          ? {}
          : checkFields(input.requirements, REQUIREMENT_FIELDS, 'requirements');
        const floorValues = [
          checkCount(floors.minCompleted, 'minCompleted'),
          checkCount(floors.minWeightedAvg, 'minWeightedAvg', LIMITS.maxWeightedAvg),
          checkCount(floors.minDistinctBuyers, 'minDistinctBuyers'),
          floors.minSuccessfulScoredAmountWei === undefined
            ? 0n
            : checkWei(
              floors.minSuccessfulScoredAmountWei,
              'minSuccessfulScoredAmountWei',
            ),
        ];
        const hasFloors = floorValues.some((value) => value > 0n);
        const budgetGiven = ['budgetMinWei', 'budgetMinGen']
          .filter((key) => input[key] !== undefined);
        if (budgetGiven.length > 1) {
          fail(
            'createOpenDeal takes only one of budgetMinWei / '
              + 'budgetMinGen',
            'bad_amount',
            { param: 'budgetMinGen' },
          );
        }
        if (budgetGiven.length === 1) {
          const budgetMin = budgetGiven[0] === 'budgetMinWei'
            ? checkWei(input.budgetMinWei, 'budgetMinWei')
            : genToWei(input.budgetMinGen, 'budgetMinGen');
          if (budgetMin < LIMITS.minEscrowWei) {
            fail(
              'budgetMin is below the 0.01 GEN minimum',
              'bad_amount',
              { param: budgetGiven[0] },
            );
          }
          if (budgetMin >= totalWei) {
            fail(
              'budgetMin must be below the funded amount (the '
                + 'top of the range); fund more or list at a '
                + 'fixed price',
              'bad_amount',
              { param: budgetGiven[0] },
            );
          }
          // The bottom of the range must be a workable price
          // for this milestone split, mirroring the contract:
          // every rescaled milestone stays at or above the
          // per-milestone minimum.
          const split = empty
            ? [totalWei]
            : milestones.map((m) => BigInt(m.amount_wei));
          let running = 0n;
          for (let i = 0; i < split.length; i += 1) {
            const scaled = i === split.length - 1
              ? budgetMin - running
              : (split[i] * budgetMin) / totalWei;
            if (scaled < LIMITS.minMilestoneWei) {
              fail(
                'budgetMin is too low for this milestone '
                  + 'split: every milestone must stay at '
                  + 'least 0.001 GEN at the bottom of the range',
                'bad_amount',
                { param: budgetGiven[0] },
              );
            }
            running += scaled;
          }
          const listing = windowArg(
            input.listingWindow, 'listingWindow',
            LIMITS.listingWindow, '30d',
          );
          return plan('create_open_deal_with_budget_range', [
            title, criteria, milestonesJson, delivery, review,
            listing, ...floorValues, budgetMin,
          ], totalWei);
        }
        if (hasFloors || input.listingWindow !== undefined) {
          const listing = windowArg(
            input.listingWindow, 'listingWindow', LIMITS.listingWindow, '30d',
          );
          if (!hasFloors) {
            return plan('create_open_deal_with_listing_window', [
              title, criteria, milestonesJson, delivery, review, listing,
            ], totalWei);
          }
          return plan('create_open_deal_with_requirements', [
            title, criteria, milestonesJson, delivery, review, listing,
            ...floorValues,
          ], totalWei);
        }
        return plan('create_open_deal', [
          title, criteria, milestonesJson, delivery, review,
        ], totalWei);
      }
      case 'placeBid': {
        const price = resolveAmountWei(input, method);
        if (price === undefined) {
          fail(
            'placeBid needs amountGen or amountWei (the bid '
              + 'price, inside the listing budget range)',
            'bad_amount',
            { param: 'amountGen' },
          );
        }
        if (price < LIMITS.minEscrowWei) {
          fail(
            'bid amount is below the 0.01 GEN minimum',
            'bad_amount',
            { param: 'amountGen' },
          );
        }
        return plan('place_bid', [
          checkId(input.dealId),
          price,
          checkText(input.note, 'note', LIMITS.bidNoteChars, {
            required: false,
          }),
        ]);
      }
      case 'acceptBid':
      case 'rejectBid': {
        const boundInterface = method === 'acceptBid' ? 24 : 25;
        const given = ['expectedAmountWei', 'expectedAmountGen']
          .filter((key) => Object.hasOwn(input, key)
            && input[key] !== undefined);
        if (given.length !== 1) {
          fail(
            `${method} needs exactly one of expectedAmountWei `
              + '/ expectedAmountGen (the price of the bid '
              + `read, interface ${boundInterface})`,
            'bad_amount',
            { param: given[1] || 'expectedAmountWei' },
          );
        }
        const expectedAmount = given[0] === 'expectedAmountWei'
          ? checkWei(input.expectedAmountWei, 'expectedAmountWei')
          : genToWei(input.expectedAmountGen, 'expectedAmountGen');
        if (expectedAmount < LIMITS.minEscrowWei) {
          fail(
            'expectedAmountWei is below the 0.01 GEN minimum '
              + 'bid price',
            'bad_amount',
            { param: given[0] },
          );
        }
        if (input.expectedBidRevision === undefined) {
          fail(
            `${method} needs expectedBidRevision (the `
              + 'revision count of the bid read, interface '
              + `${boundInterface})`,
            'bad_id',
            { param: 'expectedBidRevision' },
          );
        }
        return plan(
          method === 'acceptBid' ? 'accept_bid' : 'reject_bid',
          [
            checkId(input.dealId),
            checkAddress(input.seller, 'seller'),
            expectedAmount,
            checkId(
              input.expectedBidRevision, 'expectedBidRevision',
            ),
          ],
        );
      }
      case 'acceptOpenDeal':
      case 'acceptDeal':
      case 'rejectDeal':
      case 'continueDeal':
      case 'terminateDeal':
      case 'cancelDeal':
      case 'requestCancel':
      case 'withdrawCancelRequest':
      case 'approveCancel':
      case 'sellerAbandon':
      case 'expireListing':
      case 'expireSellerAccept':
      case 'expirePause':
      case 'withdrawBid':
        return plan(Object.keys(spec.variants)[0], [checkId(input.dealId)]);
      case 'extendDeliveryDeadline':
      case 'extendReviewDeadline': {
        const given = ['extension', 'extensionSeconds']
          .filter((key) => input[key] !== undefined);
        if (given.length !== 1) {
          fail(
            `${method} needs exactly one of extension / extensionSeconds`,
            'bad_window',
            { param: 'extension' },
          );
        }
        const review = method === 'extendReviewDeadline';
        return plan(
          review ? 'extend_review_deadline' : 'extend_delivery_deadline',
          [
            checkId(input.dealId),
            optionalIndex(input.milestoneIndex),
            BigInt(checkWindow(
              input[given[0]],
              'extension',
              review
                ? LIMITS.reviewExtensionWindow
                : LIMITS.extensionWindow,
            )),
          ],
        );
      }
      case 'submitDelivery':
        return plan('submit_delivery', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkDeliveryUrl(input.url),
          checkText(input.note, 'note', LIMITS.noteChars, { required: false }),
        ]);
      case 'submitDeliveryWithEvidence': {
        const url = checkDeliveryUrl(input.url);
        const extraUrlsJson = JSON.stringify(
          normalizeExtraEvidenceUrls(url, input.extraUrls),
        );
        const filesJson = JSON.stringify(normalizeDeliveryFiles(input.files));
        if (extraUrlsJson.length > LIMITS.extraUrlsJsonChars) {
          fail('extraUrls is too long', 'bad_url');
        }
        if (filesJson.length > LIMITS.deliveryFilesJsonChars) {
          fail('files is too long', 'bad_files');
        }
        return plan('submit_delivery_with_evidence', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          url,
          checkText(input.note, 'note', LIMITS.noteChars, { required: false }),
          extraUrlsJson,
          filesJson,
        ]);
      }
      case 'acceptDelivery':
        return plan('accept_delivery', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkId(input.expectedDeliveryVersion, 'expectedDeliveryVersion'),
        ]);
      case 'releasePartial':
        return plan('release_partial', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkPartialReleasePercent(input.sellerPercent),
          checkId(input.expectedDeliveryVersion, 'expectedDeliveryVersion'),
        ]);
      case 'requestRevision':
        return plan('request_revision', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkText(input.note, 'note', LIMITS.noteChars),
          checkId(input.expectedDeliveryVersion, 'expectedDeliveryVersion'),
        ]);
      case 'disputeDelivery':
        return plan('dispute_delivery', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkText(input.reason, 'reason', LIMITS.noteChars),
          checkId(input.expectedDeliveryVersion, 'expectedDeliveryVersion'),
        ]);
      case 'respondToDispute':
        return plan('respond_to_dispute', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkText(input.response, 'response', LIMITS.noteChars),
        ]);
      case 'replyToDisputeResponse':
        return plan('reply_to_dispute_response', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkText(input.reply, 'reply', LIMITS.noteChars),
        ]);
      case 'leaveReview':
        return plan('leave_review', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkText(input.text, 'text', LIMITS.reviewChars),
        ]);
      case 'replyToReview':
        return plan('reply_to_review', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkText(input.reply, 'reply', LIMITS.reviewChars),
        ]);
      case 'withdrawPayments':
        return plan('withdraw_payments', [
          checkAddress(input.payee, 'payee'),
        ]);
      case 'followSeller':
        return plan('follow_seller', [
          checkAddress(input.seller, 'seller'),
        ]);
      case 'unfollowSeller':
        return plan('unfollow_seller', [
          checkAddress(input.seller, 'seller'),
        ]);
      case 'withdrawDispute':
      case 'revokeSettlement':
      case 'judgeDelivery':
      case 'claimTimeout':
        return plan(Object.keys(spec.variants)[0], [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
        ]);
      case 'proposeSettlement':
        return plan('propose_settlement', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkPercent(input.sellerPercent),
        ]);
      case 'acceptSettlement':
        return plan('accept_settlement', [
          checkId(input.dealId),
          optionalIndex(input.milestoneIndex),
          checkPercent(input.expectedPercent, 'expectedPercent'),
          checkId(input.expectedSettlementNonce, 'expectedSettlementNonce'),
        ]);
      case 'setSellerAvailability': {
        const given = ['unavailableUntil', 'unavailableFor']
          .filter((key) => input[key] !== undefined);
        if (given.length !== 1) {
          fail(
            'setSellerAvailability needs exactly one of '
              + 'unavailableUntil / unavailableFor',
            'bad_window',
            { param: 'unavailableUntil' },
          );
        }
        const now = Math.floor(Date.now() / 1000);
        let until;
        if (input.unavailableFor !== undefined) {
          until = now + checkWindow(
            input.unavailableFor,
            'unavailableFor',
            LIMITS.availabilityWindow,
          );
        } else {
          until = checkAvailabilityUntil(input.unavailableUntil, now);
        }
        return plan('set_seller_availability', [
          BigInt(until),
          checkText(input.note, 'note', LIMITS.availabilityNoteChars, {
            required: false,
          }),
        ]);
      }
      case 'clearSellerAvailability':
        return plan('clear_seller_availability', []);
      case 'setBuyerSpendingLimits': {
        const cap = (weiField, genField) => {
          const given = [weiField, genField]
            .filter((key) => input[key] !== undefined);
          if (given.length > 1) {
            fail(
              `setBuyerSpendingLimits takes only one of `
                + `${weiField} / ${genField}`,
              'bad_amount',
              { param: given[1] },
            );
          }
          if (given.length === 0) return 0n;
          return given[0] === weiField
            ? checkWei(input[weiField], weiField)
            : genToWei(input[genField], genField);
        };
        const perDeal = cap('perDealMaxWei', 'perDealMaxGen');
        const window = cap('windowMaxWei', 'windowMaxGen');
        if (perDeal === 0n && window === 0n) {
          fail(
            'setBuyerSpendingLimits needs a per-deal or '
              + 'window cap above zero; use '
              + 'clearBuyerSpendingLimits to remove both',
            'bad_amount',
            { param: 'perDealMaxWei' },
          );
        }
        return plan('set_buyer_spending_limits', [perDeal, window]);
      }
      case 'clearBuyerSpendingLimits':
        return plan('clear_buyer_spending_limits', []);
      case 'setDealTags':
        return plan('set_deal_tags', [
          checkId(input.dealId),
          JSON.stringify(normalizeDealTags(input.tags)),
        ]);
      case 'saveSearch': {
        const search = normalizeSavedSearch(input);
        return plan('save_search', [
          search.name,
          search.query,
          search.tag,
          search.state,
          search.sort,
          BigInt(search.min_amount_wei),
          BigInt(search.max_amount_wei),
        ]);
      }
      case 'deleteSavedSearch': {
        const name = checkText(
          input.name, 'name', LIMITS.savedSearchNameChars,
        );
        if (name.includes('\n')) {
          fail('name must be one line', 'bad_input', {
            param: 'name',
          });
        }
        return plan('delete_saved_search', [name]);
      }
      case 'batchDealActions': {
        const items = normalizeBatchItems(input.action, input.items);
        return plan('batch_deal_actions', [
          input.action, JSON.stringify(items),
        ]);
      }
      default:
        fail(`unknown write method "${echoName(method)}"`, 'bad_method', { param: 'method' });
    }
  }

  // Re-validate a (possibly JSON round-tripped, possibly edited)
  // plan against this client before anything is signed: same
  // contract, network and sender the plan was built for, a
  // method/functionName/argTypes combination this SDK actually
  // produces, canonical integer args, and a value consistent
  // with the method and the milestone amounts inside the args.
  checkPlan(plan) {
    const bad = (message) => fail(message, 'bad_plan');
    try {
      checkFields(plan, PLAN_FIELDS, 'plan');
    } catch (error) {
      // A non-object plan or an unknown plan field is a bad
      // plan, not generic bad input: executePlan's contract
      // is that every refusal of the plan itself is bad_plan.
      if (error instanceof AgentEscrowError) bad(error.message);
      throw error;
    }
    for (const field of PLAN_FIELDS) {
      if (plan[field] === undefined) bad(`plan.${field} is required`);
    }
    const spec = Object.hasOwn(WRITE_SPECS, plan.method)
      ? WRITE_SPECS[plan.method]
      : undefined;
    if (!spec) bad(`plan.method "${plan.method}" is not a write method`);
    const argTypes = Object.hasOwn(spec.variants, plan.functionName)
      ? spec.variants[plan.functionName]
      : undefined;
    if (!argTypes) {
      bad(
        `plan.functionName "${plan.functionName}" does not belong to ` +
          `method "${plan.method}"`,
      );
    }
    if (typeof plan.contractAddress !== 'string'
      || plan.contractAddress.toLowerCase() !== this.contractAddress.toLowerCase()) {
      bad('plan was built for a different contract address');
    }
    checkAddress(plan.contractAddress, 'plan.contractAddress');
    if (plan.network !== this.network.key || plan.chainId !== this.network.chainId) {
      bad(
        `plan was built for network "${plan.network}" (chain ` +
          `${plan.chainId}), this client is on ${this.network.key} ` +
          `(chain ${this.network.chainId})`,
      );
    }
    if (typeof plan.from !== 'string' || !this.address
      || plan.from.toLowerCase() !== this.address.toLowerCase()) {
      bad(
        'plan.from does not match this client\'s account; rebuild ' +
          'the plan with the signing account so the approved call ' +
          'is the sent call',
      );
    }
    checkAddress(plan.from, 'plan.from');
    if (!Array.isArray(plan.args) || !Array.isArray(plan.argTypes)
      || plan.args.length !== argTypes.length
      || plan.argTypes.length !== argTypes.length
      || plan.argTypes.some((type, i) => type !== argTypes[i])) {
      bad('plan.args / plan.argTypes do not match the method signature');
    }
    const args = plan.args.map((arg, i) => {
      if (typeof arg !== 'string') bad(`plan.args[${i}] must be a string`);
      if (argTypes[i] === 'bigint') {
        if (!/^(0|[1-9]\d*)$/.test(arg)) {
          bad(`plan.args[${i}] must be a canonical non-negative integer`);
        }
        const parsed = BigInt(arg);
        if (parsed > LIMITS.maxWei) {
          bad(`plan.args[${i}] exceeds the uint256 maximum`);
        }
        return parsed;
      }
      return arg;
    });
    if (typeof plan.valueWei !== 'string'
      || !/^(0|[1-9]\d*)$/.test(plan.valueWei)) {
      bad('plan.valueWei must be a canonical non-negative integer string');
    }
    const valueWei = BigInt(plan.valueWei);
    if (valueWei > LIMITS.maxWei) {
      bad('plan valueWei exceeds the uint256 maximum wei amount');
    }
    if (plan.valueGen !== weiToGen(valueWei)) {
      bad('plan.valueGen does not match plan.valueWei');
    }
    if (spec.payable) {
      if (valueWei < LIMITS.minEscrowWei) {
        bad('plan value is below the 0.01 GEN escrow minimum');
      }
    } else if (valueWei !== 0n) {
      bad(`method "${plan.method}" carries no value, plan valueWei is ${plan.valueWei}`);
    }
    // Every field is re-validated, not just the envelope: a
    // tampered or hand-built plan must not smuggle past
    // executePlan anything planWrite would have refused --
    // over-length or blank text, a non-public or control-laden
    // URL, requirement floors past their caps, milestone entries
    // below the minimum, or the buyer as their own seller. Text
    // and URL args must also be in the canonical form planWrite
    // emits (trimmed, line endings normalized): the approved
    // call is the sent call, byte for byte.
    const revalidate = (what, check) => {
      try {
        return check();
      } catch (error) {
        if (error instanceof AgentEscrowError) {
          bad(`plan ${what} is invalid: ${error.message}`);
        }
        throw error;
      }
    };
    const textArg = (index, field, maxChars, options) => {
      const checked = revalidate(
        field,
        () => checkText(plan.args[index], field, maxChars, options),
      );
      if (checked !== plan.args[index]) {
        bad(`plan ${field} is not in canonical form; rebuild the plan`);
      }
    };
    const urlArg = (index, field = 'url') => {
      const checked = revalidate(field, () => checkDeliveryUrl(plan.args[index], field));
      if (checked !== plan.args[index]) {
        bad(`plan ${field} is not in canonical form; rebuild the plan`);
      }
      return checked;
    };

    if (plan.method === 'createDeal' || plan.method === 'createMilestoneDeal') {
      const seller = revalidate('seller', () => checkAddress(plan.args[0], 'seller'));
      if (seller.toLowerCase() === plan.from.toLowerCase()) {
        bad('plan seller must differ from plan.from (buyer and seller must differ)');
      }
      textArg(1, 'title', LIMITS.titleChars);
      textArg(2, 'criteria', LIMITS.criteriaChars);
    }
    if (plan.method === 'createOpenDeal') {
      textArg(0, 'title', LIMITS.titleChars);
      textArg(1, 'criteria', LIMITS.criteriaChars);
    }
    if (plan.method === 'submitDelivery'
      || plan.method === 'submitDeliveryWithEvidence') {
      const url = urlArg(2);
      textArg(3, 'note', LIMITS.noteChars, { required: false });
      if (plan.method === 'submitDeliveryWithEvidence') {
        // The two evidence JSON args get the same validation
        // planWrite applied, duplicates included, and must be
        // the canonical serialization of the validated value.
        const extraUrlsJson = plan.args[4];
        if ([...extraUrlsJson].length > LIMITS.extraUrlsJsonChars) {
          bad('plan extraUrls arg is too long');
        }
        let extraUrls;
        try {
          extraUrls = JSON.parse(extraUrlsJson);
        } catch {
          bad('plan extraUrls arg is not valid JSON');
        }
        const checkedUrls = revalidate(
          'extraUrls',
          () => normalizeExtraEvidenceUrls(url, extraUrls),
        );
        if (JSON.stringify(checkedUrls) !== extraUrlsJson) {
          bad('plan extraUrls arg is not in canonical form; rebuild the plan');
        }
        const filesJson = plan.args[5];
        if ([...filesJson].length > LIMITS.deliveryFilesJsonChars) {
          bad('plan files arg is too long');
        }
        let files;
        try {
          files = JSON.parse(filesJson);
        } catch {
          bad('plan files arg is not valid JSON');
        }
        const checkedFiles = revalidate(
          'files',
          () => normalizeDeliveryFiles(files),
        );
        if (JSON.stringify(checkedFiles) !== filesJson) {
          bad('plan files arg is not in canonical form; rebuild the plan');
        }
      }
    }
    if (plan.method === 'requestRevision') {
      textArg(2, 'note', LIMITS.noteChars);
    }
    if (plan.method === 'disputeDelivery') {
      textArg(2, 'reason', LIMITS.noteChars);
    }
    if (plan.method === 'respondToDispute') {
      textArg(2, 'response', LIMITS.noteChars);
    }
    if (plan.method === 'replyToDisputeResponse') {
      textArg(2, 'reply', LIMITS.noteChars);
    }
    if (plan.method === 'leaveReview') {
      textArg(2, 'text', LIMITS.reviewChars);
    }
    if (plan.method === 'replyToReview') {
      textArg(2, 'reply', LIMITS.reviewChars);
    }
    if (plan.method === 'placeBid') {
      textArg(2, 'note', LIMITS.bidNoteChars, { required: false });
      if (args[1] < LIMITS.minEscrowWei) {
        bad('plan bid amount is below the 0.01 GEN minimum');
      }
    }
    if (plan.method === 'acceptBid'
      || plan.method === 'rejectBid') {
      revalidate('seller', () => checkAddress(plan.args[1], 'seller'));
      if (plan.args[1].toLowerCase() === plan.from.toLowerCase()) {
        bad('plan seller must differ from plan.from (the buyer '
          + 'cannot accept or reject their own bid)');
      }
      // The bound price / revision are the whole point of
      // interfaces 24 / 25: a hand-built plan naming a
      // sub-minimum price the planner would refuse must
      // not sign.
      if (args[2] < LIMITS.minEscrowWei) {
        bad('plan expected bid amount is below the 0.01 GEN '
          + 'minimum; rebuild the plan');
      }
    }
    if (plan.method === 'batchDealActions') {
      // The action and items are the whole call: a tampered
      // or hand-built plan must not sign a batch the planner
      // would have refused (unknown action, oversized,
      // duplicate or malformed items, non-canonical JSON).
      let parsed;
      try {
        parsed = JSON.parse(plan.args[1]);
      } catch {
        bad('plan items arg is not valid JSON');
      }
      const checked = revalidate('items', () => (
        normalizeBatchItems(plan.args[0], parsed)));
      if (JSON.stringify(checked) !== plan.args[1]) {
        bad('plan items arg is not in canonical form; '
          + 'rebuild the plan');
      }
      if ([...plan.args[1]].length > LIMITS.batchItemsJsonChars) {
        bad('plan items arg is too long');
      }
    }
    if (plan.method === 'setSellerAvailability') {
      // The return instant and note are the whole call: a
      // tampered or stale plan must not sign a mark the
      // planner would have refused (a return date already
      // past, under an hour out, or over 90 days out at
      // signing time, or an over-long note).
      textArg(1, 'note', LIMITS.availabilityNoteChars, {
        required: false,
      });
      const now = Math.floor(Date.now() / 1000);
      const until = Number(args[0]);
      if (!Number.isSafeInteger(until)
        || until - now < LIMITS.availabilityWindow[0]
        || until - now > LIMITS.availabilityWindow[1]) {
        bad('plan unavailable_until is outside the availability '
          + 'window; rebuild the plan');
      }
    }
    if (plan.method === 'setBuyerSpendingLimits') {
      // The cap pair is the whole call: a tampered plan
      // must not sign caps the planner would have refused
      // (both zero, which is the clear call's job, or past
      // the uint256 bound the arg check already enforces).
      if (args[0] === 0n && args[1] === 0n) {
        bad('plan spending caps are both zero; rebuild the plan');
      }
    }
    if (plan.method === 'setDealTags') {
      // The tag set is the whole call: a tampered or
      // hand-built plan must not sign labels the planner
      // would have refused (malformed, duplicated, past
      // the cap, non-canonical JSON).
      let parsed;
      try {
        parsed = JSON.parse(plan.args[1]);
      } catch {
        bad('plan tags arg is not valid JSON');
      }
      const checked = revalidate('tags', () => (
        normalizeDealTags(parsed)));
      if (JSON.stringify(checked) !== plan.args[1]) {
        bad('plan tags arg is not in canonical form; '
          + 'rebuild the plan');
      }
      if ([...plan.args[1]].length > LIMITS.dealTagsJsonChars) {
        bad('plan tags arg is too long');
      }
    }
    if (plan.method === 'saveSearch') {
      // The criteria are the whole call: a tampered or
      // hand-built plan must not sign a search the planner
      // would have refused (malformed fields, an inverted
      // range, no criterion, non-canonical spellings).
      const checked = revalidate('savedSearch', () => (
        normalizeSavedSearch({
          name: plan.args[0],
          query: plan.args[1],
          tag: plan.args[2],
          state: plan.args[3],
          sort: plan.args[4],
          minAmountWei: args[5],
          maxAmountWei: args[6],
        })));
      if (checked.name !== plan.args[0]
        || checked.query !== plan.args[1]
        || checked.tag !== plan.args[2]
        || checked.state !== plan.args[3]
        || checked.sort !== plan.args[4]
        || BigInt(checked.min_amount_wei) !== args[5]
        || BigInt(checked.max_amount_wei) !== args[6]) {
        bad('plan saved search args are not in canonical '
          + 'form; rebuild the plan');
      }
    }
    if (plan.method === 'deleteSavedSearch') {
      const name = revalidate('name', () => checkText(
        plan.args[0], 'name', LIMITS.savedSearchNameChars,
      ));
      if (name !== plan.args[0] || name.includes('\n')) {
        bad('plan saved search name is not in canonical '
          + 'form; rebuild the plan');
      }
    }
    if (plan.method === 'followSeller'
      || plan.method === 'unfollowSeller') {
      // The seller is the whole call: a zero, malformed or
      // bad-checksum address must not reach signing, where
      // it would revert or bookmark the wrong worker.
      revalidate('seller', () => checkAddress(plan.args[0], 'seller'));
    }
    if (plan.method === 'withdrawPayments') {
      // The payee is the whole call: a zero, malformed or
      // bad-checksum address must not reach signing, where it
      // would either revert or -- worse, if a checksum typo
      // still parsed -- aim the withdrawal at a payee with no
      // credit while the real one stays unpaid.
      revalidate('payee', () => checkAddress(plan.args[0], 'payee'));
    }

    const milestonesJsonAt = plan.method === 'createMilestoneDeal'
      ? 3
      : plan.method === 'createOpenDeal'
        ? 2
        : undefined;
    if (milestonesJsonAt !== undefined) {
      const milestonesJson = plan.args[milestonesJsonAt];
      if (milestonesJson === '') {
        if (plan.method !== 'createOpenDeal') {
          bad('only an open deal may carry empty milestones');
        }
      } else {
        if ([...milestonesJson].length > LIMITS.milestonesJsonChars) {
          bad(
            `plan milestones arg is longer than ${LIMITS.milestonesJsonChars} ` +
              'characters',
          );
        }
        let parsed;
        try {
          parsed = JSON.parse(milestonesJson);
        } catch {
          bad('plan milestones arg is not valid JSON');
        }
        if (!Array.isArray(parsed) || parsed.length < 1
          || parsed.length > LIMITS.maxMilestones) {
          bad('plan milestones arg must list 1 to 10 milestones');
        }
        let sum = 0n;
        const checked = parsed.map((entry, index) => {
          if (!isPlainObject(entry)) {
            bad(`plan milestones[${index}] must be an object`);
          }
          revalidate(
            `milestones[${index}]`,
            () => checkFields(
              entry,
              ['title', 'criteria', 'amount_wei'],
              `milestones[${index}]`,
            ),
          );
          const title = revalidate(
            `milestones[${index}].title`,
            () => checkText(entry.title, 'milestone title', LIMITS.titleChars),
          );
          const criteria = revalidate(
            `milestones[${index}].criteria`,
            () => checkText(
              entry.criteria,
              'milestone criteria',
              LIMITS.criteriaChars,
            ),
          );
          if (typeof entry.amount_wei !== 'string'
            || !/^(0|[1-9]\d*)$/.test(entry.amount_wei)) {
            bad('plan milestones arg has a malformed amount_wei');
          }
          const amountWei = BigInt(entry.amount_wei);
          if (amountWei < LIMITS.minMilestoneWei) {
            bad(
              `plan milestones[${index}] is below the 0.001 GEN ` +
                'milestone minimum',
            );
          }
          sum += amountWei;
          return { title, criteria, amount_wei: entry.amount_wei };
        });
        if (sum !== valueWei) {
          bad('plan milestone amounts do not add up to plan.valueWei');
        }
        if (JSON.stringify(checked) !== milestonesJson) {
          bad('plan milestones arg is not in canonical form; rebuild the plan');
        }
      }
    }
    if (plan.method === 'releasePartial'
      && (args[2] < 1n || args[2] > 99n)) {
      bad('plan sellerPercent must be between 1 and 99 for a partial release');
    }
    if (plan.method === 'proposeSettlement' && args[2] > 100n) {
      bad('plan sellerPercent is out of range');
    }
    if (plan.method === 'acceptSettlement' && args[2] > 100n) {
      bad('plan expectedPercent is out of range');
    }
    if (args.length > 1 && typeof args[1] === 'bigint'
      && !spec.payable && plan.method !== 'placeBid'
      && args[1] > 999n) {
      bad('plan milestoneIndex is out of range');
    }
    const windowChecks = {
      createDeal: [[3, LIMITS.deliveryWindow], [4, LIMITS.reviewWindow]],
      createMilestoneDeal: [[4, LIMITS.deliveryWindow], [5, LIMITS.reviewWindow]],
      createOpenDeal: [
        [3, LIMITS.deliveryWindow],
        [4, LIMITS.reviewWindow],
        ...(args.length > 5 ? [[5, LIMITS.listingWindow]] : []),
      ],
    }[plan.method] || [];
    for (const [index, [min, max]] of windowChecks) {
      if (args[index] < BigInt(min) || args[index] > BigInt(max)) {
        bad(`plan.args[${index}] window is outside ${min} to ${max} seconds`);
      }
    }
    if (plan.functionName === 'create_open_deal_with_requirements'
      || plan.functionName === 'create_open_deal_with_budget_range') {
      if (args[6] > BigInt(LIMITS.maxRequirementCount)) {
        bad(`plan minCompleted must be at most ${LIMITS.maxRequirementCount}`);
      }
      if (args[7] > BigInt(LIMITS.maxWeightedAvg)) {
        bad(`plan minWeightedAvg must be at most ${LIMITS.maxWeightedAvg}`);
      }
      if (args[8] > BigInt(LIMITS.maxRequirementCount)) {
        bad(
          `plan minDistinctBuyers must be at most ${LIMITS.maxRequirementCount}`,
        );
      }
      if (args[9] > LIMITS.maxWei) {
        bad('plan minSuccessfulScoredAmountWei exceeds the uint256 maximum');
      }
    }
    if (plan.functionName === 'create_open_deal_with_budget_range') {
      if (args[10] < LIMITS.minEscrowWei) {
        bad('plan budgetMinWei is below the 0.01 GEN minimum');
      }
      if (args[10] >= valueWei) {
        bad('plan budgetMinWei must be below plan.valueWei '
          + '(the funded top of the range)');
      }
    }
    if (plan.method === 'extendDeliveryDeadline'
      && (args[2] < BigInt(LIMITS.extensionWindow[0])
        || args[2] > BigInt(LIMITS.extensionWindow[1]))) {
      bad('plan extension is outside the 1 hour to 90 day range');
    }
    if (plan.method === 'extendReviewDeadline'
      && (args[2] < BigInt(LIMITS.reviewExtensionWindow[0])
        || args[2] > BigInt(LIMITS.reviewExtensionWindow[1]))) {
      bad('plan extension is outside the 1 hour to 30 day range');
    }
    return { args, valueWei };
  }

  // Stable fingerprint of a validated plan: every field that
  // decides what would be sent, canonicalized so two spellings
  // of one write share a fingerprint however they were built
  // (planWrite, JSON round-trip, hand-built):
  //   - address case is folded (contract, sender, and the
  //     seller / payee argument -- an address is the same
  //     account in any casing, checksummed or not);
  //   - createOpenDeal's fixed-price contract variants collapse to
  //     the shortest equivalent one: the plain variant lists
  //     for the contract-default 30 days with no rating floor,
  //     so an explicit listingWindow of 30d, and a
  //     requirements variant whose floors are all zero (each
  //     zero disables that floor), are that same listing.
  // Text arguments are never folded: a title that happens to
  // look like an address is still a title.
  planFingerprint(plan) {
    // A malformed plan is bad_plan here too, not a raw
    // TypeError from destructuring: every other plan entry
    // point (checkPlan, executePlan) refuses structurally.
    // Only the shape the fingerprint reads is checked -- a
    // dry-run plan with from: null still fingerprints, which
    // checkPlan would refuse for execution.
    if (!isPlainObject(plan)
      || typeof plan.method !== 'string'
      || typeof plan.functionName !== 'string'
      || typeof plan.contractAddress !== 'string'
      || typeof plan.network !== 'string'
      || typeof plan.chainId !== 'number'
      || !(typeof plan.from === 'string' || plan.from === null)
      || !Array.isArray(plan.args)
      || plan.args.some((arg) => typeof arg !== 'string')
      || !Array.isArray(plan.argTypes)
      || plan.argTypes.some((type) => typeof type !== 'string')
      || typeof plan.valueWei !== 'string') {
      fail(
        'plan must be a plan object from planWrite (method, ' +
          'functionName, contractAddress, network, chainId, ' +
          'from, string args/argTypes and valueWei)',
        'bad_plan',
        { param: 'plan' },
      );
    }
    let { functionName } = plan;
    let args = [...plan.args];
    let argTypes = [...plan.argTypes];
    if ((plan.method === 'createDeal'
      || plan.method === 'createMilestoneDeal'
      || plan.method === 'withdrawPayments')
      && typeof args[0] === 'string') {
      args[0] = args[0].toLowerCase();
    }
    if ((plan.method === 'acceptBid'
      || plan.method === 'rejectBid')
      && typeof args[1] === 'string') {
      args[1] = args[1].toLowerCase();
    }
    if (plan.method === 'createOpenDeal'
      && plan.functionName !== 'create_open_deal_with_budget_range') {
      const listing = args.length > 5 ? args[5] : '2592000';
      const floors = args.slice(6);
      const hasFloors = floors.some((floor) => floor !== '0');
      if (!hasFloors && listing === '2592000') {
        functionName = 'create_open_deal';
        args = args.slice(0, 5);
      } else if (!hasFloors) {
        functionName = 'create_open_deal_with_listing_window';
        args = [...args.slice(0, 5), listing];
      } else {
        functionName = 'create_open_deal_with_requirements';
        args = [...args.slice(0, 5), listing, ...floors];
      }
      argTypes = WRITE_SPECS.createOpenDeal.variants[functionName];
    }
    return keccak256Hex(JSON.stringify([
      String(plan.contractAddress).toLowerCase(),
      plan.network,
      plan.chainId,
      String(plan.from).toLowerCase(),
      plan.method,
      functionName,
      args,
      argTypes,
      plan.valueWei,
    ]));
  }

  // Every client method a write will need, checked before
  // anything is estimated or sent: discovering a missing
  // waitForTransactionReceipt after broadcast (or a missing
  // writeContract reported as "may have been sent") is exactly
  // the ambiguity the error shapes exist to prevent.
  requireWriteClientMethods(wait) {
    const missing = [];
    for (const method of [
      'estimateTransactionFeesForWrite',
      'estimateTransactionFees',
      'writeContract',
    ]) {
      if (typeof this.writeClient?.[method] !== 'function') {
        missing.push(`writeClient.${method}`);
      }
    }
    if (wait
      && typeof this.readClient?.waitForTransactionReceipt !== 'function') {
      missing.push('readClient.waitForTransactionReceipt');
    }
    if (missing.length > 0) {
      fail(
        `chain client is missing required method(s): ${missing.join(', ')}; ` +
          'nothing was sent',
        'bad_client',
        { broadcast: false },
      );
    }
  }

  _recordExecutedPlan(fingerprint, record) {
    this._executedPlans.set(fingerprint, record);
    // Bounded registry: the oldest entries fall out first. A
    // plan evicted this way can be executed again without
    // force -- the guard is a same-process safety net against
    // accidental double-sends, not a permanent ledger.
    while (this._executedPlans.size > 1000) {
      const oldest = this._executedPlans.keys().next().value;
      this._executedPlans.delete(oldest);
    }
  }

  // options: { wait, intervalMs, retries, timeoutMs, signal,
  // onBroadcast, onStatus, force }. timeoutMs / signal bound
  // the whole call; where the stop lands decides the error:
  //   - queued behind another write, or before broadcast:
  //     nothing was sent (broadcast: false);
  //   - while broadcasting, before a hash came back (a stop,
  //     a writeContract throw, or a missing/malformed hash):
  //     the transaction may or may not have been sent, so the
  //     error says to check the account instead of resending
  //     (broadcast: false, unconfirmed, noRetry);
  //   - while waiting for finalization: the error carries the
  //     hash (broadcast: true, unconfirmed, noRetry) so the
  //     transaction can be tracked instead of resent.
  // onBroadcast(hash) fires once a hash exists, even if the
  // deadline already passed while broadcasting -- the caller
  // needs the hash either way. onStatus({status, method,
  // functionName, hash?}) reports estimating_fees, broadcasting,
  // broadcast, waiting_for_finalization and finalized.
  // Callback exceptions are ignored: a progress hook must not
  // lose a broadcast transaction's result.
  //
  // Duplicate guard (per client instance; reuse one client
  // per account): executing a plan whose fingerprint is
  // already in flight merges into that broadcast instead of
  // sending twice, and executing one that already broadcast
  // (hash known, or outcome unconfirmed) is refused with code
  // 'duplicate_plan' carrying the earlier hash. Merging shares
  // the broadcast, not the first caller's wait choice: a
  // merged caller with wait:false returns at broadcast even
  // while the first caller still waits for finalization, and
  // one with wait:true runs its own finalization wait (its
  // intervalMs / retries / deadline) even when the first
  // caller did not wait at all. Pass { force: true } only for
  // a deliberate repeat -- it waits for any in-flight copy to
  // settle, then sends again.
  // Writes from this account are serialized through the
  // broadcast phase (fee estimate + send), so concurrent
  // writes cannot race on nonce/fee state; the finalization
  // wait runs outside the queue.
  async executePlan(plan, options = {}) {
    // Validate the options bag before destructuring it: a
    // null / array / primitive options value is a bad_input
    // AgentEscrowError like every other refusal here, never a
    // raw TypeError from the destructure.
    const call = checkCallOptions(
      options,
      ['wait', 'intervalMs', 'retries', 'timeoutMs', 'signal',
        'onBroadcast', 'onStatus', 'force'],
      'execute options',
    );
    const {
      wait = true, intervalMs = 4000, retries = 180,
      onBroadcast, onStatus, force = false,
    } = options;
    if (call.timeoutMs === undefined) call.timeoutMs = this.timeoutMs;
    if (typeof wait !== 'boolean') fail('wait must be a boolean', 'bad_input');
    if (typeof force !== 'boolean') fail('force must be a boolean', 'bad_input');
    checkWaitTiming(intervalMs, retries);
    for (const [field, callback] of [
      ['onBroadcast', onBroadcast],
      ['onStatus', onStatus],
    ]) {
      if (callback !== undefined && typeof callback !== 'function') {
        fail(`${field} must be a function`, 'bad_input');
      }
    }
    const account = this.requireAccount();
    // Re-verify the signer right before execution: account or
    // writeClient may have been swapped since construction.
    checkWriteClientSigner(account, this.writeClient);
    const { args, valueWei } = this.checkPlan(plan);
    this.requireWriteClientMethods(wait);
    const fingerprint = this.planFingerprint(plan);

    const notify = (status, hash) => {
      if (!onStatus) return;
      try {
        onStatus({
          status,
          method: plan.method,
          functionName: plan.functionName,
          ...(hash ? { hash } : {}),
        });
      } catch {
        // Progress hooks never change the outcome; see above.
      }
    };
    const fireBroadcast = (hash) => {
      if (!onBroadcast || !hash) return;
      try {
        onBroadcast(hash);
      } catch {
        // Progress hooks never change the outcome; see above.
      }
    };

    const inflight = this._inflightPlans.get(fingerprint);
    if (inflight && !force) {
      // Same write already running: share its broadcast
      // instead of sending twice, then honour this caller's
      // own wait choice (see above). This caller's broadcast
      // hook still fires with the hash, so merging cannot hide
      // it, and its own deadline still bounds how long it
      // waits for the broadcast -- the shared execution itself
      // continues either way.
      const mergeOperation = startOperation(call);
      try {
        const broadcast = await mergeOperation.race(
          inflight.broadcast,
          (reason) => stoppedError(
            reason,
            call,
            (reason === 'timeout'
              ? `write timed out after ${call.timeoutMs} ms `
              : 'write aborted ')
              + 'while an identical plan was already in flight; '
              + 'that execution continues -- track it instead of '
              + 'resending',
            { broadcast: false, unconfirmed: true, noRetry: true },
          ),
        );
        notify('broadcast', broadcast.hash);
        fireBroadcast(broadcast.hash);
        // A copy: the first caller's wait mutates its result
        // as finalization lands, and a wait:false caller must
        // keep the broadcast-time snapshot it asked for.
        if (!wait) return { ...broadcast.result };
        return await this._waitForPlan({
          plan,
          call,
          operation: mergeOperation,
          notify,
          intervalMs,
          retries,
          result: { ...broadcast.result },
          hash: broadcast.hash,
          explorerUrl: broadcast.explorerUrl,
        });
      } finally {
        mergeOperation.dispose();
      }
    }
    if (!force && this._executedPlans.has(fingerprint)) {
      const earlier = this._executedPlans.get(fingerprint);
      fail(
        'this plan was already executed by this client'
          + (earlier.hash ? ` (transaction ${earlier.hash})` : '')
          + '; refusing to send it again -- pass { force: true } '
          + 'only for a deliberate repeat',
        'duplicate_plan',
        {
          broadcast: Boolean(earlier.hash),
          ...(earlier.hash ? { hash: earlier.hash } : {}),
          ...(earlier.explorerUrl
            ? { explorerUrl: earlier.explorerUrl }
            : {}),
          unconfirmed: !earlier.hash,
          noRetry: true,
        },
      );
    }

    const operation = startOperation(call);
    const stoppedBeforeBroadcast = (reason) => stoppedError(
      reason,
      call,
      reason === 'timeout'
        ? `write timed out after ${call.timeoutMs} ms before broadcast; ` +
          'nothing was sent'
        : 'write aborted before broadcast; nothing was sent',
      { broadcast: false },
    );

    // The in-flight entry carries the broadcast separately
    // from this caller's full execution, so a merged caller
    // can take the hash at broadcast and then wait (or not)
    // on its own terms.
    let resolveBroadcast;
    let rejectBroadcast;
    const broadcastPromise = new Promise((resolve, reject) => {
      resolveBroadcast = resolve;
      rejectBroadcast = reject;
    });
    // A merged caller may attach after the rejection; keep it
    // handled meanwhile (awaiting the original still throws).
    broadcastPromise.catch(() => {});
    const execution = (async () => {
      try {
        // A forced repeat of an in-flight plan waits for that
        // copy to settle first; the write queue then serializes
        // the actual broadcasts either way.
        if (inflight) await inflight.execution.catch(() => {});
        const broadcast = await this._enqueueBroadcast(
          operation,
          stoppedBeforeBroadcast,
          () => this._broadcastPlan({
            plan, account, args, valueWei, call, operation,
            notify, fireBroadcast, stoppedBeforeBroadcast,
            markExecuted: (record) =>
              this._recordExecutedPlan(fingerprint, record),
          }),
        );
        resolveBroadcast(broadcast);
        if (!wait) return broadcast.result;
        return await this._waitForPlan({
          plan, call, operation, notify, intervalMs, retries,
          ...broadcast,
        });
      } catch (error) {
        // Before broadcast this releases merged callers with
        // the same failure; after it, the promise is already
        // resolved and this is a no-op, so a wait failure of
        // this caller never reaches a merged wait:false caller
        // that already has its hash.
        rejectBroadcast(error);
        throw error;
      } finally {
        operation.dispose();
      }
    })();
    const entry = { broadcast: broadcastPromise, execution };
    this._inflightPlans.set(fingerprint, entry);
    const forget = () => {
      if (this._inflightPlans.get(fingerprint) === entry) {
        this._inflightPlans.delete(fingerprint);
      }
    };
    execution.then(forget, forget);
    return execution;
  }

  // Serialize the broadcast phase per account. The caller's
  // deadline covers the queue wait: a stop while queued
  // rejects promptly and the queued task, when its turn comes,
  // sees the stop and sends nothing.
  _enqueueBroadcast(operation, stoppedBeforeBroadcast, task) {
    let started = false;
    const run = this._writeQueueTail.then(async () => {
      started = true;
      operation.throwIfStopped(stoppedBeforeBroadcast);
      return task();
    });
    const tail = run.catch(() => {});
    this._writeQueueTail = tail;
    // Once this link settles and nothing newer is queued
    // behind it, drop the chain: each link's closure retains
    // its plan, so a long-lived client that never resets the
    // tail keeps every plan it ever broadcast alive.
    tail.then(() => {
      if (this._writeQueueTail === tail) {
        this._writeQueueTail = Promise.resolve();
      }
    });
    if (!operation.hasDeadline) return run;
    return Promise.race([
      run,
      operation.whenStopped.then((reason) => {
        if (!started) throw stoppedBeforeBroadcast(reason);
        return run;
      }),
    ]);
  }

  async _broadcastPlan({
    plan, account, args, valueWei, call, operation,
    notify, fireBroadcast, stoppedBeforeBroadcast, markExecuted,
  }) {
    const base = {
      account,
      address: this.contractAddress,
      functionName: plan.functionName,
      args,
      value: valueWei,
      ...(operation.hasDeadline ? { signal: operation.signal } : {}),
    };
    const stoppedBroadcasting = (reason) => stoppedError(
      reason,
      call,
      (reason === 'timeout'
        ? `write timed out after ${call.timeoutMs} ms while broadcasting`
        : 'write aborted while broadcasting')
        + '; no hash was returned, so the transaction may or may not '
        + 'have been sent -- check the account before resending',
      { broadcast: false, unconfirmed: true, noRetry: true },
    );
    operation.throwIfStopped(stoppedBeforeBroadcast);
    notify('estimating_fees');
    const fees = await operation.race(
      feesForWrite(this.writeClient, base),
      stoppedBeforeBroadcast,
    );
    const { estimateWarning, ...feeFields } = fees;
    operation.throwIfStopped(stoppedBeforeBroadcast);
    notify('broadcasting');
    let hash;
    try {
      hash = await operation.race(
        this.writeClient.writeContract({ ...base, fees: feeFields }),
        stoppedBroadcasting,
      );
    } catch (error) {
      // No hash came back, so broadcast is unproven either
      // way: the request may have reached the chain before
      // the failure (a dropped connection after submission
      // looks exactly like one before it). Register the plan
      // as executed-unconfirmed so an accidental retry is
      // refused, and carry unconfirmed + noRetry, not just
      // broadcast: false -- a caller branching on those flags
      // must not read this as "nothing was sent, safe to
      // resend" and double-send. A stop error already says
      // exactly that and passes through wrapError.
      markExecuted({ hash: null, explorerUrl: null });
      throw wrapError(error, 'write_failed', {
        broadcast: false,
        unconfirmed: true,
        noRetry: true,
      });
    }
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      // A missing or malformed hash cannot be tracked, and the
      // write may still have been broadcast: same unconfirmed
      // shape, and the plan is registered so a blind retry is
      // refused. The returned value is not echoed -- it is
      // untrusted transport output.
      markExecuted({ hash: null, explorerUrl: null });
      fail(
        'writeContract returned no valid transaction hash '
          + '(expected 0x + 64 hex digits); the write may or may '
          + 'not have been broadcast -- check the account before '
          + 'resending',
        'write_failed',
        { broadcast: false, unconfirmed: true, noRetry: true },
      );
    }
    const explorerUrl = `${this.network.explorer}/tx/${hash}`;
    markExecuted({ hash, explorerUrl });
    const result = {
      hash,
      broadcast: true,
      method: plan.method,
      functionName: plan.functionName,
      explorerUrl,
      finalized: false,
      succeeded: null,
      executionResult: null,
    };
    if (estimateWarning) result.estimateWarning = estimateWarning;
    notify('broadcast', hash);
    fireBroadcast(hash);
    return { result, hash, explorerUrl };
  }

  // Shared finalization wait behind executePlan and the
  // public waitForTransaction recovery query: poll until
  // finalized, then let the execution result -- never
  // finalization alone -- decide success. Every failure
  // carries the hash, so the outcome can be tracked (or
  // re-queried later) instead of resent.
  async _waitForReceipt({
    call, operation, intervalMs, retries, hash, explorerUrl,
  }) {
    const stoppedWaiting = (reason) => stoppedError(
      reason,
      call,
      (reason === 'timeout'
        ? `transaction ${hash} was broadcast but waiting for ` +
          `finalization timed out after ${call.timeoutMs} ms`
        : `transaction ${hash} was broadcast but waiting for ` +
          'finalization was aborted')
        + '; track it by hash instead of resending',
      {
        hash,
        broadcast: true,
        explorerUrl,
        succeeded: null,
        unconfirmed: true,
        noRetry: true,
      },
    );
    let receipt;
    try {
      operation.throwIfStopped(stoppedWaiting);
      receipt = await operation.race(
        this.readClient.waitForTransactionReceipt({
          hash,
          waitUntil: 'finalized',
          interval: intervalMs,
          retries,
          fullTransaction: true,
          ...(operation.hasDeadline
            ? { signal: operation.signal }
            : {}),
        }),
        stoppedWaiting,
      );
    } catch (error) {
      if (error instanceof AgentEscrowError) throw error;
      // The transaction is on its way; losing the hash here is
      // how double-sends happen. Carry it on the error.
      throw wrapError(
        new Error(
          `transaction ${hash} was broadcast but waiting for ` +
            `finalization failed (${sanitizeErrorMessage(error)}); ` +
            'track it by hash instead of resending',
        ),
        'wait_failed',
        {
          hash,
          broadcast: true,
          explorerUrl,
          succeeded: null,
          unconfirmed: true,
          noRetry: true,
          cause: error,
        },
      );
    }
    const outcome = assertExecutionSucceeded(receipt, { hash, explorerUrl });
    return { receipt, outcome };
  }

  async _waitForPlan({
    plan, call, operation, notify, intervalMs, retries,
    result, hash, explorerUrl,
  }) {
    notify('waiting_for_finalization', hash);
    const { receipt, outcome } = await this._waitForReceipt({
      call, operation, intervalMs, retries, hash, explorerUrl,
    });
    result.finalized = true;
    result.succeeded = outcome.succeeded;
    result.executionResult = outcome.executionResult;
    result.receipt = receipt;
    notify('finalized', hash);
    return result;
  }

  // Public recovery query for a transaction hash: the way
  // back after a write returned at broadcast (wait: false),
  // timed out or aborted while waiting, failed its wait, or
  // was broadcast by another process -- anywhere the hash is
  // known but the outcome is not. Waits for finalization
  // and verifies the execution result exactly like
  // executePlan's own wait, resolving
  // { hash, broadcast, explorerUrl, finalized, succeeded,
  // executionResult, receipt } only on verified success.
  // A verified execution failure throws 'execution_failed',
  // an unverifiable outcome 'execution_unconfirmed', and a
  // stopped/failed wait 'timeout' / 'aborted' / 'wait_failed'
  // -- every error carries the hash and noRetry, because
  // re-querying is always safe and resending never is.
  // options: { intervalMs, retries, timeoutMs, signal },
  // with the client-level timeoutMs as the default deadline.
  // Read-only: no account or signer is needed.
  async waitForTransaction(hash, options = {}) {
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      fail(
        'hash must be a transaction hash (0x + 64 hex digits)',
        'bad_input',
        { param: 'hash' },
      );
    }
    const call = checkCallOptions(
      options,
      ['intervalMs', 'retries', 'timeoutMs', 'signal'],
      'waitForTransaction options',
    );
    const { intervalMs = 4000, retries = 180 } = options;
    checkWaitTiming(intervalMs, retries);
    if (call.timeoutMs === undefined) call.timeoutMs = this.timeoutMs;
    if (typeof this.readClient?.waitForTransactionReceipt !== 'function') {
      fail(
        'chain client is missing required method(s): '
          + 'readClient.waitForTransactionReceipt',
        'bad_client',
        { broadcast: false },
      );
    }
    const explorerUrl = `${this.network.explorer}/tx/${hash}`;
    const operation = startOperation(call);
    try {
      const { receipt, outcome } = await this._waitForReceipt({
        call, operation, intervalMs, retries, hash, explorerUrl,
      });
      return {
        hash,
        broadcast: true,
        explorerUrl,
        finalized: true,
        succeeded: outcome.succeeded,
        executionResult: outcome.executionResult,
        receipt,
      };
    } finally {
      operation.dispose();
    }
  }

  async write(method, input = {}, options = {}) {
    return this.executePlan(this.planWrite(method, input), options);
  }

  createDeal(input, options) { return this.write('createDeal', input, options); }
  createMilestoneDeal(input, options) { return this.write('createMilestoneDeal', input, options); }
  createOpenDeal(input, options) { return this.write('createOpenDeal', input, options); }
  acceptOpenDeal(dealId, options) { return this.write('acceptOpenDeal', { dealId }, options); }
  placeBid(input, options) { return this.write('placeBid', input, options); }
  withdrawBid(dealId, options) { return this.write('withdrawBid', { dealId }, options); }
  acceptBid(input, options) { return this.write('acceptBid', input, options); }
  rejectBid(input, options) { return this.write('rejectBid', input, options); }
  acceptDeal(dealId, options) { return this.write('acceptDeal', { dealId }, options); }
  rejectDeal(dealId, options) { return this.write('rejectDeal', { dealId }, options); }
  continueDeal(dealId, options) { return this.write('continueDeal', { dealId }, options); }
  terminateDeal(dealId, options) { return this.write('terminateDeal', { dealId }, options); }
  cancelDeal(dealId, options) { return this.write('cancelDeal', { dealId }, options); }
  requestCancel(dealId, options) { return this.write('requestCancel', { dealId }, options); }
  withdrawCancelRequest(dealId, options) { return this.write('withdrawCancelRequest', { dealId }, options); }
  approveCancel(dealId, options) { return this.write('approveCancel', { dealId }, options); }
  sellerAbandon(dealId, options) { return this.write('sellerAbandon', { dealId }, options); }
  expireListing(dealId, options) { return this.write('expireListing', { dealId }, options); }
  expireSellerAccept(dealId, options) { return this.write('expireSellerAccept', { dealId }, options); }
  expirePause(dealId, options) { return this.write('expirePause', { dealId }, options); }
  extendDeliveryDeadline(input, options) { return this.write('extendDeliveryDeadline', input, options); }
  extendReviewDeadline(input, options) { return this.write('extendReviewDeadline', input, options); }
  submitDelivery(input, options) { return this.write('submitDelivery', input, options); }
  submitDeliveryWithEvidence(input, options) {
    return this.write('submitDeliveryWithEvidence', input, options);
  }
  acceptDelivery(input, options) { return this.write('acceptDelivery', input, options); }
  releasePartial(input, options) { return this.write('releasePartial', input, options); }
  requestRevision(input, options) { return this.write('requestRevision', input, options); }
  disputeDelivery(input, options) { return this.write('disputeDelivery', input, options); }
  respondToDispute(input, options) { return this.write('respondToDispute', input, options); }
  replyToDisputeResponse(input, options) {
    return this.write('replyToDisputeResponse', input, options);
  }
  leaveReview(input, options) { return this.write('leaveReview', input, options); }
  replyToReview(input, options) { return this.write('replyToReview', input, options); }
  withdrawDispute(input, options) { return this.write('withdrawDispute', input, options); }
  proposeSettlement(input, options) { return this.write('proposeSettlement', input, options); }
  acceptSettlement(input, options) { return this.write('acceptSettlement', input, options); }
  revokeSettlement(input, options) { return this.write('revokeSettlement', input, options); }
  withdrawPayments(payee, options) {
    return this.write('withdrawPayments', { payee }, options);
  }
  followSeller(seller, options) {
    return this.write('followSeller', { seller }, options);
  }
  unfollowSeller(seller, options) {
    return this.write('unfollowSeller', { seller }, options);
  }
  judgeDelivery(input, options) { return this.write('judgeDelivery', input, options); }
  claimTimeout(input, options) { return this.write('claimTimeout', input, options); }
  batchDealActions(input, options) {
    return this.write('batchDealActions', input, options);
  }
  setSellerAvailability(input, options) {
    return this.write('setSellerAvailability', input, options);
  }
  clearSellerAvailability(options) {
    return this.write('clearSellerAvailability', {}, options);
  }
  setBuyerSpendingLimits(input, options) {
    return this.write('setBuyerSpendingLimits', input, options);
  }
  clearBuyerSpendingLimits(options) {
    return this.write('clearBuyerSpendingLimits', {}, options);
  }
  setDealTags(input, options) {
    return this.write('setDealTags', input, options);
  }
  saveSearch(input, options) {
    return this.write('saveSearch', input, options);
  }
  deleteSavedSearch(input, options) {
    return this.write('deleteSavedSearch', input, options);
  }
}

// Create a client. Pass `sdk` / `readClient` / `writeClient` /
// `account` to inject fakes in tests; otherwise genlayer-js is
// loaded and clients are built from the network preset. Without a
// private key the client is read-only. contractAddress defaults
// only where a deployment is known (Studio Next); on Clarke it
// must be given explicitly.
export async function createAgentEscrowClient(options = {}) {
  checkFields(
    options,
    [...CLIENT_FIELDS, 'privateKey', 'sdk'],
    'client options',
  );
  const {
    contractAddress,
    network = 'studio-next',
    rpcUrl,
    privateKey,
    account,
    sdk,
    readClient,
    writeClient,
    timeoutMs,
    maxReadRetries,
    onReadRetry,
  } = options;
  // Validate the defaults before loading anything, so a bad
  // value fails the same way whether or not genlayer-js is
  // installed yet.
  checkTimeoutMs(timeoutMs);
  checkMaxReadRetries(maxReadRetries);
  checkOnReadRetry(onReadRetry);
  if (privateKey !== undefined && account !== undefined && account !== null) {
    fail(
      'pass only one of privateKey / account; refusing to guess ' +
        'which signer was meant',
      'bad_client',
    );
  }
  const resolvedNetwork = resolveNetwork(network);
  const checkedRpc = checkRpcUrl(rpcUrl);
  // Validate everything checkable offline before loading
  // genlayer-js, so a malformed contract address, account,
  // injected client or key fails as itself instead of being
  // masked by missing_dependency (or a derivation error) on
  // a machine where the dependency is not installed yet.
  if (contractAddress !== undefined) {
    checkAddress(contractAddress, 'contractAddress');
  }
  if (account !== undefined && account !== null) {
    if (!isPlainObject(account)) fail('account must be an object', 'bad_client');
    checkAddress(account.address, 'account address');
  }
  for (const [name, client] of [['readClient', readClient], ['writeClient', writeClient]]) {
    if (client !== undefined && client !== null
      && (typeof client !== 'object' || !client)) {
      fail(`${name} must be a chain client object`, 'bad_client');
    }
  }
  if (privateKey !== undefined) checkPrivateKeyShape(privateKey);
  // Fail on a missing Clarke contract before loading anything.
  if (contractAddress === undefined && !KNOWN_DEPLOYMENTS[resolvedNetwork.key]) {
    fail(
      `no known Agent Escrow deployment on ${resolvedNetwork.key}; ` +
        'pass contractAddress explicitly (the Studio Next ' +
        'address is never used as a default on another network)',
      'missing_contract',
    );
  }
  let resolvedAccount = account ?? null;
  let resolvedRead = readClient ?? null;
  let resolvedWrite = writeClient ?? null;

  if (!resolvedRead || (privateKey !== undefined && !resolvedAccount)
    || (resolvedAccount && !resolvedWrite)) {
    const loaded = sdk || (await loadSdk());
    if (privateKey !== undefined && !resolvedAccount) {
      resolvedAccount = accountFromPrivateKey(loaded, privateKey);
    }
    if (!resolvedRead) {
      resolvedRead = makeChainClient(loaded, resolvedNetwork, checkedRpc, null);
    }
    if (resolvedAccount && !resolvedWrite) {
      resolvedWrite = makeChainClient(
        loaded,
        resolvedNetwork,
        checkedRpc,
        resolvedAccount,
      );
    }
  }

  return new AgentEscrowClient({
    contractAddress,
    network: resolvedNetwork.key,
    rpcUrl: checkedRpc,
    account: resolvedAccount,
    readClient: resolvedRead,
    writeClient: resolvedWrite,
    timeoutMs,
    maxReadRetries,
    onReadRetry,
  });
}

export const WRITE_METHODS = Object.freeze(Object.keys(WRITE_SPECS));
