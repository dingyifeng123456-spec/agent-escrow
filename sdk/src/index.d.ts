// Type definitions for @agent-escrow/sdk.
//
// Hand-written to match src/index.js and the contract's JSON
// views (contracts/delivery_escrow.py): wei amounts travel as
// decimal strings, timestamps and counters as numbers, and
// every failure is an AgentEscrowError with a stable code.
// Runtime validation is stricter than these types in places
// (unknown fields, EIP-55 checksums, contract limits); the
// types describe the shapes, the client enforces the rules.

export type Address = string;
export type NetworkName = 'studio-next' | 'clarke';

/** Non-negative integer as accepted for ids, counts, percents. */
export type UintInput = number | bigint | string;
/** Seconds, or a duration string such as '7d', '72h', '90m'. */
export type WindowInput = number | bigint | string;
/**
 * GEN decimal amount, parsed exactly (no floating point).
 * A string must be plain decimal ("0.01"); exponent spelling
 * as text ("1e-7") is rejected. A number is read through its
 * shortest decimal spelling, exponent form included (1e-7 is
 * 0.0000001 GEN). Either way the result must fit uint256 wei.
 */
export type GenAmountInput = string | number;

export interface NetworkPreset {
  key: NetworkName;
  label: string;
  chainExport: string;
  chainId: number;
  rpcUrl: string;
  explorer: string;
}

/**
 * The older v3 Studio Next deployment. This SDK targets the
 * current contract interface (interface_version 31), which
 * needs a new deployment; part of the read/write surface --
 * releasePartial, replyToDisputeResponse, claimable,
 * withdrawPayments and extendReviewDeadline included -- is
 * unavailable against v3, and its deal views carry no
 * locked_amount_wei / paid_out_amount_wei.
 */
export declare const DEFAULT_CONTRACT_ADDRESS: string;
export declare const KNOWN_DEPLOYMENTS: Readonly<{ 'studio-next': string }>;

export declare const NETWORKS: Readonly<
  Record<NetworkName, Readonly<Omit<NetworkPreset, 'key'>>>
>;

export interface Limits {
  titleChars: number;
  criteriaChars: number;
  noteChars: number;
  /** Written review / reply cap (contract MAX_REVIEW_CHARS). */
  reviewChars: number;
  /** Saved sellers per follower (contract MAX_FOLLOWING). */
  maxFollowing: number;
  /** Standing bids per budget-range listing (contract MAX_ACTIVE_BIDS). */
  maxActiveBids: number;
  /** Bid entries kept per listing (contract MAX_BID_ENTRIES). */
  maxBidEntries: number;
  /** Bid note cap (contract MAX_BID_NOTE_CHARS). */
  bidNoteChars: number;
  /** Deals per batch_deal_actions call (contract MAX_BATCH_ITEMS). */
  maxBatchItems: number;
  /** Serialized batch items_json cap (contract). */
  batchItemsJsonChars: number;
  /** Availability note cap (contract MAX_AVAILABILITY_NOTE_CHARS). */
  availabilityNoteChars: number;
  /** Return-date range: 1 hour to 90 days out. */
  availabilityWindow: readonly [number, number];
  /** Availability changes per rolling 30 days (contract). */
  maxAvailabilityChanges: number;
  /** Rolling spending window (contract SPENDING_WINDOW_SECONDS). */
  spendingWindowSeconds: number;
  /** Hourly spend bucket (contract SPEND_BUCKET_SECONDS). */
  spendBucketSeconds: number;
  /** Delayed-raise wait (contract). */
  spendingLimitIncreaseDelaySeconds: number;
  /** Spending-limit changes per rolling 30 days (contract). */
  maxSpendingLimitChanges: number;
  /** Category tags per deal (contract MAX_DEAL_TAGS). */
  maxDealTags: number;
  /** Tag length range (contract MIN+MAX_DEAL_TAG_CHARS). */
  dealTagChars: readonly [number, number];
  /** Serialized tags_json cap (contract). */
  dealTagsJsonChars: number;
  /** Tag changes per deal (contract MAX_DEAL_TAG_CHANGES). */
  maxDealTagChanges: number;
  /** Saved searches per address (contract MAX_SAVED_SEARCHES). */
  maxSavedSearches: number;
  /** Saved-search name cap (contract). */
  savedSearchNameChars: number;
  /** Saved-search query cap (contract). */
  savedSearchQueryChars: number;
  /** Saved-search changes per rolling 30 days (contract). */
  maxSavedSearchChanges: number;
  /** Newest deals price guidance scans (contract
   * PRICE_GUIDANCE_SCAN_LIMIT). */
  priceGuidanceScanLimit: number;
  /** Samples a price suggestion needs (contract). */
  priceGuidanceMinSample: number;
  /** Distinct buyers a price suggestion needs (contract). */
  priceGuidanceMinDistinctBuyers: number;
  /** Samples one buyer contributes (contract). */
  priceGuidanceMaxPerBuyer: number;
  /** Samples one seller contributes (contract). */
  priceGuidanceMaxPerSeller: number;
  /** Newest deals recommendations scan (contract
   * RECOMMENDATION_SCAN_LIMIT). */
  recommendationScanLimit: number;
  /** Counted completions one buyer contributes (contract). */
  recommendationMaxPerBuyer: number;
  urlChars: number;
  maxMilestones: number;
  /** Serialized milestones_json cap, in code points. */
  milestonesJsonChars: number;
  /** Cap for minCompleted / minDistinctBuyers requirement floors. */
  maxRequirementCount: number;
  /** Cap for the minWeightedAvg requirement floor. */
  maxWeightedAvg: number;
  maxExtraEvidencePages: number;
  maxDeliveryFiles: number;
  fileNameChars: number;
  extraUrlsJsonChars: number;
  deliveryFilesJsonChars: number;
  minEscrowWei: bigint;
  minMilestoneWei: bigint;
  /** uint256 ceiling every wei amount must fit. */
  maxWei: bigint;
  deliveryWindow: readonly [number, number];
  reviewWindow: readonly [number, number];
  listingWindow: readonly [number, number];
  extensionWindow: readonly [number, number];
  /** extend_review_deadline argument range: 1 hour to 30 days. */
  reviewExtensionWindow: readonly [number, number];
  /** Page size cap: pagination limit must be 1..maxPageLimit. */
  maxPageLimit: number;
  /** Finalization polling floor for intervalMs. */
  minPollIntervalMs: number;
}

export declare const LIMITS: Readonly<Limits>;

/** Contract interface version this SDK targets (get_stats). */
export declare const SUPPORTED_INTERFACE_VERSION: 31;

/** Features gated on the deployment's interface version. */
export type InterfaceFeature =
  | 'releasePartial'
  | 'replyToDisputeResponse'
  | 'claimable'
  | 'withdrawPayments'
  | 'extendReviewDeadline'
  | 'sellerRequestCancel'
  | 'releasePartialWhileDisputed'
  | 'userStatement'
  | 'dealTemplate'
  | 'sellerReviews'
  | 'deliveryHistory'
  | 'sellerFollowing'
  | 'dealAuditLog'
  | 'deadlineReminders'
  | 'budgetRangeBids'
  | 'batchDealActions'
  | 'sellerAvailability'
  | 'buyerSpendingLimits'
  | 'dealTags'
  | 'savedSearches'
  | 'priceGuidance'
  | 'recommendedDeals'
  /**
   * Interface 21: price-guidance / recommendation
   * history counts successful completions only (every
   * milestone accepted, judged or settled at an overall
   * seller share of at least half) in the on-chain
   * views; the offline derivations always apply it.
   */
  | 'successfulCompletionHistory'
  /**
   * Interface 22: safe-direction exits land even at a spent
   * anti-churn cap (withdrawing a bid, clearing an
   * availability mark, cancelling a pending spending-limit
   * raise, entering the emergency freeze) and overdue
   * reminder rows name claim_timeout; the offline
   * derivations always apply both rules.
   */
  | 'safeExitActions'
  /**
   * Interface 23: clearing a deal's tags at the lifetime
   * change cap and deleting a saved search at the
   * rolling change cap land even when the cap is spent
   * (each still records its change); the offline
   * derivations always apply the rule.
   */
  | 'discoveryExitActions'
  /**
   * Interface 23: price guidance caps one seller's
   * samples at three and a recommended-deals history
   * deal the seller also bid on counts its tags once;
   * the offline derivations always apply both rules.
   */
  | 'balancedDiscoveryReads'
  /**
   * Interface 24: accept_bid binds the exact bid read
   * (expected amount and bid revision; a revision after
   * the read reverts) and a full bid book prunes its
   * oldest withdrawn entries to admit a new seller.
   */
  | 'boundBidAcceptance'
  /**
   * Interface 24: recommended deals read a withdrawn
   * bid as no interest and a successfully completed
   * deal contributes its tags through history alone
   * even when the per-buyer cap leaves it uncounted;
   * the offline derivation always applies both rules.
   */
  | 'bidInterestIntegrity'
  /**
   * Interface 25: reject_bid declines the exact bid read
   * (expected amount and bid revision), freeing its
   * active slot; the entry stays marked rejected, the
   * seller may bid again, a full book prunes rejected
   * tombstones, and the rejected bid still counts as
   * recommendation interest while ranking again. The
   * offline derivations always apply the rejected rules.
   */
  | 'bidRejection'
  /**
   * Interface 25: withdrawing a bid lands after the
   * listing deadline while the listing stands
   * unrefunded, so an expired listing does not trap a
   * bid reading active.
   */
  | 'expiredBidWithdrawal'
  /**
   * Interface 25: an overdue delivery, review,
   * seller-confirmation or pause reminder row also
   * stands on the counterparty's schedule once lapsed,
   * naming claim_timeout; the offline derivation always
   * applies it.
   */
  | 'counterpartyOverdueReminders'
  /**
   * Interface 25: settling at 100 percent from DISPUTED
   * counts as a dispute the buyer lost, the same full
   * concession accept_delivery from DISPUTED already
   * counted.
   */
  | 'settlementDisputeLost'
  /**
   * Interface 26: deal tags freeze once any milestone
   * has been delivered -- setting, changing and
   * clearing alike -- so the classification price
   * guidance and ranking history read cannot be
   * selected with hindsight.
   */
  | 'tagFreezeAfterDelivery'
  /**
   * Interface 26: the buyer's reminder schedule
   * carries a dispute_reply_due row once the seller
   * has responded and no reply stands, and the
   * seller's response row points at the judge
   * deadline once the evidence period has passed;
   * the offline derivation always applies both.
   */
  | 'disputeReplyReminders'
  /**
   * Interface 27: following compares and stores the
   * canonical lowercase seller, so a checksum-cased
   * spelling cannot duplicate a follow, inflate
   * follower_count, or strand the unfollow; the offline
   * replay always canonicalises.
   */
  | 'canonicalFollowIdentity'
  /**
   * Interface 27: a bid closed by its listing's expiry
   * or cancellation carries that closure instant in
   * updated_at, like every other bid status transition.
   */
  | 'listingClosedBidStamp'
  /**
   * Interface 27: a judge reminder at the failure cap
   * points at when the fallback claim becomes
   * available -- the last failure, or judge_next_at
   * when the cap was spent in an earlier withdrawn
   * dispute -- instead of the judge deadline; the
   * offline derivation always applies it.
   */
  | 'judgeCapReminderDeadline'
  /**
   * Interface 27: deal views, the bid book and
   * statement totals name budget_excess_refunded_wei,
   * the funded range top minus the winning price
   * refunded at bid acceptance; the offline statement
   * always derives it.
   */
  | 'budgetExcessRefunded'
  /**
   * Interface 27: recommended-deals amount fit reads a
   * budget listing's whole range against the median
   * band, so a range overlapping it fits at a biddable
   * price; the offline ranking always applies it.
   */
  | 'budgetRangeAmountFit'
  /**
   * Interface 28: party identity is one canonical
   * lowercase spelling in every view and log entry,
   * however the runtime cases the sender; the offline
   * derivations always canonicalise.
   */
  | 'canonicalAddressIdentity'
  /**
   * Interface 28: reminder amount_wei names what the
   * deadline stakes -- the locked remainder where it
   * refunds every unclosed milestone, the original
   * amount on written-review rows; the offline
   * derivation always applies it.
   */
  | 'reminderAmountAtStake'
  /**
   * Interface 28: re-placing the standing bid exactly
   * refuses as a repeat instead of spending a revision.
   */
  | 'identicalBidRepeatRefusal'
  /**
   * Interface 28: re-filing the standing dispute
   * response or reply word for word refuses instead of
   * spending the per-dispute cap.
   */
  | 'identicalDisputeFilingRefusal'
  /**
   * Interface 29: re-proposing the percent a live
   * settlement offer already stands at refuses by
   * either side; a lapsed or revoked offer may be
   * re-proposed at the same percent.
   */
  | 'identicalSettlementOfferRefusal'
  /**
   * Interface 29: an exact delivery resubmission --
   * same URLs in order, same note, same file
   * commitments, same pinned evidence -- refuses
   * instead of spending a resubmission.
   */
  | 'identicalDeliveryResubmissionRefusal'
  /**
   * Interface 29: the canonical lowercase identity
   * reaches the log details and profile views version
   * 28 missed; the offline derivations always
   * canonicalise.
   */
  | 'canonicalLogProfileIdentity'
  /**
   * Interface 30: stored party text and pinned evidence
   * excerpts are canonical Unicode (NFC), so a composed
   * and a decomposed spelling hash, compare and
   * duplicate-check as one text (a delivery URL is not
   * rewritten); the offline derivations always apply it.
   */
  | 'unicodeCanonicalText'
  /**
   * Interface 30: file commitment names duplicate-check
   * case-insensitively, so two deliverables whose names
   * differ only by case cannot both be committed.
   */
  | 'caseInsensitiveFileCommitmentNames'
  /**
   * Interface 30: a budget listing whose active bid book
   * stands at the cap drops out of recommended deals for
   * an address holding no active bid there; the offline
   * derivation always applies it.
   */
  | 'fullBidBookRecommendationExclusion'
  /**
   * Interface 31: evidence-page duplicate detection
   * canonicalises the spellings a fetcher normalises --
   * a non-ASCII path/query character and its UTF-8
   * percent-encoding, a literal the fetch layer encodes
   * and its escape, a stray percent sign and %25, and a
   * backslash path separator; the offline mirror always
   * applies it.
   */
  | 'iriUrlDuplicateCanonicalization'
  /**
   * Interface 31: file commitment names must be portable
   * file names (no Windows-invalid or alternate-data-
   * stream characters, no reserved device name, no
   * trailing dot) and duplicate-check by Unicode case
   * folding; the offline mirror always applies it.
   */
  | 'portableFileCommitmentNames'
  /**
   * Interface 31: a judge answer whose verdict category
   * contradicts its seller_percent, or whose JSON
   * repeats a key, is a failed adjudication instead of a
   * payout at whichever field the parser kept.
   */
  | 'consistentJudgeVerdict';

