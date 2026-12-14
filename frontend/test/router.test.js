import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrontend, readSource } from './support.mjs';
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
  assert.match(app,/permittedAccounts\[0\][\s\S]*?\(current&&current\[0\]\)\|\|accounts\[0\]/);
  assert.match(app,/authorized\.some\(a=>sameAddr\(a,attempted\)\)/);
});

// OKX-style switch: revoke is MetaMask-only and rejected, the
// permission/account requests silently return the previously
// permitted account although another account is selected in the
// extension. That must be detected as stuck (stop before
// personal_sign, manual-removal guidance), never signed as-is.
test('wallet switch stuck detection (OKX mock)',()=>{
  const F=loadFrontend();
  const old='0x1d0337d2062eb3e512e2fe55b2e7a73bee371306';
  const sel='0x83e000000000000000000000000000000000a502';
  // mock OKX provider: selected=sel, permitted=[old]
  const permitted=[old];
  const provider={request:async({method})=>{
    if(method==='wallet_revokePermissions')
      throw Object.assign(new Error('method not found'),{code:-32601});
    if(method==='wallet_requestPermissions')
      return [{parentCapability:'eth_accounts'}]; // silent, no picker
    if(method==='eth_requestAccounts'||method==='eth_accounts')
      return permitted;
    throw new Error(method);
  }};
  return (async()=>{
    let revokeOk=false,requestOk=false,postRevokeAccounts=null;
    try{ await provider.request({method:'wallet_revokePermissions'}); revokeOk=true; }catch(e){}
    try{ await provider.request({method:'wallet_requestPermissions'}); requestOk=true; }catch(e){}
    const accounts=await provider.request({method:'eth_requestAccounts'});
    const attempted=accounts[0];
    assert.equal(revokeOk,false);
    assert.equal(attempted,old);
    assert.equal(F.walletSwitchStuck({previous:old,attempted,
      revokeOk,requestOk,postRevokeAccounts}),true);
    // genuinely reselected new account: not stuck
    assert.equal(F.walletSwitchStuck({previous:old,attempted:sel,
      revokeOk,requestOk,postRevokeAccounts}),false);
    // MetaMask: revoke cleared permission, picker re-chose same
    assert.equal(F.walletSwitchStuck({previous:old,attempted:old,
      revokeOk:true,requestOk:true,postRevokeAccounts:[]}),false);
    assert.equal(F.walletSwitchStuck({previous:old,attempted:old,
      revokeOk:true,requestOk:false,postRevokeAccounts:[]}),false);
    // revoke claimed ok but permission still there: stuck
    assert.equal(F.walletSwitchStuck({previous:old,attempted:old,
      revokeOk:true,requestOk:true,postRevokeAccounts:[old]}),true);
  })();
});
test('switch keeps previous account and blocks sign when stuck',()=>{
  assert.match(app,/const previousAccount=account;/);
  assert.match(app,/connect\(false,true,true,previousAccount\)/);
  const stuck=app.indexOf('errSwitchManual');
  const sign=app.indexOf('method:"personal_sign"');
  assert.ok(stuck>=0&&sign>stuck);
});

test('explicit connect requests permissions and picks account',()=>{
  const F=loadFrontend();
  const a='0x1111111111111111111111111111111111111111';
  const b='0x2222222222222222222222222222222222222222';
  assert.deepEqual(F.permissionAccounts([
    {parentCapability:'eth_accounts',caveats:[
      {type:'restrictReturnedAccounts',value:[b,a,b]}]},
    {parentCapability:'other',caveats:[
      {type:'restrictReturnedAccounts',value:[a]}]},
  ]),[b,a]);
  assert.deepEqual(F.permissionAccounts(null),[]);
  // requestPermissions runs before eth_requestAccounts/signing
  const req=app.indexOf('method:"wallet_requestPermissions"');
  const accounts=app.indexOf('method:"eth_requestAccounts"');
  const sign=app.indexOf('method:"personal_sign"');
  assert.ok(req>=0&&req<accounts&&accounts<sign);
  assert.match(app,/if\(!silent\)\{[\s\S]*?wallet_requestPermissions/);
  assert.match(app,/attempted=await pickAccount\(authorized,candidate\)/);
  assert.match(app,/permittedAccounts\[0\]/);
});
