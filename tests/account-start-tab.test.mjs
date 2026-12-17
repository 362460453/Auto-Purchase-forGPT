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
