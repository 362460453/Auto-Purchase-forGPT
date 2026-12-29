import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {handleAccountLookup} from '../src/automation/account.mjs';

test('只读编号查询限流退避，权限错误不重试，用户改号取消等待',async t=>{
  const request={headers:{'content-type':'application/json'}};
  const response=Object.assign(new EventEmitter(),{setHeader(){}});
  let result,calls=0;
  const delays=[];
  const run=()=>handleAccountLookup({request,response,parseBody:async()=>({serials:['123']}),
    send:(_,status,data)=>{result={status,data};},pause:async ms=>delays.push(ms)});
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    if (calls===1) return new Response('',{status:429});
    if (calls===2) return Response.json({code:-1,msg:'Too many request per second'});
    if (calls===3) return Response.json({code:0,data:{list:[]}});
    if (calls===4) return Response.json({code:-1,msg:'invalid API key private-details'});
    if (calls===5) response.emit('close');
    return new Response('',{status:503});
  });
  await run();
  assert.deepEqual(delays,[1500,3000]);
  assert.equal(result.status,200);
  await run();
  assert.equal(calls,4);
  assert.match(result.data.error,/密钥/);
  assert.doesNotMatch(result.data.error,/private-details/);
  result=null;
  await run();
  assert.equal(result,null);
  assert.equal(calls,5);
  assert.equal(delays.length,2);
});

test('输入停顿后查询，失败保留编号可重查，旧请求不能覆盖新名单',async t=>{
  const controls=new Map();
  function get(id) {
    if (!controls.has(id)) controls.set(id,{});
    return controls.get(id);
  }
  const table=[];
  Object.assign(get('account-rows'),{replaceChildren(){table.length=0;},closest:()=>({classList:{toggle(){}}}),
    insertRow(){const cells=[];table.push(cells);return {insertCell(){
      const cell={dataset:{},append(){}};cells.push(cell);return cell;
    }};}});
  for (const [name,value] of Object.entries({document:{getElementById:get,createElement:()=>({})},localStorage:{getItem:()=>null}})) {
    const old=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name]);
  }
  await import('../public/account.js?lookup');
  let timer,deliver;
  t.mock.method(globalThis,'setTimeout',(fn,delay)=>{timer={fn,delay};});
  const calls=[];
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    const {serials}=JSON.parse(options.body);
    calls.push(serials);
    if (calls.length===1) return new Promise(resolve=>{deliver=resolve;});
    if (calls.length===2) return Response.json({error:'限流'},{status:502});
    return Response.json({rows:[{serial:serials[0],email:'test@example.invalid'}]});
  });
  const ids=get('account-ids'),retry=get('account-requery');
  ids.value='12';ids.oninput();
  const stale=timer;
  ids.value='123';ids.oninput();
  assert.equal(timer.delay,1200);
  await stale.fn();
  assert.equal(calls.length,0);
  const old=timer.fn();
  ids.value='456';ids.oninput();
  await timer.fn();
  assert.equal(ids.value,'456');
  assert.equal(retry.hidden,false);
  retry.onclick();
  await timer.fn();
  deliver(Response.json({rows:[{serial:'123'}]}));
  await old;
  assert.deepEqual(calls,[['123'],['456'],['456']]);
  assert.equal(table[0][1].textContent,'456');
  assert.equal(retry.hidden,true);
});
