import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const app = readSource('app.js');
const template = readSource('index.template.html');
const styles = readSource('styles.css');

// A control that removes or hides itself must hand focus
// somewhere deliberate: dismissing a banner, clearing the
// transaction history, dismissing the pending-transaction
// strip, or loading the last page (the load-more button
// hides) all used to drop keyboard focus to <body>, so the
// next Tab restarted from the top of the page.
test('self-removing controls hand focus over, never to body', () => {
  assert.ok(app.includes('const focusMain=()=>{ const m=$("top");'));
  // Error banner: next banner's action, else main.
  assert.ok(app.includes(
    '.querySelector("[data-banner-retry],[data-banner-dismiss]")'));
  assert.ok(app.includes(
    'if(next) next.focus({preventScroll:true}); else focusMain();'));
  // Version notice dismiss and pending-strip dismiss.
  assert.ok(app.includes('if(hadFocus) focusMain();'
    + '   // the dismiss button just hid itself'));
  assert.ok(app.includes(
    'if(document.activeElement===document.body) focusMain();'));
  // Transaction-history clear lands back on the fold summary.
  assert.ok(app.includes(
    'document.querySelector("#txHistoryFold summary")'));
  // Load-more buttons hide on the last page: focus moves to
  // the section they were paging.
  for (const [btn, section] of [['boardMore', 'board'],
      ['mineMore', 'mine'], ['activityMore', 'activity']]) {
    assert.ok(app.includes(
      `if(more.hidden&&hadFocus) $("${section}")`
      + '.focus({preventScroll:true});'), btn);
    assert.ok(template.includes(
      `<section class="block" id="${section}" data-view=`),
      section);
  }
  assert.ok(template.includes(
    '<main class="wrap" id="top" tabindex="-1">'));
  assert.ok(styles.includes(
    'section.block[tabindex]:focus,main[tabindex]:focus'
    + '{outline:none}'));
});

// Hover and keyboard focus hold the toast independently:
// one shared boolean meant the pointer leaving dismissed
// the toast from under a focused transaction link (and
// focus leaving dismissed it from under the pointer).
test('toast hover and focus holds are independent', () => {
  assert.ok(!app.includes('toastHeld'));
  assert.ok(app.includes('let toastHover=false, toastFocus=false;'));
  assert.ok(app.includes('if(toastHover||toastFocus) return;'));
  assert.ok(app.includes(
    'if(e.relatedTarget&&$("toast").contains(e.relatedTarget))'
    + ' return;'));
});

// Notify validation errors are associated with their field
// (aria-describedby hint + inline error, like the create
// form), not only announced once in the status box: a
// screen reader returning to the field reads the reason
// back. The inline text carries data-i18n so a language
// switch re-renders it, and typing clears it.
test('notify errors are inline and field-associated', () => {
  for (const id of ['notifyUrl', 'notifyBackend', 'notifyAddress']) {
    assert.ok(template.includes(
      `aria-describedby="${id}Hint ${id}Err"`), id);
    assert.ok(template.includes(
      `<span class="hint err" id="${id}Err" hidden></span>`), id);
    assert.ok(template.includes(`id="${id}Hint"`), id);
  }
  assert.ok(template.includes(
    'aria-describedby="notifyEventsErr"'));
  assert.ok(template.includes(
    '<span class="hint err" id="notifyEventsErr" hidden></span>'));
  assert.ok(template.includes(
    'aria-describedby="notifyApiKeyHint"'));
  assert.ok(app.includes('errEl.dataset.i18n=msgKey;'));
  assert.ok(app.includes('delete el.dataset.i18n;'));
  assert.ok(app.includes('?"notifyEventsErr"'));
});

// A page whose script cannot start must offer the recovery
// action, not just advise it in prose, in both boot paths
// and both languages; the no-script message is bilingual
// too (the language switch itself needs script).
test('boot failure offers reload, noscript is bilingual', () => {
  for (const name of ['boot.js', 'bundle-loader.js']) {
    const src = readSource(name);
    assert.ok(src.includes('id=\\"aeBootReload\\"'), name);
    assert.ok(src.includes('location.reload()'), name);
    assert.ok(src.includes('刷新页面'), name);
    assert.ok(src.includes('Reload page'), name);
  }
  assert.ok(template.includes(
    'Agent Escrow 需要 JavaScript 才能读取链上数据'));
});

// A Chinese IME in full-width mode types full-width digits
// and punctuation. The amount is unambiguous, so it parses
// instead of being refused -- with the grouping rules
// intact ("１，５" is still not 15, exactly like "1,5").
// Modal number fields (percent, custom hours) normalize
// the same way; stored text is never rewritten.
test('full-width numeric input parses like half-width', () => {
  assert.equal(F.parseGen('１，０００．５'),
    1000500000000000000000n);
  assert.equal(F.parseGen('1。5'), 1500000000000000000n);
  assert.equal(F.parseGen('１２'), 12000000000000000000n);
  assert.equal(F.parseGen('１，５'), null);
  assert.equal(F.parseGenOrZero('０'), 0n);
  assert.equal(F.parseGenOrZero('０．０'), 0n);
  assert.equal((app.match(/normalizeNumberText\(el\.value\)/g)
    || []).length, 2,
    'modal preview and confirm both normalize number fields');
});

// Search matches across width: a full-width query from a
// Chinese IME finds the half-width card text, and a
// full-width card title is found by a half-width query.
test('search matching is width-insensitive', () => {
  const deal = { id: 12, title: 'Landing Page', criteria: 'x',
    buyer: '0xABC', seller: '',
    milestones: [{ title: 'ＡＢ阶段', criteria: '' }] };
  assert.equal(F.dealMatchesQuery(deal, '＃１２'), true);
  assert.equal(F.dealMatchesQuery(deal, 'ｌａｎｄｉｎｇ'), true);
  assert.equal(F.dealMatchesQuery(deal, 'ab阶段'), true);
  assert.equal(F.dealMatchesQuery(deal, '＃１３'), false);
});
