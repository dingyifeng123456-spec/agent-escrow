import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend, readSource } from './support.mjs';

const F = loadFrontend();

// Absolute times carry their UTC offset: a deadline copied or
// screenshotted into another timezone must not be misread,
// and an offset (GMT+8) names one offset where an abbreviation
// like CST names several.
test('fmtTs includes the timezone offset in both languages', () => {
  for (const lang of ['en', 'zh']) {
    F.__setLang(lang);
    const text = F.fmtTs(1_700_000_000);
    assert.match(text, /GMT[+-]\d{1,2}(:\d{2})?/, `${lang}: ${text}`);
  }
  F.__setLang('en');
  assert.equal(F.fmtTs(0), '—');
});

// Arrow keys in the wallet picker: focus can sit on Cancel or
// Close (index -1), where Down must start at the first option
// and Up at the last -- wrapping from -1 used to land Up on
// the second-to-last option.
test('wallet picker arrow start points and wrapping', () => {
  assert.equal(F.walletOptionIndex(-1, 3, true), 0);
  assert.equal(F.walletOptionIndex(-1, 3, false), 2);
  assert.equal(F.walletOptionIndex(0, 3, true), 1);
  assert.equal(F.walletOptionIndex(2, 3, true), 0);
  assert.equal(F.walletOptionIndex(0, 3, false), 2);
  assert.equal(F.walletOptionIndex(1, 3, false), 0);
  assert.equal(F.walletOptionIndex(-1, 1, false), 0);
  assert.equal(F.walletOptionIndex(-1, 0, true), -1);

  const app = readSource('app.js');
  assert.ok(
    app.includes('walletOptionIndex(\n      cur,opts.length,e.key==="ArrowDown")'),
    'wallet picker arrows must go through walletOptionIndex',
  );
});

// send() re-checks account and chain immediately before
// writeContract: the fee estimate and balance read are awaits
// during which the wallet can switch either, so the early
// ensureChain/expectedAccount checks are not enough. The
// re-check reads the chain fresh, re-checks the account after
// that read, and sits outside the writeContract try so its
// refusal is never misread as possibly-broadcast.
test('send re-checks account and chainId tight before writeContract', () => {
  const app = readSource('app.js');
  const sendAt = app.indexOf('async function send(');
  assert.ok(sendAt >= 0);
  const body = app.slice(sendAt, app.indexOf('\n}\n', sendAt));
  const feeAt = body.indexOf('await feesFor(client,base)');
  const chainAt = body.indexOf('const chainHex=await currentChainHex();');
  const accountAt = body.indexOf('if(!sameAddr(account,from)', chainAt);
  const wrongChainAt = body.indexOf(
    'if(!chainHex||parseInt(chainHex,16)!==CHAIN_ID)');
  const writeAt = body.indexOf('hash=await client.writeContract');
  assert.ok(feeAt >= 0 && chainAt > feeAt,
    'chain re-read must come after the fee-estimate await');
  assert.ok(accountAt > chainAt,
    'account re-check must come after the chain re-read');
  assert.ok(wrongChainAt > accountAt && writeAt > wrongChainAt,
    'both re-checks must sit immediately before writeContract');
  // No await between the final checks and the signing call.
  const between = body.slice(accountAt, writeAt);
  assert.ok(!between.includes('await'),
    'no await may sit between the final checks and writeContract');
  assert.ok(body.includes('throw new Error(t("errWrongChain"))'),
    'wrong chain at signing time aborts with nothing sent');
});

// An open signing dialog blocks confirm on the wrong chain,
// not just on an account switch: the guard disables the
// button with the wrong-chain message, the chainChanged
// handler refreshes the guard, and the confirm click itself
// re-checks as a backstop.
test('modal guard disables confirm on the wrong chain', () => {
  const app = readSource('app.js');
  const guardAt = app.indexOf('function updateModalAccountGuard()');
  const guard = app.slice(guardAt, app.indexOf('\n}\n', guardAt));
  assert.ok(
    guard.includes(
      'const wrongChain=!mismatch&&!!modalAccount&&!!account&&!chainOk;'),
    'guard must compute the wrong-chain block for its own account',
  );
  assert.ok(
    guard.includes('mismatch||wrongChain||offline||pendingBlock||insuff'),
    'wrong chain must disable the confirm button',
  );
  assert.ok(
    guard.includes(':wrongChain?t("errWrongChain")'),
    'wrong chain must explain itself in the dialog',
  );

  const chainChangedAt = app.indexOf('provider.on("chainChanged"');
  const chainChanged = app.slice(
    chainChangedAt, app.indexOf('\n  });', chainChangedAt));
  assert.ok(chainChanged.includes('updateModalAccountGuard();'),
    'chainChanged must refresh the dialog guard');

  const okAt = app.indexOf('$("modalOk").addEventListener("click"');
  const ok = app.slice(okAt, okAt + 900);
  assert.ok(
    ok.includes('if(modalSigner&&modalAccount&&account&&!chainOk)'),
    'confirm click must re-check the chain as a backstop',
  );
});
