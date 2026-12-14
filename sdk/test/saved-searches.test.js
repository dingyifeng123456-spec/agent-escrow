// Round 54: saved searches -- normalizeSavedSearch /
// buildSavedSearches offline, savedSearches read shape,
// saveSearch / deleteSavedSearch planning and plan
// revalidation, the interface-18 capability, and the CLI
// saved-searches / save-search / delete-search commands.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildSavedSearches,
  capabilitiesFromStats,
  FEATURE_MIN_INTERFACE_VERSION,
  LIMITS,
  normalizeSavedSearch,
  savedSearchApiPath,
  SUPPORTED_INTERFACE_VERSION,
} from '../src/index.js';
import { run } from '../src/cli.js';

const OWNER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const GEN = '1000000000000000000';

function hex(text) {
  return Buffer.from(text, 'utf8').toString('hex');
}

let seq = 0;
function saved(ts, fields = {}, actor = OWNER) {
  const f = {
    name: 'Logo work', query: 'logo', tag: 'web-design',
    state: 'LISTED', sort: 'amount_desc',
    min: '0', max: GEN, ...fields,
  };
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'search_saved', actor,
    detail: `owner=${actor} name_hex=${hex(f.name)} `
      + `query_hex=${hex(f.query)} tag=${f.tag || 'none'} `
      + `state=${f.state || 'any'} sort=${f.sort} `
      + `min_amount_wei=${f.min} max_amount_wei=${f.max}`,
  };
}
function deleted(ts, name, actor = OWNER) {
  return {
    seq: seq++, ts, deal_id: -1, milestone_index: -1,
    action: 'search_deleted', actor,
    detail: `owner=${actor} name_hex=${hex(name)}`,
  };
}

test('normalizeSavedSearch canonicalizes or refuses', () => {
  assert.deepEqual(normalizeSavedSearch({
    name: ' Logo work ', query: ' logo  design ',
    tag: 'Web-Design', state: 'listed',
    sort: 'AMOUNT_DESC', maxAmountGen: '5',
  }), {
    name: 'Logo work', query: 'logo design',
    tag: 'web-design', state: 'LISTED',
    sort: 'amount_desc', min_amount_wei: '0',
    max_amount_wei: '5000000000000000000',
  });
  assert.equal(
    normalizeSavedSearch({ name: 'N', state: 'ALL', tag: 'logo' })
      .state,
    '',
  );
  // Interface 30: a decomposed spelling is the composed
  // search identity.
  assert.deepEqual(normalizeSavedSearch({
    name: 'cafe\u0301 jobs', query: 'cafe\u0301',
  }), {
    name: 'caf\u00e9 jobs', query: 'caf\u00e9', tag: '',
    state: '', sort: 'newest', min_amount_wei: '0',
    max_amount_wei: '0',
  });
  for (const input of [
    { query: 'logo' },
    { name: '', query: 'logo' },
    { name: 'x'.repeat(41), query: 'logo' },
    { name: 'two\nlines', query: 'logo' },
    { name: 'N', query: 'q'.repeat(201) },
    { name: 'N', tag: 'web--design' },
    { name: 'N', state: 'PENDING' },
    { name: 'N', sort: 'cheapest', query: 'logo' },
    { name: 'N', minAmountWei: '9', maxAmountWei: '4' },
    { name: 'N', sort: 'oldest' },
    { name: 'N', query: 'logo', minAmountWei: '1',
      minAmountGen: '1' },
    { name: 'N', query: 'logo', bogus: 1 },
  ]) {
    assert.throws(
      () => normalizeSavedSearch(input),
      (error) => error instanceof Error,
      JSON.stringify(input),
    );
  }
  assert.equal(LIMITS.maxSavedSearches, 20);
  assert.equal(LIMITS.maxSavedSearchChanges, 60);
  assert.equal(savedSearchApiPath({
    query: 'logo design', tag: 'web-design',
    state: 'LISTED', sort: 'amount_desc',
    min_amount_wei: '5', max_amount_wei: GEN,
  }), '/api/deals?q=logo+design&tag=web-design&state=LISTED'
    + `&min_amount_wei=5&max_amount_wei=${GEN}&sort=amount_desc`);
});

