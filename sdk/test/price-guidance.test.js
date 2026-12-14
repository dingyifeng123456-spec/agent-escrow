// Round 55: price guidance -- normalizePriceGuidanceTag /
// buildPriceGuidance offline, priceGuidance read shape,
// the interface-19 capability (successful-completion
// sample from interface 21, per-seller cap and the
// balancedDiscoveryReads capability from interface
// 23), and the CLI price-guidance
// command.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildPriceGuidance,
  capabilitiesFromStats,
  FEATURE_MIN_INTERFACE_VERSION,
  LIMITS,
  normalizePriceGuidanceTag,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYERS = [1, 3, 4].map((n) => `0x${String(n).repeat(40)}`);
const SELLERS = [2, 5].map((n) => `0x${String(n).repeat(40)}`);
const UNIT = 10n ** 14n;

function deal(id, fields = {}) {
  return {
    deal_id: id,
    buyer: BUYERS[0],
    seller: SELLERS[0],
    state: 'RELEASED',
    total_amount_wei: (100n * UNIT).toString(),
    tags: ['logo'],
    milestones: [{
      index: 0, title: 'Work',
      amount_wei: (100n * UNIT).toString(),
      state: 'RELEASED', outcome: 'accepted',
      overall_seller_percent: 100,
    }],
    ...fields,
  };
}

test('buildPriceGuidance reads successful deals only', () => {
  const deals = [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
    buyer: BUYERS[i % 3],
    seller: SELLERS[i % 2],
    total_amount_wei: (BigInt(amount) * UNIT).toString(),
  }));
  deals.push(deal(5, {
    total_amount_wei: (900n * UNIT).toString(),
    tags: ['data-entry'],
  }));
  deals.push(deal(6, {
    state: 'CANCELLED',
    total_amount_wei: (800n * UNIT).toString(),
  }));
  deals.push(deal(7, {
    state: 'LISTED',
    total_amount_wei: (700n * UNIT).toString(),
  }));
  const view = buildPriceGuidance(deals, ' Logo ');
  assert.equal(view.tag, 'logo');
  assert.equal(view.scanned_deals, 8);
  assert.equal(view.scan_limit, LIMITS.priceGuidanceScanLimit);
  assert.equal(view.sample_count, 5);
  assert.equal(view.distinct_buyers, 3);
  assert.equal(view.median_amount_wei, (300n * UNIT).toString());
  assert.equal(view.enough_data, true);
  assert.equal(view.suggested_amount_wei,
    (300n * UNIT).toString());
  assert.equal(view.suggested_min_wei, (200n * UNIT).toString());
  assert.equal(view.suggested_max_wei, (400n * UNIT).toString());
  // Whole board: the per-seller cap (interface 23)
  // keeps SELLERS[0]'s newest three (900, 500, 300)
  // plus SELLERS[1]'s two; the oldest 100 drops out.
  assert.equal(buildPriceGuidance(deals).sample_count, 5);
  assert.equal(buildPriceGuidance(deals).median_amount_wei,
    (400n * UNIT).toString());
  assert.equal(buildPriceGuidance(deals).max_amount_wei,
    (900n * UNIT).toString());
  assert.equal(LIMITS.priceGuidanceMaxPerSeller, 3);
});

