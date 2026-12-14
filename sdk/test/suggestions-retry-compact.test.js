import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  createAgentEscrowClient,
  resolveNetwork,
  suggestName,
} from '../src/index.js';
import { HELP, commandHelp, run } from '../src/cli.js';
import { STATS } from './fixtures.mjs';

const CONTRACT = '0x51A9D359f55682151F9D33d2E3693A32aE96eCC9';

async function capture(argv, clientFactory) {
  let out = '';
  let err = '';
  const code = await run(argv, {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    ...(clientFactory ? { clientFactory } : {}),
  });
  return { code, out, err };
}

test('suggestName finds close spellings and refuses distant ones', () => {
  assert.equal(suggestName('amountgen', ['amountGen', 'amountWei']),
    'amountGen');
  assert.equal(suggestName('amount-gen', ['amountGen']), 'amountGen');
  assert.equal(suggestName('stat', ['stats', 'deal']), 'stats');
  assert.equal(suggestName('stats', ['stats']), null); // exact: nothing to fix
  assert.equal(suggestName('xyzzy', ['stats', 'deal']), null);
  assert.equal(suggestName('', ['stats']), null);
  assert.equal(suggestName(null, ['stats']), null);
  assert.equal(suggestName('stats', 'stats'), null);
  assert.equal(suggestName('a'.repeat(65), ['stats']), null);
});

test('unknown field / method / network errors carry a suggestion', () => {
  const client = new AgentEscrowClient({ contractAddress: CONTRACT });
  assert.throws(
    () => client.planWrite('createDeal', { amountgen: '1' }),
    (error) => {
      assert.equal(error.code, 'bad_input');
      assert.equal(error.suggestion, 'amountGen');
      assert.match(error.message, /did you mean "amountGen"\?/);
      return true;
    },
  );
  assert.throws(
    () => client.planWrite('createDeals', {}),
    (error) => error.code === 'bad_method'
      && error.suggestion === 'createDeal',
  );
  assert.throws(
    () => resolveNetwork('clark'),
    (error) => error.code === 'bad_network'
      && error.suggestion === 'clarke',
  );
  // Nothing close: no suggestion is invented.
  assert.throws(
    () => client.planWrite('xyzzy', {}),
    (error) => error.code === 'bad_method'
      && error.suggestion === undefined,
  );
});

test('CLI unknown command / option suggest the closest name', async () => {
  const command = await capture(['stat']);
  assert.equal(command.code, 2);
  const commandError = JSON.parse(command.err);
  assert.equal(commandError.suggestion, 'stats');
  assert.match(commandError.message, /did you mean "stats"\?/);

  const option = await capture(['deals', '--limt', '5']);
  assert.equal(option.code, 2);
  const optionError = JSON.parse(option.err);
  assert.equal(optionError.suggestion, 'limit');
  assert.match(optionError.message, /did you mean --limit\?/);

  const help = await capture(['help', 'stat']);
  assert.equal(help.code, 2);
  assert.equal(JSON.parse(help.err).suggestion, 'stats');
});

test('onReadRetry observes each retry with a sanitized event', async () => {
  let attempts = 0;
  const events = [];
  const client = new AgentEscrowClient({
    contractAddress: CONTRACT,
    onReadRetry: (event) => events.push(event),
    readClient: {
      readContract: async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error(
            'fetch failed https://rpc.example.com/v3/secret-key',
          );
        }
        return JSON.stringify(STATS);
      },
    },
  });
  assert.deepEqual(await client.stats(), STATS);
  assert.equal(events.length, 2);
  assert.deepEqual(
    events.map(({ functionName, attempt, nextAttempt, maxRetries }) => (
      { functionName, attempt, nextAttempt, maxRetries }
    )),
    [
      { functionName: 'get_stats', attempt: 1, nextAttempt: 2, maxRetries: 2 },
      { functionName: 'get_stats', attempt: 2, nextAttempt: 3, maxRetries: 2 },
    ],
  );
  for (const event of events) {
    assert.ok(Number.isInteger(event.delayMs) && event.delayMs >= 0);
    assert.ok(!event.error.includes('secret-key'), event.error);
  }

  // A per-call hook wins over the client default, a throwing
  // hook never breaks the read, and pagination passes it through.
  let pageAttempts = 0;
  const paged = new AgentEscrowClient({
    contractAddress: CONTRACT,
    onReadRetry: () => { throw new Error('client hook must not run'); },
    readClient: {
      readContract: async () => {
        pageAttempts += 1;
        if (pageAttempts === 1) throw new Error('socket hang up');
        return [];
      },
    },
  });
  const seen = [];
  assert.deepEqual(await paged.allDeals({}, {
    onReadRetry: (event) => {
      seen.push(event.functionName);
      throw new Error('logger exploded');
    },
  }), []);
  assert.deepEqual(seen, ['get_deals']);

  // Invalid hooks fail closed; writes reject the field outright
  // (a broadcast is never retried, so there is nothing to observe).
  assert.throws(
    () => new AgentEscrowClient({
      contractAddress: CONTRACT, onReadRetry: 'log',
    }),
    (error) => error.code === 'bad_input',
  );
  await assert.rejects(
    createAgentEscrowClient({ onReadRetry: 1 }),
    (error) => error.code === 'bad_input',
  );
  await assert.rejects(
    client.stats({ onReadRetry: null }),
    (error) => error.code === 'bad_input',
  );
  await assert.rejects(
    client.executePlan({}, { onReadRetry: () => {} }),
    (error) => error.code === 'bad_input',
  );
});

test('--compact prints single-line JSON for results and errors', async () => {
  const plan = await capture(['accept', '--deal-id', '1', '--compact']);
  assert.equal(plan.code, 0);
  assert.equal(plan.out.trim().includes('\n'), false);
  assert.equal(JSON.parse(plan.out).plan.method, 'acceptDeal');

  const pretty = await capture(['accept', '--deal-id', '1']);
  assert.equal(pretty.code, 0);
  assert.ok(pretty.out.trim().includes('\n'));

  const failure = await capture(['deals', '--limt', '5', '--compact']);
  assert.equal(failure.code, 2);
  assert.equal(failure.err.trim().includes('\n'), false);
  assert.equal(JSON.parse(failure.err).suggestion, 'limit');

  assert.match(HELP, /--compact/);
  assert.match(commandHelp('deals'), /--compact/);
});
