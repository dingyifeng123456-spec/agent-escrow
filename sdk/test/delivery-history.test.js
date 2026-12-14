// Round 45: delivery version history -- buildDeliveryHistory
// offline, deliveryHistory() against the on-chain view,
// exportDeliveryHistory derived from the deal read, and the
// CLI delivery-history command.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildDeliveryHistory,
  capabilitiesFromStats,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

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

function deliveredDeal(milestone = {}) {
  return dealFixture(7, {
    title: 'Report',
    state: 'DELIVERED',
    milestones: [Object.assign({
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
  });
}

test('buildDeliveryHistory derives every version oldest first', () => {
  const history = buildDeliveryHistory(deliveredDeal());
  assert.equal(history.deal_id, 7);
  assert.equal(history.milestone_index, 0);
  assert.equal(history.delivery_version, 2);
  assert.equal(history.total, 2);
  assert.equal(history.complete, true);
  assert.deepEqual(
    history.versions.map((entry) => entry.version), [1, 2],
  );
  assert.equal(history.versions[0].evidence_hash, HASH_A);
  assert.equal(history.versions[1].resubmission, true);
  assert.equal(history.versions[1].delivery_files[0].name, 'build.zip');
  assert.equal(JSON.stringify(history).includes('secret'), false);

  // Nothing delivered yet: empty and complete.
  const open = buildDeliveryHistory(deliveredDeal({
    delivery_version: 0, delivery_history: [],
  }));
  assert.equal(open.complete, true);
  assert.equal(open.total, 0);

  // A partial record is served flagged, never completed by
  // invention.
  const partial = buildDeliveryHistory(deliveredDeal({
    delivery_history: [versionEntry({ version: 2 })],
  }));
  assert.equal(partial.complete, false);
  assert.equal(partial.total, 1);

  // Malformed input fails as itself.
  assert.throws(
    () => buildDeliveryHistory(deliveredDeal(), 1),
    (error) => error.param === 'milestoneIndex',
  );
  assert.throws(
    () => buildDeliveryHistory('nope'),
    (error) => error.param === 'deal',
  );
  assert.throws(
    () => buildDeliveryHistory(deliveredDeal({
      delivery_history: [versionEntry({
        delivery_url_origin: 'https://example.com/work?token=x',
      })],
    })),
    (error) => error.param === 'deal',
  );
  assert.throws(
    () => buildDeliveryHistory(deliveredDeal({
      delivery_history: [versionEntry({ evidence_hash: 'nope' })],
    })),
    (error) => error.param === 'deal',
  );
});

test('buildDeliveryHistory names only the standing version pre-v9', () => {
  const legacy = deliveredDeal();
  delete legacy.milestones[0].delivery_history;
  const history = buildDeliveryHistory(legacy);
  assert.equal(history.complete, false);
  assert.equal(history.delivery_version, 2);
  assert.equal(history.total, 1);
  const entry = history.versions[0];
  assert.equal(entry.version, 2);
  assert.equal(entry.current_only, true);
  assert.equal(entry.resubmission, true);
  assert.equal(entry.delivery_url_origin, 'https://example.com');
  assert.equal(entry.evidence_hash, HASH_B);
  assert.equal(JSON.stringify(history).includes('secret'), false);
});

test('deliveryHistory() validates the on-chain history shape', async () => {
  const good = buildDeliveryHistory(deliveredDeal());
  const fake = (payload) => new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_delivery_history');
        assert.deepEqual(call.args, [7n, 0n]);
        return JSON.stringify(payload);
      },
    },
  });
  const history = await fake(good).deliveryHistory(7);
  assert.equal(history.total, 2);
  assert.equal(history.complete, true);

  for (const mutate of [
    (p) => { p.total = 1; },
    (p) => { p.complete = false; },
    (p) => { p.versions[1].version = 3; },
    (p) => { p.versions[0].evidence_hash = 'nope'; },
    (p) => {
      p.versions[0].delivery_url_origin =
        'https://example.com/work?token=x';
    },
    (p) => { p.versions[0].resubmission = 'yes'; },
    (p) => { p.versions[1].delivery_files[0].sha256 = 'nope'; },
  ]) {
    const broken = structuredClone(good);
    mutate(broken);
    await assert.rejects(
      fake(broken).deliveryHistory(7),
      (error) => error.code === 'read_failed',
    );
  }

  // Capability gate: interface 9 carries the history, 8 does not.
  assert.equal(
    capabilitiesFromStats({ interface_version: 9 })
      .features.deliveryHistory,
    true,
  );
  assert.equal(
    capabilitiesFromStats({ interface_version: 8 })
      .features.deliveryHistory,
    false,
  );
});

test('exportDeliveryHistory derives from the deal read', async () => {
  const client = new AgentEscrowClient({
    readClient: {
      async readContract(call) {
        assert.equal(call.functionName, 'get_deal');
        return JSON.stringify(deliveredDeal());
      },
    },
  });
  const history = await client.exportDeliveryHistory(7);
  assert.equal(history.complete, true);
  assert.equal(history.total, 2);
  // A malformed history riding the deal view is refused at
  // the deal read, not handed on.
  const broken = deliveredDeal();
  broken.milestones[0].delivery_history[0].version = 5;
  const badClient = new AgentEscrowClient({
    readClient: {
      async readContract() {
        return JSON.stringify(broken);
      },
    },
  });
  await assert.rejects(
    badClient.exportDeliveryHistory(7),
    (error) => error.code === 'read_failed',
  );
});

test('cli delivery-history', async () => {
  const clientFactory = async () => ({
    exportDeliveryHistory: async (dealId, milestoneIndex) =>
      buildDeliveryHistory(deliveredDeal(), milestoneIndex),
  });
  let out = '';
  let err = '';
  const io = {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory,
  };
  assert.equal(
    await run(['delivery-history', '--deal-id', '7'], io), 0,
  );
  const body = JSON.parse(out);
  assert.equal(body.total, 2);
  assert.equal(body.complete, true);
  assert.equal(body.versions[0].version, 1);
  assert.equal(err, '');

  out = ''; err = '';
  assert.equal(await run(['delivery-history'], io), 2);
  assert.equal(JSON.parse(err).param, 'deal-id');
  out = ''; err = '';
  assert.equal(await run(
    ['delivery-history', '--deal-id', '7', '--milestone-index', 'x'],
    io,
  ), 2);
  assert.equal(JSON.parse(err).param, 'milestone-index');
  out = ''; err = '';
  assert.equal(await run(['delivery-history', '--help'], io), 0);
  assert.match(out, /--milestone-index/);
});
