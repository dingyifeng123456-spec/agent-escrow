import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const app = readSource('app.js');
const template = readSource('index.template.html');

// Modal percent / custom-hours fields rendered as
// type="number": the browser sanitizes full-width digits to ""
// before normalizeNumberText can see them (so the round-38
// full-width support never reached these fields), maxlength is
// ignored, and a scroll wheel over the focused field silently
// changes the percent about to be signed. Text + inputmode is
// the GOV.UK pattern; the validators already enforce ranges.
test('modal numeric fields are text + inputmode, not type=number', () => {
  assert.ok(app.includes(
    'type="${f.type==="number"?"text":esc(f.type||"text")}"'));
  assert.ok(app.includes(
    `f.type==="number"?' inputmode="numeric"'`));
  assert.ok(!app.includes('min="${esc(f.min)}"'),
    'min/max/step are dead attributes on a text input');
  // Quick-pick pressed state compares the normalized value, so
  // typing ５０ still lights the 50% button.
  assert.ok(app.includes(
    'String(b.dataset.quickValue===normalizeNumberText(el.value.trim()))'));
});

// Controls that repeat across sections must not share one
// accessible name: two "Clear" search buttons, two "Load older
// deals", two "My address", and up to ten milestone "Remove"
// buttons are indistinguishable in a screen reader's button
// list. Visible text is unchanged; aria-labels name the place.
test('repeated controls carry distinct accessible names', () => {
  for (const [id, key] of [
    ['boardClearQuery', 'clearBoardSearch'],
    ['mineClearQuery', 'clearMineSearch'],
    ['boardMore', 'loadMoreBoardDeals'],
    ['mineMore', 'loadMoreMineDeals'],
    ['sellerMine', 'sellerMineAria'],
    ['notifyMine', 'notifyMineAria'],
  ]) {
    const tag = new RegExp(`<button[^>]*id="${id}"[^>]*>`)
      .exec(template);
    assert.ok(tag, id);
    assert.ok(tag[0].includes(`data-i18n-aria="${key}"`), id);
    assert.ok(F.I18N.en[key] && F.I18N.zh[key], key);
  }
  assert.notEqual(F.I18N.en.clearBoardSearch,
    F.I18N.en.clearMineSearch);
  assert.notEqual(F.I18N.en.loadMoreBoardDeals,
    F.I18N.en.loadMoreMineDeals);
  assert.ok(app.includes(
    'aria-label="${esc(t("removeMilestoneN",{n:i+1}))}"'));
  assert.equal(F.I18N.en.removeMilestoneN, 'Remove milestone {n}');
  assert.ok(F.I18N.zh.removeMilestoneN.includes('{n}'));
});

// A new tab must be announced, not only arrowed: every dynamic
// target="_blank" link carries the sr-only note, and the two
// static footer links name it in their aria-labels (their
// data-i18n text would wipe a nested span on language switch).
test('external links announce the new tab', () => {
  const blank = app.split('\n')
    .filter((line) => line.includes('target="_blank"')
      && !line.includes('Every target'));
  assert.ok(blank.length >= 14, `only ${blank.length} blank links`);
  for (const line of blank)
    assert.ok(line.includes('extLinkNote()'), line.trim());
  assert.ok(app.includes('esc(t("opensNewTab"))'));
  assert.ok(template.includes('data-i18n-aria="footExplorerAria"'));
  assert.ok(template.includes('data-i18n-aria="footFaucetAria"'));
  assert.ok(F.I18N.en.footExplorerAria.includes('new tab'));
  assert.ok(F.I18N.zh.footExplorerAria.includes('新标签页'));
  assert.ok(F.I18N.zh.opensNewTab.length > 0);
});

// Activity ages tick with the other relative times: a feed
// left open, or one whose refresh keeps failing, must not
// keep reading "just now" an hour later.
test('activity relative times tick', () => {
  assert.ok(app.includes('data-ago-ts="${Number(ts)}"'));
  assert.ok(app.includes(
    'document.querySelectorAll("[data-ago-ts]")'));
  assert.ok(app.includes('agoText(Number(el.dataset.agoTs))'));
});

// One notify busy state: a test delivery or deletion in flight
// disables Subscribe (it used to look live and silently return
// on click), and a language switch mid-test must not relabel
// Subscribe as "Subscribing…" -- that label is subscribe-only.
test('notify busy state covers subscribe, test and delete', () => {
  assert.ok(app.includes(
    'let notifyBusy=false, notifyBusyKind=null;'));
  for (const kind of ['subscribe', 'test', 'delete'])
    assert.ok(app.includes(`notifyBusyKind="${kind}"`), kind);
  assert.ok(app.includes('setBusyDisabled(subBtn,notifyBusy);'));
  assert.ok(app.includes(
    'if(notifyBusyKind!=="subscribe")\n      subBtn.textContent=t("notifySubscribe");'));
  assert.ok(app.includes(
    'if(notifyBusyKind==="subscribe")\n    $("notifyBtn").textContent=t("notifySubscribing");'));
  assert.ok(!app.includes(
    'if(notifyBusy) $("notifyBtn").textContent'));
});

// Segmented one-choice groups take the radio-group keys:
// arrows move and select (wrapping), Home/End jump to the
// ends. Tab alone was the only way across hiring mode,
// payment structure and the language switch.
test('segmented groups support arrow, Home and End keys', () => {
  assert.ok(app.includes(
    'document.querySelectorAll(".segmented,.lang-switch")'));
  assert.ok(app.includes(
    'group.addEventListener("keydown",segmentedKeys)'));
  for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End'])
    assert.ok(app.includes(`"${key}"`), key);
  assert.ok(app.includes('btns[next].focus();'));
  assert.ok(app.includes('btns[next].click();'));
  // IME composition and modified keys are never hijacked.
  assert.ok(app.includes(
    'if(imeComposing(e)||e.ctrlKey||e.metaKey||e.altKey) return;'));
});

// At the 10-milestone cap the disabled Add button explains
// itself: a visible note appears and the button describes
// itself by it, instead of reading as broken.
test('milestone cap explains the disabled Add button', () => {
  assert.ok(template.includes(
    '<span class="hint" id="msCapNote" data-i18n="msCapReached" hidden>'));
  assert.ok(app.includes('capNote.hidden=rows.length<10;'));
  assert.ok(app.includes(
    '.setAttribute("aria-describedby","msCapNote")'));
  assert.ok(app.includes(
    '$("addMilestone").removeAttribute("aria-describedby")'));
  assert.ok(F.I18N.en.msCapReached.includes('10'));
  assert.ok(F.I18N.zh.msCapReached.includes('10'));
});
