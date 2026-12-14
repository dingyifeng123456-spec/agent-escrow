'use strict';

// Round 44: written buyer reviews. One immutable review per
// recorded milestone result plus the seller's one reply,
// served newest first with the recorded outcome and overall
// percent beside the text, derived from the mirrored deals
// with the contract get_seller_reviews semantics.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { buildSellerReviews } = require('../src/reviews');
const {
  normalizeDeal, milestoneResultRecorded, ACTIVITY_ACTIONS,
} = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const OTHER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const GEN = 10n ** 18n;

function reviewedDeal(overrides = {}) {
  return Object.assign({
    deal_id: 3,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: 'Landing page',
    state: 'RELEASED',
    milestones: [{
      index: 0,
      title: 'Final',
      state: 'RELEASED',
      outcome: 'accepted',
      overall_seller_percent: 100,
      amount_wei: (GEN / 2n).toString(),
      original_amount_wei: (GEN / 2n).toString(),
      partial_released_wei: '0',
      closed_at: 1_700_000_000,
      result_recorded: true,
      review_text: 'Clean work, on time.',
      review_at: 1_700_100_000,
      review_reply_text: 'Thank you.',
      review_reply_at: 1_700_200_000,
    }],
  }, overrides);
}

test('reviews derive newest first with the recorded result', () => {
  const older = reviewedDeal({ deal_id: 1 });
  older.milestones[0].review_at = 1_700_050_000;
  older.milestones[0].review_text = 'Earlier review.';
  const page = buildSellerReviews(
    [older, reviewedDeal()], SELLER.toUpperCase(), {},
  );
  assert.equal(page.seller, SELLER);
  assert.equal(page.total, 2);
  assert.deepEqual(
    page.reviews.map((row) => row.review_text),
    ['Clean work, on time.', 'Earlier review.'],
  );
  const row = page.reviews[0];
  assert.equal(row.deal_id, 3);
  assert.equal(row.deal_title, 'Landing page');
  assert.equal(row.milestone_title, 'Final');
  assert.equal(row.buyer, BUYER);
  assert.equal(row.outcome, 'accepted');
  assert.equal(row.overall_seller_percent, 100);
  assert.equal(row.original_amount_wei, (GEN / 2n).toString());
  assert.equal(row.review_reply_text, 'Thank you.');
  const second = buildSellerReviews(
    [older, reviewedDeal()], SELLER, { offset: 1, limit: 1 },
  );
  assert.equal(second.total, 2);
  assert.equal(second.reviews.length, 1);
  assert.equal(second.reviews[0].deal_id, 1);
});

test('reviews only serve recorded results of that seller', () => {
  const unrecorded = reviewedDeal({ deal_id: 4 });
  // An unstarted milestone an abandonment stamped: outcome
  // says abandoned, nothing was recorded, no review is served
  // even if a payload carried text.
  unrecorded.milestones[0] = Object.assign(
    {}, unrecorded.milestones[0],
    {
      state: 'CANCELLED', outcome: 'abandoned',
      result_recorded: false, first_activated_at: 0,
    },
  );
  const unassigned = reviewedDeal({
    deal_id: 5, seller: ZERO, seller_assigned: false,
  });
  const someoneElse = reviewedDeal({ deal_id: 6, seller: OTHER });
  const noText = reviewedDeal({ deal_id: 7 });
  noText.milestones[0].review_text = '';
  const page = buildSellerReviews(
    [unrecorded, unassigned, someoneElse, noText, reviewedDeal()],
    SELLER,
    {},
  );
  assert.equal(page.total, 1);
  assert.equal(page.reviews[0].deal_id, 3);
  assert.equal(buildSellerReviews([], SELLER, {}).total, 0);
});

