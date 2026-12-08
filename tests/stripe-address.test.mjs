import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source = (await readFile(new URL('../src/automation/gpt-upgrade.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');

function fixture({value = '', mutate, autofill = false, onType, label = 'Address line 1'} = {}) {
  let clock = 0, reads = 0, typed = '', cleared = 0, tabbed = false;
  const steps = [];
  const element = {tagName:'INPUT', value, scrollIntoView(){}, focus(){document.activeElement = this;},
    getBoundingClientRect(){return {width:100,height:20};},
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
  context.typeWithKeyboard = async (_client, text) => {
    typed += text;
    if (onType?.(text, element, document)) return;
    element.value += text;
  };
  context.dispatchKey = async (_client, key) => {
    if (key === 'Tab') { tabbed = true; document.activeElement = null; }
    else assert.equal(key, 'End');
  };
  return {context, element, document, steps, stats:()=>({clock, typed, cleared}),
    run:(deadline=600000)=>context.runWithTaskBudget(
      ()=>context.fillStripeAddressFieldIfEmpty({}, 'input', 'fixture address', {label,onStep:step=>steps.push(step)}),
      ()=>clock < deadline, deadline)};
}

test('已有姓名、地址、城市、邮编均跳过，普通文本不受下拉占位规则影响', async () => {
  for (const value of ['Fixture Name', 'fixture address', 'City', '12345', 'state']) {
    const f = fixture({value});
    assert.equal(await f.run(), 'skipped');
    assert.equal(f.element.value, value);
    assert.equal(f.stats().typed, '');
    assert.equal(f.stats().cleared, 0);
  }
});

test('空地址正常填写；读取后发生自动填充时不清空、不覆盖', async () => {
  const empty = fixture();
  assert.equal(await empty.run(), 'typed');
  assert.equal(empty.stats().typed, 'fixture address');
  assert.equal(empty.stats().cleared, 0);
  const filled = fixture({autofill:true});
  assert.equal(await filled.run(), 'skipped');
  assert.equal(filled.element.value, 'existing fixture');
  assert.equal(filled.stats().typed, '');
  assert.equal(filled.stats().cleared, 0);
});

test('州下拉框区分未选占位和已有州', async () => {
  const f = fixture();
  f.element.tagName = 'SELECT';
  for (const [value, text, filled, disabled = false] of [['', 'Select a state', false], ['state', 'State', false],
    ['custom-placeholder', 'Select a state', false], ['disabled-placeholder', 'Please select', false, true], ['OR', 'Oregon', true]]) {
    f.element.value = value;
    f.element.selectedOptions = [{textContent:text,disabled}];
    assert.equal((await f.context.readStripeAddressControl({}, 'select')).filled, filled);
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
  assert.equal(f.stats().typed, 'fixture address');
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
    assert.equal(f.stats().typed, 'fixture address');
  }
});

test('City 中途丢失焦点只补该字段的剩余字符，保留已经接收的前缀', async () => {
  let interrupted = false;
  const f = fixture({label:'City',onType:(_text,element,document)=>{
    if (!interrupted && element.value === 'fixture') {
      interrupted = true;
      document.activeElement = null;
      return true;
    }
    return false;
  }});
  assert.equal(await f.run(),'typed');
  assert.equal(f.element.value,'fixture address');
  assert.equal(f.stats().typed,'fixture  address');
  assert.equal(f.stats().cleared,0);
  assert.deepEqual(f.steps,['City 输入被打断，继续补齐当前字段']);
});

test('City 持续吞键时只续输一次，超时不清空当前字段', async () => {
  const f = fixture({label:'City',onType:(_text,element,document)=>{
    if (element.value !== 'fixture') return false;
    document.activeElement = null;
    return true;
  }});
  await assert.rejects(f.run(2000), /超过 10 分钟/);
  assert.equal(f.element.value,'fixture');
  assert.equal(f.stats().typed,'fixture  ');
  assert.equal(f.stats().cleared,0);
  assert.deepEqual(f.steps,['City 输入被打断，继续补齐当前字段']);
});

test('州失焦后等待实际选项稳定，保留已有州，选择只调用键盘操作', async () => {
  const f = fixture({mutate:(element,clock)=> {
    element.invalid = clock < 1500;
    return element;
  }});
  f.element.tagName = 'SELECT';
  f.element.selectedOptions = [{textContent:'Select a state',disabled:true}];
  const typed = [];
  const keys = [];
  f.context.typeWithKeyboard = async (_client, text) => { typed.push(text); };
  const dispatch = f.context.dispatchKey;
  f.context.dispatchKey = async (client, key) => {
    keys.push(key);
    if (key === 'Enter') {
      f.element.value = 'OR';
      f.element.selectedOptions = [{textContent:'Oregon'}];
    }
    if (key === 'Tab') await dispatch(client,key);
  };
  const select = () => f.context.chooseStripeSelectIfEmpty({},'select','Oregon',['OR','Oregon'],'State');
  assert.equal(await f.context.runWithTaskBudget(select,()=>true,600000),'typed');
  assert.ok(f.stats().clock >= 1750);
  assert.equal(typed.join(''),'Oregon');
  assert.deepEqual(keys,['Home','Enter','Tab']);
  assert.equal(await select(),'skipped');
  assert.deepEqual(keys,['Home','Enter','Tab']);
});

test('州选择中途失焦且仍是占位项时，只重试当前下拉框一次', async () => {
  const f = fixture();
  f.element.tagName = 'SELECT';
  f.element.selectedOptions = [{textContent:'Select a state',disabled:true}];
  const keys = [], steps = [];
  let interrupted = false;
  f.context.typeWithKeyboard = async () => {
    if (!interrupted) {
      interrupted = true;
      f.document.activeElement = null;
    }
  };
  f.context.dispatchKey = async (_client, key) => {
    keys.push(key);
    if (key === 'Enter') {
      f.element.value = 'OR';
      f.element.selectedOptions = [{textContent:'Oregon'}];
    }
    if (key === 'Tab') f.document.activeElement = null;
  };
  const select = () => f.context.chooseStripeSelectIfEmpty({},'select','Oregon',['OR','Oregon'],'State',step=>steps.push(step));
  assert.equal(await f.context.runWithTaskBudget(select,()=>true,600000),'typed');
  assert.deepEqual(keys,['Home','Home','Enter','Tab']);
  assert.deepEqual(steps,['State 选择被打断，重新选择当前州']);
});
