import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source = (await readFile(new URL('../src/automation/gpt-upgrade.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');

function fixture({value = '', mutate, autofill = false} = {}) {
  let clock = 0, reads = 0, typed = 0, cleared = 0, tabbed = false;
  const element = {tagName:'INPUT', value, scrollIntoView(){}, focus(){document.activeElement = this;},
    getAttribute(name){return name === 'aria-invalid' && this.invalid ? 'true' : null;}};
  const document = {activeElement:null, querySelector(){
    reads++;
    if (autofill && reads === 2) element.value = 'existing fixture';
    return tabbed && mutate ? mutate(element, clock) : element;
  }};
  const context = vm.createContext({AsyncLocalStorage, AbortController, Date:{now:()=>clock},
    setTimeout:(fn, ms)=>{clock += ms; fn();}});
  vm.runInContext(source, context);
  context.evaluate = async (_client, expression) => vm.runInNewContext(expression, {document});
  context.clearFocusedField = async () => {cleared++; element.value = '';};
  context.typeWithKeyboard = async (_client, text) => {typed++; element.value = text;};
  context.dispatchKey = async (_client, key) => {assert.equal(key, 'Tab'); tabbed = true;};
  return {context, element, stats:()=>({clock, typed, cleared}),
    run:(deadline=600000)=>context.runWithTaskBudget(
      ()=>context.fillStripeAddressFieldIfEmpty({}, 'input', 'fixture address', {label:'Address line 1'}),
      ()=>clock < deadline, deadline)};
}

test('已有姓名、地址、城市、邮编均跳过，普通文本不受下拉占位规则影响', async () => {
  for (const value of ['Fixture Name', 'fixture address', 'City', '12345', 'state']) {
    const f = fixture({value});
    assert.equal(await f.run(), 'skipped');
    assert.equal(f.element.value, value);
    assert.equal(f.stats().typed, 0);
    assert.equal(f.stats().cleared, 0);
  }
});

test('空地址正常填写；读取后发生自动填充时不清空、不覆盖', async () => {
  const empty = fixture();
  assert.equal(await empty.run(), 'typed');
  assert.equal(empty.stats().typed, 1);
  assert.equal(empty.stats().cleared, 1);
  const filled = fixture({autofill:true});
  assert.equal(await filled.run(), 'skipped');
  assert.equal(filled.element.value, 'existing fixture');
  assert.equal(filled.stats().typed, 0);
  assert.equal(filled.stats().cleared, 0);
});

test('州下拉框区分未选占位和已有州', async () => {
  const f = fixture();
  f.element.tagName = 'SELECT';
  for (const [value, text, filled] of [['', 'Select a state', false], ['state', 'State', false], ['OR', 'Oregon', true]]) {
    f.element.value = value;
    f.element.selectedOptions = [{textContent:text}];
    assert.equal((await f.context.readStripeFieldFilled({}, 'select')).filled, filled);
  }
});

test('地址重绘缺失、内容延迟和临时无效持续 35 秒后恢复，继续等待且只输入一次', async () => {
  const f = fixture({mutate:(element, clock)=>{
    if (clock < 1000) return null;
    element.value = clock < 2000 ? 'partial' : 'fixture address';
    element.invalid = clock < 35000;
    return element;
  }});
  assert.equal(await f.run(), 'typed');
  assert.ok(f.stats().clock >= 35250);
  assert.equal(f.stats().typed, 1);
});

test('短暂匹配后重绘必须重新连续确认', async () => {
  const f = fixture({mutate:(element, clock)=>{
    element.invalid = clock >= 500 && clock < 1500;
    return element;
  }});
  assert.equal(await f.run(), 'typed');
  assert.ok(f.stats().clock >= 1750);
});

test('地址持续不匹配、缺失或无效时只到共享截止时间，错误不包含地址，不重新输入', async () => {
  for (const mode of ['mismatch', 'missing', 'invalid']) {
    const f = fixture({mutate:element=>{
      if (mode === 'missing') return null;
      element.value = mode === 'mismatch' ? 'private fixture address' : 'fixture address';
      element.invalid = mode === 'invalid';
      return element;
    }});
    await assert.rejects(f.run(1500), error => {
      assert.match(error.message, /超过 10 分钟/);
      assert.ok(!error.message.includes('fixture'));
      return true;
    });
    assert.ok(f.stats().clock >= 1500 && f.stats().clock < 2000);
    assert.equal(f.stats().typed, 1);
  }
});
