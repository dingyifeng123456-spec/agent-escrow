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
