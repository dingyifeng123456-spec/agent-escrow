'use strict';

// Gaps found by benchmarking against production API
// behaviour (Stripe/GitHub precondition, negotiation and
// paging shapes): the ETag list parser split on commas, so
// a legal opaque tag containing one ("a,b") was shredded
// into a 400 and "*" mixed into a list was read as a
// wildcard; creation and the mock simulate trigger silently
// dropped precondition headers, malformed or not, so a
// caller who believed the write was guarded got an
// unguarded success; the deal-less activity entries
// (deal_id -1) could be seen in the log but never filtered
// for; the deals buyer/seller filters alone answered the
// zero address with an empty page instead of the refusal
// every other address route gives; a webhook URL fragment
// was silently stripped and stored differently from the
// spelling registered; the legacy-activity downgrade judged
// only the outermost error, so a wrapped execution error
// failed every poll instead of falling back; the error
// sanitizer's cap could leave a lone surrogate in the
// served JSON; content negotiation let a later duplicate
// range override an explicit q=0 refusal and let a bare
// media range outvote its parameter-narrowed spelling;
// CORS never exposed Allow/Content-Encoding to browser
// code; and the actionable list's rel="next" link at the
// offset cap named a page this service itself refuses.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { ChainSource } = require('../src/chain');
const { sanitizeErrorMessage } = require('../src/errors');
const { mediaQuality, encodingVerdict } = require('../src/server');
const { validateWebhookUrl } = require('../src/webhooks');

const silent = { log() {}, warn() {}, error() {} };
const API_KEY = 'p39-operator-key-0123456789-abcdef';
const ZERO = '0x0000000000000000000000000000000000000000';

function config(overrides = {}) {
  return loadConfig(Object.assign({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
    webhookRetryBaseMs: 1,
    webhookRetryMaxMs: 5,
    webhookMaxAttempts: 2,
    webhookTimeoutMs: 1000,
    webhookApiKey: API_KEY,
  }, overrides));
}

async function startApp(t, overrides = {}) {
  const app = await createApp(config(overrides), silent);
  const address = await app.listen();
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function request(base, method, route, body, headers = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      'x-api-key': API_KEY,
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return { status: response.status, headers: response.headers, body: parsed };
}

test('ETag lists parse quoted commas; "*" stands alone', async (t) => {
  const { base } = await startApp(t);
  const read = await request(base, 'GET', '/api/deals?limit=1');
  const etag = read.headers.get('etag');
  assert.ok(etag);

  // A legal opaque tag containing a comma, copied from
  // another service's validator list, must not shred the
  // list: the matching tag beside it still answers 304.
  const beside = await request(base, 'GET', '/api/deals?limit=1', undefined, {
    'if-none-match': `"a,b", ${etag}`,
  });
  assert.equal(beside.status, 304);
  const alone = await request(base, 'GET', '/api/deals?limit=1', undefined, {
    'if-none-match': '"a,b"',
  });
  assert.equal(alone.status, 200, 'a foreign tag simply does not match');
  const weak = await request(base, 'GET', '/api/deals?limit=1', undefined, {
    'if-none-match': `W/"a,b", W/${etag}`,
  });
  assert.equal(weak.status, 304);
  const empty = await request(base, 'GET', '/api/deals?limit=1', undefined, {
    'if-none-match': '""',
  });
  assert.equal(empty.status, 200, 'an empty opaque tag is grammatical');

  const ifMatch = await request(base, 'GET', '/api/deals?limit=1', undefined, {
    'if-match': `"a,b", ${etag}`,
  });
  assert.equal(ifMatch.status, 200);

  // "*" is the whole header or it is malformed: mixed into
  // a list it must not silently become a wildcard, and a
  // trailing comma names no tag at all.
  for (const header of ['*, "x"', '"x", *', `${etag},`, '"unterminated']) {
    const refused = await request(
      base, 'GET', '/api/deals?limit=1', undefined,
      { 'if-none-match': header },
    );
    assert.equal(refused.status, 400, header);
    assert.equal(refused.body.error.param, 'if-none-match', header);
  }
});

test('creation and simulate refuse precondition headers loudly', async (t) => {
  const { base } = await startApp(t);
  for (const [name, value] of [
    ['if-match', 'garbage'],
    ['if-match', '"0123456789abcdef"'],
    ['if-none-match', '*'],
  ]) {
    const refused = await request(base, 'POST', '/api/webhooks', {
      url: 'http://127.0.0.1:9/hook',
    }, { [name]: value });
    assert.equal(refused.status, 400, `${name}: ${value}`);
    assert.equal(refused.body.error.param, name);
  }
  const listed = await request(base, 'GET', '/api/webhooks');
  assert.equal(listed.body.total, 0, 'no unguarded subscription was created');

  const simulated = await request(base, 'POST', '/api/dev/simulate', {}, {
    'if-match': '"0123456789abcdef"',
  });
  assert.equal(simulated.status, 400);
  assert.equal(simulated.body.error.param, 'if-match');

  const created = await request(base, 'POST', '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook',
  });
  assert.equal(created.status, 201, 'the unguarded spelling still works');
});

