import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFile} from 'node:fs/promises';
import {readAccountFile,parseAccountIds,runAccountQueue} from '../public/account.js';
import {accountConfig,accountTarget,monitorAccount,openAccount,handleAccount,submitAccountEmail,waitForAccountClose,findAccountRows} from '../src/automation/account.mjs';
import {accountBrowser} from '../src/automation/gpt-upgrade.mjs';

const header = 'adsid,邮箱,gpt密码,gpt2fa,快速接码';
const csvFile = text=>new File([text],'账号.csv');

test('粘贴 Excel 单列编号，保留断号和顺序，拒绝重复和非数字行',()=>{
  assert.deepEqual(parseAccountIds('adsid\r\n16012\r\n\r\n15318\r\n  27001 \r\n'),['16012','15318','27001']);
  assert.throws(()=>parseAccountIds('3\n3'),/第 2 行.*重复/);
  assert.throws(()=>parseAccountIds('15000-15003'),/单个数字编号/);
  assert.throws(()=>parseAccountIds('15000\tother'),/单个数字编号/);
  assert.throws(()=>parseAccountIds(Array.from({length:101},(_,i)=>i+1).join('\n')),/100 个编号/);
});

test('按编号批量查询，仅带回匹配行邮箱并保持粘贴顺序',async t=>{
  const serials=['31','18','22','90','17'];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'http://127.0.0.1:50325/api/v2/browser-profile/list');
    assert.equal(options.redirect,'error');
    assert.deepEqual(JSON.parse(options.body),{profile_no:serials,page:1,limit:5});
    return Response.json({code:0,data:{list:[
      {profile_no:'18',username:'second@example.invalid',password:'private-example',fakey:'private-example'},
      {profile_no:31,username:' first@example.invalid '},
      {profile_no:'999',username:'unrequested@example.invalid'},
      {profile_no:'22',username:'nonemail'},
      {profile_no:'17',username:'fourth@example.invalid'},
      {profile_no:'17',username:'duplicated@example.invalid'},
    ]}});
  });
  const list=await findAccountRows(serials,{apiBase:'http://127.0.0.1:50325'},new AbortController().signal);
  assert.deepEqual(list.map(row=>row.serial),serials);
  assert.deepEqual(list.slice(0,2),[
    {serial:'31',email:'first@example.invalid'},
    {serial:'18',email:'second@example.invalid'},
  ]);
  assert.match(list[2].lookupError,/没有可用邮箱/);
  assert.match(list[3].lookupError,/未找到/);
  assert.match(list[4].lookupError,/多个同编号/);
});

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
  const universal = await readFile(new URL('../gpt-upgrade-template.csv',import.meta.url),'utf8');
  for (const type of ['ads','morelogin']) {
    assert.deepEqual(await readAccountFile(csvFile(universal),undefined,type),[
      {serial:'10001',email:'name@example.com',hasPassword:false,hasTwoFactor:false,hasQuickCode:false},
    ]);
  }
});

