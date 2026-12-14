// Round-60 audit: error-message redaction covered only
// http(s)/ws(s) URLs, so a postgres:// / redis:// /
// mongodb+srv:// credential rode into logs whole (the
// backend closed this in round 59; the SDK mirror had
// not); the guidance/recommendation page walks accepted
// repeated or over-long pages the auto-pagination walk
// refuses, and their builders deduped inside the scan
// slice so scanned_deals overstated the distinct deals
// seen; and name/message truncation could split a
// surrogate pair, leaving a lone half in the error JSON.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildPriceGuidance,
  buildRecommendedDeals,
  resolveNetwork,
  sanitizeErrorMessage,
} from '../src/index.js';
import { run } from '../src/cli.js';
import { dealFixture } from './fixtures.mjs';

const SELLER = '0x' + '1'.repeat(40);
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('sanitizeErrorMessage redacts credentials any scheme', () => {
  for (const url of [
    'postgres://user:secretpass@db.example.com:5432/app',
    'redis://:secretpass@cache.example.com:6379/0',
    'mongodb+srv://user:secretpass@cluster.example.net/db',
    'amqp://user:secretpass@mq.example.com/vhost',
    'file:///home/user/.ssh/id_rsa',
  ]) {
    const out = sanitizeErrorMessage(`connect failed ${url}`);
    assert.ok(!out.includes('secretpass'), out);
    assert.ok(!out.includes('id_rsa'), out);
    assert.ok(out.includes('[redacted]'), out);
  }
  // Host and scheme stay: they are the diagnostic part.
  assert.equal(
    sanitizeErrorMessage(
      'connect failed postgres://user:secretpass@db.example.com/app',
    ),
    'connect failed postgres://db.example.com/[redacted]',
  );
  // A bare endpoint with no secret part is untouched.
  assert.equal(
    sanitizeErrorMessage('see https://example.com for help'),
    'see https://example.com for help',
  );
});

test('scan builders dedupe before the scan window', () => {
  const copies = Array.from(
    { length: 500 }, () => ({ deal_id: 9999 }),
  );
  const unique = Array.from(
    { length: 100 }, (_, i) => ({ deal_id: i + 1 }),
  );
  assert.equal(
    buildPriceGuidance([...copies, ...unique], '').scanned_deals,
    101,
  );
  assert.equal(
    buildRecommendedDeals(
      [...copies, ...unique], SELLER, { now: 1_700_000_000 },
    ).scanned_deals,
    101,
  );
});

test('export scans refuse repeated or over-long pages', async () => {
  const page = Array.from(
    { length: 100 }, (_, i) => dealFixture(100 - i),
  );
  const repeating = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify(page),
    },
  });
  await assert.rejects(
    () => repeating.exportPriceGuidance(''),
    (error) => error.code === 'read_failed'
      && /repeats entry/.test(error.message),
  );
  await assert.rejects(
    () => repeating.exportRecommendedDeals(SELLER),
    (error) => error.code === 'read_failed'
      && /repeats entry/.test(error.message),
  );

  const overLong = new AgentEscrowClient({
    readClient: {
      readContract: async () => JSON.stringify(
        [...page, dealFixture(101)],
      ),
    },
  });
  await assert.rejects(
    () => overLong.exportPriceGuidance(''),
    (error) => error.code === 'read_failed'
      && /more than the limit/.test(error.message),
  );
});

test('truncation never splits a surrogate pair', async () => {
  assert.throws(
    () => resolveNetwork('x'.repeat(60) + '😀'.repeat(10)),
    (error) => !LONE_SURROGATE.test(error.message),
  );
  assert.ok(!LONE_SURROGATE.test(
    sanitizeErrorMessage('g'.repeat(508) + '😀'.repeat(10)),
  ));
  // The CLI's own echoName holds the same line.
  let stderr = '';
  const code = await run(
    ['stats', `--${'x'.repeat(60)}${'😀'.repeat(10)}`],
    {
      env: {},
      stdout: () => {},
      stderr: (text) => { stderr += text; },
      clientFactory: () => {
        throw new Error('client must not be built');
      },
    },
  );
  assert.equal(code, 2);
  assert.ok(!LONE_SURROGATE.test(stderr), stderr);
});
