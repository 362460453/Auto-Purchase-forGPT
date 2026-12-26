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
    assert.fail('不能通过旧接口打开前台标签');
  });
  const browser={
    getTargets:async()=>[{type:'page',id:'start',url:'https://start.adspower.net/?id=fixture&host=127.0.0.1:1234'}],
    createChatGptTarget:async port=>{
      calls.push(port);
      return {id:'new',webSocketDebuggerUrl:'ws://127.0.0.1:1234/devtools/page/new'};
    },
    connectCdp:async url=>{calls.push(url);throw new Error('测试止于连接新标签');},
  };
  const config={serialNumber:'99',apiBase:'http://127.0.0.1:50325'};
  await openAccount(config,browser,()=>{},new AbortController().signal);
  await startAdsPowerProfile(config);
  assert.deepEqual(calls,['1','1','1234',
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

test('账号仅在启动时激活已核对的登录标签，切走后仍能确认头像',async t=>{
  const {monitorAccount}=await import('../src/automation/account.mjs');
  const {runInNewContext}=await import('node:vm');
  const commands=[];
  const page={command:async name=>commands.push(name),close(){}};
  t.mock.method(globalThis,'fetch',async()=>Response.json({code:0,data:{status:'Active',debug_port:'2234'}}));
  const browser={
    getTargets:async()=>[{type:'page',url:'https://start.adspower.net/'},
      {type:'page',url:'https://chatgpt.com/',id:'chat',webSocketDebuggerUrl:'ws://127.0.0.1:2234/devtools/page/chat'}],
    connectCdp:async url=>{assert.equal(url,'ws://127.0.0.1:2234/devtools/page/chat');return page;},
  };
  const signal=new AbortController().signal;
  const result=await openAccount({serialNumber:'98',apiBase:'http://127.0.0.1:50325'},browser,()=>{},signal);
  assert.equal(result.port,'2234');
  const node={getAttribute:key=>key==='data-testid'?'profile-button':null,
    getBoundingClientRect:()=>({left:8,top:680,right:210,bottom:728,width:202,height:48}),contains:n=>n===node};
  const urls=['https://example.invalid/c/x','https://chatgpt.com/c/example'];
  browser.evaluate=async(_,expression)=>runInNewContext(expression,{
    location:new URL(urls.shift()),innerWidth:1200,innerHeight:740,getComputedStyle:()=>({visibility:'visible'}),
    document:{visibilityState:'hidden',querySelectorAll:()=>[node],elementFromPoint:()=>node},
  });
  browser.readAdsPowerLoginState=async()=>{assert.equal(urls.length,1);};
  assert.equal(await monitorAccount(page,{signal,browser,manual:true,report(){},pause:async()=>assert.equal(urls.length,1)}),'');
  assert.equal(urls.length,0);
  assert.deepEqual(commands,['Page.bringToFront','Emulation.setFocusEmulationEnabled']);
});
