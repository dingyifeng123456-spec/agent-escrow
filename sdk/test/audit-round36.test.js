import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AgentEscrowClient,
  createAgentEscrowClient,
} from '../src/index.js';
import { commandHelp, run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

const SELLER = '0x1111111111111111111111111111111111111111';

async function capture(argv, options = {}) {
  let out = '';
  let err = '';
  const code = await run(argv, {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    ...options,
  });
  return { code, out, err };
}

test('v3 deal reads normalize the legacy numeric amount_wei', async () => {
  // The live v3 deployment returns amount_wei as a JSON
  // number beside the exact total_amount_wei string; the
  // read-shape validation must not reject every deal read
  // against the default deployment over that spelling.
  const legacy = dealFixture(0, { amount_wei: 100000000000000000 });
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async ({ functionName }) => (
        functionName === 'get_deal'
          ? JSON.stringify(legacy)
          : JSON.stringify([legacy])
      ),
    },
  });
  const deal = await client.deal(0);
  assert.equal(deal.amount_wei, '100000000000000000');
  const [listed] = await client.deals();
  assert.equal(listed.amount_wei, listed.total_amount_wei);
});

test('structured param names a real field, never prose', () => {
  const client = new AgentEscrowClient({});
  const paramOf = (fn) => {
    try {
      fn();
    } catch (error) {
      return error.param;
    }
    throw new Error('expected a throw');
  };
  assert.equal(paramOf(() => client.planWrite('createDeal', {
    seller: SELLER, title: 'T', criteria: 'C',
    amountGen: '0.1', bogus: 1,
  })), 'bogus');
  assert.equal(paramOf(() => client.planWrite('createDeal', {
    seller: SELLER, title: 'T', criteria: 'C', amountGen: '0.001',
  })), 'amountGen');
  assert.equal(paramOf(() => client.planWrite('createMilestoneDeal', {
    seller: SELLER, title: 'T', criteria: 'C',
    milestones: [{ title: 'a', criteria: 'b', amountGen: '0.05' }],
    amountGen: '0.1',
  })), 'milestones');
  assert.equal(paramOf(() => client.planWrite('nope', {})), 'method');
  assert.equal(
    paramOf(() => new AgentEscrowClient({ network: 'clark' })),
    'network',
  );
});

test('checkPlan refuses non-object and unknown-field plans as bad_plan', () => {
  const client = new AgentEscrowClient({
    account: { address: SELLER },
  });
  for (const plan of [null, 'plan', [], { bogus: 1 }]) {
    assert.throws(
      () => client.checkPlan(plan),
      (error) => error.code === 'bad_plan',
    );
  }
});

test('createAgentEscrowClient validates offline before loading genlayer-js', async () => {
  const readClient = { readContract: async () => '{}' };
  // A malformed key is bad_key even with no sdk injected and
  // nothing to load it from yet, not missing_dependency.
  await assert.rejects(
    createAgentEscrowClient({ readClient, privateKey: 'zz' }),
    (error) => error.code === 'bad_key' && error.param === 'privateKey',
  );
  // A malformed contract address surfaces before account
  // derivation touches the sdk.
  await assert.rejects(
    createAgentEscrowClient({
      readClient,
      contractAddress: 'not-an-address',
      privateKey: '11'.repeat(32),
      sdk: {
        createAccount: () => { throw new Error('must not be called'); },
      },
    }),
    (error) => error.code === 'bad_address'
      && error.param === 'contractAddress',
  );
});