/** First interface version supporting each gated feature. */
export declare const FEATURE_MIN_INTERFACE_VERSION: Readonly<
  Record<InterfaceFeature, number>
>;
export declare const INTERFACE_FEATURES: readonly InterfaceFeature[];

/** Result of the get_stats capability probe. */
export interface Capabilities {
  /**
   * Version the deployment reports; 0 when get_stats carries
   * no interface_version (the older pre-versioning
   * deployment), which gates every feature off.
   */
  interfaceVersion: number;
  supportedInterfaceVersion: number;
  /** Deployment is newer than this SDK; known features pass. */
  newerThanSupported: boolean;
  features: Readonly<Record<InterfaceFeature, boolean>>;
  unavailable: readonly InterfaceFeature[];
}

// ---------------------------------------------------------------- errors

export type ErrorCode =
  | 'agent_escrow_error'
  | 'bad_address'
  | 'bad_amount'
  | 'bad_client'
  | 'bad_count'
  | 'bad_files'
  | 'bad_id'
  | 'bad_input'
  | 'bad_key'
  | 'bad_method'
  | 'bad_milestones'
  | 'bad_network'
  | 'bad_percent'
  | 'bad_plan'
  | 'bad_rpc_url'
  | 'bad_sdk'
  | 'bad_text'
  | 'bad_url'
  | 'bad_window'
  | 'execution_failed'
  | 'execution_unconfirmed'
  | 'fee_estimate_failed'
  | 'missing_contract'
  | 'missing_dependency'
  | 'read_failed'
  | 'read_only'
  /** Deployment interface too old for the feature; see props. */
  | 'unsupported_interface'
  /** Same plan already broadcast by this client; see hash. */
  | 'duplicate_plan'
  | 'wait_failed'
  | 'write_failed'
  /** timeoutMs elapsed; see broadcast/hash for how far it got. */
  | 'timeout'
  /** The caller's AbortSignal fired; same context as timeout. */
  | 'aborted'
  /** CLI only: unknown/contradictory/missing arguments. */
  | 'bad_args'
  /** CLI only: --yes with no signer key in the environment. */
  | 'missing_key';

export interface AgentEscrowErrorProps {
  /** Transaction hash, present once a write was broadcast. */
  hash?: string;
  /**
   * True once a hash exists. False means no hash came back:
   * before broadcast nothing was sent; while broadcasting the
   * transaction may or may not have been sent (unconfirmed).
   */
  broadcast?: boolean;
  explorerUrl?: string;
  /** Verified outcome; null while unknown. */
  succeeded?: boolean | null;
  executionResult?: string | null;
  consensusResult?: string | null;
  /** Outcome unknown: track by hash / check the account. */
  unconfirmed?: boolean;
  executionFailed?: boolean;
  /** Resending could double-send; do not retry blindly. */
  noRetry?: boolean;
  /**
   * Read failures only: true when the failure shape is
   * transient (retry budget exhausted or disabled), false
   * when it is deterministic and would fail identically.
   */
  retryable?: boolean;
  /** Read failures only: attempts made, first try included. */
  attempts?: number;
  /** Closest known name on unknown field/method/network errors. */
  suggestion?: string;
  /**
   * Input field at fault on validation errors (for example
   * 'seller', 'milestones[1].title'), so callers branch on
   * the field without parsing the message. Absent when no
   * single field is at fault.
   */
  param?: string;
  /** unsupported_interface only: the gated feature, if named. */
  feature?: InterfaceFeature | null;
  /** unsupported_interface only: version the feature needs. */
  requiredInterfaceVersion?: number;
  /** unsupported_interface only: version the deployment has. */
  interfaceVersion?: number;
  cause?: unknown;
}

export declare class AgentEscrowError extends Error {
  constructor(message: string, code?: ErrorCode, props?: AgentEscrowErrorProps);
  name: 'AgentEscrowError';
  code: ErrorCode;
  hash?: string;
  broadcast?: boolean;
  explorerUrl?: string;
  succeeded?: boolean | null;
  executionResult?: string | null;
  consensusResult?: string | null;
  unconfirmed?: boolean;
  executionFailed?: boolean;
  noRetry?: boolean;
  retryable?: boolean;
  attempts?: number;
  suggestion?: string;
  param?: string;
  feature?: InterfaceFeature | null;
  requiredInterfaceVersion?: number;
  interfaceVersion?: number;
  cause?: unknown;
}

// ------------------------------------------------------------------ views

export type DealState =
  | 'PENDING_SELLER_ACCEPT'
  | 'LISTED'
  | 'PENDING'
  | 'OPEN'
  | 'DELIVERED'
  | 'DISPUTED'
  | 'PAUSED'
  | 'RELEASED'
  | 'SETTLED'
  | 'CANCELLED'
  // Forward compatibility: newer contract states pass through.
  | (string & {});

export interface EvidenceItem {
  /** Origin only in every public view; the full URL (path,
   * query, fragment) is exchanged out of band. */
  url: string;
  evidence_hash: string;
  /** Emptied in every public view, deal() included; the
   * hash stays so a snapshot can be matched to the page. */
  evidence_excerpt: string;
}

export interface DeliveryFile {
  name: string;
  /** 64 lowercase hex digits. */
  sha256: string;
}

/** One pinned page inside a delivery version: origin + hash. */
export interface DeliveryVersionPage {
  /** Scheme and host only; never a full signed URL. */
  url_origin: string;
  evidence_hash: string;
}

/**
 * One landed delivery submission, as recorded in the
 * milestone's append-only delivery_history (interface 9).
 * Replacing a snapshot never erases the version it replaced.
 */
export interface DeliveryVersion {
  version: number;
  submitted_at: number;
  /** Delivery round from 1; a revision opens the next. */
  round: number;
  /** Replaced the standing snapshot inside its round. */
  resubmission: boolean;
  /** Evidence bundle identical to the version it replaced;
   * the review clock did not move. */
  same_evidence: boolean;
  /** Scheme and host only; never a full signed URL. */
  delivery_url_origin: string;
  delivery_note: string;
  evidence_hash: string;
  evidence_pages: DeliveryVersionPage[];
  delivery_files: DeliveryFile[];
  /**
   * Derived standing version from a deployment predating the
   * history (buildDeliveryHistory / exportDeliveryHistory
   * only); earlier versions are not recorded there.
   */
  current_only?: boolean;
}

/** One milestone's delivery version history, oldest first. */
export interface DeliveryHistory {
  deal_id: number;
  milestone_index: number;
  delivery_version: number;
  total: number;
  /** Every counted submission is in versions. */
  complete: boolean;
  versions: DeliveryVersion[];
}

export interface RevisionEntry {
  revision_count: number;
  requested_at: number;
  note: string;
}

export interface DealMilestone {
  index: number;
  title: string;
  criteria: string;
  /**
   * Escrow still at stake on this milestone. A partial
   * release pays part of it out and leaves the remainder
   * here; see original_amount_wei for the whole milestone.
   */
  amount_wei: string;
  /** Whole milestone amount; never moves. Absent pre-v3. */
  original_amount_wei?: string;
  /** Wei already paid by the one partial release ('0' if none). */
  partial_released_wei?: string;
  /** Percent of the original amount partly released (0 if none). */
  partial_release_percent?: number;
  /** 1 once the one partial release is spent, else 0. */
  partial_release_count?: number;
  /**
   * Overall seller share of the original amount once closed,
   * partial release included; 0 while open. seller_percent
   * stays the closing decision's share of the remainder.
   */
  overall_seller_percent?: number;
  state: DealState;
  delivery_url: string;
  delivery_note: string;
  dispute_reason: string;
  disputed: boolean;
  ever_disputed: boolean;
  /** Closed by a lapsed review window releasing in full. */
  review_timeout_released?: boolean;
  evidence_hash: string;
  evidence_excerpt: string;
  evidence_items: EvidenceItem[];
  delivery_files: DeliveryFile[];
  verdict: string;
  verdict_reason: string;
  confidence: number;
  seller_percent: number;
  judge_failures: number;
  judge_deadline_extensions: number;
  last_judge_error: string;
  last_judge_failure_at: number;
  judge_next_at: number;
  activated_at: number;
  first_activated_at: number;
  delivery_deadline: number;
  delivered_at: number;
  review_deadline: number;
  disputed_at: number;
  judge_deadline: number;
  revision_count: number;
  revision_note: string;
  revision_requested_at: number;
  revision_history: RevisionEntry[];
  delivery_version: number;
  resubmit_count: number;
  /**
   * Every landed submission, oldest first (interface 9);
   * absent pre-v9, where buildDeliveryHistory names only the
   * standing version.
   */
  delivery_history?: DeliveryVersion[];
  delivery_extension_count: number;
  delivery_extended_seconds: number;
  /**
   * Seller-granted extensions of this round's review deadline
   * (extend_review_deadline, at most 3 per delivery round) and
   * their cumulative seconds. Absent pre-v4.
   */
  review_extension_count?: number;
  review_extended_seconds?: number;
  dispute_withdraw_count: number;
  review_remaining_at_dispute: number;
  dispute_source: string;
  dispute_response: string;
  dispute_response_at: number;
  /** First response in the current dispute; the adjudication
   * unlock keeps a grace after it. */
  dispute_first_response_at?: number;
  dispute_response_count: number;
  /** Buyer's answer to dispute_response; absent pre-v3. */
  dispute_reply?: string;
  dispute_reply_at?: number;
  dispute_reply_count?: number;
  settlement_proposer: string;
  settlement_percent: number;
  settlement_nonce: number;
  settlement_proposed_at: number;
  settlement_expires_at: number;
  settlement_proposals_by_buyer: number;
  settlement_proposals_by_seller: number;
  /** Third-party pause budget accounting for live offers. */
  settlement_pause_used_seconds?: number;
  settlement_pause_live_since?: number;
  /** Cancel requests filed by each side on this milestone,
   * against the per-side cap; proposer empty when none pending. */
  cancel_request_count?: number;
  seller_cancel_request_count?: number;
  cancel_request_proposer?: string;
  outcome: string;
  closed_at: number;
  /**
   * Result recorded against the seller (the reviewable
   * closes); absent pre-v8, where milestoneResultRecorded
   * derives it.
   */
  result_recorded?: boolean;
  /** Buyer's written review and seller's reply; absent pre-v8. */
  review_text?: string;
  review_at?: number;
  review_reply_text?: string;
  review_reply_at?: number;
  deadlines: {
    delivery_deadline: number;
    review_deadline: number;
    judge_deadline: number;
  };
}