test('buildSavedSearches replays the standing set', () => {
  seq = 0;
  const entries = [
    saved(1000),
    saved(2000, {
      name: 'Data jobs', query: '', tag: 'data-entry',
      state: '', sort: 'newest', min: GEN, max: '0',
    }),
    saved(3000, {
      name: 'logo WORK', query: 'branding', tag: '',
      state: '', sort: 'oldest', min: '0', max: '0',
    }),
    deleted(4000, 'DATA jobs'),
    // Refused on-chain, ignored here: identical repeat,
    // duplicate criteria, another owner's save, a delete
    // of a search that does not stand.
    saved(5000, {
      name: 'logo WORK', query: 'branding', tag: '',
      state: '', sort: 'oldest', min: '0', max: '0',
    }),
    saved(5100, {
      name: 'Copy', query: 'BRANDING', tag: '', state: '',
      sort: 'oldest', min: '0', max: '0',
    }),
    saved(5200, { name: 'Theirs', query: 'theirs' }, OTHER),
    deleted(5300, 'Never stood'),
  ];
  const page = buildSavedSearches(entries, OWNER);
  assert.equal(page.total, 1);
  assert.deepEqual(page.searches[0], {
    name: 'logo WORK', query: 'branding', tag: '',
    state: '', sort: 'oldest', min_amount_wei: '0',
    max_amount_wei: '0', created_at: 1000, updated_at: 3000,
    api_path: '/api/deals?q=branding&sort=oldest',
  });
  assert.deepEqual(
    buildSavedSearches([], OTHER),
    { owner: OTHER, total: 0, offset: 0, limit: 50,
      searches: [] },
  );
  // Deleting is exempt from the rolling change cap
  // (interface 23): 60 changes stand, a further save is
  // refused, but deletes land and re-saving stays barred.
  seq = 0;
  const churn = [];
  for (let i = 0; i < 20; i += 1) {
    churn.push(saved(1000 + i, {
      name: `Search ${i}`, query: `topic-${i}`, tag: '',
      state: '', sort: 'newest', min: '0', max: '0',
    }));
  }
  for (let i = 0; i < 40; i += 1) {
    churn.push(saved(2000 + i, {
      name: 'Search 0', query: `revision-${i}`, tag: '',
      state: '', sort: 'newest', min: '0', max: '0',
    }));
  }
  churn.push(saved(2100, {
    name: 'Search 0', query: 'one-too-many', tag: '',
    state: '', sort: 'newest', min: '0', max: '0',
  }));
  churn.push(deleted(2101, 'Search 0'));
  churn.push(saved(2102, {
    name: 'Search 0', query: 'back-again', tag: '',
    state: '', sort: 'newest', min: '0', max: '0',
  }));
  churn.push(deleted(2103, 'Search 1'));
  const exited = buildSavedSearches(churn, OWNER);
  assert.equal(exited.total, 18);
  assert.ok(!exited.searches.some(
    (row) => row.name === 'Search 0' || row.name === 'Search 1'));
});

