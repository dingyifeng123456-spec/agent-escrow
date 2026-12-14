import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const app = readSource('app.js');
const template = readSource('index.template.html');

// "Ending soon" must sort by the deadline that currently bounds
// the deal. A listing deadline left behind by an earlier state
// is in the past for every live deal, so keying on it first
// sorted all in-progress deals ahead of genuinely urgent ones.
test('dealSortDeadline uses the state-relevant deadline', () => {
  const ms = (state, extra = {}) => [{ state, ...extra }];
  assert.equal(F.dealSortDeadline({
    state: 'LISTED', listingDeadline: 100, milestones: ms('PENDING'),
  }), 100);
  assert.equal(F.dealSortDeadline({
    state: 'OPEN', listingDeadline: 100, deliveryDeadline: 900,
    milestones: ms('OPEN', { deliveryDeadline: 500 }),
  }), 500);
  assert.equal(F.dealSortDeadline({
    state: 'DELIVERED', listingDeadline: 100,
    milestones: ms('DELIVERED', { reviewDeadline: 700 }),
  }), 700);
  assert.equal(F.dealSortDeadline({
    state: 'DISPUTED', listingDeadline: 100,
    milestones: ms('DISPUTED', { judgeDeadline: 800 }),
  }), 800);
  assert.equal(F.dealSortDeadline({
    state: 'PENDING_SELLER_ACCEPT', sellerAcceptDeadline: 300,
    milestones: ms('PENDING'),
  }), 300);
  assert.equal(F.dealSortDeadline({
    state: 'PAUSED', pauseDeadline: 400, milestones: ms('OPEN'),
  }), 400);
  // Terminal and deadline-free deals sort last, never first.
  assert.equal(F.dealSortDeadline({
    state: 'SETTLED', listingDeadline: 100, milestones: ms('SETTLED'),
  }), Number.MAX_SAFE_INTEGER);
  assert.equal(F.dealSortDeadline({
    state: 'OPEN', milestones: ms('OPEN'),
  }), Number.MAX_SAFE_INTEGER);
  assert.ok(app.includes('const end=d=>dealSortDeadline(d);'));
});

// Empty states must not claim more than the read behind them:
// a full settled scan that found none is not "nothing settled
// yet", an empty activity feed carries no "latest 20 only"
// note, and a My Deals no-match with older pages unloaded
// offers to load them instead of reading as exhaustive.
test('empty states match the scope actually read', () => {
  assert.ok(app.includes('settledScanned>=50'));
  assert.ok(app.includes('t("settledEmptyScannedTitle")'));
  const activityEmpty = app.slice(
    app.indexOf('if(!cache.activity.length){'),
    app.indexOf('const latestOnlyNote'));
  assert.ok(!activityEmpty.includes('activityLatestOnly'),
    'empty activity feed must not claim to show the latest 20');
  assert.ok(app.includes('mineHasMore?"mineNoMatchMore":"mineNoMatch"'));
  assert.ok(app.includes('id="mineNoMatchMore"'));
  assert.ok(app.includes(
    'moreBtn.addEventListener("click",loadMoreMine)'));
});

