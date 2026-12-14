// Round 53: deal category tags -- canonical labels, the
// editor input parser, exact board filtering, capability
// gating, copy in both languages, and the app wiring
// (chips, editor, board tag filter, activity label).

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();

test('normDealTags canonicalizes and drops foreign labels', () => {
  assert.deepEqual(
    F.normDealTags(['Web-Design', ' logo ', 'LOGO', 'a',
      'web--design', '-x', 'x-', 'web_design', 7]),
    ['logo', 'web-design'],
  );
  assert.deepEqual(F.normDealTags(undefined), []);
  assert.deepEqual(F.normDealTags('logo'), []);
  assert.equal(F.isDealTag('3d-print'), true);
  assert.equal(F.isDealTag('a'), false);
  assert.equal(F.MAX_DEAL_TAGS, 5);
});

test('parseDealTagInput mirrors the contract refusals', () => {
  assert.deepEqual(
    F.parseDealTagInput('Web-Design, logo branding'),
    { tags: ['branding', 'logo', 'web-design'] },
  );
  assert.deepEqual(F.parseDealTagInput(''), { tags: [] });
  assert.deepEqual(F.parseDealTagInput('  , '), { tags: [] });
  assert.equal(F.parseDealTagInput('web design ok!').error,
    'format');
  assert.equal(F.parseDealTagInput('logo, LOGO').error,
    'duplicate');
  assert.equal(
    F.parseDealTagInput('a1 b2 c3 d4 e5 f6').error, 'tooMany');
});

test('dealHasTag is exact; search and filter state carry tags', () => {
  const deal = F.normDeal({
    deal_id: 3, buyer: '0x1111111111111111111111111111111111111111',
    seller: '0x0000000000000000000000000000000000000000',
    state: 'LISTED', title: 'Logo work', criteria: 'Three options.',
    tags: ['logo-design', 'branding'],
  });
  assert.deepEqual(deal.tags, ['branding', 'logo-design']);
  assert.equal(F.dealHasTag(deal, 'logo-design'), true);
  assert.equal(F.dealHasTag(deal, 'logo'), false);
  assert.equal(F.dealHasTag(deal, ''), true);
  assert.equal(F.dealMatchesQuery(deal, 'branding'), true);
  const query = F.filterStateToQuery({ boardTag: 'Logo-Design' });
  assert.equal(query, 'btag=logo-design');
  assert.equal(F.parseFilterQuery('?' + query).boardTag,
    'logo-design');
  assert.equal(F.parseFilterQuery('?btag=bad--tag').boardTag, '');
  // Template carries the classification with the terms.
  assert.deepEqual(F.buildDealTemplate(deal).tags, deal.tags);
});

test('tags capability gates on interface 17', () => {
  assert.equal(F.SUPPORTED_INTERFACE_VERSION, 31);
  assert.equal(F.FEATURE_MIN_INTERFACE_VERSION.dealTags, 17);
  assert.equal(F.featureAvailable(16, 'dealTags'), false);
  assert.equal(F.featureAvailable(17, 'dealTags'), true);
  assert.equal(F.featureAvailable(null, 'dealTags'), null);
  // Clearing at the spent lifetime cap is interface 23.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.discoveryExitActions, 23);
  assert.equal(F.featureAvailable(
    22, 'discoveryExitActions'), false);
  assert.equal(F.featureAvailable(
    23, 'discoveryExitActions'), true);
  // Interface 26 freezes the tags once a delivery has
  // been submitted, on any milestone.
  assert.equal(
    F.FEATURE_MIN_INTERFACE_VERSION.tagFreezeAfterDelivery, 26);
  assert.equal(F.featureAvailable(
    25, 'tagFreezeAfterDelivery'), false);
  assert.equal(F.featureAvailable(
    26, 'tagFreezeAfterDelivery'), true);
  const live = (versions) => ({
    milestones: versions.map((deliveryVersion) => ({
      deliveryVersion,
    })),
  });
  assert.equal(F.dealTagsFrozen(live([0, 0])), false);
  assert.equal(F.dealTagsFrozen(live([0, 1])), true);
  assert.equal(F.dealTagsFrozen(live([2])), true);
  assert.equal(F.dealTagsFrozen({ milestones: [] }), false);
  assert.equal(F.dealTagsFrozen(null), false);
  // The editor freezes only where the deployment does.
  const app = readSource('app.js');
  assert.ok(app.includes('dealTagsFrozen(deal)'));
  assert.ok(app.includes('"tagFreezeAfterDelivery")!==false'));
  assert.ok(app.includes('tagsFrozenHint'));
});

test('tags copy exists in both languages; app is wired', () => {
  for (const key of [
    'boardTagLabel', 'boardTagPh', 'tagsTitle', 'tagsEditLabel',
    'tagsSave', 'tagsHint', 'tagsErrFormat', 'tagsErrDuplicate',
    'tagsErrTooMany', 'tagsErrSame', 'modalTagsTitle',
    'receiptTagsSet', 'evDealTagsSet', 'methodSetTags',
    'tagsFrozenHint',
  ]) {
    assert.notEqual(F.I18N.en[key], undefined, `en has ${key}`);
    assert.notEqual(F.I18N.zh[key], undefined, `zh has ${key}`);
  }
  const app = readSource('app.js');
  for (const needle of [
    'tagsHtml', 'setTagsFlow', 'set_deal_tags',
    'data-tag-filter', 'data-set-tags', 'deal_tags_set',
    'dealTags', 'boardTag',
  ]) {
    assert.ok(app.includes(needle), `app wires ${needle}`);
  }
  const template = readSource('index.template.html');
  assert.ok(template.includes('id="boardTag"'));
});
