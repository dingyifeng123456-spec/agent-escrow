'use strict';

// Round 46: saved sellers. follow_seller / unfollow_seller
// (interface 10) bookmark a seller for repeat hiring; the
// following list and follower_count derive from the indexed
// bookmark activity with the contract get_following
// semantics, newest follow first. A bookmark moves no
// reputation number.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildFollowing, buildFollowerCount, MAX_FOLLOWING,
} = require('../src/following');
const { ACTIVITY_ACTIONS } = require('../src/normalize');
const { validateSnapshot } = require('../src/indexer');
const { matchesSubscription } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const BUYER_B = '0x1111111111111111111111111111111111111111';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const SELLER_B = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const ZERO = '0x0000000000000000000000000000000000000000';

let seq = 0;
function entry(action, actor, seller, ts = 1_700_000_000) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action, actor, detail: `seller=${seller}`,
  };
}

test('following replays newest first and unfollow removes', () => {
  seq = 0;
  const entries = [
    entry('seller_followed', BUYER, SELLER, 100),
    entry('seller_followed', BUYER, SELLER_B, 200),
    entry('seller_followed', BUYER_B, SELLER, 300),
    entry('seller_unfollowed', BUYER, SELLER, 400),
    entry('seller_followed', BUYER, SELLER, 500),
  ];
  const page = buildFollowing(entries, BUYER.toUpperCase(), {});
  assert.equal(page.follower, BUYER);
  assert.equal(page.total, 2);
  // The re-follow is the newest, so it heads the list with
  // its new time.
  assert.deepEqual(page.following, [
    { seller: SELLER, followed_at: 500 },
    { seller: SELLER_B, followed_at: 200 },
  ]);
  const second = buildFollowing(entries, BUYER, { offset: 1, limit: 1 });
  assert.equal(second.total, 2);
  assert.deepEqual(second.following, [
    { seller: SELLER_B, followed_at: 200 },
  ]);
  assert.equal(buildFollowerCount(entries, SELLER), 2);
  assert.equal(buildFollowerCount(entries, SELLER_B), 1);
  assert.equal(buildFollowerCount(entries, OTHER), 0);
  assert.equal(buildFollowing([], BUYER, {}).total, 0);
  // Interface 27: a checksum-cased seller spelling is
  // the same identity -- it cannot duplicate the follow
  // or strand the unfollow, and the row reads lowercase.
  seq = 0;
  const cased = [
    entry('seller_followed', BUYER, '0xF58cCa1cC3eAa6643D0eCd471fCdC30a014C2623', 100),
    entry('seller_followed', BUYER, SELLER, 200),
  ];
  assert.deepEqual(buildFollowing(cased, BUYER, {}).following, [
    { seller: SELLER, followed_at: 100 },
  ]);
  assert.equal(buildFollowerCount(cased, '0xF58cCa1cC3eAa6643D0eCd471fCdC30a014C2623'), 1);
  seq = 2;
  cased.push(entry('seller_unfollowed', BUYER, '0xF58cCa1cC3eAa6643D0eCd471fCdC30a014C2623', 300));
  assert.equal(buildFollowing(cased, BUYER, {}).total, 0);
});

test('following ignores what the contract would refuse', () => {
  seq = 0;
  const entries = [
    entry('seller_followed', BUYER, BUYER), // self
    entry('seller_followed', BUYER, ZERO), // zero seller
    entry('seller_followed', ZERO, SELLER), // zero follower
    entry('seller_followed', BUYER, SELLER, 100),
    entry('seller_followed', BUYER, SELLER, 200), // duplicate
    entry('seller_unfollowed', BUYER, SELLER_B), // not followed
    {
      seq: seq++, ts: 300, deal_id: -1, milestone_index: -1,
      action: 'seller_followed', actor: BUYER, detail: 'seller=nope',
    },
    entry('deal_created', BUYER, SELLER_B), // other action
  ];
  const page = buildFollowing(entries, BUYER, {});
  assert.deepEqual(page.following, [
    { seller: SELLER, followed_at: 100 },
  ]);
  // The 200 cap holds in derivation too.
  seq = 0;
  const many = [];
  for (let i = 0; i < MAX_FOLLOWING + 5; i++) {
    many.push(entry(
      'seller_followed', BUYER,
      `0x${(0x1000 + i).toString(16).padStart(40, '0')}`,
    ));
  }
  assert.equal(buildFollowing(many, BUYER, {}).total, MAX_FOLLOWING);
  assert.ok(ACTIVITY_ACTIONS.includes('seller_followed'));
  assert.ok(ACTIVITY_ACTIONS.includes('seller_unfollowed'));
});

