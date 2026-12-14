// Loads the browser sources (config + i18n + helpers, in the
// same order build.py assembles them) into one scope and hands
// back the pure functions, so they can be unit-tested in Node
// without a DOM. helpers.js only touches `document` inside the
// `$` shortcut, which these tests never call; i18n.js reads
// localStorage inside a try/catch and falls back to English.
import { readFileSync } from 'node:fs';

const src = new URL('../src/', import.meta.url);
const read = (name) => readFileSync(new URL(name, src), 'utf8');

const NAMES = [
  'I18N', 't', 'esc', 'short', 'isAddr', 'sameAddr', 'isZero', 'permissionAccounts',
  'keccak256Hex', 'toChecksumAddress', 'checksumStatus',
  'charCount', 'hasSubstantiveText', 'hasFormatControls', 'textFieldProblem',
  'checkDeliveryUrl', 'parseExtraEvidenceUrls',
  'parseFileCommitments', 'groupedIntDigits', 'parseGen', 'fmtWei',
  'parseGenOrZero', 'weiString', 'weiToInput', 'leftText', 'isoTs',
  'stateLabel', 'reminderKindLabel',
  'windowText', 'fmtCount', 'splitWei', 'parseMaybe', 'asList', 'pick', 'num',
  'strValue', 'pickText', 'verdictLabel',
  'fmtTs', 'walletOptionIndex', 'normWalletInfo',
  'normEvidenceItems', 'normDeliveryFiles', 'normDeliveryHistory',
  'deliveryHistoryView', 'urlOrigin', 'normDeal', 'normDeals',
  'refundableWei', 'closedSplit', 'dealMatchesQuery',
  'filterStateToQuery', 'parseFilterQuery', 'DEFAULT_FILTER_STATE',
  'BOARD_STATES', 'MINE_STATE_FILTERS', 'BOARD_SORTS', 'ZERO',
  'extensionRoundCapSeconds', 'reviewExtensionRemainingSeconds',
  'canExtendReviewDeadline', 'MAX_REVIEW_EXTENSIONS',
  'cancelRequestProposer', 'cancelRequestRole', 'canRequestCancel',
  'MAX_CANCEL_REQUESTS',
  'SUPPORTED_INTERFACE_VERSION', 'FEATURE_MIN_INTERFACE_VERSION',
  'interfaceVersionFromStats', 'featureAvailable',
  'unavailableFeatures',
  'receiptExecutionName', 'receiptConsensusName',
  'CONSENSUS_FAILURE_NAMES', 'isTxHash', 'feeEstimateWei',
  'dealIdFromHash', 'isSearchShortcut', 'dealSortDeadline',
  'sanitizeErrorText', 'isAbortLikeError', 'BACKEND_DEFAULT',
  'RPC_URL', 'CHAIN_ID', 'checkNotifyUrl', 'notifyUrlForStorage',
  'notifyDisplayUrlForStorage',
  'buildStatement', 'statementCsv', 'statementCsvCell',
  'buildDealTemplate', 'templateFormValues',
  'MAX_REVIEW_CHARS', 'REVIEW_WINDOW_SECONDS',
  'milestoneResultRecorded', 'canLeaveReview',
  'canReplyToReview', 'buildSellerReviews',
  'MAX_FOLLOWING', 'buildFollowing', 'isFollowingSeller',
  'BID_STATUSES', 'MAX_BID_ENTRIES', 'MAX_ACTIVE_BIDS',
  'normBids', 'buildBids', 'myBid',
  'canPlaceBid', 'canWithdrawBid', 'canAcceptBid', 'canRejectBid',
  'STATEMENT_CSV_COLUMNS',
  'AUDIT_LOG_CSV_COLUMNS', 'buildAuditLog', 'auditLogCsv',
  'REMINDER_LEAD_SECONDS', 'REMINDER_KINDS',
  'buildReminders', 'remindersIcs',
  'MAX_BATCH_ITEMS', 'BATCH_ACTIONS', 'buildBatchActions',
  'batchConfirmedStillEligible',
  'buildSellerAvailability', 'AVAILABILITY_NOTE_CHARS',
  'buildBuyerSpendingLimits', 'spendingLimitBlock',
  'MAX_DEAL_TAGS', 'isDealTag', 'normDealTags',
  'parseDealTagInput', 'dealHasTag', 'dealTagsFrozen',
  'MAX_SAVED_SEARCHES', 'SAVED_SEARCH_SORTS',
  'SAVED_SEARCH_STATES', 'BOARD_SORT_TO_SAVED',
  'SAVED_SORT_TO_BOARD', 'savedSearchCriteria',
  'validateSavedSearch', 'normSavedSearches',
  'dealMatchesAmount', 'dealSuccessfullyCompleted',
  'PRICE_GUIDANCE_SCAN_LIMIT', 'PRICE_GUIDANCE_MIN_SAMPLE',
  'PRICE_GUIDANCE_MIN_DISTINCT_BUYERS',
  'PRICE_GUIDANCE_MAX_PER_BUYER',
  'PRICE_GUIDANCE_MAX_PER_SELLER', 'normPriceGuidanceTag',
  'buildPriceGuidance', 'normPriceGuidance',
  'RECOMMENDATION_SCAN_LIMIT', 'RECOMMENDATION_MAX_PER_BUYER',
  'RECOMMENDATION_REASONS', 'buildRecommendedDeals',
  'normRecommendedDeals',
];

export function loadFrontend() {
  const code = [
    read('config.js'),
    read('i18n.js'),
    read('helpers.js'),
    `return { ${NAMES.join(', ')},
      __setLang: (value) => { lang = value; } };`,
  ].join('\n');
  return new Function(code)();
}

export function readSource(name) {
  return read(name);
}
