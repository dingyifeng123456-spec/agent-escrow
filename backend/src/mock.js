'use strict';

// Built-in demo data for running without chain access
// (DATA_SOURCE=mock, or auto when genlayer-js is not installed).
// Shapes mirror the contract's view methods exactly, so the API
// responses are identical in both modes. Timestamps are anchored to
// process start so deadlines always look current in a demo.

const BUYER_A = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const BUYER_B = '0x1111111111111111111111111111111111111111';
const SELLER_A = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const SELLER_B = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const GEN = 10n ** 18n;

function milestone(index, title, criteria, amountWei, state, extra = {}) {
  const closed = state === 'RELEASED' || state === 'SETTLED';
  const withOverall = closed
    && extra.overall_seller_percent === undefined
    ? { overall_seller_percent: extra.seller_percent || 0, ...extra }
    : extra;
  return Object.assign(
    {
      index,
      title,
      criteria,
      amount_wei: amountWei.toString(10),
      original_amount_wei: amountWei.toString(10),
      partial_released_wei: '0',
      partial_release_percent: 0,
      partial_release_count: 0,
      overall_seller_percent: 0,
      state,
      delivery_url: '',
      delivery_note: '',
      dispute_reason: '',
      disputed: false,
      ever_disputed: false,
      dispute_source: '',
      review_timeout_released: false,
      evidence_hash: '',
      evidence_excerpt: '',
      evidence_items: [],
      delivery_files: [],
      delivery_history: [],
      verdict: '',
      verdict_reason: '',
      confidence: 0,
      seller_percent: 0,
      judge_failures: 0,
      last_judge_error: '',
      activated_at: 0,
      delivery_deadline: 0,
      delivered_at: 0,
      review_deadline: 0,
      disputed_at: 0,
      judge_deadline: 0,
      closed_at: 0,
      outcome: '',
      delivery_version: 0,
      resubmit_count: 0,
      delivery_extension_count: 0,
      delivery_extended_seconds: 0,
      dispute_withdraw_count: 0,
      review_remaining_at_dispute: 0,
      settlement_proposer: '',
      settlement_percent: 0,
      settlement_proposed_at: 0,
      settlement_expires_at: 0,
      judge_next_at: 0,
      dispute_response: '',
      dispute_response_at: 0,
      dispute_first_response_at: 0,
      dispute_response_count: 0,
      dispute_reply: '',
      dispute_reply_at: 0,
      dispute_reply_count: 0,
      dispute_reason_history: [],
      dispute_response_history: [],
      dispute_reply_history: [],
      result_recorded: closed,
      review_text: '',
      review_at: 0,
      review_reply_text: '',
      review_reply_at: 0,
      cancel_request_proposer: '',
      cancel_request_count: 0,
      seller_cancel_request_count: 0,
      deadlines: { delivery_deadline: 0, review_deadline: 0, judge_deadline: 0 },
    },
    withOverall,
  );
}

function deal(fields) {
  const milestones = fields.milestones;
  const active = milestones.findIndex(
    (m) => !['RELEASED', 'SETTLED', 'CANCELLED'].includes(m.state),
  );
  return Object.assign(
    {
      seller_assigned: true,
      cancel_requested: false,
      delivery_url: '',
      delivery_note: '',
      dispute_reason: '',
      verdict: '',
      verdict_reason: '',
      confidence: 0,
      seller_percent: 0,
      delivery_window: 3 * 24 * 3600,
      delivery_window_seconds: 3 * 24 * 3600,
      review_window: 2 * 24 * 3600,
      review_window_seconds: 2 * 24 * 3600,
      delivery_deadline: 0,
      delivered_at: 0,
      review_deadline: 0,
      listing_deadline: 0,
      listing_expired: false,
      seller_accepted: true,
      accept_deadline: 0,
      seller_accept_deadline: 0,
      accept_expired: false,
      min_completed: 0,
      min_weighted_avg: 0,
      paused: false,
      paused_at: 0,
      pause_deadline: 0,
      paused_after_milestone_index: -1,
      pause_expired: false,
      cancel_requested_by: '',
      cancel_requested_at: 0,
      cancel_request_expires_at: 0,
      milestone_count: milestones.length,
      active_milestone_index: active,
      budget_min_wei: '0',
      budget_max_wei: '0',
      is_budget_range: false,
      budget_excess_refunded_wei: '0',
      bids: [],
      bid_count: 0,
      active_bid_count: 0,
      tags: [],
      tag_count: 0,
      activity_count: 0,
    },
    fields,
    {
      amount_wei: fields.total_amount_wei,
    },
  );
}

