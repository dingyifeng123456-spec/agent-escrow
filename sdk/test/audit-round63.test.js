// Round-63 audit: the error sanitizer waved through a
// double-encoded JSON credential pair, a labelled mnemonic
// word sequence and a labelled 0x private key; checkRpcUrl
// accepted host spellings no DNS name or certificate can
// stand behind (and the empty userinfo / fragment markers
// the parsed form hides); a fee estimate past uint256 was
// handed to writeContract unbounded, where the web form
// already bounds it; and several CLI read inputs
// (saved-searches / recommended paging and address,
// delivery-history milestone index, statement date bounds,
// reminder horizon, price-guidance tag) reached the client
// factory before validation, so a typo reported as an
// execution failure instead of the usage error every other
// read command gives.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  LIMITS,
  checkRpcUrl,
  sanitizeErrorMessage,
} from '../src/index.js';
import { run } from '../src/cli.js';

const VALUE = 'VALUE12345XYZ';

test('sanitizer redacts escaped-JSON and labelled credentials', () => {
  const cases = [
    `upstream {\\"apiKey\\":\\"${VALUE}\\"} retry`,
    `upstream {\\"api_key\\" : \\"${VALUE}\\"}`,
    `{"password":"correct \\"horse\\" battery"}`,
    'mnemonic: alpha bravo charlie delta echo foxtrot golf '
      + 'hotel india juliet kilo lima',
    'seed phrase: alpha bravo charlie delta echo foxtrot '
      + 'golf hotel india juliet kilo lima',
    `passphrase: ${VALUE}`,
    `private key is 0x${'ab'.repeat(32)}`,
    `private key: 0x${'ab'.repeat(32)}`,
    `private key 0x${'ab'.repeat(32)}`,
    `signing key=0x${'ab'.repeat(32)}`,
    `Authorization: Bearer ${VALUE}`,
    `cookie: session=${VALUE}; theme=dark`,
  ];
  for (const input of cases) {
    const out = sanitizeErrorMessage(input);
    assert.ok(!out.includes(VALUE), out);
    assert.ok(!out.includes('alpha bravo'), out);
    assert.ok(!out.includes('horse'), out);
    assert.ok(!out.includes('abab'), out);
    assert.ok(out.includes('[redacted]'), out);
    assert.ok(!out.includes('[redacted]]'), out);
  }
  // A bare transaction hash still rides along for tracking.
  const hash = `0x${'cd'.repeat(32)}`;
  assert.ok(sanitizeErrorMessage(`tx ${hash} failed`)
    .includes(hash));
});

test('checkRpcUrl holds hostnames to LDH labels', () => {
  for (const bad of [
    'https://@rpc.example.com/',
    'https://rpc.example.com/#',
    'https://rpc_example.com/',
    'https://-rpc.example.com/',
    'https://rpc-.example.com/',
    'https://rpc..example.com/',
    'https://*.example.com/',
    `https://${'a'.repeat(64)}.example.com/`,
    `https://${'a.'.repeat(130)}com/`,
  ]) {
    assert.throws(
      () => checkRpcUrl(bad),
      (error) => error.code === 'bad_rpc_url'
        && error.param === 'rpcUrl',
      bad,
    );
  }
  for (const good of [
    'https://rpc.example.com/v1?key=abc',
    'https://rpc.example.com./',
    'http://localhost:8545/',
    'http://myhost:8545/',
    'https://127.0.0.1:8545/',
    'https://[::1]:8545/',
    'https://xn--mnchen-3ya.de/',
  ]) {
    assert.equal(typeof checkRpcUrl(good), 'string', good);
  }
});

test('fee estimates past uint256 are malformed, not fees', async () => {
  const make = (feeValue) => {
    const writes = [];
    const client = new AgentEscrowClient({
      contractAddress: '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9',
      account: {
        address: '0x2222222222222222222222222222222222222222',
      },
      readClient: { readContract: async () => '{}' },
      writeClient: {
        estimateTransactionFeesForWrite: async () => (
          { distribution: 'd', messageAllocations: [], feeValue }
        ),
        estimateTransactionFees: async () => (
          { distribution: 'g', feeValue }
        ),
        writeContract: async (call) => {
          writes.push(call);
          return `0x${'ab'.repeat(32)}`;
        },
      },
    });
    return { client, writes };
  };
  for (const feeValue of [
    LIMITS.maxWei + 1n,
    (LIMITS.maxWei + 1n).toString(),
    '9'.repeat(100),
  ]) {
    const { client, writes } = make(feeValue);
    const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
    await assert.rejects(
      () => client.executePlan(plan, { wait: false }),
      (error) => error.code === 'fee_estimate_failed'
        && error.broadcast === false,
      String(feeValue).slice(0, 30),
    );
    assert.equal(writes.length, 0);
  }
  // The uint256 maximum itself is still a usable estimate.
  const { client, writes } = make(LIMITS.maxWei);
  const plan = client.planWrite('acceptOpenDeal', { dealId: 0 });
  const sent = await client.executePlan(plan, { wait: false });
  assert.equal(sent.hash, `0x${'ab'.repeat(32)}`);
  assert.equal(writes[0].fees.feeValue, LIMITS.maxWei);
});

test('CLI read typos are usage errors before the factory', async () => {
  const address = '0x1111111111111111111111111111111111111111';
  const cases = [
    [['saved-searches', '--address', address, '--limit', '0'],
      'limit'],
    [['saved-searches', '--address', 'bad'], 'address'],
    [['recommended', '--address', address, '--limit', '101'],
      'limit'],
    [['recommended', '--address', address,
      '--offset', '99999999999999999999'], 'offset'],
    [['delivery-history', '--deal-id', '1',
      '--milestone-index', '1000'], 'milestone-index'],
    [['statement', '--address', address,
      '--created-from', '99999999999999999999'], 'created-from'],
    [['price-guidance', '--tag', 'Bad Tag!'], 'tag'],
    [['reminders', '--address', address,
      '--horizon-seconds', '99999999999999999999'],
      'horizon-seconds'],
  ];
  for (const [argv, param] of cases) {
    let factoryCalls = 0;
    let stderr = '';
    const code = await run(argv, {
      env: {},
      stdout: () => {},
      stderr: (text) => { stderr += text; },
      clientFactory: async () => {
        factoryCalls += 1;
        throw new Error('factory boom');
      },
    });
    assert.equal(code, 2, argv.join(' '));
    assert.equal(factoryCalls, 0, argv.join(' '));
    assert.equal(JSON.parse(stderr).param, param, argv.join(' '));
  }
});
