// Round 46: saved sellers -- buildFollowing /
// buildFollowerCount offline, following() / isFollowing()
// against the on-chain views, followSeller /
// unfollowSeller planning, and the CLI following / follow /
// unfollow commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildFollowing,
  buildFollowerCount,
  capabilitiesFromStats,
  LIMITS,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { sellerStatsFixture } from './fixtures.mjs';

const BUYER = '0x2222222222222222222222222222222222222222';
const BUYER_B = '0x3333333333333333333333333333333333333333';
const SELLER = '0x1111111111111111111111111111111111111111';
const SELLER_B = '0x4444444444444444444444444444444444444444';
const ZERO = '0x0000000000000000000000000000000000000000';

let seq = 0;
function entry(action, actor, seller, ts = 1_700_000_000) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action, actor, detail: `seller=${seller}`,
  };
}

function bookmarkLog() {
  seq = 0;
  return [
    entry('seller_followed', BUYER, SELLER, 100),
    entry('seller_followed', BUYER, SELLER_B, 200),
    entry('seller_followed', BUYER_B, SELLER, 300),
    entry('seller_unfollowed', BUYER, SELLER, 400),
    entry('seller_followed', BUYER, SELLER, 500),
  ];
}

test('buildFollowing replays newest first, unfollow removes', () => {
  const log = bookmarkLog();
  const page = buildFollowing(log, BUYER);
  assert.equal(page.follower, BUYER);
  assert.equal(page.total, 2);
  assert.deepEqual(page.following, [
    { seller: SELLER, followed_at: 500 },
    { seller: SELLER_B, followed_at: 200 },
  ]);
  const second = buildFollowing(log, BUYER, { offset: 1, limit: 1 });
  assert.equal(second.total, 2);
  assert.deepEqual(second.following, [
    { seller: SELLER_B, followed_at: 200 },
  ]);
  assert.equal(buildFollowerCount(log, SELLER), 2);
  assert.equal(buildFollowerCount(log, SELLER_B), 1);
  assert.equal(buildFollowing([], BUYER).total, 0);
  // Interface 27: a checksum-cased seller spelling is
  // the same identity -- no duplicate follow, no
  // stranded unfollow, rows read lowercase.
  seq = 0;
  const casedSeller = '0xF58cCa1cC3eAa6643D0eCd471fCdC30a014C2623';
  const cased = [
    entry('seller_followed', BUYER, casedSeller, 100),
    entry('seller_followed', BUYER,
      casedSeller.toLowerCase(), 200),
  ];
  assert.deepEqual(buildFollowing(cased, BUYER).following, [
    { seller: casedSeller.toLowerCase(), followed_at: 100 },
  ]);
  assert.equal(buildFollowerCount(cased,
    casedSeller.toLowerCase()), 1);
  cased.push(
    entry('seller_unfollowed', BUYER, casedSeller, 300));
  assert.equal(buildFollowing(cased, BUYER).total, 0);
  // What the contract would refuse is ignored, not repaired.
  seq = 0;
  const poisoned = [
    entry('seller_followed', BUYER, BUYER),
    entry('seller_followed', BUYER, ZERO),
    entry('seller_followed', BUYER, SELLER, 100),
    entry('seller_followed', BUYER, SELLER, 200),
    entry('seller_unfollowed', BUYER, SELLER_B),
  ];
  assert.deepEqual(buildFollowing(poisoned, BUYER).following, [
    { seller: SELLER, followed_at: 100 },
  ]);
  assert.throws(
    () => buildFollowing('nope', BUYER),
    (error) => error.param === 'activity',
  );
  assert.throws(
    () => buildFollowing([], BUYER, { limit: 101 }),
    (error) => error.param === 'limit',
  );
  assert.equal(LIMITS.maxFollowing, 200);
});

