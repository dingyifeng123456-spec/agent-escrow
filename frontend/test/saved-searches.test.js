// Round 54: saved searches -- validation mirroring the
// contract, canonical row normalization, amount-range
// board filtering, filter-state URL round-trip, capability
// gating, copy in both languages, and the app wiring
// (panel, save/apply/delete flows, activity labels).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const GEN = '1000000000000000000';

test('validateSavedSearch canonicalizes or refuses', () => {
  assert.deepEqual(F.validateSavedSearch({
    name: ' Logo work ', query: ' logo  design ',
    tag: 'Web-Design', state: 'listed',
    sort: 'AMOUNT_DESC', min_amount_wei: 0n,
    max_amount_wei: 5n * BigInt(GEN),
  }), {
    search: {
      name: 'Logo work', query: 'logo design',
      tag: 'web-design', state: 'LISTED',
      sort: 'amount_desc', min_amount_wei: '0',
      max_amount_wei: '5000000000000000000',
    },
  });
  assert.equal(F.validateSavedSearch({
    name: 'N', state: 'ALL', tag: 'logo',
  }).search.state, '');
  for (const [input, error] of [
    [{ query: 'logo' }, 'name'],
    [{ name: 'x'.repeat(41), query: 'logo' }, 'name'],
    [{ name: 'two\nlines', query: 'logo' }, 'name'],
    [{ name: 'N', query: 'q'.repeat(201) }, 'query'],
    [{ name: 'N', tag: 'web--design' }, 'tag'],
    [{ name: 'N', state: 'PENDING' }, 'state'],
    [{ name: 'N', query: 'logo', sort: 'cheapest' }, 'sort'],
    [{ name: 'N', min_amount_wei: '9',
      max_amount_wei: '4' }, 'range'],
    [{ name: 'N', sort: 'oldest' }, 'empty'],
  ]) {
    assert.equal(F.validateSavedSearch(input).error, error,
      JSON.stringify(input));
  }
  assert.equal(F.MAX_SAVED_SEARCHES, 20);
  assert.deepEqual(F.SAVED_SEARCH_SORTS, [
    'newest', 'oldest', 'amount_desc', 'amount_asc',
    'ending_soon',
  ]);
  // Board sort spellings map both ways.
  for (const [board, saved] of Object.entries(
    F.BOARD_SORT_TO_SAVED)) {
    assert.equal(F.SAVED_SORT_TO_BOARD[saved], board);
  }
});

test('normSavedSearches keeps canonical rows only', () => {
  const row = {
    name: 'Logo work', query: 'logo', tag: 'web-design',
    state: 'LISTED', sort: 'amount_desc',
    min_amount_wei: '0', max_amount_wei: GEN,
    created_at: 1000, updated_at: 2000,
  };
  const rows = F.normSavedSearches({ searches: [
    row,
    { ...row, name: 'Copy' },
    { ...row, name: 'LOGO WORK', query: 'other' },
    { ...row, name: 'Bad', tag: 'Web-Design' },
    { ...row, name: 'Also bad', state: 'PENDING' },
    'junk',
    { ...row, name: 'Data', query: 'data', tag: '',
      state: '', sort: 'newest', max_amount_wei: '0' },
  ] });
  assert.deepEqual(rows.map((r) => r.name),
    ['Logo work', 'Data']);
  assert.equal(rows[0].created_at, 1000);
  assert.deepEqual(F.normSavedSearches(undefined), []);
  assert.deepEqual(F.normSavedSearches({}), []);
});

test('amount filter and filter-state URL carry the range', () => {
  const deal = { amountWei: (2n * BigInt(GEN)).toString() };
  assert.equal(F.dealMatchesAmount(deal, 0n, 0n), true);
  assert.equal(F.dealMatchesAmount(
    deal, BigInt(GEN), 3n * BigInt(GEN)), true);
  assert.equal(F.dealMatchesAmount(
    deal, 3n * BigInt(GEN), 0n), false);
  assert.equal(F.dealMatchesAmount(deal, 0n, BigInt(GEN)),
    false);
  assert.equal(F.dealMatchesAmount(null, 0n, 0n), false);
  const query = F.filterStateToQuery({
    boardMinGen: '0.5', boardMaxGen: '5',
  });
  assert.equal(query, 'bmin=0.5&bmax=5');
  const parsed = F.parseFilterQuery('?' + query);
  assert.equal(parsed.boardMinGen, '0.5');
  assert.equal(parsed.boardMaxGen, '5');
  // Malformed or zero bounds filter nothing and drop out.
  assert.equal(F.filterStateToQuery({
    boardMinGen: 'abc', boardMaxGen: '0',
  }), '');
  const junk = F.parseFilterQuery('?bmin=abc&bmax=-1');
  assert.equal(junk.boardMinGen, '');
  assert.equal(junk.boardMaxGen, '');
});

test('saved searches capability gates on interface 18', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.savedSearches, 18);
  assert.equal(F.featureAvailable(17, 'savedSearches'), false);
  assert.equal(F.featureAvailable(18, 'savedSearches'), true);
  assert.equal(F.featureAvailable(null, 'savedSearches'), null);
  // Deleting at the spent rolling cap is interface 23.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.discoveryExitActions, 23);
  assert.equal(F.featureAvailable(
    23, 'discoveryExitActions'), true);
});

test('saved-search copy exists in both languages; app is wired', () => {
  for (const key of [
    'boardMinLabel', 'boardMaxLabel', 'savedSearchesTitle',
    'savedSearchesSub', 'savedSearchNameLabel',
    'savedSearchSave', 'savedSearchApply',
    'savedSearchDelete', 'savedSearchesEmpty',
    'savedSearchErrEmpty', 'savedSearchErrDuplicate',
    'savedSearchErrCap', 'modalSavedSearchTitle',
    'modalDeleteSearchTitle', 'receiptSearchSaved',
    'receiptSearchDeleted', 'evSearchSaved',
    'evSearchDeleted', 'methodSaveSearch',
    'methodDeleteSearch',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  const app = readSource('app.js');
  for (const needle of [
    'renderSavedSearches', 'saveSearchFlow',
    'deleteSearchFlow', 'applySavedSearch',
    'loadMySavedSearches', 'get_saved_searches',
    'save_search', 'delete_saved_search',
    'search_saved', 'search_deleted', 'savedSearches',
    'boardMinGen', 'boardMaxGen', 'dealMatchesAmount',
  ]) {
    assert.ok(app.includes(needle), `app wires ${needle}`);
  }
  const template = readSource('index.template.html');
  for (const needle of [
    'id="boardMin"', 'id="boardMax"',
    'id="boardSavedSearches"',
  ]) {
    assert.ok(template.includes(needle),
      `template has ${needle}`);
  }
});