export type BidStatus =
  | 'active'
  | 'withdrawn'
  /** Declined by the buyer (reject_bid, interface 25). */
  | 'rejected'
  | 'accepted'
  | 'not_selected'
  | 'listing_closed';

export declare const BID_STATUSES: readonly BidStatus[];

/** One seller's bid inside a budget-range listing. */
export interface Bid {
  seller: Address;
  amount_wei: string;
  /** Public pitch beside the price. */
  note: string;
  status: BidStatus;
  placed_at: number;
  updated_at: number;
  revisions: number;
}

/** A page of one listing's bid book, placement order. */
export interface BidBook {
  deal_id: number;
  state: string;
  budget_min_wei: string;
  budget_max_wei: string;
  is_budget_range: boolean;
  /** Funded range top minus the winning price, refunded
   * to the buyer at bid acceptance (interface 27);
   * amount_wei plus this is what was escrowed. Absent
   * on a pre-27 get_bids page; buildBids derives it. */
  budget_excess_refunded_wei?: string;
  total: number;
  active_count: number;
  /** Standing price bounds; null when no bid stands.
   * Present on buildBids / exportBids, absent on the raw
   * get_bids page. */
  lowest_active_wei?: string | null;
  highest_active_wei?: string | null;
  offset: number;
  limit: number;
  bids: Bid[];
}

export interface Deal {
  deal_id: number;
  buyer: Address;
  /** Zero address while a listing has no seller yet. */
  seller: Address;
  seller_assigned: boolean;
  seller_accepted: boolean;
  accept_deadline: number;
  seller_accept_deadline: number;
  accept_expired: boolean;
  min_completed: number;
  min_weighted_avg: number;
  min_distinct_buyers: number;
  min_successful_scored_amount_wei: string;
  paused: boolean;
  paused_at: number;
  pause_deadline: number;
  paused_after_milestone_index: number;
  pause_expired: boolean;
  cancel_requested: boolean;
  /** Who filed the pending cancel request (either party may);
   * empty when none is pending. Absent pre-v5. */
  cancel_requested_by?: string;
  cancel_requested_at: number;
  cancel_request_expires_at: number;
  cancel_request_count: number;
  /** Same value as total_amount_wei; normalized from the
   * exact string on the v3 deployment, which returns this
   * field as a JSON number. */
  amount_wei: string;
  total_amount_wei: string;
  /**
   * Escrow still locked behind the deal's unclosed milestones
   * (partial releases already paid out excluded), and the rest
   * of the funded amount: the two sum to total_amount_wei.
   * Absent pre-v4; derive from the milestones there.
   */
  locked_amount_wei?: string;
  paid_out_amount_wei?: string;
  title: string;
  criteria: string;
  state: DealState;
  milestone_count: number;
  /** -1 when every milestone is closed. */
  active_milestone_index: number;
  milestones: DealMilestone[];
  delivery_url: string;
  delivery_note: string;
  dispute_reason: string;
  verdict: string;
  verdict_reason: string;
  confidence: number;
  seller_percent: number;
  created_at: number;
  delivery_window: number;
  delivery_window_seconds: number;
  review_window: number;
  review_window_seconds: number;
  delivery_deadline: number;
  delivered_at: number;
  review_deadline: number;
  listing_deadline: number;
  listing_expired: boolean;
  /** Entries in the deal audit trail (interface 11);
   * absent pre-v11. */
  activity_count?: number;
  /** Budget range (interface 13); absent pre-v13, '0' on a
   * fixed-price deal. amount_wei is the funded top while
   * listed and the winning price once a bid is accepted. */
  budget_min_wei?: string;
  budget_max_wei?: string;
  is_budget_range?: boolean;
  /** Funded range top minus the winning price, refunded
   * to the buyer at bid acceptance (interface 27);
   * amount_wei plus this is what was escrowed. Absent
   * pre-27, '0' while listed and on fixed-price deals. */
  budget_excess_refunded_wei?: string;
  bids?: Bid[];
  bid_count?: number;
  active_bid_count?: number;
  /** Standing availability mark of the assigned seller
   * (interface 15); absent pre-v15. True on an unassigned
   * listing. */
  seller_available?: boolean;
  seller_unavailable_until?: number;
  seller_availability_note?: string;
  /** Buyer category labels (interface 17), canonical and
   * sorted; absent pre-v17. */
  tags?: string[];
  tag_count?: number;
}

/** One deal's standing category tags (get_deal_tags). */
export interface DealTags {
  deal_id: number;
  state: string;
  /** Canonical sorted labels; empty when untagged. */
  tags: string[];
  tag_count: number;
  /** Last change instant; 0 when never tagged. Absent on
   * the offline exportDealTags derivation. */
  updated_at?: number;
  /** Changes so far, against the per-deal cap. Absent on
   * the offline derivation. */
  changes?: number;
}

/**
 * Typical rate for one category (get_price_guidance,
 * interface 19; successful-completion sample from
 * interface 21): successfully-completed-deal sample
 * statistics over the newest scan window -- every
 * milestone accepted, judged or settled at an overall
 * seller share of at least half, so a 0-percent
 * settlement or the 50/50 fallback never enters. The
 * suggested fields stand only when enough_data is true.
 */
export interface PriceGuidance {
  /** One canonical category tag; empty is the whole board. */
  tag: string;
  scanned_deals: number;
  scan_limit: number;
  sample_count: number;
  distinct_buyers: number;
  distinct_sellers: number;
  min_amount_wei: string;
  p25_amount_wei: string;
  median_amount_wei: string;
  p75_amount_wei: string;
  max_amount_wei: string;
  enough_data: boolean;
  /** The median, or "0" below the sample floors. */
  suggested_amount_wei: string;
  /** First quartile, or "0" below the sample floors. */
  suggested_min_wei: string;
  /** Third quartile, or "0" below the sample floors. */
  suggested_max_wei: string;
}

/** Why a recommended listing earned points, fixed order. */
export type RecommendationReason =
  | 'tag_match'
  | 'repeat_buyer'
  | 'amount_fit'
  | 'fresh'
  | 'low_competition'
  | 'long_runway';

/** One ranked live listing (get_recommended_deals row). */
export interface RecommendedDeal {
  deal_id: number;
  title: string;
  buyer: Address;
  amount_wei: string;
  budget_min_wei: string;
  budget_max_wei: string;
  is_budget_range: boolean;
  tags: string[];
  /** The deal tags the address has history under. */
  matched_tags: string[];
  /** Match score out of 100, best first. */
  score: number;
  reasons: RecommendationReason[];
  /** Successfully completed deals for this buyer in
   * the scan window. */
  buyer_repeat_deals: number;
  active_bid_count: number;
  created_at: number;
  listing_deadline: number;
}

/**
 * Ranked live listings for one seller address
 * (get_recommended_deals, interface 20;
 * successful-completion history from interface 21).
 * personalized is false when the address has no
 * successfully completed or bid-on history in the scan
 * window and the ranking is generic.
 */
export interface RecommendedDeals {
  address: Address;
  scanned_deals: number;
  scan_limit: number;
  history_deals: number;
  interest_deals: number;
  personalized: boolean;
  total: number;
  offset: number;
  limit: number;
  recommendations: RecommendedDeal[];
}

/** One saved board search (get_saved_searches row). */
export interface SavedSearch {
  /** The owner's label for the search, one line. */
  name: string;
  /** Keyword query, whitespace collapsed; empty is any. */
  query: string;
  /** One canonical category tag; empty is any. */
  tag: string;
  /** One deal state; empty is any state. */
  state: string;
  /** Discovery sort spelling. */
  sort: SavedSearchSort;
  /** Amount floor in wei; "0" is an open bound. */
  min_amount_wei: string;
  /** Amount ceiling in wei; "0" is an open bound. */
  max_amount_wei: string;
  created_at: number;
  updated_at: number;
  /**
   * The ready-made discovery path that runs this search.
   * Present on the offline buildSavedSearches /
   * exportSavedSearches derivation; the on-chain view
   * omits it.
   */
  api_path?: string;
}

/** One address's saved searches, newest-updated first. */
export interface SavedSearches {
  owner: Address;
  total: number;
  offset: number;
  limit: number;
  searches: SavedSearch[];
}

export type SavedSearchSort =
  | 'newest'
  | 'oldest'
  | 'amount_desc'
  | 'amount_asc'
  | 'ending_soon';

export interface Stats {
  deal_count: number;
  total_locked_wei: string;
  total_released_wei: string;
  /** Seller payouts alone; absent on the older v3 deployment. */
  total_paid_to_sellers_wei?: string;
  /** Buyer refunds alone; absent on the older v3 deployment. */
  total_refunded_to_buyers_wei?: string;
  /**
   * Credited by a failed payout push and not yet withdrawn:
   * already out of total_locked_wei, not yet paid. Absent on
   * deployments that predate the claimable fallback.
   */
  total_claimable_wei?: string;
  /** 5 in current source; absent on the older v3 deployment. */
  interface_version?: number;
  settled_count: number;
  open_count: number;
  listed_count: number;
  cancelled_count: number;
  pending_seller_accept_count: number;
  paused_count: number;
  min_escrow_amount_wei: string;
  min_milestone_amount_wei: string;
}

export interface SellerStats {
  seller: Address;
  completed: number;
  recorded_count: number;
  successful_count: number;
  successful_distinct_buyers: number;
  successful_scored_amount_wei: string;
  disputed: number;
  total_seller_percent: number;
  avg_seller_percent: number;
  weighted_avg_seller_percent: number;
  distinct_buyers: number;
  scored_amount_wei: string;
  earned_wei: string;
  weighted_scored_amount_wei: string;
  weighted_earned_wei: string;
  accepted_count: number;
  judged_count: number;
  settlement_count: number;
  fallback_count: number;
  timeout_count: number;
  abandoned_count: number;
  cancelled_count: number;
  /** Written buyer reviews; absent pre-v8. */
  review_count?: number;
  /** Saved-seller bookmarks pointing here; absent pre-v10. */
  follower_count?: number;
  /** Standing availability mark (interface 15); absent
   * pre-v15. */
  available?: boolean;
  unavailable_until?: number;
  availability_note?: string;
}

/** One seller's standing availability mark. */
export interface SellerAvailability {
  seller: Address;
  available: boolean;
  unavailable: boolean;
  /** Return instant (unix seconds); 0 while available. */
  unavailable_until: number;
  /** Public return-date note; empty while available. */
  note: string;
  set_at: number;
  seconds_remaining: number;
}

/** One saved seller in a following list. */
export interface FollowedSeller {
  seller: Address;
  followed_at: number;
}

/** A page of one follower's saved sellers, newest first. */
export interface FollowingPage {
  follower: Address;
  total: number;
  offset: number;
  limit: number;
  following: FollowedSeller[];
}

/** One written buyer review of a recorded milestone result. */
export interface SellerReview {
  deal_id: number;
  deal_title: string;
  milestone_index: number;
  milestone_title: string;
  buyer: Address;
  seller: Address;
  outcome: string;
  overall_seller_percent: number;
  original_amount_wei: string;
  closed_at: number;
  review_text: string;
  review_at: number;
  review_reply_text: string;
  review_reply_at: number;
}

