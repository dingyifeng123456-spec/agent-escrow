import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AgentEscrowClient,
  AgentEscrowError,
  checkAddress,
  checkRpcUrl,
  normalizeMilestones,
  sanitizeErrorMessage,
} from '../src/index.js';
import { installBrokenPipeHandler, run } from '../src/cli.js';

const SELLER = '0x1111111111111111111111111111111111111111';
const HASH = 'a'.repeat(64);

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

test('CLI usage errors surface before missing dependency or key', async () => {
  // A missing/malformed read input is exit 2 even when the
  // client factory would fail (genlayer-js not installed):
  // the typo must not be masked as an execution failure.
  let factoryCalled = false;
  const factory = async () => {
    factoryCalled = true;
    const error = new Error('genlayer-js is not installed');
    error.code = 'missing_dependency';
    throw error;
  };
  for (const argv of [
    ['deal'],
    ['deal', '--deal-id', '-1'],
    ['seller'],
    ['seller', '--address', '0x123'],
    ['deals', '--limit', '0'],
    ['deals', '--offset', 'x'],
  ]) {
    factoryCalled = false;
    const { code, err } = await capture(argv, { clientFactory: factory });
    assert.equal(code, 2, `${argv.join(' ')}: ${err}`);
    assert.equal(factoryCalled, false, argv.join(' '));
    assert.notEqual(JSON.parse(err).error, 'missing_dependency');
  }
  // Same for a sent write: the plan is validated offline
  // before the key is even looked for.
  const bad = await capture(
    ['create', '--seller', '0x123', '--title', 'T',
      '--criteria', 'C', '--amount-gen', '0.1', '--yes'],
    { clientFactory: factory },
  );
  assert.equal(bad.code, 2, bad.err);
  assert.equal(JSON.parse(bad.err).error, 'bad_address');
  assert.equal(JSON.parse(bad.err).param, 'seller');
});

test('CLI error param names the flag, not the SDK field', async () => {
  const percent = await capture([
    'release-partial', '--deal-id', '1', '--seller-percent', '100',
    '--delivery-version', '1', '--dry-run',
  ]);
  assert.equal(percent.code, 2, percent.err);
  assert.equal(JSON.parse(percent.err).param, 'seller-percent');

  const amount = await capture([
    'create', '--seller', SELLER, '--title', 'T', '--criteria', 'C',
    '--amount-gen', '0.001', '--dry-run',
  ]);
  assert.equal(JSON.parse(amount.err).param, 'amount-gen');

  const url = await capture([
    'deliver', '--deal-id', '1', '--url', 'http://example.com/x',
    '--dry-run',
  ]);
  assert.equal(JSON.parse(url.err).param, 'url');

  // seller stats read --address; the param says so.
  const seller = await capture(['seller', '--address', '0x123']);
  assert.equal(JSON.parse(seller.err).param, 'address');
});

test('read retry classification walks the wrapped cause chain', async () => {
  // Status/code/Retry-After on an inner cause, generic outer
  // messages: the shape genlayer-js/viem wrapping produces.
  let calls = 0;
  const inner = new Error('socket reset');
  inner.code = 'ECONNRESET';
  const mid = new Error('request failed');
  mid.cause = inner;
  const outer = new Error('read failed');
  outer.cause = mid;
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async () => {
        calls += 1;
        if (calls < 3) throw outer;
        return '"ok"';
      },
    },
  });
  assert.equal(await client.read('get_stats'), 'ok');
  assert.equal(calls, 3);

  // Retry-After on the cause is honoured, not just the shell.
  let slowCalls = 0;
  const throttled = new Error('slow down');
  throttled.status = 429;
  throttled.headers = { 'retry-after': '1' };
  const wrapped = new Error('http error');
  wrapped.cause = throttled;
  const slow = new AgentEscrowClient({
    readClient: {
      readContract: async () => {
        slowCalls += 1;
        if (slowCalls < 2) throw wrapped;
        return '"ok"';
      },
    },
  });
  const started = Date.now();
  assert.equal(await slow.read('get_stats'), 'ok');
  assert.ok(Date.now() - started >= 900, 'Retry-After wait applied');

  // A deterministic outer rejection still never retries,
  // however transient the wrapped cause sounds.
  let deterministicCalls = 0;
  const revert = new Error('execution failed: revert');
  revert.cause = inner;
  const deterministic = new AgentEscrowClient({
    readClient: {
      readContract: async () => {
        deterministicCalls += 1;
        throw revert;
      },
    },
  });
  await assert.rejects(
    deterministic.read('get_stats'),
    (error) => error.code === 'read_failed' && error.retryable === false,
  );
  assert.equal(deterministicCalls, 1);
});

