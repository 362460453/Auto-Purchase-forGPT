import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {AsyncLocalStorage} from 'node:async_hooks';
import {waitForSubscriptionPayment} from '../src/automation/payment-wait.mjs';
import {completePostPurchase} from '../src/automation/post-purchase.mjs';
import {setBillingBrowserZoom, readBillingBrowserZoom} from '../src/automation/billing-proof.mjs';
import * as plans from '../src/automation/pro-plans.mjs';

const amounts = ['100', '200', '500'];
const values = ['chatgptprolite', 'chatgptpro', 'chatgptpromax'];
function checkoutFixture({selected='100', due=selected, monthly=selected, submitEnabled=true, label='Pro plan', origin='https://chatgpt.com', path='/checkout/example', duplicateGroup=false, available=true, disabled=false, entries=amounts, wrongValue=false, checked=selected ? [selected] : []} = {}) {
  const node = (text, x, attrs={}) => ({innerText:text, textContent:text,
    getAttribute:key=>attrs[key] ?? null,
    getBoundingClientRect:()=>({left:x,top:100,width:80,height:40})});
  const radios = entries.map((amount,i)=>node(`$${amount}\n${['Standard','More usage','Max usage'][i]}`,100+i*100,
    {value:wrongValue ? 'other-product' : values[amounts.indexOf(amount)], 'aria-checked':String(checked.includes(amount)), 'aria-disabled':String(disabled)}));
  const group = {...node('',100,{'aria-labelledby':'pro-plan-label'}), querySelectorAll:selector=>{
    assert.equal(selector,'[role="radio"]'); // 实机还有隐藏 input 镜像，不能混进可点击控件。
    return radios;
  }};
  const submit = {...node('Upgrade to Pro',700),disabled:!submitEnabled};
  return {location:{origin,pathname:path},innerWidth:1200,innerHeight:800,getComputedStyle:()=>({visibility:'visible'}),document:{
    body:{innerText:`Configure your plan Pro plan Monthly subscription $${Number(monthly).toFixed(2)} Due today $${Number(due).toFixed(2)}`},
    getElementById:id=>id==='pro-plan-label'?node(label,100):null,
    querySelectorAll:selector=>selector==='button,[role="button"]'?[submit]:selector==='[role="radiogroup"]'&&available?[group,...(duplicateGroup?[group]:[])]:[],
  }};
}
const inspect = (amount, options) => vm.runInNewContext(`(${plans.inspectProCheckoutOptions.toString()})(${JSON.stringify(amount)})`,checkoutFixture(options));

test('14643 的 Pro plan 结账单选组识别三档，精确校验 value、金额和选中态',()=>{
  for(const amount of amounts){
    const state=inspect(amount,{selected:amount});
    assert.equal(state.selected,true);
    assert.equal(state.enabled,true);
    assert.equal(state.optionPoint.x,140+amounts.indexOf(amount)*100);
    assert.equal(inspect(amount,{selected:amount==='100'?'200':'100'}).selected,false);
    assert.equal(inspect(amount,{checked:['100','200','500']}).selected,false);
    assert.equal(inspect(amount,{disabled:true}).enabled,false);
  }
  for(const options of [{label:'Plus plan'},{origin:'https://example.com'},{path:'/plans'}, {duplicateGroup:true}, {entries:['100','200']},{entries:['100','200','200']},{wrongValue:true}]){
    assert.equal(inspect('200',options),null);
  }
  assert.equal(inspect('20'),null);
});

