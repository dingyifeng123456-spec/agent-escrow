// Round 53: deal category tags -- normalizeDealTags /
// buildDealTags offline, dealTags read shape,
// setDealTags planning and plan revalidation, the
// interface-17 capability, and the CLI tags / set-tags
// commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildDealTags,
  buildDealTemplate,
  capabilitiesFromStats,
  FEATURE_MIN_INTERFACE_VERSION,
  LIMITS,
  normalizeDealTags,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const BUYER = '0x1111111111111111111111111111111111111111';
const ZERO = '0x0000000000000000000000000000000000000000';
const NOW = 1_800_000_000;

test('normalizeDealTags canonicalizes or refuses', () => {
  assert.deepEqual(
    normalizeDealTags(['Web-Design', ' logo ', 'branding']),
    ['branding', 'logo', 'web-design'],
  );
  assert.deepEqual(normalizeDealTags([]), []);
  for (const tags of [
    'logo',
    ['a'],
    ['web--design'],
    ['-logo'],
    ['logo', 'LOGO'],
    ['a1', 'b2', 'c3', 'd4', 'e5', 'f6'],
    [7],
  ]) {
    assert.throws(
      () => normalizeDealTags(tags),
      (error) => error.code === 'bad_input',
      JSON.stringify(tags),
    );
  }
  assert.equal(LIMITS.maxDealTags, 5);
  assert.equal(LIMITS.maxDealTagChanges, 20);
});

test('buildDealTags derives the set; template carries it', () => {
  const deal = {
    deal_id: 7, state: 'LISTED', buyer: BUYER, seller: ZERO,
    seller_assigned: false, title: 'Logo', criteria: 'Options.',
    total_amount_wei: '1000', delivery_window_seconds: 604800,
    review_window_seconds: 259200, listing_deadline: NOW + 86400,
    created_at: NOW, min_completed: 0, min_weighted_avg: 0,
    min_distinct_buyers: 0,
    min_successful_scored_amount_wei: '0',
    budget_min_wei: '0', budget_max_wei: '0',
    tags: ['research', 'governance', 'bad--tag'],
    milestones: [{
      index: 0, title: 'Logo', criteria: 'Options.',
      amount_wei: '1000', original_amount_wei: '1000',
      partial_released_wei: '0',
    }],
  };
  assert.deepEqual(buildDealTags(deal), {
    deal_id: 7, state: 'LISTED',
    tags: ['governance', 'research'], tag_count: 2,
  });
  assert.deepEqual(buildDealTemplate(deal).tags,
    ['governance', 'research']);
  const legacy = { ...deal, tags: undefined };
  assert.deepEqual(buildDealTags(legacy).tags, []);
});

test('setDealTags planning and plan revalidation', () => {
  const client = new AgentEscrowClient({
    account: { address: BUYER },
  });
  const plan = client.planWrite('setDealTags', {
    dealId: 7, tags: ['Web-Design', 'logo'],
  });
  assert.equal(plan.functionName, 'set_deal_tags');
  assert.deepEqual(plan.args, ['7', '["logo","web-design"]']);
  assert.deepEqual(plan.argTypes, ['bigint', 'string']);
  const clear = client.planWrite('setDealTags', {
    dealId: 7, tags: [],
  });
  assert.deepEqual(clear.args, ['7', '[]']);
  for (const input of [
    { dealId: 7 },
    { dealId: 7, tags: ['bad--tag'] },
    { dealId: 7, tags: ['logo'], bogus: 1 },
    { tags: ['logo'] },
  ]) {
    assert.throws(
      () => client.planWrite('setDealTags', input),
      (error) => error instanceof Error,
      JSON.stringify(input),
    );
  }
  for (const args of [
    ['7', '["web-design","logo"]'],
    ['7', '["bad--tag"]'],
    ['7', 'not json'],
  ]) {
    assert.throws(
      () => client.checkPlan({ ...plan, args }),
      (error) => error.code === 'bad_plan',
      JSON.stringify(args),
    );
  }
});

test('dealTags read shape and capability gate', async () => {
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(FEATURE_MIN_INTERFACE_VERSION.dealTags, 17);
  assert.equal(
    capabilitiesFromStats({ interface_version: 17 })
      .features.dealTags,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 16 })
      .features.dealTags,
    false,
  );
  // Clearing at the spent lifetime cap is interface 23.
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.discoveryExitActions, 23);
  assert.equal(
    capabilitiesFromStats({ interface_version: 23 })
      .features.discoveryExitActions,
    true,
  );
  const view = {
    deal_id: 7, state: 'LISTED',
    tags: ['governance', 'research'], tag_count: 2,
    updated_at: NOW, changes: 1,
  };
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName }) => {
        assert.equal(functionName, 'get_deal_tags');
        return JSON.stringify(view);
      },
    },
  });
  assert.deepEqual(await client.dealTags(7), view);
  const broken = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify({
        ...view, tag_count: 3,
      }),
    },
  });
  await assert.rejects(
    () => broken.dealTags(7),
    (error) => error.code === 'read_failed',
  );
});

test('CLI tags commands plan and read', async () => {
  let out = '';
  let err = '';
  const io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    env: {},
  };
  assert.equal(await run(
    ['set-tags', '--deal-id', '7', '--tags', 'Web-Design,logo',
      '--dry-run'],
    io), 0);
  const planned = JSON.parse(out);
  assert.equal(planned.sent, false);
  assert.equal(planned.plan.method, 'setDealTags');
  assert.deepEqual(planned.plan.args,
    ['7', '["logo","web-design"]']);
  out = '';
  assert.equal(await run(
    ['set-tags', '--deal-id', '7', '--tags', '', '--dry-run'],
    io), 0);
  assert.deepEqual(JSON.parse(out).plan.args, ['7', '[]']);
  out = '';
  assert.equal(await run(
    ['set-tags', '--deal-id', '7', '--tags', 'bad--tag',
      '--dry-run'],
    io), 2);
  assert.match(err, /each tag must be/);
  out = '';
  const code = await run(
    ['tags', '--deal-id', '7'],
    {
      ...io,
      clientFactory: async () => ({
        exportDealTags: async (dealId) => buildDealTags({
          deal_id: Number(dealId), state: 'LISTED',
          tags: ['governance', 'research'],
        }),
      }),
    },
  );
  assert.equal(code, 0);
  const body = JSON.parse(out);
  assert.deepEqual(body.tags, ['governance', 'research']);
  assert.equal(body.tag_count, 2);
});
