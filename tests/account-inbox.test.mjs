import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {inspectEmailStep,submitAccountEmail,monitorAccount} from '../src/automation/account.mjs';

test('首页收件箱弹窗与独立验证页均只定位同一邮箱的唯一密码入口',()=>{
  const email='one@example.invalid';
  const node=innerText=>({innerText,getClientRects:()=>[{}],getAttribute:()=>null,
    getBoundingClientRect:()=>({left:100,top:400,width:200,height:40}),contains(n){return n===this;}});
  const choice=node('Continue with password');
  const read=({address=email,auth=false,count=1,duplicate=false,covered=false}={})=>{
    const dialog={...node('Check your inbox\nEnter the verification code we just sent to\n'+address),
      querySelectorAll(selector){
        if(selector.startsWith('h1'))return [node('Check your inbox')];
        if(selector.startsWith('button'))return [node('Continue'),node('Resend code'),choice,...(duplicate?[choice]:[])];
        return [];
      }};
    const document={visibilityState:'visible',body:auth?dialog:node(email),elementFromPoint:()=>covered?null:choice,
      querySelectorAll(selector){
        if(selector.startsWith('dialog'))return Array(count).fill(dialog);
        return auth?dialog.querySelectorAll(selector):[];
      }};
    return runInNewContext('('+inspectEmailStep+')("one@example.invalid")',{document,location:new URL(auth?'https://auth.openai.com/email-verification':'https://chatgpt.com/'),
      getComputedStyle:()=>({visibility:'visible'}),innerWidth:900,innerHeight:600});
  };
  for(const auth of [true,false])assert.equal(read({auth}).passwordChoice.y,420);
  assert.equal(read({address:'other@example.invalid'}).otherAccount,true);
  for(const options of [{address:''},{address:'other@example.invalid'},{count:2},{duplicate:true},{covered:true}])
    assert.ok(!read(options).passwordChoice);
});

const inbox = inboxPage=>({inbox:true,inboxPage,passwordChoice:{x:150,y:400}});
test('首页弹窗跳到第二个收件箱，两次独立定位，同一页反复渲染不连点',async()=>{
  const pages=[inbox('home'),inbox('home'),inbox('home'),{},inbox('home'),inbox('home'),
    inbox('auth'),inbox('auth'),inbox('auth'),{passwordReady:true}];
  const clicks=[];
  let index=0;
  const result=await submitAccountEmail({},{
    email:'one@example.invalid',signal:new AbortController().signal,report(){},
    browser:{evaluate:async()=>pages[index++],mouseClick:async()=>clicks.push(index)},
    pause:async ms=>assert.equal(ms,3000),
  });
  assert.equal(result,'');
  assert.deepEqual(clicks,[3,8]);
});

test('等待头像时再次出现收件箱可切换密码，按钮缺失不误点，第三次不循环',async()=>{
  const pages=[inbox('auth'),inbox('auth'),{passwordReady:true},{inbox:true},inbox('auth'),
    inbox('auth'),inbox('auth'),inbox('third'),inbox('third')];
  let index=0;
  const clicks=[];
  const result=await monitorAccount({},{
    email:'one@example.invalid',manual:true,signal:new AbortController().signal,report(){},
    browser:{
      evaluate:async(_,expr)=>expr.includes('function inspectEmailStep')?pages[index]:index===pages.length,
      mouseClick:async()=>clicks.push(index),readAdsPowerLoginState:async()=>{},
    },
    pause:async ms=>{assert.equal(ms,1000);index++;},
  });
  assert.equal(result,'');
  assert.deepEqual(clicks,[1,5]);
});
