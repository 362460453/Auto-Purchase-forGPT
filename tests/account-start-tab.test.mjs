import test from 'node:test';
import assert from 'node:assert/strict';
import {openAccount} from '../src/automation/account.mjs';
import {startAdsPowerProfile} from '../src/automation/adspower.mjs';

test('账号启动保留默认检测页，另开业务标签，充值和续费保持原启动参数',async t=>{
  const calls=[];
  let active=false;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const path=new URL(url).pathname;
    if (path.endsWith('/active')) return Response.json({code:0,data:{status:active?'Active':'Inactive',debug_port:'1234'}});
    if (path.endsWith('/browser-profile/start')) {
      calls.push(JSON.parse(options.body).proxy_detection);
      return Response.json({code:-1});
    }
    if (path.endsWith('/browser/start')) {
      calls.push(new URL(url).searchParams.get('ip_tab'));
      active=true;
      return Response.json({code:0,data:{debug_port:'1234'}});
    }
    calls.push([url,options.method]);
    return Response.json({id:'new',webSocketDebuggerUrl:'ws://127.0.0.1:1234/devtools/page/new'});
  });
  const browser={
    getTargets:async()=>[{type:'page',id:'start',url:'https://start.adspower.net/?id=fixture&host=127.0.0.1:1234'}],
    connectCdp:async url=>{calls.push(url);throw new Error('测试止于连接新标签');},
  };
  const config={serialNumber:'99',apiBase:'http://127.0.0.1:50325'};
  await openAccount(config,browser,()=>{},new AbortController().signal);
  await startAdsPowerProfile(config);
  assert.deepEqual(calls,['1','1',['http://127.0.0.1:1234/json/new?https://chatgpt.com/','PUT'],
    'ws://127.0.0.1:1234/devtools/page/new','0',null]);
});

test('账号启动拒绝保留错误类别与错误码，不回显客户端原文；复查失败单独提示',async t=>{
  let phase='start', activeChecks=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if (url.includes('/active?')) {
      if (++activeChecks>1) throw new Error('fixture-private');
      return Response.json({code:0,data:{status:'Inactive'}});
    }
    return phase==='start' ? Response.json({code:-1,msg:'Too many requests fixture-private'})
      : Response.json({code:0,data:{debug_port:'1234'}});
  });
  const run=()=>openAccount({serialNumber:'99',apiBase:'http://127.0.0.1:50325'},{},()=>{},new AbortController().signal);
  assert.equal(await run(),'请求过于频繁（错误码 -1）');
  phase='verify';
  activeChecks=0;
  assert.equal(await run(),'已收到启动响应，但无法复查窗口状态');
});

test('启动响应丢失时仅复查原编号，端口变化则不操作页面',async t=>{
  const requests=[];
  let checks=0,actions=0;
  t.mock.method(globalThis,'fetch',async url=>{
    requests.push(url);
    if (!url.includes('/active?')) throw new Error('fetch failed');
    checks++;
    return Response.json({code:0,data:{status:checks===1?'Inactive':'Active',debug_port:checks===2?'1234':'5678'}});
  });
  const browser={
    getTargets:async()=>[{type:'page',url:'https://chatgpt.com/',id:'x',webSocketDebuggerUrl:'ws://127.0.0.1:1234/devtools/page/x'}],
    connectCdp:async()=>({close(){},command(){actions++;}}),
  };
  const result=await openAccount({serialNumber:'99',apiBase:'http://127.0.0.1:50325'},browser,()=>{},new AbortController().signal);
  assert.match(result,/窗口已变更/);
  assert.equal(requests.filter(url=>url.endsWith('active?serial_number=99')).length,3);
  assert.equal(requests.length,5);
  assert.equal(actions,0);
});