test('CLI --note-file covers deliver and revise like other long text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-escrow-'));
  const notePath = join(dir, 'note.txt');
  writeFileSync(notePath, 'Fix the pricing table.\n');

  const revised = await capture([
    'revise', '--deal-id', '1', '--note-file', notePath,
    '--delivery-version', '1', '--dry-run',
  ]);
  assert.equal(revised.code, 0, revised.err);
  assert.match(revised.out, /Fix the pricing table\./);

  const delivered = await capture([
    'deliver', '--deal-id', '1',
    '--url', 'https://pages.example.org/report',
    '--note-file', notePath, '--dry-run',
  ]);
  assert.equal(delivered.code, 0, delivered.err);
  assert.match(delivered.out, /Fix the pricing table\./);

  const both = await capture([
    'revise', '--deal-id', '1', '--note', 'x',
    '--note-file', notePath, '--delivery-version', '1', '--dry-run',
  ]);
  assert.equal(both.code, 2);
  assert.equal(JSON.parse(both.err).param, 'note');
});

test('CLI help and key handling match what the parser accepts', async () => {
  // --read-retries is a read-only flag; write help must not
  // advertise it (the parser refuses it there).
  assert.doesNotMatch(commandHelp('create'), /--read-retries/);
  assert.match(commandHelp('stats'), /--read-retries/);
  assert.match(commandHelp('create'), /PRIVATE_KEY/);

  const version = await capture(['help', 'version']);
  assert.equal(version.code, 0, version.err);
  assert.match(version.out, /agent-escrow \d+\.\d+\.\d+/);
  const help = await capture(['help', 'help']);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /Read commands/);

  // An explicitly empty AGENT_ESCROW_PRIVATE_KEY must not
  // silently fall back to a generic PRIVATE_KEY.
  let factoryCalled = false;
  const empty = await capture(
    ['cancel', '--deal-id', '1', '--yes'],
    {
      env: {
        AGENT_ESCROW_PRIVATE_KEY: '',
        PRIVATE_KEY: '11'.repeat(32),
      },
      clientFactory: async () => {
        factoryCalled = true;
        throw new Error('must not be called');
      },
    },
  );
  assert.equal(factoryCalled, false);
  assert.equal(JSON.parse(empty.err).error, 'missing_key');

  // A malformed key in the environment is a usage error.
  const badKey = await capture(
    ['cancel', '--deal-id', '1', '--yes'],
    { env: { AGENT_ESCROW_PRIVATE_KEY: 'zz' } },
  );
  assert.equal(badKey.code, 2, badKey.err);
  const payload = JSON.parse(badKey.err);
  assert.equal(payload.error, 'bad_key');
  assert.equal(payload.param, 'privateKey');
});

test('CLI claimable echoes the canonical lowercase address', async () => {
  const checksummed = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';
  const result = await capture(
    ['claimable', '--address', checksummed],
    {
      clientFactory: async () => ({
        claimable: async () => 10000000000000000n,
      }),
    },
  );
  assert.equal(result.code, 0, result.err);
  const parsed = JSON.parse(result.out);
  assert.equal(parsed.address, checksummed.toLowerCase());
  assert.equal(parsed.claimable_gen, '0.01');
});

test('docs and types cover the current interface surface', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const sdkReadme = read('../README.md');
  assert.match(sdkReadme, /extendReviewDeadline/);
  assert.match(sdkReadme, /extend-review/);
  assert.match(sdkReadme, /--note-file/);
  assert.match(sdkReadme, /PRIVATE_KEY/);

  const types = read('../src/index.d.ts');
  assert.match(types, /interface_version 31/);
  assert.match(types, /cancel_requested_by/);
  assert.match(types, /review_timeout_released/);
  assert.match(types, /param\?: string/);

  const rootReadme = read('../../README.md');
  assert.match(rootReadme, /extend_review_deadline/);
  assert.doesNotMatch(rootReadme, /simulation%20tests-154/);

  const api = read('../../docs/api.md');
  assert.match(api, /extend_review_deadline/);
  assert.match(api, /release_partial/);
  assert.match(api, /get_claimable/);

  const contractApi = read('../../docs/contract-api.md');
  assert.match(contractApi, /extend_review_deadline\(deal_id/);
  assert.match(contractApi, /cancel_requested_by/);
});