test('activity deal_id=-1 filters the deal-less entries', async (t) => {
  const { app, base } = await startApp(t);
  app.store.insertActivity([{
    seq: 900001,
    ts: 1700000000,
    deal_id: -1,
    milestone_index: -1,
    action: 'payment_withdrawn',
    actor: '0x1111111111111111111111111111111111111111',
    detail: 'payee=0x1111111111111111111111111111111111111111',
  }]);
  const page = await request(base, 'GET', '/api/activity?deal_id=-1');
  assert.equal(page.status, 200);
  // The inserted withdrawal plus the mock's nine deal-less
  // entries (seller bookmarks, an availability mark, a
  // spending-cap set and saved-search changes).
  assert.equal(page.body.total, 10);
  assert.equal(page.body.activity[0].action, 'payment_withdrawn');
  assert.equal(page.body.activity[0].deal_id, -1);

  const combined = await request(
    base, 'GET', '/api/activity?deal_id=-1&action=payment_withdrawn',
  );
  assert.equal(combined.body.total, 1);

  const refused = await request(base, 'GET', '/api/activity?deal_id=-2');
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.param, 'deal_id');
});

test('deals buyer/seller filters refuse the zero address', async (t) => {
  const { base } = await startApp(t);
  for (const field of ['buyer', 'seller']) {
    const refused = await request(base, 'GET', `/api/deals?${field}=${ZERO}`);
    assert.equal(refused.status, 400, field);
    assert.equal(refused.body.error.param, field);
  }
  const ok = await request(
    base, 'GET',
    '/api/deals?buyer=0x1111111111111111111111111111111111111111',
  );
  assert.equal(ok.status, 200);
});

test('a webhook URL fragment is refused, not stripped', async (t) => {
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/h#frag', false).ok,
    false,
  );
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/h#', false).ok,
    false,
  );
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/h?x=%23y', false).ok,
    true,
    'an encoded hash in the query is data, not a fragment',
  );

  const { base } = await startApp(t);
  const refused = await request(base, 'POST', '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook#token',
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.param, 'url');

  const created = await request(base, 'POST', '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook',
  });
  assert.equal(created.status, 201);
  const patched = await request(
    base, 'PATCH', `/api/webhooks/${created.body.id}`,
    { url: 'http://127.0.0.1:9/other#frag' },
  );
  assert.equal(patched.status, 400);
  assert.equal(patched.body.error.param, 'url');
  const after = await request(base, 'GET', `/api/webhooks/${created.body.id}`);
  assert.equal(after.body.url, 'http://127.0.0.1:9/hook');
});

test('a wrapped missing-view error still downgrades to legacy activity', async () => {
  const wrap = (inner) => {
    const outer = new Error('request failed');
    outer.cause = inner;
    return outer;
  };
  assert.equal(
    ChainSource.isMissingViewError(
      wrap(new Error('execution failed: unknown function')),
    ),
    true,
  );
  const rpcCoded = new Error('method not found');
  rpcCoded.code = -32601;
  assert.equal(ChainSource.isMissingViewError(wrap(rpcCoded)), true);
  const timedOut = new Error('timed out');
  timedOut.code = 'RPC_TIMEOUT';
  assert.equal(
    ChainSource.isMissingViewError(wrap(timedOut)),
    false,
    'a timeout says nothing about the view existing',
  );

  const source = new ChainSource({
    contractAddress: '0x1111111111111111111111111111111111111111',
    rpcTimeoutMs: 1000,
    rpcMaxRetries: 0,
    activityLimit: 100,
    activityBackfillMaxPages: 2,
  });
  source.client = {
    readContract: async ({ functionName }) => {
      if (functionName === 'get_activity') return JSON.stringify([]);
      throw wrap(new Error(`execution failed: unknown function ${functionName}`));
    },
  };
  const activity = await source.fetchActivity(-1);
  assert.deepEqual(activity.entries, []);
  assert.equal(source.legacyActivity, true);

  const hanging = new ChainSource({
    contractAddress: '0x1111111111111111111111111111111111111111',
    rpcTimeoutMs: 1000,
    rpcMaxRetries: 0,
    activityLimit: 100,
    activityBackfillMaxPages: 2,
  });
  hanging.client = {
    readContract: async () => { throw wrap(timedOut); },
  };
  await assert.rejects(() => hanging.fetchActivity(-1));
  assert.equal(hanging.legacyActivity, false);
});

test('the error sanitizer cap never leaves a lone surrogate', () => {
  const text = sanitizeErrorMessage(
    `${'x'.repeat(508)}\u{1F600}${'y'.repeat(20)}`,
  );
  assert.ok(text.length <= 512);
  assert.ok(
    !/[\ud800-\udbff](?![\udc00-\udfff])/.test(text),
    'no dangling high surrogate in the served message',
  );
  assert.ok(text.endsWith('...'));
  // The capped text still round-trips through strict JSON.
  assert.equal(JSON.parse(JSON.stringify(text)), text);
});

