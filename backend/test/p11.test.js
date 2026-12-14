'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { Store } = require('../src/db');
const {
  normalizeDeal,
  MAX_EVIDENCE_ITEMS,
  MAX_DELIVERY_FILES,
} = require('../src/normalize');

const BUYER = '0xe90be75a2c4f2707a641f825841cfe35a3b7befb';
const SELLER = '0xf58cca1cc3eaa6643d0ecd471fcdc30a014c2623';
const HASH_A = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const HASH_B = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const HASH_C = 'fcde2b2edba56bf408601fb721fe9b5c338d10ee429ea04fae5511b68fbf8fb9';

function dealWith(milestoneExtra, dealExtra = {}) {
  return normalizeDeal(Object.assign({
    deal_id: 0,
    buyer: BUYER,
    seller: SELLER,
    seller_assigned: true,
    state: 'DELIVERED',
    total_amount_wei: '1000',
    milestones: [Object.assign({
      index: 0, amount_wei: '1000', state: 'DELIVERED',
      delivery_url: 'https://example.com/report',
    }, milestoneExtra)],
  }, dealExtra));
}

test('evidence_items and delivery_files pass through normalize', () => {
  // List-view form, as the indexer reads it: excerpts empty,
  // URLs without query. Unknown fields do not ride along.
  const listed = dealWith({
    evidence_items: [
      { url: 'https://example.com/report', evidence_hash: HASH_A, evidence_excerpt: '' },
      {
        url: 'https://example.com/report/sources',
        evidence_hash: HASH_B,
        evidence_excerpt: '',
        injected: 'drop me',
      },
    ],
    delivery_files: [{ name: 'market-report.csv', sha256: HASH_C, size: 42 }],
  }).milestones[0];
  assert.deepEqual(listed.evidence_items, [
    { url: 'https://example.com/report', evidence_hash: HASH_A, evidence_excerpt: '' },
    { url: 'https://example.com/report/sources', evidence_hash: HASH_B, evidence_excerpt: '' },
  ]);
  assert.deepEqual(listed.delivery_files, [
    { name: 'market-report.csv', sha256: HASH_C },
  ]);

  // A full (unredacted) form -- an older deployment's detail
  // view, the mock source -- is redacted on the way in: the
  // signed query and the excerpt never reach storage or the API.
  const detail = dealWith({
    evidence_items: [{
      url: 'https://example.com/report?token=abc',
      evidence_hash: HASH_A.toUpperCase(),
      evidence_excerpt: 'Top 20 tokens by 24h volume ...',
    }],
  }).milestones[0];
  assert.equal(detail.evidence_items[0].url, 'https://example.com/report');
  assert.equal(detail.evidence_items[0].evidence_excerpt, '');
  // Hashes fold to the contract's lowercase form.
  assert.equal(detail.evidence_items[0].evidence_hash, HASH_A);
});

test('legacy snapshots without the fields normalize to empty lists', () => {
  const legacy = dealWith({}).milestones[0];
  assert.deepEqual(legacy.evidence_items, []);
  assert.deepEqual(legacy.delivery_files, []);
  // A non-array value from a malformed payload is no evidence,
  // not a poisoned deal.
  const malformed = dealWith({
    evidence_items: 'https://example.com/report',
    delivery_files: { name: 'x.csv', sha256: HASH_C },
  }).milestones[0];
  assert.deepEqual(malformed.evidence_items, []);
  assert.deepEqual(malformed.delivery_files, []);
});

test('malicious or oversized evidence items are bounded, not stored raw', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    url: `https://example.com/page-${i}`,
    evidence_hash: HASH_A,
    evidence_excerpt: 'x'.repeat(20000),
  }));
  const capped = dealWith({ evidence_items: many }).milestones[0];
  assert.equal(capped.evidence_items.length, MAX_EVIDENCE_ITEMS);
  // Oversized excerpts are not capped-and-kept; they are
  // redacted away entirely, like every excerpt.
  assert.equal(capped.evidence_items[0].evidence_excerpt, '');

  const junk = dealWith({
    evidence_items: [
      null,
      'https://example.com/string-entry',
      [],
      {},
      { url: 42, evidence_hash: HASH_A, evidence_excerpt: null },
      // Repeated URL: the first pin stands.
      { url: 'https://example.com/report', evidence_hash: HASH_A, evidence_excerpt: 'first' },
      { url: 'https://example.com/report', evidence_hash: HASH_B, evidence_excerpt: 'second' },
      // A hash that is not 64 hex is emptied, never sliced into
      // a plausible pin; the page itself stays visible.
      { url: 'https://example.com/other', evidence_hash: `${HASH_A}ff`, evidence_excerpt: '' },
      { url: `https://example.com/${'a'.repeat(5000)}`, evidence_hash: HASH_B, evidence_excerpt: '' },
    ],
  }).milestones[0];
  assert.deepEqual(
    junk.evidence_items.map((item) => item.evidence_excerpt),
    ['', '', '', ''],
  );
  assert.equal(junk.evidence_items[0].evidence_hash, HASH_A);
  assert.equal(junk.evidence_items[2].evidence_hash, '');
  assert.equal(junk.evidence_items[3].url.length, 1024);
});