test('following() and isFollowing() validate the on-chain shape', async () => {
  const good = buildFollowing(bookmarkLog(), BUYER);
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        if (call.functionName === 'is_following') return payload;
        assert.equal(call.functionName, 'get_following');
        return JSON.stringify(payload);
      },
    },
  });
  const page = await fake(good).following(BUYER);
  assert.equal(page.total, 2);
  assert.equal(page.following[0].seller, SELLER);
  for (const mutate of [
    (p) => { p.following[0].seller = BUYER; },
    (p) => { p.following[1].seller = SELLER; },
    (p) => { p.following[0].seller = ZERO; },
    (p) => { p.total = 201; },
    (p) => { p.total = 0; },
  ]) {
    const broken = structuredClone(good);
    mutate(broken);
    await assert.rejects(
      fake(broken).following(BUYER),
      (error) => error.code === 'read_failed',
    );
  }
  assert.equal(await fake(1n).isFollowing(BUYER, SELLER), true);
  assert.equal(await fake(0n).isFollowing(BUYER, SELLER), false);
  await assert.rejects(
    fake(2n).isFollowing(BUYER, SELLER),
    (error) => error.code === 'read_failed',
  );
  await assert.rejects(
    fake('1').isFollowing(BUYER, SELLER),
    (error) => error.code === 'read_failed',
  );

  // Capability gate: interface 10 carries bookmarks, 9 does not.
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(
    capabilitiesFromStats({ interface_version: 10 })
      .features.sellerFollowing,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 9 })
      .features.sellerFollowing,
    false,
  );
});

test('exportFollowing replays the whole activity log', async () => {
  const log = bookmarkLog();
  const client = new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_activity_page');
        const [offset, limit] = call.args.map(Number);
        return JSON.stringify(
          [...log].reverse().slice(offset, offset + limit),
        );
      },
    },
  });
  const page = await client.exportFollowing(BUYER, { limit: 1 });
  assert.equal(page.total, 2);
  assert.deepEqual(page.following, [
    { seller: SELLER, followed_at: 500 },
  ]);
});

test('sellerStats() accepts follower_count', async () => {
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_seller_stats');
        return JSON.stringify(payload);
      },
    },
  });
  const stats = sellerStatsFixture(SELLER);
  stats.follower_count = 3;
  assert.equal(
    (await fake(stats).sellerStats(SELLER)).follower_count, 3,
  );
  const broken = { ...stats, follower_count: -1 };
  await assert.rejects(
    fake(broken).sellerStats(SELLER),
    (error) => error.code === 'read_failed',
  );
});

test('followSeller and unfollowSeller plan and revalidate', () => {
  const client = new AgentEscrowClient({});
  const plan = client.planWrite('followSeller', { seller: SELLER });
  assert.equal(plan.functionName, 'follow_seller');
  assert.deepEqual(plan.args, [SELLER]);
  assert.equal(plan.valueWei, '0');
  const unplan = client.planWrite('unfollowSeller', { seller: SELLER });
  assert.equal(unplan.functionName, 'unfollow_seller');
  assert.deepEqual(unplan.args, [SELLER]);
  assert.throws(
    () => client.planWrite('followSeller', { seller: ZERO }),
    (error) => error.param === 'seller',
  );
  assert.throws(
    () => client.planWrite('followSeller', { seller: 'nope' }),
    (error) => error.param === 'seller',
  );
  assert.throws(
    () => client.planWrite('followSeller', { seller: SELLER, note: 'x' }),
    (error) => /note/.test(error.message),
  );
  const tampered = { ...plan, args: [ZERO] };
  assert.throws(
    () => client.checkPlan(tampered),
    (error) => error.code === 'bad_plan',
  );
});

test('cli following, follow and unfollow', async () => {
  const clientFactory = async () => ({
    exportFollowing: async (address, options) => buildFollowing(
      bookmarkLog(), address, options,
    ),
  });
  let out = '';
  let err = '';
  const io = {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory,
  };
  assert.equal(await run(['following', '--address', BUYER], io), 0);
  const body = JSON.parse(out);
  assert.equal(body.total, 2);
  assert.equal(body.following[0].seller, SELLER);
  assert.equal(err, '');

  out = ''; err = '';
  assert.equal(await run(['following'], io), 2);
  assert.equal(JSON.parse(err).param, 'address');
  out = ''; err = '';
  assert.equal(
    await run(['following', '--address', BUYER, '--limit', '101'], io),
    2,
  );
  assert.equal(JSON.parse(err).param, 'limit');

  // Writes plan only without --yes.
  out = ''; err = '';
  assert.equal(await run(['follow', '--seller', SELLER], io), 0);
  const planned = JSON.parse(out);
  assert.equal(planned.sent, false);
  assert.equal(planned.plan.functionName, 'follow_seller');
  out = '';
  assert.equal(await run(['unfollow', '--seller', SELLER], io), 0);
  assert.equal(JSON.parse(out).plan.functionName, 'unfollow_seller');
  out = ''; err = '';
  assert.equal(await run(['follow'], io), 2);
  out = ''; err = '';
  assert.equal(await run(['following', '--help'], io), 0);
  assert.match(out, /--address/);
  out = ''; err = '';
  assert.equal(await run(['follow', '--help'], io), 0);
  assert.match(out, /--seller/);
});