test('negotiation: first refusal stands, parameters narrow', async (t) => {
  assert.equal(
    mediaQuality(
      'application/json;q=0, application/json;q=1', 'application/json',
    ),
    0,
  );
  assert.equal(
    mediaQuality(
      'application/json;charset=utf-8;q=0, application/json;q=1',
      'application/json',
    ),
    0,
    'the parameter-narrowed range is the specific one',
  );
  assert.equal(
    mediaQuality(
      'application/json;q=1, application/json;charset=utf-8;q=0',
      'application/json',
    ),
    0,
    'specificity wins over order',
  );
  assert.deepEqual(
    encodingVerdict('gzip;q=0, gzip;q=1'),
    { gzip: false, identityRefused: false },
  );
  assert.deepEqual(
    encodingVerdict('identity;q=0, identity;q=1'),
    { gzip: false, identityRefused: true },
  );

  const { base } = await startApp(t);
  const refused = await request(base, 'GET', '/api/stats', undefined, {
    accept: 'application/json;charset=utf-8;q=0, application/json;q=1',
  });
  assert.equal(refused.status, 406);
  assert.equal(refused.body.error.param, 'accept');

  const uncoded = await request(
    base, 'GET', '/api/openapi.json', undefined,
    { 'accept-encoding': 'gzip;q=0, gzip;q=1' },
  );
  assert.equal(uncoded.status, 200);
  assert.equal(uncoded.headers.get('content-encoding'), null);

  const writeRefused = await request(base, 'POST', '/api/webhooks', {
    url: 'http://127.0.0.1:9/hook',
  }, { 'accept-encoding': 'identity;q=0, identity;q=1' });
  assert.equal(writeRefused.status, 406);
  assert.equal(writeRefused.body.error.param, 'accept-encoding');
});

test('CORS exposes Allow and Content-Encoding to browser code', async (t) => {
  const { base } = await startApp(t, {
    corsOrigin: 'http://frontend.example.com',
  });
  const origin = { origin: 'http://frontend.example.com' };
  const preflight = await request(base, 'OPTIONS', '/api/webhooks', undefined, {
    ...origin,
    'access-control-request-method': 'POST',
  });
  assert.equal(preflight.status, 204);
  const exposed = preflight.headers.get('access-control-expose-headers');
  assert.match(exposed, /\ballow\b/);
  assert.match(exposed, /\bcontent-encoding\b/);

  const actual = await request(base, 'GET', '/api/stats', undefined, origin);
  assert.equal(
    actual.headers.get('access-control-allow-origin'),
    'http://frontend.example.com',
  );
  assert.match(
    actual.headers.get('access-control-expose-headers'),
    /\ballow\b/,
  );
});

test('the actionable next link stops at the offset cap', async (t) => {
  const { app, base } = await startApp(t);
  const now = Math.floor(Date.now() / 1000);
  app.store.transaction(() => {
    for (let i = 0; i < 10250; i += 1) {
      app.store.upsertDeal({
        deal_id: 100000 + i,
        buyer: '0x1111111111111111111111111111111111111111',
        seller: ZERO,
        seller_assigned: false,
        state: 'LISTED',
        amount_wei: '1',
        title: 'expired listing',
        created_at: 1,
        listing_deadline: 1,
        milestones: [],
      }, now);
    }
  });

  const beforeCap = await request(
    base, 'GET', '/api/actionable?limit=200&offset=9800',
  );
  assert.equal(beforeCap.status, 200);
  assert.equal(beforeCap.body.has_more, true);
  assert.match(
    beforeCap.headers.get('link'),
    /offset=10000[^>]*>; rel="next"/,
    'the page at the cap is still linked',
  );

  const atCap = await request(
    base, 'GET', '/api/actionable?limit=200&offset=10000',
  );
  assert.equal(atCap.status, 200);
  assert.equal(atCap.body.has_more, true, 'the remainder is reported');
  assert.ok(atCap.body.total > 10200);
  const link = atCap.headers.get('link') || '';
  assert.doesNotMatch(
    link, /rel="next"/,
    'no link to an offset this service refuses',
  );
  assert.match(link, /rel="prev"/);
  assert.match(link, /rel="first"/);
});

test('OpenAPI describes the p39 behaviour', async (t) => {
  const { base } = await startApp(t);
  const doc = (await request(base, 'GET', '/api/openapi.json')).body;
  assert.match(
    doc.info.description,
    /precondition header there is a 400/,
  );
  const dealId = doc.paths['/api/activity'].get.parameters
    .find((param) => param.name === 'deal_id');
  assert.equal(dealId.schema.minimum, -1);
  assert.match(dealId.description, /payment_withdrawn/);
  const link = doc.paths['/api/actionable'].get.responses['200']
    .headers.Link;
  assert.match(link.description, /offset cap/);
  assert.match(
    doc.components.schemas.WebhookCreate.properties.url.description,
    /without a fragment/,
  );
});