function entryFixture(){
  const node=(text,x)=>({innerText:text,textContent:text,getAttribute:()=>null,getBoundingClientRect:()=>({left:x,top:100,width:100,height:40})});
  const price={...node('$100',100),querySelector:s=>s.includes('sr-only')?node('$100',100):node('/ month',100)};
  const card={...node('Pro Frontier intelligence',100),querySelectorAll:s=>s==='button,a,[role="button"]'?[node('Get started',400)]:[],querySelector:()=>price};
  return{document:{querySelectorAll:s=>s==='[data-pricing-plan="pro"]'?[card]:[]},getComputedStyle:()=>({visibility:'visible'}),innerWidth:1200,innerHeight:800};
}
const source=(await readFile(new URL('../src/automation/gpt-upgrade.mjs',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace(/^export /gm,'');

async function runFlow(amount, {initialDue=217.75, finalDue=Number(amount), ignoreSelection=false,
  savedAddress=false, pricingSelection=false, quoteDelay=4000, enableDelay=0, screenshotZoom, sync=false}={}) {
  let clock=0, phase='home', enteredAt, addressAt, selected='100', filled=false, entryClicks=0, optionClicks=0, seeAllClicks=0;
  let clicks=0, submitted=0, confirmed=0, pending=false;
  let zoom=0.75, reductions=0, captures=0, stableReads=0;
  let firstRead, lastReload, version=0;
  const reloads=[];
  const listeners=new Map();
  const context=vm.createContext({...plans,waitForSubscriptionPayment,AsyncLocalStorage,AbortController,
    completePostPurchase,setBillingBrowserZoom,readBillingBrowserZoom,process:{platform:'darwin'},
    Date:{now:()=>clock},setTimeout:(fn,ms)=>{clock+=ms;fn();}});
  vm.runInContext(source,context);
  const page={close(){},on(method,fn){listeners.set(method,fn);return ()=>listeners.delete(method);},command:async(method,params)=>{
    if (method==='Page.navigate') {
      assert.equal(confirmed,1);
      assert.equal(params.url,'https://chatgpt.com/settings/billing');
      phase='billing';
      return {frameId:'billing'};
    }
    if (method==='Page.getFrameTree') {
      if (clock-lastReload>=500) version=reloads.length;
      return {frameTree:{frame:{url:'https://chatgpt.com/settings/billing',loaderId:'doc'+version}}};
    }
    if (method==='Page.reload') {
      assert.equal(phase,'billing');
      assert.equal(params.loaderId,'doc'+version);
      assert.ok(!params.ignoreCache);
      lastReload=clock;
      reloads.push(clock-firstRead);
      return {};
    }
    assert.notEqual(method,'Page.bringToFront');
    if (method==='Runtime.evaluate') return {result:{value:true}};
    if (method==='Page.getLayoutMetrics') return {cssVisualViewport:{zoom}};
    if (method==='Input.dispatchKeyEvent' && params.type==='rawKeyDown') {
      assert.equal(phase,'billing');
      assert.equal(params.key,'-');
      reductions++;
      zoom=screenshotZoom;
    }
    if(method!=='Input.dispatchMouseEvent'||params.type!=='mouseReleased')return{};
    if(phase==='pricing'&&params.x===450){entryClicks++;phase='checkout';enteredAt=clock;return{};}
    if(params.x===740){
      assert.ok(filled && addressAt !== undefined && clock-addressAt>=Math.max(enableDelay,quoteDelay));
      assert.equal(finalDue,Number(amount)); clicks++;return{};
    }
    const index=[140,240,340].indexOf(params.x);
    assert.ok(phase==='checkout'&&index>=0);
    optionClicks++;if(!ignoreSelection)selected=amounts[index];return{};
  }};
  context.connectChatGptPage=async()=>page;
  context.fillLoginIfNeeded=async()=>{};
  context.readAdsPowerLoginState=async()=>({ready:true,origin:'https://chatgpt.com',path:phase==='billing'?'/settings/billing':'/'});
  context.prepareAdsPricingPage=async()=>null;
  context.ensurePersonalPlanType=async()=>{};
  context.readHomeUpgradeEntry=async()=>({text:'Upgrade',region:'top-right'});
  context.clickAndConfirm=async(_page,text)=>{if(text==='See all plans')seeAllClicks++;else phase='pricing';};
  if(pricingSelection) context.selectProAmount=async()=>{selected=amount;return 'pricing';};
  context.evaluate=async(_page,expression)=>{
    if(expression.includes('inspectProPricingCard'))return vm.runInNewContext(expression,entryFixture());
    if(expression.includes('inspectProCheckout')){
      const ready=addressAt!==undefined && clock-addressAt>=quoteDelay;
      if(pending && ready){pending=false;listeners.get('Network.loadingFinished')({requestId:'tax'});}
      return vm.runInNewContext(expression,checkoutFixture({selected,due:ready?finalDue:initialDue,
        submitEnabled:addressAt!==undefined && clock-addressAt>=enableDelay,
        available:!pricingSelection && phase==='checkout' && clock-enteredAt>=90000}));
    }
    if(expression.includes('Getting your plan ready'))return phase==='checkout';
    return{origin:'https://chatgpt.com',pathname:'/',hash:'',ready:true};
  };
  context.checkoutDocument=async()=>'fixture';
  context.verifyPurchaseAccount=async()=>{};
  context.verifyCardBinding=async()=>{assert.ok(filled);};
  context.fillStripeCard=async()=>{assert.equal(selected,amount);filled=true;};
  const address=async()=>{assert.ok(filled);addressAt=clock;pending=true;
    listeners.get('Network.requestWillBeSent')({type:'Fetch',requestId:'tax',request:{url:'https://chatgpt.com/fixture'}});
  };
  context.fillStripeBillingAddress=savedAddress?assert.fail:address;
  context.verifyExistingStripeBillingAddress=savedAddress?address:assert.fail;
  context.readSubscribeOutcome=async()=>({});
  context.readSubscribeProgress=async()=>({success:clicks===1});
  context.readBillingPanelState=async(_page,purchasedAmount)=>{
    assert.equal(purchasedAmount,amount);
    firstRead ??= clock;
    if (sync) {
      assert.equal(version,reloads.length,'不能读刷新前的旧文档');
      const elapsed=clock-firstRead;
      if (sync==='refresh' && elapsed<6000) return {freePlan:true,emailLoaded:true};
      const due=sync==='refresh' ? !version : sync==='early' && elapsed<4000;
      if (due || clock-lastReload<2000)
        return {ready:true,emailLoaded:true,screenshotReady:true,layout:'stable',transactionStatus:due?'Due':''};
    }
    const visible=zoom===screenshotZoom;
    if (visible) stableReads++;
    return {ready:true,freePlan:Boolean(sync),emailLoaded:true,emailVisible:true,planVisible:visible,screenshotReady:visible,layout:String(zoom),transactionStatus:sync?'Paid':''};
  };
  context.saveViewportScreenshot=async()=>{
    assert.equal(confirmed,1);
    assert.equal(zoom,screenshotZoom);
    assert.equal(stableReads,2);
    captures++;
    return '/api/screenshots/fixture.png';
  };
  const row=savedAddress?{}:{billingName:'fixture',billingAddressLine1:'fixture',billingCity:'fixture',billingState:'OR',billingPostalCode:'00000'};
  const flow=()=>context.runWithTaskBudget(()=>context.openChatGptAndPreparePayment({debugPort:1},row,'Pro',{amount,label:`$${amount} / 月`},
    ()=>{},()=>{},()=>{},{rechargeType:'ads',additionalOptions:screenshotZoom?['screenshot']:[],onPaymentSubmitted:()=>submitted++,onPaymentConfirmed:()=>confirmed++}),()=>clock<600000,600000);
  if(ignoreSelection) await assert.rejects(flow,/超过 10 分钟/);
  else if(finalDue!==Number(amount)) await assert.rejects(flow,error=>error.message.includes(`Due today 为 $${finalDue.toFixed(2)}`) && error.message.includes('未提交付款'));
  else {
    const result=await flow();
    if (screenshotZoom) {
      assert.equal(result.screenshotStatus,'completed',result.screenshotError);
      assert.equal(captures,1);
      assert.deepEqual(reloads,sync==='refresh'?[11000]:[]);
      if (sync==='paid') assert.equal(clock-firstRead,250);
      if (sync==='early') assert.equal(clock-firstRead,4250);
      assert.equal(reductions,screenshotZoom===0.75?0:1);
    }
  }
  const expectedClicks=Number(!ignoreSelection && finalDue===Number(amount));
  assert.equal(filled,!ignoreSelection);assert.equal(addressAt!==undefined,!ignoreSelection);
  assert.equal(entryClicks,1); assert.equal(seeAllClicks,0);
  assert.equal(optionClicks,amount==='100'||pricingSelection?0:1);
  assert.deepEqual([submitted,clicks,confirmed],[expectedClicks,expectedClicks,expectedClicks]);
}

test('充值确认后直达账单，75% 放得下立即截图，否则只降一档并按实际比例重新确认',async()=>{
  for (const screenshotZoom of [0.75,0.7,2/3]) await runFlow('100',{screenshotZoom});
});

test('只在连续待付五秒后刷新，空表不解锁；已付即截图，不等免费版标题更新且不重复付款',async()=>{
  for (const sync of ['refresh','early','paid']) await runFlow('200',{screenshotZoom:0.75,sync});
});

test('待付复查共用原截止时间，剩余不足五秒时不刷新、不保存待付截图',async()=>{
  let clock=596000, commands=0;
  const context=vm.createContext({AsyncLocalStorage,AbortController,process:{platform:'darwin'},
    Date:{now:()=>clock},setTimeout:(fn,ms)=>{clock+=ms;fn();},setBillingBrowserZoom:async()=>{}});
  vm.runInContext(source,context);
  context.navigateToBillingProof=async()=>true;
  context.createOverlayDismissal=()=>async()=>false;
  context.readBillingPanelState=async()=>({transactionStatus:'Due',screenshotReady:true});
  const page={command:async()=>{commands++;}};
  const result=await context.runWithTaskBudget(()=>context.captureAccountBillingProof(page,{purchasedAmount:200}),()=>true,600000);
  assert.match(result.screenshotError,/超过 10 分钟/);
  assert.equal(commands,0);
  assert.equal(clock,600000);
});

test('三档 Pro 的暂估含税金额不阻止填卡，账单地址重算后精确匹配才提交一次',async()=>{
  for(const amount of amounts)await runFlow(amount);
});
test('选档未生效时不填卡；完成地址或核实已有地址后，应付偏高、偏低均不提交',async()=>{
  await runFlow('200',{ignoreSelection:true});
  await runFlow('200',{initialDue:200,finalDue:217.75,quoteDelay:9000});
  await runFlow('200',{finalDue:199.99,savedAddress:true});
  await runFlow('200',{pricingSelection:true,finalDue:217.75});
  await runFlow('200',{pricingSelection:true,savedAddress:true,enableDelay:8000});
});
