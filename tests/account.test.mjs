import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {buildAccountTemplate,readAccountFile,checkWindow} from '../public/account.js';
import {accountConfig,accountTarget,monitorAccount,openAccount,handleAccount,submitAccountEmail} from '../src/automation/account.mjs';
import {accountBrowser} from '../src/automation/gpt-upgrade.mjs';

const header = 'adsid,邮箱,gpt密码,gpt2fa,快速接码';
const csvFile = text=>new File([text],'账号.csv');

test('账号文件保留非连续编号和原行序，密码、双重验证和接码只保留填写状态',async()=>{
  const file = csvFile('\uFEFF' + header + '\r\n13,a@example.invalid,"示例,值",,示例\r\n8,b@example.invalid,,示例,');
  assert.deepEqual(await readAccountFile(file),[
    {serial:'13',email:'a@example.invalid',hasPassword:true,hasTwoFactor:false,hasQuickCode:true},
    {serial:'8',email:'b@example.invalid',hasPassword:false,hasTwoFactor:true,hasQuickCode:false},
  ]);
  for (const [data,message] of [
    ['1-2,a@example.invalid,,,',/单个有效编号/],
    ['8,a@example.invalid,,,\n8,b@example.invalid,,,',/第 3 行的 adsid 重复/],
    ['8,,,,',/邮箱格式有误/],
    [Array.from({length:101},(_,i)=>`${i+1},a@example.invalid,,,`).join('\n'),/100 个窗口/],
  ]) await assert.rejects(readAccountFile(csvFile(header+'\n'+data)),message);
  await assert.rejects(readAccountFile(csvFile('adsPowerSerialNumber\n2')), /表头不匹配/);
});

test('下载的 Excel 账号模板可直接填表并按工作表顺序导入',async()=>{
  const workbook = new globalThis.ExcelJS.Workbook();
  await workbook.xlsx.load(await buildAccountTemplate());
  const first = workbook.getWorksheet('账号');
  assert.equal(first.getRow(1).values.slice(1).join(','),header);
  assert.equal(workbook.getWorksheet('账号').getColumn(4).numFmt,'@');
  first.addRow([70,'one@example.invalid','示例']);
  const second = workbook.addWorksheet('另一页');
  second.addRow(header.split(','));
  second.addRow([12,'two@example.invalid','','','示例']);
  const file = async()=>new File([await workbook.xlsx.writeBuffer()],'账号.xlsx');
  assert.deepEqual((await readAccountFile(await file())).map(({serial,hasQuickCode})=>[serial,hasQuickCode]),[['70',false],['12',true]]);
  second.addRow([70,'three@example.invalid']);
  await assert.rejects(readAccountFile(await file()),/第 2 个工作表第 3 行的 adsid 重复/);
});

test('账号窗口只接受本机接口与单个编号，拒绝诱导域名、非页面及付款标签',()=>{
  assert.throws(()=>accountConfig({serialNumber:'1',apiBase:'http://localhost.example.com'}));
  assert.throws(()=>accountConfig({serialNumber:'1&x=2'}));
  const targets=['https://chatgpt.com.example.com/','https://chatgpt.com/checkout/x','https://chatgpt.com/#pricing','https://chatgpt.com/c/x','https://auth.openai.com/oauth/authorize'].map(url=>({type:'page',url}));
  targets.push({type:'iframe',url:'https://chatgpt.com/'});
  assert.equal(accountTarget(targets),undefined);
  const current = {type:'page',url:'https://auth.openai.com/log-in/password'};
  assert.equal(accountTarget([...targets,current]),current);
});

test('登录按钮稳定才点一次，验证提示、过期弹窗和导航重置连续成功计数',async()=>{
  const history=[], clicks=[];
  const steps=['not_signed_in','not_signed_in','not_signed_in','not_signed_in','check_verification','home','session_expired','home','navigation','home','home','home'];
  const browser={
    async readAdsPowerLoginState(page,check) {
      assert.equal(check,true);
      const step = steps.shift();
      assert.ok(step);
      if (step === 'home') return {origin:'https://chatgpt.com',ready:true,home:true};
      if (step === 'navigation') throw new Error('Execution context was destroyed');
      throw Object.assign(new Error('ignored'),{code:step});
    },
    async evaluate(){return {point:{x:steps.length===11?50:80,y:25}};},
    async mouseClick(page,point){clicks.push(point);},
  };
  const outcome=await monitorAccount({}, {browser,signal:new AbortController().signal,report:(_,message)=>history.push(message),pause:async ms=>assert.equal(ms,1000)});
  assert.equal(outcome,'');
  assert.equal(steps.length,0);
  assert.deepEqual(clicks,[{x:80,y:25}]);
  assert.ok(history.some(text=>text.includes('安全验证')));
  assert.ok(history.some(text=>text.includes('会话已过期')));
});

