import assert from 'node:assert/strict';
import test from 'node:test';
import {getMoreLoginActivePort, moreLoginConnection, startMoreLoginProfile, stopMoreLoginProfile} from '../src/automation/morelogin.mjs';
import {openAccount} from '../src/automation/account.mjs';

const profileId = '1993244721490239488';
const debugPort = '49222';
const browserWs = `ws://127.0.0.1:${debugPort}/devtools/browser/fixture`;
const options = {serialNumber:'7',apiBase:'http://127.0.0.1:40000',apiKey:'fixture-token'};

function fixture(t) {
  const calls = [];
  let open = false;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const target = new URL(url);
    if (target.pathname === '/json/version') return Response.json({webSocketDebuggerUrl:browserWs});
    assert.equal(init.headers.Authorization,options.apiKey);
    const body = JSON.parse(init.body);
    calls.push([target.pathname,body]);
    let data;
    switch (target.pathname) {
      case '/api/env/start':
        assert.deepEqual(body,{uniqueId:7});
        open = true;
        data = {envId:profileId,debugPort};
        break;
      case '/api/env/status':
        assert.deepEqual(body,{envId:profileId});
        data = {envId:profileId,status:'running',localStatus:open?'running':'stopped',debugPort:open?debugPort:''};
        break;
      case '/api/env/close':
        assert.deepEqual(body,{envId:profileId});
        open = false;
        break;
      case '/api/env/detail':
        data = {id:profileId,accountInfo:{username:'right@example.invalid',password:'private-test-value'}};
        break;
      default: assert.fail('非预期的本机请求');
    }
    return Response.json({code:0,data});
  });
  return calls;
}

test('按列表序号启动，内部 ID 保持文本，本机状态和关闭使用该环境 ID',async t=>{
  const calls = fixture(t);
  assert.throws(()=>moreLoginConnection({apiBase:'http://elsewhere.invalid:40000'}),/本机/);
  await assert.rejects(startMoreLoginProfile({...options,serialNumber:profileId}),/数字序号/);
  const profile = await startMoreLoginProfile(options);
  assert.deepEqual(profile,{profileId,debugPort,browserWs});
  assert.equal(await getMoreLoginActivePort({...options,profileId}),debugPort);
  assert.equal(await stopMoreLoginProfile({...options,profileId}),true);
  assert.equal(await getMoreLoginActivePort({...options,profileId}),null);
  assert.deepEqual(calls.map(([path])=>path),['/api/env/start','/api/env/status','/api/env/close','/api/env/status']);
});

test('MoreLogin 账号文件邮箱与窗口绑定邮箱不一致时关闭本窗口，停止页面操作',async t=>{
  const calls = fixture(t);
  const result = await openAccount({...options,rechargeType:'morelogin',email:'wrong@example.invalid'},{
    getTargets(){assert.fail('邮箱不符时禁止接触网站页面');},
  },()=>{},new AbortController().signal);
  assert.match(result,/邮箱与导入行不一致/);
  assert.deepEqual(calls.map(([path])=>path),['/api/env/start','/api/env/detail','/api/env/close']);
});
