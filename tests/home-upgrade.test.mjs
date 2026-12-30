import {preparePageInput} from '../src/automation/page-focus.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import * as login from '../src/automation/login-state.mjs';

const source = (await readFile(new URL('../src/automation/gpt-upgrade.mjs',import.meta.url),'utf8'))
  .replace(/^import .*;$/gm,'').replace(/^export /gm,'');

function fixture() {
  let clock = 0;
  const context = vm.createContext({...login, preparePageInput, AsyncLocalStorage, URL, Date:{now:()=>clock},
    setTimeout:(fn,ms)=>{clock+=ms;fn();}});
  vm.runInContext(source,context);
  return context;
}

function button(text, left, top, {row, menu, disabled, covered} = {}) {
  return {
    innerText:text, disabled, covered,
    getAttribute:()=>null,
    getBoundingClientRect:()=>({left, top, width:72, height:28, right:left+72, bottom:top+28}),
    closest:selector=>selector === '.sidebar-item' ? row : menu,
    contains(hit){return hit === this;},
  };
}
const account = {innerText:'示例\nFree\nUpgrade',closest:()=>true};
const sidebar = () => button('Upgrade',182,694,{row:account});
const topRight = () => button('Upgrade',1042,9);

function home(buttons, {body='',path='/', visibility='visible'} = {}) {
  return {
    location:new URL(path,'https://chatgpt.com'), innerWidth:1200,innerHeight:740,
    getComputedStyle:()=>({visibility:'visible',display:'block'}),
    document:{
      readyState:'interactive', visibilityState:visibility, body:{innerText:body},
      querySelectorAll:selector=>selector.startsWith('button') ? buttons : [],
      elementFromPoint:(x,y)=>buttons.find(node=>{
        const r=node.getBoundingClientRect();
        return !node.covered && x>=r.left && x<r.right && y>=r.top && y<r.bottom;
      }) ?? null,
    },
  };
}
function inspect(buttons, options) {
  return vm.runInNewContext(`(${login.inspectLoginPage})(${JSON.stringify(login.LOGIN_SELECTORS)})`,home(buttons,options));
}

test('充值优先连接真实首页，后台操作不置顶窗口',async()=>{
  const ctx=fixture(), calls=[];
  ctx.getTargets=async()=>['https://example.invalid/chatgpt.com','https://chatgpt.com/plans','https://chatgpt.com/']
    .map((url,index)=>({type:'page',url,webSocketDebuggerUrl:String(index)}));
  const page={command:async name=>calls.push(name)};
  ctx.connectCdp=async addr=>{calls.push(addr);return page;};
  assert.equal(await ctx.connectChatGptPage(1,{preferExactHome:true}),page);
  assert.deepEqual(calls,['2','Emulation.setFocusEmulationEnabled']);
});

test('无头像时独立升级入口可确认首页，优先右上角，保留两种优惠入口',()=>{
  for (const [buttons,region] of [
    [[sidebar(),topRight()],'top-right'], [[sidebar()],'account-row'],
    [[button('Free offer',1042,9)],'top-right'], [[button('Claim offer',500,340)],'any'],
    [[button('Upgrade',1042,9,{covered:true}),sidebar()],'account-row'],
  ]) {
    const state=inspect(buttons);
    assert.equal(login.loginStateKind(state),'home');
    assert.equal(state.upgradeEntry.region,region);
  }
});

test('排除菜单、普通对话、遮挡、禁用、重复和不可见的升级按钮',()=>{
  for (const nodes of [
    [button('Upgrade',182,694,{row:account,menu:true})], [button('Upgrade',182,694)],
    [button('Upgrade',182,694,{row:account,covered:true})], [button('Upgrade',182,694,{row:account,disabled:true})],
    [sidebar(),button('Upgrade',100,694,{row:account})], [button('Upgrade',182,800,{row:account})],
  ]) assert.equal(inspect(nodes).upgradeEntry,null);
  assert.equal(inspect([sidebar()],{visibility:'hidden'}).upgradeEntry,null);
  assert.equal(inspect([sidebar()],{path:'/#pricing'}).upgradeEntry,null);
});

test('升级按钮不能掩盖登录注册页或安全验证',()=>{
  for(const state of [inspect([sidebar(),button('Log in',950,8)]),inspect([sidebar()],{path:'/auth/login'})]){
    assert.throws(()=>login.assertLoginState(state),/未登录/);
  }
  assert.equal(login.loginStateKind(inspect([sidebar()],{body:'Verify you are human'})),'manual');
});

test('右上角入口重绘消失后，重新确认账号旁按钮稳定才点击，未等整页资源加载',async()=>{
  const ctx=fixture(), events=[];
  let reads=0;
  ctx.evaluate=async(_,expr)=>vm.runInNewContext(expr,home(++reads===1?[topRight()]:[sidebar()]));
  const page={command:async(name,params)=>{assert.equal(name,'Input.dispatchMouseEvent');events.push(params);}};
  await ctx.clickExactText(page,'Upgrade',{readPoint:()=>ctx.readHomeUpgradeEntry(page),waitForPageLoad:false});
  assert.equal(reads,3);
  assert.deepEqual(events.map(e=>e.type),['mouseMoved','mousePressed','mouseReleased']);
  assert.ok(events.every(e=>e.x===218 && e.y===708));
});

test('16288 同时出现两个 Claim offer，稳定后只点左下角 Free 账号行',async()=>{
  const row={innerText:'示例\nFree\nClaim offer',closest:()=>true};
  const offer=options=>button('Claim offer',182,694,{row,...options});
  const top=button('Claim offer',1042,9);
  for (const nodes of [[top,offer()],[offer(),top],[offer()]]) {
    assert.equal(inspect(nodes).upgradeEntry.region,'account-row');
  }
  assert.equal(inspect([top,offer({covered:true})]).upgradeEntry.region,'top-right');
  assert.equal(inspect([offer(),topRight()]).upgradeEntry.text,'Upgrade');
  assert.equal(inspect([offer({menu:true}),button('Claim free offer',1042,9)]).upgradeEntry,null);
  const ctx=fixture(),events=[];
  ctx.evaluate=async(_,expr)=>vm.runInNewContext(expr,home([top,offer()]));
  const page={command:async(name,params)=>{assert.equal(name,'Input.dispatchMouseEvent');events.push(params);}};
  await ctx.clickExactText(page,'Claim offer',{readPoint:()=>ctx.readHomeUpgradeEntry(page),waitForPageLoad:false});
  assert.deepEqual(events.map(e=>e.type),['mouseMoved','mousePressed','mouseReleased']);
  assert.ok(events.every(e=>e.x===218 && e.y===708));
});
