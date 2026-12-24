import {preparePageInput} from '../src/automation/page-focus.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {resolveBitBrowserWindowIds, startBitBrowserProfile, stopBitBrowserProfile} from '../src/automation/bitbrowser.mjs';
import {createPaidProfiles} from '../src/paid-profiles.mjs';

const runnerSource = (await readFile(new URL('../src/automation/gpt-upgrade.mjs',import.meta.url),'utf8'))
  .replace(/^import .*;\n/gm,'').replace(/^export /gm,'');
function tabFixture(overrides) {
  let elapsed = 0;
  const context = vm.createContext({
    preparePageInput, AsyncLocalStorage, URL, Date:{now:()=>elapsed}, setTimeout:(fn, delay)=>{elapsed+=delay;fn();}, ...overrides,
  });
  vm.runInContext(runnerSource,context);
  return context;
}

test('比特窗口优先接续真实首页，只设置标签内的输入焦点', async () => {
  const calls = [];
  const page = {command:async name=>calls.push(name)};
  let listReads = 0;
  const context = tabFixture();
  context.getTargets = async () => {
    if (++listReads === 1) throw Error('窗口仍在打开');
    return [
      {type:'page',url:'https://example.invalid/chatgpt.com',webSocketDebuggerUrl:'not-gpt'},
      {type:'page',url:'https://chatgpt.com/plans',webSocketDebuggerUrl:'plans'},
      {type:'page',url:'https://chatgpt.com/',webSocketDebuggerUrl:'home'},
    ];
  };
  context.connectCdp = async address=>{calls.push(address);return page;};
  assert.equal(await context.connectChatGptPage(51234,{rechargeType:'bit'}),page);
  assert.deepEqual(calls,['home','Emulation.setFocusEmulationEnabled']);
});

test('比特窗口无 ChatGPT 时新建自己的标签，不复用工作台或其他页面', async () => {
  const opened = [], calls = [];
  const page = {command:async name=>calls.push(name)};
  const network = async url => {
    assert.match(url,/\/json\/version$/);
    return {ok:true,json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1:51234/devtools/browser/session'})};
  };
  const context = tabFixture({fetch:network});
  context.getTargets = async () => [
    {type:'page',url:'https://example.invalid/workbench',webSocketDebuggerUrl:'workbench'},
    ...opened,
  ];
  context.connectCdp = async address => {
    calls.push(address);
    if (address === 'ws://127.0.0.1:51234/devtools/browser/session') return {
      command:async (name, params)=>{
        assert.equal(name,'Target.createTarget');
        assert.equal(params.background,true);
        assert.equal(params.url,'https://chatgpt.com/');
        opened.push({id:'new-tab',url:params.url,type:'page',webSocketDebuggerUrl:'new-page'});
        return {targetId:'new-tab'};
      },
      close:()=>calls.push('browser session closed'),
    };
    assert.equal(address,'new-page');
    return page;
  };
  context.evaluate = async () => true;
  assert.equal(await context.connectChatGptPage(51234,{rechargeType:'bit',preferHome:true}),page);
  assert.deepEqual(calls,['ws://127.0.0.1:51234/devtools/browser/session','browser session closed','new-page','Emulation.setFocusEmulationEnabled']);
  assert.equal(opened.length,1);
});

test('比特浏览器使用窗口 ID 和独立请求头启停，兼容两种本机调试地址', async t => {
  const calls = [];
  let endpoint = {http:'127.0.0.1:51600', ws:'ws://127.0.0.1:51601/devtools/browser/fixture'};
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({url, ...options, body:JSON.parse(options.body)});
    return Response.json({success:true,data:endpoint});
  });
  const signal = new AbortController().signal;
  const input = {serialNumber:'fixture-window', apiKey:'fixture-key', signal};
  assert.deepEqual(await startBitBrowserProfile(input), {serialNumber:'fixture-window', debugPort:'51600'});
  endpoint = {ws:'ws://localhost:51602/devtools/browser/fixture'};
  assert.equal((await startBitBrowserProfile(input)).debugPort, '51602');
  assert.equal(await stopBitBrowserProfile({...input,apiBase:'http://localhost:12345/'}), true);
  assert.deepEqual(calls.map(call => [call.url, call.method, call.body]), [
    ['http://127.0.0.1:54345/browser/open','POST',{id:'fixture-window',queue:true}],
    ['http://127.0.0.1:54345/browser/open','POST',{id:'fixture-window',queue:true}],
    ['http://localhost:12345/browser/close','POST',{id:'fixture-window'}],
  ]);
  assert.equal(calls[0].signal, signal);
  for (const call of calls) {
    assert.equal(call.headers['x-api-key'],'fixture-key');
    assert.equal(call.headers.Authorization,undefined);
    assert.equal(call.redirect,'error');
  }
});

