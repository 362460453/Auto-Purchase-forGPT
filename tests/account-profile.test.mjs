import test from 'node:test';
import assert from 'node:assert/strict';
import {profileStep} from '../src/automation/account-profile.mjs';

test('姓名确认后识别年龄框，只输入一次 22 到 40 的整数并提交一次',async()=>{
  const step=profileStep(()=>0),actions=[];
  const state={empty:true,ageEmpty:true,namePoint:{x:5,y:10},agePoint:{x:5,y:40},submit:{x:5,y:80}};
  const browser={
    evaluate:async()=>({...state}),
    mouseClick:async(_,point)=>{
      actions.push(point.y);
      state.focused=point.y===10;
      state.ageFocused=point.y===40;
    },
    typeWithKeyboard:async(_,value)=>{
      actions.push(value);
      if (/^[A-Z][a-z]+$/.test(value)) {
        state.matched=true;
        state.empty=false;
      } else {
        assert.equal(value,'22');
        state.ageMatched=true;
        state.ageEmpty=false;
        state.ready=true;
        state.edited=1;
      }
    },
    dispatchKey:async(_,key)=>actions.push(key),
  };
  const run=()=>step({command:async name=>assert.equal(name,'Emulation.setFocusEmulationEnabled')},{browser,pause:async()=>{},signal:new AbortController().signal});
  await run();await run();
  assert.deepEqual(actions,[10,'Alex','Tab',40,'22','Tab',80]);
  await run();
  assert.deepEqual(actions,[10,'Alex','Tab',40,'22','Tab',80]);
});

test('已有手填内容或表单缺失时不覆盖不提交',async()=>{
  for (const state of [null,{empty:false,namePoint:{x:5,y:10}}]) {
    const msg=await profileStep()({},{browser:{evaluate:async()=>state},signal:new AbortController().signal});
    assert.match(msg,/姓名和年龄/);
  }
});

test('自动输入的年龄稳定 1.2 秒后才提交，输入过程中改动则重新等待',async()=>{
  const {runInNewContext}=await import('node:vm');
  const step=profileStep(()=>0),signal=new AbortController().signal;
  let now=0,listener,clicks=0;
  const node=(top)=>({value:'',validity:{valid:true},getClientRects:()=>[{}],
    getAttribute:()=>null,getBoundingClientRect:()=>({left:0,top,width:40,height:20}),contains(n){return n===this;}});
  const name=node(20),age=node(60),button=node(100);
  age.addEventListener=(type,fn)=>{assert.equal(type,'input');listener=fn;};
  Object.assign(button,{type:'submit',innerText:'Continue'});
  name.form=age.form={elements:[name,age,button]};
  const document={visibilityState:'visible',activeElement:null,elementFromPoint:(_,y)=>y===30?name:y===70?age:button,
    querySelectorAll:q=>q.startsWith('h1')?[{...node(0),innerText:'How old are you?'}]:[q.includes('number')?age:name]};
  const context={document,location:new URL('https://auth.openai.com/'),performance:{now:()=>now},
    innerWidth:800,innerHeight:600,getComputedStyle:()=>({visibility:'visible'})};
  const browser={evaluate:async(_,expr)=>runInNewContext(expr,context),
    mouseClick:async(_,p)=>{document.activeElement=p.y===30?name:p.y===70?age:button;if(p.y===110)clicks++;},
    typeWithKeyboard:async(_,v)=>{
      const field=document.activeElement;
      field.value=v;
      listener();
    },dispatchKey:async()=>{
      document.activeElement=age;
      if (age.value==='22') age[Symbol.for('account-profile-last-input')] ??= now;
    }};
  const run=(pause=async()=>{})=>step({command:async()=>{}},{browser,signal,pause});
  await run();
  assert.equal(name.value,'Alex');
  assert.equal(age.value,'22');
  now+=1199;await run();
  assert.equal(clicks,0);
  await run(async()=>{age.value='28';listener();});
  assert.equal(clicks,0);
  now+=1200;await run();await run();
  assert.equal(clicks,1);
});