/** A page of a seller's reviews, newest first. */
export interface SellerReviewsPage {
  seller: Address;
  total: number;
  offset: number;
  limit: number;
  reviews: SellerReview[];
}

/** One buyer's standing spending caps and window usage. */
export interface BuyerSpendingLimits {
  buyer: Address;
  /** True when either cap is nonzero. */
  limited: boolean;
  /** Per-deal cap in wei; "0" is no cap on that dimension. */
  per_deal_max_wei: string;
  /** Rolling-window cap in wei; "0" is no cap. */
  window_max_wei: string;
  window_seconds: number;
  /** Gross funded wei inside the rolling window. */
  window_used_wei: string;
  /** Null while the window dimension is uncapped. */
  window_remaining_wei: string | null;
  /** Pending raise pair; null while nothing pends. */
  pending_per_deal_max_wei: string | null;
  pending_window_max_wei: string | null;
  /** Instant the pending pair lands; 0 while nothing pends. */
  pending_effective_at: number;
  set_at: number;
}

export interface BuyerStats {
  buyer: Address;
  /** Deals the buyer ended by their own choice, once per deal. */
  cancellation_count: number;
  /** Milestones released in full after the review window lapsed. */
  review_timeout_count: number;
  /** Disputes the buyer opened (a re-opened dispute counts again). */
  dispute_initiated_count: number;
  /** Buyer-opened disputes ended against the buyer. */
  dispute_lost_count: number;
  /** Disputes the buyer withdrew. */
  dispute_withdrawn_count: number;
  /** Standing spending caps (interface 16); absent pre-v16. */
  spending_limited?: boolean;
  spending_per_deal_max_wei?: string;
  spending_window_max_wei?: string;
  spending_window_used_wei?: string;
  spending_window_remaining_wei?: string | null;
  spending_pending_effective_at?: number;
}

/** One milestone row of a statement export. */
export interface StatementRow {
  deal_id: number;
  deal_title: string;
  milestone_index: number;
  milestone_title: string;
  role: 'buyer' | 'seller';
  counterparty: Address;
  deal_state: string;
  milestone_state: string;
  outcome: string;
  original_amount_wei: string;
  partial_released_wei: string;
  /** Partial release included; paid + refunded + locked is
   * always the original amount. */
  paid_to_seller_wei: string;
  refunded_to_buyer_wei: string;
  locked_wei: string;
  overall_seller_percent: number;
  created_at: number;
  closed_at: number;
}

export interface StatementTotals {
  milestone_count: number;
  closed_count: number;
  original_amount_wei: string;
  paid_to_seller_wei: string;
  refunded_to_buyer_wei: string;
  locked_wei: string;
  /** Buyer bucket only (interface 27): the funded range
   * tops above the winning prices, refunded at bid
   * acceptance; original plus this is what was
   * escrowed. The seller bucket stays '0'. Absent on a
   * pre-27 on-chain page; buildStatement derives it. */
  budget_excess_refunded_wei?: string;
}

/** Per-address milestone ledger (statement export). */
export interface Statement {
  address: Address;
  total_rows: number;
  rows: StatementRow[];
  totals: { buyer: StatementTotals; seller: StatementTotals };
}

/** A page of the on-chain ledger: totals cover the whole
 * history, rows are the requested page. */
export interface StatementPage extends Statement {
  offset: number;
  limit: number;
}

export interface StatementOptions {
  role?: 'all' | 'buyer' | 'seller';
  /** Unix-second bounds on the deal's created_at, inclusive. */
  createdFrom?: number;
  createdTo?: number;
}

/** One milestone of a deal template, at its original amount. */
export interface DealTemplateMilestone {
  index: number;
  title: string;
  criteria: string;
  amount_wei: string;
}

/**
 * Reusable creation terms of one deal (repeat deal /
 * re-posted listing), as get_deal_template returns and
 * buildDealTemplate derives. kind names how the source deal
 * started; seller / seller_assigned name who ended up
 * assigned. Milestone amounts always add up to
 * total_amount_wei.
 */
export interface DealTemplate {
  source_deal_id: number;
  kind: 'assigned' | 'open';
  title: string;
  criteria: string;
  seller: Address;
  seller_assigned: boolean;
  total_amount_wei: string;
  delivery_window_seconds: number;
  review_window_seconds: number;
  listing_window_seconds: number;
  min_completed: number;
  min_weighted_avg: number;
  min_distinct_buyers: number;
  min_successful_scored_amount_wei: string;
  /** Range the source listing offered ('0' when fixed-price);
   * milestones sum to the agreed price, not the top. */
  budget_min_wei: string;
  budget_max_wei: string;
  /** Classification of the source deal (interface 17);
   * re-apply with setDealTags on the new deal. */
  tags: string[];
  milestones: DealTemplateMilestone[];
}

export interface TemplateCreateOptions {
  /** Default: 'assigned' when the template has a seller,
   * 'open' otherwise. */
  mode?: 'assigned' | 'open';
  /** Named seller for assigned mode, overriding the
   * template seller. */
  seller?: Address;
}

/** A create input ready for planWrite / the create* methods. */
export type TemplateCreateInput =
  | { method: 'createDeal'; input: CreateDealInput }
  | { method: 'createMilestoneDeal'; input: CreateMilestoneDealInput }
  | { method: 'createOpenDeal'; input: CreateOpenDealInput };

export interface ActivityEntry {
  seq: number;
  ts: number;
  deal_id: number;
  milestone_index: number;
  action: string;
  actor: Address;
  detail: string;
}

/** A page of one deal's audit trail, oldest first
 * (get_deal_activity, interface 11). */
export interface DealActivityPage {
  deal_id: number;
  total: number;
  offset: number;
  limit: number;
  complete: true;
  entries: ActivityEntry[];
}

/** One deal's whole audit trail export, oldest first. */
export interface AuditLog {
  deal_id: number;
  total: number;
  /** False when the caller knows coverage may be partial. */
  complete: boolean;
  first_seq: number | null;
  last_seq: number | null;
  entries: ActivityEntry[];
}

/** Deadline kinds a reminder schedule can name. */
export type ReminderKind =
  | 'listing_expiry'
  | 'seller_accept_due'
  | 'pause_expiry'
  | 'delivery_due'
  | 'review_due'
  | 'dispute_response_due'
  | 'dispute_reply_due'
  | 'judge_due'
  | 'cancel_request_expiry'
  | 'settlement_offer_expiry'
  | 'review_write_due'
  | 'review_reply_due';

/** Reminder lead times in seconds: 7 days, 1 day, 1 hour. */
export declare const REMINDER_LEAD_SECONDS: readonly number[];
export declare const DEFAULT_REMINDER_HORIZON_SECONDS: number;
export declare const MAX_REMINDER_HORIZON_SECONDS: number;
export declare const REMINDER_KINDS: readonly ReminderKind[];

/** One live deadline the queried party must act on. */
export interface DeadlineReminder {
  deal_id: number;
  deal_title: string;
  /** -1 for a deal-level deadline (listing, accept, pause). */
  milestone_index: number;
  milestone_title: string;
  kind: ReminderKind;
  role: 'buyer' | 'seller';
  actor: Address;
  counterparty: Address;
  /** Contract method the deadline calls for. */
  action: string;
  deadline: number;
  seconds_remaining: number;
  overdue: boolean;
  urgency:
    | 'overdue' | 'within_1h' | 'within_24h'
    | 'within_7d' | 'scheduled';
  /** Reminder instants: deadline minus each lead. */
  remind_at: number[];
  /** First firing still ahead; now when every lead passed
   * but the deadline has not; 0 once it has. */
  next_remind_at: number;
  amount_wei: string;
  deal_state: string;
  milestone_state: string;
}

/** One party's reminder schedule, soonest first
 * (get_deadline_reminders, interface 12). */
export interface DeadlineReminders {
  address: Address;
  now: number;
  horizon_seconds: number;
  total: number;
  offset: number;
  limit: number;
  reminders: DeadlineReminder[];
}

export interface ReminderOptions {
  /** Clock override in epoch seconds (default: now). */
  nowSeconds?: number;
  /** How far ahead to read; 0/absent is 30 days, past 90 clamps. */
  horizonSeconds?: number;
  offset?: number;
  limit?: number;
}

// ------------------------------------------------------------- call options

/**
 * Structural minimum of an AbortSignal; the platform
 * AbortSignal satisfies it. Declared structurally so the
 * definitions need no DOM lib.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(
    type: 'abort',
    listener: () => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface ReadRetryEvent {
  functionName: string;
  /** The attempt that just failed (1-based). */
  attempt: number;
  /** The attempt about to run after delayMs. */
  nextAttempt: number;
  maxRetries: number;
  /** Backoff before the next attempt, Retry-After included. */
  delayMs: number;
  /** Sanitized failure message; never the raw transport error. */
  error: string;
}

export interface ReadOptions {
  /**
   * Whole-call deadline in milliseconds (integer >= 1).
   * Omitted means no SDK-imposed deadline. On expiry the call
   * rejects with code 'timeout', and the internal
   * AbortController signal handed to the underlying client
   * fires so a transport that honours it cancels the request.
   * Reads retry allowlisted transient RPC failures a bounded
   * number of times (jittered backoff, Retry-After honoured)
   * inside this deadline; deterministic rejections are not
   * retried.
   */
  timeoutMs?: number;
  /**
   * Aborting rejects with code 'aborted', same caveat; it
   * also fires the internal signal handed to the client.
   */
  signal?: AbortSignalLike;
  /**
   * Retries after a transient read failure, 0..10 (0
   * disables retrying). Defaults to the client's
   * maxReadRetries, itself defaulting to 2. Reads only:
   * write options reject this field, because a broadcast is
   * never retried automatically.
   */
  maxReadRetries?: number;
  /**
   * Called before each read-retry backoff with a sanitized
   * event, for logging/metrics on a flaky endpoint. Defaults
   * to the client's onReadRetry. Callback exceptions are
   * ignored. Reads only, like maxReadRetries.
   */
  onReadRetry?: (event: ReadRetryEvent) => void;
}

/** Options for the all* auto-pagination collectors. */
export interface CollectOptions extends ReadOptions {
  /**
   * Collection bound (default 10000, max 1000000). Exceeding
   * it rejects with 'bad_input' instead of returning a
   * silently truncated array. timeoutMs / maxReadRetries
   * apply per page read; signal is shared across pages.
   */
  maxItems?: number;
}

export type WriteStatus =
  | 'estimating_fees'
  | 'broadcasting'
  | 'broadcast'
  | 'waiting_for_finalization'
  | 'finalized';

export interface WriteStatusEvent {
  status: WriteStatus;
  method: WriteMethod;
  functionName: string;
  /** Present from 'broadcast' onwards. */
  hash?: string;
}

export interface WriteOptions
  extends Omit<ReadOptions, 'maxReadRetries' | 'onReadRetry'> {
  /** Wait for finalization and verify execution (default true). */
  wait?: boolean;
  /**
   * Deliberately repeat a plan this client already broadcast.
   * Without it, an identical in-flight plan merges into that
   * broadcast (each merged caller still honours its own
   * `wait` choice) and an already-broadcast one is refused
   * with code 'duplicate_plan'. Writes from one account are
   * serialized through broadcast either way.
   */
  force?: boolean;
  /**
   * Poll interval while waiting; integer 500..2147483647
   * (default 4000).
   */
  intervalMs?: number;
  /** Poll attempts while waiting (default 180). */
  retries?: number;
  /**
   * Called once with the transaction hash as soon as it exists,
   * even if the deadline passed while broadcasting. Exceptions
   * thrown by the callback are ignored.
   */
  onBroadcast?: (hash: string) => void;
  /** Progress events; callback exceptions are ignored. */
  onStatus?: (event: WriteStatusEvent) => void;
}

/** Options for waitForTransaction (the recovery query). */
export interface WaitForTransactionOptions
  extends Omit<ReadOptions, 'maxReadRetries' | 'onReadRetry'> {
  /** Poll interval; integer 500..2147483647 (default 4000). */
  intervalMs?: number;
  /** Poll attempts (default 180). */
  retries?: number;
}

