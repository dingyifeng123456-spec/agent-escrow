// Round 41: capability probe (capabilities / assertInterface
// from get_stats interface_version), the public
// waitForTransaction(hash) recovery query, and the
// webhooks.verify receiver helper.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  AgentEscrowClient,
  FEATURE_MIN_INTERFACE_VERSION,
  INTERFACE_FEATURES,
  SUPPORTED_INTERFACE_VERSION,
  assertInterfaceVersion,
  capabilitiesFromStats,
  normalizeDeliveryFiles,
  normalizeExtraEvidenceUrls,
  webhooks,
} from '../src/index.js';
import { STATS } from './fixtures.mjs';

const HASH = `0x${'cd'.repeat(32)}`;
const FINALIZED_OK = {
  status: 7,
  statusName: 'FINALIZED',
  resultName: 'MAJORITY_AGREE',
  txExecutionResult: 1,
  txExecutionResultName: 'FINISHED_WITH_RETURN',
};

function statsClient(stats, extra = {}) {
  const calls = { reads: [], waits: [] };
  const client = new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        calls.reads.push(call);
        return JSON.stringify(stats);
      },
      async waitForTransactionReceipt(call) {
        calls.waits.push(call);
        return FINALIZED_OK;
      },
      ...extra,
    },
  });
  return { client, calls };
}