test('deal-less bookmark entries index instead of tombstoning', () => {
  const snapshot = {
    deals: [],
    stats: { deal_count: 0 },
    activity: [{
      seq: 0, ts: 100, deal_id: -1, milestone_index: -1,
      action: 'seller_followed', actor: BUYER,
      detail: `seller=${SELLER}`,
    }],
    activity_total: 1,
  };
  const { activity, skipped } = validateSnapshot(snapshot, {});
  assert.equal(activity.length, 1);
  assert.equal(skipped.activity.length, 0);
});

test('address-filtered webhooks match both bookmark parties', () => {
  const data = {
    activity: {
      action: 'seller_followed', actor: BUYER,
      detail: `seller=${SELLER}`,
    },
  };
  const sub = (address) => ({ events: ['activity'], address });
  assert.equal(
    matchesSubscription(sub(SELLER), 'activity', null, null, data),
    true,
  );
  assert.equal(
    matchesSubscription(sub(BUYER), 'activity', null, null, data),
    true,
  );
  assert.equal(
    matchesSubscription(sub(OTHER), 'activity', null, null, data),
    false,
  );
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

test('following route serves the list and refuses bad input', async (t) => {
  const base = await startApp(t);
  const res = await fetch(`${base}/api/users/${BUYER}/following`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.follower, BUYER);
  assert.equal(body.total, 2);
  assert.equal(body.limit, 50);
  assert.ok(body.contract);
  assert.ok(body.chain_id);
  // Mock: BUYER saved SELLER, then SELLER_B -- newest first.
  assert.equal(body.following[0].seller, SELLER_B);
  assert.equal(body.following[1].seller, SELLER);
  assert.ok(body.following[0].followed_at
    > body.following[1].followed_at);
  const paged = await (await fetch(
    `${base}/api/users/${BUYER}/following?limit=1&offset=1`,
  )).json();
  assert.equal(paged.total, 2);
  assert.equal(paged.following[0].seller, SELLER);
  const clamped = await (await fetch(
    `${base}/api/users/${BUYER}/following?limit=500`,
  )).json();
  assert.equal(clamped.limit, 100);
  // Seller stats count the standing bookmarks: BUYER_B
  // followed SELLER in the mock and then unfollowed, so
  // only BUYER's bookmark stands.
  const stats = await (await fetch(`${base}/api/sellers/${SELLER}`))
    .json();
  assert.equal(stats.follower_count, 1);
  const empty = await (await fetch(
    `${base}/api/users/${OTHER}/following`,
  )).json();
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.following, []);

  const head = await fetch(`${base}/api/users/${BUYER}/following`, {
    method: 'HEAD',
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const cases = [
    [`/api/users/${ZERO}/following`, 400, 'address'],
    ['/api/users/nope/following', 400, 'address'],
    [`/api/users/${BUYER}/following?limit=0`, 400, 'limit'],
    [`/api/users/${BUYER}/following?offset=-1`, 400, 'offset'],
    [`/api/users/${BUYER}/following?cursor=x`, 400, 'cursor'],
  ];
  for (const [path, status, param] of cases) {
    const bad = await fetch(base + path);
    assert.equal(bad.status, status, path);
    assert.equal((await bad.json()).error.param, param, path);
  }
  const wrongMethod = await fetch(
    `${base}/api/users/${BUYER}/following`, { method: 'POST' },
  );
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow'), /GET/);

  // The activity filter knows the new actions, and the
  // deal-less filter reaches them.
  const activity = await (await fetch(
    `${base}/api/activity?action=seller_followed`,
  )).json();
  assert.equal(activity.activity.length, 3);
  const dealLess = await (await fetch(
    `${base}/api/activity?deal_id=-1`,
  )).json();
  assert.equal(dealLess.activity.length, 9);
  assert.ok(dealLess.activity.every((e) => e.deal_id === -1));

  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes(
    'GET /api/users/:address/following?limit=&offset=',
  ));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/users/{address}/following'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getUserFollowing');
  assert.ok(openapi.components.schemas.FollowedSeller);
  assert.ok(openapi.components.schemas.Following);
  assert.ok(
    openapi.components.schemas.SellerStats.required
      .includes('follower_count'),
  );
});
