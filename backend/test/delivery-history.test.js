'use strict';

// Round 45: delivery version history. Every landed submission
// of a milestone stays on record -- version, time, round,
// resubmission / same-evidence flags, URL origin, note, pinned
// page hashes and file commitments -- so replacing a snapshot
// never erases the version it replaced. Derived from the
// mirrored deal with the contract get_delivery_history
// semantics; older deployments name only the standing version,
// flagged incomplete.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { buildDeliveryHistory } = require('../src/delivery-history');
const { normalizeDeal } = require('../src/normalize');

const silent = { log() {}, warn() {}, error() {} };
const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const GEN = 10n ** 18n;
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function versionEntry(overrides = {}) {
  return Object.assign({
    version: 1,
    submitted_at: 1_700_000_000,
    round: 1,
    resubmission: false,
    same_evidence: false,
    delivery_url_origin: 'https://example.com',
    delivery_note: 'First version.',
    evidence_hash: HASH_A,
    evidence_pages: [{
      url_origin: 'https://example.com',
      evidence_hash: HASH_A,
    }],
    delivery_files: [],
  }, overrides);
}

function deliveredDeal(overrides = {}) {
  return Object.assign({
    deal_id: 3,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: 'Report',
    state: 'DELIVERED',
    milestones: [{
      index: 0,
      title: 'Report',
      state: 'DELIVERED',
      amount_wei: GEN.toString(),
      delivery_url: 'https://example.com/work?token=secret',
      delivery_note: 'Second version.',
      evidence_hash: HASH_B,
      evidence_items: [{
        url: 'https://example.com/work?token=secret',
        evidence_hash: HASH_B,
        evidence_excerpt: 'Pinned text.',
      }],
      delivery_files: [{ name: 'build.zip', sha256: 'c'.repeat(64) }],
      delivered_at: 1_700_003_600,
      delivery_version: 2,
      resubmit_count: 1,
      revision_count: 0,
      delivery_history: [
        versionEntry(),
        versionEntry({
          version: 2,
          submitted_at: 1_700_003_600,
          resubmission: true,
          delivery_note: 'Second version.',
          evidence_hash: HASH_B,
          evidence_pages: [{
            url_origin: 'https://example.com',
            evidence_hash: HASH_B,
          }],
          delivery_files: [{ name: 'build.zip', sha256: 'c'.repeat(64) }],
        }),
      ],
    }],
  }, overrides);
}

test('history derives every recorded version oldest first', () => {
  const deal = normalizeDeal(deliveredDeal());
  const history = buildDeliveryHistory(deal, 0);
  assert.equal(history.deal_id, 3);
  assert.equal(history.milestone_index, 0);
  assert.equal(history.delivery_version, 2);
  assert.equal(history.total, 2);
  assert.equal(history.complete, true);
  assert.deepEqual(
    history.versions.map((entry) => entry.version), [1, 2],
  );
  assert.equal(history.versions[0].evidence_hash, HASH_A);
  assert.equal(history.versions[1].resubmission, true);
  assert.equal(
    history.versions[1].delivery_files[0].name, 'build.zip',
  );
  // No milestone there: null, so the route answers 404.
  assert.equal(buildDeliveryHistory(deal, 1), null);
  assert.equal(buildDeliveryHistory(null, 0), null);
});

test('normalize whitelists history and reduces origins', () => {
  const raw = deliveredDeal();
  raw.milestones[0].delivery_history[0].delivery_url_origin =
    'https://example.com/work/secret-path?token=abc123';
  raw.milestones[0].delivery_history[0].evidence_pages[0].url_origin =
    'https://docs.example.com/guide?token=def456';
  raw.milestones[0].delivery_history[0].evidence_excerpt = 'Pinned.';
  raw.milestones[0].delivery_history.push(
    { version: 0, evidence_hash: HASH_A },
    { version: 3, evidence_hash: 'not-a-hash' },
    'junk',
  );
  const milestone = normalizeDeal(raw).milestones[0];
  assert.equal(milestone.delivery_history.length, 2);
  const first = milestone.delivery_history[0];
  assert.equal(first.delivery_url_origin, 'https://example.com');
  assert.equal(
    first.evidence_pages[0].url_origin, 'https://docs.example.com',
  );
  assert.equal('evidence_excerpt' in first, false);
  const rendered = JSON.stringify(milestone.delivery_history);
  assert.equal(rendered.includes('secret-path'), false);
  assert.equal(rendered.includes('abc123'), false);
  assert.equal(rendered.includes('def456'), false);
  // Legacy payloads without the field normalize to [].
  const legacy = deliveredDeal();
  delete legacy.milestones[0].delivery_history;
  assert.deepEqual(
    normalizeDeal(legacy).milestones[0].delivery_history, [],
  );
});

