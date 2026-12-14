import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  DEFAULT_CONTRACT_ADDRESS,
  LIMITS,
  WRITE_METHODS,
  checkAddress,
  checkDeliveryUrl,
  createAgentEscrowClient,
  genToWei,
  normalizeDeliveryFiles,
  normalizeExtraEvidenceUrls,
  normalizeMilestones,
  parseDuration,
  toChecksumAddress,
  weiToGen,
} from '../src/index.js';
import { run } from '../src/cli.js';
import {
  STATS, buyerStatsFixture, dealFixture, sellerStatsFixture,
} from './fixtures.mjs';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
const SELLER = '0x1111111111111111111111111111111111111111';
const BUYER = '0x2222222222222222222222222222222222222222';

function fakeClients() {
  const calls = { reads: [], writes: [], waits: [] };
  const readClient = {
    async readContract(call) {
      calls.reads.push(call);
      if (call.functionName === 'get_stats') return JSON.stringify(STATS);
      if (call.functionName === 'get_deal') {
        return dealFixture(Number(call.args[0]));
      }
      if (call.functionName === 'get_seller_stats') {
        return JSON.stringify(sellerStatsFixture(call.args[0]));
      }
      if (call.functionName === 'get_buyer_stats') {
        return JSON.stringify(buyerStatsFixture(call.args[0]));
      }
      if (call.functionName === 'get_activity_count') return 7n;
      if (call.functionName === 'get_deal_count') return 3n;
      if (call.functionName === 'get_total_locked') return genToWei('1.5');
      return '[]';
    },
    async waitForTransactionReceipt(call) {
      calls.waits.push(call);
      return {
        status: 7,
        statusName: 'FINALIZED',
        resultName: 'MAJORITY_AGREE',
        txExecutionResult: 1,
        txExecutionResultName: 'FINISHED_WITH_RETURN',
      };
    },
  };
  const writeClient = {
    async estimateTransactionFeesForWrite() {
      return { distribution: 'd', messageAllocations: [], feeValue: 7n };
    },
    async estimateTransactionFees() {
      return { distribution: 'g', feeValue: 3n };
    },
    async writeContract(call) {
      calls.writes.push(call);
      return '0xabababababababababababababababababababababababababababababababab';
    },
  };
  return { calls, readClient, writeClient };
}

function clientWithAccount() {
  const fakes = fakeClients();
  const client = new AgentEscrowClient({
    contractAddress: CONTRACT,
    account: { address: BUYER },
    readClient: fakes.readClient,
    writeClient: fakes.writeClient,
  });
  return { client, ...fakes };
}

test('amount and duration parsing are exact', () => {
  assert.equal(genToWei('0.01'), 10_000_000_000_000_000n);
  assert.equal(genToWei('1.5'), 1_500_000_000_000_000_000n);
  assert.equal(weiToGen(1_500_000_000_000_000_000n), '1.5');
  assert.equal(parseDuration('7d'), 604800);
  assert.equal(parseDuration('72h'), 259200);
  assert.equal(parseDuration(3600), 3600);
  assert.throws(() => genToWei('0.0000000000000000001'), /18 decimal/);
  assert.throws(() => genToWei('-1'), /decimal GEN/);
  assert.throws(() => parseDuration('1w'), /duration/);
});

test('milestones must sum to the escrow and clear the minimum', () => {
  const { milestones, totalWei } = normalizeMilestones([
    { title: 'Draft', criteria: 'Outline', amountGen: '0.05' },
    { title: 'Final', criteria: 'Full text', amountGen: '0.05' },
  ], genToWei('0.1'));
  assert.equal(totalWei, genToWei('0.1'));
  assert.equal(milestones[0].amount_wei, '50000000000000000');
  assert.throws(
    () => normalizeMilestones(
      [{ title: 'A', criteria: 'B', amountGen: '0.05' }],
      genToWei('0.1'),
    ),
    /sum to/,
  );
  assert.throws(
    () => normalizeMilestones(
      [{ title: 'A', criteria: 'B', amountGen: '0.0005' }],
    ),
    /milestone minimum/,
  );
});

test('reads parse JSON strings and pass pagination through', async () => {
  const { client, calls } = clientWithAccount();
  assert.deepEqual(await client.stats(), STATS);
  assert.deepEqual(await client.deal(2), dealFixture(2));
  await client.openDeals({ offset: 5, limit: 10 });
  const open = calls.reads.at(-1);
  assert.equal(open.functionName, 'get_open_deals_page');
  assert.deepEqual(open.args, [5n, 10n]);
});

test('createDeal plan carries exact args and value; write waits', async () => {
  const { client, calls } = clientWithAccount();
  const plan = client.planWrite('createDeal', {
    seller: SELLER,
    title: 'Landing page',
    criteria: 'Hero, pricing, signup form',
    amountGen: '0.1',
    deliveryWindow: '7d',
    reviewWindow: '3d',
  });
  assert.equal(plan.functionName, 'create_deal');
  assert.equal(plan.valueWei, '100000000000000000');
  assert.equal(plan.valueGen, '0.1');
  assert.deepEqual(plan.args, [
    SELLER, 'Landing page', 'Hero, pricing, signup form', '604800', '259200',
  ]);

  const result = await client.createDeal({
    seller: SELLER,
    title: 'Landing page',
    criteria: 'Hero, pricing, signup form',
    amountGen: '0.1',
  });
  assert.equal(result.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.writes[0].value, genToWei('0.1'));
  assert.equal(calls.writes[0].fees.feeValue, 7n);
  assert.equal(calls.waits.length, 1);
  assert.equal(calls.waits[0].waitUntil, 'finalized');
});

test('open deal picks the requirements signature only with a floor', () => {
  const { client } = clientWithAccount();
  const base = {
    title: 'Research brief',
    criteria: 'Ten sources, cited',
    milestones: [{ title: 'Brief', criteria: 'Ten sources', amountGen: '0.2' }],
  };
  assert.equal(client.planWrite('createOpenDeal', base).functionName, 'create_open_deal');
  assert.equal(
    client.planWrite('createOpenDeal', { ...base, listingWindow: '14d' }).functionName,
    'create_open_deal_with_listing_window',
  );
  const floored = client.planWrite('createOpenDeal', {
    ...base,
    requirements: { minCompleted: 3, minWeightedAvg: 80 },
  });
  assert.equal(floored.functionName, 'create_open_deal_with_requirements');
  assert.deepEqual(floored.args.slice(-4), ['3', '80', '0', '0']);
});

test('validation mirrors contract limits before signing', () => {
  const { client } = clientWithAccount();
  assert.throws(
    () => client.planWrite('createDeal', {
      seller: SELLER, title: 'T', criteria: 'C', amountGen: '0.001',
    }),
    /0\.01 GEN minimum/,
  );
  assert.throws(
    () => client.planWrite('createDeal', {
      seller: '0x123', title: 'T', criteria: 'C', amountGen: '0.1',
    }),
    /40 hex/,
  );
  assert.throws(
    () => client.planWrite('submitDelivery', {
      dealId: 0, url: 'http://example.com/', note: '',
    }),
    /https/,
  );
  assert.throws(
    () => client.planWrite('proposeSettlement', { dealId: 0, sellerPercent: 101 }),
    /0 and 100/,
  );
  assert.throws(() => client.planWrite('nope', {}), /unknown write method/);
});

test('read-only client refuses writes', async () => {
  const { readClient } = fakeClients();
  const client = new AgentEscrowClient({
    contractAddress: CONTRACT,
    readClient,
  });
  await assert.rejects(() => client.acceptOpenDeal(0), /read-only/);
});

test('factory builds clients from an injected sdk and key', async () => {
  const seen = [];
  const sdk = {
    chains: { studioDevnet: { id: 61997 } },
    createAccount: (key) => ({ address: BUYER, keyLength: key.length }),
    createClient: (options) => {
      seen.push(options);
      return {
        async readContract() { return JSON.stringify(STATS); },
        async waitForTransactionReceipt() { return {}; },
      };
    },
  };
  const client = await createAgentEscrowClient({
    sdk,
    privateKey: '11'.repeat(32),
  });
  assert.equal(client.address, BUYER);
  assert.equal(seen.length, 2); // read + write clients
  assert.deepEqual(await client.stats(), STATS);
  await assert.rejects(
    () => createAgentEscrowClient({ sdk, privateKey: 'xyz' }),
    /32-byte/,
  );
});

