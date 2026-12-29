import {moreLoginConnection,validMoreLoginSerial} from '../src/automation/morelogin.mjs';
import {createTaskHistory} from '../src/task-history.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile,mkdtemp,rm}from'node:fs/promises';
import {tmpdir} from 'node:os';
import {AsyncLocalStorage}from'node:async_hooks';
import * as path from 'node:path';
import {randomUUID}from'node:crypto';
import {resolveAdditionalOptions,completePostPurchase,initialPostPurchaseResult,interruptedPostPurchaseResult}from'../src/automation/post-purchase.mjs';
import {resolveProSelection}from'../src/automation/pro-plans.mjs';
import {createPaidProfiles}from'../src/paid-profiles.mjs';
import {createJobResults}from'../src/job-results.mjs';
const source=(await readFile(new URL('../src/automation/gpt-upgrade.mjs',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace(/^export /gm,'');
const gate=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
function fixture(overrides={}){
 const events=[],starts=[],stops=[],controls=new Map();
 const c=vm.createContext({AsyncLocalStorage,AbortController,setTimeout,clearTimeout,resolveAdditionalOptions,completePostPurchase,initialPostPurchaseResult,interruptedPostPurchaseResult,
  startAdsPowerProfile:async({serialNumber})=>{starts.push(serialNumber);return{debugPort:1};},stopAdsPowerProfile:async({serialNumber})=>stops.push(serialNumber),...overrides});
 vm.runInContext(source,c);c.readAdsPowerLoginState=async()=>({home:true});c.connectChatGptPage=async()=>({command:async()=>{},close(){}});c.openChatGptAndPreparePayment=()=>{throw Error('附加执行不得进入购买');};
 return{c,events,starts,stops,controls,common:{jobId:'fixture',onEvent:e=>events.push(e),registerRowControl:(index,stop)=>{controls.set(index,stop);return()=>controls.delete(index);}}};
}
test('截图+发票整批按并发补位，每行仅启动一次，无支付资料也可执行且不生成付款记录',async()=>{
 const f=fixture(),first=gate(),second=gate(),third=gate(),opened=gate();
 const rows=[7,9,15].map(index=>({__uiIndex:index,adsPowerSerialNumber:String(index),email:'fixture@example.invalid'}));
 rows.forEach(row=>Object.defineProperty(row,'cardNumber',{get(){throw Error('不得读取卡资料');}}));
 f.c.runPostPurchaseActions=async(_page,_profile,row,proof)=>{
  assert.deepEqual([...proof.additionalOptions],['screenshot','invoice']);assert.equal('cardNumber'in row,false);
  if(row.__uiIndex===7)await first.promise;
  if(row.__uiIndex===9){opened.resolve();await second.promise;}
  if(row.__uiIndex===15)third.resolve();
  return completePostPurchase(proof.additionalOptions,async()=>({screenshotUrl:'/fixture.png'}),()=>{}, {downloadInvoice:async()=>({invoiceFileName:'fixture.pdf'}),onProgress:proof.onPostPurchaseProgress});
 };
 const work=f.c.runAdditionalBatch({...f.common,rows,additionalOptions:['screenshot','invoice'],concurrency:2});
 await opened.promise;assert.deepEqual(f.starts,['7','9']);second.resolve();await third.promise;assert.deepEqual(f.starts,['7','9','15']);first.resolve();
 const results=await work;assert.deepEqual(Array.from(results,r=>r.index),[7,9,15]);assert.ok(results.every(r=>r.additionalStatus==='completed'&&r.paymentConfirmed===false));
 assert.equal(f.events.some(e=>['row_succeeded','row_payment_confirmed'].includes(e.type)),false);
 const paid=createPaidProfiles(f.events);assert.equal(paid.list().length,0);assert.equal(f.stops.length,3);
});
test('附加组合共用一次 10 分钟，超时保留截图和发票，不调用充值',async()=>{
 let budget;const f=fixture({Date:{now:()=>1000},setTimeout:(fn,ms)=>{budget=ms;return setTimeout(fn,20);}});
 f.c.runPostPurchaseActions=async(_a,_b,_row,proof)=>{proof.onPostPurchaseProgress({screenshotStatus:'completed',screenshotUrl:'/saved.png',invoiceStatus:'completed',invoiceFileName:'saved.pdf'});return new Promise(()=>{});};
 const results=await f.c.runAdditionalBatch({...f.common,rows:[{adsPowerSerialNumber:'fixture',__uiIndex:7,email:'fixture@example.invalid'}],additionalOptions:['screenshot','invoice','cpa','2fa']});
 assert.equal(budget,600000);assert.equal(results[0].screenshotUrl,'/saved.png');assert.equal(results[0].invoiceFileName,'saved.pdf');assert.equal(results[0].cpaStatus,'failed');assert.equal(results[0].twoFactorStatus,'failed');
});
test('批量附加任务可终止本行并继续下一行，停止排队不会启动未领取 Profile',async()=>{
 const f=fixture(),begun=gate();let stopped=false;
 f.c.runPostPurchaseActions=async(_a,_b,row)=>{if(row.__uiIndex===7){begun.resolve();return new Promise(()=>{});}return{...initialPostPurchaseResult(['screenshot']),screenshotStatus:'completed',screenshotUrl:'/fixture.png'};};
 const work=f.c.runAdditionalBatch({...f.common,rows:[7,9,15].map(index=>({adsPowerSerialNumber:String(index),__uiIndex:index})),additionalOptions:['screenshot'],concurrency:1,shouldStop:()=>stopped});
 await begun.promise;stopped=true;f.controls.get(7)();const results=await work;
 assert.deepEqual(f.starts,['7']);assert.equal(results[0].additionalStatus,'cancelled');assert.equal(results[1].status,'cancelled');assert.equal(results[2].status,'cancelled');
});

test('HTTP 明确区分充值与附加执行，默认兼容旧客户端；附加不要求付款记录、不接收卡资料',async(t)=>{
 const directory=await mkdtemp(path.join(tmpdir(),'execution-fixture-'));
 t.after(()=>rm(directory,{force:true,recursive:true}));
 let server=(await readFile(new URL('../server.mjs',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace("fileURLToPath(new URL('.', import.meta.url))",JSON.stringify(directory));
 const calls=[];const c=vm.createContext({...path,moreLoginConnection,validMoreLoginSerial,createTaskHistory,createPaidProfiles,createJobResults,resolveProSelection,resolveAdditionalOptions,process:{env:{},on(){}},crypto:{randomUUID},readdir:async()=>[],mkdir:async()=>{},appendFile:async()=>{},http:{createServer:()=>({listen(){}})},console,
  resolveBitBrowserWindowIds:async (ids,{apiBase,apiKey},emails)=>{
    assert.equal(apiBase,'http://127.0.0.1:54345');assert.equal(apiKey,'fixture-bit');
    return ids.map((id,index)=>{
      if (id) return id==='3'?'fixture-3':id;
      if (emails[index] === 'lookup@example.invalid') return 'fixture-email';
      throw Error('邮箱未匹配到唯一窗口');
    });
  },
  runUpgradeJob:async input=>{calls.push({kind:'purchase',input});return[];},runAdditionalJob:async input=>{calls.push({kind:'single',input});return[];},runAdditionalBatch:async input=>{calls.push({kind:'additional',input});return[];},
  runRenewalBatch:async input=>{calls.push({kind:'renewal',input});return[];}});
 await vm.runInContext(`(async()=>{${server}\nglobalThis.handle=handleRequest;globalThis.markPaid=(serial,rechargeType)=>paidProfiles.capture({type:'row_payment_confirmed',serialNumber:serial,rechargeType});globalThis.markReview=serial=>paidProfiles.capture({type:'row_cancelled',serialNumber:serial,paymentReviewRequired:true});})()`,c);
 async function request(input,url='/api/jobs'){
  let code,body;const req={method:'POST',url,headers:{'x-history-key':'a'.repeat(64)},async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(input));}};
  await c.handle(req,{writeHead:n=>code=n,end:text=>body=JSON.parse(text)});await new Promise(r=>setImmediate(r));return{code,body};
 }
 const row={adsPowerSerialNumber:'unrecorded',email:'fixture@example.invalid',__uiIndex:7,cardNumber:'DO-NOT-PASS',billingAddressLine1:'DO-NOT-PASS'};
 const renewalRow={...row,adsPowerSerialNumber:'14443'};
 assert.equal((await request({rows:[renewalRow],options:['invoice'],concurrency:2},'/api/renewals')).code,202);
 assert.equal(calls.at(-1).kind,'renewal');
 assert.equal(calls.at(-1).input.renewal,false);
 assert.deepEqual(Object.keys(calls.at(-1).input.rows[0]),['adsPowerSerialNumber','email','__uiIndex']);
 assert.equal((await request({rows:[renewalRow],options:['renewal']},'/api/renewals')).code,202);
 assert.equal(calls.at(-1).input.renewal,true);
 assert.equal(calls.at(-1).input.rows[0].cardNumber,renewalRow.cardNumber);
 assert.equal(calls.at(-1).input.rows[0].__uiIndex,7);
 assert.equal((await request({rows:[{...renewalRow,__uiIndex:100}],options:['renewal']},'/api/renewals')).code,400);
 const other={...renewalRow,adsPowerSerialNumber:'14444'};
 assert.equal((await request({rows:[renewalRow,other],options:['renewal']},'/api/renewals')).code,400);
 assert.equal((await request({rows:[renewalRow],options:['renewal'],concurrency:11},'/api/renewals')).code,400);
 assert.equal((await request({rows:[row],purchase:false,additionalOptions:['screenshot','invoice'],planAmount:'invalid'})).code,202);
 const addons=calls.at(-1);assert.equal(addons.kind,'additional');assert.deepEqual(Object.keys(addons.input.rows[0]),['adsPowerSerialNumber','email','__uiIndex']);
 assert.equal((await request({rows:[row],purchase:true,additionalOptions:[]})).code,202);assert.equal(calls.at(-1).kind,'purchase');
 assert.equal((await request({rows:[row],additionalOptions:['invoice']})).code,202);assert.equal(calls.at(-1).kind,'purchase');
 assert.equal((await request({rows:[row],purchase:false,additionalOptions:[]})).code,400);
 assert.equal((await request({rows:[row],purchase:'false',additionalOptions:[]})).code,400);
 c.markReview('review');assert.equal((await request({rows:[{...row,adsPowerSerialNumber:'review'}],purchase:true,additionalOptions:[]})).code,202);assert.equal(calls.at(-1).kind,'purchase');
 c.markPaid('paid');assert.equal((await request({rows:[{...row,adsPowerSerialNumber:'paid'}],purchase:true,additionalOptions:[]})).code,202);
 assert.equal(calls.at(-1).kind,'purchase');
 assert.equal((await request({rows:[{...row,adsPowerSerialNumber:'paid'}],purchase:false,additionalOptions:['screenshot']})).code,202);
 assert.equal((await request({row:{...row,adsPowerSerialNumber:'paid'},option:'screenshot'},'/api/jobs/additional')).code,202);
 assert.equal(calls.at(-1).input.paymentConfirmed,undefined);
 for(const mode of ['single','additional']){
  const input=mode==='single'?{row,option:'2fa'}:{rows:[row],purchase:mode==='purchase',additionalOptions:['2fa']};
  assert.equal((await request({...input,verificationPassword:'fixture-password'},mode==='single'?'/api/jobs/additional':'/api/jobs')).code,202);
  assert.equal(calls.at(-1).input.verificationPassword,'fixture-password');
 }
 assert.equal((await request({row,option:'screenshot',verificationPassword:'fixture-password'},'/api/jobs/additional')).code,202);
 assert.equal(calls.at(-1).input.verificationPassword,'');
 assert.equal((await request({row,option:'2fa',verificationPassword:{}},'/api/jobs/additional')).code,400);
 for (const key of ['2fa','cpa']) {
  assert.equal((await request({rows:[row],purchase:true,additionalOptions:[key]})).code,400);
  assert.equal((await request({rows:[row],purchase:false,additionalOptions:['invoice',key]})).code,400);
 }
 assert.equal((await request({rows:[row],purchase:false,additionalOptions:['cpa','2fa']})).code,202);
 assert.equal(calls.at(-1).kind,'additional');
 const mailRow={...row,mailAccess:'fixture@example.invalid----fixture-token'};
 for(const mode of ['single','additional']){
  const input=mode==='single'?{row:mailRow,option:'2fa'}:{rows:[mailRow],purchase:mode==='purchase',additionalOptions:['2fa']};
  assert.equal((await request(input,mode==='single'?'/api/jobs/additional':'/api/jobs')).code,202);
  assert.equal((mode==='single'?calls.at(-1).input.row:calls.at(-1).input.rows[0]).mailAccess,mailRow.mailAccess);
 }
 for(const purchase of [true,false]){
  assert.equal((await request({rows:[mailRow],purchase,additionalOptions:['screenshot']})).code,202);
  assert.equal(calls.at(-1).input.rows[0].mailAccess,undefined);
 }
 assert.equal((await request({row:{...row,mailAccess:{}},option:'2fa'},'/api/jobs/additional')).code,400);
 const bitRow = {bitBrowserId:'paid',email:row.email,__uiIndex:7,cardNumber:'fixture-card'};
 const bitSettings = {rechargeType:'bit',apiBase:'http://127.0.0.1:54345',apiKey:'fixture-bit'};
 assert.equal((await request({...bitSettings,rows:[bitRow],purchase:true,additionalOptions:[]})).code,202);
 assert.equal(calls.at(-1).input.rechargeType,'bit');
 assert.equal(calls.at(-1).input.apiKey,'fixture-bit');
 assert.equal((await request({...bitSettings,rows:[row],purchase:true,additionalOptions:[]})).code,400);
 assert.equal((await request({...bitSettings,rows:[bitRow],purchase:false,additionalOptions:['invoice']})).code,202);
 assert.deepEqual(Object.keys(calls.at(-1).input.rows[0]),['bitBrowserId','email','__uiIndex']);
 assert.equal(calls.at(-1).input.isPaid,undefined);
 assert.equal((await request({...bitSettings,row:bitRow,option:'screenshot'},'/api/jobs/additional')).code,202);
 assert.deepEqual(Object.keys(calls.at(-1).input.row),['bitBrowserId','email','__uiIndex']);
 const sequenceRow={...bitRow,bitBrowserId:'3'};
 assert.equal((await request({...bitSettings,rows:[sequenceRow],purchase:true,additionalOptions:[]})).code,202);
 assert.equal(calls.at(-1).input.rows[0].bitBrowserId,'fixture-3');
 assert.equal((await request({...bitSettings,rows:[sequenceRow],purchase:false,additionalOptions:['screenshot']})).code,202);
 assert.equal(calls.at(-1).input.rows[0].bitBrowserId,'fixture-3');
 assert.equal((await request({...bitSettings,row:sequenceRow,option:'screenshot'},'/api/jobs/additional')).code,202);
 assert.equal(calls.at(-1).input.row.bitBrowserId,'fixture-3');
 assert.equal((await request({...bitSettings,rows:[sequenceRow,{...bitRow,__uiIndex:8,bitBrowserId:'fixture-3'}],additionalOptions:[]})).code,400);
 const accountRow={email:'lookup@example.invalid',__uiIndex:7,cardNumber:'fixture-card'};
 assert.equal((await request({...bitSettings,rows:[accountRow],purchase:true,additionalOptions:[]})).code,202);
 assert.equal(calls.at(-1).input.rows[0].bitBrowserId,'fixture-email');
 assert.equal((await request({...bitSettings,row:accountRow,option:'screenshot'},'/api/jobs/additional')).code,202);
 assert.equal(calls.at(-1).input.row.bitBrowserId,'fixture-email');
 assert.equal((await request({...bitSettings,rows:[accountRow,{...accountRow,__uiIndex:8,bitBrowserId:'fixture-email'}]})).code,400);
 c.markPaid('bit-completed','bit');
 assert.equal((await request({...bitSettings,rows:[{...bitRow,bitBrowserId:'bit-completed'}]})).code,202);
 assert.equal((await request({rows:[{...row,adsPowerSerialNumber:'bit-completed'}]})).code,202);
 const check={rows:[mailRow],additionalOptions:['accountCheck']};
 const before=calls.length;
 assert.equal((await request(check)).code,400);
 assert.equal((await request({...check,purchase:true})).code,400);
 assert.equal((await request({...check,purchase:false,additionalOptions:['accountCheck','invoice']})).code,400);
 assert.equal(calls.length,before);
 assert.equal((await request({...check,purchase:false})).code,202);
 assert.equal(calls.at(-1).kind,'additional');
 assert.deepEqual(Object.keys(calls.at(-1).input.rows[0]),['adsPowerSerialNumber','email','__uiIndex']);
 const more = {rechargeType:'morelogin',rows:[{browserSerialNumber:'7',email:'fixture@example.invalid'}]};
 assert.equal((await request({...more,purchase:true,additionalOptions:[]})).code,202);
 assert.equal(calls.at(-1).input.rows[0].moreLoginSerialNumber,'7');
 assert.equal(calls.at(-1).input.apiBase,'http://127.0.0.1:40000');
 assert.equal((await request({...more,purchase:false,additionalOptions:['accountCheck']})).code,202);
 assert.equal(calls.at(-1).input.rows[0].moreLoginSerialNumber,'7');
 assert.equal((await request({...more,options:['renewal']},'/api/renewals')).code,202);
 assert.equal(calls.at(-1).input.rows[0].moreLoginSerialNumber,'7');
 assert.equal((await request({...more,rows:[{browserSerialNumber:'9999999999999999999',email:'fixture@example.invalid'}],options:['renewal']},'/api/renewals')).code,400);
});

test('并发 2FA 将 mailAccess 固定在本行，不跨行复用，也不进入事件',async()=>{
 const f=fixture(),seen=[];
 f.c.runPostPurchaseActions=async(_page,_profile,row)=>{seen.push({...row});return{...initialPostPurchaseResult(['2fa']),twoFactorStatus:'completed'};};
 await f.c.runAdditionalBatch({...f.common,rows:[7,9].map(index=>({adsPowerSerialNumber:String(index),__uiIndex:index,email:`fixture${index}@example.invalid`,mailAccess:`fixture${index}@example.invalid----PRIVATE-${index}`})),additionalOptions:['2fa'],concurrency:2});
 assert.equal(seen.length,2);for(const row of seen)assert.equal(row.mailAccess,`${row.email}----PRIVATE-${row.__uiIndex}`);
 assert.ok(!JSON.stringify(f.events).includes('PRIVATE-'));
});

test('比特窗口复用现有充值回调和附加动作，窗口启停只调用比特接口', async () => {
  const calls = [];
  const f = fixture({resolveProSelection, startBitBrowserProfile:async ({serialNumber}) => {
    calls.push(['open',serialNumber]);
    return {debugPort:'51025'};
  }, stopBitBrowserProfile:async ({serialNumber}) => { calls.push(['close',serialNumber]); }});
  f.c.openChatGptAndPreparePayment = async (profile, row, _product, selection, _status, _plans, _step, proof) => {
    assert.equal(profile.debugPort,'51025');
    assert.equal(row.bitBrowserId,'bit-purchase');
    assert.equal(selection.amount,'500');
    assert.equal(proof.rechargeType,'bit');
    proof.onPaymentConfirmed();
    return {screenshotStatus:'completed',screenshotUrl:'/fixture.png'};
  };
  f.c.runPostPurchaseActions = async (_page, profile, row) => {
    assert.equal(profile.debugPort,'51025');
    assert.equal(row.bitBrowserId,'bit-extras');
    assert.equal('cardNumber' in row,false);
    return {invoiceStatus:'completed',invoiceFileName:'fixture.pdf'};
  };
  const input = {...f.common,rechargeType:'bit'};
  const [purchase] = await f.c.runUpgradeJob({...input,planAmount:'500',additionalOptions:['screenshot'],rows:[
    {__uiIndex:3,bitBrowserId:'bit-purchase',email:'fixture@example.invalid',cardNumber:'fixture',expires_at:'0931',cvv:'fixture'},
  ]});
  assert.equal(purchase.status,'succeeded');
  assert.ok(f.events.some(event => event.type === 'row_payment_confirmed' && event.message.includes('比特浏览器 bit-purchase')));
  const [extra] = await f.c.runAdditionalBatch({...input,additionalOptions:['invoice'],rows:[
    {__uiIndex:9,bitBrowserId:'bit-extras',email:'fixture@example.invalid',cardNumber:'not-for-extras'},
  ]});
  assert.equal(extra.invoiceStatus,'completed');
  assert.deepEqual(calls,[['open','bit-purchase'],['close','bit-purchase'],['open','bit-extras'],['close','bit-extras']]);
  assert.deepEqual(f.starts,[]);
  assert.deepEqual(f.stops,[]);
});