test('capabilitiesFromStats maps versions to features', () => {
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.deepEqual({ ...FEATURE_MIN_INTERFACE_VERSION }, {
    releasePartial: 3,
    replyToDisputeResponse: 3,
    claimable: 3,
    withdrawPayments: 3,
    extendReviewDeadline: 4,
    sellerRequestCancel: 5,
    releasePartialWhileDisputed: 5,
    userStatement: 6,
    dealTemplate: 7,
    sellerReviews: 8,
    deliveryHistory: 9,
    sellerFollowing: 10,
    dealAuditLog: 11,
    deadlineReminders: 12,
    budgetRangeBids: 13,
    batchDealActions: 14,
    sellerAvailability: 15,
    buyerSpendingLimits: 16,
    dealTags: 17,
    savedSearches: 18,
    priceGuidance: 19,
    recommendedDeals: 20,
    successfulCompletionHistory: 21,
    safeExitActions: 22,
    discoveryExitActions: 23,
    balancedDiscoveryReads: 23,
    boundBidAcceptance: 24,
    bidInterestIntegrity: 24,
    bidRejection: 25,
    expiredBidWithdrawal: 25,
    counterpartyOverdueReminders: 25,
    settlementDisputeLost: 25,
    tagFreezeAfterDelivery: 26,
    disputeReplyReminders: 26,
    canonicalFollowIdentity: 27,
    listingClosedBidStamp: 27,
    judgeCapReminderDeadline: 27,
    budgetExcessRefunded: 27,
    budgetRangeAmountFit: 27,
    canonicalAddressIdentity: 28,
    reminderAmountAtStake: 28,
    identicalBidRepeatRefusal: 28,
    identicalDisputeFilingRefusal: 28,
    identicalSettlementOfferRefusal: 29,
    identicalDeliveryResubmissionRefusal: 29,
    canonicalLogProfileIdentity: 29,
    unicodeCanonicalText: 30,
    caseInsensitiveFileCommitmentNames: 30,
    fullBidBookRecommendationExclusion: 30,
    iriUrlDuplicateCanonicalization: 31,
    portableFileCommitmentNames: 31,
    consistentJudgeVerdict: 31,
  });

  // Absent field: the pre-versioning deployment, version 0,
  // every gated feature off -- not unknown.
  const legacy = capabilitiesFromStats({});
  assert.equal(legacy.interfaceVersion, 0);
  assert.equal(legacy.newerThanSupported, false);
  assert.deepEqual([...legacy.unavailable], [...INTERFACE_FEATURES]);
  assert.ok(Object.values(legacy.features).every((v) => v === false));

  const v3 = capabilitiesFromStats({ interface_version: 3 });
  assert.equal(v3.features.releasePartial, true);
  assert.equal(v3.features.claimable, true);
  assert.equal(v3.features.extendReviewDeadline, false);
  assert.equal(v3.features.sellerRequestCancel, false);
  assert.deepEqual([...v3.unavailable], [
    'extendReviewDeadline',
    'sellerRequestCancel',
    'releasePartialWhileDisputed',
    'userStatement',
    'dealTemplate',
    'sellerReviews',
    'deliveryHistory',
    'sellerFollowing', 'dealAuditLog', 'deadlineReminders', 'budgetRangeBids',
    'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions',
    'balancedDiscoveryReads',
    'boundBidAcceptance',
    'bidInterestIntegrity',
    'bidRejection',
    'expiredBidWithdrawal',
    'counterpartyOverdueReminders',
    'settlementDisputeLost',
    'tagFreezeAfterDelivery',
    'disputeReplyReminders',
    'canonicalFollowIdentity',
    'listingClosedBidStamp',
    'judgeCapReminderDeadline',
    'budgetExcessRefunded',
    'budgetRangeAmountFit',
    'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);

  const v5 = capabilitiesFromStats(5);
  assert.deepEqual(
    [...v5.unavailable],
    ['userStatement', 'dealTemplate', 'sellerReviews',
      'deliveryHistory', 'sellerFollowing', 'dealAuditLog',
      'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(v5.features.sellerRequestCancel, true);
  assert.equal(v5.features.userStatement, false);

  const v6 = capabilitiesFromStats({ interface_version: 6 });
  assert.equal(v6.newerThanSupported, false);
  assert.deepEqual(
    [...v6.unavailable],
    ['dealTemplate', 'sellerReviews', 'deliveryHistory',
      'sellerFollowing', 'dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(v6.features.userStatement, true);
  assert.equal(v6.features.dealTemplate, false);

  const v7 = capabilitiesFromStats({ interface_version: 7 });
  assert.equal(v7.newerThanSupported, false);
  assert.deepEqual(
    [...v7.unavailable],
    ['sellerReviews', 'deliveryHistory', 'sellerFollowing',
      'dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(v7.features.dealTemplate, true);
  assert.equal(v7.features.sellerReviews, false);

  const v8 = capabilitiesFromStats({ interface_version: 8 });
  assert.equal(v8.newerThanSupported, false);
  assert.deepEqual(
    [...v8.unavailable], ['deliveryHistory', 'sellerFollowing', 'dealAuditLog',
      'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(v8.features.sellerReviews, true);
  assert.equal(v8.features.deliveryHistory, false);

  const v9 = capabilitiesFromStats({ interface_version: 9 });
  assert.equal(v9.newerThanSupported, false);
  assert.deepEqual(
    [...v9.unavailable], ['sellerFollowing', 'dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(v9.features.deliveryHistory, true);
  assert.equal(v9.features.sellerFollowing, false);

  const v10 = capabilitiesFromStats({ interface_version: 10 });
  assert.equal(v10.newerThanSupported, false);
  assert.deepEqual([...v10.unavailable],
    ['dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v10.features.sellerFollowing, true);
  assert.equal(v10.features.dealAuditLog, false);

  const v11 = capabilitiesFromStats({ interface_version: 11 });
  assert.equal(v11.newerThanSupported, false);
  assert.deepEqual([...v11.unavailable], ['deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v11.features.dealAuditLog, true);
  assert.equal(v11.features.deadlineReminders, false);

  const v12 = capabilitiesFromStats({ interface_version: 12 });
  assert.equal(v12.newerThanSupported, false);
  assert.deepEqual([...v12.unavailable], ['budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v12.features.deadlineReminders, true);
  assert.equal(v12.features.budgetRangeBids, false);

  const v13 = capabilitiesFromStats({ interface_version: 13 });
  assert.equal(v13.newerThanSupported, false);
  assert.deepEqual([...v13.unavailable], ['batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v13.features.budgetRangeBids, true);
  assert.equal(v13.features.batchDealActions, false);

  const v14 = capabilitiesFromStats({ interface_version: 14 });
  assert.equal(v14.newerThanSupported, false);
  assert.deepEqual([...v14.unavailable], ['sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v14.features.batchDealActions, true);
  assert.equal(v14.features.sellerAvailability, false);

  const v15 = capabilitiesFromStats({ interface_version: 15 });
  assert.equal(v15.newerThanSupported, false);
  assert.deepEqual([...v15.unavailable], ['buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v15.features.sellerAvailability, true);
  assert.equal(v15.features.buyerSpendingLimits, false);

  const v16 = capabilitiesFromStats({ interface_version: 16 });
  assert.equal(v16.newerThanSupported, false);
  assert.deepEqual([...v16.unavailable],
    ['dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v16.features.buyerSpendingLimits, true);
  assert.equal(v16.features.dealTags, false);

  const v17 = capabilitiesFromStats({ interface_version: 17 });
  assert.equal(v17.newerThanSupported, false);
  assert.deepEqual([...v17.unavailable], ['savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v17.features.dealTags, true);
  assert.equal(v17.features.savedSearches, false);

  const v18 = capabilitiesFromStats({ interface_version: 18 });
  assert.equal(v18.newerThanSupported, false);
  assert.deepEqual([...v18.unavailable], ['priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v18.features.savedSearches, true);
  assert.equal(v18.features.priceGuidance, false);

  const v19 = capabilitiesFromStats({ interface_version: 19 });
  assert.equal(v19.newerThanSupported, false);
  assert.deepEqual([...v19.unavailable], ['recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v19.features.priceGuidance, true);
  assert.equal(v19.features.recommendedDeals, false);

  const v20 = capabilitiesFromStats({ interface_version: 20 });
  assert.equal(v20.newerThanSupported, false);
  // Interface 21 adds no method: it tightens the price /
  // recommendation history to successful completions.
  assert.deepEqual([...v20.unavailable],
    ['successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v20.features.recommendedDeals, true);
  assert.equal(v20.features.successfulCompletionHistory, false);

  const v21 = capabilitiesFromStats({ interface_version: 21 });
  assert.equal(v21.newerThanSupported, false);
  // Interface 22 adds no method: safe-direction exits land
  // at a spent anti-churn cap, overdue reminders name
  // claim_timeout.
  assert.deepEqual([...v21.unavailable], ['safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v21.features.successfulCompletionHistory, true);
  assert.equal(v21.features.safeExitActions, false);

  const v22 = capabilitiesFromStats({ interface_version: 22 });
  assert.equal(v22.newerThanSupported, false);
  // Interface 23 adds no method: tag clearing / saved-
  // search deletion land at their spent caps, price
  // guidance caps one seller's samples, a won bid's
  // tags count once.
  assert.deepEqual([...v22.unavailable],
    ['discoveryExitActions', 'balancedDiscoveryReads',
      'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v22.features.safeExitActions, true);
  assert.equal(v22.features.discoveryExitActions, false);
  assert.equal(v22.features.balancedDiscoveryReads, false);

  const v23 = capabilitiesFromStats({ interface_version: 23 });
  assert.equal(v23.newerThanSupported, false);
  // Interface 24 binds accept_bid to the exact bid read
  // and reads a withdrawn bid as no interest.
  assert.deepEqual([...v23.unavailable],
    ['boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v23.features.boundBidAcceptance, false);
  assert.equal(v23.features.bidInterestIntegrity, false);

  const v24 = capabilitiesFromStats({ interface_version: 24 });
  assert.equal(v24.newerThanSupported, false);
  // Interface 25 adds reject_bid, expired-listing bid
  // withdrawal, counterparty overdue reminder rows and
  // the settlement-at-100 dispute-lost count.
  assert.deepEqual([...v24.unavailable],
    ['bidRejection', 'expiredBidWithdrawal',
      'counterpartyOverdueReminders',
      'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  for (const feature of ['bidRejection',
    'expiredBidWithdrawal', 'counterpartyOverdueReminders',
    'settlementDisputeLost']) {
    assert.equal(v24.features[feature], false);
  }

  const v25 = capabilitiesFromStats({ interface_version: 25 });
  assert.equal(v25.newerThanSupported, false);
  assert.deepEqual([...v25.unavailable],
    ['tagFreezeAfterDelivery', 'disputeReplyReminders',
      'canonicalFollowIdentity', 'listingClosedBidStamp',
      'judgeCapReminderDeadline', 'budgetExcessRefunded',
      'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v25.features.tagFreezeAfterDelivery, false);
  assert.equal(v25.features.disputeReplyReminders, false);

  // Interface 26 freezes tags after delivery and adds
  // the dispute-reply reminder rows.
  const v26 = capabilitiesFromStats({ interface_version: 26 });
  assert.equal(v26.newerThanSupported, false);
  assert.deepEqual([...v26.unavailable],
    ['canonicalFollowIdentity', 'listingClosedBidStamp',
      'judgeCapReminderDeadline', 'budgetExcessRefunded',
      'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(v26.features.tagFreezeAfterDelivery, true);

  // Interface 27 canonicalises follow identity, stamps
  // listing-closed bids, points the judge-cap reminder
  // at the fallback unlock, names the budget excess
  // refunded and fits recommendations by budget range.
  const v27 = capabilitiesFromStats({ interface_version: 27 });
  assert.equal(v27.newerThanSupported, false);
  assert.deepEqual([...v27.unavailable],
    ['canonicalAddressIdentity', 'reminderAmountAtStake',
      'identicalBidRepeatRefusal',
      'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);

  // Interface 28 canonicalises party identity, stakes
  // reminder amounts on what the deadline refunds or
  // records, and refuses identical bid / dispute repeats.
  const v28 = capabilitiesFromStats({ interface_version: 28 });
  assert.equal(v28.newerThanSupported, false);
  assert.deepEqual([...v28.unavailable],
    ['identicalSettlementOfferRefusal',
      'identicalDeliveryResubmissionRefusal',
      'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);

  // Interface 29 refuses identical settlement offers and
  // exact delivery resubmissions, and completes the
  // canonical identity in log details and profile views.
  const v29 = capabilitiesFromStats({ interface_version: 29 });
  assert.equal(v29.newerThanSupported, false);
  assert.deepEqual([...v29.unavailable],
    ['unicodeCanonicalText',
      'caseInsensitiveFileCommitmentNames',
      'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);

  // Interface 30 canonicalises text under Unicode
  // equivalence, duplicate-checks file commitment names
  // case-insensitively, and excludes a full bid book
  // from recommended deals.
  const v30 = capabilitiesFromStats({ interface_version: 30 });
  assert.equal(v30.newerThanSupported, false);
  assert.deepEqual([...v30.unavailable],
    ['iriUrlDuplicateCanonicalization',
      'portableFileCommitmentNames',
      'consistentJudgeVerdict']);

  // Interface 31 canonicalises IRI duplicate spellings,
  // requires portable file commitment names folded by
  // Unicode case, and fails a contradictory judge verdict.
  const v31 = capabilitiesFromStats({ interface_version: 31 });
  assert.equal(v31.newerThanSupported, false);
  assert.deepEqual([...v31.unavailable], []);
  assert.ok(Object.values(v31.features).every((v) => v === true));
  assert.throws(() => normalizeExtraEvidenceUrls(
    'https://example.com/café',
    ['https://example.com/caf%C3%A9']));
  assert.throws(() => normalizeExtraEvidenceUrls(
    'https://example.com/a/work',
    ['https://example.com/a\\work']));
  assert.throws(() => normalizeDeliveryFiles(
    [{ name: 'CON.txt', sha256: 'a'.repeat(64) }]));
  assert.throws(() => normalizeDeliveryFiles(
    [{ name: 'report.pdf.', sha256: 'a'.repeat(64) }]));
  assert.throws(() => normalizeDeliveryFiles([
    { name: 'STRASSE.pdf', sha256: 'a'.repeat(64) },
    { name: 'straße.pdf', sha256: 'b'.repeat(64) },
  ]));

  // Newer than this SDK: known features still pass, gap named.
  const v32 = capabilitiesFromStats({ interface_version: 32 });
  assert.equal(v32.newerThanSupported, true);
  assert.deepEqual([...v32.unavailable], []);

  // Frozen: one caller's mutation cannot re-gate another's.
  assert.ok(Object.isFrozen(v5));
  assert.ok(Object.isFrozen(v5.features));
  assert.ok(Object.isFrozen(v5.unavailable));
});

test('capabilitiesFromStats refuses a malformed version', () => {
  for (const bad of [
    { interface_version: '5' },
    { interface_version: 2.5 },
    { interface_version: -1 },
    { interface_version: null },
    null,
    '5',
    [5],
  ]) {
    assert.throws(
      () => capabilitiesFromStats(bad),
      (error) => error.code === 'bad_input'
        && error.param === 'interfaceVersion',
      JSON.stringify(bad),
    );
  }
});

test('assertInterfaceVersion passes, refuses with context', () => {
  const caps = capabilitiesFromStats({ interface_version: 3 });
  assert.equal(assertInterfaceVersion(caps, 'releasePartial'), caps);
  assert.equal(assertInterfaceVersion(caps, 3), caps);
  assert.throws(
    () => assertInterfaceVersion(caps, 'extendReviewDeadline'),
    (error) => error.code === 'unsupported_interface'
      && error.feature === 'extendReviewDeadline'
      && error.requiredInterfaceVersion === 4
      && error.interfaceVersion === 3
      && error.broadcast === false
      && /needs contract interface version 4/.test(error.message)
      && /nothing was sent/.test(error.message),
  );
  // Version 0 explains itself as the older deployment.
  assert.throws(
    () => assertInterfaceVersion(capabilitiesFromStats({}), 3),
    (error) => error.code === 'unsupported_interface'
      && error.feature === null
      && /no interface version/.test(error.message),
  );
  // Unknown feature: bad_input with a suggestion, never a pass.
  assert.throws(
    () => assertInterfaceVersion(caps, 'releasePartia'),
    (error) => error.code === 'bad_input'
      && error.param === 'feature'
      && error.suggestion === 'releasePartial',
  );
  assert.throws(
    () => assertInterfaceVersion(caps, 'constructor'),
    (error) => error.code === 'bad_input',
  );
  assert.throws(
    () => assertInterfaceVersion(null, 'releasePartial'),
    (error) => error.code === 'bad_input'
      && error.param === 'interfaceVersion',
  );
});

test('client capabilities() probes get_stats once', async () => {
  const legacyStats = { ...STATS };
  delete legacyStats.interface_version;
  delete legacyStats.total_claimable_wei;
  const { client, calls } = statsClient(legacyStats);
  const caps = await client.capabilities();
  assert.equal(caps.interfaceVersion, 0);
  assert.equal(caps.features.withdrawPayments, false);
  assert.equal(calls.reads.length, 1);
  assert.equal(calls.reads[0].functionName, 'get_stats');

  const current = statsClient(STATS);
  const ok = await current.client.assertInterface('sellerRequestCancel');
  assert.equal(ok.interfaceVersion, 7);

  // A mistyped feature fails before any probe read is sent.
  const before = current.calls.reads.length;
  await assert.rejects(
    current.client.assertInterface('sellerRequestCancle'),
    (error) => error.code === 'bad_input'
      && error.suggestion === 'sellerRequestCancel',
  );
  assert.equal(current.calls.reads.length, before);

  await assert.rejects(
    client.assertInterface('releasePartial'),
    (error) => error.code === 'unsupported_interface'
      && error.interfaceVersion === 0,
  );
});

test('waitForTransaction resolves only on verified success', async () => {
  const { client, calls } = statsClient(STATS);
  // Read-only client (no account): recovery needs no signer.
  const outcome = await client.waitForTransaction(HASH, {
    intervalMs: 500,
    retries: 3,
  });
  assert.equal(outcome.hash, HASH);
  assert.equal(outcome.broadcast, true);
  assert.equal(outcome.finalized, true);
  assert.equal(outcome.succeeded, true);
  assert.equal(outcome.executionResult, 'FINISHED_WITH_RETURN');
  assert.match(outcome.explorerUrl, new RegExp(`/tx/${HASH}$`));
  assert.equal(outcome.receipt, FINALIZED_OK);
  assert.equal(calls.waits.length, 1);
  assert.equal(calls.waits[0].hash, HASH);
  assert.equal(calls.waits[0].waitUntil, 'finalized');
  assert.equal(calls.waits[0].interval, 500);
  assert.equal(calls.waits[0].retries, 3);
  assert.equal(calls.waits[0].fullTransaction, true);
  // No deadline, no signal key handed down.
  assert.equal('signal' in calls.waits[0], false);

  // With a deadline the transport receives the signal.
  await client.waitForTransaction(HASH, { timeoutMs: 60_000 });
  assert.equal(typeof calls.waits[1].signal?.aborted, 'boolean');
});

test('waitForTransaction failure shapes carry the hash', async () => {
  const failing = (receipt) => new AgentEscrowClient({
    readClient: {
      readContract: async () => '{}',
      waitForTransactionReceipt: async () => receipt,
    },
  });
  await assert.rejects(
    failing({
      ...FINALIZED_OK,
      txExecutionResult: 2,
      txExecutionResultName: 'FINISHED_WITH_ERROR',
    }).waitForTransaction(HASH),
    (error) => error.code === 'execution_failed'
      && error.hash === HASH && error.succeeded === false
      && error.noRetry === true,
  );
  await assert.rejects(
    failing({ statusName: 'FINALIZED' }).waitForTransaction(HASH),
    (error) => error.code === 'execution_unconfirmed'
      && error.hash === HASH && error.unconfirmed === true,
  );

  const cause = new Error('rpc down');
  const waitFails = new AgentEscrowClient({
    readClient: {
      readContract: async () => '{}',
      waitForTransactionReceipt: async () => { throw cause; },
    },
  });
  await assert.rejects(
    waitFails.waitForTransaction(HASH),
    (error) => error.code === 'wait_failed'
      && error.hash === HASH && error.cause instanceof Error
      && /rpc down/.test(error.message)
      && error.noRetry === true,
  );
});

test('waitForTransaction timeout and abort stay unconfirmed', async () => {
  const hanging = new AgentEscrowClient({
    readClient: {
      readContract: async () => '{}',
      waitForTransactionReceipt: () => new Promise(() => {}),
    },
  });
  await assert.rejects(
    hanging.waitForTransaction(HASH, { timeoutMs: 20 }),
    (error) => error.code === 'timeout'
      && error.hash === HASH && error.broadcast === true
      && error.unconfirmed === true && error.noRetry === true,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    hanging.waitForTransaction(HASH, { signal: controller.signal }),
    (error) => error.code === 'aborted' && error.hash === HASH,
  );
});

test('waitForTransaction validates hash, options, client', async () => {
  const { client, calls } = statsClient(STATS);
  for (const bad of ['', '0x1234', HASH.slice(2), 42, null]) {
    await assert.rejects(
      client.waitForTransaction(bad),
      (error) => error.code === 'bad_input' && error.param === 'hash',
      String(bad),
    );
  }
  await assert.rejects(
    client.waitForTransaction(HASH, { intervalMs: 100 }),
    (error) => error.code === 'bad_input'
      && error.param === 'intervalMs',
  );
  await assert.rejects(
    client.waitForTransaction(HASH, { retries: -1 }),
    (error) => error.code === 'bad_input' && error.param === 'retries',
  );
  await assert.rejects(
    client.waitForTransaction(HASH, { maxReadRetries: 1 }),
    (error) => error.code === 'bad_input',
  );
  assert.equal(calls.waits.length, 0);

  const noWait = new AgentEscrowClient({
    readClient: { readContract: async () => '{}' },
  });
  await assert.rejects(
    noWait.waitForTransaction(HASH),
    (error) => error.code === 'bad_client'
      && /waitForTransactionReceipt/.test(error.message),
  );
});

// --- webhooks.verify -------------------------------------------

const SECRET = 'whsec_test_secret';
const NOW = 1_700_000_000;

function sign(secret, body, timestamp) {
  const bytes = typeof body === 'string'
    ? Buffer.from(body, 'utf8')
    : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return `sha256=${createHmac('sha256', secret)
    .update(`${timestamp}.`, 'utf8')
    .update(bytes)
    .digest('hex')}`;
}

test('webhooks.verify accepts a genuine delivery', () => {
  const body = '{"event":"deal.created","deal_id":7}';
  const signature = sign(SECRET, body, NOW);
  assert.equal(webhooks.verify({
    secret: SECRET, body, timestamp: String(NOW), signature,
    nowSeconds: NOW,
  }), true);
  // Numeric timestamp and Buffer / Uint8Array raw bodies.
  assert.equal(webhooks.verify({
    secret: SECRET, body: Buffer.from(body), timestamp: NOW,
    signature, nowSeconds: NOW,
  }), true);
  const padded = new Uint8Array([9, 9, ...Buffer.from(body), 9]);
  assert.equal(webhooks.verify({
    secret: SECRET,
    body: padded.subarray(2, 2 + body.length),
    timestamp: NOW, signature, nowSeconds: NOW,
  }), true);
  // Headers bag, case-insensitive names.
  assert.equal(webhooks.verify({
    secret: SECRET, body, nowSeconds: NOW,
    headers: {
      'X-Agent-Escrow-Timestamp': String(NOW),
      'x-agent-escrow-signature': signature,
    },
  }), true);
  // Unicode body signs over its UTF-8 bytes.
  const unicode = '{"note":"交付完成"}';
  assert.equal(webhooks.verify({
    secret: SECRET, body: unicode, timestamp: NOW,
    signature: sign(SECRET, unicode, NOW), nowSeconds: NOW,
  }), true);
});

test('webhooks.verify rejects tampering and wrong secrets', () => {
  const body = '{"event":"deal.created","deal_id":7}';
  const signature = sign(SECRET, body, NOW);
  const base = {
    secret: SECRET, body, timestamp: NOW, signature, nowSeconds: NOW,
  };
  assert.equal(webhooks.verify({ ...base, body: `${body} ` }), false);
  // Reserialized JSON is different bytes, however equal parsed.
  assert.equal(webhooks.verify({
    ...base, body: JSON.stringify(JSON.parse(body), null, 2),
  }), false);
  // An object body is refused, never stringified into a verdict.
  assert.equal(webhooks.verify({ ...base, body: JSON.parse(body) }), false);
  assert.equal(webhooks.verify({ ...base, secret: 'wrong' }), false);
  assert.equal(webhooks.verify({ ...base, secret: '' }), false);
  assert.equal(webhooks.verify({
    ...base, signature: sign(SECRET, body, NOW - 1),
  }), false);
});

test('webhooks.verify enforces the freshness window', () => {
  const body = 'payload';
  const at = (timestamp, extra = {}) => webhooks.verify({
    secret: SECRET, body, timestamp,
    signature: sign(SECRET, body, timestamp),
    nowSeconds: NOW, ...extra,
  });
  assert.equal(at(NOW - 300), true); // boundary, default tolerance
  assert.equal(at(NOW - 301), false); // replayed capture
  assert.equal(at(NOW + 300), true); // clock skew ahead
  assert.equal(at(NOW + 301), false);
  assert.equal(at(NOW - 10, { toleranceSeconds: 10 }), true);
  assert.equal(at(NOW - 11, { toleranceSeconds: 10 }), false);
  assert.equal(at(NOW, { toleranceSeconds: 0 }), true);
  assert.equal(at(NOW - 1, { toleranceSeconds: 0 }), false);
  // Malformed tolerance/clock fail closed, never wave through.
  for (const toleranceSeconds of [NaN, Infinity, -1, '300']) {
    assert.equal(at(NOW - 100_000, { toleranceSeconds }), false);
  }
  assert.equal(webhooks.verify({
    secret: SECRET, body, timestamp: NOW,
    signature: sign(SECRET, body, NOW), nowSeconds: NaN,
  }), false);
});

test('webhooks.verify refuses malformed input without throwing', () => {
  const body = 'payload';
  const signature = sign(SECRET, body, NOW);
  const base = {
    secret: SECRET, body, timestamp: NOW, signature, nowSeconds: NOW,
  };
  for (const input of [
    null, undefined, 'x', 42, [],
    { ...base, timestamp: '0x6553f100' },
    { ...base, timestamp: `${NOW}.0` },
    { ...base, timestamp: ` ${NOW}` },
    { ...base, timestamp: -NOW },
    { ...base, timestamp: NOW + 0.5 },
    { ...base, signature: signature.slice(7) }, // no sha256=
    { ...base, signature: signature.toUpperCase() },
    { ...base, signature: 'sha256=xyz' },
    { ...base, signature: 42 },
    { ...base, body: 42 },
    { ...base, toleranceSecond: 0 }, // unknown field (typo)
    // Headers and explicit fields together are ambiguous.
    { ...base, headers: {} },
    {
      secret: SECRET, body, nowSeconds: NOW,
      headers: {
        'x-agent-escrow-timestamp': [String(NOW), String(NOW)],
        'x-agent-escrow-signature': signature,
      },
    },
    {
      secret: SECRET, body, nowSeconds: NOW,
      headers: { 'x-agent-escrow-timestamp': String(NOW) },
    },
  ]) {
    assert.equal(webhooks.verify(input), false, JSON.stringify(input));
  }
});

test('types and README cover the round 41 surface', () => {
  const types = readFileSync(
    new URL('../src/index.d.ts', import.meta.url), 'utf8',
  );
  const readme = readFileSync(
    new URL('../README.md', import.meta.url), 'utf8',
  );
  for (const needle of [
    'capabilities(', 'assertInterface(', 'waitForTransaction(',
    'capabilitiesFromStats', 'assertInterfaceVersion',
    'webhooks', 'unsupported_interface', 'Capabilities',
    'TransactionOutcome', 'WebhookVerifyInput',
  ]) {
    assert.ok(types.includes(needle), `types cover ${needle}`);
    assert.ok(readme.includes(needle.replace('(', '')),
      `README covers ${needle}`);
  }
});