class MockSource {
  constructor() {
    this.kind = 'mock';
    const now = Math.floor(Date.now() / 1000);
    const hour = 3600;
    const day = 24 * hour;

    this.deals = [
      deal({
        deal_id: 0,
        buyer: BUYER_A,
        seller: SELLER_A,
        total_amount_wei: (GEN).toString(10),
        title: 'Landing page copy for a wallet app',
        criteria: 'Hero, three feature sections and a FAQ, published at a public URL.',
        state: 'RELEASED',
        created_at: now - 6 * day,
        verdict: 'delivered',
        verdict_reason: 'Accepted by the buyer.',
        confidence: 100,
        seller_percent: 100,
        milestones: [
          milestone(0, 'Draft', 'Full draft published.', GEN / 2n, 'RELEASED', {
            delivery_url: 'https://example.com/wallet-copy-draft',
            delivered_at: now - 5 * day,
            closed_at: now - 5 * day + hour,
            verdict: 'delivered',
            confidence: 100,
            seller_percent: 100,
            outcome: 'accepted',
          }),
          milestone(1, 'Final', 'Polished final version published.', GEN / 2n, 'RELEASED', {
            delivery_url: 'https://example.com/wallet-copy-final',
            delivered_at: now - 4 * day,
            closed_at: now - 4 * day + hour,
            verdict: 'delivered',
            confidence: 100,
            seller_percent: 100,
            outcome: 'accepted',
            review_text: 'Clean copy, on time, easy to work with.',
            review_at: now - 4 * day + 2 * hour,
          }),
        ],
      }),
      deal({
        deal_id: 1,
        buyer: BUYER_B,
        seller: ZERO,
        seller_assigned: false,
        total_amount_wei: (GEN / 2n).toString(10),
        title: 'Summarize this week of governance proposals',
        criteria: 'One page listing each proposal, its outcome and the vote split.',
        state: 'LISTED',
        created_at: now - 5 * hour,
        // Default 30-day listing window from creation.
        listing_deadline: now - 5 * hour + 30 * day,
        // Budget-range listing (interface 13): 0.5 GEN funded
        // at the top, bids standing between 0.3 and 0.5 GEN.
        budget_min_wei: ((GEN * 3n) / 10n).toString(10),
        budget_max_wei: (GEN / 2n).toString(10),
        is_budget_range: true,
        bids: [
          {
            seller: SELLER_A,
            amount_wei: ((GEN * 42n) / 100n).toString(10),
            note: 'Same-day draft, sources linked.',
            status: 'active',
            placed_at: now - 4 * hour,
            updated_at: now - 4 * hour,
            revisions: 1,
          },
          {
            seller: SELLER_B,
            amount_wei: ((GEN * 38n) / 100n).toString(10),
            note: 'Two-day turnaround.',
            status: 'active',
            placed_at: now - 2 * hour,
            updated_at: now - 2 * hour,
            revisions: 1,
          },
        ],
        bid_count: 2,
        active_bid_count: 2,
        // Category tags (interface 17).
        tags: ['governance', 'research'],
        tag_count: 2,
        milestones: [
          milestone(
            0,
            'Summary',
            'One page listing each proposal, its outcome and the vote split.',
            GEN / 2n,
            'PENDING',
          ),
        ],
      }),
      deal({
        deal_id: 2,
        buyer: BUYER_A,
        seller: SELLER_B,
        total_amount_wei: ((GEN * 3n) / 10n).toString(10),
        title: 'Translate the onboarding guide to Spanish',
        criteria: 'Complete translation published as a public page, headings preserved.',
        state: 'OPEN',
        created_at: now - day,
        // Activated a day ago on the default 3-day window; the
        // buyer already extended the deadline once by a day.
        delivery_deadline: now + 3 * day,
        milestones: [
          milestone(
            0,
            'Translation',
            'Complete translation published as a public page, headings preserved.',
            (GEN * 3n) / 10n,
            'OPEN',
            {
              activated_at: now - day,
              delivery_deadline: now + 3 * day,
              delivery_extension_count: 1,
              delivery_extended_seconds: day,
              deadlines: {
                delivery_deadline: now + 3 * day,
                review_deadline: 0,
                judge_deadline: 0,
              },
            },
          ),
        ],
      }),
      deal({
        deal_id: 3,
        buyer: BUYER_B,
        seller: SELLER_A,
        total_amount_wei: ((GEN * 8n) / 10n).toString(10),
        title: 'Market data report: top 20 tokens by volume',
        criteria: 'Table with 24h volume, market cap and source links for 20 tokens.',
        state: 'DELIVERED',
        created_at: now - 2 * day,
        delivery_url: 'https://example.com/market-report',
        delivery_note: 'All 20 rows included, sources linked per row.',
        delivered_at: now - 3 * hour,
        review_deadline: now + 2 * day - 3 * hour,
        milestones: [
          milestone(
            0,
            'Report',
            'Table with 24h volume, market cap and source links for 20 tokens.',
            (GEN * 8n) / 10n,
            'DELIVERED',
            {
              delivery_url: 'https://example.com/market-report',
              delivery_note: 'All 20 rows included, sources linked per row.',
              evidence_hash:
                '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
              evidence_excerpt: 'Top 20 tokens by 24h volume ...',
              // Submitted with an extra evidence page and a file
              // commitment (submit_delivery_with_evidence).
              evidence_items: [
                {
                  url: 'https://example.com/market-report',
                  evidence_hash:
                    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
                  evidence_excerpt: 'Top 20 tokens by 24h volume ...',
                },
                {
                  url: 'https://example.com/market-report/sources',
                  evidence_hash:
                    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
                  evidence_excerpt: 'Sources and methodology ...',
                },
              ],
              delivery_files: [
                {
                  name: 'market-report.csv',
                  sha256:
                    'fcde2b2edba56bf408601fb721fe9b5c338d10ee429ea04fae5511b68fbf8fb9',
                },
              ],
              // Two landed versions: the first report was
              // replaced by the standing one with sources and
              // the CSV commitment; the history keeps both.
              delivery_version: 2,
              resubmit_count: 1,
              delivery_history: [
                {
                  version: 1,
                  submitted_at: now - 5 * hour,
                  round: 1,
                  resubmission: false,
                  same_evidence: false,
                  delivery_url_origin: 'https://example.com',
                  delivery_note: 'First draft of the table.',
                  evidence_hash:
                    'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
                  evidence_pages: [{
                    url_origin: 'https://example.com',
                    evidence_hash:
                      'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
                  }],
                  delivery_files: [],
                },
                {
                  version: 2,
                  submitted_at: now - 3 * hour,
                  round: 1,
                  resubmission: true,
                  same_evidence: false,
                  delivery_url_origin: 'https://example.com',
                  delivery_note:
                    'All 20 rows included, sources linked per row.',
                  evidence_hash:
                    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
                  evidence_pages: [
                    {
                      url_origin: 'https://example.com',
                      evidence_hash:
                        '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
                    },
                    {
                      url_origin: 'https://example.com',
                      evidence_hash:
                        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
                    },
                  ],
                  delivery_files: [{
                    name: 'market-report.csv',
                    sha256:
                      'fcde2b2edba56bf408601fb721fe9b5c338d10ee429ea04fae5511b68fbf8fb9',
                  }],
                },
              ],
              activated_at: now - 2 * day,
              delivery_deadline: now + day,
              delivered_at: now - 3 * hour,
              review_deadline: now + 2 * day - 3 * hour,
              deadlines: {
                delivery_deadline: now + day,
                review_deadline: now + 2 * day - 3 * hour,
                judge_deadline: 0,
              },
            },
          ),
        ],
      }),
      deal({
        deal_id: 4,
        buyer: BUYER_A,
        seller: SELLER_B,
        total_amount_wei: (GEN * 2n).toString(10),
        title: 'Security review notes for a token contract',
        criteria: 'Written review covering access control, minting and upgrade paths.',
        state: 'DISPUTED',
        created_at: now - 4 * day,
        delivery_url: 'https://example.com/review-notes',
        dispute_reason: 'The upgrade path section is missing.',
        delivered_at: now - day,
        review_deadline: now + day,
        milestones: [
          milestone(
            0,
            'Review',
            'Written review covering access control, minting and upgrade paths.',
            GEN * 2n,
            'DISPUTED',
            {
              delivery_url: 'https://example.com/review-notes',
              dispute_reason: 'The upgrade path section is missing.',
              dispute_reason_history: [{
                count: 1,
                text: 'The upgrade path section is missing.',
                filed_at: now - 6 * hour,
              }],
              disputed: true,
              ever_disputed: true,
              dispute_source: 'buyer',
              evidence_hash:
                '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
              evidence_excerpt: 'Access control findings ...',
              evidence_items: [
                {
                  url: 'https://example.com/review-notes',
                  evidence_hash:
                    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
                  evidence_excerpt: 'Access control findings ...',
                },
              ],
              delivery_version: 1,
              delivery_history: [{
                version: 1,
                submitted_at: now - day,
                round: 1,
                resubmission: false,
                same_evidence: false,
                delivery_url_origin: 'https://example.com',
                delivery_note: '',
                evidence_hash:
                  '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
                evidence_pages: [{
                  url_origin: 'https://example.com',
                  evidence_hash:
                    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
                }],
                delivery_files: [],
              }],
              activated_at: now - 4 * day,
              delivery_deadline: now - day,
              delivered_at: now - day,
              review_deadline: now + day,
              disputed_at: now - 6 * hour,
              judge_deadline: now + 2 * day - 6 * hour,
              deadlines: {
                delivery_deadline: now - day,
                review_deadline: now + day,
                judge_deadline: now + 2 * day - 6 * hour,
              },
            },
          ),
        ],
      }),
      deal({
        deal_id: 5,
        buyer: BUYER_B,
        seller: SELLER_A,
        total_amount_wei: ((GEN * 6n) / 10n).toString(10),
        title: 'Changelog write-up for the v2 release',
        criteria: 'User-facing changelog with breaking changes called out.',
        state: 'SETTLED',
        created_at: now - 8 * day,
        verdict: 'partial',
        verdict_reason: 'Breaking changes were listed but not explained.',
        confidence: 80,
        seller_percent: 75,
        milestones: [
          milestone(
            0,
            'Changelog',
            'User-facing changelog with breaking changes called out.',
            (GEN * 6n) / 10n,
            'SETTLED',
            {
              delivery_url: 'https://example.com/changelog-v2',
              disputed: true,
              ever_disputed: true,
              dispute_source: 'buyer',
              verdict: 'partial',
              verdict_reason: 'Breaking changes were listed but not explained.',
              confidence: 80,
              seller_percent: 75,
              outcome: 'judged',
              closed_at: now - 6 * day,
              review_text: 'Solid changelog; breaking changes '
                + 'needed more explanation.',
              review_at: now - 6 * day + hour,
              review_reply_text: 'Fair point -- the next one '
                + 'walks through each breaking change.',
              review_reply_at: now - 6 * day + 2 * hour,
            },
          ),
        ],
      }),
      deal({
        deal_id: 6,
        buyer: BUYER_A,
        seller: SELLER_B,
        total_amount_wei: ((GEN * 4n) / 10n).toString(10),
        title: 'API reference for the payments service',
        criteria: 'Every endpoint documented with request and response examples.',
        state: 'PENDING_SELLER_ACCEPT',
        seller_accepted: false,
        accept_deadline: now + 2 * day,
        seller_accept_deadline: now + 2 * day,
        created_at: now - day,
        milestones: [
          milestone(
            0,
            'Reference',
            'Every endpoint documented with request and response examples.',
            (GEN * 4n) / 10n,
            'PENDING',
          ),
        ],
      }),
      deal({
        deal_id: 7,
        buyer: BUYER_B,
        seller: SELLER_A,
        total_amount_wei: (GEN).toString(10),
        title: 'Two-part migration guide',
        criteria: 'Part one covers setup, part two covers the upgrade itself.',
        state: 'PAUSED',
        paused: true,
        paused_at: now - 12 * hour,
        pause_deadline: now + 6 * day + 12 * hour,
        paused_after_milestone_index: 0,
        created_at: now - 5 * day,
        verdict: 'not_delivered',
        seller_percent: 0,
        milestones: [
          milestone(0, 'Setup', 'Setup steps published.', GEN / 2n, 'SETTLED', {
            delivery_url: 'https://example.com/migration-setup',
            disputed: true,
            ever_disputed: true,
            dispute_source: 'buyer',
            verdict: 'not_delivered',
            seller_percent: 0,
            outcome: 'judged',
            closed_at: now - 12 * hour,
          }),
          milestone(1, 'Upgrade', 'Upgrade steps published.', GEN / 2n, 'PENDING'),
        ],
      }),
    ];

    let seq = 0;
    const log = (ts, dealId, milestoneIndex, action, actor, detail) => ({
      seq: seq++,
      ts,
      deal_id: dealId,
      milestone_index: milestoneIndex,
      action,
      actor,
      detail,
    });
    this.activity = [
      log(now - 8 * day, 5, -1, 'deal_created', BUYER_B, 'milestones=1'),
      log(now - 6 * day, 5, 0, 'delivery_judged', BUYER_B, 'seller_percent=75'),
      log(now - 6 * day, 0, -1, 'deal_created', BUYER_A, 'milestones=2'),
      log(now - 5 * day, 0, 0, 'delivery_submitted', SELLER_A, 'https://example.com/wallet-copy-draft'),
      log(now - 5 * day + hour, 0, 0, 'delivery_accepted', BUYER_A, 'seller_percent=100'),
      log(now - 4 * day, 0, 1, 'delivery_submitted', SELLER_A, 'https://example.com/wallet-copy-final'),
      log(now - 4 * day + hour, 0, 1, 'delivery_accepted', BUYER_A, 'seller_percent=100'),
      log(now - 4 * day, 4, -1, 'deal_created', BUYER_A, 'milestones=1'),
      log(now - day, 4, 0, 'delivery_submitted', SELLER_B, 'https://example.com/review-notes'),
      log(now - 6 * hour, 4, 0, 'delivery_disputed', BUYER_A, 'The upgrade path section is missing.'),
      log(now - 2 * day, 3, -1, 'deal_created', BUYER_B, 'milestones=1'),
      log(now - 3 * hour, 3, 0, 'delivery_submitted', SELLER_A, 'https://example.com/market-report'),
      log(now - day, 2, -1, 'deal_created', BUYER_A, 'milestones=1'),
      log(now - 12 * hour, 2, 0, 'delivery_deadline_extended', BUYER_A,
        `extension_seconds=${day} delivery_deadline=${now + 3 * day}`),
      log(now - 2 * day, -1, -1, 'buyer_spending_limits_set', BUYER_B,
        `buyer=${BUYER_B} per_deal_max_wei=${GEN} `
        + `window_max_wei=${GEN * 2n} pending_effective_at=0`),
      log(now - 5 * hour, 1, -1, 'open_deal_created', BUYER_B,
        `milestones=1 amount_wei=${GEN / 2n} `
        + `budget_min_wei=${(GEN * 3n) / 10n} `
        + `budget_max_wei=${GEN / 2n}`),
      log(now - 5 * hour + 60, 1, -1, 'deal_tags_set', BUYER_B,
        'tags=governance,research'),
      log(now - 4 * hour, 1, -1, 'bid_placed', SELLER_A,
        `amount_wei=${(GEN * 42n) / 100n}`),
      log(now - 2 * hour, 1, -1, 'bid_placed', SELLER_B,
        `amount_wei=${(GEN * 38n) / 100n}`),
      log(now - day, 6, -1, 'deal_created', BUYER_A, 'milestones=1'),
      log(now - 5 * day, 7, -1, 'deal_created', BUYER_B, 'milestones=2'),
      log(now - 12 * hour, 7, 0, 'delivery_judged', BUYER_B, 'seller_percent=0'),
      log(now - 12 * hour, 7, 0, 'deal_paused', BUYER_B, ''),
      log(now - 6 * day + hour, 5, 0, 'review_left', BUYER_B,
        'outcome=judged overall_seller_percent=75'),
      log(now - 6 * day + 2 * hour, 5, 0, 'review_replied', SELLER_A,
        'outcome=judged'),
      log(now - 4 * day + 2 * hour, 0, 1, 'review_left', BUYER_A,
        'outcome=accepted overall_seller_percent=100'),
      log(now - 3 * day, -1, -1, 'seller_followed', BUYER_A,
        `seller=${SELLER_A}`),
      log(now - 2 * day, -1, -1, 'seller_followed', BUYER_B,
        `seller=${SELLER_A}`),
      log(now - day, -1, -1, 'seller_unfollowed', BUYER_B,
        `seller=${SELLER_A}`),
      log(now - 12 * hour, -1, -1, 'seller_followed', BUYER_A,
        `seller=${SELLER_B}`),
      log(now - 3 * hour, -1, -1, 'search_saved', SELLER_A,
        `owner=${SELLER_A} `
        + `name_hex=${Buffer.from('Governance research', 'utf8')
          .toString('hex')} `
        + `query_hex=${Buffer.from('governance', 'utf8')
          .toString('hex')} `
        + 'tag=research state=LISTED sort=amount_asc '
        + `min_amount_wei=0 max_amount_wei=${GEN}`),
      log(now - 2 * hour, -1, -1, 'search_saved', SELLER_A,
        `owner=${SELLER_A} `
        + `name_hex=${Buffer.from('Ending soon', 'utf8')
          .toString('hex')} `
        + 'query_hex= tag=none state=LISTED '
        + 'sort=ending_soon min_amount_wei=0 '
        + 'max_amount_wei=0'),
      log(now - hour, -1, -1, 'search_deleted', SELLER_A,
        `owner=${SELLER_A} `
        + `name_hex=${Buffer.from('Ending soon', 'utf8')
          .toString('hex')}`),
      log(now - 6 * hour, -1, -1, 'seller_availability_set', SELLER_B,
        `seller=${SELLER_B} unavailable_until=${now + 3 * day} `
        + `note_hex=${Buffer.from('Away until Monday.', 'utf8')
          .toString('hex')}`),
    ].sort((a, b) => a.seq - b.seq);
  }