test('long-text files are size-bounded and must be UTF-8', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-escrow-'));
  const bigPath = join(dir, 'big.txt');
  writeFileSync(bigPath, 'x'.repeat(1_000_001));
  const big = await capture([
    'create', '--seller', SELLER, '--title', 'T',
    '--criteria-file', bigPath, '--amount-gen', '0.1', '--dry-run',
  ]);
  assert.equal(big.code, 2, big.err);
  assert.match(JSON.parse(big.err).message, /larger than 1000000 bytes/);
  assert.equal(JSON.parse(big.err).param, 'criteria-file');

  const latinPath = join(dir, 'latin.txt');
  writeFileSync(latinPath, Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  const latin = await capture([
    'create', '--seller', SELLER, '--title', 'T',
    '--criteria-file', latinPath, '--amount-gen', '0.1', '--dry-run',
  ]);
  assert.equal(latin.code, 2, latin.err);
  assert.match(JSON.parse(latin.err).message, /not valid UTF-8/);

  // A normal file still reads verbatim.
  const okPath = join(dir, 'ok.txt');
  writeFileSync(okPath, 'Ship it.\n');
  const ok = await capture([
    'create', '--seller', SELLER, '--title', 'T',
    '--criteria-file', okPath, '--amount-gen', '0.1', '--dry-run',
  ]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /Ship it\./);
});

test('planFingerprint refuses malformed plans as bad_plan', () => {
  const client = new AgentEscrowClient({});
  for (const plan of [null, 'plan', [], {}, { args: 'x' }]) {
    assert.throws(
      () => client.planFingerprint(plan),
      (error) => error instanceof AgentEscrowError
        && error.code === 'bad_plan',
    );
  }
  // A dry-run plan (from: null) still fingerprints.
  const plan = client.planWrite('acceptDeal', { dealId: 1 });
  assert.equal(plan.from, null);
  assert.match(client.planFingerprint(plan), /^[0-9a-f]{64}$/);
});

test('validation errors carry param for url, files and amounts', () => {
  const client = new AgentEscrowClient({});
  const paramOf = (fn) => {
    try {
      fn();
    } catch (error) {
      return error.param;
    }
    throw new Error('expected a throw');
  };
  assert.equal(paramOf(() => client.planWrite('submitDelivery', {
    dealId: 1, url: 'http://example.com/x',
  })), 'url');
  assert.equal(paramOf(() => client.planWrite(
    'submitDeliveryWithEvidence',
    {
      dealId: 1,
      url: 'https://example.com/x',
      files: [{ name: 'a.txt', sha256: 'zz' }],
    },
  )), 'files[0].sha256');
  assert.equal(paramOf(() => client.planWrite(
    'submitDeliveryWithEvidence',
    {
      dealId: 1,
      url: 'https://example.com/x',
      extraUrls: ['https://example.com/x'],
    },
  )), 'extraUrls');
  assert.equal(paramOf(() => client.planWrite('createDeal', {
    seller: SELLER, title: 'T', criteria: 'C',
    amountGen: '0.1', amountWei: '100000000000000000',
  })), 'amountGen');
  assert.equal(paramOf(() => client.planWrite(
    'extendDeliveryDeadline',
    { dealId: 1, extension: '1d', extensionSeconds: 86400 },
  )), 'extension');
});

