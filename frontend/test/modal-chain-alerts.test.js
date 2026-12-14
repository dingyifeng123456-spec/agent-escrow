// Criteria dialog de-duplication, signer:false modal buttons,
// one-click Studio Next add/switch beside wrong-chain errors,
// Alerts backend default/optional wording, abort/status-0 loads
// staying silent, and static-evidence delivery guidance.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();
const app = readSource('app.js');
const tpl = readSource('index.template.html');
const config = readSource('config.js');

test('3a criteria dialog summary has no duplicate criteriaWord label', () => {
  assert.match(app,
    /openModal\(\{title:t\("criteriaWord"\),signer:false,okText:t\("close"\),\s+summary:\[\{v:full,cls:"wrap criteria-full"\}\]\}\)/);
  assert.doesNotMatch(app, /\{k:t\("criteriaWord"\),v:full/);
  // a k-less summary row renders without the label span and the
  // scrollable region is labelled by the dialog title instead
  assert.match(app, /\$\{r\.k\?`<span class="k">\$\{esc\(r\.k\)\}<\/span>`:""\}/);
  assert.match(app, /aria-label="\$\{esc\(r\.k\|\|title\)\}"/);
});

test('3b signer:false hides modalCancel, leaving only Close', () => {
  assert.match(app, /\$\("modalCancel"\)\.hidden=!modalSigner;/);
  // visibility is reset when the dialog closes
  const close = app.slice(app.indexOf('function closeModal('),
    app.indexOf('$("modalCancel").addEventListener'));
  assert.match(close, /\$\("modalCancel"\)\.hidden=false;/);
  // focus never lands on the hidden Cancel: irreversible
  // non-signing dialogs default to the Close (x) button
  assert.match(app,
    /const first=!modalSigner\s+\?\(firstField\|\|\(modalIrreversible\?\$\("modalClose"\)/);
  assert.doesNotMatch(app, /modalIrreversible\) \$\("modalCancel"\)\.focus\(\)/);
});

test('4 wrong-chain errors offer one-click add/switch to Studio Next', () => {
  // shared request: switch, on 4902 add (61997, Studio RPC) then switch
  assert.match(app, /async function requestStudioChain\(provider\)/);
  assert.match(app, /method:"wallet_switchEthereumChain",params:\[\{chainId:CHAIN_HEX\}\]/);
  assert.match(app, /e\.code===4902/);
  assert.match(app,
    /method:"wallet_addEthereumChain",params:\[\{\s+chainId:CHAIN_HEX,chainName:"GenLayer Studio Next",\s+rpcUrls:\[RPC_URL\]/);
  assert.match(config, /RPC_URL = "https:\/\/studio-dev\.genlayer\.com\/api"/);
  assert.match(config, /CHAIN_ID = 61997/);
  assert.equal(F.RPC_URL, 'https://studio-dev.genlayer.com/api');
  assert.equal(F.CHAIN_ID, 61997);
  // ensureChain reuses the same request instead of its own copy
  const ensure = app.slice(app.indexOf('async function ensureChain()'),
    app.indexOf('/* Connect through one chosen candidate.'));
  assert.match(ensure, /await requestStudioChain\(provider\)/);
  assert.doesNotMatch(ensure, /wallet_addEthereumChain/);
  // button beside the dialog guard error, shown only on wrong chain
  assert.match(tpl, /id="modalChainBtn"[^>]*data-i18n="addSwitchStudio"[^>]*hidden/);
  assert.match(app, /chainBtn\.hidden=!wrongChain;/);
  assert.match(app, /\$\("modalChainBtn"\)\.addEventListener\("click"/);
  // button in the error banner and in the wrong-chain toast
  assert.match(app, /data-banner-chain="\$\{esc\(slot\)\}"/);
  assert.match(app, /st\.msgKey==="errWrongChain"\s+\|\|st\.msgKey==="errChainSwitch"/);
  assert.match(app, /data-toast-chain/);
  assert.match(app, /msg===t\("errWrongChain"\)\s+\|\|msg===t\("errChainSwitch"\)/);
  // all three call the same helper; label exists in both languages
  assert.ok((app.match(/await addOrSwitchStudioChain\(\)/g) || []).length >= 3);
  assert.match(F.I18N.en.addSwitchStudio, /Studio Next \(61997\)/);
  assert.match(F.I18N.zh.addSwitchStudio, /Studio Next（61997）/);
});

test('5a Alerts backend defaults to localhost:8787 and is optional-only', () => {
  assert.equal(F.BACKEND_DEFAULT, 'http://localhost:8787');
  assert.match(tpl,
    /id="notifyBackend"[^>]*placeholder="http:\/\/localhost:8787" value="http:\/\/localhost:8787"/);
  assert.match(app, /notifyUrlForStorage\(saved\.backend\)\|\|BACKEND_DEFAULT/);
  // unreachable-backend status explains: optional, local backend/
  // Webhook push only, no effect on on-chain escrow (en + zh)
  assert.match(F.I18N.en.notifyUnavailable, /backend is optional/);
  assert.match(F.I18N.en.notifyUnavailable, /local backend\/ Webhook push/);
  assert.match(F.I18N.en.notifyUnavailable, /does not affect on-chain escrow/);
  assert.match(F.I18N.en.notifyUnavailable, /http:\/\/localhost:8787/);
  assert.match(F.I18N.zh.notifyUnavailable, /后端是可选的/);
  assert.match(F.I18N.zh.notifyUnavailable, /本地 backend\/ 的 Webhook 推送/);
  assert.match(F.I18N.zh.notifyUnavailable, /不影响链上托管/);
  assert.match(F.I18N.zh.notifyUnavailable, /http:\/\/localhost:8787/);
  assert.match(F.I18N.en.notifyBackendHint, /default http:\/\/localhost:8787/);
  assert.match(F.I18N.zh.notifyBackendHint, /默认 http:\/\/localhost:8787/);
});

test('5b abort / status-0 requests are recognised as navigation', () => {
  const isAbort = F.isAbortLikeError;
  assert.equal(isAbort(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isAbort({ code: 20 }), true);
  assert.equal(isAbort({ code: 'ABORT_ERR' }), true);
  assert.equal(isAbort({ status: 0 }), true);
  assert.equal(isAbort({ response: { status: 0 } }), true);
  assert.equal(isAbort(new Error('HTTP status: 0')), true);
  assert.equal(isAbort(new Error('The user aborted a request.')), true);
  assert.equal(isAbort({ cause: { name: 'AbortError' } }), true);
  // real failures are not swallowed
  assert.equal(isAbort(new Error('execution reverted: abort')), false);
  assert.equal(isAbort({ status: 500 }), false);
  assert.equal(isAbort(new Error('read timeout: get_deals')), false);
  assert.equal(isAbort(null), false);
  assert.equal(isAbort(undefined), false);
});

test('5b aborted loads raise no banner/toast and mark nothing failed', () => {
  // section refresh + loadAll treat abort-like as neutral
  assert.match(app, /if\(isAbortLikeError\(e\)\) ok=true;/);
  assert.match(app,
    /r\.status==="rejected"\s+&&!isAbortLikeError\(r\.reason\)/);
  // every section loader returns neutral on abort instead of
  // setting loadErr / returning false
  for (const key of ['board', 'mine', 'settled', 'activity']) {
    assert.match(app, new RegExp(
      `if\\(isAbortLikeError\\(e\\)\\) return true;[\\s\\S]{0,600}?loadErr\\.${key}`),
      `${key} loader abort-neutral`);
  }
  assert.match(app, /sawAbort&&!sawRealError/);
  // load-more toasts and the shared-deal error card stay silent
  assert.equal((app.match(/if\(!isAbortLikeError\(e\)\)\{/g) || []).length, 3);
  assert.match(app, /if\(readErr&&isAbortLikeError\(readErr\)\)/);
  // non-broadcast action errors from an aborted request announce nothing
  assert.match(app,
    /!e\.broadcast&&!e\.possiblyBroadcast&&isAbortLikeError\(e\)/);
});

test('2 delivery form prefers static/permanent evidence links (en+zh)', () => {
  for (const key of ['modalDeliverDesc', 'fieldUrlHint']) {
    assert.match(F.I18N.en[key], /static page/);
    assert.match(F.I18N.en[key], /GitHub commit \/ raw link/);
    assert.match(F.I18N.en[key], /countdown/);
    assert.match(F.I18N.en[key], /visitor counter/);
    assert.match(F.I18N.en[key], /_evidence_matches/);
    assert.match(F.I18N.en[key], /consensus/);
    assert.match(F.I18N.zh[key], /静态页面/);
    assert.match(F.I18N.zh[key], /GitHub commit 永久链接 \/ raw 链接/);
    assert.match(F.I18N.zh[key], /倒计时/);
    assert.match(F.I18N.zh[key], /访客计数/);
    assert.match(F.I18N.zh[key], /_evidence_matches/);
    assert.match(F.I18N.zh[key], /共识失败/);
  }
});