test('delivery file commitments are validated entry by entry', () => {
  const milestone = dealWith({
    delivery_files: [
      { name: ' report.pdf ', sha256: HASH_A.toUpperCase() },
      { name: 'data.csv', sha256: HASH_B },
      // Repeated name and repeated hash drop out.
      { name: 'report.pdf', sha256: HASH_C },
      { name: 'copy.csv', sha256: HASH_B },
      // Path separators pose as a location; the contract refuses
      // them and so does normalize.
      { name: '../secret.txt', sha256: HASH_C },
      { name: 'dir\\file.txt', sha256: HASH_C },
      // Malformed hashes drop the commitment whole: too short,
      // non-hex, and over-long (never truncated to 64).
      { name: 'short.bin', sha256: HASH_A.slice(0, 63) },
      { name: 'nonhex.bin', sha256: 'z'.repeat(64) },
      { name: 'long.bin', sha256: `${HASH_C}0` },
      { name: '', sha256: HASH_C },
      { name: '\u200b\u200c', sha256: HASH_C },
      { name: 42, sha256: HASH_C },
      null,
      'report.pdf',
    ],
  }).milestones[0];
  assert.deepEqual(milestone.delivery_files, [
    { name: 'report.pdf', sha256: HASH_A },
    { name: 'data.csv', sha256: HASH_B },
  ]);

  const many = Array.from({ length: 20 }, (_, i) => ({
    name: `file-${i}.bin`,
    sha256: i.toString(16).padStart(64, '0'),
  }));
  const capped = dealWith({ delivery_files: many }).milestones[0];
  assert.equal(capped.delivery_files.length, MAX_DELIVERY_FILES);

  const longName = dealWith({
    delivery_files: [{ name: 'n'.repeat(1000), sha256: HASH_A }],
  }).milestones[0];
  assert.equal(longName.delivery_files[0].name.length, 256);
});

test('search q matches delivery file names; evidence-only change diffs', () => {
  const store = new Store(':memory:');
  const deal = dealWith({
    title: 'Report',
    criteria: 'Table with sources',
    delivery_files: [{ name: 'Quarterly-Ledger.xlsx', sha256: HASH_C }],
  }, { title: 'Quarterly numbers', criteria: 'Table with sources' });
  assert.equal(store.upsertDeal(deal, 1).changed, true);
  // Re-indexing the identical snapshot is not a change...
  assert.equal(store.upsertDeal(deal, 2).changed, false);
  // ...but swapping only the evidence is, so webhooks fire.
  const swapped = dealWith({
    title: 'Report',
    criteria: 'Table with sources',
    evidence_items: [{
      url: 'https://example.com/report', evidence_hash: HASH_A, evidence_excerpt: '',
    }],
    delivery_files: [{ name: 'Quarterly-Ledger.xlsx', sha256: HASH_C }],
  }, { title: 'Quarterly numbers', criteria: 'Table with sources' });
  assert.equal(store.upsertDeal(swapped, 3).changed, true);

  assert.equal(store.listDeals({ q: 'quarterly-ledger.xlsx' }).total, 1);
  assert.equal(store.listDeals({ q: 'LEDGER' }).total, 1);
  assert.equal(store.listDeals({ q: 'no-such-file.bin' }).total, 0);
  store.close();
});

test('API serves evidence fields and finds deals by file name', async (t) => {
  const config = loadConfig({
    dataSource: 'mock',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    pollIntervalMs: 60000,
    webhookAllowPrivate: true,
  });
  const app = await createApp(config, { log() {}, warn() {}, error() {} });
  const address = await app.listen();
  t.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;
  const getJson = async (path) => {
    const response = await fetch(base + path);
    return { status: response.status, body: await response.json() };
  };

  const detail = await getJson('/api/deals/3');
  assert.equal(detail.status, 200);
  const milestone = detail.body.deal.milestones[0];
  assert.equal(milestone.evidence_items.length, 2);
  assert.equal(milestone.evidence_items[1].url, 'https://example.com/market-report/sources');
  assert.deepEqual(milestone.delivery_files, [
    { name: 'market-report.csv', sha256: HASH_C },
  ]);

  const byFile = await getJson('/api/deals?q=market-report.csv');
  assert.equal(byFile.body.total, 1);
  assert.equal(byFile.body.deals[0].deal_id, 3);
  // List responses carry the same fields.
  assert.equal(byFile.body.deals[0].milestones[0].delivery_files[0].name, 'market-report.csv');

  // A deal without a delivery still materializes both lists.
  const open = await getJson('/api/deals/2');
  assert.deepEqual(open.body.deal.milestones[0].evidence_items, []);
  assert.deepEqual(open.body.deal.milestones[0].delivery_files, []);
});