// Notify status text is stored as a message key, so switching
// language re-renders it; no state may carry a pre-rendered
// string in the old language. Deleting a subscription (a new
// secret on re-subscribe) confirms first, unchecking every
// event survives a reload, and zero-address / fragment URLs
// are refused before anything is sent.
test('notify messages are keys, delete confirms, draft is faithful', () => {
  assert.ok(!/notifyState=\{[^}]*\bmsg:t\(/.test(app),
    'notify state must not store a pre-rendered message');
  assert.ok(app.includes('msgKey:"notifySuccess"'));
  assert.ok(app.includes('msgKey:"notifyDeleted"'));
  assert.ok(app.includes('title:t("notifyDeleteTitle")'));
  assert.ok(app.includes('if(!ok||notifyState!==s||notifyBusy) return;'));
  assert.ok(app.includes('if(Array.isArray(saved.events)){'),
    'an empty saved event list is a choice, not a missing draft');
  assert.ok(app.includes('fail("notifyErrZeroAddress","notifyAddress")'));
  assert.ok(app.includes('return checkNotifyUrl(raw,base);'),
    'a fragment is never sent to a server and must be refused '
    + '(checkNotifyUrl in helpers.js, round 63)');
  assert.ok(app.includes('first.focus()'),
    'the no-events error focuses the first event checkbox');
});

// Seller lookup refuses the zero address (no profile, cannot
// be hired), and the inline checksum error reaches the live
// region instead of being visual-only.
test('zero-address seller lookup refused, checksum announced', () => {
  assert.ok(app.includes(
    'if(isAddr(addr)&&isZero(addr)){ $("sellerErr").textContent=t("errSellerZero");'));
  assert.ok(app.includes(
    'setLiveText($("sellerInlineLive"),t("errSellerChecksum"));'));
});

// Create draft: over-limit text the form lets the user type
// restores for trimming instead of discarding the whole draft,
// and non-default settings alone count as a draft. The amount
// hint never repeats the field error the input also describes.
test('create draft keeps over-limit text and bare settings', () => {
  assert.ok(app.includes('title:str(raw.title,400)'));
  assert.ok(app.includes('criteria:str(raw.criteria,4000)'));
  assert.ok(app.includes(
    'const row={title:str(r.title,400),criteria:str(r.criteria,4000),'));
  assert.ok(app.includes('d.payMode==="milestones"'));
  assert.ok(app.includes('parseGen(amount)!==1000000000000000000n'));
  const hint = app.slice(app.indexOf('function updateAmountHint()'),
    app.indexOf('function setInvalid'));
  assert.ok(hint.includes('if(errEl&&!errEl.hidden&&errEl.textContent)'),
    'amount hint must yield to the field error, not duplicate it');
});

// Anchor clearance follows the real sticky-header height (the
// wrapped mobile header outgrows fixed CSS guesses), offline
// write buttons explain themselves, and scrollable evidence /
// payload regions are keyboard-reachable.
test('sticky offset, offline reason, scrollable regions', () => {
  assert.ok(app.includes(
    'document.documentElement.style.scrollPaddingTop=top+"px";'));
  assert.ok(app.includes('if(isOffline()) return t("writeBlockedOffline");'));
  assert.equal((app.match(/class="ev-excerpt" tabindex="0"/g) || []).length, 2);
  assert.ok(template.includes(
    '<pre class="code-block" tabindex="0"'));
});

// The English fallback text in the template (what shows before
// the script runs, and with no script) matches the i18n table,
// and a language switch updates the share meta too.
test('template fallback text and share meta stay in sync', () => {
  const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  for (const key of ['step3Body', 'side4', 'mineSub']) {
    const m = new RegExp(
      `<[^>]*data-i18n="${key}"[^>]*>([^<]*)</`).exec(template);
    assert.ok(m, key);
    assert.equal(decode(m[1].trim()), F.I18N.en[key].trim(), key);
  }
  for (const id of ['ogTitle', 'ogDesc', 'twitterTitle', 'twitterDesc'])
    assert.ok(template.includes(`id="${id}"`), id);
  assert.ok(app.includes('["ogDesc","ogDesc"]'));
});

// A stashed dialog checkbox stores its checked state, and a
// legacy stash value ("on") never pre-ticks a confirmation.
// Wallet options with duplicate names are told apart by rdns
// in their accessible name, and activity links only target
// safe-integer deal ids.
test('modal checkbox stash, wallet label, activity id', () => {
  assert.ok(app.includes(
    'vals[el.id.slice(2)]=el.type==="checkbox"?el.checked:el.value;'));
  assert.ok(app.includes(
    'f.type==="checkbox"?stashed[f.id]===true:stashed[f.id]'));
  assert.ok(app.includes('${w.rdns?" · "+esc(w.rdns):""}'));
  assert.ok(app.includes('Number.isSafeInteger(Number(rawId))'));
});