test('normalize materializes review fields and derives the flag', () => {
  const deal = normalizeDeal(reviewedDeal());
  const milestone = deal.milestones[0];
  assert.equal(milestone.result_recorded, true);
  assert.equal(milestone.review_text, 'Clean work, on time.');
  assert.equal(milestone.review_at, 1_700_100_000);
  assert.equal(milestone.review_reply_text, 'Thank you.');
  assert.equal(milestone.review_reply_at, 1_700_200_000);
  // Legacy payloads without the fields normalize to empty, and
  // the recorded flag derives the contract's way.
  const legacy = reviewedDeal();
  delete legacy.milestones[0].result_recorded;
  delete legacy.milestones[0].review_text;
  delete legacy.milestones[0].review_at;
  delete legacy.milestones[0].review_reply_text;
  delete legacy.milestones[0].review_reply_at;
  const normalized = normalizeDeal(legacy).milestones[0];
  assert.equal(normalized.result_recorded, true);
  assert.equal(normalized.review_text, '');
  assert.equal(normalized.review_at, 0);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'abandoned',
    first_activated_at: 0,
  }), false);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'abandoned',
    first_activated_at: 123,
  }), true);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: 'timeout',
  }), true);
  assert.equal(milestoneResultRecorded({
    state: 'CANCELLED', outcome: '',
  }), false);
  assert.equal(milestoneResultRecorded({
    state: 'OPEN', outcome: '', result_recorded: false,
  }), false);
  assert.ok(ACTIVITY_ACTIONS.includes('review_left'));
  assert.ok(ACTIVITY_ACTIONS.includes('review_replied'));
});

async function startApp(t) {
  const app = await createApp(loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
  }), silent);
  const address = await app.listen();
  t.after(() => app.close());
  return `http://127.0.0.1:${address.port}`;
}

test('reviews route serves the feed and refuses bad input', async (t) => {
  const base = await startApp(t);
  const res = await fetch(`${base}/api/sellers/${SELLER}/reviews`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.seller, SELLER);
  assert.equal(body.total, 2);
  assert.equal(body.limit, 50);
  assert.ok(body.contract);
  assert.ok(body.chain_id);
  // Newest first: the accepted landing page, then the judged
  // changelog with its reply.
  assert.equal(body.reviews[0].outcome, 'accepted');
  assert.equal(body.reviews[0].overall_seller_percent, 100);
  assert.equal(body.reviews[1].outcome, 'judged');
  assert.equal(body.reviews[1].overall_seller_percent, 75);
  assert.ok(body.reviews[1].review_reply_text);
  const paged = await (await fetch(
    `${base}/api/sellers/${SELLER}/reviews?limit=1&offset=1`,
  )).json();
  assert.equal(paged.total, 2);
  assert.equal(paged.reviews.length, 1);
  assert.equal(paged.reviews[0].outcome, 'judged');
  // The limit clamps to the contract view's bound.
  const clamped = await (await fetch(
    `${base}/api/sellers/${SELLER}/reviews?limit=500`,
  )).json();
  assert.equal(clamped.limit, 100);
  // Seller stats count the same reviews.
  const stats = await (await fetch(`${base}/api/sellers/${SELLER}`))
    .json();
  assert.equal(stats.review_count, 2);
  // A seller with no reviews reads an empty feed, not a 404.
  const empty = await (await fetch(
    `${base}/api/sellers/${OTHER}/reviews`,
  )).json();
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.reviews, []);

  const head = await fetch(`${base}/api/sellers/${SELLER}/reviews`, {
    method: 'HEAD',
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const cases = [
    [`/api/sellers/${ZERO}/reviews`, 400, 'address'],
    ['/api/sellers/nope/reviews', 400, 'address'],
    [`/api/sellers/${SELLER}/reviews?limit=0`, 400, 'limit'],
    [`/api/sellers/${SELLER}/reviews?offset=-1`, 400, 'offset'],
    [`/api/sellers/${SELLER}/reviews?cursor=x`, 400, 'cursor'],
  ];
  for (const [path, status, param] of cases) {
    const bad = await fetch(base + path);
    assert.equal(bad.status, status, path);
    assert.equal((await bad.json()).error.param, param, path);
  }
  const wrongMethod = await fetch(
    `${base}/api/sellers/${SELLER}/reviews`, { method: 'POST' },
  );
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow'), /GET/);

  // The activity filter knows the new actions.
  const activity = await (await fetch(
    `${base}/api/activity?action=review_left`,
  )).json();
  assert.equal(activity.activity.length, 2);
  assert.ok(activity.activity.every(
    (entry) => entry.action === 'review_left',
  ));

  // Service info and OpenAPI name the route.
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes(
    'GET /api/sellers/:address/reviews?limit=&offset=',
  ));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/sellers/{address}/reviews'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getSellerReviews');
  assert.ok(openapi.components.schemas.SellerReview);
  assert.ok(openapi.components.schemas.SellerReviews);
  assert.ok(
    openapi.components.schemas.SellerStats.required
      .includes('review_count'),
  );
  assert.ok(
    openapi.components.schemas.Milestone.required
      .includes('review_text'),
  );
});
