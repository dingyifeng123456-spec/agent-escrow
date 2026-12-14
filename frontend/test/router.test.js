import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrontend, readSource } from './support.mjs';
const tpl=readSource('index.template.html'), app=readSource('app.js'), css=readSource('styles.css');
test('five independent views with hash routes; alerts + activity in own view',()=>{
  for(const v of ['board','create','mine','activity','how']){
    assert.match(tpl,new RegExp(`data-route="${v}"`));
    assert.match(tpl,new RegExp(`data-view="${v}"`));
  }
  assert.match(app,/VIEW_ROUTES=\["board","create","mine","activity","how"\]/);
  assert.match(app,/classList\.toggle\("view-hidden"/);
  assert.match(app,/addEventListener\("hashchange",\(\)=>applyView\(true\)\)/);
  assert.match(app,/aria-current","page"/);
  assert.match(css,/\[data-view\]\.view-hidden\{display:none!important\}/);
  // notify + activity live in their own activity view, nav between mine and how
  assert.doesNotMatch(tpl,/data-route="notify"|data-view="notify"/);
  assert.match(tpl,/id="notify" data-view="activity"/);
  assert.match(tpl,/id="activity" data-view="activity"/);
  assert.match(app,/notify:"activity"/);
  const nav=tpl.slice(tpl.indexOf('<nav class="main"'),tpl.indexOf('</nav>'));
  assert.ok(nav.indexOf('data-route="mine"')<nav.indexOf('data-route="activity"'));
  assert.ok(nav.indexOf('data-route="activity"')<nav.indexOf('data-route="how"'));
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

test('connect requires personal_sign; refresh restores signed session',()=>{
  assert.match(app,/method:"personal_sign"/);
  assert.match(app,/Sign in to Agent Escrow/);
  assert.match(app,/method:"eth_accounts"/);
});

test('no switch-wallet button or old-account interception',()=>{
  assert.doesNotMatch(tpl,/switchWalletBtn|walletSwitch/);
  assert.doesNotMatch(app,/switchWalletBtn|errSwitchManual|walletSwitchStuck|wallet_revokePermissions/);
  // connect / disconnect / copy remain, reconnect signs again
  assert.match(tpl,/id="connectBtn"/);
  assert.match(tpl,/id="disconnectBtn"/);
  assert.match(tpl,/id="copyWalletBtn"/);
  assert.match(app,/\$\("disconnectBtn"\)\.addEventListener/);
  assert.match(app,/\$\("copyWalletBtn"\)\.addEventListener/);
  assert.match(app,/walletSessionActive=false;\s+clearWalletSession\(\);\s+account=null/);
  assert.match(app,/method:"personal_sign"/);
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

test('wallet account switch requires fresh personal_sign, never follows silently',()=>{
  // accountsChanged to a new account drops the connection and
  // starts re-authentication instead of installing the account
  const handler=app.slice(app.indexOf('provider.on("accountsChanged"'),
    app.indexOf('provider.on("chainChanged"'));
  assert.match(handler,/void reauthenticateAccount\(provider,next\)/);
  assert.doesNotMatch(handler,/account=next/);
  assert.doesNotMatch(handler,/createClient/);
  // duplicate event for the signed-in account is a no-op
  assert.match(handler,/if\(sameAddr\(next,account\)\) return;/);
  // switching again while a signature is pending retargets it
  assert.match(handler,/if\(pendingAccount\)\{[\s\S]*?pendingAccount=next;/);
  // pending state: account cleared before signing, installed only after
  const reauth=app.slice(app.indexOf('async function reauthenticateAccount'),
    app.indexOf('/* Explicit connect:'));
  const clear=reauth.indexOf('account=null; writeClient=null; balanceWei=null;');
  const sign=reauth.indexOf('await signInAccount(provider,target)');
  const install=reauth.indexOf('account=target;');
  assert.ok(clear>=0&&clear<sign&&sign<install);
  assert.match(reauth,/pendingAccount=target;/);
  assert.match(reauth,/toastAccountPendingSign/);
  // refused signature leaves the page disconnected, session ended
  assert.match(reauth,/walletSessionActive=false;/);
  // sign-in helper is the single personal_sign path, exact address
  assert.match(app,/async function signInAccount\(provider,addr\)\{[\s\S]*?method:"personal_sign",\s+params:\[loginMsg,addr\]/);
  assert.match(app,/await signInAccount\(candidate\.provider,attempted\)/);
  // header shows sign-to-connect while pending, not a connected chip
  assert.match(app,/pendingAccount\?t\("signToConnect"\)/);
});

test('refresh restores persisted signed session, switch still re-signs',()=>{
  // session persisted only after successful sign-in / re-auth
  assert.match(app,/WALLET_SESSION_KEY="agent-escrow-wallet-session"/);
  assert.match(app,/await signInAccount\(candidate\.provider,attempted\);\s+account=attempted;\s+rememberWalletSession\(account,candidate\.rdns\)/);
  assert.match(app,/account=target;\s+rememberWalletSession\(account,activeWalletRdns\)/);
  // restore verifies selected account via eth_accounts, no popup paths
  const restore=app.slice(app.indexOf('async function restoreWalletSession'));
  assert.match(restore,/method:"eth_accounts"/);
  assert.doesNotMatch(restore,/eth_requestAccounts|personal_sign|wallet_requestPermissions/);
  assert.match(restore,/sameAddr\(accounts\[0\],saved\.account\)/);
  // different account: record cleared, stays disconnected
  assert.match(restore,/clearWalletSession\(\);[^\n]*\n\s+return false;/);
  assert.match(app,/void restoreWalletSession\(\);/);
  // disconnect clears persisted session
  const disc=app.slice(app.indexOf('function disconnectWallet'));
  assert.match(disc,/clearWalletSession\(\)/);
});

test('my deals split into posted/accepted tabs',()=>{
  assert.match(tpl,/id="mineTabPosted" data-mine-tab="BUYER"/);
  assert.match(tpl,/id="mineTabAccepted" data-mine-tab="SELLER"/);
  assert.doesNotMatch(tpl,/id="mineRole"/);
  assert.match(app,/let mineQuery="", mineRole="BUYER"/);
  assert.match(app,/data-mine-tab/);
});
test('nav renamed to public tasks / create task',()=>{
  const F=loadFrontend();
  assert.equal(F.I18N.en.navBoard,'Public Tasks');
  assert.equal(F.I18N.en.navCreate,'Create Task');
  assert.equal(F.I18N.zh.navBoard,'公开任务');
  assert.equal(F.I18N.zh.navCreate,'创建任务');
});
