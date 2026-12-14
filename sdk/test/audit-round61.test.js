// Round-61 audit: extra-evidence duplicates were judged
// on the exact string while the contract judges a
// canonical spelling (host case, trailing dot, default
// port, empty path, fragment), so a respelled repeat
// planned cleanly and reverted at signing; a file
// commitment name carrying tab/newline did the same
// (prose may carry both, a one-line file label may not);
// statement/template builders exported an original the
// money columns did not sum to when the three amount
// fields disagreed; and Retry-After still went through
// Date.parse, honouring informal zone-less dates in the
// caller's local timezone (the backend refused those in
// round 60; the SDK mirror had not).

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentEscrowClient,
  buildDealTemplate,
  buildStatement,
  normalizeDeliveryFiles,
  normalizeExtraEvidenceUrls,
} from '../src/index.js';
import { STATS } from './fixtures.mjs';

const BUYER = '0x' + '1'.repeat(40);
const SELLER = '0x' + '2'.repeat(40);
const HASH = 'a'.repeat(64);

test('extra evidence duplicates use the canonical spelling', () => {
  for (const [extra, primary] of [
    ['https://EXAMPLE.com./work#top', 'https://example.com:443/work'],
    ['https://example.com', 'https://example.com/'],
    ['https://example.com?x=1', 'https://example.com/?x=1'],
    ['https://example.com:0443/work', 'https://example.com/work'],
    // Interface 26: spellings a fetcher normalises --
    // dot segments, a percent-encoded unreserved
    // character (an encoded dot included), an empty
    // query marker and IPv6 compression.
    ['https://example.com/a/../work', 'https://example.com/work'],
    ['https://example.com/a/./../work',
      'https://example.com/work'],
    ['https://example.com/%77ork', 'https://example.com/work'],
    ['https://example.com/%2e%2e/work',
      'https://example.com/work'],
    ['https://example.com/work?', 'https://example.com/work'],
    ['https://[2001:4860:4860:0:0:0:0:8888]/work',
      'https://[2001:4860:4860::8888]/work'],
  ]) {
    assert.throws(
      () => normalizeExtraEvidenceUrls(primary, [extra]),
      (error) => error.code === 'bad_url'
        && /must not repeat/.test(error.message),
      extra,
    );
  }
  assert.throws(
    () => normalizeExtraEvidenceUrls(
      'https://example.com/primary',
      ['https://example.com/a', 'https://EXAMPLE.com/a#part'],
    ),
    /must not repeat/,
  );
  // Genuinely different pages still pass.
  assert.deepEqual(
    normalizeExtraEvidenceUrls('https://example.com/work', [
      'https://example.com:8443/work',
      'https://example.com/Work',
      'https://example.com/work?x=2',
    ]),
    [
      'https://example.com:8443/work',
      'https://example.com/Work',
      'https://example.com/work?x=2',
    ],
  );
  // An encoded slash is not a separator and a doubled
  // slash is not collapsed (interface 26).
  assert.deepEqual(
    normalizeExtraEvidenceUrls('https://example.com/work', [
      'https://example.com/a%2fwork',
      'https://example.com//work',
    ]),
    [
      'https://example.com/a%2fwork',
      'https://example.com//work',
    ],
  );
});

test('file commitment names refuse tab and controls', () => {
  for (const name of ['a\tb', 'a\nb', 'name\n', 'a\u0085b']) {
    assert.throws(
      () => normalizeDeliveryFiles([{ name, sha256: HASH }]),
      (error) => error.code === 'bad_files'
        && /tab or control/.test(error.message),
      JSON.stringify(name),
    );
  }
  assert.deepEqual(
    normalizeDeliveryFiles([
      { name: 'market report.csv', sha256: HASH },
    ]),
    [{ name: 'market report.csv', sha256: HASH }],
  );
});

function statementDeal(milestone) {
  return {
    deal_id: 1, buyer: BUYER, seller: SELLER,
    seller_assigned: true, title: 't', state: 'SETTLED',
    created_at: 1,
    milestones: [{
      index: 0, title: 'm', state: 'SETTLED',
      seller_percent: 50, overall_seller_percent: 50,
      closed_at: 2, ...milestone,
    }],
  };
}

test('statement and template refuse irreconcilable amounts', () => {
  // All three fields present, original below the sum.
  assert.throws(
    () => buildStatement([statementDeal({
      amount_wei: '100', partial_released_wei: '0',
      original_amount_wei: '1',
    })], BUYER),
    (error) => error.code === 'bad_input'
      && /does not equal/.test(error.message),
  );
  // All three present, original above the sum.
  assert.throws(
    () => buildStatement([statementDeal({
      amount_wei: '100', partial_released_wei: '10',
      original_amount_wei: '150',
    })], BUYER),
    /does not equal/,
  );
  // Partial field omitted (older shape): the difference
  // is the partial already paid, and the row reconciles.
  const inferred = buildStatement([statementDeal({
    amount_wei: '100', original_amount_wei: '150',
  })], BUYER);
  assert.equal(inferred.rows[0].partial_released_wei, '50');
  assert.equal(inferred.rows[0].paid_to_seller_wei, '100');
  assert.equal(inferred.rows[0].refunded_to_buyer_wei, '50');
  assert.equal(inferred.rows[0].original_amount_wei, '150');
  // Original below the remainder with no partial field
  // names no possible partial.
  assert.throws(
    () => buildStatement([statementDeal({
      amount_wei: '100', original_amount_wei: '1',
    })], BUYER),
    /below/,
  );
  // Template: same disagreement, same refusal; the
  // omitted-partial shape keeps the stated original.
  assert.throws(
    () => buildDealTemplate(statementDeal({
      amount_wei: '100', partial_released_wei: '0',
      original_amount_wei: '1',
    })),
    (error) => error.code === 'bad_input'
      && /does not equal/.test(error.message),
  );
  assert.equal(
    buildDealTemplate(statementDeal({
      amount_wei: '100', original_amount_wei: '150',
    })).total_amount_wei,
    '150',
  );
});

async function retryWaitMs(retryAfter) {
  let attempts = 0;
  const client = new AgentEscrowClient({
    readClient: {
      readContract: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error('too many requests'), {
            status: 429,
            headers: {
              get: (name) => (name === 'retry-after'
                ? retryAfter : null),
            },
          });
        }
        return JSON.stringify(STATS);
      },
    },
  });
  const started = Date.now();
  await client.stats();
  assert.equal(attempts, 2);
  return Date.now() - started;
}

test('Retry-After honours only delta-seconds and HTTP-dates', async () => {
  // Informal / zone-less spellings Date.parse would read
  // (in local time) name no wait: ordinary backoff only,
  // never the 30s cap a far-future reading would park on.
  for (const informal of [
    'Jan 1 2099',
    '2099-01-01T00:00:00',
    '12/31/2099',
    // IMF-fixdate shape, impossible calendar date.
    'Wed, 31 Feb 2099 00:00:00 GMT',
    // IMF-fixdate shape, weekday the date does not fall on
    // (1 Jan 2099 is a Thursday).
    'Mon, 01 Jan 2099 00:00:00 GMT',
  ]) {
    const waited = await retryWaitMs(informal);
    assert.ok(waited < 2000, `${informal} waited ${waited}ms`);
  }
  // A real IMF-fixdate about two seconds out is honoured.
  const when = new Date(Date.now() + 2100).toUTCString();
  const waited = await retryWaitMs(when);
  assert.ok(waited >= 1000, `HTTP-date honoured, waited ${waited}ms`);
});