export interface PageInput {
  /** Non-negative, at most the uint256 maximum. */
  offset?: UintInput;
  /** Page size, 1..100 (default 50); out of range is an error. */
  limit?: UintInput;
}

// --------------------------------------------------------------- write inputs

/** Exactly one amount spelling; more than one is an error. */
export type AmountRequired =
  | { amountWei: UintInput; amountGen?: never; amount?: never }
  | { amountGen: GenAmountInput; amountWei?: never; amount?: never }
  | { amount: GenAmountInput; amountWei?: never; amountGen?: never };

export type AmountOptional =
  | { amountWei?: UintInput; amountGen?: never; amount?: never }
  | { amountGen?: GenAmountInput; amountWei?: never; amount?: never }
  | { amount?: GenAmountInput; amountWei?: never; amountGen?: never };

export type MilestoneInput = {
  title: string;
  criteria: string;
} & AmountRequired;

export interface RequirementsInput {
  minCompleted?: UintInput;
  minWeightedAvg?: UintInput;
  minDistinctBuyers?: UintInput;
  minSuccessfulScoredAmountWei?: UintInput;
}

export interface DeliveryFileInput {
  name: string;
  sha256: string;
}

interface DealWindows {
  deliveryWindow?: WindowInput;
  reviewWindow?: WindowInput;
}

export type CreateDealInput = {
  seller: Address;
  title: string;
  criteria: string;
} & DealWindows & AmountRequired;

export type CreateMilestoneDealInput = {
  seller: Address;
  title: string;
  criteria: string;
  milestones: MilestoneInput[];
} & DealWindows & AmountOptional;

export type CreateOpenDealInput = {
  title: string;
  criteria: string;
  listingWindow?: WindowInput;
  requirements?: RequirementsInput;
  /** Budget-range bottom (interface 13): the amount funds
   * the top of the range and sellers bid inside it. Give
   * one spelling; below the funded amount, at least
   * 0.01 GEN. */
  budgetMinGen?: GenAmountInput;
  budgetMinWei?: UintInput;
} & DealWindows & (
  // Milestone form; an amount, if given, must equal the sum.
  | ({ milestones: MilestoneInput[] } & AmountOptional)
  // Single-payment form: empty/absent milestones plus an amount.
  | ({ milestones?: [] | '' } & AmountRequired)
);

export interface DealOnlyInput {
  dealId: UintInput;
}

export interface MilestoneRefInput {
  dealId: UintInput;
  /** Defaults to 0 when absent; explicit null is an error. */
  milestoneIndex?: UintInput;
}

export type ExtendDeliveryDeadlineInput = MilestoneRefInput & (
  | { extension: WindowInput; extensionSeconds?: never }
  | { extensionSeconds: WindowInput; extension?: never }
);

/**
 * Seller grants the buyer more review time on a delivered
 * milestone (1 hour to 30 days per call; the contract caps
 * the cumulative extension at doubling the review window and
 * at most 3 extensions per delivery round).
 */
export type ExtendReviewDeadlineInput = MilestoneRefInput & (
  | { extension: WindowInput; extensionSeconds?: never }
  | { extensionSeconds: WindowInput; extension?: never }
);

export interface SubmitDeliveryInput extends MilestoneRefInput {
  url: string;
  note?: string;
}

export interface SubmitDeliveryWithEvidenceInput extends MilestoneRefInput {
  url: string;
  note?: string;
  /** Up to 4 extra public HTTPS pages, no repeats. */
  extraUrls?: string[];
  /** Up to 5 {name, sha256} file commitments. */
  files?: DeliveryFileInput[];
}

export interface AcceptDeliveryInput extends MilestoneRefInput {
  expectedDeliveryVersion: UintInput;
}

export interface ReleasePartialInput extends MilestoneRefInput {
  /** Share released now, 1-99; 100 is acceptDelivery. */
  sellerPercent: UintInput;
  expectedDeliveryVersion: UintInput;
}

export interface RequestRevisionInput extends MilestoneRefInput {
  note: string;
  expectedDeliveryVersion: UintInput;
}

export interface DisputeDeliveryInput extends MilestoneRefInput {
  reason: string;
  expectedDeliveryVersion: UintInput;
}

export interface RespondToDisputeInput extends MilestoneRefInput {
  response: string;
}

export interface ReplyToDisputeResponseInput extends MilestoneRefInput {
  reply: string;
}

export interface LeaveReviewInput extends MilestoneRefInput {
  /** Immutable once filed; at most LIMITS.reviewChars. */
  text: string;
}

export interface ReplyToReviewInput extends MilestoneRefInput {
  /** Immutable once filed; at most LIMITS.reviewChars. */
  reply: string;
}

export type PlaceBidInput = {
  dealId: UintInput;
  /** Public pitch beside the price (at most 500 chars). */
  note?: string;
} & AmountRequired;

export type AcceptBidInput = {
  dealId: UintInput;
  /** Seller whose standing bid wins. */
  seller: Address;
  /**
   * Revision count of the bid read (get_bids), interface
   * 24: a seller revising price or note after the read
   * moves it and the acceptance reverts.
   */
  expectedBidRevision: UintInput;
} & (
  | {
      /** Price of the bid read, in wei (interface 24). */
      expectedAmountWei: UintInput;
      expectedAmountGen?: never;
    }
  | {
      /** Price of the bid read, in GEN (interface 24). */
      expectedAmountGen: GenAmountInput;
      expectedAmountWei?: never;
    }
);

export type RejectBidInput = {
  dealId: UintInput;
  /** Seller whose standing bid is declined. */
  seller: Address;
  /**
   * Revision count of the bid read (get_bids), interface
   * 25: a seller revising price or note after the read
   * moves it and the decline reverts.
   */
  expectedBidRevision: UintInput;
} & (
  | {
      /** Price of the bid read, in wei (interface 25). */
      expectedAmountWei: UintInput;
      expectedAmountGen?: never;
    }
  | {
      /** Price of the bid read, in GEN (interface 25). */
      expectedAmountGen: GenAmountInput;
      expectedAmountWei?: never;
    }
);

export type SetSellerAvailabilityInput = (
  | {
      /** Return instant: unix seconds (number, bigint, or
       * digit string) or an ISO date-time naming its offset
       * (date-only reads as UTC midnight), 1 hour to 90
       * days out. */
      unavailableUntil: number | bigint | string;
      unavailableFor?: never;
    }
  | {
      /** Away for this long ('7d', 72h, seconds), 1 hour
       * to 90 days. */
      unavailableFor: WindowInput;
      unavailableUntil?: never;
    }
) & {
  /** Public return-date note (at most 280 chars). */
  note?: string;
};

export interface SetBuyerSpendingLimitsInput {
  /** Per-deal cap in wei; absent or 0 is no cap. Give this
   * or perDealMaxGen, not both. */
  perDealMaxWei?: UintInput;
  /** Per-deal cap in GEN. */
  perDealMaxGen?: string | number;
  /** Rolling-24-hour cap in wei; absent or 0 is no cap.
   * Give this or windowMaxGen, not both. At least one
   * dimension must be above zero. */
  windowMaxWei?: UintInput;
  /** Rolling-24-hour cap in GEN. */
  windowMaxGen?: string | number;
}

export interface SetDealTagsInput {
  dealId: UintInput;
  /** Up to five category labels; an empty list clears
   * them. Normalized to the canonical sorted set. */
  tags: string[];
}

export interface SaveSearchInput {
  /** The search label: at most 40 characters, one line.
   * Saving under a standing name revises that search. */
  name: string;
  /** Keyword query; at most 200 characters. */
  query?: string;
  /** One canonical category tag. */
  tag?: string;
  /** One deal state; absent or ALL is any state. */
  state?: string;
  /** Discovery sort spelling; absent is newest. */
  sort?: SavedSearchSort | string;
  /** Amount floor in wei; absent or 0 is open. Give this
   * or minAmountGen, not both. */
  minAmountWei?: UintInput;
  /** Amount floor in GEN. */
  minAmountGen?: string | number;
  /** Amount ceiling in wei; absent or 0 is open. Give
   * this or maxAmountGen, not both. At least one
   * criterion (query, tag, state or a bound) must stand. */
  maxAmountWei?: UintInput;
  /** Amount ceiling in GEN. */
  maxAmountGen?: string | number;
}

export interface DeleteSavedSearchInput {
  /** The standing search name, compared case-insensitively. */
  name: string;
}

export interface FollowSellerInput {
  /** Seller to save / unsave; not the signer's own address. */
  seller: Address;
}

export interface WithdrawPaymentsInput {
  /** Payee credited by a failed payout push; funds go only here. */
  payee: Address;
}

export interface ProposeSettlementInput extends MilestoneRefInput {
  sellerPercent: UintInput;
}

export interface AcceptSettlementInput extends MilestoneRefInput {
  expectedPercent: UintInput;
  expectedSettlementNonce: UintInput;
}

/** Housekeeping actions batch_deal_actions settles (interface 14). */
export type BatchAction = 'cancel' | 'expire' | 'accept_delivery';

export declare const BATCH_ACTIONS: readonly BatchAction[];

/**
 * One batch item. cancel / expire name the deal alone;
 * accept_delivery also names the milestone and the delivery
 * version read. The snake_case contract spelling
 * (deal_id / milestone_index / expected_delivery_version)
 * is accepted in place of the camelCase one.
 */
export interface BatchDealItem {
  dealId?: number;
  deal_id?: number;
  milestoneIndex?: number;
  milestone_index?: number;
  expectedDeliveryVersion?: number;
  expected_delivery_version?: number;
}

export interface BatchDealActionsInput {
  action: BatchAction;
  /** 1..LIMITS.maxBatchItems items, one per deal. */
  items: BatchDealItem[];
}

export interface BatchActionItem {
  deal_id: number;
  deal_title: string;
  state: string;
  amount_wei: string;
  /** expire group: which deadline lapsed. */
  kind?: 'listing_expired' | 'seller_accept_expired' | 'pause_expired';
  /** accept_delivery group: the milestone to accept. */
  milestone_index?: number;
  milestone_state?: 'DELIVERED' | 'DISPUTED';
  expected_delivery_version?: number;
}

export interface BatchActionChunk {
  count: number;
  total_amount_wei: string;
  /** Plan-ready items for planWrite('batchDealActions', ...). */
  items: BatchDealItem[];
  /** The exact contract items_json argument. */
  items_json: string;
}

export interface BatchActionGroup {
  action: BatchAction;
  total: number;
  total_amount_wei: string;
  items: BatchActionItem[];
  chunks: BatchActionChunk[];
}

export interface BatchActions {
  address: string;
  max_batch_items: number;
  groups: BatchActionGroup[];
}

export interface WriteInputMap {
  createDeal: CreateDealInput;
  createMilestoneDeal: CreateMilestoneDealInput;
  createOpenDeal: CreateOpenDealInput;
  placeBid: PlaceBidInput;
  withdrawBid: DealOnlyInput;
  acceptBid: AcceptBidInput;
  rejectBid: RejectBidInput;
  acceptOpenDeal: DealOnlyInput;
  acceptDeal: DealOnlyInput;
  rejectDeal: DealOnlyInput;
  continueDeal: DealOnlyInput;
  terminateDeal: DealOnlyInput;
  cancelDeal: DealOnlyInput;
  requestCancel: DealOnlyInput;
  withdrawCancelRequest: DealOnlyInput;
  approveCancel: DealOnlyInput;
  sellerAbandon: DealOnlyInput;
  expireListing: DealOnlyInput;
  expireSellerAccept: DealOnlyInput;
  expirePause: DealOnlyInput;
  extendDeliveryDeadline: ExtendDeliveryDeadlineInput;
  extendReviewDeadline: ExtendReviewDeadlineInput;
  submitDelivery: SubmitDeliveryInput;
  submitDeliveryWithEvidence: SubmitDeliveryWithEvidenceInput;
  acceptDelivery: AcceptDeliveryInput;
  releasePartial: ReleasePartialInput;
  requestRevision: RequestRevisionInput;
  disputeDelivery: DisputeDeliveryInput;
  respondToDispute: RespondToDisputeInput;
  replyToDisputeResponse: ReplyToDisputeResponseInput;
  leaveReview: LeaveReviewInput;
  replyToReview: ReplyToReviewInput;
  withdrawDispute: MilestoneRefInput;
  proposeSettlement: ProposeSettlementInput;
  acceptSettlement: AcceptSettlementInput;
  revokeSettlement: MilestoneRefInput;
  withdrawPayments: WithdrawPaymentsInput;
  followSeller: FollowSellerInput;
  unfollowSeller: FollowSellerInput;
  judgeDelivery: MilestoneRefInput;
  claimTimeout: MilestoneRefInput;
  batchDealActions: BatchDealActionsInput;
  setSellerAvailability: SetSellerAvailabilityInput;
  clearSellerAvailability: Record<string, never>;
  setBuyerSpendingLimits: SetBuyerSpendingLimitsInput;
  clearBuyerSpendingLimits: Record<string, never>;
  setDealTags: SetDealTagsInput;
  saveSearch: SaveSearchInput;
  deleteSavedSearch: DeleteSavedSearchInput;
}

