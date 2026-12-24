import test from 'node:test';
import assert from 'node:assert/strict';
import {preparePageInput, tabVisible} from '../src/automation/page-focus.mjs';
import {setBillingBrowserZoom} from '../src/automation/billing-proof.mjs';

const focus = 'Emulation.setFocusEmulationEnabled';
const front = 'Page.bringToFront';

test('每个后台连接只设置自己的焦点，另一行断开不能触发前台操作', async () => {
  const calls = [];
  const page = id => ({async command(method, params) {
    calls.push([id,method,params.enabled]);
    if (id === 3) throw Error('调试连接已关闭');
  }});
  const first = page(1);
  await Promise.all([preparePageInput(first),preparePageInput(page(2))]);
  await preparePageInput(first);
  await assert.rejects(preparePageInput(page(3)),/连接已关闭/);
  assert.deepEqual(calls, [1,2,3].map(id=>[id,focus,true]));
});

test('旧内核不支持标签内焦点，只在目标隐藏时激活，状态不明不盲点', async () => {
  for (const visible of [true, false, undefined]) {
    const calls = [];
    const page = {async command(method) {
      calls.push(method);
      if (method === focus) throw Error("Emulation.setFocusEmulationEnabled wasn't found");
      if (method === 'Runtime.evaluate') return {result:{value:visible}};
    }};
    if (visible === undefined) await assert.rejects(preparePageInput(page),/无法确认/);
    else await preparePageInput(page);
    assert.deepEqual(calls,[focus,'Runtime.evaluate',...(visible === false ? [front] : [])]);
  }
});

test('原生缩放先恢复真实标签状态，目标未选中不按键，完成或超时后恢复后台输入', async () => {
  for (const mode of ['已选中','隐藏','激活后已达标','无法激活']) {
    const calls=[];
    let emulated=false,selected=mode==='已选中',zoom=0.8;
    const page={async command(method,p) {
      if(method===focus){emulated=p.enabled;calls.push(emulated?'后台':'原生');}
      if(method==='Runtime.evaluate') return {result:{value:emulated||selected}};
      if(method==='Page.getLayoutMetrics') return {cssVisualViewport:{zoom}};
      if(method===front){
        calls.push('激活');
        selected=mode!=='无法激活';
        if(mode==='激活后已达标')zoom=0.75;
      }
      if(method==='Input.dispatchKeyEvent' && p.type==='rawKeyDown'){
        assert.ok(selected && !emulated);
        calls.push('按键');
        zoom=0.75;
      }
    }};
    await preparePageInput(page);
    const work=setBillingBrowserZoom(page,async(read,accept)=>{
      const value=await read();
      if(!accept(value))throw Error('整行截止');
      return value;
    });
    if(mode==='无法激活')await assert.rejects(work,/整行截止/);
    else await work;
    assert.equal(await tabVisible(page),true);
    assert.deepEqual(calls,['后台','原生',...(mode==='已选中'?[]:['激活']),
      ...(['已选中','隐藏'].includes(mode)?['按键']:[]),'后台']);
  }
});
