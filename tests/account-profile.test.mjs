import test from 'node:test';
import assert from 'node:assert/strict';
import {profileStep} from '../src/automation/account-profile.mjs';

test('只输入一次英文名，年龄输入过程中不提交，年龄框仍聚焦也只提交一次',async()=>{
  const step=profileStep(),actions=[];
  const state={empty:true,namePoint:{x:5,y:10},submit:{x:5,y:80}};
  const browser={
    evaluate:async()=>({...state}),
    mouseClick:async(_,point)=>{actions.push(point.y);state.focused=true;},
    typeWithKeyboard:async(_,value)=>{assert.match(value,/^[A-Z][a-z]+$/);actions.push('name');state.matched=true;state.empty=false;},
    dispatchKey:async(_,key)=>{actions.push(key);state.ageFocused=true;},
  };
  const run=()=>step({command:async name=>assert.equal(name,'Emulation.setFocusEmulationEnabled')},{browser,pause:async()=>{},signal:new AbortController().signal});
  await run();await run();
  assert.deepEqual(actions,[10,'name','Tab']);
  assert.equal(state.ageFocused,true);
  state.edited=1;
  state.ready=true;
  await run();await run();
  assert.deepEqual(actions,[10,'name','Tab',80]);
});

test('已有手填内容或表单缺失时不覆盖不提交',async()=>{
  for (const state of [null,{empty:false,namePoint:{x:5,y:10}}]) {
    const msg=await profileStep()({},{browser:{evaluate:async()=>state},signal:new AbortController().signal});
    assert.match(msg,/实际年龄/);
  }
});

test('只接受人工输入，两位年龄稳定 1.2 秒后再核对，改动和无效值不提交',async()=>{
  const {runInNewContext}=await import('node:vm');
  const step=profileStep(),signal=new AbortController().signal;
  let now=0,listener,clicks=0;
  const node=(top)=>({value:'',validity:{valid:true},getClientRects:()=>[{}],
    getAttribute:()=>null,getBoundingClientRect:()=>({left:0,top,width:40,height:20}),contains(n){return n===this;}});
  const name=node(20),age=node(60),button=node(100);
  age.addEventListener=(type,fn)=>{assert.equal(type,'input');listener=fn;};
  Object.assign(button,{type:'submit',innerText:'Continue'});
  name.form=age.form={elements:[name,age,button]};
  const document={visibilityState:'visible',elementFromPoint:(_,y)=>y===30?name:button,
    querySelectorAll:q=>q.startsWith('h1')?[{...node(0),innerText:'How old are you?'}]:[q.includes('number')?age:name]};
  const context={document,location:new URL('https://auth.openai.com/'),performance:{now:()=>now},
    innerWidth:800,innerHeight:600,getComputedStyle:()=>({visibility:'visible'})};
  const browser={evaluate:async(_,expr)=>runInNewContext(expr,context),
    mouseClick:async(_,p)=>{if(p.y===30)document.activeElement=name;else clicks++;},
    typeWithKeyboard:async(_,v)=>{name.value=v;},dispatchKey:async()=>{document.activeElement=age;}};
  const run=(pause=async()=>{})=>step({command:async()=>{}},{browser,signal,pause});
  await run();
  age.value='27';listener({isTrusted:false});now+=2000;await run();
  age.value='2';listener({isTrusted:true});now+=3000;await run();
  age.value='27';listener({isTrusted:true});now+=1199;await run();
  now++;age.validity.valid=false;await run();
  age.validity.valid=true;
  await run(async()=>{age.value='28';listener({isTrusted:true});});
  assert.equal(clicks,0);
  now+=1200;await run();await run();
  assert.equal(document.activeElement,age);
  assert.equal(clicks,1);
});
