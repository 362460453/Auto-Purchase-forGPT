import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {monitorAccount,submitAccountEmail} from '../src/automation/account.mjs';

const confirmation = "You're all set\nContinue\nBy continuing, you agree to our Terms and have read our Privacy Policy.";

function fixture({path='/',text=confirmation,input=false,avatar=false}={}) {
  const button={innerText:'Continue',getClientRects:()=>[{}]};
  const profile={getAttribute:key=>key==='data-testid'?'profile-button':null,
    getBoundingClientRect:()=>({left:8,top:680,right:210,bottom:728,width:202,height:48}),contains:n=>n===profile};
  return {
    performance:{timeOrigin:1},location:new URL(path,'https://chatgpt.com'),innerWidth:1200,innerHeight:740,
    getComputedStyle:()=>({visibility:'visible'}),
    document:{readyState:'complete',visibilityState:'hidden',body:{innerText:text},elementFromPoint:()=>profile,
      querySelectorAll(selector){
        if (selector.startsWith('input')) return input?[button]:[];
        if (selector==='button,[role="button"]') return [button];
        return avatar?[profile]:[];
      }},
  };
}

test('账号确认页短暂出现只刷新一次，仍停留、加载中或其他页面头像不能判成功',async()=>{
  const pages=[fixture({input:true}),fixture({text:'Continue'}),fixture({path:'https://auth.openai.com/mfa'}),
    fixture({text:confirmation.replace("'","’")}),fixture(),fixture({text:''}),
    fixture({path:'/settings',text:'',avatar:true}),fixture({text:'',avatar:true})];
  let index=0;
  const commands=[],messages=[];
  const browser={evaluate:async(_,expr)=>runInNewContext(expr,pages[index]),readAdsPowerLoginState:async()=>{}};
  const page={command:async name=>commands.push([index,name])};
  const reason=await monitorAccount(page,{browser,manual:true,signal:new AbortController().signal,
    report:(_,message)=>messages.push(message),pause:async ms=>{assert.equal(ms,1000);assert.ok(++index<pages.length);}});
  assert.equal(reason,'');
  assert.equal(index,pages.length-1);
  assert.deepEqual(commands,[[3,'Page.reload']]);
  assert.ok(messages.some(message=>message.includes('尚未确认页面重新加载')));
});

test('打开时已停在确认页或从等待密码入口进入确认页，转交监测且不提前确认头像',async()=>{
  for (const inbox of [true,false]) {
    let first=inbox;
    const browser={evaluate:async(_,expr)=>{
      if (first) {first=false;return {inbox:true};}
      return runInNewContext(expr,fixture());
    }};
    assert.equal(await submitAccountEmail({}, {email:'demo@example.invalid',signal:new AbortController().signal,
      browser,report(){},pause:assert.fail,onAvatar:assert.fail}),'');
  }
});

test('刷新未生效或新文档仍是确认页，稳定五秒后只补刷一次，看到头像才成功',async t=>{
  let now=0;
  t.mock.method(Date,'now',()=>now);
  for (const reload of [false,true]) {
    now=0;
    const commands=[],messages=[];
    const page={command:async name=>commands.push([now,name])};
    const browser={evaluate:async(_,expr)=>{
      const context=now>=14000?fixture({text:'',avatar:true}):fixture();
      if (reload) context.performance.timeOrigin+=commands.length;
      return runInNewContext(expr,context);
    }};
    assert.equal(await monitorAccount(page,{browser,manual:true,signal:new AbortController().signal,
      report:(_,message)=>messages.push(message),pause:async ms=>{now+=ms;assert.ok(now<=14000);}}),'');
    assert.equal(now,14000);
    assert.deepEqual(commands,[[0,'Page.reload'],[reload?6000:5000,'Page.reload']]);
    assert.equal(messages.some(message=>message.includes('页面已重新加载')),reload);
    assert.ok(messages.some(message=>message.includes('请人工确认')));
  }
});

test('姓名年龄页只提示人工填写，离开后继续检查头像',async()=>{
  let done=false;
  const browser={evaluate:async(_,expr)=>done || runInNewContext(expr,{
    location:new URL('https://auth.openai.com/'),document:{querySelectorAll:()=>[{innerText:'How old are you?'}]},
  })};
  assert.equal(await monitorAccount({}, {browser,manual:true,signal:new AbortController().signal,
    report:(_,message)=>assert.match(message,/姓名和实际年龄/),pause:async()=>{done=true;}}),'');
});