test('thin or wash samples suggest nothing', () => {
  // Merely SETTLED is not a successful completion
  // (interface 21): judged-zero, the 50/50 fallback, a
  // low settlement, an abandoned remainder, a missing
  // outcome and one failed milestone in a deal all stay
  // out; a settlement at exactly half enters.
  const failed = [
    ['judged', 0], ['fallback', 50], ['settlement', 25],
    ['abandoned', 75], ['', 100],
  ].map(([outcome, overall], i) => deal(20 + i, {
    state: 'SETTLED',
    milestones: [{
      index: 0, state: 'SETTLED', outcome,
      overall_seller_percent: overall,
    }],
  }));
  failed.push(deal(30, {
    state: 'SETTLED',
    milestones: [
      { index: 0, state: 'RELEASED', outcome: 'accepted',
        overall_seller_percent: 100 },
      { index: 1, state: 'SETTLED', outcome: 'judged',
        overall_seller_percent: 0 },
    ],
  }));
  failed.push(deal(31, { state: 'SETTLED', milestones: [] }));
  assert.equal(buildPriceGuidance(failed, 'logo')
    .sample_count, 0);
  assert.equal(buildPriceGuidance([deal(32, {
    state: 'SETTLED',
    milestones: [{
      index: 0, state: 'SETTLED', outcome: 'settlement',
      overall_seller_percent: 50,
    }],
  })], 'logo').sample_count, 1);
  const wash = [100, 200, 300, 400, 500, 600].map(
    (amount, i) => deal(i, {
      total_amount_wei: (BigInt(amount) * UNIT).toString(),
    }),
  );
  const view = buildPriceGuidance(wash, 'logo');
  assert.equal(view.sample_count, 3);
  assert.equal(view.min_amount_wei, (400n * UNIT).toString());
  assert.equal(view.enough_data, false);
  assert.equal(view.suggested_amount_wei, '0');
  assert.equal(normalizePriceGuidanceTag(' Logo '), 'logo');
  assert.equal(normalizePriceGuidanceTag(), '');
  assert.equal(normalizePriceGuidanceTag('  '), '');
  for (const bad of ['a', 'web design', '-logo', 7]) {
    assert.throws(
      () => normalizePriceGuidanceTag(bad),
      (error) => error.code === 'bad_input'
        && error.param === 'tag',
    );
  }
  assert.throws(
    () => buildPriceGuidance('nope'),
    (error) => error.code === 'bad_input',
  );
  // Five completions, three buyers, one seller: the
  // per-seller cap keeps the newest three, so one
  // seller fronted by several buyer addresses cannot
  // reach a suggestion alone.
  const fronted = buildPriceGuidance(
    [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
      buyer: BUYERS[i % 3],
      total_amount_wei: (BigInt(amount) * UNIT).toString(),
    })), 'logo');
  assert.equal(fronted.sample_count, 3);
  assert.equal(fronted.distinct_buyers, 3);
  assert.equal(fronted.distinct_sellers, 1);
  assert.equal(fronted.min_amount_wei, (300n * UNIT).toString());
  assert.equal(fronted.enough_data, false);
});

test('priceGuidance read shape and capability gate', async () => {
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(FEATURE_MIN_INTERFACE_VERSION.priceGuidance, 19);
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.successfulCompletionHistory,
    21);
  assert.equal(
    capabilitiesFromStats({ interface_version: 21 })
      .features.successfulCompletionHistory,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 20 })
      .features.successfulCompletionHistory,
    false,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 19 })
      .features.priceGuidance,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 18 })
      .features.priceGuidance,
    false,
  );
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.balancedDiscoveryReads, 23);
  assert.equal(
    capabilitiesFromStats({ interface_version: 22 })
      .features.balancedDiscoveryReads,
    false,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 23 })
      .features.balancedDiscoveryReads,
    true,
  );
  const view = buildPriceGuidance(
    [100, 200, 300, 400, 500].map((amount, i) => deal(i, {
      buyer: BUYERS[i % 3],
      seller: SELLERS[i % 2],
      total_amount_wei: (BigInt(amount) * UNIT).toString(),
    })),
    'logo',
  );
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName, args }) => {
        assert.equal(functionName, 'get_price_guidance');
        assert.deepEqual(args, ['logo']);
        return JSON.stringify(view);
      },
    },
  });
  assert.deepEqual(await client.priceGuidance(' Logo '), view);
  const broken = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify({
        ...view, suggested_amount_wei: '1',
      }),
    },
  });
  await assert.rejects(
    () => broken.priceGuidance('logo'),
    (error) => error.code === 'read_failed',
  );
});

test('CLI price-guidance help and tag validation', async () => {
  let out = '';
  let err = '';
  const io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    env: {},
  };
  assert.equal(await run(['price-guidance', '--help'], io), 0);
  assert.match(out, /agent-escrow price-guidance \[--tag TAG\]/);
  out = '';
  assert.equal(await run(
    ['price-guidance', '--tag', 'web design'], io), 2);
  assert.match(err, /2-24 characters/);
});