test('error props cannot rewrite name, code or message', () => {
  const error = new AgentEscrowError('original', 'bad_input', {
    name: 'Forged',
    code: 'hacked',
    message: 'forged',
    hash: '0xabc',
  });
  assert.equal(error.name, 'AgentEscrowError');
  assert.equal(error.code, 'bad_input');
  assert.equal(error.message, 'original');
  assert.equal(error.hash, '0xabc');
});

test('sanitizer covers authorization, cookie and bare key pairs', () => {
  assert.doesNotMatch(
    sanitizeErrorMessage('Authorization: abc123secret'),
    /abc123secret/,
  );
  assert.doesNotMatch(
    sanitizeErrorMessage('cookie: session=abc123secret; theme=dark'),
    /abc123secret/,
  );
  assert.doesNotMatch(
    sanitizeErrorMessage('request failed key=abc123secret end'),
    /abc123secret/,
  );
  // Ordinary words ending in "key" are not credentials.
  assert.match(sanitizeErrorMessage('monkey=banana'), /monkey=banana/);
});

test('boolean helper options and rpc fragments fail closed', () => {
  assert.throws(
    () => checkAddress(`0x${'0'.repeat(40)}`, 'address', {
      allowZero: 'false',
    }),
    (error) => error.code === 'bad_input' && error.param === 'allowZero',
  );
  assert.throws(
    () => normalizeMilestones([], 10n ** 17n, { allowEmpty: 'yes' }),
    (error) => error.code === 'bad_input' && error.param === 'allowEmpty',
  );
  assert.throws(
    () => checkRpcUrl('https://rpc.example.com/api#section'),
    (error) => error.code === 'bad_rpc_url',
  );
  assert.equal(
    checkRpcUrl('https://rpc.example.com/api?key=abc'),
    'https://rpc.example.com/api?key=abc',
  );
});

test('intervalMs is capped and read function names reject whitespace', async () => {
  const client = new AgentEscrowClient({
    account: { address: SELLER },
    readClient: { readContract: async () => '"ok"' },
    writeClient: {
      estimateTransactionFeesForWrite: async () => ({
        distribution: {}, feeValue: 0n,
      }),
      estimateTransactionFees: async () => ({
        distribution: {}, feeValue: 0n,
      }),
      writeContract: async () => `0x${HASH}`,
    },
  });
  await assert.rejects(
    client.acceptOpenDeal(0, { wait: false, intervalMs: 10 ** 15 }),
    (error) => error.code === 'bad_input' && error.param === 'intervalMs',
  );
  await assert.rejects(
    client.read(' get_stats ', []),
    (error) => error.code === 'bad_input'
      && error.param === 'functionName',
  );
});

test('write queue tail does not retain settled plans', async () => {
  const client = new AgentEscrowClient({
    account: { address: SELLER },
    readClient: { readContract: async () => '"ok"' },
    writeClient: {
      estimateTransactionFeesForWrite: async () => ({
        distribution: {}, feeValue: 0n,
      }),
      estimateTransactionFees: async () => ({
        distribution: {}, feeValue: 0n,
      }),
      writeContract: async () => `0x${HASH}`,
    },
  });
  const tailBefore = client._writeQueueTail;
  await client.acceptOpenDeal(0, { wait: false });
  await new Promise((resolve) => { setImmediate(resolve); });
  // The settled link was dropped instead of chaining every
  // broadcast plan into the tail forever.
  assert.notEqual(client._writeQueueTail, tailBefore);
  const settledTail = client._writeQueueTail;
  await client.acceptOpenDeal(1, { wait: false });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.notEqual(client._writeQueueTail, settledTail);
});

test('broken pipe handler swallows EPIPE only', () => {
  const stream = new EventEmitter();
  let broken = 0;
  installBrokenPipeHandler(stream, () => { broken += 1; });
  const epipe = new Error('write EPIPE');
  epipe.code = 'EPIPE';
  stream.emit('error', epipe);
  assert.equal(broken, 1);
  assert.throws(
    () => stream.emit('error', new Error('disk full')),
    /disk full/,
  );
});