test('比特鉴权失败及无调试端口均拒绝进入 CDP，错误消息不回显响应内容', async t => {
  let response = () => Response.json({success:false,message:'DO-NOT-LOG'}, {status:403});
  t.mock.method(globalThis, 'fetch', async () => response());
  const input = {serialNumber:'fixture-window', apiKey:'fixture-key'};
  await assert.rejects(startBitBrowserProfile(input), {message:'比特浏览器密钥验证失败，请检查设置'});
  response = () => Response.json({success:false,message:'DO-NOT-LOG'});
  await assert.rejects(startBitBrowserProfile(input), {message:'比特浏览器未能处理窗口请求，请核对窗口 ID、密钥及窗口状态'});
  assert.equal(await stopBitBrowserProfile(input), false);
  response = () => Response.json({success:true,data:{http:'192.0.2.10:54321'}});
  await assert.rejects(startBitBrowserProfile(input), /未返回可用的本机调试端口/);
});

test('比特窗口序号分页解析为唯一 ID，完整 ID 不查询，无法确定窗口时明确报错', async t => {
  const requests = [];
  let mode = 'paged';
  t.mock.method(globalThis,'fetch',async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    assert.equal(url,'http://127.0.0.1:54345/browser/list');
    assert.equal(options.headers['x-api-key'],'fixture-key');
    const list = mode === 'paged' ? body.page === 0
      ? Array.from({length:100}, (_,index) => ({seq:index+3,id:`fixture-${index+3}`}))
      : [{seq:103,id:'fixture-103'}]
      : mode === 'ambiguous' ? [{seq:3,id:'fixture-one'},{seq:3,id:'fixture-two'}] : [];
    return Response.json({success:true,data:{totalNum:mode==='paged'?101:list.length,list}});
  });
  const connection={apiKey:'fixture-key'};
  assert.deepEqual(await resolveBitBrowserWindowIds(['fixture-id'],connection),['fixture-id']);
  assert.deepEqual(requests,[]);
  assert.deepEqual(await resolveBitBrowserWindowIds(['003','fixture-id','103'],connection),['fixture-3','fixture-id','fixture-103']);
  assert.deepEqual(requests,[{page:0,pageSize:100,minSeq:3,maxSeq:103},{page:1,pageSize:100,minSeq:3,maxSeq:103}]);
  for (const state of ['ambiguous','missing']) {
    mode = state;
    await assert.rejects(resolveBitBrowserWindowIds(['3'],connection),/序号 3 未找到唯一窗口/);
  }
});

test('付款确认和待核实按浏览器隔离，旧历史仍识别 AdsPower 的原编号', () => {
  const events = [
    {type:'row_succeeded',message:'第 1 条 / AdsPower same-id：Pro / $100 / 月 支付成功；已完成',timestamp:'before'},
    {type:'row_cancelled',rechargeType:'bit',serialNumber:'same-id',paymentReviewRequired:true},
  ];
  const paid = createPaidProfiles(events);
  assert.equal(paid.has('same-id'), true);
  assert.equal(paid.has('same-id','bit'), false);
  assert.equal(paid.needsReview('same-id','bit'), true);
  paid.capture({type:'row_payment_confirmed',rechargeType:'bit',serialNumber:'same-id',subscriptionType:'Pro / $500 / 月',timestamp:'after'});
  assert.equal(paid.has('same-id','bit'), true);
  assert.equal(paid.needsReview('same-id','bit'), false);
  assert.deepEqual(paid.list(), [
    {serialNumber:'same-id',subscriptionType:'Pro / $100 / 月',paidAt:'before'},
    {serialNumber:'same-id',rechargeType:'bit',subscriptionType:'Pro / $500 / 月',paidAt:'after'},
  ]);
});

test('比特窗口按完整平台账号匹配，翻页检查重复，不在报错中显示邮箱', async t => {
  const connection = {apiKey:'fixture-key'};
  const wanted = 'owner@example.invalid';
  let duplicate = false;
  const queries = [];
  t.mock.method(globalThis,'fetch',async (_url, options) => {
    const body = JSON.parse(options.body);
    queries.push(body);
    const list = body.page === 0 ? [
      {id:'fixture-seq',seq:3,userName:'other@example.invalid'},
      {id:'fixture-partial',seq:4,userName:'also-owner@example.invalid'},
      ...Array.from({length:98}, (_,index) => ({id:`spare-${index}`,seq:index+5})),
    ] : [
      {id:'fixture-by-email',seq:110,userName:'  OWNER@example.invalid  '},
      {id:'fixture-last',seq:111,userName:duplicate?wanted:'unrelated@example.invalid'},
    ];
    return Response.json({success:true,data:{list,totalNum:102}});
  });
  assert.deepEqual(await resolveBitBrowserWindowIds(['','3','fixture-direct'],connection,[wanted]),
    ['fixture-by-email','fixture-seq','fixture-direct']);
  assert.deepEqual(queries,[{page:0,pageSize:100},{page:1,pageSize:100}]);
  duplicate = true;
  await assert.rejects(resolveBitBrowserWindowIds([''],connection,[wanted]),error=>{
    assert.match(error.message,/邮箱未匹配到唯一/);
    assert.ok(!error.message.includes(wanted));
    return true;
  });
  await assert.rejects(resolveBitBrowserWindowIds([''],connection,[]),/缺少有效邮箱/);
});
