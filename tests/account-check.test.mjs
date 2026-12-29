import test from 'node:test';
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import * as login from '../src/automation/login-state.mjs';
import * as options from '../src/automation/post-purchase.mjs';
import {createPaidProfiles} from '../src/paid-profiles.mjs';
import {createTaskHistory} from '../src/task-history.mjs';

const source = (await readFile(new URL('../src/automation/gpt-upgrade.mjs',import.meta.url),'utf8'))
  .replace(/^import .*;$/gm,'').replace(/^export /gm,'');

function inspect({expiredForm=false,readyState='complete',checkOnly=true,profile=true,dialog='',button='',text='',url='https://chatgpt.com/',hidden=false}={}) {
  const node = innerText=>({innerText,getAttribute:()=>null,closest:()=>null,
    getBoundingClientRect:()=>({width:100,height:40,left:0,top:10,right:100,bottom:50})});
  const context={location:new URL(url),innerWidth:1000,innerHeight:800,getComputedStyle:()=>({visibility:hidden?'hidden':'visible'}),
    document:{body:{innerText:text},readyState,visibilityState:'visible',
      querySelectorAll:selector=>selector==='form[data-testid="modal-expired-session"]' && expiredForm ? [node('')] :
        selector.startsWith('dialog') && dialog ? [node(dialog)] :
        selector.startsWith('button') && button ? [node(button)] : []}};
  return vm.runInNewContext('('+login.inspectLoginPage+')('+JSON.stringify(login.LOGIN_SELECTORS)+','+profile+','+checkOnly+')',context);
}

test('重新登录和会话失效优先于头像，普通提示、隐藏弹窗和历史聊天不误判',()=>{
  for (const dialog of ['Your session has expired. Please log in again','Session expired','Your session has ended','登录会话已失效','登录状态已过期']) {
    assert.equal(inspect({dialog}).error,'session_expired');
  }
  for (const dialog of ['Please log back in','Sign in again','Please log in to continue','请重新登录','You have been logged out']) {
    assert.equal(inspect({dialog}).error,'login_again');
  }
  assert.equal(inspect({button:'Log in again'}).error,'login_again');
  assert.equal(inspect({button:'Log in'}).error,'not_signed_in');
  assert.equal(inspect({url:'https://chatgpt.com/auth/login'}).error,'not_signed_in');
  assert.equal(inspect({url:'https://auth.openai.com/log-in/password'}).error,'not_signed_in');
  assert.equal(login.loginStateKind(inspect({dialog:'更新说明',text:'历史对话：重新登录'})),'home');
  assert.equal(login.loginStateKind(inspect({dialog:'session expired',hidden:true})),'home');
  assert.equal(login.loginStateKind(inspect({profile:false})),'loading');
  assert.equal(login.loginStateKind(inspect({url:'https://example.invalid/'})),'loading');
  assert.equal(login.loginStateKind(inspect({url:'https://chatgpt.com/settings/account'})),'loading');
});

test('15507 失效表单优先于残留头像和加载状态，隐藏表单不误判',()=>{
  for (const readyState of ['loading','complete']) {
    const state=inspect({expiredForm:true,readyState});
    assert.equal(state.home,false);
    assert.equal(login.loginStateKind(state),'error');
    assert.throws(()=>login.assertLoginState(state),{code:'session_expired'});
  }
  assert.equal(inspect({dialog:'Your session has expired'}).error,'session_expired');
  assert.equal(inspect({expiredForm:true,hidden:true}).error,'');
  assert.equal(inspect({expiredForm:true,checkOnly:false}).error,'');
  assert.equal(inspect({expiredForm:true,url:'https://example.invalid/'}).error,'');
  assert.equal(inspect({text:'Your session has expired'}).error,'');
});

test('账号检查仅允许独立执行，充值、混合勾选、无痕模式都不能启动',()=>{
  for(const type of ['ads','bit']){
    assert.deepEqual(options.resolveAdditionalOptions(['accountCheck'],type,true),['accountCheck']);
    assert.throws(()=>options.resolveAdditionalOptions(['accountCheck'],type),/单独执行/);
    assert.throws(()=>options.resolveAdditionalOptions(['accountCheck','screenshot'],type,true),/单独执行/);
  }
  assert.throws(()=>options.resolveAdditionalOptions(['accountCheck'],'google-incognito',true),/单独执行/);
});

test('只打开首页，未登录和迟到的失效弹窗判失败，慢加载连续确认才通过，保留行号与付款隔离',async()=>{
  for (const rechargeType of ['ads','bit']) {
    const events=[], stops=[],navigations=[], reads=[0,0,0,0];
    const start=async({serialNumber})=>({debugPort:Number(serialNumber)});
    const stop=async({serialNumber})=>stops.push(serialNumber);
    const c=vm.createContext({...login,...options,AsyncLocalStorage,AbortController,
      setTimeout:(fn,ms)=>ms===600000?setTimeout(fn,ms):setImmediate(fn),clearTimeout,
      startAdsPowerProfile:start,stopAdsPowerProfile:stop,startBitBrowserProfile:start,stopBitBrowserProfile:stop});
    vm.runInContext(source,c);
    c.connectChatGptPage=async (port,settings)=>{
      assert.equal(settings.preferExactHome,true);
      return {port,close(){},command:async(method,params)=>{
        if (method==='Page.navigate') {navigations.push(params.url);return port===3?{errorText:'net::ERR_ABORTED'}:{};}
        assert.ok(['Page.enable','Runtime.enable'].includes(method));
      }};
    };
    c.evaluate=async(page,expression)=>{
      assert.match(expression,/inspectLoginPage/);
      const read=++reads[page.port];
      if (page.port===0) return inspect({profile:read>3});
      if (page.port===1) return inspect({expiredForm:read===3});
      return inspect({button:'Log in',profile:false});
    };
    const rows=[0,1,2,3].map(i=>({adsPowerSerialNumber:String(i),bitBrowserId:String(i),__uiIndex:i+7,
      get cardNumber(){throw Error('不应读卡');}}));
    const result=await c.runAdditionalBatch({rows,rechargeType,concurrency:2,additionalOptions:['accountCheck'],
      onEvent:e=>events.push({...e,jobId:'fixture',timestamp:new Date().toISOString()})});
    assert.deepEqual(Array.from(result,r=>r.additionalStatus),['completed','failed','failed','failed']);
    assert.deepEqual(reads,[7,3,1,0]);
    assert.deepEqual(stops.sort(),['0','1','2','3']);
    assert.deepEqual(navigations,Array(4).fill('https://chatgpt.com/'));
    assert.match(result[3].accountCheckError,/首页打开失败/);
    assert.match(result[1].accountCheckError,/会话已失效/);
    assert.match(result[2].accountCheckError,/未登录/);
    assert.equal(createPaidProfiles(events).list().length,0);
    assert.ok(events.every(e=>!e.paymentConfirmed && !e.purchase));
    assert.deepEqual(createTaskHistory(events).get('fixture',new Map()).rows.map(r=>[r.index,r.status]),[[7,'已完成'],[8,'失败'],[9,'失败'],[10,'失败']]);
  }
});