test('CLI write without --yes prints a plan and reads no key', async () => {
  let factoryCalled = false;
  let out = '';
  const code = await run(
    [
      'create', '--seller', SELLER, '--title', 'T', '--criteria', 'C',
      '--amount-gen', '0.1',
    ],
    {
      env: {},
      stdout: (text) => { out += text; },
      stderr: () => {},
      clientFactory: async () => {
        factoryCalled = true;
        throw new Error('plan-only path must not build a chain client');
      },
    },
  );
  assert.equal(code, 0);
  assert.equal(factoryCalled, false);
  const parsed = JSON.parse(out);
  assert.equal(parsed.sent, false);
  assert.equal(parsed.plan.functionName, 'create_deal');
  assert.equal(parsed.plan._args, undefined);
});

test('CLI --yes without a key refuses; --yes with a key sends', async () => {
  const { client, calls } = clientWithAccount();
  let err = '';
  const refused = await run(['accept-open', '--deal-id', '0', '--yes'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => client,
  });
  assert.equal(refused, 1);
  assert.match(err, /AGENT_ESCROW_PRIVATE_KEY is not set/);
  assert.equal(calls.writes.length, 0);

  let out = '';
  const sent = await run(['accept-open', '--deal-id', '0', '--yes'], {
    env: { AGENT_ESCROW_PRIVATE_KEY: '11'.repeat(32) },
    stdout: (text) => { out += text; },
    stderr: () => {},
    clientFactory: async () => client,
  });
  assert.equal(sent, 0);
  assert.equal(JSON.parse(out).sent, true);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.writes[0].functionName, 'accept_open_deal');
});

test('CLI rejects contradictory and unknown input as JSON errors', async () => {
  let err = '';
  const code = await run(['accept-open', '--deal-id', '0', '--yes', '--dry-run'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => { throw new Error('must not be called'); },
  });
  assert.equal(code, 2);
  assert.match(err, /cannot be combined/);

  err = '';
  const unknown = await run(['bogus'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => clientWithAccount().client,
  });
  assert.equal(unknown, 2);
  assert.match(err, /unknown command/);

  err = '';
  const typo = await run(['stats', '--limt', '5'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => { throw new Error('must not be called'); },
  });
  assert.equal(typo, 2);
  assert.match(err, /--limt is not an option/);
});

const HASH_A = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const HASH_B = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

test('submitDeliveryWithEvidence plan carries the exact contract args', async () => {
  const { client, calls } = clientWithAccount();
  const input = {
    dealId: 3,
    milestoneIndex: 1,
    url: 'https://example.com/report',
    note: 'Report plus sources',
    extraUrls: [
      'https://example.com/report/sources',
      'https://example.com/report/demo?build=7',
    ],
    files: [
      { name: 'market-report.csv', sha256: HASH_A.toUpperCase() },
      { name: 'notes final.pdf', sha256: ` ${HASH_B} ` },
    ],
  };
  const plan = client.planWrite('submitDeliveryWithEvidence', input);
  assert.equal(plan.functionName, 'submit_delivery_with_evidence');
  assert.equal(plan.valueWei, '0');
  assert.deepEqual(plan.args, [
    '3',
    '1',
    'https://example.com/report',
    'Report plus sources',
    JSON.stringify([
      'https://example.com/report/sources',
      'https://example.com/report/demo?build=7',
    ]),
    // Hashes fold to lowercase and trim, like the contract.
    JSON.stringify([
      { name: 'market-report.csv', sha256: HASH_A },
      { name: 'notes final.pdf', sha256: HASH_B },
    ]),
  ]);
  assert.ok(WRITE_METHODS.includes('submitDeliveryWithEvidence'));

  // Empty evidence lists still call the richer function, with
  // empty JSON arrays the contract accepts.
  const bare = client.planWrite('submitDeliveryWithEvidence', {
    dealId: 3, url: 'https://example.com/report',
  });
  assert.deepEqual(bare.args.slice(3), ['', '[]', '[]']);

  const result = await client.submitDeliveryWithEvidence(input);
  assert.equal(result.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.writes[0].functionName, 'submit_delivery_with_evidence');
  assert.deepEqual(calls.writes[0].args.slice(0, 2), [3n, 1n]);
});

test('evidence validation mirrors the contract before signing', () => {
  const { client } = clientWithAccount();
  const base = { dealId: 0, url: 'https://example.com/report' };
  const plan = (extra) => () => client.planWrite(
    'submitDeliveryWithEvidence', { ...base, ...extra },
  );

  // Count caps: 4 extra pages, 5 file commitments.
  assert.throws(plan({
    extraUrls: [1, 2, 3, 4, 5].map((n) => `https://example.com/p${n}`),
  }), /at most 4 extra evidence pages/);
  assert.throws(plan({
    files: [1, 2, 3, 4, 5, 6].map((n) => ({
      name: `f${n}.bin`, sha256: n.toString(16).padStart(64, '0'),
    })),
  }), /at most 5 file commitments/);

  // Duplicates reject instead of dropping: of the primary, of
  // each other, of a file name, of a file hash (case-folded).
  assert.throws(plan({ extraUrls: ['https://example.com/report'] }), /must not repeat/);
  assert.throws(plan({
    extraUrls: ['https://example.com/a', ' https://example.com/a '],
  }), /must not repeat/);
  assert.throws(plan({
    files: [
      { name: 'a.bin', sha256: HASH_A },
      { name: 'a.bin', sha256: HASH_B },
    ],
  }), /must not repeat a name/);
  assert.throws(plan({
    files: [
      { name: 'a.bin', sha256: HASH_A },
      { name: 'b.bin', sha256: HASH_A.toUpperCase() },
    ],
  }), /must not repeat a sha256/);

  // Extra pages are validated exactly like the primary.
  for (const bad of [
    'http://example.com/a',
    'https://user:pass@example.com/a',
    'https://localhost/a',
    'https://127.0.0.1/a',
    'https://192.168.1.10/a',
    'https://[::1]/a',
    'https://example.com/a b',
    `https://example.com/${'a'.repeat(500)}`,
    42,
  ]) {
    assert.throws(plan({ extraUrls: [bad] }), /extraUrls\[0\]/, String(bad));
  }
  assert.throws(plan({ extraUrls: 'https://example.com/a' }), /must be an array/);
  assert.throws(
    () => client.planWrite('submitDelivery', { dealId: 0, url: 'https://localhost/x' }),
    /host must be a public domain name/,
  );

  // File name and hash rules.
  for (const [files, pattern] of [
    [[{ name: 'dir/file.bin', sha256: HASH_A }], /path separators/],
    [[{ name: 'dir\\file.bin', sha256: HASH_A }], /path separators/],
    [[{ name: '', sha256: HASH_A }], /name is required/],
    [[{ name: '\u200b\u200c', sha256: HASH_A }], /name is required/],
    [[{ name: 'n'.repeat(121), sha256: HASH_A }], /at most 120 characters/],
    [[{ name: 42, sha256: HASH_A }], /name must be text/],
    [[{ name: 'a.bin', sha256: HASH_A.slice(0, 63) }], /64 hex/],
    [[{ name: 'a.bin', sha256: `${HASH_A}0` }], /64 hex/],
    [[{ name: 'a.bin', sha256: 'z'.repeat(64) }], /64 hex/],
    [[{ name: 'a.bin', sha256: 42 }], /sha256 must be text/],
    [['a.bin'], /must be a \{name, sha256\} object/],
  ]) {
    assert.throws(plan({ files }), pattern, JSON.stringify(files));
  }
  assert.throws(plan({ files: { name: 'a.bin', sha256: HASH_A } }), /must be an array/);
  assert.throws(plan({ note: 'n'.repeat(1001) }), /note must be at most 1000/);

  // The exported normalizers agree with the plan path.
  assert.deepEqual(
    normalizeExtraEvidenceUrls(base.url, ['https://example.com/a']),
    ['https://example.com/a'],
  );
  assert.deepEqual(normalizeExtraEvidenceUrls(base.url), []);
  assert.deepEqual(
    normalizeDeliveryFiles([{ name: ' a.bin ', sha256: HASH_A.toUpperCase() }]),
    [{ name: 'a.bin', sha256: HASH_A }],
  );
  assert.deepEqual(normalizeDeliveryFiles(), []);
  // Interface 30: names duplicate-check case-insensitively
  // in canonical Unicode form, and a decomposed name
  // plans as the composed spelling the contract stores.
  assert.deepEqual(
    normalizeDeliveryFiles([
      { name: 'cafe\u0301.pdf', sha256: HASH_A },
    ]),
    [{ name: 'caf\u00e9.pdf', sha256: HASH_A }],
  );
  for (const pair of [
    [{ name: 'Report.pdf', sha256: HASH_A },
      { name: 'report.pdf', sha256: HASH_B }],
    [{ name: 'caf\u00e9.pdf', sha256: HASH_A },
      { name: 'cafe\u0301.pdf', sha256: HASH_B }],
  ]) {
    assert.throws(
      () => normalizeDeliveryFiles(pair),
      (error) => error.code === 'bad_files',
    );
  }
});