  stats() {
    let locked = 0n;
    let released = 0n;
    let paidToSellers = 0n;
    let refundedToBuyers = 0n;
    let settled = 0;
    let open = 0;
    let listed = 0;
    let cancelled = 0;
    let pendingAccept = 0;
    let paused = 0;
    for (const d of this.deals) {
      for (const m of d.milestones) {
        if (['RELEASED', 'SETTLED', 'CANCELLED'].includes(m.state)) {
          const amount = BigInt(m.amount_wei);
          released += amount;
          const percent = BigInt(Math.min(100, Math.max(0, m.seller_percent || 0)));
          const sellerShare = (amount * percent) / 100n;
          paidToSellers += sellerShare;
          refundedToBuyers += amount - sellerShare;
        } else {
          locked += BigInt(m.amount_wei);
        }
      }
      if (d.state === 'RELEASED' || d.state === 'SETTLED') settled += 1;
      else if (d.state !== 'CANCELLED') open += 1;
      if (d.state === 'LISTED') listed += 1;
      if (d.state === 'CANCELLED') cancelled += 1;
      if (d.state === 'PENDING_SELLER_ACCEPT') pendingAccept += 1;
      if (d.state === 'PAUSED') paused += 1;
    }
    return {
      deal_count: this.deals.length,
      total_locked_wei: locked.toString(10),
      total_released_wei: released.toString(10),
      total_paid_to_sellers_wei: paidToSellers.toString(10),
      total_refunded_to_buyers_wei: refundedToBuyers.toString(10),
      total_claimable_wei: '0',
      interface_version: 31,
      settled_count: settled,
      open_count: open,
      listed_count: listed,
      cancelled_count: cancelled,
      pending_seller_accept_count: pendingAccept,
      paused_count: paused,
      min_escrow_amount_wei: '10000000000000000',
      min_milestone_amount_wei: '1000000000000000',
    };
  }

