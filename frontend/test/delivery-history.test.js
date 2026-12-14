// Round 45: delivery version history -- the history helpers
// (normalization with origin reduction, the complete /
// standing-only derivation), copy in both languages, and the
// milestone-card timeline wiring.

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const BUYER = '0x2222222222222222222222222222222222222222';
const SELLER = '0x1111111111111111111111111111111111111111';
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

function rawDeal(milestone = {}) {
  return {
    deal_id: 7,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    title: 'Report',
    criteria: 'Report published.',
    state: 'DELIVERED',
    total_amount_wei: GEN.toString(),
    amount_wei: GEN.toString(),
    created_at: 1_699_000_000,
    active_milestone_index: 0,
    milestones: [Object.assign({
      index: 0,
      title: 'Report',
      criteria: 'Report published.',
      state: 'DELIVERED',
      amount_wei: GEN.toString(),
      delivery_url: 'https://example.com/work?token=secret',
      delivery_note: 'Second version.',
      evidence_hash: HASH_B,
      evidence_items: [{
        url: 'https://example.com/work?token=secret',
        evidence_hash: HASH_B,
        evidence_excerpt: '',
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
    }, milestone)],
  };
}

test('history normalizes with origins reduced', () => {
  const raw = rawDeal();
  raw.milestones[0].delivery_history[0].delivery_url_origin =
    'https://example.com/work/secret-path?token=abc123';
  raw.milestones[0].delivery_history.push(
    { version: 0, evidence_hash: HASH_A }, 'junk',
  );
  const m = F.normDeal(raw).milestones[0];
  assert.equal(m.deliveryHistory.length, 2);
  assert.equal(
    m.deliveryHistory[0].deliveryUrlOrigin, 'https://example.com',
  );
  assert.equal(m.deliveryHistory[1].resubmission, true);
  assert.equal(
    JSON.stringify(m.deliveryHistory).includes('secret-path'), false,
  );
  assert.equal(
    JSON.stringify(m.deliveryHistory).includes('abc123'), false,
  );
  const view = F.deliveryHistoryView(m);
  assert.equal(view.complete, true);
  assert.equal(view.total, 2);
  assert.deepEqual(
    view.versions.map((entry) => entry.version), [1, 2],
  );
});

test('older deployments show the standing version only', () => {
  const raw = rawDeal();
  delete raw.milestones[0].delivery_history;
  const m = F.normDeal(raw).milestones[0];
  assert.deepEqual(m.deliveryHistory, []);
  const view = F.deliveryHistoryView(m);
  assert.equal(view.complete, false);
  assert.equal(view.total, 1);
  assert.equal(view.versions[0].version, 2);
  assert.equal(view.versions[0].currentOnly, true);
  assert.equal(view.versions[0].resubmission, true);
  assert.equal(
    view.versions[0].deliveryUrlOrigin, 'https://example.com',
  );
  assert.equal(JSON.stringify(view).includes('secret'), false);
  // Nothing delivered yet: empty and complete.
  const open = F.normDeal(rawDeal({
    delivery_version: 0, delivery_history: [],
  })).milestones[0];
  assert.deepEqual(F.deliveryHistoryView(open), {
    total: 0, complete: true, versions: [],
  });
  // A partial record stays flagged.
  const partial = F.normDeal(rawDeal({
    delivery_history: [versionEntry({ version: 2 })],
  })).milestones[0];
  assert.equal(F.deliveryHistoryView(partial).complete, false);
});

test('history copy exists in both languages', () => {
  for (const key of [
    'deliveryHistoryTitle', 'deliveryHistoryNote',
    'deliveryHistoryIncomplete', 'deliveryVersionLabel',
    'deliveryRoundLabel', 'deliveryResubmission',
    'deliverySameEvidence', 'deliveryStandingVersion',
    'deliveryHistoryPages', 'deliveryHistoryFiles',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  F.__setLang('en');
  assert.match(
    F.t('deliveryHistoryTitle', { n: 2 }), /Delivery history \(2\)/,
  );
  F.__setLang('zh');
  assert.match(
    F.t('deliveryHistoryTitle', { n: 2 }), /交付版本历史（2）/,
  );
  assert.match(F.t('deliveryStandingVersion'), /当前版本/);
  F.__setLang('en');
});

test('history timeline is wired into the milestone card', () => {
  const app = readSource('app.js');
  for (const needle of [
    'function deliveryHistoryHtml(m)',
    'deliveryHistoryView(m)',
    '${deliveryHistoryHtml(m)}',
    'deliveryHistoryTitle',
    'deliveryHistoryIncomplete',
    'deliveryStandingVersion',
    'data-copy-hash="${esc(entry.evidenceHash)}"',
  ]) {
    assert.ok(app.includes(needle), `app.js wires ${needle}`);
  }
  const helpers = readSource('helpers.js');
  for (const needle of [
    'function normDeliveryHistory(raw)',
    'function deliveryHistoryView(m)',
    'deliveryHistory:9',
    'const SUPPORTED_INTERFACE_VERSION=31',
  ]) {
    assert.ok(helpers.includes(needle), `helpers.js wires ${needle}`);
  }
});
