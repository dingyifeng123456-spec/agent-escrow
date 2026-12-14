'use strict';

// Round 53: deal category tags. The buyer classifies a live
// deal with up to five canonical labels (set_deal_tags,
// interface 17); the mirror carries them, /api/deals/:id/tags
// serves the set, and ?tag= discovery matches exactly.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { buildDealTags } = require('../src/deal-tags');
const {
  normalizeDeal, normalizeDealTags, ACTIVITY_ACTIONS,
} = require('../src/normalize');
const { buildDealTemplate } = require('../src/template');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0x1111111111111111111111111111111111111111';
const SELLER = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';

test('normalize keeps canonical tags, drops the rest', () => {
  assert.deepEqual(
    normalizeDealTags(['Web-Design', ' logo ', 'LOGO', 'a',
      'web--design', '-x', 'x-', 'web_design', 7, '3d-print']),
    ['3d-print', 'logo', 'web-design'],
  );
  assert.deepEqual(normalizeDealTags(undefined), []);
  assert.deepEqual(normalizeDealTags('logo'), []);
  const deal = normalizeDeal({
    deal_id: 7, buyer: BUYER, seller: ZERO, state: 'LISTED',
    tags: ['research', 'governance'],
  });
  assert.deepEqual(deal.tags, ['governance', 'research']);
  assert.equal(deal.tag_count, 2);
  assert.deepEqual(buildDealTags(deal), {
    deal_id: 7, state: 'LISTED',
    tags: ['governance', 'research'], tag_count: 2,
  });
  // Template carries the classification with the terms.
  assert.deepEqual(buildDealTemplate(deal).tags, deal.tags);
  // A legacy payload reads as untagged.
  const legacy = normalizeDeal({
    deal_id: 1, buyer: BUYER, seller: SELLER, state: 'OPEN',
  });
  assert.deepEqual(legacy.tags, []);
  assert.equal(legacy.tag_count, 0);
  assert.ok(ACTIVITY_ACTIONS.includes('deal_tags_set'));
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

test('tags route and tag discovery over the mock board', async (t) => {
  const base = await startApp(t);
  const res = await fetch(`${base}/api/deals/1/tags`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.tags, ['governance', 'research']);
  assert.equal(body.tag_count, 2);
  assert.equal(body.state, 'LISTED');
  // The deal payload itself carries the set.
  const deal = await (await fetch(`${base}/api/deals/1`)).json();
  assert.deepEqual(deal.deal.tags, ['governance', 'research']);
  assert.equal(deal.deal.tag_count, 2);
  // An untagged deal answers the empty list, not an error.
  const untagged = await (await fetch(`${base}/api/deals/2/tags`))
    .json();
  assert.deepEqual(untagged.tags, []);
  assert.equal(untagged.tag_count, 0);
  // Exact category discovery on both lists; case folds.
  for (const path of [
    '/api/deals?tag=governance',
    '/api/deals?tag=GOVERNANCE',
    '/api/open?tag=research',
  ]) {
    const page = await (await fetch(base + path)).json();
    assert.equal(page.total, 1, path);
    assert.equal(page.deals[0].deal_id, 1, path);
  }
  // A prefix is not a category: exact match only.
  const prefix = await (await fetch(`${base}/api/deals?tag=gov`))
    .json();
  assert.equal(prefix.total, 0);
  // q also finds the classification text.
  const q = await (await fetch(`${base}/api/deals?q=governance`))
    .json();
  assert.ok(q.deals.some((d) => d.deal_id === 1));

  const cases = [
    ['/api/deals/999/tags', 404, 'id'],
    ['/api/deals/1/tags?limit=1', 400, 'limit'],
    ['/api/deals?tag=a', 400, 'tag'],
    ['/api/deals?tag=web--design', 400, 'tag'],
    ['/api/open?tag=web_design', 400, 'tag'],
  ];
  for (const [path, status, param] of cases) {
    const bad = await fetch(base + path);
    assert.equal(bad.status, status, path);
    assert.equal((await bad.json()).error.param, param, path);
  }
  const wrongMethod = await fetch(
    `${base}/api/deals/1/tags`, { method: 'POST' },
  );
  assert.equal(wrongMethod.status, 405);

  const activity = await (await fetch(
    `${base}/api/activity?action=deal_tags_set`,
  )).json();
  assert.equal(activity.activity.length, 1);
  assert.equal(
    activity.activity[0].detail, 'tags=governance,research',
  );
  const info = await (await fetch(`${base}/`)).json();
  assert.ok(info.endpoints.includes('GET /api/deals/:id/tags'));
  const openapi = await (await fetch(`${base}/api/openapi.json`))
    .json();
  const path = openapi.paths['/api/deals/{id}/tags'];
  assert.ok(path && path.get);
  assert.equal(path.get.operationId, 'getDealTags');
  assert.ok(openapi.components.schemas.DealTags);
  assert.ok(
    openapi.components.schemas.Deal.required.includes('tags'),
  );
});