  async fetchSnapshot() {
    // Deep copies: callers must not mutate the demo state.
    return {
      stats: this.stats(),
      deals: JSON.parse(JSON.stringify(this.deals)),
      activity: JSON.parse(JSON.stringify(this.activity)),
      activity_total: this.activity.length,
      // The mock knows its whole log, so its total is a real
      // count, not an inference from the newest entry.
      activity_total_authoritative: true,
      activity_floor: 0,
    };
  }

  // Demo helper behind POST /api/dev/simulate (mock mode only):
  // move one deal to its next plausible state so webhook receivers
  // can be exercised end to end without a chain.
  simulate(dealId) {
    const now = Math.floor(Date.now() / 1000);
    const target =
      dealId === undefined
        ? this.deals.find((d) => ['LISTED', 'OPEN', 'DELIVERED', 'DISPUTED'].includes(d.state))
        : this.deals.find((d) => d.deal_id === dealId);
    if (!target) return null;

    const pushActivity = (milestoneIndex, action, actor, detail) => {
      this.activity.push({
        seq: this.activity.length,
        ts: now,
        deal_id: target.deal_id,
        milestone_index: milestoneIndex,
        action,
        actor,
        detail,
      });
    };
    const active = target.milestones[target.active_milestone_index] || target.milestones[0];

    if (target.state === 'LISTED'
      && target.listing_deadline > 0
      && now > target.listing_deadline) {
      // An expired listing refunds and closes its bid
      // book: every standing bid reads listing_closed
      // stamped with the closure instant (interface 27),
      // like a withdrawal or award; tombstones keep the
      // instant of the exit that already closed them.
      target.bids = (target.bids || []).map((bid) => (
        bid.status === 'active'
          ? { ...bid, status: 'listing_closed', updated_at: now }
          : bid));
      target.active_bid_count = 0;
      target.state = 'CANCELLED';
      active.state = 'CANCELLED';
      active.closed_at = now;
      active.outcome = 'cancelled';
      pushActivity(active.index, 'listing_expired',
        target.buyer, '');
    } else if (target.state === 'LISTED') {
      // A budget-range listing simulates the buyer accepting
      // the lowest standing bid: the milestone rescales to
      // the winning price and the rest of the book closes.
      const standing = (target.bids || [])
        .filter((bid) => bid.status === 'active')
        .sort((a, b) => (BigInt(a.amount_wei) < BigInt(b.amount_wei)
          ? -1 : 1));
      if (target.is_budget_range && standing.length > 0) {
        const winner = standing[0];
        const funded = BigInt(target.budget_max_wei);
        const price = BigInt(winner.amount_wei);
        let running = 0n;
        target.milestones.forEach((m, index) => {
          const amount = index === target.milestones.length - 1
            ? price - running
            : (BigInt(m.amount_wei) * price) / funded;
          running += amount;
          m.amount_wei = amount.toString(10);
          m.original_amount_wei = amount.toString(10);
        });
        target.total_amount_wei = price.toString(10);
        target.amount_wei = price.toString(10);
        // The funded top above the winning price refunds
        // to the buyer at acceptance (interface 27).
        target.budget_excess_refunded_wei =
          (funded - price).toString(10);
        target.bids = target.bids.map((bid) => ({
          ...bid,
          status: bid.seller === winner.seller
            ? 'accepted'
            : (bid.status === 'active' ? 'not_selected' : bid.status),
          // Withdrawn / rejected tombstones keep the
          // updated_at of the exit that closed them
          // (interface 26): awarding the job elsewhere
          // is not an update to a bid already off the
          // table.
          updated_at: bid.seller === winner.seller
            || bid.status === 'active' ? now : bid.updated_at,
        }));
        target.active_bid_count = 0;
        target.seller = winner.seller;
        target.seller_assigned = true;
        target.seller_accepted = true;
        target.state = 'OPEN';
        active.state = 'OPEN';
        active.activated_at = now;
        active.delivery_deadline = now + target.delivery_window;
        target.delivery_deadline = active.delivery_deadline;
        pushActivity(active.index, 'bid_accepted', target.buyer,
          `seller=${winner.seller} amount_wei=${price} `
          + `refund_wei=${funded - price}`);
      } else {
        target.seller = SELLER_B;
        target.seller_assigned = true;
        target.state = 'OPEN';
        active.state = 'OPEN';
        active.activated_at = now;
        active.delivery_deadline = now + target.delivery_window;
        target.delivery_deadline = active.delivery_deadline;
        pushActivity(active.index, 'open_deal_accepted', SELLER_B, '');
      }
    } else if (target.state === 'OPEN') {
      target.state = 'DELIVERED';
      active.state = 'DELIVERED';
      active.delivery_url = 'https://example.com/demo-delivery';
      active.evidence_items = [
        {
          url: active.delivery_url,
          evidence_hash:
            '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          evidence_excerpt: 'Demo delivery ...',
        },
      ];
      active.delivered_at = now;
      active.delivery_version = (active.delivery_version || 0) + 1;
      active.evidence_hash = active.evidence_items[0].evidence_hash;
      active.delivery_history = [
        ...(active.delivery_history || []),
        {
          version: active.delivery_version,
          submitted_at: now,
          round: (active.revision_count || 0) + 1,
          resubmission: false,
          same_evidence: false,
          delivery_url_origin: 'https://example.com',
          delivery_note: active.delivery_note || '',
          evidence_hash: active.evidence_hash,
          evidence_pages: [{
            url_origin: 'https://example.com',
            evidence_hash: active.evidence_hash,
          }],
          delivery_files: [],
        },
      ];
      active.review_deadline = now + target.review_window;
      target.delivery_url = active.delivery_url;
      target.delivered_at = now;
      target.review_deadline = active.review_deadline;
      pushActivity(active.index, 'delivery_submitted', target.seller, active.delivery_url);
    } else if (target.state === 'DELIVERED') {
      target.state = 'RELEASED';
      active.state = 'RELEASED';
      active.verdict = 'delivered';
      active.verdict_reason = 'Accepted by the buyer.';
      active.confidence = 100;
      active.seller_percent = 100;
      active.overall_seller_percent = 100;
      active.closed_at = now;
      target.verdict = 'delivered';
      target.seller_percent = 100;
      target.active_milestone_index = -1;
      pushActivity(active.index, 'delivery_accepted', target.buyer, 'seller_percent=100');
    } else if (target.state === 'DISPUTED') {
      target.state = 'SETTLED';
      active.state = 'SETTLED';
      active.verdict = 'partial';
      active.verdict_reason = 'Most criteria are met; one section is thin.';
      active.confidence = 75;
      active.seller_percent = 75;
      active.overall_seller_percent = 75;
      active.closed_at = now;
      target.verdict = 'partial';
      target.seller_percent = 75;
      target.active_milestone_index = -1;
      pushActivity(active.index, 'delivery_judged', target.buyer, 'seller_percent=75');
    } else {
      return null;
    }
    return JSON.parse(JSON.stringify(target));
  }
}

module.exports = { MockSource };