test('older deployments name only the standing version', () => {
  const legacy = deliveredDeal();
  delete legacy.milestones[0].delivery_history;
  const history = buildDeliveryHistory(normalizeDeal(legacy), 0);
  assert.equal(history.complete, false);
  assert.equal(history.delivery_version, 2);
  assert.equal(history.total, 1);
  const entry = history.versions[0];
  assert.equal(entry.version, 2);
  assert.equal(entry.current_only, true);
  assert.equal(entry.resubmission, true);
  assert.equal(entry.delivery_url_origin, 'https://example.com');
  assert.equal(entry.evidence_hash, HASH_B);
  assert.equal(entry.delivery_files[0].name, 'build.zip');
  assert.equal(
    JSON.stringify(history).includes('secret'), false,
  );
  // Nothing delivered yet reads as an empty complete history.
  const open = deliveredDeal();
  open.milestones[0].delivery_version = 0;
  open.milestones[0].delivery_history = [];
  const empty = buildDeliveryHistory(normalizeDeal(open), 0);
  assert.equal(empty.complete, true);
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.versions, []);
  // A partial record is served as it stands, flagged.
  const partial = deliveredDeal();
  partial.milestones[0].delivery_history =
    partial.milestones[0].delivery_history.slice(1);
  const flagged = buildDeliveryHistory(normalizeDeal(partial), 0);
  assert.equal(flagged.complete, false);
  assert.equal(flagged.total, 1);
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

test('delivery-history route serves versions and refuses bad input',
  async (t) => {
    const base = await startApp(t);
    // Mock deal 3 carries two landed versions.
    const res = await fetch(`${base}/api/deals/3/delivery-history`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.deal_id, 3);
    assert.equal(body.milestone_index, 0);
    assert.equal(body.delivery_version, 2);
    assert.equal(body.total, 2);
    assert.equal(body.complete, true);
    assert.deepEqual(
      body.versions.map((entry) => entry.version), [1, 2],
    );
    assert.equal(body.versions[1].resubmission, true);
    assert.equal(body.versions[1].delivery_files.length, 1);
    assert.ok(body.contract);
    assert.ok(body.chain_id);
    // The milestone payload itself carries the same history.
    const deal = await (await fetch(`${base}/api/deals/3`)).json();
    assert.equal(deal.deal.milestones[0].delivery_history.length, 2);
    // An undelivered milestone reads empty, not 404.
    const empty = await (await fetch(
      `${base}/api/deals/2/delivery-history`,
    )).json();
    assert.equal(empty.total, 0);
    assert.equal(empty.complete, true);

    const head = await fetch(`${base}/api/deals/3/delivery-history`, {
      method: 'HEAD',
    });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const cases = [
      ['/api/deals/999/delivery-history', 404, 'id'],
      ['/api/deals/3/delivery-history?milestone_index=1', 404,
        'milestone_index'],
      ['/api/deals/3/delivery-history?milestone_index=-1', 400,
        'milestone_index'],
      ['/api/deals/3/delivery-history?milestone_index=x', 400,
        'milestone_index'],
      ['/api/deals/3/delivery-history?limit=1', 400, 'limit'],
      ['/api/deals/nope/delivery-history', 400, 'id'],
    ];
    for (const [path, status, param] of cases) {
      const bad = await fetch(base + path);
      assert.equal(bad.status, status, path);
      assert.equal((await bad.json()).error.param, param, path);
    }
    const wrongMethod = await fetch(
      `${base}/api/deals/3/delivery-history`, { method: 'POST' },
    );
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.get('allow'), /GET/);

    // Service info and OpenAPI name the route.
    const info = await (await fetch(`${base}/`)).json();
    assert.ok(info.endpoints.includes(
      'GET /api/deals/:id/delivery-history?milestone_index=',
    ));
    const openapi = await (await fetch(`${base}/api/openapi.json`))
      .json();
    const path = openapi.paths['/api/deals/{id}/delivery-history'];
    assert.ok(path && path.get);
    assert.equal(path.get.operationId, 'getDeliveryHistory');
    assert.ok(openapi.components.schemas.DeliveryVersion);
    assert.ok(openapi.components.schemas.DeliveryHistory);
    assert.ok(
      openapi.components.schemas.Milestone.required
        .includes('delivery_history'),
    );
  });