test('saveSearch planning and plan revalidation', () => {
  const client = new AgentEscrowClient({
    account: { address: OWNER },
  });
  const plan = client.planWrite('saveSearch', {
    name: 'Logo work', query: 'logo', tag: 'Web-Design',
    state: 'listed', sort: 'amount_desc', maxAmountGen: '5',
  });
  assert.equal(plan.functionName, 'save_search');
  assert.deepEqual(plan.args, [
    'Logo work', 'logo', 'web-design', 'LISTED',
    'amount_desc', '0', '5000000000000000000',
  ]);
  assert.deepEqual(plan.argTypes, [
    'string', 'string', 'string', 'string', 'string',
    'bigint', 'bigint',
  ]);
  const del = client.planWrite('deleteSavedSearch', {
    name: 'Logo work',
  });
  assert.equal(del.functionName, 'delete_saved_search');
  assert.deepEqual(del.args, ['Logo work']);
  for (const args of [
    ['Logo work', 'logo', 'Web-Design', 'LISTED',
      'amount_desc', '0', '5000000000000000000'],
    ['Logo work', 'logo', 'web-design', 'PENDING',
      'amount_desc', '0', '5'],
    ['Logo work', '', '', '', 'newest', '0', '0'],
    ['Logo work', 'logo', 'web-design', 'LISTED',
      'amount_desc', '9', '4'],
  ]) {
    assert.throws(
      () => client.checkPlan({ ...plan, args }),
      (error) => error.code === 'bad_plan',
      JSON.stringify(args),
    );
  }
  assert.throws(
    () => client.checkPlan({ ...del, args: [' Logo work '] }),
    (error) => error.code === 'bad_plan',
  );
});

test('savedSearches read shape and capability gate', async () => {
  assert.equal(SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(FEATURE_MIN_INTERFACE_VERSION.savedSearches, 18);
  assert.equal(
    capabilitiesFromStats({ interface_version: 18 })
      .features.savedSearches,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 17 })
      .features.savedSearches,
    false,
  );
  assert.equal(
    FEATURE_MIN_INTERFACE_VERSION.discoveryExitActions, 23);
  assert.equal(
    capabilitiesFromStats({ interface_version: 23 })
      .features.discoveryExitActions,
    true,
  );
  const view = {
    owner: OWNER, total: 1, offset: 0, limit: 50,
    searches: [{
      name: 'Logo work', query: 'logo', tag: 'web-design',
      state: 'LISTED', sort: 'amount_desc',
      min_amount_wei: '0', max_amount_wei: GEN,
      created_at: 1000, updated_at: 2000,
    }],
  };
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName, args }) => {
        assert.equal(functionName, 'get_saved_searches');
        assert.deepEqual(args, [OWNER, 0n, 50n]);
        return JSON.stringify(view);
      },
    },
  });
  assert.deepEqual(await client.savedSearches(OWNER), view);
  const broken = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify({
        ...view,
        searches: [{ ...view.searches[0], tag: 'Web-Design' }],
      }),
    },
  });
  await assert.rejects(
    () => broken.savedSearches(OWNER),
    (error) => error.code === 'read_failed',
  );
});

test('CLI saved-search commands plan and read', async () => {
  let out = '';
  let err = '';
  const io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    env: {},
  };
  assert.equal(await run(
    ['save-search', '--name', 'Logo work', '--query', 'logo',
      '--tag', 'web-design', '--state', 'LISTED',
      '--sort', 'amount_desc', '--max-gen', '5', '--dry-run'],
    io), 0);
  const planned = JSON.parse(out);
  assert.equal(planned.sent, false);
  assert.equal(planned.plan.method, 'saveSearch');
  assert.deepEqual(planned.plan.args, [
    'Logo work', 'logo', 'web-design', 'LISTED',
    'amount_desc', '0', '5000000000000000000',
  ]);
  out = '';
  assert.equal(await run(
    ['delete-search', '--name', 'Logo work', '--dry-run'], io), 0);
  assert.deepEqual(JSON.parse(out).plan.args, ['Logo work']);
  out = '';
  assert.equal(await run(
    ['save-search', '--name', 'Empty', '--dry-run'], io), 2);
  assert.match(err, /at least one criterion/);
  out = '';
  seq = 0;
  const code = await run(
    ['saved-searches', '--address', OWNER],
    {
      ...io,
      clientFactory: async () => ({
        exportSavedSearches: async (address) => (
          buildSavedSearches([saved(1000)], address)),
      }),
    },
  );
  assert.equal(code, 0);
  const body = JSON.parse(out);
  assert.equal(body.total, 1);
  assert.equal(body.searches[0].name, 'Logo work');
  assert.match(body.searches[0].api_path, /^\/api\/deals\?/);
});
