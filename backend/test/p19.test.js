'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { DEAL_STATES, ACTIVITY_ACTIONS } = require('../src/normalize');
const { KNOWN_EVENTS, DEFAULT_EVENTS } = require('../src/webhooks');
const { DEAL_SORTS, DELIVERY_STATUSES } = require('../src/openapi');

const silent = { log() {}, warn() {}, error() {} };

async function startApp(overrides = {}) {
  const config = loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 10,
    webhookTimeoutMs: 1000,
  }, overrides));
  const app = await createApp(config, silent);
  const address = await app.listen();
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function getJson(base, path, options) {
  const res = await fetch(`${base}${path}`, options);
  return { res, body: await res.json() };
}

function collectRefs(value, refs = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, refs);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === '$ref') refs.push(item);
      else collectRefs(item, refs);
    }
  }
  return refs;
}

function resolveRef(document, ref) {
  assert.ok(ref.startsWith('#/'), `local ref only: ${ref}`);
  let node = document;
  for (const part of ref.slice(2).split('/')) {
    node = node && node[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return node;
}

// ------------------------------------------------------------------
// OpenAPI document
// ------------------------------------------------------------------

test('GET /api/openapi.json serves a complete OpenAPI 3.1 document', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const { res, body: doc } = await getJson(base, '/api/openapi.json');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc.info.title, 'Agent Escrow Backend API');

  // The document describes this instance, matching service info.
  const { body: info } = await getJson(base, '/');
  assert.equal(doc.info.version, info.version);
  assert.equal(doc.info['x-contract'], info.contract);
  assert.equal(doc.info['x-chain-id'], info.chain_id);
  assert.equal(doc.info['x-data-source'], info.source);
  assert.ok(info.endpoints.includes('GET /api/openapi.json'));

  // Every route the router serves is described, including itself
  // and the mock-only simulate route.
  assert.deepEqual(Object.keys(doc.paths).sort(), [
    '/',
    '/api/actionable',
    '/api/activity',
    '/api/buyers/{address}',
    '/api/buyers/{address}/spending-limits',
    '/api/deals',
    '/api/deals/{id}',
    '/api/deals/{id}/audit-log',
    '/api/deals/{id}/bids',
      '/api/deals/{id}/delivery-history',
    '/api/deals/{id}/tags',
    '/api/deals/{id}/template',
    '/api/dev/simulate',
    '/api/open',
    '/api/openapi.json',
    '/api/price-guidance',
    '/api/sellers/{address}',
    '/api/sellers/{address}/availability',
    '/api/sellers/{address}/reviews',
    '/api/stats',
    '/api/users/{address}/batch-actions',
    '/api/users/{address}/deals',
    '/api/users/{address}/following',
    '/api/users/{address}/recommendations',
    '/api/users/{address}/reminders',
    '/api/users/{address}/saved-searches',
    '/api/users/{address}/statement',
    '/api/webhooks',
    '/api/webhooks/{id}',
    '/api/webhooks/{id}/deliveries',
    '/api/webhooks/{id}/deliveries/{delivery_id}',
    '/api/webhooks/{id}/deliveries/{delivery_id}/redeliver',
    '/api/webhooks/{id}/test',
    '/health',
    '/health/live',
    '/health/ready',
    '/metrics',
  ]);

  // Operation ids are present and unique, and every local
  // reference resolves inside the document.
  const operationIds = [];
  for (const pathItem of Object.values(doc.paths)) {
    for (const operation of Object.values(pathItem)) {
      assert.ok(operation.operationId, 'operationId present');
      assert.ok(operation.responses, 'responses present');
      operationIds.push(operation.operationId);
    }
  }
  assert.equal(new Set(operationIds).size, operationIds.length);
  for (const ref of collectRefs(doc)) {
    assert.ok(resolveRef(doc, ref), `unresolved ref ${ref}`);
  }

  // Enums the server validates against are the imported lists,
  // not copies that can drift.
  const schemas = doc.components.schemas;
  assert.deepEqual(
    doc.paths['/api/deals'].get.parameters
      .find((param) => param.name === 'state').schema.enum,
    DEAL_STATES,
  );
  assert.deepEqual(
    doc.paths['/api/deals'].get.parameters
      .find((param) => param.name === 'sort').schema.enum,
    DEAL_SORTS,
  );
  assert.deepEqual(
    doc.paths['/api/activity'].get.parameters
      .find((param) => param.name === 'action').schema.enum,
    ACTIVITY_ACTIONS,
  );
  assert.deepEqual(
    doc.paths['/api/webhooks/{id}/deliveries'].get.parameters
      .find((param) => param.name === 'status').schema.enum,
    DELIVERY_STATUSES,
  );
  assert.deepEqual(schemas.WebhookCreate.properties.events.items.enum,
    [...KNOWN_EVENTS, '*']);
  assert.deepEqual(schemas.WebhookCreate.properties.events.default,
    DEFAULT_EVENTS);

  // Request bodies mirror the server-side field whitelists, and
  // the API-key scheme names the header the router checks.
  assert.deepEqual(schemas.WebhookCreate.required, ['url']);
  assert.equal(schemas.WebhookCreate.additionalProperties, false);
  assert.equal(schemas.WebhookPatch.additionalProperties, false);
  assert.equal(schemas.WebhookPatch.minProperties, 1);
  assert.equal(schemas.WebhookCreate.properties.secret.writeOnly, true);
  assert.deepEqual(doc.components.securitySchemes.ApiKeyAuth, {
    type: 'apiKey',
    in: 'header',
    name: 'x-api-key',
    description: doc.components.securitySchemes.ApiKeyAuth.description,
  });
  assert.deepEqual(doc.paths['/api/webhooks'].post.security,
    [{ ApiKeyAuth: [] }, { BearerAuth: [] }, {}]);

  // Declared required fields are fields live responses carry.
  const { body: stats } = await getJson(base, '/api/stats');
  for (const field of schemas.Stats.required) {
    assert.ok(field in stats, `stats.${field}`);
  }
  const { body: deals } = await getJson(base, '/api/deals?limit=1');
  assert.ok(deals.deals.length > 0);
  for (const field of schemas.Deal.required) {
    assert.ok(field in deals.deals[0], `deal.${field}`);
  }
  const { body: health } = await getJson(base, '/health');
  for (const field of schemas.HealthReport.required) {
    assert.ok(field in health, `health.${field}`);
  }
});