test('CLI deliver collects repeatable evidence flags, plan-only by default', async () => {
  let out = '';
  const code = await run(
    [
      'deliver', '--deal-id', '3', '--url', 'https://example.com/report',
      '--note', 'Done',
      '--extra-url', 'https://example.com/report/sources',
      '--extra-url', 'https://example.com/report/demo',
      '--file', `market-report.csv:${HASH_A}`,
      '--file', `notes final.pdf:${HASH_B}`,
    ],
    {
      env: {},
      stdout: (text) => { out += text; },
      stderr: () => {},
      clientFactory: async () => {
        throw new Error('plan-only path must not build a chain client');
      },
    },
  );
  assert.equal(code, 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.sent, false);
  assert.equal(parsed.plan.functionName, 'submit_delivery_with_evidence');
  assert.deepEqual(JSON.parse(parsed.plan.args[4]), [
    'https://example.com/report/sources',
    'https://example.com/report/demo',
  ]);
  assert.deepEqual(JSON.parse(parsed.plan.args[5]), [
    { name: 'market-report.csv', sha256: HASH_A },
    { name: 'notes final.pdf', sha256: HASH_B },
  ]);

  // Without evidence flags, deliver is still the plain call.
  out = '';
  const plain = await run(
    ['deliver', '--deal-id', '3', '--url', 'https://example.com/report'],
    {
      env: {},
      stdout: (text) => { out += text; },
      stderr: () => {},
      clientFactory: async () => {
        throw new Error('plan-only path must not build a chain client');
      },
    },
  );
  assert.equal(plain, 0);
  assert.equal(JSON.parse(out).plan.functionName, 'submit_delivery');
});

test('CLI deliver --yes sends the evidence call; bad flags refuse', async () => {
  const { client, calls } = clientWithAccount();
  let out = '';
  const sent = await run(
    [
      'deliver', '--deal-id', '3', '--url', 'https://example.com/report',
      '--file', `market-report.csv:${HASH_A}`, '--yes',
    ],
    {
      env: { AGENT_ESCROW_PRIVATE_KEY: '11'.repeat(32) },
      stdout: (text) => { out += text; },
      stderr: () => {},
      clientFactory: async () => client,
    },
  );
  assert.equal(sent, 0);
  assert.equal(JSON.parse(out).sent, true);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.writes[0].functionName, 'submit_delivery_with_evidence');

  const refused = async (argv, pattern) => {
    let err = '';
    const code = await run(argv, {
      env: {},
      stdout: () => {},
      stderr: (text) => { err += text; },
      clientFactory: async () => { throw new Error('must not be called'); },
    });
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, pattern, argv.join(' '));
  };
  // --file without name:sha256, and with a malformed hash.
  await refused(
    ['deliver', '--deal-id', '3', '--url', 'https://example.com/r',
      '--file', 'market-report.csv'],
    /--file must be name:sha256/,
  );
  await refused(
    ['deliver', '--deal-id', '3', '--url', 'https://example.com/r',
      '--file', 'market-report.csv:xyz'],
    /64 hex/,
  );
  // Too many extra pages, caught at plan time.
  await refused(
    ['deliver', '--deal-id', '3', '--url', 'https://example.com/r',
      '--extra-url', 'https://example.com/1',
      '--extra-url', 'https://example.com/2',
      '--extra-url', 'https://example.com/3',
      '--extra-url', 'https://example.com/4',
      '--extra-url', 'https://example.com/5'],
    /at most 4 extra evidence pages/,
  );
  // Evidence flags belong to deliver only; other flags still
  // refuse a second use.
  await refused(['stats', '--extra-url', 'https://example.com/a'], /not an option/);
  await refused(
    ['deliver', '--deal-id', '3', '--deal-id', '4',
      '--url', 'https://example.com/r'],
    /--deal-id was given twice/,
  );
});

test('mixed-case addresses must carry a valid EIP-55 checksum', () => {
  // EIP-55 reference vectors plus the live deployment address.
  for (const good of [
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
    '0x52908400098527886E0F7030069857D2E4169EE7',
    '0x8617E340B3D01FA5F11F306F4090FD50E238070D',
    '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe',
    DEFAULT_CONTRACT_ADDRESS,
  ]) {
    assert.equal(checkAddress(good), good);
    assert.equal(toChecksumAddress(good.toLowerCase()), good);
  }
  // All-lower / all-upper carry no checksum and stay accepted.
  assert.equal(
    checkAddress('0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359'),
    '0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359',
  );
  assert.equal(
    checkAddress('0xFB6916095CA1DF60BB79CE92CE3EA74C37C5D359'),
    '0xFB6916095CA1DF60BB79CE92CE3EA74C37C5D359',
  );
  // One flipped letter case breaks the checksum: reject, in
  // every position an address is taken.
  const badChecksum = '0xFb6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
  assert.throws(() => checkAddress(badChecksum), /EIP-55 checksum/);
  const { client } = clientWithAccount();
  assert.throws(
    () => client.planWrite('createDeal', {
      seller: badChecksum, title: 'T', criteria: 'C', amountGen: '0.1',
    }),
    /EIP-55 checksum/,
  );
  assert.throws(
    () => new AgentEscrowClient({ contractAddress: badChecksum }),
    /EIP-55 checksum/,
  );
  assert.throws(() => client.sellerStats(badChecksum), /EIP-55 checksum/);
  assert.throws(() => checkAddress(42), AgentEscrowError);
  assert.throws(() => checkAddress(null), AgentEscrowError);
});

test('missing required numbers never silently become zero', () => {
  const { client } = clientWithAccount();
  const missing = [
    ['acceptDelivery', { dealId: 1 }],
    ['acceptDelivery', { dealId: 1, expectedDeliveryVersion: '' }],
    ['acceptDelivery', { dealId: 1, expectedDeliveryVersion: null }],
    ['acceptDelivery', { dealId: 1, expectedDeliveryVersion: true }],
    ['requestRevision', { dealId: 1, note: 'again' }],
    ['disputeDelivery', { dealId: 1, expectedDeliveryVersion: ' ' }],
    ['acceptSettlement', { dealId: 1, expectedPercent: 50 }],
    ['acceptSettlement', { dealId: 1, expectedSettlementNonce: 2 }],
    ['acceptSettlement', {
      dealId: 1, expectedPercent: '', expectedSettlementNonce: null,
    }],
    ['proposeSettlement', { dealId: 1 }],
    ['proposeSettlement', { dealId: 1, sellerPercent: '' }],
    ['proposeSettlement', { dealId: 1, sellerPercent: null }],
    ['proposeSettlement', { dealId: 1, sellerPercent: true }],
    ['acceptDeal', {}],
    ['acceptDeal', { dealId: '' }],
    ['acceptDeal', { dealId: null }],
    ['acceptDeal', { dealId: '0x10' }],
    ['acceptDeal', { dealId: 1.5 }],
    ['acceptDeal', { dealId: -1 }],
    ['submitDelivery', {
      dealId: 1, milestoneIndex: null, url: 'https://example.com/x',
    }],
    ['createDeal', { seller: SELLER, title: 'T', criteria: 'C' }],
    ['createDeal', {
      seller: SELLER, title: 'T', criteria: 'C',
      amountGen: '0.1', amountWei: 100000000000000000n,
    }],
    ['createDeal', {
      seller: SELLER, title: 'T', criteria: 'C', amountWei: '',
    }],
    ['createDeal', {
      seller: SELLER, title: 'T', criteria: 'C',
      amountGen: '0.1', deliveryWindow: null,
    }],
    ['extendDeliveryDeadline', { dealId: 1 }],
    ['extendDeliveryDeadline', { dealId: 1, extension: null }],
    ['extendDeliveryDeadline', {
      dealId: 1, extension: '3d', extensionSeconds: 259200,
    }],
  ];
  for (const [method, input] of missing) {
    assert.throws(
      () => client.planWrite(method, input),
      AgentEscrowError,
      `${method} ${JSON.stringify(input, (_k, v) => (typeof v === 'bigint' ? String(v) : v))}`,
    );
  }
  // Explicit zeros that are real values still work.
  assert.deepEqual(
    client.planWrite('acceptDelivery', {
      dealId: 0, expectedDeliveryVersion: 0,
    }).args,
    ['0', '0', '0'],
  );
  assert.deepEqual(
    client.planWrite('proposeSettlement', { dealId: 0, sellerPercent: 0 }).args,
    ['0', '0', '0'],
  );
  // Reads and pagination are just as strict.
  assert.throws(() => client.deal(''), AgentEscrowError);
  assert.throws(() => client.deal(null), AgentEscrowError);
  assert.throws(() => client.deals({ offset: null }), AgentEscrowError);
  assert.throws(() => client.deals({ limit: '' }), AgentEscrowError);
  assert.throws(() => client.deals(null), AgentEscrowError);
});

