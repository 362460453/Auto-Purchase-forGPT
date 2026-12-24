import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {validateMailAccess,isOpenAiCodeMail,eligibleMailCode,verifyEmailChallenge,inspectMailbox,inspectEmailChallenge,createEmailVerificationDriver} from '../src/automation/email-verification.mjs';

const row={email:'first@example.invalid',mailAccess:'first@example.invalid----fixture-token'};
const email={id:'new',sender:'ChatGPT <noreply@tm.openai.com>',subject:'Your temporary ChatGPT login code',receivedAt:120000,body:'Enter this code: 012345.\n012345'};
test('邮箱读取字符串首账号必须对应当前行，兼容末尾恢复邮箱，错误不回显凭据',()=>{
  assert.equal(validateMailAccess(row).value,row.mailAccess);
  const full=row.mailAccess+'----recovery@example.invalid';
  assert.equal(validateMailAccess({...row,mailAccess:full}).value,full);
  assert.equal(validateMailAccess({...row,mailAccess:'账号: first@example.invalid | client_id: fixture | refresh_token: fixture'}).email,row.email);
  for(const mailAccess of ['', 'other@example.invalid----fixture-token','first@example.invalid second@example.invalid----fixture-token']){
    assert.throws(()=>validateMailAccess({...row,mailAccess}),error=>!error.message.includes('fixture-token'));
  }
});
test('只接收本次新增、时间有效且来自 OpenAI 的唯一验证码；拒绝旧信、伪造域、错主题和歧义',()=>{
  assert.equal(eligibleMailCode(email,130000,140000,new Set()),'012345');
  for(const change of [{sender:'OpenAI <a@openai.com.evil.invalid>'},{sender:'OpenAI <a@evil.invalid>'},{subject:'Writing help, whenever you need it'},
    {receivedAt:60000},{receivedAt:null},{receivedAt:180000},{body:'123456 654321'}]){
    assert.equal(eligibleMailCode({...email,...change},130000,140000,new Set()),'');
  }
  assert.equal(eligibleMailCode(email,130000,140000,new Set(['new'])),'');
  assert.equal(isOpenAiCodeMail({...email,subject:'Your multi-factor authentication settings have been changed'}),false);
});

function fixture({wrongAccount=false,noNewMail=false,rejected=false,initialMail=false,blockedTop=false}={}){
  let now=130000,resent=initialMail,submitted=false,selected='',inputLength=0,closed=0;
  let refreshed=false;
  const events=[],typed=[],clicks=[];
  const driver={isActive:()=>now<730000,now:()=>now,sleep:async ms=>{now+=ms;},onStep:m=>events.push(m),
    open:async()=>{},close:async()=>{closed++;},activate:async()=>{},scroll:async()=>{},
    auth:async(expected,action)=>{assert.equal(expected,row.email);return{stage:submitted&&!rejected?'unavailable':'email',accountPresent:true,accountMatches:!wrongAccount,invalid:submitted&&rejected,inputLength,point:{x:10,y:10,action},viewport:{width:100,height:100}};},
    mail:async(expected,action,id)=>{assert.equal(expected,row.email);return{stage:'loaded',accountMatches:true,provider:'outlook',providerIndex:3,
      items:[...(blockedTop&&!refreshed?[{...email,id:'other',subject:'Unrelated message'}]:[]),...(resent&&!noNewMail?[email]:[]),{...email,id:'old'}],
      point:{x:10,y:10,action,id},viewport:{width:100,height:100},detail:action==='detail'?{...email,id:selected,receivedAt:selected==='old'?60000:email.receivedAt,plain:true}:undefined};},
    click:async(side,point)=>{clicks.push([side,point.action,point.id]);if(point.action==='refresh')refreshed=true;if(point.action==='resend')resent=true;if(point.action==='submit')submitted=true;if(point.action==='open')selected=point.id;},
    type:async(side,value)=>{typed.push([side,value]);if(side==='auth')inputLength=value.length;},
    authenticator:async()=>({stage:submitted&&!rejected?'setup':'verification_required'}),
  };
  return{driver,events,typed,clicks,closed:()=>closed,time:()=>now};
}
test('先获取邮件基线再重发，当前行验证码提交一次，确认回到设置后关闭自建邮箱标签',async()=>{
  const f=fixture();await verifyEmailChallenge(f.driver,row);
  assert.deepEqual(f.typed,[['mail',row.mailAccess],['auth','012345']]);
  assert.equal(f.clicks.filter(([,action])=>action==='resend').length,1);
  assert.equal(f.clicks.filter(([,action])=>action==='submit').length,1);
  assert.ok(f.clicks.findIndex(([,a])=>a==='refresh')<f.clicks.findIndex(([,a])=>a==='resend'));
  assert.equal(f.closed(),1);
  assert.ok(!JSON.stringify(f.events).includes('fixture-token'));assert.ok(!JSON.stringify(f.events).includes('012345'));
});
test('邮箱账号不匹配立即停止；没有新邮件等完整行预算，绝不使用旧验证码',async()=>{
  for(const options of [{wrongAccount:true},{noNewMail:true},{rejected:true}]){
    const f=fixture(options);await assert.rejects(verifyEmailChallenge(f.driver,row));assert.equal(f.closed(),1);
    if(options.noNewMail){assert.ok(f.time()>=730000);assert.equal(f.typed.filter(([side])=>side==='auth').length,0);}
    if(options.wrongAccount)assert.equal(f.typed.length,0);
    assert.ok(f.clicks.filter(([,action])=>action==='submit').length<=1);
  }
});

