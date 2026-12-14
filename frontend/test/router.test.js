import assert from 'node:assert/strict';
import test from 'node:test';
import { readSource } from './support.mjs';
const tpl=readSource('index.template.html'), app=readSource('app.js'), css=readSource('styles.css');
test('five independent views with hash routes',()=>{
  for(const v of ['board','create','mine','notify','how']){
    assert.match(tpl,new RegExp(`data-route="${v}"`));
    assert.match(tpl,new RegExp(`data-view="${v}"`));
  }
  assert.match(app,/VIEW_ROUTES=\["board","create","mine","notify","how"\]/);
  assert.match(app,/classList\.toggle\("view-hidden"/);
  assert.match(app,/addEventListener\("hashchange",\(\)=>applyView\(true\)\)/);
  assert.match(app,/aria-current","page"/);
  assert.match(css,/\[data-view\]\.view-hidden\{display:none!important\}/);
});
test('deal deep link opens board view',()=>{
  assert.match(app,/if\(\/\^deal=\/\.test\(h\)\) return "board"/);
});
test('create form defaults to open job, not a specific seller',()=>{
  assert.match(app,/let mode="open";/);
  assert.match(tpl,/id="modeOpen" class="on" aria-pressed="true"/);
  assert.match(tpl,/id="modeSeller" aria-pressed="false"/);
  assert.ok(tpl.indexOf('id="modeOpen"')<tpl.indexOf('id="modeSeller"'));
  assert.match(tpl,/id="sellerField" hidden/);
});
test('card shows one prominent criteria button, full text in dialog',()=>{
  assert.match(app,/class="btn btn-gold criteria-toggle" data-expand-criteria="\$\{esc\(text\)\}" aria-haspopup="dialog"/);
  assert.match(app,/expand\.dataset\.expandCriteria/);
  assert.doesNotMatch(app,/class="criteria\$\{/);
  assert.match(css,/\.criteria-toggle\{width:100%;min-height:48px/);
  assert.match(app,/openModal\(\{title:t\("criteriaWord"\),signer:false/);
  assert.match(app,/modalBg"\)\.addEventListener\("click",e=>\{if\(e\.target\.id==="modalBg"\)closeModal\(null\)/);
  assert.doesNotMatch(app,/box\.classList\.toggle\("clamped"\)/);
});

test('wallet signing failure verified by nonce before blocking retry',()=>{
  assert.match(app,/eth_getTransactionCount",params:\[from,"pending"\]/);
  assert.match(app,/BigInt\(hex\)===preNonce/);
  assert.match(app,/errWalletNotSent/);
});

test('write base passes account object, not bare address string',()=>{
  assert.match(app,/const base=\{account:\{address:from\},address:CONTRACT/);
  assert.doesNotMatch(app,/const base=\{account:from,/);
});

test('reconnect requires personal_sign, no silent restore',()=>{
  assert.match(app,/method:"personal_sign"/);
  assert.match(app,/Sign in to Agent Escrow/);
  assert.match(app,/method:"eth_accounts"/);
});

test('switch wallet revokes old permission before reselecting account',()=>{
  const revoke=app.indexOf('method:"wallet_revokePermissions"');
  const request=app.indexOf('method:"wallet_requestPermissions"');
  const accounts=app.indexOf('method:"eth_requestAccounts"');
  assert.ok(revoke>=0&&revoke<request&&request<accounts);
  assert.match(app,/attempted=\(current&&current\[0\]\)\|\|accounts\[0\]/);
  assert.match(app,/accounts\.some\(a=>sameAddr\(a,attempted\)\)/);
});
