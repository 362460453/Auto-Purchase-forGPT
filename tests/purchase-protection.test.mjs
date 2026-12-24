import {AsyncLocalStorage} from 'node:async_hooks';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForSubscriptionPayment} from '../src/automation/payment-wait.mjs';

const source = (await readFile(new URL('../src/automation/gpt-upgrade.mjs',import.meta.url),'utf8'))
  .replace(/^import .*;\n/gm,'').replace(/^export /gm,'');
const row = {email:'test@example.invalid',cardNumber:'0'.repeat(16),expires_at:'0931',cvv:'004'};
function fixture() {
  let clock=0;
  const c=vm.createContext({AsyncLocalStorage,waitForSubscriptionPayment, Date:{now:()=>clock},setTimeout:(fn,ms)=>{clock+=ms;fn();}});
  vm.runInContext(source,c);
  return c;
}

test('只认官方账号页唯一可见的登录邮箱，不采信账单邮箱、遮挡值或多个账号',()=>{
  const c=fixture();
  const node=(innerText,label='Email')=>({innerText,offsetWidth:10,offsetHeight:8,parentElement:{parentElement:{firstElementChild:{innerText:label}}}});
  const nodes=[node('a@example.invalid','Billing email'),node('t***@example.invalid'),node('other@example.invalid','Name')];
  c.location={origin:'https://chatgpt.com',pathname:'/settings/account'};
  c.document={querySelectorAll:()=>nodes};
  c.getComputedStyle=()=>({visibility:'visible'});
  assert.equal(c.inspectAccountEmail(),null);
  nodes.push(node(row.email.toUpperCase()));
  assert.equal(c.inspectAccountEmail(),row.email);
  c.location.pathname='/settings/billing';
  assert.equal(c.inspectAccountEmail(),null);
  c.location.pathname='/settings/account';
  nodes.push(node('other@example.invalid'));
  assert.equal(c.inspectAccountEmail(),null);
});

test('账号核对慢加载不中断，不符直接拦截，读不到不放行，关闭且只关闭自己的标签',async()=>{
  for(const actual of [row.email,'other@example.invalid',null]){
    const c=fixture(),closed=[],messages=[];
    const page={command:async(method,p)=>{
      assert.notEqual(method,'Page.bringToFront');
      if(method==='Target.createTarget') return {targetId:'new'};
      if(method==='Target.closeTarget') closed.push(p.targetId);
      return {targetInfo:{browserContextId:'same'}};
    }};
    c.getTargets=async()=>[{id:'new',webSocketDebuggerUrl:'test'}];
    c.connectCdp=async()=>({command:async method=>assert.notEqual(method,'Page.bringToFront'),close(){}});
    c.readAdsPowerLoginState=async()=>({ready:true});
    c.evaluate=async()=>c.Date.now()>=10000 ? actual:null;
    const run=()=>c.runWithTaskBudget(()=>c.verifyPurchaseAccount(page,1,row,x=>messages.push(x),x=>messages.push(x)),()=>true,15000);
    if (actual===row.email) await run();
    else await assert.rejects(run,actual?/导入邮箱不一致/:/超过 10 分钟/);
    assert.deepEqual(closed,['new']);
    assert.equal(messages.filter(x=>x.includes('后台等待')).length,1);
    assert.equal(messages.filter(x=>x.includes('人工验证')).length,0);
    assert.doesNotMatch(messages.join(''),/@/);
  }
  await assert.rejects(fixture().verifyPurchaseAccount({},1,{...row,cardNumber:'1.234E+15'}),/格式异常/);
});

test('表单只允许同一结账文档的唯一支付框，歧义、更换标签、外站均不操作',async()=>{
  const c=fixture();
  const frame=id=>({id,type:'iframe',url:'https://js.stripe.com/v3/elements-inner-payment.html#componentName=payment',webSocketDebuggerUrl:'test'});
  const checkout={paymentId:'own',loaderId:'original',page:{command:async(method,params)=>{
    if(method==='Page.getFrameTree')return {frameTree:{frame:{loaderId:'original',url:'https://chatgpt.com/checkout/test'}}};
    if(params.frameId==='other')throw Error('不属于本页');
    return {backendNodeId:3};
  }}};
  const targets=[frame('other'),{...frame('fake'),url:'https://other.invalid/js.stripe.com/payment'},frame('own')];
  const find=()=>c.ownedStripeTargets(checkout,targets,/payment/);
  assert.deepEqual(Array.from(await find(),t=>t.id),['own']);
  targets.push(frame('also'));
  await assert.rejects(find,/多个同类/);
  c.getTargets=async()=>[frame('changed')];
  await assert.rejects(c.verifyCardBinding(checkout,1,row),/已更换/);
  checkout.loaderId='new';
  await assert.rejects(find,/结账页已更换/);
});

test('三项卡资料逐位复核，格式化空格和斜线允许，同位数错误均被拦截且不回显',async()=>{
  const c=fixture();
  const fields=[row.cardNumber.replace(/(.{4})/g,'$1 '),'09/31','004'];
  const page={command:async(_,p)=>{
    let i=0;
    assert.ok(!p.expression.includes(row.cardNumber));
    return {result:{value:vm.runInNewContext(p.expression,{getComputedStyle:()=>({visibility:'visible'}),document:{
      querySelector:()=>({offsetWidth:9,offsetHeight:9,getAttribute:()=>null,value:fields[i++]}),querySelectorAll:()=>[],
    }})}};
  }};
  assert.equal(await c.stripeCardMatches(page,row),true);
  for (let i=0;i<3;i++){
    const original=fields[i];
    fields[i]=original.replace(/\d/,'8');
    await assert.rejects(c.stripeCardMatches(page,row),err=>/本行不一致/.test(err.message)&&!/\d/.test(err.message));
    fields[i]=original;
  }
  fields[0]='';
  assert.equal(await c.stripeCardMatches(page,row),false);
});

test('地址填写后复核失败时不发出任何付款动作',async()=>{
  const c=fixture();
  c.readSubscribeOutcome=async()=>({});
  c.readAdsPowerLoginState=async()=>({});
  c.readProCheckoutState=async()=>({enabled:true,found:true});
  let clicks=0;
  await assert.rejects(c.clickSubscribeAndAwaitResult({},1,()=>{},{
    planAmount:'200',checkoutUpdates:{idleRevision:()=>1},verifyBinding:async()=>{throw Error('复核未通过');},
    onPaymentSubmitted:()=>clicks++,
  }),/复核未通过/);
  assert.equal(clicks,0);
});

test('账单截图优先直接导航，慢加载不回退，确认重定向才切换菜单',async()=>{
  for(const redirect of [false,true]){
    const c=fixture();
    let navigations=0;
    const page={command:async(method,p)=>{
      if(method==='Page.navigate'){assert.equal(p.url,'https://chatgpt.com/settings/billing');navigations++;return {frameId:'x'};}
    }};
    c.readAdsPowerLoginState=async()=>({origin:'https://chatgpt.com',ready:c.Date.now()>=11000,path:redirect?'/':'/settings/billing'});
    assert.equal(await c.navigateToBillingProof(page,()=>{}),!redirect);
    assert.equal(navigations,1);
  }
});