test('使用编号查询到的端口，禁止连接另一个窗口',async t=>{
  t.mock.method(globalThis,'fetch',async url=>{
    assert.match(url,/active\?serial_number=99$/);
    return Response.json({code:0,data:{status:'Active',debug_port:'1234'}});
  });
  let connected=false;
  const browser={
    getTargets:async port=>{
      assert.equal(port,'1234');
      return [{id:'one',type:'page',url:'https://chatgpt.com/',webSocketDebuggerUrl:'ws://127.0.0.1:4321/devtools/page/one'}];
    },
    connectCdp(){connected=true;},
  };
  assert.match(await openAccount(accountConfig({serialNumber:'99'}),browser,()=>{},new AbortController().signal),/不匹配/);
  assert.equal(connected,false);
});

test('单行测试点击左下角登录，邮箱漏点时重填一次，确认匹配才提交',async()=>{
  const entry={x:50,y:700}, field={x:400,y:490}, submit={x:400,y:560};
  const email='one@example.invalid', actions=[];
  let attempts=0;
  let phase='home', focused=false, value='';
  const browser = {
    async evaluate(_,expression) {
      if (expression.includes('function inspectEntry')) {
        assert.match(expression,/\)\(true\)$/);
        return {point:entry};
      }
      if (phase === 'home' || phase === 'transition') return {};
      if (phase === 'next') return {next:true};
      return {field,submit,focused,empty:!value,matched:value===email,missingDot:value==='one@exampleinvalid'};
    },
    async mouseClick(_,point) {
      actions.push(point);
      if (point === entry) phase='form';
      if (point === field) focused=true;
      if (point === submit) { assert.equal(value,email); phase='transition'; }
    },
    async typeAccountEmail(_,typed) {
      assert.equal(focused,true);
      value=++attempts === 1 ? typed.replace('.','') : typed;
      actions.push('输入邮箱');
    },
    async clearFocusedField() { assert.equal(focused,true); value=''; actions.push('清空邮箱'); },
    async dispatchKey(_,key) { assert.equal(key,'Tab'); focused=false; },
  };
  const signal = AbortSignal.timeout(3000);
  let waits=0;
  assert.equal(await submitAccountEmail({}, {email,signal,browser,report(){},pause:async()=>{
    assert.ok(++waits < 15);
    if (phase === 'transition') phase='next';
  }}),'');
  assert.deepEqual(actions,[entry,field,'输入邮箱',field,'清空邮箱','输入邮箱',submit]);
});

test('邮箱句点走 Period 虚拟键，仍逐字符输入原文',async()=>{
  const events=[];
  await accountBrowser.typeAccountEmail({async command(name,params) {
    assert.equal(name,'Input.dispatchKeyEvent');
    events.push(params);
  }},'a@b.c');
  assert.equal(events.filter(event=>event.type==='char').map(event=>event.text).join(''),'a@b.c');
  const period = events.filter(event=>event.key==='.');
  assert.deepEqual(period.map(event=>event.type),['rawKeyDown','char','keyUp']);
  assert.ok(period.every(event=>event.code==='Period' && event.windowsVirtualKeyCode===190));
});

test('账号页传输仅使用编号和本机设置，中途断流不会误报成功',async t=>{
  const messages=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'/api/accounts/open');
    assert.deepEqual(Object.keys(JSON.parse(options.body)),['serialNumber','apiBase']);
    return new Response('{"status":"waiting","message":"等待"}\n');
  });
  await assert.rejects(checkWindow('77',{apiBase:'http://localhost',extra:'ignore'},new AbortController().signal,s=>messages.push(s)),/中断/);
  assert.deepEqual(messages,['waiting']);
});

test('账号核对与充值续费按编号互斥，断开后释放当前行且不操作其他窗口',async()=>{
  const busyProfiles=new Set(['ads:9','ads:1']);
  const response=Object.assign(new EventEmitter(),{writeHead(){},write(){},end(){}});
  const args={request:{headers:{'content-type':'application/json'}},response,busyProfiles,
    parseBody:async()=>({serialNumber:'9'}),send:(_,status)=>status,browser:{runWithTaskBudget:async (_,active)=>{
      assert.equal(active(),true);
      assert.equal(busyProfiles.has('ads:9'),true);
      response.emit('close');
      assert.equal(active(),false);
    }}};
  assert.equal(await handleAccount(args),409);
  busyProfiles.delete('ads:9');
  await handleAccount(args);
  assert.deepEqual([...busyProfiles],['ads:1']);
});