test('unknown fields are rejected everywhere, not ignored', () => {
  const { client } = clientWithAccount();
  const base = {
    seller: SELLER, title: 'T', criteria: 'C', amountGen: '0.1',
  };
  // A typo'd amount field used to plan with the other amount.
  assert.throws(
    () => client.planWrite('createDeal', { ...base, amountgen: '5' }),
    /unknown field "amountgen"/,
  );
  assert.throws(
    () => client.planWrite('acceptDeal', { dealId: 1, dealid: 2 }),
    /unknown field "dealid"/,
  );
  assert.throws(
    () => client.planWrite('createOpenDeal', {
      title: 'T', criteria: 'C',
      milestones: [{ title: 'A', criteria: 'B', amountGen: '0.1' }],
      requirements: { minComplete: 3 },
    }),
    /unknown field "minComplete" in requirements/,
  );
  assert.throws(
    () => client.planWrite('createOpenDeal', {
      title: 'T', criteria: 'C', amountGen: '0.1',
      requirements: { minCompleted: null },
    }),
    AgentEscrowError,
  );
  assert.throws(
    () => client.planWrite('createOpenDeal', {
      title: 'T', criteria: 'C', amountGen: '0.1',
      requirements: { minSuccessfulScoredAmountWei: -5n },
    }),
    AgentEscrowError,
  );
  assert.throws(
    () => normalizeMilestones([
      { title: 'A', criteria: 'B', amountGen: '0.1', amountgen: '9' },
    ]),
    /unknown field "amountgen"/,
  );
  assert.throws(
    () => normalizeDeliveryFiles([{ name: 'a', sha256: HASH_A, size: 3 }]),
    /unknown field "size"/,
  );
  assert.throws(() => normalizeDeliveryFiles(null), AgentEscrowError);
  assert.throws(
    () => normalizeExtraEvidenceUrls('https://example.com/a', null),
    AgentEscrowError,
  );
  assert.throws(
    () => new AgentEscrowClient({ contractAdress: CONTRACT }),
    /unknown field "contractAdress"/,
  );
  assert.throws(() => client.deals({ offset: 0, limt: 5 }), /unknown field/);
  assert.throws(() => client.planWrite('acceptDeal', null), AgentEscrowError);
  assert.throws(() => client.planWrite('acceptDeal', [1]), AgentEscrowError);
});

test('clarke has no default contract; studio-next keeps its own', async () => {
  assert.equal(new AgentEscrowClient().contractAddress, DEFAULT_CONTRACT_ADDRESS);
  assert.throws(
    () => new AgentEscrowClient({ network: 'clarke' }),
    /no known Agent Escrow deployment on clarke/,
  );
  const explicit = new AgentEscrowClient({
    network: 'clarke',
    contractAddress: CONTRACT,
  });
  assert.equal(explicit.network.key, 'clarke');
  assert.equal(explicit.contractAddress, CONTRACT);
  await assert.rejects(
    () => createAgentEscrowClient({ network: 'clarke' }),
    /no known Agent Escrow deployment on clarke/,
  );
  // CLI: plan-only clarke without --contract refuses; with an
  // explicit contract it plans against that address.
  let err = '';
  const refused = await run(
    ['accept-open', '--deal-id', '0', '--network', 'clarke'],
    {
      env: {},
      stdout: () => {},
      stderr: (text) => { err += text; },
      clientFactory: async () => { throw new Error('must not be called'); },
    },
  );
  assert.equal(refused, 2);
  assert.match(err, /missing_contract/);
  let out = '';
  const planned = await run(
    [
      'accept-open', '--deal-id', '0', '--network', 'clarke',
      '--contract', CONTRACT,
    ],
    {
      env: {},
      stdout: (text) => { out += text; },
      stderr: () => {},
      clientFactory: async () => { throw new Error('must not be called'); },
    },
  );
  assert.equal(planned, 0);
  assert.equal(JSON.parse(out).plan.network, 'clarke');
  assert.equal(JSON.parse(out).plan.contractAddress, CONTRACT);
});

test('plan is JSON-serializable and execute re-validates it', async () => {
  const { client, calls } = clientWithAccount();
  const plan = client.planWrite('createDeal', {
    seller: SELLER, title: 'T', criteria: 'C', amountGen: '0.1',
  });
  const roundTripped = JSON.parse(JSON.stringify(plan));
  assert.deepEqual(roundTripped, plan);
  const result = await client.executePlan(roundTripped);
  assert.equal(result.succeeded, true);
  assert.equal(result.executionResult, 'FINISHED_WITH_RETURN');
  assert.equal(result.finalized, true);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.writes[0].value, genToWei('0.1'));
  assert.deepEqual(calls.writes[0].args.slice(3), [604800n, 259200n]);
  assert.equal(calls.waits[0].fullTransaction, true);

  const tampered = [
    { ...plan, network: 'clarke', chainId: 4221 },
    { ...plan, chainId: 4221 },
    { ...plan, from: SELLER },
    { ...plan, from: null },
    { ...plan, contractAddress: SELLER },
    { ...plan, method: 'acceptDeal' },
    { ...plan, functionName: 'accept_deal' },
    { ...plan, args: plan.args.slice(1) },
    { ...plan, argTypes: [...plan.argTypes].reverse() },
    { ...plan, args: [...plan.args.slice(0, 3), '0604800', plan.args[4]] },
    { ...plan, args: [...plan.args.slice(0, 3), '-1', plan.args[4]] },
    { ...plan, valueWei: '1', valueGen: '0.000000000000000001' },
    { ...plan, valueGen: '9.9' },
    { ...plan, valueWei: genToWei('0.2').toString(), valueGen: '0.2', extra: 1 },
    { ...plan, _args: [] },
  ];
  for (const bad of tampered) {
    await assert.rejects(
      () => client.executePlan(bad),
      AgentEscrowError,
      JSON.stringify(bad),
    );
  }
  assert.equal(calls.writes.length, 1); // nothing tampered was sent

  // Milestone amounts inside the args must add up to the value.
  const milestonePlan = client.planWrite('createMilestoneDeal', {
    seller: SELLER, title: 'T', criteria: 'C',
    milestones: [{ title: 'A', criteria: 'B', amountGen: '0.1' }],
  });
  await assert.rejects(
    () => client.executePlan({
      ...milestonePlan,
      valueWei: genToWei('0.2').toString(),
      valueGen: '0.2',
    }),
    /do not add up/,
  );
  // A non-payable plan carrying value is refused too.
  const acceptPlan = client.planWrite('acceptDeal', { dealId: 1 });
  await assert.rejects(
    () => client.executePlan({
      ...acceptPlan, valueWei: '5', valueGen: '0.000000000000000005',
    }),
    /carries no value/,
  );
});

