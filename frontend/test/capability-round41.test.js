import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();

test('interface version probe reads stats honestly', () => {
  // Absent field: the older deployment that reports no
  // version -- version 0, gated features off, not unknown.
  assert.equal(F.interfaceVersionFromStats({ deal_count: 3 }), 0);
  assert.equal(F.interfaceVersionFromStats({ interface_version: 0 }), 0);
  assert.equal(F.interfaceVersionFromStats({ interface_version: 5 }), 5);
  assert.equal(F.interfaceVersionFromStats({ interface_version: 6 }), 6);
  // No usable answer yet: unknown (null) disables nothing.
  for (const bad of [
    null, undefined, 'stats', [],
    { interface_version: '5' },
    { interface_version: 2.5 },
    { interface_version: -1 },
    { interface_version: null },
  ]) {
    assert.equal(F.interfaceVersionFromStats(bad), null,
      JSON.stringify(bad));
  }
});

test('feature availability follows the version table', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.deepEqual({ ...F.FEATURE_MIN_INTERFACE_VERSION }, {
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
  // Unknown probe: null, so nothing is disabled on a hiccup.
  assert.equal(F.featureAvailable(null, 'releasePartial'), null);
  assert.deepEqual(F.unavailableFeatures(null), []);
  // Legacy deployment: everything gated is off.
  assert.equal(F.featureAvailable(0, 'releasePartial'), false);
  assert.equal(F.unavailableFeatures(0).length, 52);
  // Each version unlocks exactly its own additions.
  assert.equal(F.featureAvailable(3, 'claimable'), true);
  assert.equal(F.featureAvailable(3, 'extendReviewDeadline'), false);
  assert.equal(F.featureAvailable(4, 'extendReviewDeadline'), true);
  assert.equal(F.featureAvailable(4, 'sellerRequestCancel'), false);
  assert.equal(F.featureAvailable(5, 'sellerRequestCancel'), true);
  assert.equal(F.featureAvailable(5, 'userStatement'), false);
  assert.deepEqual(
    F.unavailableFeatures(5),
    ['userStatement', 'dealTemplate', 'sellerReviews',
      'deliveryHistory', 'sellerFollowing', 'dealAuditLog',
      'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(F.featureAvailable(6, 'userStatement'), true);
  assert.deepEqual(
    F.unavailableFeatures(6),
    ['dealTemplate', 'sellerReviews', 'deliveryHistory',
      'sellerFollowing', 'dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(F.featureAvailable(7, 'dealTemplate'), true);
  assert.deepEqual(
    F.unavailableFeatures(7),
    ['sellerReviews', 'deliveryHistory', 'sellerFollowing',
      'dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(F.featureAvailable(8, 'sellerReviews'), true);
  assert.deepEqual(
    F.unavailableFeatures(8),
    ['deliveryHistory', 'sellerFollowing', 'dealAuditLog',
      'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(F.featureAvailable(9, 'deliveryHistory'), true);
  assert.deepEqual(
    F.unavailableFeatures(9),
    ['sellerFollowing', 'dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict'],
  );
  assert.equal(F.featureAvailable(10, 'sellerFollowing'), true);
  assert.deepEqual(F.unavailableFeatures(10),
    ['dealAuditLog', 'deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(11, 'dealAuditLog'), true);
  assert.deepEqual(F.unavailableFeatures(11),
    ['deadlineReminders', 'budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(12, 'deadlineReminders'), true);
  assert.deepEqual(F.unavailableFeatures(12), ['budgetRangeBids', 'batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(13, 'budgetRangeBids'), true);
  assert.deepEqual(F.unavailableFeatures(13), ['batchDealActions', 'sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(14, 'batchDealActions'), true);
  assert.deepEqual(F.unavailableFeatures(14), ['sellerAvailability', 'buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(15, 'sellerAvailability'), true);
  assert.deepEqual(F.unavailableFeatures(15), ['buyerSpendingLimits', 'dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(16, 'buyerSpendingLimits'), true);
  assert.deepEqual(F.unavailableFeatures(16), ['dealTags', 'savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(17, 'dealTags'), true);
  assert.deepEqual(F.unavailableFeatures(17), ['savedSearches', 'priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(17, 'savedSearches'), false);
  assert.equal(F.featureAvailable(18, 'savedSearches'), true);
  assert.deepEqual(F.unavailableFeatures(18), ['priceGuidance', 'recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(19, 'priceGuidance'), true);
  assert.deepEqual(F.unavailableFeatures(19),
    ['recommendedDeals', 'successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(20, 'recommendedDeals'),
    true);
  // Interface 21 adds no method: it tightens the price /
  // recommendation history to successful completions.
  assert.equal(
    F.featureAvailable(20, 'successfulCompletionHistory'),
    false);
  assert.deepEqual(F.unavailableFeatures(20),
    ['successfulCompletionHistory', 'safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(
    F.featureAvailable(21, 'successfulCompletionHistory'),
    true);
  // Interface 22 adds no method: safe-direction exits land
  // at a spent anti-churn cap, overdue reminders name
  // claim_timeout.
  assert.equal(F.featureAvailable(21, 'safeExitActions'), false);
  assert.deepEqual(F.unavailableFeatures(21), ['safeExitActions', 'discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  assert.equal(F.featureAvailable(22, 'safeExitActions'), true);
  assert.deepEqual(F.unavailableFeatures(22),
    ['discoveryExitActions', 'balancedDiscoveryReads', 'boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 23 adds no method: tag clearing / saved-
  // search deletion land at their spent caps, price
  // guidance caps one seller's samples, a won bid's
  // tags count once.
  assert.equal(F.featureAvailable(22, 'discoveryExitActions'),
    false);
  assert.equal(F.featureAvailable(23, 'discoveryExitActions'),
    true);
  assert.equal(F.featureAvailable(23, 'balancedDiscoveryReads'),
    true);
  assert.deepEqual(F.unavailableFeatures(23),
    ['boundBidAcceptance', 'bidInterestIntegrity', 'bidRejection', 'expiredBidWithdrawal', 'counterpartyOverdueReminders', 'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 24 binds accept_bid to the exact bid read
  // and reads a withdrawn bid as no interest.
  assert.equal(F.featureAvailable(23, 'boundBidAcceptance'),
    false);
  assert.equal(F.featureAvailable(24, 'boundBidAcceptance'),
    true);
  assert.equal(F.featureAvailable(24, 'bidInterestIntegrity'),
    true);
  assert.deepEqual(F.unavailableFeatures(24),
    ['bidRejection', 'expiredBidWithdrawal',
      'counterpartyOverdueReminders',
      'settlementDisputeLost', 'tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 25 adds reject_bid, expired-listing bid
  // withdrawal, counterparty overdue reminder rows and
  // the settlement-at-100 dispute-lost count.
  for (const feature of ['bidRejection',
    'expiredBidWithdrawal', 'counterpartyOverdueReminders',
    'settlementDisputeLost']) {
    assert.equal(F.featureAvailable(24, feature), false);
    assert.equal(F.featureAvailable(25, feature), true);
  }
  assert.deepEqual(F.unavailableFeatures(25),
    ['tagFreezeAfterDelivery', 'disputeReplyReminders', 'canonicalFollowIdentity', 'listingClosedBidStamp', 'judgeCapReminderDeadline', 'budgetExcessRefunded', 'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 26 freezes tags after delivery and adds
  // the dispute-reply reminder rows.
  for (const feature of ['tagFreezeAfterDelivery',
    'disputeReplyReminders']) {
    assert.equal(F.featureAvailable(25, feature), false);
    assert.equal(F.featureAvailable(26, feature), true);
  }
  assert.deepEqual(F.unavailableFeatures(26),
    ['canonicalFollowIdentity', 'listingClosedBidStamp',
      'judgeCapReminderDeadline', 'budgetExcessRefunded',
      'budgetRangeAmountFit', 'canonicalAddressIdentity', 'reminderAmountAtStake', 'identicalBidRepeatRefusal', 'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 27 canonicalises follow identity, stamps
  // listing-closed bids, points the judge-cap reminder
  // at the fallback unlock, names the budget excess
  // refunded and fits recommendations by budget range.
  for (const feature of ['canonicalFollowIdentity',
    'listingClosedBidStamp', 'judgeCapReminderDeadline',
    'budgetExcessRefunded', 'budgetRangeAmountFit']) {
    assert.equal(F.featureAvailable(26, feature), false);
    assert.equal(F.featureAvailable(27, feature), true);
  }
  assert.deepEqual(F.unavailableFeatures(27),
    ['canonicalAddressIdentity', 'reminderAmountAtStake',
      'identicalBidRepeatRefusal',
      'identicalDisputeFilingRefusal', 'identicalSettlementOfferRefusal', 'identicalDeliveryResubmissionRefusal', 'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 28 canonicalises party identity, stakes
  // reminder amounts, and refuses identical repeats.
  for (const feature of ['canonicalAddressIdentity',
    'reminderAmountAtStake', 'identicalBidRepeatRefusal',
    'identicalDisputeFilingRefusal']) {
    assert.equal(F.featureAvailable(27, feature), false);
    assert.equal(F.featureAvailable(28, feature), true);
  }
  assert.deepEqual(F.unavailableFeatures(28),
    ['identicalSettlementOfferRefusal',
      'identicalDeliveryResubmissionRefusal',
      'canonicalLogProfileIdentity', 'unicodeCanonicalText', 'caseInsensitiveFileCommitmentNames', 'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 29 refuses identical settlement offers and
  // exact delivery resubmissions, and completes the
  // canonical identity in log details and profile views.
  for (const feature of ['identicalSettlementOfferRefusal',
    'identicalDeliveryResubmissionRefusal',
    'canonicalLogProfileIdentity']) {
    assert.equal(F.featureAvailable(28, feature), false);
    assert.equal(F.featureAvailable(29, feature), true);
  }
  assert.deepEqual(F.unavailableFeatures(29),
    ['unicodeCanonicalText',
      'caseInsensitiveFileCommitmentNames',
      'fullBidBookRecommendationExclusion', 'iriUrlDuplicateCanonicalization', 'portableFileCommitmentNames', 'consistentJudgeVerdict']);
  // Interface 30 canonicalises text under Unicode
  // equivalence, duplicate-checks file commitment names
  // case-insensitively, and excludes a full bid book
  // from recommended deals.
  for (const feature of ['unicodeCanonicalText',
    'caseInsensitiveFileCommitmentNames',
    'fullBidBookRecommendationExclusion']) {
    assert.equal(F.featureAvailable(29, feature), false);
    assert.equal(F.featureAvailable(30, feature), true);
  }
  assert.deepEqual(F.unavailableFeatures(30),
    ['iriUrlDuplicateCanonicalization',
      'portableFileCommitmentNames',
      'consistentJudgeVerdict']);
  // Interface 31 canonicalises IRI duplicate spellings,
  // requires portable file commitment names folded by
  // Unicode case, and fails a contradictory judge verdict.
  for (const feature of ['iriUrlDuplicateCanonicalization',
    'portableFileCommitmentNames',
    'consistentJudgeVerdict']) {
    assert.equal(F.featureAvailable(30, feature), false);
    assert.equal(F.featureAvailable(31, feature), true);
  }
  assert.deepEqual(F.unavailableFeatures(31), []);
  const hash = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  assert.equal(F.parseExtraEvidenceUrls(
    'https://example.com/caf%C3%A9',
    'https://example.com/café').code,
  'errExtraUrlDuplicate');
  assert.equal(F.parseExtraEvidenceUrls(
    'https://example.com/a\\work',
    'https://example.com/a/work').code,
  'errExtraUrlDuplicate');
  assert.equal(F.parseFileCommitments(
    `CON.txt | ${hash}`).code, 'errFileNamePortable');
  assert.equal(F.parseFileCommitments(
    `report.pdf. | ${hash}`).code, 'errFileNamePortable');
  assert.equal(F.parseFileCommitments(
    `STRASSE.pdf | ${hash}\nstraße.pdf | ${hashB}`).code,
  'errFileDuplicateName');
  // A typo'd feature disables rather than enables.
  assert.equal(F.featureAvailable(5, 'releasePartia'), false);
  assert.equal(F.featureAvailable(null, 'nope'), false);
});

test('capability copy exists in both languages', () => {
  for (const key of [
    'capabilityUnavailable', 'capabilityVersion',
    'capabilityVersionLegacy', 'versionBannerProbed',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  F.__setLang('en');
  const en = F.t('capabilityUnavailable', {
    action: 'Release part now', required: 3,
    version: F.t('capabilityVersionLegacy'),
  });
  assert.match(en, /needs contract interface version 3/);
  assert.match(en, /no interface version \(older deployment\)/);
  assert.match(en, /disabled/);
  F.__setLang('zh');
  const zh = F.t('capabilityUnavailable', {
    action: '立即释放一部分', required: 4,
    version: F.t('capabilityVersion', { version: 3 }),
  });
  assert.match(zh, /需要合约接口版本 4/);
  assert.match(zh, /接口版本 3/);
  assert.match(zh, /禁用/);
  F.__setLang('en');
});

test('app probes at startup and disables gated actions', () => {
  const app = readSource('app.js');
  for (const needle of [
    // Startup probe: loadStats reads the version off get_stats
    // and a changed answer re-renders every section.
    'fresh.interfaceVersion=interfaceVersionFromStats(st)',
    'interfaceVersion=fresh.interfaceVersion',
    'renderAllFromCache()',
    // Gated descriptors carry their feature.
    'feature:"releasePartial"',
    'feature:"replyToDisputeResponse"',
    'feature:"extendReviewDeadline"',
    'feature:"sellerRequestCancel"',
    'return markUnavailable(acts)',
    'markUnavailable(subs)',
    // Disabled with the reason: button state, title, aria
    // label and a visible note beside the group.
    'data-capability-unavailable',
    'writeBlocked()||a.unavailable?"disabled":""',
    'unavailableNoteHtml(acts)',
    'unavailableNoteHtml(subs)',
    // Claimable read/write follow the probe too.
    'featureAvailable(interfaceVersion,"claimable")===false',
    'featureAvailable(interfaceVersion,"withdrawPayments")===false',
    // Defense in depth in dealAction, before any dialog.
    'gatedFeature',
    'capabilityReason(gatedFeature,t(labelKey))',
    // Banner follows the probe and hides on a current deploy.
    'versionBannerProbed',
    'interfaceVersion>=SUPPORTED_INTERFACE_VERSION',
    // Unavailable work is not pending work.
    '!a.unavailable',
  ]) {
    assert.ok(app.includes(needle), `app.js wires ${needle}`);
  }
  // The buyer's mutual-cancel proposal is baseline: only the
  // seller's descriptor carries the version-5 feature.
  const sellerGate = app.indexOf('feature:"sellerRequestCancel"');
  assert.ok(sellerGate > 0);
  assert.equal(
    app.split('feature:"sellerRequestCancel"').length - 1, 1,
    'only the seller requestCancel is gated',
  );
  const styles = readSource('styles.css');
  assert.ok(styles.includes('.capability-note'),
    'styles.css styles the capability note');
});