export type WriteMethod = keyof WriteInputMap;

export declare const WRITE_METHODS: readonly WriteMethod[];

// ------------------------------------------------------------------- results

/**
 * The exact contract call a write will send. Plain JSON data:
 * args are strings, argTypes marks which become bigints at
 * execution. executePlan re-validates it before signing.
 */
export interface Plan {
  contractAddress: string;
  network: NetworkName;
  chainId: number;
  /** Signing account, or null on a read-only client. */
  from: string | null;
  method: WriteMethod;
  functionName: string;
  args: string[];
  argTypes: Array<'string' | 'bigint'>;
  valueWei: string;
  valueGen: string;
}

export interface TransactionReceipt {
  status?: number | bigint | string;
  statusName?: string;
  resultName?: string;
  txExecutionResult?: number | bigint | string;
  txExecutionResultName?: string;
  executionResult?: string;
  [key: string]: unknown;
}

export interface WriteResult {
  hash: string;
  broadcast: true;
  method: WriteMethod;
  functionName: string;
  explorerUrl: string;
  finalized: boolean;
  /** True only on verified FINISHED_WITH_RETURN; null unknown. */
  succeeded: boolean | null;
  executionResult: string | null;
  /** Present after a waited, verified-successful write. */
  receipt?: TransactionReceipt;
  /** Set when the write-specific fee estimate fell back. */
  estimateWarning?: string;
}

/** Verified outcome of waitForTransaction(hash). */
export interface TransactionOutcome {
  hash: string;
  broadcast: true;
  explorerUrl: string;
  finalized: true;
  /** True only on verified FINISHED_WITH_RETURN. */
  succeeded: true;
  executionResult: string;
  receipt: TransactionReceipt;
}

// -------------------------------------------------------------------- client

export interface Account {
  address: Address;
  [key: string]: unknown;
}

export interface FeeEstimate {
  distribution: unknown;
  messageAllocations?: unknown;
  feeValue: unknown;
  [key: string]: unknown;
}

/** Structural minimum of a genlayer-js read client (fakes OK). */
export interface ChainReadClient {
  readContract(call: {
    address: string;
    functionName: string;
    args: unknown[];
    /** Present when the caller gave a signal; honour it. */
    signal?: AbortSignalLike;
  }): Promise<unknown>;
  /** Only needed for waited writes; a read-only fake may omit it. */
  waitForTransactionReceipt?(call: {
    hash: string;
    waitUntil: string;
    interval: number;
    retries: number;
    fullTransaction: boolean;
    /** Present when the caller gave a deadline; honour it. */
    signal?: AbortSignalLike;
  }): Promise<unknown>;
}

/** Structural minimum of a genlayer-js write client (fakes OK). */
export interface ChainWriteClient {
  /**
   * Signer the client was built with, when it exposes one: an
   * account object or a bare address. When present it must
   * match the client's account (compared case-insensitively);
   * a mismatch -- or a signer with no readable address --
   * throws code 'bad_client' at construction and again before
   * execution, so a plan never names one sender while the
   * wallet signs as another. Omit it to have the account
   * handed to writeContract per call.
   */
  account?: Account | Address | null;
  estimateTransactionFeesForWrite(
    base: Record<string, unknown>,
  ): Promise<FeeEstimate>;
  estimateTransactionFees(
    options?: { signal?: AbortSignalLike },
  ): Promise<FeeEstimate>;
  writeContract(call: Record<string, unknown>): Promise<string>;
}

/** Structural minimum of the genlayer-js module (fakes OK). */
export interface GenLayerSdk {
  createAccount?: (privateKey: string) => Account;
  privateKeyToAccount?: (privateKey: string) => Account;
  accounts?: { createAccount?: (privateKey: string) => Account };
  chains?: Record<string, { id: number | string; [key: string]: unknown }>;
  createClient?: (options: {
    chain: unknown;
    account?: Account;
  }) => ChainReadClient | ChainWriteClient;
  [key: string]: unknown;
}

export interface ClientOptions {
  /**
   * Defaults only on studio-next, to the older v3 deployment
   * (see DEFAULT_CONTRACT_ADDRESS); required on clarke. Pass a
   * current-interface deployment explicitly when one exists.
   */
  contractAddress?: Address;
  /** 'studio-next' (default), 'clarke', or a known alias. */
  network?: string;
  /** Endpoint override only; chain identity stays the preset's. */
  rpcUrl?: string;
  account?: Account | null;
  readClient?: ChainReadClient | null;
  /**
   * Injected write client. If it exposes a signer
   * (writeClient.account) that differs from account, the
   * constructor throws code 'bad_client'; executePlan
   * re-checks before sending.
   */
  writeClient?: ChainWriteClient | null;
  /**
   * Client-level whole-call deadline for reads and writes;
   * a per-call timeoutMs wins. Omitted means no deadline
   * unless a call sets one.
   */
  timeoutMs?: number;
  /** Client-level read-retry budget, 0..10 (default 2). */
  maxReadRetries?: number;
  /** Client-level read-retry hook; a per-call hook wins. */
  onReadRetry?: (event: ReadRetryEvent) => void;
}

export interface CreateClientOptions extends ClientOptions {
  /** From your secret store / environment, never an argument. */
  privateKey?: string;
  sdk?: GenLayerSdk;
}

export declare class AgentEscrowClient {
  constructor(options?: ClientOptions);
  contractAddress: string;
  network: NetworkPreset;
  rpcUrl: string | undefined;
  account: Account | null;
  readClient: ChainReadClient | null;
  writeClient: ChainWriteClient | null;
  timeoutMs: number | undefined;
  maxReadRetries: number | undefined;
  onReadRetry: ((event: ReadRetryEvent) => void) | undefined;
  readonly address: string | null;
  requireAccount(): Account;

