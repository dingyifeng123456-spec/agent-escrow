import assert from 'node:assert/strict';
import test from 'node:test';

import { readSource } from './support.mjs';

// Round 34 accessibility fixes: the dark theme declares its
// color-scheme so browser chrome and form controls match, the
// seller hint no longer duplicates the field error (the input
// describes itself by both, so screen readers read it twice),
// and the modal focus trap includes links.
test('color-scheme declared, seller error not duplicated, trap has links', () => {
  const template = readSource('index.template.html');
  assert.match(template, /<meta name="color-scheme" content="dark">/);
  const css = readSource('styles.css');
  assert.match(css, /color-scheme:dark/);
  const app = readSource('app.js');
  assert.ok(
    app.includes('$("sellerHint").textContent=t("sellerHint");'),
    'seller hint must keep the hint text',
  );
  assert.ok(
    !app.includes('sellerHint").textContent=showSellerErr'),
    'seller error must not be written into the hint too',
  );
  assert.ok(
    app.includes('button,summary,a[href],[tabindex'),
    'modal focus trap must include links',
  );
});
