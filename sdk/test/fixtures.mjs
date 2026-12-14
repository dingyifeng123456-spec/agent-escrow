// Contract-shaped read payloads for fakes: object-shaped reads
// validate key fields, so a fake returning '{}' or '{ok:true}'
// is a malformed payload now, not a stats result. Values mirror
// contracts/delivery_escrow.py view shapes (wei as decimal
// strings, counters as numbers).

export const STATS = {
  deal_count: 3,
  total_locked_wei: '1500000000000000000',
  total_released_wei: '500000000000000000',
  total_paid_to_sellers_wei: '400000000000000000',
  total_refunded_to_buyers_wei: '100000000000000000',
  total_claimable_wei: '0',
  interface_version: 7,
  settled_count: 1,
  open_count: 2,
  listed_count: 1,
  cancelled_count: 0,
  pending_seller_accept_count: 0,
  paused_count: 0,
  min_escrow_amount_wei: '10000000000000000',
  min_milestone_amount_wei: '1000000000000000',
};

export function dealFixture(dealId, overrides = {}) {
  return {
    deal_id: dealId,
    buyer: '0x2222222222222222222222222222222222222222',
    seller: '0x1111111111111111111111111111111111111111',
    seller_assigned: true,
    amount_wei: '100000000000000000',
    total_amount_wei: '100000000000000000',
    locked_amount_wei: '100000000000000000',
    paid_out_amount_wei: '0',
    title: 'Job',
    state: 'OPEN',
    milestone_count: 1,
    active_milestone_index: 0,
    created_at: 1_700_000_000,
    milestones: [{
      index: 0,
      title: 'Only milestone',
      amount_wei: '100000000000000000',
      state: 'OPEN',
    }],
    ...overrides,
  };
}

export function sellerStatsFixture(seller) {
  return {
    seller,
    completed: 0,
    recorded_count: 0,
    successful_count: 0,
    successful_distinct_buyers: 0,
    successful_scored_amount_wei: '0',
    disputed: 0,
    total_seller_percent: 0,
    avg_seller_percent: 0,
    weighted_avg_seller_percent: 0,
    distinct_buyers: 0,
    scored_amount_wei: '0',
    earned_wei: '0',
    weighted_scored_amount_wei: '0',
    weighted_earned_wei: '0',
    accepted_count: 0,
    judged_count: 0,
    settlement_count: 0,
    fallback_count: 0,
    timeout_count: 0,
    abandoned_count: 0,
    cancelled_count: 0,
  };
}

export function buyerStatsFixture(buyer) {
  return {
    buyer,
    cancellation_count: 0,
    review_timeout_count: 0,
    dispute_initiated_count: 0,
    dispute_lost_count: 0,
    dispute_withdrawn_count: 0,
  };
}