test('既有五列 Excel 账号文件按工作表顺序导入',async()=>{
  const workbook = new globalThis.ExcelJS.Workbook();
  const first = workbook.addWorksheet('账号');
  first.addRow(header.split(','));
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

test('登录按钮稳定才点一次，未见头像时保留验证和过期提示',async()=>{
  const history=[], clicks=[];
  const steps=['not_signed_in','not_signed_in','not_signed_in','not_signed_in','check_verification','session_expired','navigation'];
  const browser={
    async readAdsPowerLoginState(page,check) {
      assert.equal(check,true);
      const step = steps.shift();
      assert.ok(step);
      if (step === 'navigation') throw new Error('Execution context was destroyed');
      throw Object.assign(new Error('ignored'),{code:step});
    },
    async evaluate(_,expr){return expr.includes('function inspectEntry') ? {point:{x:steps.length===6?50:80,y:25}} : !steps.length;},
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

test('并行打开不同编号时拒绝共用调试端口，结束后可再次使用该端口',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({code:0,data:{status:'Active',debug_port:'12345'}}));
  const pending = Promise.withResolvers();
  const taken = Promise.withResolvers();
  let connections=0;
  const browser = {
    async getTargets() {
      taken.resolve();
      await pending.promise;
      return [{id:'own',type:'page',url:'https://chatgpt.com/',webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/own'}];
    },
    async connectCdp(){
      connections++;
      throw new Error('测试在连接时结束');
    },
  };
  const signal=new AbortController().signal;
  const run=serialNumber=>openAccount(accountConfig({serialNumber}),browser,()=>{},signal);
  const first=run('1');
  await taken.promise;
  assert.match(await run('2'),/调试端口已被其他账号任务占用/);
  assert.equal(connections,0);
  pending.resolve();
  await first;
  await run('2');
  assert.equal(connections,2);
});

test('邮箱匹配才提交，每三秒检查跳转，密码选项出现后只点一次并停在密码框',async()=>{
  const entry={x:50,y:700}, field={x:400,y:490}, submit={x:400,y:560}, passwordChoice={x:400,y:680};
  const email='one@example.invalid', actions=[];
  let attempts=0, elapsed=0, emailSubmittedAt=0, passwordClickedAt=0;
  let phase='home', focused=false, value='';
  const browser = {
    async evaluate(_,expression) {
      if (expression.includes('function inspectEntry')) {
        assert.match(expression,/\)\(true\)$/);
        return {point:entry};
      }
      if (phase === 'home' || phase === 'transition') return {};
      if (phase === 'inbox') return {next:true,inbox:true,passwordChoice};
      if (phase === 'password') return {next:true,passwordReady:true,passwordEmailMatches:true};
      return {field,submit,focused,empty:!value,matched:value===email,missingDot:value==='one@exampleinvalid'};
    },
    async mouseClick(_,point) {
      actions.push(point);
      if (point === entry) phase='form';
      if (point === field) focused=true;
      if (point === submit) { assert.equal(value,email); phase='transition'; emailSubmittedAt=elapsed; }
      if (point === passwordChoice) { assert.equal(phase,'inbox'); passwordClickedAt=elapsed; }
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
  assert.equal(await submitAccountEmail({}, {email,signal,browser,report(){},pause:async(ms)=>{
    assert.equal(ms,emailSubmittedAt ? 3000 : 1000);
    elapsed+=ms;
    assert.ok(elapsed < 20000);
    if (phase === 'transition' && elapsed-emailSubmittedAt >= 5000) phase='inbox';
    if (passwordClickedAt && elapsed-passwordClickedAt >= 2000) phase='password';
  }}),'');
  assert.equal(passwordClickedAt-emailSubmittedAt,9000);
  assert.deepEqual(actions,[entry,field,'输入邮箱',field,'清空邮箱','输入邮箱',submit,passwordChoice]);
});

test('慢网络超过 30 秒后才显示按钮，每三秒检查并在坐标稳定后只点一次',async()=>{
  let elapsed=0, clicks=0;
  const result=await submitAccountEmail({}, {
    email:'one@example.invalid',signal:new AbortController().signal,report(){},
    browser:{
      async evaluate(){
        if (elapsed>=51000) return {passwordReady:true,passwordEmailMatches:true};
        return {next:true,inbox:true,passwordChoice:elapsed>=45000?{x:10,y:20}:null};
      },
      async mouseClick(){assert.equal(elapsed,48000);clicks++;},
    },
    pause:async ms=>{assert.equal(ms,3000); elapsed+=ms;assert.ok(elapsed<=51000);},
  });
  assert.equal(result,'');
  assert.equal(clicks,1);
});

test('已有密码页只有在邮箱匹配时才能开始监测登录头像',async()=>{
  const check=passwordEmailMatches=>submitAccountEmail({}, {
    email:'one@example.invalid',signal:new AbortController().signal,report(){},
    browser:{async evaluate(){return {next:true,passwordReady:true,passwordEmailMatches};}},
  });
  assert.equal(await check(true),'');
  assert.match(await check(false),/无法确认密码页的邮箱/);
});

test('账号密码页有设置密码时自动输入并点下一步，不把密码写入步骤文案',async()=>{
  const field={x:400,y:500}, submit={x:400,y:560};
  const password='fixture-password';
  const actions=[], messages=[];
  let value='', focused=false, clickedSubmit=false;
  assert.equal(await submitAccountEmail({}, {
    email:'one@example.invalid',verificationPassword:password,
    signal:new AbortController().signal,
    report:(_,message)=>messages.push(message),
    browser:{
      async evaluate(){
        if (clickedSubmit) return {avatar:true};
        return {
          next:true,passwordReady:true,passwordEmailMatches:true,
          passwordField:field,passwordSubmit:submit,passwordEmpty:!value,
          passwordFocused:focused,passwordMatched:value===password,passwordInvalid:false,
        };
      },
      async mouseClick(_,point){
        actions.push(point===field?'field':'submit');
        if (point===field) focused=true;
        if (point===submit) clickedSubmit=true;
      },
      async clearFocusedField(){assert.fail('空密码框不应先清空');},
      async typeWithKeyboard(_,typed){
        assert.equal(focused,true);
        assert.equal(typed,password);
        value=typed;
        actions.push('type');
      },
      async dispatchKey(_,key){assert.equal(key,'Tab'); focused=false;},
    },
    pause:async()=>{},
  }),'');
  assert.deepEqual(actions,['field','type','submit']);
  assert.ok(messages.some(message=>/身份验证密码/.test(message)));
  assert.ok(messages.some(message=>/下一步/.test(message)));
  assert.ok(!JSON.stringify(messages).includes(password));
});

test('只按当前编号的非运行状态完成，接口失败和窗口更换都不会算作完成',async t=>{
  const responses = [
    {code:0,data:{status:'Active',debug_port:'23456'}},
    {code:-1},
    {code:0,data:{status:'Inactive'}},
    {code:0,data:{status:'Active',debug_port:'23457'}},
  ];
  t.mock.method(globalThis,'fetch',async url=>{
    assert.match(url,/\/active\?serial_number=77$/);
    return Response.json(responses.shift());
  });
  const states=[];
  const options={...accountConfig({serialNumber:'77'}),signal:new AbortController().signal};
  const check=()=>waitForAccountClose(options,'23456',(...args)=>states.push(args),async ms=>assert.equal(ms,3000));
  assert.equal(await check(),'');
  assert.deepEqual(states.map(([status])=>status),['manual','manual']);
  assert.match(states[1][1],/正在重试/);
  assert.match(await check(),/已切换窗口/);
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

test('只提交一批编号和邮箱，乱序回传和断流不覆盖已完成行',async t=>{
  const rows=['77','99'].map(serial=>({serial,email:serial+'@example.invalid',hasPassword:true,update(status){this.status=status;}}));
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'/api/accounts/open');
    assert.deepEqual(JSON.parse(options.body),{rows:rows.map(r=>({serialNumber:r.serial,email:r.email})),concurrency:2,apiBase:'http://localhost'});
    return new Response([{index:1,status:'completed'},{index:0,status:'manual'}].map(x=>JSON.stringify(x)+'\n').join(''));
  });
  await runAccountQueue(rows,2,{apiBase:'http://localhost',extra:'ignore'},new AbortController().signal);
  assert.deepEqual(rows.map(r=>r.status),['failed','completed']);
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

test('本地队列支持 1、6、10 个窗口，关一个补一个，断流停止领取并释放编号',async()=>{
  for(const concurrency of [1,6,10]){
    const busyProfiles=new Set(), events=[], releases=[];
    const rows=Array.from({length:13},(_,i)=>({serialNumber:String(100+i),email:i+'@example.invalid'}));
    const response=Object.assign(new EventEmitter(),{writeHead(){},write(line){events.push(JSON.parse(line));},end(){}});
    const browser={runWithTaskBudget:async(_work,_active,_deadline,signal)=>{
      const pending=Promise.withResolvers();
      releases.push(pending.resolve);
      signal.addEventListener('abort',()=>pending.resolve(''),{once:true});
      return pending.promise;
    }};
    const args={request:{headers:{'content-type':'application/json'}},response,browser,busyProfiles,
      parseBody:async()=>({rows,concurrency}),send:(_,code)=>code};
    const run=handleAccount(args);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(releases.length,concurrency);
    assert.equal(await handleAccount(args),409);
    releases[concurrency-1]('');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(releases.length,concurrency+1);
    assert.deepEqual(events.filter(e=>e.status==='opening').map(e=>e.index),Array.from({length:concurrency+1},(_,i)=>i));
    assert.equal(events.find(e=>e.status==='completed').index,concurrency-1);
    response.emit('close');
    await run;
    assert.equal(releases.length,concurrency+1);
    assert.equal(busyProfiles.size,0);
  }
});

test('本地账号批次拒绝非法并发数和重复编号',async()=>{
  const row={serialNumber:'99',email:'one@example.invalid'};
  for(const input of [{rows:[row,row],concurrency:1},...[0,1.5,11,'6'].map(concurrency=>({rows:[row],concurrency}))]){
    assert.equal(await handleAccount({request:{headers:{'content-type':'application/json'}},response:{},
      parseBody:async()=>input,send:(_,code)=>code,busyProfiles:new Set()}),400);
  }
});

test('页面断开后保留编号和并发位，只有窗口关闭才结束响应',async t=>{
  let checks=0;
  const busyProfiles=new Set(), events=[];
  const response=Object.assign(new EventEmitter(),{writeHead(){},write(line){events.push(JSON.parse(line));},end(){}});
  t.mock.method(globalThis,'fetch',async()=>{
    checks++;
    return Response.json({code:0,data:{status:checks<3?'Active':'Inactive',debug_port:'1234'}});
  });
  const browser={runWithTaskBudget:fn=>fn(),getTargets:async()=>{throw Error('连接断开');}};
  const running=handleAccount({request:{headers:{'content-type':'application/json'}},response,browser,busyProfiles,
    parseBody:async()=>({serialNumber:'99',email:'one@example.invalid'})});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(events.at(-1).status,'manual');
  assert.equal(busyProfiles.has('ads:99'),true);
  await running;
  assert.equal(checks,3);
  assert.equal(busyProfiles.size,0);
});

test('从本行继续沿用并发数和原行顺序，跳过已完成行，执行中锁定按钮',async t=>{
  const table=[], controls=new Map();
  const get=id=>{
    if (!controls.has(id)) controls.set(id,{});
    return controls.get(id);
  };
  Object.assign(get('account-rows'),{
    replaceChildren(){table.length=0;},
    closest:()=>({classList:{toggle(){}}}),
    insertRow(){
      const cells=[];
      table.push(cells);
      return {insertCell(){
        const cell={dataset:{},append(...buttons){this.buttons=buttons;}};
        cells.push(cell);
        return cell;
      }};
    },
  });
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  t.after(()=>{if(previous) Object.defineProperty(globalThis,'document',previous);else delete globalThis.document;});
  globalThis.document={getElementById:get,createElement:()=>({})};
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    const {rows,concurrency}=JSON.parse(options.body);
    opened.push([concurrency,rows.map(r=>[r.serialNumber,r.email])]);
    return new Response(rows.map((_,index)=>JSON.stringify({index,status:'completed',message:'已关闭'})+'\n').join(''));
  });
  const opened=[];
  const settings=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null}});
  t.after(()=>{if(settings)Object.defineProperty(globalThis,'localStorage',settings);else delete globalThis.localStorage;});
  await import('../public/account.js?continue-test');
  const file=csvFile([header,...[71,88,31,15,46].map(id=>id+','+id+'@example.invalid,,,')].join('\n'));
  await get('account-file').onchange({target:{files:[file]}});
  get('account-concurrency').valueAsNumber=2;
  const buttons=table.map(cells=>cells[8].buttons);
  await buttons[2][0].onclick();
  opened.length=0;
  assert.equal(buttons[1][1].textContent,'从本行继续');
  const running=buttons[1][1].onclick();
  assert.ok(buttons.every(pair=>pair.every(button=>button.disabled)));
  assert.equal(opened.length,1);
  await running;
  assert.deepEqual(opened,[[2,['88','15','46'].map(id=>[id,id+'@example.invalid'])]]);
  assert.equal(buttons[0][1].disabled,false);
  assert.ok(buttons.slice(1).every(pair=>pair[1].disabled));
});

test('人工验证后第一次出现头像就通过，不再读取其他状态或等待',async()=>{
  const browser={async evaluate(){return true;}};
  assert.equal(await monitorAccount({}, {browser,signal:new AbortController().signal,manual:true,
    report:assert.fail,pause:assert.fail}),'');
});

test('人工验证后只关闭本行窗口并等到停用才完成，提前关窗和换端口均未通过',async t=>{
  for (const mode of ['early','changed','success']) {
    const events=[],stops=[];
    let reads=0,checks=0,closed=false;
    const response=Object.assign(new EventEmitter(),{writeHead(){},write(line){
      const event=JSON.parse(line);
      events.push(event);
      if(event.status==='completed') assert.ok(closed);
    },end(){}});
    const fetchMock=t.mock.method(globalThis,'fetch',async url=>{
      assert.match(url,/serial_number=99$/);
      if(url.includes('/stop?')){
        stops.push(reads);
        return Response.json({code:0});
      }
      checks++;
      if(mode==='early' && checks>2 || mode==='changed' && checks>3 || stops.length) closed=true;
      return Response.json({code:0,data:{status:closed?'Inactive':'Active',
        debug_port:mode==='changed' && checks===3?'6789':'1234'}});
    });
    const browser={runWithTaskBudget:fn=>fn(),
      getTargets:async()=>[{type:'page',id:'own',url:'https://chatgpt.com/',webSocketDebuggerUrl:'ws://127.0.0.1:1234/devtools/page/own'}],
      connectCdp:async()=>({command(){},close(){}}),
      evaluate:async(_,expr)=>{
        if (expr.includes('function inspectEmailStep')) {
          if (mode!=='success') return {passwordReady:true,passwordEmailMatches:true};
          reads++;
          return {avatar:true};
        }
        if (mode==='early') throw Error('disconnected');
        reads++;
        return true;
      },
      readAdsPowerLoginState:async()=>{
        if(mode==='early') throw Error('disconnected');
        reads++;
        return {origin:'https://chatgpt.com',path:'/',ready:true,home:true,profile:{point:{priority:2}}};
      }};
    await handleAccount({request:{headers:{'content-type':'application/json'}},response,browser,busyProfiles:new Set(),
      parseBody:async()=>({serialNumber:'99',email:'one@example.invalid'})});
    fetchMock.mock.restore();
    assert.deepEqual(stops,mode==='success'?[1]:[]);
    assert.equal(events.at(-1).status,mode==='success'?'completed':'failed');
    assert.ok(closed);
  }
});
