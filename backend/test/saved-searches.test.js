'use strict';

// Round 54: saved searches. One address's named board
// filters (save_search, interface 18) replay from the
// indexed activity, /api/users/:address/saved-searches
// serves them newest-updated first with the ready-made
// discovery path that runs each one.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const {
  buildSavedSearches, savedSearchApiPath,
} = require('../src/saved-searches');
const { ACTIVITY_ACTIONS } = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const OWNER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
// The mock board's SELLER_A, who saved a search there.
const MOCK_OWNER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const GEN = (10n ** 18n).toString();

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

test('replay keeps the standing set, newest-updated first', () => {
  seq = 0;
  const entries = [
    saved(1000),
    saved(2000, {
      name: 'Data jobs', query: '', tag: 'data-entry',
      state: '', sort: 'newest', min: GEN, max: '0',
    }),
    // Revise the first under its name in another case:
    // created_at stands, the row moves to the front.
    saved(3000, {
      name: 'logo WORK', query: 'branding', tag: '',
      state: '', sort: 'oldest', min: '0', max: '0',
    }),
    deleted(4000, 'DATA jobs'),
  ];
  const page = buildSavedSearches(entries, OWNER);
  assert.equal(page.owner, OWNER);
  assert.equal(page.total, 1);
  assert.deepEqual(page.searches[0], {
    name: 'logo WORK', query: 'branding', tag: '',
    state: '', sort: 'oldest', min_amount_wei: '0',
    max_amount_wei: '0', created_at: 1000, updated_at: 3000,
    api_path: '/api/deals?q=branding&sort=oldest',
  });
  // Paging slices without shrinking total.
  const paged = buildSavedSearches(
    [saved(1000), saved(2000, { name: 'Two', query: 'two' })],
    OWNER, { offset: 1, limit: 1 },
  );
  assert.equal(paged.total, 2);
  assert.equal(paged.searches[0].name, 'Logo work');
  assert.equal(
    savedSearchApiPath({
      query: 'logo design', tag: 'web-design',
      state: 'LISTED', sort: 'amount_desc',
      min_amount_wei: '5', max_amount_wei: GEN,
    }),
    '/api/deals?q=logo+design&tag=web-design&state=LISTED'
      + `&min_amount_wei=5&max_amount_wei=${GEN}`
      + '&sort=amount_desc',
  );
  assert.ok(ACTIVITY_ACTIONS.includes('search_saved'));
  assert.ok(ACTIVITY_ACTIONS.includes('search_deleted'));
});

test('replay ignores what the contract would have refused', () => {
  seq = 0;
  const entries = [
    saved(1000),
    saved(1100), // identical repeat
    saved(1200, { name: 'Copy', query: 'LOGO' }), // dup criteria
    saved(1300, { name: 'Bad tag', tag: 'web--design' }),
    saved(1400, { name: 'Bad state', state: 'PENDING' }),
    saved(1500, { name: 'Bad sort', sort: 'cheapest' }),
    saved(1600, { name: 'Inverted', min: '9', max: '4' }),
    saved(1700, {
      name: 'Empty', query: '', tag: '', state: '',
      sort: 'oldest', min: '0', max: '0',
    }),
    saved(1800, { name: 'x'.repeat(41), query: 'long' }),
    saved(1900, { name: 'Leading zero', query: 'lz', min: '01' }),
    // Another owner's save never lands in this list, and a
    // detail naming someone else is not the actor's either.
    saved(2000, { name: 'Theirs', query: 'theirs' }, OTHER),
    { ...saved(2100, { name: 'Forged', query: 'forged' }),
      detail: saved(2100, { name: 'Forged', query: 'forged' },
        OTHER).detail },
    deleted(2200, 'Never stood'),
    deleted(2300, 'Logo work', OTHER),
  ];
  const page = buildSavedSearches(entries, OWNER);
  assert.equal(page.total, 1);
  assert.equal(page.searches[0].name, 'Logo work');
  assert.equal(page.searches[0].updated_at, 1000);
  // The 20 cap: a 21st distinct search does not stand, a
  // revision of a standing one still lands.
  seq = 0;
  const many = [];
  for (let i = 0; i < 21; i += 1) {
    many.push(saved(1000 + i, {
      name: `Search ${i}`, query: `topic-${i}`, tag: '',
      state: '', sort: 'newest', min: '0', max: '0',
    }));
  }
  many.push(saved(2000, {
    name: 'Search 0', query: 'revised', tag: '', state: '',
    sort: 'newest', min: '0', max: '0',
  }));
  const capped = buildSavedSearches(many, OWNER);
  assert.equal(capped.total, 20);
  assert.equal(capped.searches[0].query, 'revised');
  // Deleting is exempt from the rolling change cap
  // (interface 23): 60 changes stand, a further save is
  // refused, but deletes land -- each still recording
  // its instant, so re-saving stays barred.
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

test('saved-searches route over the mock board', async (t) => {
  const base = await startApp(t);
  const res = await fetch(
    `${base}/api/users/${MOCK_OWNER}/saved-searches`,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  // Two saved on the mock board, one deleted again.
  assert.equal(body.owner, MOCK_OWNER);
  assert.equal(body.total, 1);
  const row = body.searches[0];
  assert.equal(row.name, 'Governance research');
  assert.equal(row.query, 'governance');
  assert.equal(row.tag, 'research');
  assert.equal(row.state, 'LISTED');
  assert.equal(row.sort, 'amount_asc');
  assert.equal(row.max_amount_wei, GEN);
  assert.equal(
    row.api_path,
    '/api/deals?q=governance&tag=research&state=LISTED'
      + `&max_amount_wei=${GEN}&sort=amount_asc`,
  );
  // The ready-made path actually runs the search.
  const ran = await (await fetch(base + row.api_path)).json();
  assert.ok(ran.deals.some((d) => d.deal_id === 1));
  // An address with none reads as an empty list.
  const empty = await (await fetch(
    `${base}/api/users/${OTHER}/saved-searches`,
  )).json();
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.searches, []);

  const cases = [
    [`/api/users/${ZERO}/saved-searches`, 400, 'address'],
    ['/api/users/nope/saved-searches', 400, 'address'],
    [`/api/users/${MOCK_OWNER}/saved-searches?limit=0`,
      400, 'limit'],
    [`/api/users/${MOCK_OWNER}/saved-searches?bogus=1`,
      400, 'bogus'],
  ];
  for (const [path, status, param] of cases) {
    const bad = await fetch(base + path);
    assert.equal(bad.status, status, path);
    assert.equal((await bad.json()).error.param, param, path);
  }
  const wrongMethod = await fetch(
    `${base}/api/users/${MOCK_OWNER}/saved-searches`,
    { method: 'POST' },
  );
  assert.equal(wrongMethod.status, 405);

  const activity = await (await fetch(
    `${base}/api/activity?action=search_saved`,
  )).json();
  assert.equal(activity.activity.length, 2);
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes(
    'GET /api/users/:address/saved-searches?limit=&offset=',
  ));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/users/{address}/saved-searches'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getUserSavedSearches');
  assert.ok(openapi.components.schemas.SavedSearch);
  assert.ok(openapi.components.schemas.SavedSearches);
});