test('本次任务已触发发信时，从邮件列表选新的验证码，不强制重发',async()=>{
  const f=fixture({initialMail:true});
  await verifyEmailChallenge(f.driver,row,130000);
  assert.deepEqual(f.typed,[['mail',row.mailAccess],['auth','012345']]);
  assert.ok(f.clicks.every(([,action])=>action!=='resend'));
  assert.deepEqual(f.clicks.filter(([,action])=>action==='open'),[['mail','open','new']]);
});

test('首条不是验证码邮件时先刷新，只打开刷新后排在第一位的验证码邮件',async()=>{
  const f=fixture({initialMail:true,blockedTop:true});
  await verifyEmailChallenge(f.driver,row,130000);
  assert.deepEqual(f.clicks.filter(([,action])=>['open','refresh'].includes(action)),
    [['mail','refresh',undefined],['mail','open','new']]);
});

test('邮件详情按 Profile 时区解析分钟时间，只在详情读取中返回正文',()=>{
  const node=(text='',extra={})=>({textContent:text,innerText:text,getBoundingClientRect:()=>({left:0,top:0,width:100,height:30}),...extra});
  const elements={'#mailAccountTitle':node(row.email),'#mailFetchHint':node('Microsoft Outlook (OAuth) · 已一次性加载 1 封邮件 · 只读（不改变原邮箱）'),
    '#refreshMailButton':node(),'#mailTime':node('2026/12/1 15:05'),'#mailSender':node(email.sender),'#mailViewerTitle':node(email.subject),'#mailBody':node(email.body),
    '#plainModeButton':node('',{classList:{contains:()=>true}}),'#pasteInput':node(),'#providerSelect':{value:'outlook',options:[{value:'outlook'}]}};
  const dom={location:{origin:'https://mail2.ap1x.xyz'},innerWidth:1200,innerHeight:800,getComputedStyle:()=>({visibility:'visible'}),
    document:{querySelector:s=>elements[s],querySelectorAll:()=>[]},email:row.email};
  const read=action=>vm.runInNewContext(`(${inspectMailbox.toString()})(email,${JSON.stringify(action)})`,dom);
  assert.equal(read('state').detail,undefined);assert.equal(read('state').accountMatches,true);
  assert.equal(read('detail').detail.receivedAt,new Date(2026,11,1,15,5).getTime());
  elements['#mailTime']=node('12/1/26 3:05 PM');assert.equal(read('detail').detail.receivedAt,null);
  elements['#mailAccountTitle']=node('选择账号');assert.equal(read('input').accountMismatch,false);
  elements['#mailAccountTitle']=node('other@example.invalid');assert.equal(read('input').accountMismatch,true);
});
test('非官方验证页不读取或提交验证码',()=>{
  const state=vm.runInNewContext(`(${inspectEmailChallenge.toString()})('first@example.invalid')`,{location:{origin:'https://example.invalid',pathname:'/email-verification'}});
  assert.equal(state.stage,'unavailable');
});
test('邮箱新标签在原 Profile 的 browserContext 内，结束只关闭自建标签',async()=>{
  const calls=[];let disconnected=0;
  const page={command:async(method,args)=>{calls.push({method,args});if(method==='Target.getTargetInfo')return{targetInfo:{targetId:'auth-target',browserContextId:'context-a'}};if(method==='Target.createTarget')return{targetId:'mail-target'};}};
  const mailPage={command:async(method,args)=>calls.push({method,args}),close:()=>{disconnected++;}};
  const driver=createEmailVerificationDriver({page,debugPort:1,isActive:()=>true,getTargets:async()=>[{id:'another',webSocketDebuggerUrl:'wrong'},{id:'mail-target',webSocketDebuggerUrl:'correct'}],
    connectCdp:async url=>{assert.equal(url,'correct');return mailPage;}});
  await driver.open();await driver.activate('auth');await driver.close();
  assert.deepEqual(calls.find(c=>c.method==='Target.createTarget').args,{url:'about:blank',background:true,browserContextId:'context-a'});
  assert.deepEqual(calls.filter(c=>c.method==='Target.closeTarget').map(c=>c.args.targetId),['mail-target']);
  assert.equal(calls.some(c=>c.method==='Target.activateTarget'||c.method==='Page.bringToFront'),false);
  assert.equal(disconnected,1);
});