test('OpenAPI paths and methods match the router Allow answers', async (t) => {
  const { app, base } = await startApp();
  t.after(() => app.close());

  const { body: doc } = await getJson(base, '/api/openapi.json');
  const fill = (template) => template
    .replace('{address}', '0x1111111111111111111111111111111111111111')
    .replace('{delivery_id}', 'delivery-1')
    .replace('{id}', '1');
  for (const [template, pathItem] of Object.entries(doc.paths)) {
    const res = await fetch(`${base}${fill(template)}`, { method: 'OPTIONS' });
    assert.equal(res.status, 204, `OPTIONS ${template}`);
    const allowed = res.headers.get('allow').split(', ')
      .filter((method) => method !== 'OPTIONS')
      .sort();
    const described = Object.keys(pathItem)
      .map((method) => method.toUpperCase());
    // HEAD mirrors GET and is not a separate described operation.
    if (described.includes('GET')) described.push('HEAD');
    assert.deepEqual(allowed, described.sort(), `Allow for ${template}`);
  }

  // The document route itself follows the house rules: unknown
  // query parameters and wrong methods fail like everywhere else.
  const badQuery = await getJson(base, '/api/openapi.json?bogus=1');
  assert.equal(badQuery.res.status, 400);
  assert.equal(badQuery.body.error.param, 'bogus');
  const wrongMethod = await fetch(`${base}/api/openapi.json`, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, HEAD, OPTIONS');
  await wrongMethod.json();
});

test('OpenAPI document is public, conditional and counted in metrics', async (t) => {
  const { app, base } = await startApp({ webhookApiKey: 'a-long-enough-key' });
  t.after(() => app.close());

  // Describing the API needs no key; managing webhooks still does.
  const first = await fetch(`${base}/api/openapi.json`, {
    headers: { 'accept-encoding': 'identity' },
  });
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  const body = await first.text();
  const webhooks = await fetch(`${base}/api/webhooks`);
  assert.equal(webhooks.status, 401);
  await webhooks.json();

  // Identical bytes on every fetch: revalidation answers 304 and
  // HEAD carries the GET content-length with no body. Identity
  // coding is pinned here; gzip negotiation has its own tests.
  const revalidated = await fetch(`${base}/api/openapi.json`, {
    headers: { 'if-none-match': etag, 'accept-encoding': 'identity' },
  });
  assert.equal(revalidated.status, 304);
  assert.equal(await revalidated.text(), '');
  const head = await fetch(`${base}/api/openapi.json`, {
    method: 'HEAD',
    headers: { 'accept-encoding': 'identity' },
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'),
    String(Buffer.byteLength(body)));
  assert.equal(await head.text(), '');

  const { body: metrics } = await getJson(base, '/metrics', {
    headers: { accept: 'application/json' },
  });
  assert.ok(metrics.requests_by_route['/api/openapi.json'] >= 3);
});