  /** Raw read escape hatch: the parsed payload is unvalidated. */
  read(
    functionName: string,
    args?: unknown[],
    options?: ReadOptions,
  ): Promise<unknown>;
  /**
   * Object-shaped reads (stats, deal, the deal/activity lists,
   * sellerStats, buyerStats) validate the top-level shape and
   * key fields -- identity, money, state, counters. A payload
   * that is not the promised object/array, or whose key fields
   * are missing or mistyped, rejects with code 'read_failed'
   * and retryable: false.
   */
  stats(options?: ReadOptions): Promise<Stats>;
  /**
   * Capability probe: one get_stats read answered as the
   * feature set this deployment supports. Gate newer
   * actions on it instead of offering writes the deployment
   * can only revert.
   */
  capabilities(options?: ReadOptions): Promise<Capabilities>;
  /**
   * Probe, then assert a feature (or minimum interface
   * version) is available; resolves with the capability
   * set, or throws code 'unsupported_interface' before
   * anything is planned or sent.
   */
  assertInterface(
    requirement: InterfaceFeature | number,
    options?: ReadOptions,
  ): Promise<Capabilities>;
  deal(dealId: UintInput, options?: ReadOptions): Promise<Deal>;
  /**
   * Reusable creation terms of one deal (get_deal_template,
   * interface 7). Deployments that predate the view reject
   * the read; buildDealTemplate(deal) derives the same terms
   * from the deal view and works everywhere.
   */
  dealTemplate(
    dealId: UintInput,
    options?: ReadOptions,
  ): Promise<DealTemplate>;
  /** List views redact delivery evidence; see DealMilestone. */
  deals(page?: PageInput, options?: ReadOptions): Promise<Deal[]>;
  openDeals(page?: PageInput, options?: ReadOptions): Promise<Deal[]>;
  /** The zero address is accepted, matching the contract. */
  dealsByUser(
    address: Address,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<Deal[]>;
  /** The zero address is accepted, matching the contract. */
  sellerStats(address: Address, options?: ReadOptions): Promise<SellerStats>;
  /**
   * Buyer conduct counters; the zero address is accepted,
   * matching the contract. Deployments that predate
   * get_buyer_stats reject the read.
   */
  buyerStats(address: Address, options?: ReadOptions): Promise<BuyerStats>;
  /**
   * On-chain milestone ledger (get_user_statement, interface
   * 6): rows page with offset/limit, totals cover the whole
   * history. Deployments that predate the view reject the
   * read; exportStatement works everywhere.
   */
  statement(
    address: Address,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<StatementPage>;
  /**
   * Full statement export derived from the per-user deal
   * pages, with optional role / created-date filters (totals
   * cover the rows kept). Works against any deployment.
   */
  exportStatement(
    address: Address,
    options?: StatementOptions & CollectOptions,
  ): Promise<Statement>;
  /**
   * Written buyer reviews of a seller, newest first
   * (get_seller_reviews, interface 8). Deployments that
   * predate the view reject the read; exportSellerReviews
   * derives the same rows everywhere.
   */
  sellerReviews(
    address: Address,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<SellerReviewsPage>;
  /**
   * Full review feed derived from the per-user deal pages,
   * paged with offset/limit like sellerReviews. Works
   * against any deployment.
   */
  exportSellerReviews(
    address: Address,
    options?: PageInput & CollectOptions,
  ): Promise<SellerReviewsPage>;
  /**
   * Every landed delivery version of one milestone, oldest
   * first (get_delivery_history, interface 9). Deployments
   * that predate the view reject the read;
   * exportDeliveryHistory derives the same rows everywhere.
   */
  deliveryHistory(
    dealId: UintInput,
    milestoneIndex?: UintInput,
    options?: ReadOptions,
  ): Promise<DeliveryHistory>;
  /**
   * The same history derived from one deal read: complete
   * where the deployment records it, standing version only
   * (complete: false) against older ones.
   */
  exportDeliveryHistory(
    dealId: UintInput,
    milestoneIndex?: UintInput,
    options?: ReadOptions,
  ): Promise<DeliveryHistory>;
  /**
   * One follower's saved sellers, newest follow first
   * (get_following, interface 10). Deployments that predate
   * the view reject the read; exportFollowing derives the
   * same rows everywhere.
   */
  following(
    address: Address,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<FollowingPage>;
  /** Whether follower currently follows seller (interface 10). */
  isFollowing(
    follower: Address,
    seller: Address,
    options?: ReadOptions,
  ): Promise<boolean>;
  /**
   * The following list derived from the activity log,
   * paged with offset/limit like following(). Works
   * against any deployment.
   */
  exportFollowing(
    address: Address,
    options?: PageInput & CollectOptions,
  ): Promise<FollowingPage>;
  /**
   * One seller's standing availability mark
   * (get_seller_availability, interface 15). Deployments
   * that predate the view reject the read;
   * exportSellerAvailability derives it everywhere.
   */
  sellerAvailability(
    address: Address,
    options?: ReadOptions,
  ): Promise<SellerAvailability>;
  /**
   * The availability mark derived from the activity log,
   * judged at options.nowSeconds (default: now). Works
   * against any deployment.
   */
  exportSellerAvailability(
    address: Address,
    options?: { nowSeconds?: number } & CollectOptions,
  ): Promise<SellerAvailability>;
  /**
   * One buyer's standing spending caps and window usage
   * (get_buyer_spending_limits, interface 16). Deployments
   * that predate the view reject the read;
   * exportBuyerSpendingLimits derives it everywhere.
   */
  buyerSpendingLimits(
    address: Address,
    options?: ReadOptions,
  ): Promise<BuyerSpendingLimits>;
  /**
   * The spending caps derived from the activity log,
   * judged at options.nowSeconds (default: now). Works
   * against any deployment.
   */
  exportBuyerSpendingLimits(
    address: Address,
    options?: { nowSeconds?: number } & CollectOptions,
  ): Promise<BuyerSpendingLimits>;
  /**
   * One deal's standing category tags (get_deal_tags,
   * interface 17). Deployments that predate the view
   * reject the read; exportDealTags derives it everywhere.
   */
  dealTags(
    dealId: UintInput,
    options?: ReadOptions,
  ): Promise<DealTags>;
  /**
   * The tag set derived from the deal view. Works against
   * any deployment.
   */
  exportDealTags(
    dealId: UintInput,
    options?: ReadOptions,
  ): Promise<DealTags>;
  /**
   * Typical rate for one category tag, or the whole board
   * when the tag is empty/absent (get_price_guidance,
   * interface 19). The on-chain sample reads
   * successful-only from interface 21 and
   * per-seller-capped from interface 23 (assert the
   * balancedDiscoveryReads capability when that
   * matters); deployments that predate the view reject
   * the read, and exportPriceGuidance derives the same
   * guidance everywhere.
   */
  priceGuidance(
    tag?: string,
    options?: ReadOptions,
  ): Promise<PriceGuidance>;
  /**
   * The same guidance derived from the newest deal
   * pages. Works against any deployment.
   */
  exportPriceGuidance(
    tag?: string,
    options?: ReadOptions,
  ): Promise<PriceGuidance>;
  /**
   * Ranked live listings for one seller address
   * (get_recommended_deals, interface 20), scored out of
   * 100 with reasons. The on-chain history reads
   * successful-only from interface 21, counts a won
   * bid's tags once from interface 23, and reads a
   * withdrawn bid as no interest with no history-cap
   * bypass from interface 24 (assert the
   * bidInterestIntegrity capability when that
   * matters) and a buyer-rejected bid as interest
   * ranking again from interface 25 (assert
   * bidRejection when that matters); deployments that
   * predate the view reject
   * the read, and exportRecommendedDeals derives the
   * same ranking everywhere. The zero
   * address ranks generically.
   */
  recommendedDeals(
    address: Address,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<RecommendedDeals>;
  /**
   * The same ranking derived from the newest deal
   * pages; options.now pins the freshness / runway
   * clock. Works against any deployment.
   */
  exportRecommendedDeals(
    address: Address,
    options?: { offset?: number; limit?: number; now?: number }
      & ReadOptions,
  ): Promise<RecommendedDeals>;
  /**
   * One address's saved searches, newest-updated first
   * (get_saved_searches, interface 18). Deployments that
   * predate the view reject the read; exportSavedSearches
   * derives the list everywhere.
   */
  savedSearches(
    address: Address,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<SavedSearches>;
  /**
   * The saved searches derived from the activity log,
   * each row with its api_path. Works against any
   * deployment.
   */
  exportSavedSearches(
    address: Address,
    options?: { offset?: number; limit?: number }
      & CollectOptions,
  ): Promise<SavedSearches>;
  /**
   * One deal's audit trail, oldest first
   * (get_deal_activity, interface 11), paged from the
   * oldest entry; total counts the whole trail.
   * Deployments that predate the view reject the read;
   * exportAuditLog derives the same trail everywhere.
   */
  dealActivity(
    dealId: UintInput,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<DealActivityPage>;
  /**
   * The whole trail in one export object, derived from the
   * activity log. Works against any deployment; exceeding
   * maxItems is an error, never a truncated audit record.
   */
  exportAuditLog(
    dealId: UintInput,
    options?: CollectOptions,
  ): Promise<AuditLog>;
  /**
   * One party's deadline reminder schedule, soonest first
   * (get_deadline_reminders, interface 12).
   * Deployments that predate the view reject the read;
   * exportReminders derives the same rows everywhere.
   */
  deadlineReminders(
    address: Address,
    page?: ReminderOptions,
    options?: ReadOptions,
  ): Promise<DeadlineReminders>;
  /**
   * The reminder schedule derived from the per-user deal
   * pages. Works against any deployment.
   */
  exportReminders(
    address: Address,
    options?: ReminderOptions & CollectOptions,
  ): Promise<DeadlineReminders>;
  /**
   * One budget-range listing's bid book, placement order
   * (get_bids, interface 13). A fixed-price deal answers
   * an empty book. Deployments that predate the view
   * reject the read; exportBids derives it everywhere.
   */
  bids(
    dealId: UintInput,
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<BidBook>;
  /**
   * The bid book derived from the deal view, with the
   * standing price bounds. Works against any deployment.
   */
  exportBids(
    dealId: UintInput,
    options?: PageInput & ReadOptions,
  ): Promise<BidBook>;
  /**
   * Bulk-action groups for one address, derived from the
   * per-user deal pages: which deals a cancel / expire /
   * accept_delivery batch could settle right now, chunked
   * for batchDealActions. Settling needs interface 14.
   */
  exportBatchActions(
    address: Address,
    options?: {
      nowSeconds?: number;
      action?: BatchAction;
    } & CollectOptions,
  ): Promise<BatchActions>;
  activity(
    page?: PageInput,
    options?: ReadOptions,
  ): Promise<ActivityEntry[]>;
  /**
   * Auto-pagination: every page from page.offset onwards,
   * collected into one array (see CollectOptions.maxItems).
   */
  allDeals(page?: PageInput, options?: CollectOptions): Promise<Deal[]>;
  allOpenDeals(page?: PageInput, options?: CollectOptions): Promise<Deal[]>;
  allDealsByUser(
    address: Address,
    page?: PageInput,
    options?: CollectOptions,
  ): Promise<Deal[]>;
  allActivity(
    page?: PageInput,
    options?: CollectOptions,
  ): Promise<ActivityEntry[]>;
  /**
   * Scalar counters; totalLocked is wei (see weiToGen). A
   * non-bigint (or negative / over-uint256) value from the
   * read layer rejects with code 'read_failed'.
   */
  activityCount(options?: ReadOptions): Promise<bigint>;
  dealCount(options?: ReadOptions): Promise<bigint>;
  totalLocked(options?: ReadOptions): Promise<bigint>;
  /**
   * The scalar-counter read behind activityCount / dealCount /
   * totalLocked, for any other u256 view: the value must come
   * back a non-negative bigint within uint256, else the read
   * rejects with code 'read_failed' (retryable: false).
   */
  scalarCount(
    functionName: string,
    options?: ReadOptions,
  ): Promise<bigint>;
  /**
   * Claimable pull-payment balance in wei: nonzero only when
   * a payout push to this address failed and was credited
   * instead; withdrawPayments pays it out. The zero address
   * is accepted and reports 0n, matching the contract. A
   * malformed (non-decimal-string / over-uint256) value from
   * the read layer rejects with code 'read_failed'.
   * Deployments that predate get_claimable reject the read.
   */
  claimable(address: Address, options?: ReadOptions): Promise<bigint>;
  pageArgs(page: PageInput): [bigint, bigint];

  planWrite<M extends WriteMethod>(
    method: M,
    input: WriteInputMap[M],
  ): Plan;
  checkPlan(plan: Plan): { args: Array<string | bigint>; valueWei: bigint };
  /**
   * Stable fingerprint of a plan's exact call (address case and
   * equivalent createOpenDeal variants collapse); the
   * duplicate-write guard keys on it.
   */
  planFingerprint(plan: Plan): string;
  /**
   * Refuse (code 'bad_client', naming the missing methods)
   * when the injected clients lack a method a write needs;
   * executePlan runs this before anything is estimated or
   * sent. Pass wait=true to include the finalization wait.
   */
  requireWriteClientMethods(wait: boolean): void;
  executePlan(plan: Plan, options?: WriteOptions): Promise<WriteResult>;
  /**
   * Public recovery query for a known transaction hash:
   * waits for finalization and verifies the execution
   * result exactly like executePlan's wait, resolving only
   * on verified success. Execution failure throws
   * 'execution_failed', an unverifiable outcome
   * 'execution_unconfirmed', a stopped/failed wait
   * 'timeout' / 'aborted' / 'wait_failed' -- every error
   * carries the hash. Read-only; no signer needed.
   */
  waitForTransaction(
    hash: string,
    options?: WaitForTransactionOptions,
  ): Promise<TransactionOutcome>;
  write<M extends WriteMethod>(
    method: M,
    input: WriteInputMap[M],
    options?: WriteOptions,
  ): Promise<WriteResult>;

  createDeal(input: CreateDealInput, options?: WriteOptions): Promise<WriteResult>;
  createMilestoneDeal(
    input: CreateMilestoneDealInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  createOpenDeal(
    input: CreateOpenDealInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  acceptOpenDeal(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  placeBid(input: PlaceBidInput, options?: WriteOptions): Promise<WriteResult>;
  withdrawBid(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  acceptBid(input: AcceptBidInput, options?: WriteOptions): Promise<WriteResult>;
  rejectBid(input: RejectBidInput, options?: WriteOptions): Promise<WriteResult>;
  acceptDeal(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  rejectDeal(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  continueDeal(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  terminateDeal(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  cancelDeal(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  requestCancel(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  withdrawCancelRequest(
    dealId: UintInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  approveCancel(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  sellerAbandon(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  expireListing(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  expireSellerAccept(
    dealId: UintInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  expirePause(dealId: UintInput, options?: WriteOptions): Promise<WriteResult>;
  extendDeliveryDeadline(
    input: ExtendDeliveryDeadlineInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Seller extends a delivered milestone's review deadline
   * instead of forcing a dispute-or-silence choice at it.
   * Deployments that predate interface v4 reject the write.
   */
  extendReviewDeadline(
    input: ExtendReviewDeadlineInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  submitDelivery(
    input: SubmitDeliveryInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  submitDeliveryWithEvidence(
    input: SubmitDeliveryWithEvidenceInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  acceptDelivery(
    input: AcceptDeliveryInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Release 1-99% of a delivered milestone now (once per
   * milestone, inside the review window); the remainder
   * stays in escrow. A pending settlement offer lapses.
   */
  releasePartial(
    input: ReleasePartialInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  requestRevision(
    input: RequestRevisionInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  disputeDelivery(
    input: DisputeDeliveryInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  respondToDispute(
    input: RespondToDisputeInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Buyer answers the seller's dispute response; needs a
   * response on file and an open judge window. Does not move
   * the adjudication unlock.
   */
  replyToDisputeResponse(
    input: ReplyToDisputeResponseInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Leave the buyer's written review of a recorded result:
   * one per milestone, within 90 days of the close,
   * immutable, and it moves no reputation number.
   */
  leaveReview(
    input: LeaveReviewInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /** Answer the buyer's review once, as the seller. */
  replyToReview(
    input: ReplyToReviewInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  withdrawDispute(
    input: MilestoneRefInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  proposeSettlement(
    input: ProposeSettlementInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  acceptSettlement(
    input: AcceptSettlementInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  revokeSettlement(
    input: MilestoneRefInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Pay out a payee's claimable balance. Anyone may call;
   * the funds can only go to that payee. Reverts on chain
   * when the payee has no claimable balance.
   */
  withdrawPayments(
    payee: Address,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Save a seller for repeat hiring: a public bookmark that
   * moves no reputation number and reserves nothing.
   */
  followSeller(
    seller: Address,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /** Remove a seller from the signer's following list. */
  unfollowSeller(
    seller: Address,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  judgeDelivery(
    input: MilestoneRefInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  claimTimeout(
    input: MilestoneRefInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  batchDealActions(
    input: BatchDealActionsInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Mark yourself unavailable for new work until a return
   * date; deals already accepted keep their clocks.
   */
  setSellerAvailability(
    input: SetSellerAvailabilityInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /** Reopen for new work before the return date. */
  clearSellerAvailability(
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Cap your own per-deal and rolling-24-hour funded
   * amounts. Lowering lands at once; raising pends 24
   * hours on-chain.
   */
  setBuyerSpendingLimits(
    input: SetBuyerSpendingLimitsInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /** Remove both caps; the removal pends 24 hours. */
  clearBuyerSpendingLimits(
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Classify your live deal with up to five category
   * tags; an empty list clears them. From interface
   * 26 the tags freeze once any milestone has been
   * delivered (assert tagFreezeAfterDelivery when
   * that matters).
   */
  setDealTags(
    input: SetDealTagsInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /**
   * Save a named board search, or revise the standing
   * search under that name.
   */
  saveSearch(
    input: SaveSearchInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
  /** Remove one of your saved searches by name. */
  deleteSavedSearch(
    input: DeleteSavedSearchInput,
    options?: WriteOptions,
  ): Promise<WriteResult>;
}

export declare function createAgentEscrowClient(
  options?: CreateClientOptions,
): Promise<AgentEscrowClient>;

// ------------------------------------------------------------------- helpers

export declare function resolveNetwork(name?: string): NetworkPreset;
export declare function toChecksumAddress(
  value: string,
  field?: string,
): string;
export declare function checkAddress(
  value: string,
  field?: string,
  options?: { allowZero?: boolean },
): string;
export declare function checkRpcUrl(
  value: string | undefined,
): string | undefined;
/**
 * Redact URL paths/queries/userinfo and credential pairs from
 * an error message (RPC errors embed the endpoint, whose path
 * or query often carries the provider key).
 */
export declare function sanitizeErrorMessage(value: unknown): string;
/**
 * Closest known name for a mistyped one, or null when nothing
 * is close enough. Case and -/_ separators are ignored, so
 * 'amountgen' suggests 'amountGen'. Unknown-field / method /
 * network errors carry the result as `suggestion`.
 */
export declare function suggestName(
  value: unknown,
  candidates: readonly string[],
): string | null;
export declare function genToWei(
  text: GenAmountInput,
  field?: string,
): bigint;
export declare function weiToGen(wei: UintInput): string;
/** CSV columns of a statement export, in order. */
export declare const STATEMENT_CSV_COLUMNS: readonly string[];
/**
 * Build a statement from deal views (pure, no network).
 * Totals cover exactly the rows the filters keep.
 */
export declare function buildStatement(
  deals: Deal[],
  address: Address,
  options?: StatementOptions,
): Statement;
/**
 * Statement as CSV text: BOM + CRLF, GEN columns beside the
 * wei columns, formula-injection-safe text cells.
 */
export declare function statementToCsv(statement: Statement): string;
/**
 * Build a deal template from a deal view (pure, no network):
 * the reusable terms a repeat deal or re-posted listing
 * prefills from, at original milestone amounts.
 */
export declare function buildDealTemplate(deal: Deal): DealTemplate;
/**
 * Whether a milestone view's result was recorded against the
 * seller (the reviewable closes), deriving for views that
 * predate the result_recorded field.
 */
export declare function milestoneResultRecorded(
  milestone: Partial<DealMilestone>,
): boolean;
/**
 * Build a seller's review feed from deal views (pure, no
 * network), newest first, paged like get_seller_reviews.
 */
/**
 * Build one milestone's delivery version history from a deal
 * view (pure, no network), oldest first. Against views
 * predating the history only the standing version is named,
 * flagged current_only with complete: false.
 */
export declare function buildDeliveryHistory(
  deal: Deal,
  milestoneIndex?: number,
): DeliveryHistory;
export declare function buildSellerReviews(
  deals: Deal[],
  address: Address,
  options?: PageInput,
): SellerReviewsPage;
/**
 * Build one follower's saved-seller list from activity
 * entries (pure, no network), newest follow first, paged
 * like get_following.
 */
/**
 * Build one listing's bid book from a deal view (pure, no
 * network), placement order with statuses and the standing
 * price bounds, paged like get_bids.
 */
export declare function buildBids(
  deal: Deal,
  options?: PageInput,
): BidBook;
export declare function buildFollowing(
  activity: ActivityEntry[],
  address: Address,
  options?: PageInput,
): FollowingPage;
/**
 * Standing follower count for a seller, derived from the
 * same bookmark activity.
 */
/**
 * Build one seller's standing availability mark from
 * activity entries (pure, no network), judged at
 * options.nowSeconds (default: now).
 */
export declare function buildSellerAvailability(
  activity: ActivityEntry[],
  address: Address,
  options?: { nowSeconds?: number },
): SellerAvailability;
/**
 * Build one buyer's standing spending caps and window
 * usage from activity entries (pure, no network), judged
 * at options.nowSeconds (default: now).
 */
/** Canonical tag spelling (interface 17). */
export declare const DEAL_TAG_RE: RegExp;
/**
 * The canonical sorted tag set a write will store, or a
 * bad_input refusal (malformed, duplicate, past the cap).
 */
export declare function normalizeDealTags(tags: string[]): string[];
/**
 * Build one deal's tag set from a deal view (pure, no
 * network), with the get_deal_tags semantics.
 */
export declare function buildDealTags(deal: Deal): DealTags;
/**
 * One canonical category tag, or "" for the whole board,
 * or a bad_input refusal (interface 19).
 */
export declare function normalizePriceGuidanceTag(
  tag?: string | null,
): string;
/**
 * Build the typical rate from deal views (pure, no
 * network), with the interface-21 get_price_guidance
 * semantics: successfully completed deals only (every
 * milestone accepted, judged or settled at an overall
 * seller share of at least half).
 */
export declare function buildPriceGuidance(
  deals: Deal[],
  tag?: string | null,
): PriceGuidance;
/** Recommendation reasons in their fixed order. */
export declare const RECOMMENDATION_REASONS:
  readonly RecommendationReason[];
/**
 * Build the ranked live listings for one seller address
 * from deal views (pure, no network), with the
 * interface-21 get_recommended_deals semantics
 * (successful-completion history only); options.now is
 * unix seconds (default: now, 0 = no readable clock).
 */
export declare function buildRecommendedDeals(
  deals: Deal[],
  address: Address,
  options?: { offset?: number; limit?: number; now?: number },
): RecommendedDeals;
/** Saved-search sort spellings (interface 18). */
export declare const SAVED_SEARCH_SORTS:
  readonly SavedSearchSort[];
/** Deal states a saved search may filter by. */
export declare const SAVED_SEARCH_STATES: readonly string[];
/**
 * The canonical criteria a save_search write will store,
 * or a bad_input refusal (malformed field, inverted
 * range, no criterion).
 */
export declare function normalizeSavedSearch(
  input: SaveSearchInput,
): Omit<SavedSearch, 'created_at' | 'updated_at' | 'api_path'>;
/**
 * The discovery path that runs one saved search. Absent
 * fields read as open/empty; a malformed field refuses
 * with the field named in `param`.
 */
export declare function savedSearchApiPath(
  row: Partial<Pick<SavedSearch, 'query' | 'tag' | 'state'
    | 'sort' | 'min_amount_wei' | 'max_amount_wei'>>,
): string;
/**
 * Build one owner's saved searches from activity entries
 * (pure, no network), newest-updated first, each row with
 * its api_path.
 */
export declare function buildSavedSearches(
  activity: ActivityEntry[],
  address: Address,
  options?: { offset?: number; limit?: number },
): SavedSearches;
export declare function buildBuyerSpendingLimits(
  activity: ActivityEntry[],
  address: Address,
  options?: { nowSeconds?: number },
): BuyerSpendingLimits;
export declare function buildFollowerCount(
  activity: ActivityEntry[],
  address: Address,
): number;
/** CSV columns of an audit trail export, in order. */
export declare const AUDIT_LOG_CSV_COLUMNS: readonly string[];
/**
 * Build one deal's audit trail from activity entries (pure,
 * no network), oldest first, with total and first/last seq.
 */
export declare function buildAuditLog(
  activity: ActivityEntry[],
  dealId: UintInput,
  options?: { complete?: boolean },
): AuditLog;
/**
 * Audit trail as CSV text: BOM + CRLF, ISO date beside the
 * unix seconds, formula-injection-safe text cells.
 */
export declare function auditLogToCsv(auditLog: AuditLog): string;
/**
 * Build one party's deadline reminder schedule from deal
 * views (pure, no network), soonest first.
 */
export declare function buildReminders(
  deals: Deal[],
  address: Address,
  options?: ReminderOptions,
): DeadlineReminders;
/**
 * Group one party's deals by the bulk action each is
 * eligible for right now (pure, no network), chunked at
 * LIMITS.maxBatchItems for batch_deal_actions.
 */
export declare function buildBatchActions(
  deals: Deal[],
  address: Address,
  options?: { nowSeconds?: number; action?: BatchAction },
): BatchActions;
/**
 * Reminder schedule as iCalendar text: one VEVENT per
 * deadline, a VALARM at each lead instant.
 */
export declare function remindersToIcs(
  schedule: DeadlineReminders,
  options?: { nowSeconds?: number },
): string;
/**
 * Turn a template into a create input for planWrite / the
 * create* methods. Nothing is planned or sent; the caller
 * reviews and edits the input first.
 */
export declare function templateCreateInput(
  template: DealTemplate,
  options?: TemplateCreateOptions,
): TemplateCreateInput;
export declare function parseDuration(
  value: WindowInput,
  field?: string,
): number;

export interface NormalizedMilestone {
  title: string;
  criteria: string;
  amount_wei: string;
}

export declare function normalizeMilestones(
  milestones: MilestoneInput[] | '' | undefined,
  totalWei?: UintInput,
  options?: { allowEmpty?: boolean },
): { milestones: NormalizedMilestone[]; totalWei: bigint; empty: boolean };

export declare function checkDeliveryUrl(
  value: string,
  field?: string,
): string;
export declare function normalizeExtraEvidenceUrls(
  primaryUrl: string,
  extraUrls?: string[],
): string[];
export declare function normalizeDeliveryFiles(
  files?: DeliveryFileInput[],
): DeliveryFile[];
export declare function accountFromPrivateKey(
  sdk: GenLayerSdk,
  privateKey: string,
): Account;
export declare function executionResultName(
  receipt: TransactionReceipt | Record<string, unknown> | null | undefined,
): string | null;
export declare function assertExecutionSucceeded(
  receipt: TransactionReceipt | Record<string, unknown> | null | undefined,
  context?: { hash?: string; explorerUrl?: string },
): { succeeded: true; executionResult: string; consensusResult: string | null };

/**
 * Derive capabilities from a get_stats payload (absent
 * interface_version reads as version 0, the pre-versioning
 * deployment) or a bare version number. A malformed version
 * throws 'bad_input' instead of being guessed at.
 */
export declare function capabilitiesFromStats(
  stats: Stats | { interface_version?: number } | number,
): Capabilities;
/**
 * Assert a probed capability set supports a feature (or a
 * minimum version); returns the set, or throws code
 * 'unsupported_interface' carrying feature /
 * requiredInterfaceVersion / interfaceVersion.
 */
export declare function assertInterfaceVersion(
  capabilities: Capabilities,
  requirement: InterfaceFeature | number,
): Capabilities;

export declare const WEBHOOK_TIMESTAMP_HEADER: 'x-agent-escrow-timestamp';
export declare const WEBHOOK_SIGNATURE_HEADER: 'x-agent-escrow-signature';

export interface WebhookVerifyInput {
  /** Subscription secret (the HMAC key). */
  secret: string;
  /**
   * Exact raw request body bytes as received -- never a
   * parsed-and-reserialized object, which is refused.
   */
  body: string | Uint8Array;
  /** x-agent-escrow-timestamp value (epoch seconds). */
  timestamp?: string | number;
  /** x-agent-escrow-signature value (sha256=<hex>). */
  signature?: string;
  /**
   * Alternative to timestamp/signature: the request headers
   * bag, matched case-insensitively. Giving both forms is
   * refused as ambiguous.
   */
  headers?: Record<string, string | string[] | undefined>;
  /** Freshness window in seconds (default 300). */
  toleranceSeconds?: number;
  /** Clock override in epoch seconds, for tests. */
  nowSeconds?: number;
}

export declare const webhooks: Readonly<{
  /**
   * Verify a webhook delivery: HMAC-SHA256 over
   * "<timestamp>.<raw body>", timestamp freshness within
   * toleranceSeconds, constant-time signature comparison.
   * Answers true/false and never throws -- malformed or
   * attacker-controlled input is simply not verified.
   */
  verify(input: WebhookVerifyInput): boolean;
}>;