test('wait failure after broadcast keeps the hash on the error', async () => {
  const { client, readClient } = clientWithAccount();
  readClient.waitForTransactionReceipt = async () => {
    throw new Error('RPC timed out');
  };
  const error = await client.acceptOpenDeal(0).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof AgentEscrowError);
  assert.equal(error.code, 'wait_failed');
  assert.equal(error.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(error.broadcast, true);
  assert.equal(error.succeeded, null);
  assert.match(error.explorerUrl, /\/tx\/0xabababababababababababababababababababababababababababababababab$/);
  assert.match(error.message, /0xabababababababababababababababababababababababababababababababab/);

  // The CLI surfaces the same hash in its error JSON, exit 1,
  // after the immediate broadcast line on stderr.
  let err = '';
  // Deal 1, not 0: deal 0's plan already broadcast through
  // this client, and a repeat would be refused as a duplicate.
  const code = await run(['accept-open', '--deal-id', '1', '--yes'], {
    env: { AGENT_ESCROW_PRIVATE_KEY: '11'.repeat(32) },
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => client,
  });
  assert.equal(code, 1);
  const payload = JSON.parse(err.slice(err.indexOf('\n') + 1));
  assert.equal(payload.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(payload.broadcast, true);
  assert.equal(payload.error, 'wait_failed');
});

test('finalized is not success: execution result decides', async () => {
  const { client, readClient } = clientWithAccount();
  const receipt = (fields) => async () => ({
    status: 7,
    statusName: 'FINALIZED',
    resultName: 'MAJORITY_AGREE',
    ...fields,
  });

  readClient.waitForTransactionReceipt = receipt({
    txExecutionResult: 2,
    txExecutionResultName: 'FINISHED_WITH_ERROR',
    consensus_data: {
      leader_receipt: [{ execution_result: 'deal is not open' }],
    },
  });
  const failed = await client.acceptOpenDeal(0).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(failed instanceof AgentEscrowError);
  assert.equal(failed.code, 'execution_failed');
  assert.equal(failed.succeeded, false);
  assert.equal(failed.executionResult, 'FINISHED_WITH_ERROR');
  assert.equal(failed.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(failed.broadcast, true);
  assert.match(failed.message, /deal is not open/);

  // CLI: nonzero exit, hash and outcome in the error JSON
  // (after the immediate broadcast line on stderr).
  let err = '';
  const code = await run(['accept-open', '--deal-id', '5', '--yes'], {
    env: { AGENT_ESCROW_PRIVATE_KEY: '11'.repeat(32) },
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => client,
  });
  assert.equal(code, 1);
  const payload = JSON.parse(err.slice(err.indexOf('\n') + 1));
  assert.equal(payload.succeeded, false);
  assert.equal(payload.executionResult, 'FINISHED_WITH_ERROR');
  assert.equal(payload.hash, '0xabababababababababababababababababababababababababababababababab');

  // Numeric-only and unknown results: 1 succeeds, a bare
  // finalized receipt with no execution result is unconfirmed.
  readClient.waitForTransactionReceipt = receipt({ txExecutionResult: 1 });
  const ok = await client.acceptOpenDeal(1);
  assert.equal(ok.succeeded, true);
  assert.equal(ok.executionResult, 'FINISHED_WITH_RETURN');

  readClient.waitForTransactionReceipt = receipt({});
  const unknown = await client.acceptOpenDeal(2).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(unknown.code, 'execution_unconfirmed');
  assert.equal(unknown.succeeded, null);
  assert.equal(unknown.hash, '0xabababababababababababababababababababababababababababababababab');

  readClient.waitForTransactionReceipt = receipt({
    txExecutionResultName: 'TIMEOUT',
  });
  await assert.rejects(() => client.acceptOpenDeal(3), /execution failed \(TIMEOUT\)/);

  // --no-wait reports the broadcast honestly: outcome unknown.
  const broadcastOnly = await client.acceptOpenDeal(4, { wait: false });
  assert.equal(broadcastOnly.broadcast, true);
  assert.equal(broadcastOnly.succeeded, null);
  assert.equal(broadcastOnly.executionResult, null);
  assert.equal(broadcastOnly.finalized, false);
});

test('open deal allows a single payment with empty milestones', async () => {
  const { client } = clientWithAccount();
  for (const input of [
    { title: 'T', criteria: 'C', milestones: [], amountGen: '0.2' },
    { title: 'T', criteria: 'C', milestones: '', amountGen: '0.2' },
    { title: 'T', criteria: 'C', amountGen: '0.2' },
    { title: 'T', criteria: 'C', amountWei: genToWei('0.2') },
  ]) {
    const plan = client.planWrite('createOpenDeal', input);
    assert.equal(plan.functionName, 'create_open_deal');
    assert.equal(plan.args[2], ''); // contract synthesizes one milestone
    assert.equal(plan.valueWei, genToWei('0.2').toString());
    assert.equal(plan.valueGen, '0.2');
  }
  // With a floor the requirements variant carries it too.
  const floored = client.planWrite('createOpenDeal', {
    title: 'T', criteria: 'C', amountGen: '0.2',
    requirements: { minCompleted: 2 },
  });
  assert.equal(floored.functionName, 'create_open_deal_with_requirements');
  assert.equal(floored.args[2], '');
  // Empty milestones without an amount, and empty milestones on
  // a seller milestone deal, still refuse.
  assert.throws(
    () => client.planWrite('createOpenDeal', {
      title: 'T', criteria: 'C', milestones: [],
    }),
    /needs amountGen or amountWei/,
  );
  assert.throws(
    () => client.planWrite('createMilestoneDeal', {
      seller: SELLER, title: 'T', criteria: 'C',
      milestones: [], amountGen: '0.2',
    }),
    /non-empty array/,
  );
  assert.throws(
    () => client.planWrite('createOpenDeal', {
      title: 'T', criteria: 'C', milestones: null, amountGen: '0.2',
    }),
    AgentEscrowError,
  );

  // CLI single-payment form, plan-only.
  let out = '';
  const code = await run(
    ['create-open', '--title', 'T', '--criteria', 'C', '--amount-gen', '0.2'],
    {
      env: {},
      stdout: (text) => { out += text; },
      stderr: () => {},
      clientFactory: async () => { throw new Error('must not be called'); },
    },
  );
  assert.equal(code, 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.plan.functionName, 'create_open_deal');
  assert.equal(parsed.plan.args[2], '');
  assert.equal(parsed.plan.valueGen, '0.2');
});

test('extend has a one-hour floor; weiToGen rejects negatives', () => {
  const { client } = clientWithAccount();
  assert.throws(
    () => client.planWrite('extendDeliveryDeadline', {
      dealId: 1, extension: '59m',
    }),
    /between 3600 and 7776000/,
  );
  assert.throws(
    () => client.planWrite('extendDeliveryDeadline', {
      dealId: 1, extension: 3599,
    }),
    /between 3600 and 7776000/,
  );
  assert.throws(
    () => client.planWrite('extendDeliveryDeadline', {
      dealId: 1, extension: '91d',
    }),
    /between 3600 and 7776000/,
  );
  assert.deepEqual(
    client.planWrite('extendDeliveryDeadline', {
      dealId: 1, extension: '1h',
    }).args,
    ['1', '0', '3600'],
  );
  assert.equal(weiToGen(0n), '0');
  assert.equal(weiToGen('1500000000000000000'), '1.5');
  for (const bad of [-1n, '-5', null, undefined, '', 1.5, true, '0x10']) {
    assert.throws(() => weiToGen(bad), AgentEscrowError, String(bad));
  }
});

test('lower-level failures surface as AgentEscrowError', async () => {
  const { client, readClient, writeClient } = clientWithAccount();
  readClient.readContract = async () => { throw new Error('RPC down'); };
  await assert.rejects(
    () => client.stats(),
    (error) => error instanceof AgentEscrowError
      && error.code === 'read_failed'
      && /RPC down/.test(error.message),
  );
  writeClient.writeContract = async () => { throw new Error('user rejected'); };
  const writeError = await client.acceptOpenDeal(0).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(writeError instanceof AgentEscrowError);
  assert.equal(writeError.code, 'write_failed');
  assert.equal(writeError.broadcast, false);
  assert.equal(writeError.hash, undefined);
  await assert.rejects(
    () => createAgentEscrowClient({
      privateKey: '11'.repeat(32),
      account: { address: BUYER },
    }),
    /only one of privateKey \/ account/,
  );
  await assert.rejects(
    () => createAgentEscrowClient({ networkk: 'clarke' }),
    /unknown field "networkk"/,
  );
});

test('pagination limit is bounded to 1-100 on every paged read', async () => {
  const { client, calls } = clientWithAccount();
  for (const limit of [1, 50, 100, '100']) {
    await client.openDeals({ limit });
    assert.equal(calls.reads.at(-1).args[1], BigInt(limit));
  }
  const readsBefore = calls.reads.length;
  for (const limit of [0, 101, 10_000, '0', '101']) {
    for (const page of [
      () => client.deals({ limit }),
      () => client.openDeals({ limit }),
      () => client.activity({ limit }),
      () => client.dealsByUser(BUYER, { limit }),
    ]) {
      assert.throws(
        page,
        (error) => error instanceof AgentEscrowError
          && error.code === 'bad_input'
          && /limit must be between 1 and 100/.test(error.message),
        `limit ${limit}`,
      );
    }
  }
  assert.equal(calls.reads.length, readsBefore); // nothing reached the chain

  // The CLI surfaces the same bound as a JSON error.
  let err = '';
  const code = await run(['open', '--limit', '101'], {
    env: {},
    stdout: () => {},
    stderr: (text) => { err += text; },
    clientFactory: async () => client,
  });
  assert.equal(code, 2);
  assert.equal(JSON.parse(err).error, 'bad_input');
});

test('intervalMs has a 500 ms floor; retries stay non-negative', async () => {
  const { client, calls } = clientWithAccount();
  for (const intervalMs of [0, 1, 499, -500, 500.5, '500']) {
    await assert.rejects(
      () => client.acceptOpenDeal(0, { intervalMs }),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_input'
        && /intervalMs must be an integer of at least 500/.test(error.message),
      `intervalMs ${intervalMs}`,
    );
  }
  await assert.rejects(
    () => client.acceptOpenDeal(0, { retries: -1 }),
    /retries must be a non-negative integer/,
  );
  assert.equal(calls.writes.length, 0);
  const result = await client.acceptOpenDeal(0, { intervalMs: 500 });
  assert.equal(result.succeeded, true);
  assert.equal(calls.waits.at(-1).interval, 500);
});

test('reads honor timeoutMs and AbortSignal', async () => {
  const { client, readClient, calls } = clientWithAccount();
  const hang = () => new Promise(() => {});
  readClient.readContract = hang;

  const timedOut = await client.stats({ timeoutMs: 20 }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(timedOut instanceof AgentEscrowError);
  assert.equal(timedOut.code, 'timeout');
  assert.match(timedOut.message, /read timed out after 20 ms/);

  const controller = new AbortController();
  const pending = client.deal(1, { signal: controller.signal }).then(
    () => null,
    (caught) => caught,
  );
  controller.abort();
  const aborted = await pending;
  assert.ok(aborted instanceof AgentEscrowError);
  assert.equal(aborted.code, 'aborted');

  // Already-aborted signal: the RPC layer is never touched.
  let touched = 0;
  readClient.readContract = async () => { touched += 1; return '{}'; };
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => client.stats({ signal: preAborted.signal }),
    (error) => error.code === 'aborted',
  );
  assert.equal(touched, 0);
  assert.equal(calls.reads.length, 0);

  // Malformed options fail closed, like every other input.
  for (const options of [
    { timeoutMs: 0 },
    { timeoutMs: -1 },
    { timeoutMs: 1.5 },
    { timeoutMs: '100' },
    { timeoutMs: null },
    { signal: {} },
    { signal: null },
    { timeout: 100 },
  ]) {
    await assert.rejects(
      () => client.stats(options),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_input',
      JSON.stringify(options),
    );
  }
  assert.equal(touched, 0);
});

test('write progress callbacks report each phase in order', async () => {
  const { client } = clientWithAccount();
  const events = [];
  const result = await client.acceptOpenDeal(0, {
    onBroadcast: (hash) => events.push(['broadcast-callback', hash]),
    onStatus: (event) => events.push([event.status, event.hash ?? null]),
  });
  assert.equal(result.succeeded, true);
  assert.deepEqual(events, [
    ['estimating_fees', null],
    ['broadcasting', null],
    ['broadcast', '0xabababababababababababababababababababababababababababababababab'],
    ['broadcast-callback', '0xabababababababababababababababababababababababababababababababab'],
    ['waiting_for_finalization', '0xabababababababababababababababababababababababababababababababab'],
    ['finalized', '0xabababababababababababababababababababababababababababababababab'],
  ]);

  // --no-wait shape: broadcast is the last word, outcome unknown.
  events.length = 0;
  const broadcastOnly = await client.acceptOpenDeal(1, {
    wait: false,
    onBroadcast: (hash) => events.push(['broadcast-callback', hash]),
    onStatus: (event) => events.push([event.status, event.hash ?? null]),
  });
  assert.equal(broadcastOnly.succeeded, null);
  assert.deepEqual(events.at(-1), ['broadcast-callback', '0xabababababababababababababababababababababababababababababababab']);
  assert.ok(!events.some(([status]) => status === 'finalized'));

  // A throwing progress hook cannot lose the result.
  const survived = await client.acceptOpenDeal(2, {
    onBroadcast: () => { throw new Error('hook bug'); },
    onStatus: () => { throw new Error('hook bug'); },
  });
  assert.equal(survived.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(survived.succeeded, true);

  await assert.rejects(
    () => client.acceptOpenDeal(0, { onBroadcast: 'yes' }),
    /onBroadcast must be a function/,
  );
  await assert.rejects(
    () => client.acceptOpenDeal(0, { onStatus: 42 }),
    /onStatus must be a function/,
  );
});

test('write timeout/abort before broadcast sends nothing', async () => {
  const { client, writeClient, calls } = clientWithAccount();
  let estimates = 0;
  writeClient.estimateTransactionFeesForWrite = () => {
    estimates += 1;
    return new Promise(() => {});
  };
  const timedOut = await client.acceptOpenDeal(0, { timeoutMs: 20 }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(timedOut instanceof AgentEscrowError);
  assert.equal(timedOut.code, 'timeout');
  assert.equal(timedOut.broadcast, false);
  assert.equal(timedOut.hash, undefined);
  assert.match(timedOut.message, /before broadcast; nothing was sent/);
  assert.equal(estimates, 1);
  assert.equal(calls.writes.length, 0);

  // Pre-aborted: not even the fee estimate runs.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => client.acceptOpenDeal(0, { signal: controller.signal }),
    (error) => error.code === 'aborted' && error.broadcast === false,
  );
  assert.equal(estimates, 1);
  assert.equal(calls.writes.length, 0);
});

test('write timeout while broadcasting is unconfirmed, not unsent', async () => {
  const { client, writeClient } = clientWithAccount();
  writeClient.writeContract = () => new Promise(() => {});
  let broadcastHash = null;
  const error = await client.acceptOpenDeal(0, {
    timeoutMs: 20,
    onBroadcast: (hash) => { broadcastHash = hash; },
  }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof AgentEscrowError);
  assert.equal(error.code, 'timeout');
  assert.equal(error.broadcast, false);
  assert.equal(error.unconfirmed, true);
  assert.equal(error.noRetry, true);
  assert.equal(error.hash, undefined);
  assert.match(error.message, /may or may not have been sent/);
  assert.equal(broadcastHash, null);
});

test('write timeout/abort while waiting keeps the hash', async () => {
  const { client, readClient } = clientWithAccount();
  readClient.waitForTransactionReceipt = () => new Promise(() => {});
  const seen = [];
  const timedOut = await client.acceptOpenDeal(0, {
    timeoutMs: 20,
    onBroadcast: (hash) => seen.push(hash),
  }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(timedOut instanceof AgentEscrowError);
  assert.equal(timedOut.code, 'timeout');
  assert.equal(timedOut.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(timedOut.broadcast, true);
  assert.equal(timedOut.succeeded, null);
  assert.equal(timedOut.unconfirmed, true);
  assert.equal(timedOut.noRetry, true);
  assert.match(timedOut.explorerUrl, /\/tx\/0xabababababababababababababababababababababababababababababababab$/);
  assert.match(timedOut.message, /track it by hash instead of resending/);
  assert.deepEqual(seen, ['0xabababababababababababababababababababababababababababababababab']); // caller learned the hash in time

  const controller = new AbortController();
  const pending = client.acceptOpenDeal(1, {
    signal: controller.signal,
  }).then(
    () => null,
    (caught) => caught,
  );
  // Let the broadcast land, then abort during the wait.
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  controller.abort();
  const aborted = await pending;
  assert.ok(aborted instanceof AgentEscrowError);
  assert.equal(aborted.code, 'aborted');
  assert.equal(aborted.hash, '0xabababababababababababababababababababababababababababababababab');
  assert.equal(aborted.broadcast, true);
  assert.equal(aborted.noRetry, true);
});

test('package exports hand-written types covering the public surface', () => {
  const pkg = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  assert.equal(pkg.types, './src/index.d.ts');
  assert.equal(pkg.exports['.'].types, './src/index.d.ts');
  assert.equal(pkg.exports['.'].default, './src/index.js');
  assert.deepEqual(Object.keys(pkg.exports['.']), ['types', 'default']);

  const types = readFileSync(
    new URL('../src/index.d.ts', import.meta.url),
    'utf8',
  );
  for (const name of [
    'interface Deal ', 'interface DealMilestone', 'interface Stats',
    'interface SellerStats', 'interface ActivityEntry',
    'interface Plan', 'interface WriteResult', 'type ErrorCode',
    'interface ReadOptions', 'interface WriteOptions',
    'onBroadcast', 'onStatus', 'timeoutMs', 'signal',
  ]) {
    assert.ok(types.includes(name), `index.d.ts mentions ${name}`);
  }
  // Every write method has a typed input in the map.
  for (const method of WRITE_METHODS) {
    assert.ok(types.includes(`${method}:`), `input type for ${method}`);
    assert.ok(types.includes(`${method}(`), `client method ${method}`);
  }
});

test('README error table and type union cover every error code', () => {
  const codes = [
    'agent_escrow_error', 'bad_address', 'bad_amount', 'bad_client',
    'bad_count', 'bad_files', 'bad_id', 'bad_input', 'bad_key',
    'bad_method', 'bad_milestones', 'bad_network', 'bad_percent',
    'bad_plan', 'bad_rpc_url', 'bad_sdk', 'bad_text', 'bad_url',
    'bad_window', 'execution_failed', 'execution_unconfirmed',
    'fee_estimate_failed', 'missing_contract', 'missing_dependency',
    'read_failed', 'read_only', 'wait_failed', 'write_failed',
    'duplicate_plan',
    'timeout', 'aborted', 'bad_args', 'missing_key',
  ];
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const types = readFileSync(
    new URL('../src/index.d.ts', import.meta.url),
    'utf8',
  );
  for (const code of codes) {
    assert.ok(readme.includes(`\`${code}\``), `README lists ${code}`);
    if (code !== 'bad_args' && code !== 'missing_key') {
      assert.ok(types.includes(`'${code}'`), `ErrorCode includes ${code}`);
    }
  }
  // And no code in the source is missing from the list above:
  // pull fail()/wrapError() codes straight out of the modules.
  const source = ['../src/index.js', '../src/cli.js']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
    .join('\n');
  const used = new Set(
    [...source.matchAll(/'(bad_[a-z_]+|missing_[a-z_]+|read_[a-z_]+|write_failed|wait_failed|fee_estimate_failed|execution_[a-z_]+)'/g)]
      .map((match) => match[1]),
  );
  for (const code of used) {
    assert.ok(codes.includes(code), `source code ${code} is documented`);
  }
});

test('format controls are rejected in stored text and URLs; joiners stay', () => {
  const { client } = clientWithAccount();
  const create = (title) => () => client.planWrite('createDeal', {
    seller: SELLER, title, criteria: 'C', amountGen: '0.1',
  });
  // The contract's rejection set: bidi embeddings/overrides/
  // isolates/marks, zero-width space, word joiner, invisible
  // operators, soft hyphen, BOM, tag characters, fillers and
  // C0/C1 controls other than tab/newline.
  const rejected = [
    0x202a, 0x202b, 0x202c, 0x202d, 0x202e, // bidi embeddings/override
    0x2066, 0x2067, 0x2068, 0x2069, // bidi isolates
    0x061c, 0x200e, 0x200f, // arabic letter mark, LRM, RLM
    0x200b, // zero-width space
    0x2060, 0x2061, 0x2062, 0x2063, 0x2064, // word joiner, invisible ops
    0x00ad, // soft hyphen
    0xfeff, // BOM
    0xe0001, 0xe0041, // language tag, tag character
    0x034f, 0x180e, 0x2800, 0x3164, // grapheme joiner, fillers
    0x0007, 0x000b, 0x001b, 0x007f, 0x0085, 0x009f, // C0/C1
  ];
  for (const code of rejected) {
    const char = String.fromCodePoint(code);
    assert.throws(
      create(`Title ${char}spoof`),
      /bidirectional or format control/,
      `U+${code.toString(16).toUpperCase()} in title`,
    );
  }
  // A BOM at the edge is rejected, not trimmed away.
  assert.throws(create('\uFEFFTitle'), /format control/);
  // ZWJ/ZWNJ, tab and newline are legitimate text.
  const joined = client.planWrite('createDeal', {
    seller: SELLER,
    title: 'Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645',
    criteria: 'line one\r\n\tline two',
    amountGen: '0.1',
  });
  assert.match(joined.args[1], /\u200D/);
  assert.match(joined.args[1], /\u200C/);
  assert.equal(joined.args[2], 'line one\n\tline two');
  // Optional text that is only invisible stores as empty, but
  // substantive text carrying a control is refused.
  const delivery = (note) => client.planWrite('submitDelivery', {
    dealId: 0, url: 'https://example.com/report', note,
  });
  assert.equal(delivery('\u202E\u200B').args[3], '');
  assert.throws(() => delivery('done \u202Eevil'), /format control/);
  // File names go through the same text check.
  assert.throws(
    () => normalizeDeliveryFiles([
      { name: 'report\u200B.csv', sha256: 'a'.repeat(64) },
    ]),
    /format control/,
  );
  // URLs: the same set, anywhere, including a leading BOM.
  for (const code of [0x202e, 0x2066, 0x061c, 0x200e, 0x200b, 0x2060,
    0x00ad, 0xfeff, 0xe0041, 0x0085]) {
    const char = String.fromCodePoint(code);
    assert.throws(
      () => checkDeliveryUrl(`https://example.com/rep${char}ort`),
      /bidirectional or format control/,
      `U+${code.toString(16).toUpperCase()} in url`,
    );
  }
  assert.throws(
    () => checkDeliveryUrl('\uFEFFhttps://example.com/report'),
    /format control/,
  );
  assert.throws(
    () => normalizeExtraEvidenceUrls('https://example.com/a', [
      'https://example.com/b\u202E',
    ]),
    /format control/,
  );
});

test('milestones JSON total length is capped at 32768 code points', () => {
  // Per-field caps pass (title 1, criteria 2000) but JSON
  // escaping doubles every quote, so the serialized form is
  // what crosses the contract cap.
  const quoted = (count) => Array.from({ length: count }, () => ({
    title: 'T', criteria: '"'.repeat(2000), amountGen: '0.01',
  }));
  const eight = normalizeMilestones(quoted(8));
  assert.ok([...JSON.stringify(eight.milestones)].length <= 32768);
  assert.throws(() => normalizeMilestones(quoted(9)), /32768/);
  const { client } = clientWithAccount();
  assert.throws(
    () => client.planWrite('createMilestoneDeal', {
      seller: SELLER, title: 'T', criteria: 'C', milestones: quoted(10),
    }),
    /32768/,
  );
  assert.equal(LIMITS.milestonesJsonChars, 32768);
});

test('seller equal to the buyer is refused when the client has an address', () => {
  const { client } = clientWithAccount(); // account is BUYER
  assert.throws(
    () => client.planWrite('createDeal', {
      seller: BUYER, title: 'T', criteria: 'C', amountGen: '0.1',
    }),
    /seller must differ from the buyer/,
  );
  assert.throws(
    () => client.planWrite('createMilestoneDeal', {
      seller: BUYER.toLowerCase(), title: 'T', criteria: 'C',
      milestones: [{ title: 'A', criteria: 'B', amountGen: '0.1' }],
    }),
    /seller must differ from the buyer/,
  );
  // Without an account there is no buyer to compare yet; the
  // plan still builds (checkPlan enforces it at execution).
  const { readClient } = fakeClients();
  const anonymous = new AgentEscrowClient({
    contractAddress: CONTRACT,
    readClient,
  });
  const plan = anonymous.planWrite('createDeal', {
    seller: BUYER, title: 'T', criteria: 'C', amountGen: '0.1',
  });
  assert.equal(plan.from, null);
  assert.equal(plan.args[0], BUYER);
});

test('checkPlan re-validates every field of a tampered plan', async () => {
  const { client, calls } = clientWithAccount();
  const badPlan = (plan, pattern) => assert.throws(
    () => client.checkPlan(plan),
    (error) => error instanceof AgentEscrowError
      && error.code === 'bad_plan'
      && pattern.test(error.message),
    JSON.stringify(plan.args),
  );
  const withArg = (plan, index, value) => ({
    ...plan,
    args: plan.args.map((arg, i) => (i === index ? value : arg)),
  });

  const deal = client.planWrite('createDeal', {
    seller: SELLER, title: 'T', criteria: 'C', amountGen: '0.1',
  });
  client.checkPlan(deal); // untampered passes
  badPlan(withArg(deal, 0, BUYER), /seller must differ/);
  badPlan(
    withArg(deal, 0, '0x0000000000000000000000000000000000000000'),
    /zero address/,
  );
  badPlan(withArg(deal, 1, 'x'.repeat(201)), /at most 200/);
  badPlan(withArg(deal, 1, '   '), /title is required/);
  badPlan(withArg(deal, 1, 'T\u202E'), /format control/);
  badPlan(withArg(deal, 1, ' T '), /canonical/);
  badPlan(withArg(deal, 2, 'x'.repeat(2001)), /at most 2000/);
  badPlan(withArg(deal, 2, ''), /criteria is required/);

  const open = client.planWrite('createOpenDeal', {
    title: 'T', criteria: 'C', amountGen: '0.1',
    requirements: { minCompleted: 3, minWeightedAvg: 80 },
  });
  assert.equal(open.functionName, 'create_open_deal_with_requirements');
  client.checkPlan(open);
  badPlan(withArg(open, 0, ''), /title is required/);
  badPlan(withArg(open, 6, '10001'), /minCompleted/);
  badPlan(withArg(open, 7, '101'), /minWeightedAvg/);
  badPlan(withArg(open, 8, '10001'), /minDistinctBuyers/);
  // At the caps is fine.
  client.checkPlan(withArg(withArg(withArg(open, 6, '10000'), 7, '100'), 8, '10000'));

  const milestoneDeal = client.planWrite('createMilestoneDeal', {
    seller: SELLER, title: 'T', criteria: 'C',
    milestones: [
      { title: 'A', criteria: 'B', amountGen: '0.05' },
      { title: 'D', criteria: 'E', amountGen: '0.05' },
    ],
  });
  client.checkPlan(milestoneDeal);
  const tamperMilestones = (mutate) => {
    const entries = JSON.parse(milestoneDeal.args[3]);
    mutate(entries);
    return withArg(milestoneDeal, 3, JSON.stringify(entries));
  };
  badPlan(tamperMilestones((e) => { e[0].title = ''; }), /milestone title/);
  badPlan(
    tamperMilestones((e) => { e[0].title = 'x'.repeat(201); }),
    /at most 200/,
  );
  badPlan(
    tamperMilestones((e) => { e[1].criteria = 'x'.repeat(2001); }),
    /at most 2000/,
  );
  badPlan(
    tamperMilestones((e) => { e[0].criteria = 'B\u200B'; }),
    /format control/,
  );
  // Below the milestone minimum while still summing to the value.
  badPlan(tamperMilestones((e) => {
    e[0].amount_wei = '500000000000000'; // 0.0005 GEN
    e[1].amount_wei = '99500000000000000';
  }), /milestone minimum/);
  badPlan(
    tamperMilestones((e) => { e[0].extra = 'x'; }),
    /unknown field/,
  );
  badPlan(
    withArg(milestoneDeal, 3, JSON.stringify(Array.from(
      { length: 9 },
      () => ({
        title: 'T',
        criteria: '"'.repeat(2000),
        amount_wei: '10000000000000000',
      }),
    ))),
    /32768/,
  );

  const delivery = client.planWrite('submitDelivery', {
    dealId: 0, url: 'https://example.com/report', note: 'done',
  });
  client.checkPlan(delivery);
  badPlan(withArg(delivery, 2, 'http://example.com/report'), /https/);
  badPlan(withArg(delivery, 2, 'https://127.0.0.1/report'), /public/);
  badPlan(
    withArg(delivery, 2, 'https://example.com/rep\u202Eort'),
    /format control/,
  );
  badPlan(withArg(delivery, 3, 'x'.repeat(1001)), /at most 1000/);
  badPlan(withArg(delivery, 3, '\u200B'), /canonical/);

  const evidence = client.planWrite('submitDeliveryWithEvidence', {
    dealId: 0,
    url: 'https://example.com/report',
    note: 'done',
    extraUrls: ['https://example.com/sources'],
    files: [{ name: 'data.csv', sha256: 'a'.repeat(64) }],
  });
  client.checkPlan(evidence);
  badPlan(
    withArg(evidence, 4, JSON.stringify(['https://example.com/report'])),
    /repeat/,
  );
  badPlan(
    withArg(evidence, 4, JSON.stringify(['https://localhost/x'])),
    /public/,
  );
  badPlan(withArg(evidence, 4, 'not json'), /not valid JSON/);
  badPlan(
    withArg(evidence, 5, JSON.stringify([
      { name: 'a/b.csv', sha256: 'a'.repeat(64) },
    ])),
    /path separators/,
  );
  badPlan(
    withArg(evidence, 5, JSON.stringify([
      { name: 'data.csv', sha256: 'A'.repeat(64) },
    ])),
    /canonical/,
  );
  badPlan(
    withArg(evidence, 5, JSON.stringify([
      { name: 'data.csv', sha256: 'xyz' },
    ])),
    /64 hex/,
  );

  const revision = client.planWrite('requestRevision', {
    dealId: 0, note: 'fix it', expectedDeliveryVersion: 1,
  });
  badPlan(withArg(revision, 2, ''), /note is required/);
  badPlan(withArg(revision, 2, 'x'.repeat(1001)), /at most 1000/);
  const dispute = client.planWrite('disputeDelivery', {
    dealId: 0, reason: 'wrong', expectedDeliveryVersion: 1,
  });
  badPlan(withArg(dispute, 2, 'x'.repeat(1001)), /at most 1000/);
  const response = client.planWrite('respondToDispute', {
    dealId: 0, response: 'as agreed',
  });
  badPlan(withArg(response, 2, '  '), /response is required/);

  // And executePlan sends nothing for a tampered plan.
  await assert.rejects(
    () => client.executePlan(withArg(deal, 1, 'x'.repeat(201))),
    (error) => error.code === 'bad_plan',
  );
  assert.equal(calls.writes.length, 0);
});

test('scalar counter reads and zero-address per-user reads', async () => {
  const { client, calls } = clientWithAccount();
  assert.equal(await client.activityCount(), 7n);
  assert.equal(calls.reads.at(-1).functionName, 'get_activity_count');
  assert.deepEqual(calls.reads.at(-1).args, []);
  assert.equal(await client.dealCount(), 3n);
  assert.equal(calls.reads.at(-1).functionName, 'get_deal_count');
  assert.equal(await client.totalLocked(), genToWei('1.5'));
  assert.equal(calls.reads.at(-1).functionName, 'get_total_locked');

  const zero = '0x0000000000000000000000000000000000000000';
  await client.sellerStats(zero);
  assert.equal(calls.reads.at(-1).functionName, 'get_seller_stats');
  assert.deepEqual(calls.reads.at(-1).args, [zero]);
  await client.buyerStats(zero);
  assert.equal(calls.reads.at(-1).functionName, 'get_buyer_stats');
  assert.deepEqual(calls.reads.at(-1).args, [zero]);
  await client.dealsByUser(zero, { offset: 0, limit: 10 });
  assert.equal(calls.reads.at(-1).functionName, 'get_deals_by_user_page');
  assert.deepEqual(calls.reads.at(-1).args, [zero, 0n, 10n]);
  // Malformed addresses still refuse before any read is sent.
  const before = calls.reads.length;
  assert.throws(() => client.sellerStats('0x123'), /40 hex/);
  assert.throws(() => client.buyerStats('0x123'), /40 hex/);
  assert.throws(() => client.dealsByUser('nope'), /40 hex/);
  assert.equal(calls.reads.length, before);
});

test('README warns the default deployment is the older v3 contract', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const head = readme.slice(0, 2000);
  assert.match(head, /Status warning/);
  assert.match(head, /v3 deployment/);
  assert.match(head, /new deployment/);
  assert.match(head, /not\*\* fully working out/);
  for (const name of ['activityCount()', 'dealCount()', 'totalLocked()']) {
    assert.ok(readme.includes(name), `README documents ${name}`);
  }
  const types = readFileSync(
    new URL('../src/index.d.ts', import.meta.url),
    'utf8',
  );
  for (const name of ['activityCount(', 'dealCount(', 'totalLocked(']) {
    assert.ok(types.includes(name), `index.d.ts declares ${name}`);
  }
});
