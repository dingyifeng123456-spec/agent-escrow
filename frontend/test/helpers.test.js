import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const ADDR = '0x1111111111111111111111111111111111111111';
const HASH = 'a'.repeat(64);

test('esc / short / address predicates', () => {
  assert.equal(F.esc('<a href="x">&\'</a>'),
    '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal(F.esc(null), '');
  assert.equal(F.short(ADDR), '0x1111…1111');
  assert.equal(F.short('0x1234'), '0x1234');
  assert.equal(F.short(''), '—');
  assert.equal(F.isAddr(ADDR), true);
  assert.equal(F.isAddr('0x1111'), false);
  assert.equal(F.isAddr(ADDR.slice(2)), false);
  assert.equal(F.sameAddr(ADDR.toUpperCase().replace('0X', '0x'), ADDR),
    true);
  assert.equal(F.sameAddr('', ADDR), false);
  assert.equal(F.isZero(F.ZERO), true);
  assert.equal(F.isZero(''), true);
  assert.equal(F.isZero(ADDR), false);
});

test('keccak-256 and EIP-55 checksum addresses', () => {
  assert.equal(F.keccak256Hex(''),
    'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  // EIP-55 specification vectors.
  for (const checksummed of [
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
  ]) {
    assert.equal(
      F.toChecksumAddress(checksummed.toLowerCase()), checksummed);
    assert.equal(F.checksumStatus(checksummed), 'valid');
    assert.equal(F.checksumStatus(checksummed.toLowerCase()), 'plain');
    assert.equal(F.checksumStatus(checksummed.toUpperCase()
      .replace('0X', '0x')), 'plain');
  }
  // One flipped case letter breaks the checksum.
  assert.equal(F.checksumStatus(
    '0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed'), 'invalid');
  assert.equal(F.checksumStatus('not an address'), 'invalid');
  assert.equal(F.toChecksumAddress('0x123'), null);
});

test('stored-text checks mirror the contract rules', () => {
  assert.equal(F.hasSubstantiveText('hello'), true);
  assert.equal(F.hasSubstantiveText('  \n\t '), false);
  assert.equal(F.hasSubstantiveText('\u200b\ufeff'), false);
  assert.equal(F.hasFormatControls('plain text'), false);
  assert.equal(F.hasFormatControls('a\u202eb'), true); // bidi override
  assert.equal(F.hasFormatControls('a\u200bb'), true); // zero-width space
  assert.equal(F.hasFormatControls('family 👨\u200d👩\u200d👧'), false); // ZWJ stays
  assert.equal(F.hasFormatControls('line\r\nbreak'), false); // CRLF ok
  assert.equal(F.textFieldProblem('ok'), null);
  assert.equal(F.textFieldProblem('   '), 'invisible');
  assert.equal(F.textFieldProblem('   ', false), null);
  assert.equal(F.textFieldProblem('a\u202eb'), 'format');
  assert.equal(F.textFieldProblem('\u200b', false), null);
});

test('checkDeliveryUrl accepts public https, refuses the rest', () => {
  const ok = (url) => assert.deepEqual(
    F.checkDeliveryUrl(url), { ok: true, url }, url);
  const bad = (url, code) => assert.deepEqual(
    F.checkDeliveryUrl(url), { ok: false, code }, url);
  ok('https://example.com/report');
  ok('https://sub.example.co.uk:8443/a?b=c#d');
  ok('https://8.8.8.8/report');
  ok('https://[2606:4700:4700::1111]/report');
  bad('', 'errUrlEmpty');
  bad('http://example.com/', 'errUrlHttps');
  bad('https://example.com/' + 'a'.repeat(500), 'errUrlTooLong');
  bad('https://exa mple.com/', 'errUrlWhitespace');
  bad('https://user:pass@example.com/', 'errUrlCredentials');
  bad('https://localhost/report', 'errUrlPublic');
  bad('https://127.0.0.1/report', 'errUrlPublic');
  bad('https://192.168.1.1/report', 'errUrlPublic');
  bad('https://10.0.0.5/report', 'errUrlPublic');
  bad('https://[::1]/report', 'errUrlPublic');
  bad('https://2130706433/report', 'errUrlPublic'); // decimal IP
  bad('https://example.local/report', 'errUrlPublic');
  bad('https://example/report', 'errUrlPublic'); // single label
  bad('https://-bad.example.com/', 'errUrlMalformed');
  bad('https://example.com:99999/', 'errUrlMalformed');
  bad('https://0177.0.0.1/', 'errUrlMalformed'); // leading-zero octet
});

test('extra evidence URLs and file commitments', () => {
  assert.deepEqual(F.parseExtraEvidenceUrls('', 'https://a.example.com/'),
    { ok: true, urls: [] });
  assert.deepEqual(
    F.parseExtraEvidenceUrls(
      'https://b.example.com/\n\nhttps://c.example.com/',
      'https://a.example.com/'),
    { ok: true, urls: ['https://b.example.com/', 'https://c.example.com/'] });
  assert.equal(F.parseExtraEvidenceUrls(
    'https://a.example.com/', 'https://a.example.com/').code,
    'errExtraUrlDuplicate');
  const invalid = F.parseExtraEvidenceUrls(
    'https://b.example.com/\nhttp://c.example.com/',
    'https://a.example.com/');
  assert.equal(invalid.code, 'errExtraUrlInvalid');
  assert.equal(invalid.line, 2);
  assert.equal(invalid.sub, 'errUrlHttps');
  assert.equal(F.parseExtraEvidenceUrls(
    Array(5).fill('https://b.example.com/').join('\n'),
    'https://a.example.com/').code, 'errExtraUrlTooMany');

  assert.deepEqual(F.parseFileCommitments(''), { ok: true, files: [] });
  assert.deepEqual(F.parseFileCommitments(`report.csv | ${HASH}`),
    { ok: true, files: [{ name: 'report.csv', sha256: HASH }] });
  assert.deepEqual(F.parseFileCommitments(`report.csv ${HASH.toUpperCase()}`),
    { ok: true, files: [{ name: 'report.csv', sha256: HASH }] });
  assert.equal(F.parseFileCommitments('no-hash-here').code,
    'errFileLineFormat');
  assert.equal(F.parseFileCommitments(`a/b.csv | ${HASH}`).code,
    'errFileNamePath');
  assert.equal(F.parseFileCommitments('report.csv | xyz').code,
    'errFileHashFormat');
  assert.equal(F.parseFileCommitments(
    `a.csv | ${HASH}\na.csv | ${'b'.repeat(64)}`).code,
    'errFileDuplicateName');
  assert.equal(F.parseFileCommitments(
    `a.csv | ${HASH}\nb.csv | ${HASH}`).code, 'errFileDuplicateHash');
});

test('GEN amounts parse exactly and format back', () => {
  assert.equal(F.parseGen('1'), 10n ** 18n);
  assert.equal(F.parseGen('0.1'), 10n ** 17n);
  assert.equal(F.parseGen('.5'), 5n * 10n ** 17n);
  assert.equal(F.parseGen('1,000.5'), 10005n * 10n ** 17n);
  assert.equal(F.parseGen('1_000'), 1000n * 10n ** 18n);
  assert.equal(F.parseGen('1.5e3'), 1500n * 10n ** 18n);
  assert.equal(F.parseGen('2e-3'), 2n * 10n ** 15n);
  assert.equal(F.parseGen('0.000000000000000001'), 1n);
  for (const badInput of ['', '0', '-1', 'abc', '1,5', '12,34',
    '1,0000', '1.0000000000000000001', '1e999']) {
    assert.equal(F.parseGen(badInput), null, badInput);
  }
  assert.equal(F.fmtWei(10n ** 18n), '1');
  assert.equal(F.fmtWei(15n * 10n ** 17n), '1.5');
  assert.equal(F.fmtWei(1n), '0.000000000000000001');
  assert.equal(F.fmtWei(1234567n * 10n ** 18n), '1,234,567');
  assert.equal(F.fmtWei('not a number'), '0');
  assert.equal(F.parseGenOrZero(''), 0n);
  assert.equal(F.parseGenOrZero('0.00'), 0n);
  assert.equal(F.parseGenOrZero('0,000'), 0n);
  assert.equal(F.parseGenOrZero('0,0'), null);
  assert.equal(F.parseGenOrZero('2'), 2n * 10n ** 18n);
  assert.equal(F.weiString('-5'), '0');
  assert.equal(F.weiString(undefined), '0');
  assert.equal(F.weiToInput(15n * 10n ** 17n), '1.5');
  assert.equal(F.groupedIntDigits('1,000,000'), '1000000');
  assert.equal(F.groupedIntDigits('1,00'), null);
  assert.equal(F.groupedIntDigits('1000'), '1000');
});

test('splitWei floors the seller share, buyer keeps remainder', () => {
  assert.deepEqual(F.splitWei('1000', 33),
    { sellerWei: '330', buyerWei: '670', percent: 33 });
  assert.deepEqual(F.splitWei('3', 50),
    { sellerWei: '1', buyerWei: '2', percent: 50 });
  assert.deepEqual(F.splitWei('100', 150),
    { sellerWei: '100', buyerWei: '0', percent: 100 });
  assert.deepEqual(F.splitWei('garbage', 50),
    { sellerWei: '0', buyerWei: '0', percent: 50 });
});

test('tolerant contract-JSON parsing helpers', () => {
  assert.deepEqual(F.parseMaybe('{"a":1}'), { a: 1 });
  assert.equal(F.parseMaybe('not json'), 'not json');
  assert.deepEqual(F.asList('[1,2]'), [1, 2]);
  assert.deepEqual(F.asList({ deals: [3] }), [3]);
  assert.deepEqual(F.asList({ nope: true }), []);
  assert.equal(F.pick({ a: '', b: 2 }, ['a', 'b'], 9), 2);
  assert.equal(F.pick(null, ['a'], 9), 9);
  assert.equal(F.num('42'), 42);
  assert.equal(F.num('x', 7), 7);
  assert.deepEqual(F.normEvidenceItems(
    [{ url: 'https://a.example.com/', evidence_hash: 'h' }, 'junk', {}]),
    [{ url: 'https://a.example.com/', evidenceHash: 'h',
      evidenceExcerpt: '' }]);
  assert.deepEqual(F.normEvidenceItems(undefined), []);
  assert.deepEqual(F.normDeliveryFiles(
    [{ name: 'a.csv', sha256: HASH }]),
    [{ name: 'a.csv', sha256: HASH }]);
});

test('normDeal normalizes current and legacy payloads', () => {
  const deal = F.normDeal({
    deal_id: 7, buyer: ADDR, seller: F.ZERO, title: 'Job',
    criteria: 'Done means done', state: 'listed',
    total_amount_wei: '2000000000000000000',
    milestones: [
      { title: 'Draft', criteria: 'c1', amount_wei: '500', state: 'OPEN' },
      { title: 'Final', criteria: 'c2', amount_wei: '1500',
        state: 'PENDING' },
    ],
  });
  assert.equal(deal.id, 7);
  assert.equal(deal.state, 'LISTED');
  assert.equal(deal.amountWei, '2000000000000000000');
  assert.equal(deal.milestones.length, 2);
  assert.equal(deal.milestones[1].index, 1);
  assert.equal(deal.sellerAssigned, false);

  // Legacy single-milestone payload: synthesized from deal fields.
  const legacy = F.normDeal({
    id: 3, buyer: ADDR, seller: ADDR, title: 'Old', state: 'OPEN',
    amount_wei: '1000', delivery_url: 'https://a.example.com/',
  });
  assert.equal(legacy.single, true);
  assert.equal(legacy.milestones.length, 1);
  assert.equal(legacy.milestones[0].deliveryUrl,
    'https://a.example.com/');
  assert.equal(F.normDeal('junk'), null);
  assert.deepEqual(
    F.normDeals([{ deal_id: 1 }, { deal_id: 5 }, 'junk'])
      .map((d) => d.id),
    [5, 1]);
});

test('refundableWei and closedSplit follow milestone states', () => {
  const deal = F.normDeal({
    deal_id: 1, buyer: ADDR, seller: ADDR, title: 'T', state: 'OPEN',
    milestones: [
      { title: 'a', amount_wei: '100', state: 'RELEASED' },
      { title: 'b', amount_wei: '200', state: 'OPEN' },
      { title: 'c', amount_wei: '400', state: 'PENDING' },
      { title: 'd', amount_wei: '800', state: 'CANCELLED' },
    ],
  });
  assert.equal(F.refundableWei(deal), '600');
  assert.equal(F.refundableWei(deal, 2), '400');
  assert.deepEqual(F.closedSplit(deal.milestones[0]),
    { sellerWei: '100', buyerWei: '0', percent: 100 });
  assert.deepEqual(F.closedSplit(deal.milestones[3]),
    { sellerWei: '0', buyerWei: '800', percent: 0 });
  assert.equal(F.closedSplit(deal.milestones[1]), null);
});

test('dealMatchesQuery: every word, across deal and milestones', () => {
  const deal = F.normDeal({
    deal_id: 12, buyer: ADDR, seller: F.ZERO,
    title: 'Landing page', criteria: 'Hero and pricing',
    state: 'LISTED',
    milestones: [{ title: 'Wireframe', criteria: 'Mobile first',
      amount_wei: '1', state: 'OPEN' }],
  });
  assert.equal(F.dealMatchesQuery(deal, ''), true);
  assert.equal(F.dealMatchesQuery(deal, 'landing'), true);
  assert.equal(F.dealMatchesQuery(deal, 'LANDING pricing'), true);
  assert.equal(F.dealMatchesQuery(deal, 'wireframe mobile'), true);
  assert.equal(F.dealMatchesQuery(deal, '#12'), true);
  assert.equal(F.dealMatchesQuery(deal, ADDR.slice(0, 10)), true);
  assert.equal(F.dealMatchesQuery(deal, 'landing missing'), false);
  assert.equal(F.dealMatchesQuery(deal, 'backend'), false);
  assert.equal(F.dealMatchesQuery(null, ''), true);
});

test('filter state round-trips through the URL query', () => {
  assert.equal(F.filterStateToQuery(F.DEFAULT_FILTER_STATE), '');
  assert.deepEqual(F.parseFilterQuery(''), { ...F.DEFAULT_FILTER_STATE });
  assert.deepEqual(F.parseFilterQuery('?'),
    { ...F.DEFAULT_FILTER_STATE });

  const state = {
    boardQuery: 'landing page', boardState: 'DISPUTED',
    boardSort: 'amountDesc', boardTag: '', boardMinGen: '',
    boardMaxGen: '', mineQuery: '#12', mineRole: 'SELLER',
    mineState: 'ACTIVE', mineNeedsAction: true,
  };
  const query = F.filterStateToQuery(state);
  assert.match(query, /bq=landing\+page/);
  assert.match(query, /bs=DISPUTED/);
  assert.match(query, /bsort=amountDesc/);
  assert.match(query, /mq=%2312/);
  assert.match(query, /mrole=SELLER/);
  assert.match(query, /ms=ACTIVE/);
  assert.match(query, /mact=1/);
  assert.deepEqual(F.parseFilterQuery('?' + query), state);
  assert.deepEqual(F.parseFilterQuery(query), state);

  // Defaults are omitted, one at a time.
  assert.equal(F.filterStateToQuery(
    { ...F.DEFAULT_FILTER_STATE, boardState: 'ALL' }), 'bs=ALL');
  assert.equal(F.filterStateToQuery(
    { ...F.DEFAULT_FILTER_STATE, mineQuery: '  x  ' }), 'mq=x');
});

test('parseFilterQuery rejects junk and keeps old ACTION links', () => {
  const parsed = F.parseFilterQuery(
    '?bs=BOGUS&bsort=nope&mrole=ADMIN&ms=WHATEVER&mact=yes&extra=1');
  assert.deepEqual(parsed, { ...F.DEFAULT_FILTER_STATE });
  // Pre-toggle links carried needs-action in the state filter.
  const legacy = F.parseFilterQuery('?ms=ACTION');
  assert.equal(legacy.mineNeedsAction, true);
  assert.equal(legacy.mineState, 'ALL');
  assert.equal(F.parseFilterQuery('?mact=true').mineNeedsAction, true);
  assert.equal(F.parseFilterQuery('?mact=0').mineNeedsAction, false);
  // Over-long queries are capped, not trusted.
  assert.equal(F.parseFilterQuery('?bq=' + 'x'.repeat(500))
    .boardQuery.length, 200);
});

test('leftText / windowText speak the active language', () => {
  const now = Math.floor(Date.now() / 1000);
  F.__setLang('en');
  assert.equal(F.leftText(now - 60), F.t('overdue'));
  assert.equal(F.leftText(now + 2 * 86400 + 3 * 3600 + 60),
    F.t('leftDH', { d: 2, h: 3 }));
  assert.equal(F.windowText(604800), F.t('win7d'));
  assert.equal(F.windowText(2 * 86400), F.t('win2d'));
  F.__setLang('zh');
  assert.equal(F.windowText(15 * 86400), '15 天');
  F.__setLang('en');
});

test('isoTs gives <time datetime> a machine-readable instant', () => {
  assert.equal(F.isoTs(0), '');
  assert.equal(F.isoTs(''), '');
  assert.equal(F.isoTs('not-a-time'), '');
  assert.equal(F.isoTs(1767225600), '2026-01-01T00:00:00.000Z');
  assert.equal(F.isoTs('1767225600'), '2026-01-01T00:00:00.000Z');
});

test('text length counts code points, not UTF-16 units', () => {
  assert.equal(F.charCount('abc'), 3);
  assert.equal(F.charCount('😀😀'), 2);
  assert.equal(F.charCount('a😀b'), 3);
  assert.equal(F.charCount(''), 0);
  assert.equal(F.charCount(null), 0);
  // A delivery URL at the 500-code-point cap with astral
  // characters is accepted; one code point over is refused.
  const base = 'https://example.com/';
  const atCap = base + '😀'.repeat(500 - base.length);
  assert.equal(F.charCount(atCap), 500);
  assert.deepEqual(F.checkDeliveryUrl(atCap), { ok: true, url: atCap });
  assert.equal(
    F.checkDeliveryUrl(atCap + '😀').code, 'errUrlTooLong',
  );
  // File names likewise: 120 astral characters fit the cap.
  const name = '😀'.repeat(120);
  const parsed = F.parseFileCommitments(`${name} | ${HASH}`);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.files[0].name, name);
  assert.equal(
    F.parseFileCommitments(`${name}😀 | ${HASH}`).code,
    'errFileNameTooLong',
  );
});

test('maxlength is relaxed past the code-point caps; share URL drops query', () => {
  const app = readSource('app.js');
  const template = readSource('index.template.html');
  // No attribute still caps at the code-point limit itself
  // (maxlength counts UTF-16 units, so that would truncate
  // astral text at half the contract limit).
  assert.doesNotMatch(template, /maxlength="(200|2000)"/);
  assert.match(template, /id="fTitle" maxlength="400"/);
  assert.match(template, /id="fCriteria" maxlength="4000"/);
  assert.doesNotMatch(app, /maxlength="200"/);
  assert.doesNotMatch(app, /maxlength="2000"/);
  assert.match(app, /maxlength="\$\{2\*\(f\.max\|\|2000\)\}"/);
  // Counters count code points.
  assert.match(app, /charCount\(el\.value\)/);
  assert.match(app, /charCount\(\$\("fTitle"\)\.value\)/);
  // The share link is origin + path + #deal= only: no query
  // string (filters or anything else) rides along.
  assert.match(
    app,
    /function dealShareUrl\(id\)\{\s*return location\.origin\+location\.pathname\+"#deal="\+id;\s*\}/,
  );
});

test('receipt names normalize; consensus failure is not success', () => {
  assert.equal(F.receiptExecutionName(
    { txExecutionResultName: ' finished_with_return ' }),
  'FINISHED_WITH_RETURN');
  assert.equal(F.receiptExecutionName({ txExecutionResult: 1 }),
    'FINISHED_WITH_RETURN');
  assert.equal(F.receiptExecutionName({ txExecutionResult: '2' }),
    'FINISHED_WITH_ERROR');
  // A boolean is not result 1, however Number() reads it.
  assert.equal(F.receiptExecutionName({ txExecutionResult: true }), null);
  assert.equal(F.receiptExecutionName(null), null);
  assert.equal(F.receiptConsensusName({ resultName: 'majority_disagree' }),
    'MAJORITY_DISAGREE');
  assert.ok(F.CONSENSUS_FAILURE_NAMES.has(
    F.receiptConsensusName({ resultName: 'majority_disagree' })));
  // The app must consult the consensus name before succeeding.
  const app = readSource('app.js');
  assert.match(app, /CONSENSUS_FAILURE_NAMES\.has\(consensus\)/);
});

test('broadcast hash and fee estimate shapes are validated', () => {
  assert.equal(F.isTxHash('0x' + 'a'.repeat(64)), true);
  for (const bad of [undefined, null, '', '0x1234', 'a'.repeat(64), 42]) {
    assert.equal(F.isTxHash(bad), false, String(bad));
  }
  assert.equal(F.feeEstimateWei(
    { distribution: {}, messageAllocations: [], feeValue: 7n }), 7n);
  assert.equal(F.feeEstimateWei({ distribution: {}, feeValue: '12' }), 12n);
  assert.equal(F.feeEstimateWei({ distribution: {}, feeValue: 0 }), 0n);
  for (const bad of [
    null, undefined, {}, { feeValue: 7n },
    { distribution: null, feeValue: 7n },
    { distribution: {}, feeValue: -1n },
    { distribution: {}, feeValue: 1.5 },
    { distribution: {}, feeValue: 'x' },
    { distribution: {}, messageAllocations: {}, feeValue: 7n },
  ]) {
    assert.equal(F.feeEstimateWei(bad), null, String(bad && bad.feeValue));
  }
  // send() refuses to persist an untrackable hash.
  const app = readSource('app.js');
  assert.match(app, /if\(!isTxHash\(hash\)\)/);
  assert.match(app, /feeEstimateWei\(e\)===null/);
});

test('deal deep link only names safe-integer ids', () => {
  assert.equal(F.dealIdFromHash('#deal=12'), 12);
  assert.equal(F.dealIdFromHash('#deal=0'), 0);
  assert.equal(F.dealIdFromHash('#board'), null);
  assert.equal(F.dealIdFromHash(''), null);
  // Number() would round this onto a different deal.
  assert.equal(F.dealIdFromHash('#deal=9007199254740993'), null);
  assert.equal(F.dealIdFromHash('#deal=' + '9'.repeat(400)), null);
});

test('amount helpers handle zero spellings and negative wei', () => {
  assert.equal(F.parseGenOrZero('0e0'), 0n);
  assert.equal(F.parseGenOrZero('.0'), 0n);
  assert.equal(F.parseGenOrZero('0.0e-5'), 0n);
  assert.equal(F.parseGenOrZero('0,000e2'), 0n);
  assert.equal(F.weiToInput(-15n * 10n ** 17n), '-1.5');
  assert.equal(F.weiToInput(-1n), '-0.000000000000000001');
  assert.equal(F.fmtWei(15n * 10n ** 17n, -1), '1');
  assert.equal(F.fmtWei(15n * 10n ** 17n, 100), '1.5');
});

test('malformed money payloads normalize instead of displaying', () => {
  const deal = F.normDeal({
    deal_id: 1, buyer: ADDR, seller: ADDR, title: 'T', state: 'OPEN',
    total_amount_wei: '-500',
    milestones: [{ title: 'm', amount_wei: '-500', state: 'OPEN' }],
  });
  assert.equal(deal.amountWei, '0');
  assert.equal(deal.milestones[0].amountWei, '0');
  // A settlement split that does not add up falls back to percent.
  assert.deepEqual(F.closedSplit({
    state: 'SETTLED', amountWei: '100', sellerPercent: 50,
    settlement: { sellerWei: '-50', buyerWei: '150' },
  }), { sellerWei: '50', buyerWei: '50', percent: 50 });
  assert.deepEqual(F.closedSplit({
    state: 'SETTLED', amountWei: '100', sellerPercent: 50,
    settlement: { sellerWei: '30', buyerWei: '30' },
  }), { sellerWei: '50', buyerWei: '50', percent: 50 });
  assert.deepEqual(F.closedSplit({
    state: 'SETTLED', amountWei: '100', sellerPercent: 50,
    settlement: { sellerWei: '30', buyerWei: '70' },
  }), { sellerWei: '30', buyerWei: '70', percent: 50 });
});

test('delivery URL trim mirrors the contract (BOM refused)', () => {
  assert.equal(
    F.checkDeliveryUrl('\ufeffhttps://example.com/').code,
    'errTextFormatControls',
  );
  assert.deepEqual(F.checkDeliveryUrl('\u0085https://example.com/'),
    { ok: true, url: 'https://example.com/' });
  // Filter queries cap in code points, never splitting a pair.
  const parsed = F.parseFilterQuery('?bq=' + '😀'.repeat(201));
  assert.equal([...parsed.boardQuery].length, 200);
});

test('webhook draft storage whitelists fields, backend base is clean', () => {
  const app = readSource('app.js');
  // No spreading the previous stored record forward.
  assert.doesNotMatch(app, /\{\.\.\.prev,\.\.\.notifyDraft\(\)/);
  assert.match(app, /validHttpUrl\(\$\("notifyBackend"\)\.value,\{base:true\}\)/);
});

test('partial release and dispute reply normalize; closedSplit includes partial', () => {
  const deal = F.normDeal({
    deal_id: 9, buyer: ADDR, seller: ADDR, title: 'T', state: 'DISPUTED',
    total_amount_wei: '1000',
    milestones: [{
      title: 'm', amount_wei: '600', original_amount_wei: '1000',
      partial_released_wei: '400', partial_release_percent: 40,
      partial_release_count: 1, overall_seller_percent: 0,
      state: 'DISPUTED', dispute_response: 'done it',
      dispute_response_count: 1, dispute_reply: 'not the last part',
      dispute_reply_at: 123, dispute_reply_count: 2,
    }],
  });
  const m = deal.milestones[0];
  assert.equal(m.amountWei, '600');
  assert.equal(m.originalAmountWei, '1000');
  assert.equal(m.partialReleasedWei, '400');
  assert.equal(m.partialReleasePercent, 40);
  assert.equal(m.partialReleaseCount, 1);
  assert.equal(m.disputeReply, 'not the last part');
  assert.equal(m.disputeReplyCount, 2);
  assert.equal(F.closedSplit(m), null);
  // Judged at 50% of the remainder: seller 400 + 300, buyer 300,
  // overall 40 + 50*60/100 = 70% of the original.
  const closed = F.normDeal({
    deal_id: 9, buyer: ADDR, seller: ADDR, title: 'T', state: 'SETTLED',
    total_amount_wei: '1000',
    milestones: [{
      title: 'm', amount_wei: '600', original_amount_wei: '1000',
      partial_released_wei: '400', partial_release_percent: 40,
      partial_release_count: 1, overall_seller_percent: 70,
      state: 'SETTLED', seller_percent: 50, outcome: 'judged',
      verdict: 'partial',
    }],
  }).milestones[0];
  assert.deepEqual(F.closedSplit(closed),
    { sellerWei: '700', buyerWei: '300', percent: 70 });
  // Legacy payload without the new fields reads as no partial.
  const legacy = F.normDeal({
    deal_id: 10, buyer: ADDR, seller: ADDR, title: 'T', state: 'OPEN',
    milestones: [{ title: 'm', amount_wei: '500', state: 'OPEN' }],
  }).milestones[0];
  assert.equal(legacy.originalAmountWei, '500');
  assert.equal(legacy.partialReleasedWei, '0');
  assert.equal(legacy.disputeReply, '');
});

test('"/" search shortcut fires only outside editable fields', () => {
  const body = { tagName: 'BODY' };
  assert.equal(F.isSearchShortcut({ key: '/', target: body }), true);
  assert.equal(F.isSearchShortcut({ key: '/', target: { tagName: 'BUTTON' } }), true);
  assert.equal(F.isSearchShortcut({ key: 'a', target: body }), false);
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    assert.equal(
      F.isSearchShortcut({ key: '/', target: { tagName } }), false, tagName);
  }
  assert.equal(F.isSearchShortcut({
    key: '/', target: { tagName: 'DIV', isContentEditable: true },
  }), false);
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    assert.equal(F.isSearchShortcut({
      key: '/', target: body, [modifier]: true,
    }), false, modifier);
  }
  // IME composition (Chinese input) must never trigger it.
  assert.equal(F.isSearchShortcut({
    key: '/', target: body, isComposing: true,
  }), false);
  assert.equal(F.isSearchShortcut({
    key: '/', target: body, keyCode: 229,
  }), false);
  assert.equal(F.isSearchShortcut(null), false);
  // Wiring: the input advertises the shortcut, a visible kbd
  // hint sits in its label, and app.js guards open dialogs.
  const template = readSource('index.template.html');
  assert.match(template, /id="boardQuery"[^>]*aria-keyshortcuts="\/"/);
  assert.match(template, /class="search-kbd" aria-hidden="true">\/<\/kbd>/);
  const app = readSource('app.js');
  assert.match(app, /isSearchShortcut\(e\)/);
  assert.match(app, /walletModalBg"\)\.classList\.contains\("show"\)\) return;/);
  assert.match(readSource('styles.css'), /@media\(pointer:coarse\)\{\.search-kbd\{display:none\}\}/);
});
