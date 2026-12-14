import assert from 'node:assert/strict';
import test from 'node:test';

import { readSource } from './support.mjs';

// The print stylesheet is the paper record of a deal: guard the
// load-bearing rules so a screen-theme refactor cannot silently
// send the near-black app chrome to the printer again.
test('print stylesheet renders records, not app chrome', () => {
  const css = readSource('styles.css');
  const print = css.slice(css.indexOf('@media print'));
  assert.ok(print.length > 0, 'no @media print block');
  // Light palette replaces the dark screen variables.
  assert.match(print, /--bg:#fff/);
  assert.match(print, /--text:#111/);
  assert.match(print, /body::before\{display:none\}/);
  // Sticky header becomes a static document head.
  assert.match(print, /header\{position:static/);
  // Interactive chrome and form/marketing sections are omitted,
  // while record sections are not in the hide list.
  for (const hidden of ['nav.main', '.lang-switch', 'button.btn',
    '.board-tools', '.mine-tools', '.modal-bg', '#toast',
    '#create', '#how']) {
    assert.ok(print.includes(hidden), `${hidden} not hidden in print`);
  }
  const hideRule = print.slice(0, print.indexOf('display:none!important'));
  for (const kept of ['#shared', '#board', '#mine', '#activity']) {
    assert.ok(!hideRule.includes(kept), `${kept} must print`);
  }
  // External links spell out their URL because paper cannot be
  // clicked; the criteria button is interactive chrome, hidden.
  assert.ok(print.includes('.criteria-toggle'), 'criteria button must not print');
  assert.match(print, /a\[href\^="http"\]::after/);
  assert.match(print, /attr\(href\)/);
  assert.match(print, /break-inside:avoid/);
});
