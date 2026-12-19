import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {createPaidProfiles} from '../src/paid-profiles.mjs';
import {initialPostPurchaseResult,interruptedPostPurchaseResult,resolveAdditionalOptions} from '../src/automation/post-purchase.mjs';
import {inspectLoginInput} from '../src/automation/codex-driver.mjs';
import {LOGIN_SELECTORS, inspectLoginPage, inspectProfileMenu, loginStateKind, assertLoginState} from '../src/automation/login-state.mjs';
const source=(await readFile(new URL('../src/automation/gpt-upgrade.mjs',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace(/^export /gm,'');

test('Settings 实际发给浏览器的脚本可执行，兼容弹窗和独立页面', async()=>{
  const context=vm.createContext({AsyncLocalStorage, AbortController,});vm.runInContext(source,context);
  for(const [pathname,dialog,expected] of [['/',false,false],['/settings',false,true],['/',true,true]]){
    context.evaluate=async(_page,expression)=>vm.runInNewContext(expression,{
      location:{pathname},document:{body:{innerText:'Settings Billing'},querySelectorAll:()=>dialog?[{getBoundingClientRect:()=>({width:1,height:1}),innerText:'Settings Billing'}]:[]}
    });
    assert.equal(await context.readSettingsPageState({}),expected);
  }
});

test('付款记录只接受明确支付成功，兼容旧日志且不限展示窗口',()=>{
  const paid=createPaidProfiles([{type:'row_failed',serialNumber:'a',message:'支付失败'},
    {type:'row_succeeded',message:'第 2 条 / AdsPower 14622：Pro / $200 / 月 支付成功；附加任务有未完成项',timestamp:'fixture'}]);
  assert.equal(paid.has('a'),false);assert.equal(paid.has('14622'),true);
  paid.capture({type:'row_payment_confirmed',serialNumber:'b',subscriptionType:'Pro / $100 / 月',timestamp:'time'});
  assert.equal(paid.has('b'),true);assert.equal(paid.list()[0].subscriptionType,'Pro / $200 / 月');
});

test('四个附加入口不调用付款，不需卡资料，只返回本项；超时保留已取得 Key',async()=>{
  for(const option of ['screenshot','invoice','cpa','2fa']){
    const events=[];let stops=0,closes=0,delay;
    const context=vm.createContext({AsyncLocalStorage, AbortController,initialPostPurchaseResult,interruptedPostPurchaseResult,resolveAdditionalOptions,Date:{now:()=>1000},
      setTimeout:(fn,ms)=>{delay=ms;return setTimeout(fn,25);},clearTimeout,
      startAdsPowerProfile:async()=>({debugPort:1}),stopAdsPowerProfile:async()=>{stops++;}});
    vm.runInContext(source,context);
    context.connectChatGptPage=async()=>({command:async()=>{},close:()=>{closes++;}});
    context.readAdsPowerLoginState=async()=>({home:true});
    context.openChatGptAndPreparePayment=()=>{throw Error('必须禁止调用购买');};
    context.runPostPurchaseActions=async(_page,_profile,_row,proof)=>{
      assert.deepEqual([...proof.additionalOptions],[option]);
      if(option==='2fa') {proof.onPostPurchaseProgress({twoFactorKey:'fixture-key'});return new Promise(()=>{});}
      return {...initialPostPurchaseResult([option]),...(option==='screenshot'?{screenshotStatus:'completed',screenshotUrl:'/test.png'}:option==='invoice'?{invoiceStatus:'completed',invoiceFileName:'fixture.pdf'}:{cpaStatus:'failed',cpaError:'手机号要求'})};
    };
    const result=await context.runAdditionalJob({jobId:'fixture',row:{adsPowerSerialNumber:'paid',email:'fixture@example.invalid',__uiIndex:2},option,onEvent:event=>events.push(event)});
    assert.equal(delay,600000);assert.ok(stops>=1);assert.equal(closes,1);
    assert.ok(!events.some(e=>e.type==='row_failed'||e.type==='row_succeeded'));
    assert.equal(result[0].index,2);
    if(option==='2fa'){assert.equal(result[0].twoFactorKey,'fixture-key');assert.equal(result[0].twoFactorStatus,'failed');assert.ok(!('cpaJson'in result[0]));}
    else assert.ok(!('twoFactorKey'in result[0]));
  }
});

test('AdsPower 无密码行通过校验，密码页只等人工登录并确认首页后继续',async()=>{
  const context=vm.createContext({AsyncLocalStorage, AbortController,LOGIN_SELECTORS,inspectLoginPage,inspectProfileMenu,loginStateKind,assertLoginState,setTimeout:fn=>{fn();}});
  vm.runInContext(source,context);
  const row={adsPowerSerialNumber:'fixture',email:'fixture@example.invalid',cardNumber:'fixture',expires_at:'0931',cvv:'fixture'};
  context.validatePaymentRow(row,'ads');
  assert.throws(()=>context.validatePaymentRow(row,'google-incognito'),/password/);
  const states=[{ready:true,hasPasswordInput:true},{ready:true,manualVerification:true},{ready:true,home:true}];
  const notices=[];
  let reads=0;
  context.evaluate=async()=>{reads++;return states.shift();};
  context.focusAndType=async()=>{throw Error('不得读取或输入密码');};
  context.clickExactText=async()=>{throw Error('人工密码页不得自动提交');};
  Object.defineProperty(row,'password',{get(){throw Error('不得读取密码');}});
  await context.fillLoginIfNeeded({},row,message=>notices.push(message),'ads',1);
  assert.equal(reads,3);
  assert.ok(notices.some(message=>message.includes('手动')));
  context.evaluate=async()=>({ready:true,error:'account_deactivated'});
  await assert.rejects(context.fillLoginIfNeeded({},row,()=>{},'ads',1),/account_deactivated/);
  await assert.rejects(context.fillLoginIfNeeded({},row,()=>{},'ads',1,()=>false),/登录超时/);
});

test('CPA 输入校验忽略同名隐藏字段并检查可见框焦点',()=>{
  const visible={value:'fixture',disabled:false,getAttribute:()=>null,getBoundingClientRect:()=>({left:0,right:100,top:0,bottom:20,width:100,height:20})};
  const hidden={...visible,value:'',getBoundingClientRect:()=>({width:0,height:0})};
  const state=vm.runInNewContext(`(${inspectLoginInput.toString()})('email','fixture')`,{
    location:{origin:'https://auth.openai.com'},innerWidth:800,innerHeight:600,getComputedStyle:()=>({visibility:'visible'}),
    document:{activeElement:visible,querySelectorAll:()=>[hidden,visible]}});
  assert.equal(state.accepted,true);assert.equal(state.focused,true);
  assert.ok(!JSON.stringify(state).includes('fixture'));
});

test('侧栏收起时定位底部圆形头像，忽略上方图标和首页建议按钮',()=>{
  const node=(text,width,top,attrs={})=>({innerText:text,getAttribute:name=>attrs[name] ?? null,
    getBoundingClientRect:()=>({left:0,right:width,top,bottom:top+40,width,height:40}),contains:hit=>hit===text});
  const avatar=node('AA',40,748,{'aria-haspopup':'menu'});
  avatar.querySelectorAll=()=>[{textContent:'AA',getBoundingClientRect:()=>({width:24,height:24})}];
  const menu=node('Open profile menu',32,740,{'aria-label':'Open profile menu'});
  const other=node('Store',40,695,{'aria-haspopup':'menu'});
  const inspect=nodes=>vm.runInNewContext(`(${inspectProfileMenu})()`,{
    innerWidth:1200,innerHeight:800,getComputedStyle:()=>({visibility:'visible',borderTopLeftRadius:'50%'}),
    document:{querySelectorAll:()=>nodes,elementFromPoint:(_x,y)=>y===768?'AA':'Open profile menu'}});
  assert.equal(inspect([other,avatar]).point.y,768);
  assert.equal(inspect([other,avatar,menu]).point.profileMenu,true);
  assert.equal(inspect([other]).point,null);
});

test('付款后头像晚于旧 60 秒仍继续，未出现只在整行上限记录截图异常',async()=>{
  for(const delay of [0,90000,Infinity]){
    let clock=0,clickedAt,settingsClicks=0,reads=0;
    const context=vm.createContext({AsyncLocalStorage, AbortController,Date:{now:()=>clock},setTimeout:(fn,ms)=>{clock+=ms;fn();}});
    vm.runInContext(source,context);
    const page={command:async()=>({})};
    context.ensureHomePageForBillingProof=async()=>({page,extra:null});
    context.readSettingsPageState=async()=>false;
    context.readAdsPowerLoginState=async()=>{
      reads++;
      return {profile:{point:clock>=delay?{x:26,y:700}:null,viewport:{width:1200,height:740}}};
    };
    context.mouseClick=async(_page,point)=>{
      assert.ok(clock>=delay);assert.equal(point.y,700);clickedAt=clock;
    };
    context.readSettingsMenuState=async()=>clickedAt!==undefined;
    context.clickAndConfirm=async(_page,text)=>{assert.equal(text,'Settings');settingsClicks++;};
    if(delay===Infinity){
      const result=await context.runWithTaskBudget(() => context.captureAccountBillingProof(page,{debugPort:1}), () => clock < 600000, 600000);
      assert.equal(result.screenshotUrl,'');
      assert.match(result.screenshotError,/超过 10 分钟/);
      assert.equal(clickedAt,undefined);assert.equal(settingsClicks,0);
      assert.ok(clock>=600000&&clock<=600250);
    }else{
      const result=await context.runWithTaskBudget(() => context.openAccountSettings(page,1), () => clock < 600000, 600000);
      assert.equal(result.page,page);assert.equal(settingsClicks,1);
      assert.equal(clickedAt,delay+250);
    }
    assert.ok(reads>0);
  }
});

test('Billing 缩放到 75%，等待慢加载邮箱完整入镜后截图；超时不截图',async()=>{
 for(const readyAt of [90000,Infinity]){
  let clock=0,zoomed=false,captures=0;
  const context=vm.createContext({AsyncLocalStorage,AbortController,Date:{now:()=>clock},
   setTimeout:(fn,ms)=>{clock+=ms;fn();},process:{platform:'darwin'},setBillingBrowserZoom:async()=>{zoomed=true;},readBillingBrowserZoom:async()=>zoomed?0.75:1});
  vm.runInContext(source,context);
  const page={command:async()=>({})};
  context.openAccountSettings=async()=>({page,extra:null});
  context.readBillingPanelState=async()=>({billingOpen:true,ready:zoomed,screenshotReady:zoomed&&clock>=readyAt,layout:'stable'});
  context.clickAndConfirm=async(_page,label,_options,confirm)=>{assert.equal(label,'Billing');assert.equal(await confirm(),true);};
  context.saveViewportScreenshot=async()=>{assert.ok(zoomed&&clock>=readyAt);captures++;return '/api/screenshots/fixture.png';};
  const result=await context.runWithTaskBudget(()=>context.captureAccountBillingProof(page,{jobId:'fixture',index:0,debugPort:1}),()=>clock<600000,600000);
  assert.equal(captures,readyAt===Infinity?0:1);
  if(readyAt===Infinity)assert.match(result.screenshotError,/超过 10 分钟/);
  else{assert.equal(result.screenshotUrl,'/api/screenshots/fixture.png');assert.ok(clock>=90250);}
 }
});


test('设置导航第一次点击无效时 8 秒补点一次，仍使用原整行截止时间',async()=>{
 for(const completesAt of [90000,Infinity]){
  let clock=0,clicks=0;
  const context=vm.createContext({AsyncLocalStorage,AbortController,Date:{now:()=>clock},setTimeout:(fn,ms)=>{clock+=ms;fn();}});
  vm.runInContext(source,context);
  context.clickExactText=async()=>{clicks++;};
  const action=()=>context.clickAndConfirm({},'Billing',{retryNavigation:true},async()=>clock>=completesAt,10000,'等待账单');
  if(completesAt===Infinity)await assert.rejects(context.runWithTaskBudget(action,()=>clock<600000,600000),/超过 10 分钟/);
  else await context.runWithTaskBudget(action,()=>clock<600000,600000);
  assert.equal(clicks,2);
  assert.equal(clock,completesAt===Infinity?600000:completesAt);
 }
});

test('设置已打开或菜单已打开时直接接续，不重复点击头像关闭菜单',async()=>{
 for(const settingsOpen of [true,false]){
  const context=vm.createContext({AsyncLocalStorage,AbortController});vm.runInContext(source,context);
  const page={command:async()=>{}};
  context.ensureHomePageForBillingProof=async()=>({page});
  context.readSettingsPageState=async()=>settingsOpen;
  context.readSettingsMenuState=async()=>true;
  context.evaluate=()=>assert.fail('已有菜单不再找头像');
  let settingsClicks=0;
  context.clickAndConfirm=async(_page,label)=>{assert.equal(label,'Settings');settingsClicks++;};
  await context.openAccountSettings(page,1);
  assert.equal(settingsClicks,settingsOpen?0:1);
 }
});

test('设置导航坐标连续移动时等待稳定后再点，不点击旧坐标',async()=>{
 let clock=0,reads=0,clicked;
 const context=vm.createContext({AsyncLocalStorage,AbortController,Date:{now:()=>clock},setTimeout:(fn,ms)=>{clock+=ms;fn();}});
 vm.runInContext(source,context);
 context.evaluate=async()=>({readyState:'complete',viewport:{width:1200,height:800},point:{x:100,y:[300,340,380,380][Math.min(reads++,3)]}});
 context.mouseClick=async(_page,point)=>{clicked=point;};
 await context.runWithTaskBudget(()=>context.clickExactText({},'Billing',{retryNavigation:true}),()=>clock<600000,600000);
 assert.equal(reads,4);assert.equal(clicked.y,380);
});

test('每秒检查设置按钮，慢加载继续等待，按钮可点且位置稳定才打开', async () => {
  for (const appearsAt of [12000, Infinity]) {
    let clock = 0;
    let opened = false;
    const checks = [];
    const clicks = [];
    const context = vm.createContext({
      AsyncLocalStorage,
      AbortController,
      Date: {now: () => clock},
      setTimeout: (callback, milliseconds) => {
        clock += milliseconds;
        callback();
      },
    });
    vm.runInContext(source, context);
    const page = {command: async () => ({})};
    const settings = {
      innerText: 'Settings',
      getAttribute: (name) => name === 'aria-disabled' && clock === appearsAt ? 'true' : null,
      getBoundingClientRect: () => ({left: 30, top: 620, width: 160, height: 40}),
      contains: () => false,
    };
    context.ensureHomePageForBillingProof = async () => ({page});
    context.readSettingsPageState = async () => opened;
    context.readSettingsMenuState = async () => true;
    context.evaluate = async (_page, expression) => {
      if (expression.includes('inspectSettingsBlankPoint')) return null;
      checks.push(clock);
      return vm.runInNewContext(expression, {
        innerWidth: 1200,
        innerHeight: 800,
        getComputedStyle: () => ({visibility: 'visible'}),
        document: {
          readyState: 'loading',
          querySelectorAll: () => clock < appearsAt ? [] : [settings],
          elementFromPoint: () => clock === appearsAt + 1000 ? {} : settings,
        },
      });
    };
    context.mouseClick = async (_page, {x, y}) => {
      assert.equal(x, 110);
      assert.equal(y, 640);
      clicks.push(clock);
      opened = true;
    };

    const deadline = 16000;
    const run = context.runWithTaskBudget(() => context.openAccountSettings(page, 1), () => true, deadline);
    if (appearsAt === Infinity) {
      await assert.rejects(run, /超过 10 分钟/);
      assert.equal(clock, deadline);
      assert.deepEqual(clicks, []);
    } else {
      await run;
      assert.deepEqual(clicks, [15000]);
    }
    assert.deepEqual(checks, Array.from({length: 16}, (_, index) => index * 1000));
  }
});

test('头像或设置被弹框挡住、以及首次点设置无效时，点击空白后继续打开设置',async()=>{
  for (const stall of ['avatar','settings','transition']) {
    let clock=0, obstructed=stall!=='transition', menu=stall!=='avatar', opened=false;
    const actions=[];
    const context=vm.createContext({AsyncLocalStorage,AbortController,Date:{now:()=>clock},
      setTimeout:(fn,ms)=>{clock+=ms;fn();}});
    vm.runInContext(source,context);
    const page={command:async()=>({})};
    const viewport={width:1200,height:800};
    context.ensureHomePageForBillingProof=async()=>({page});
    context.readSettingsPageState=async()=>opened;
    context.readSettingsMenuState=async()=>menu;
    context.readAdsPowerLoginState=async()=>({profile:{viewport,point:obstructed?null:{x:24,y:700}}});
    context.evaluate=async(_page,expression)=>{
      if(expression.includes('inspectSettingsBlankPoint'))return obstructed?{x:700,y:400}:null;
      return {readyState:'complete',viewport,point:menu&&!obstructed?{x:110,y:650}:null};
    };
    context.mouseClick=async(_page,{x})=>{
      if(x===700){actions.push('空白');obstructed=false;menu=false;return;}
      if(x===24){actions.push('头像');menu=true;return;}
      actions.push('设置');
      if(stall==='transition'&&actions.length===1){obstructed=true;return;}
      opened=true;
    };
    await context.runWithTaskBudget(()=>context.openAccountSettings(page,1),()=>clock<600000,600000);
    assert.deepEqual(actions,stall==='transition'?['设置','空白','头像','设置']:['空白','头像','设置']);
  }
});

test('空白点击避开弹框和交互控件，视口没有安全空白时跳过',()=>{
  const context=vm.createContext({AsyncLocalStorage,AbortController});
  vm.runInContext(source,context);
  const rect={left:200,top:100,right:700,bottom:550,width:500,height:450};
  const modal={getBoundingClientRect:()=>rect};
  const blank={closest:()=>null};
  const control={closest:()=>control};
  let allowBlank=true;
  Object.assign(context,{location:{origin:'https://chatgpt.com',pathname:'/'},innerWidth:900,innerHeight:700,
    getComputedStyle:()=>({visibility:'visible',display:'block',cursor:'auto'}),
    document:{readyState:'complete',querySelectorAll:()=>[modal],elementFromPoint:(x,y)=>allowBlank&&x>700?blank:control}});
  assert.ok(context.inspectSettingsBlankPoint().x>700);
  allowBlank=false;
  assert.equal(context.inspectSettingsBlankPoint(),null);
});

test('账单付款方式弹窗仅点击框外空白一次，首页验证弹窗保持等待', async () => {
  const actions = [];
  const context = vm.createContext({AsyncLocalStorage, AbortController, setTimeout: callback => callback()});
  vm.runInContext(source, context);
  const rect = {left:200, top:100, right:700, bottom:550, width:500, height:450};
  const dialog = {getBoundingClientRect: () => rect, innerText:'Review payment method\nPay now'};
  const link = {closest: () => link};
  const backdrop = {closest: () => null};
  Object.assign(context, {
    location:{origin:'https://chatgpt.com', pathname:'/settings/billing'},
    innerWidth:900, innerHeight:700,
    getComputedStyle:() => ({visibility:'visible', display:'block', cursor:'auto'}),
    document:{
      querySelectorAll: () => [dialog],
      elementFromPoint: (x, y) => x > rect.right ? backdrop : link,
    },
  });
  context.evaluate = async (_page, expression) => vm.runInContext(expression, context);
  context.mouseClick = async (_page, point) => actions.push(point);
  const dismissBillingPopup = context.createOverlayDismissal({}, () => {}, 'billing');
  assert.equal(await dismissBillingPopup(), true);
  assert.equal(await dismissBillingPopup(), false);
  assert.equal(actions.length, 1);
  assert.ok(actions[0].x > rect.right);

  context.location.pathname = '/';
  dialog.innerText = 'Verify your identity with a verification code';
  const dismissHomePopup = context.createOverlayDismissal({}, () => {});
  assert.equal(await dismissHomePopup(), false);
  assert.equal(await dismissHomePopup({allowBlank:true}), false);
  dialog.innerText = 'More relevant, personalized replies';
  assert.equal(await dismissHomePopup(), true);
  assert.equal(actions.length, 2);
});

test('ChatGPT 登录注册路由和未找到账号会立即报未登录，验证页仍提示人工处理', () => {
  const read = (path, text, origin='https://chatgpt.com', showEmail=false, showCode=false) => vm.runInNewContext(
    `(${inspectLoginPage})(${JSON.stringify(LOGIN_SELECTORS)})`, {
      location:{origin, pathname:path}, innerWidth:1200, innerHeight:800,
      getComputedStyle:()=>({visibility:'visible'}),
      document:{readyState:'complete', body:{innerText:text}, querySelectorAll:selector => {
        if (!(showEmail && selector===LOGIN_SELECTORS.email || showCode && selector===LOGIN_SELECTORS.code)) return [];
        return [{getBoundingClientRect:()=>({width:240,height:40})}];
      }},
    });
  assert.throws(()=>assertLoginState(read('/auth/login','Log in or sign up','https://chatgpt.com',true)), /ChatGPT 未登录/);
  assert.throws(()=>assertLoginState(read('/create-account','Create an account','https://auth.openai.com',true)), /ChatGPT 未登录/);
  assert.throws(()=>assertLoginState(read('/log-in','No account found','https://auth.openai.com',true)), /未找到账号/);
  assert.equal(loginStateKind(read('/email-verification','Check your email','https://auth.openai.com',false,true)), 'code');
  assert.equal(loginStateKind(read('/auth/login','Verify you are human')), 'manual');
  assert.equal(loginStateKind(read('/','')), 'loading');
});

test('独立附加任务发现未登录时跳过所有动作并报告原因', async () => {
  const events=[];
  let stopped=0;
  const context=vm.createContext({AsyncLocalStorage,AbortController,resolveAdditionalOptions,initialPostPurchaseResult,
    interruptedPostPurchaseResult,setTimeout,clearTimeout,startAdsPowerProfile:async()=>({debugPort:1}),
    stopAdsPowerProfile:async()=>{stopped++;}});
  vm.runInContext(source,context);
  context.connectChatGptPage=async()=>({command:async()=>{},close(){}});
  context.readAdsPowerLoginState=async()=>assertLoginState({error:'not_signed_in'});
  context.runPostPurchaseActions=async()=>assert.fail('未登录不应继续附加动作');
  const [result]=await context.runAdditionalJob({row:{adsPowerSerialNumber:'fixture',__uiIndex:0},
    options:['screenshot','invoice'],onEvent:event=>events.push(event)});
  assert.equal(stopped,1);
  assert.equal(result.additionalStatus,'failed');
  assert.match(result.screenshotError,/ChatGPT 未登录/);
  assert.match(result.invoiceError,/ChatGPT 未登录/);
  assert.match(events.at(-1).message,/ChatGPT 未登录/);
});

test('续费从账号页进入账单时先消除拒付提示，后续新弹窗也能关闭，保留人工验证和设置面板',async()=>{
  const context=vm.createContext({AsyncLocalStorage,AbortController,setTimeout:callback=>callback()});
  vm.runInContext(source,context);
  const rect={left:250,right:650,top:150,bottom:550,width:400,height:400};
  const modal={innerText:'Pro 100 plan failed to renew\nYour renewal payment was declined.\nTry again',getBoundingClientRect:()=>rect};
  const backdrop={closest:()=>null};
  let visible=true, clicks=0, blocked=false, loaded=false;
  Object.assign(context,{location:{origin:'https://chatgpt.com',pathname:'/settings/account'},innerWidth:900,innerHeight:700,
    getComputedStyle:()=>({visibility:'visible',display:'block',cursor:'auto'}),
    document:{readyState:'complete',querySelectorAll:selector=>selector.startsWith('dialog')?(visible?[modal]:[]):[
      {innerText:'Billing',getAttribute:()=>null,contains:hit=>hit===button,getBoundingClientRect:()=>({left:10,top:300,width:100,height:40})}],
      elementFromPoint:x=>visible?backdrop:x===60?button:null}});
  const button={};
  context.evaluate=async(_,expression)=>vm.runInContext(expression,context);
  context.mouseClick=async(_,point)=>{
    if(!visible){assert.equal(point.x,60);loaded=true;return;}
    assert.ok(point.x<rect.left || point.x>rect.right || point.y<rect.top || point.y>rect.bottom);
    clicks++;
    if(!blocked)visible=false;
  };
  assert.equal(context.inspectSettingsBlankPoint('billing',true),null);
  await context.runWithTaskBudget(async()=>{
    const dismiss=context.createOverlayDismissal({},()=>{},'billing');
    await context.clickAndConfirm({},'Billing',{retryNavigation:true,region:'left',recoverNavigation:async()=>{
      await dismiss();
      return false;
    }},async()=>loaded,3000,'未进入账单');
    assert.equal(clicks,1);
    assert.equal(loaded,true);
    context.location.pathname='/settings/billing';
    visible=true;
    modal.innerText='新的提示';
    assert.equal(await dismiss(),true);
    assert.equal(clicks,2);
    visible=true;
    for(const text of ['Verify your identity','Settings\nSecurity and login\nBilling','验证码']){
      modal.innerText=text;
      assert.equal(await dismiss(),false);
    }
    modal.innerText='提示';
    context.location.pathname='/checkout/';
    assert.equal(await dismiss(),false);
    context.location.pathname='/';
    blocked=true;
    assert.equal(await dismiss(),true);
    assert.equal(await dismiss(),false);
    assert.equal(clicks,4);
  },()=>true,Date.now()+5000,undefined,true);
});

test('续费付款提示内的银行卡单选框不阻止点击遮罩，人工输入和验证仍保留',()=>{
  const ctx=vm.createContext({AsyncLocalStorage,AbortController});
  vm.runInContext(source,ctx);
  let type='radio';
  const dialog={innerText:'Review payment method\nPro 100 plan failed to renew\nPay now',
    getBoundingClientRect:()=>({left:360,right:840,top:122,bottom:591,width:480,height:469}),
    querySelector:selector=>selector.includes('input')&&!selector.includes(':not([type="'+type+'"])')?{}:null};
  Object.assign(ctx,{location:{origin:'https://chatgpt.com',pathname:'/'},innerWidth:1200,innerHeight:744,
    getComputedStyle:()=>({visibility:'visible',display:'block',cursor:'auto'}),
    document:{querySelectorAll:()=>[dialog],elementFromPoint:()=>({closest:()=>null})}});
  assert.equal(ctx.inspectSettingsBlankPoint('renewal',true).y,61);
  for(type of ['password','text','number'])assert.equal(ctx.inspectSettingsBlankPoint('renewal',true),null);
  type='radio';
  dialog.innerText='Verify your identity';
  assert.equal(ctx.inspectSettingsBlankPoint('renewal',true),null);
});

test('续费头像稳定后即点，迟到弹窗持续检测，补点后菜单不出现才直达账单',async()=>{
  for(const mode of ['normal','late','fallback']){
    let clock=0,menu=false,opened=false,blocked=false;
    const clicks=[],routes=[];
    const context=vm.createContext({AsyncLocalStorage,AbortController,loginStateKind,Date:{now:()=>clock},
      setTimeout:(fn,ms)=>{clock+=ms;fn();}});
    vm.runInContext(source,context);
    const page={command:async(method,params)=>{if(method==='Page.navigate'){routes.push(params.url);opened=true;}}};
    const viewport={width:1200,height:800};
    context.ensureHomePageForBillingProof=async()=>({page});
    context.readSettingsPageState=async()=>opened;
    context.readSettingsMenuState=async()=>menu;
    context.readAdsPowerLoginState=async()=>({ready:true,home:true,profile:{viewport,point:blocked?null:{x:24,y:700}}});
    context.evaluate=async(_page,expression)=>expression.includes('inspectSettingsBlankPoint')
      ? blocked?{x:700,y:60}:null : {readyState:'complete',viewport,point:menu?{x:110,y:650}:null};
    context.mouseClick=async(_page,{x})=>{
      clicks.push([x,clock]);
      if(x===24){
        if(mode==='normal') menu=true;
        if(mode==='late' && clicks.length===2) blocked=true;
      } else if(x===700){blocked=false;menu=true;}
      else opened=true;
    };
    await context.runWithTaskBudget(()=>context.openAccountSettings(page,1),()=>true,12000,undefined,true);
    assert.equal(clicks[0][1],150);
    assert.deepEqual(clicks.map(([x])=>x),mode==='normal'?[24,110]:mode==='late'?[24,24,700,110]:[24,24]);
    if(mode!=='normal')assert.equal(clicks[1][1],2300);
    assert.deepEqual(routes,mode==='fallback'?['https://chatgpt.com/settings/billing']:[]);
    assert.ok(clock<6000);
  }
});

test('续费设置入口消失两秒后重新展开菜单，禁用头像只提示一次',async()=>{
  let clock=0,menu=true,opened=false;
  const actions=[],steps=[];
  const context=vm.createContext({AsyncLocalStorage,AbortController,Date:{now:()=>clock},
    setTimeout:(fn,ms)=>{clock+=ms;fn();}});
  vm.runInContext(source,context);
  const page={command:async()=>({})};
  const viewport={width:1200,height:800};
  context.ensureHomePageForBillingProof=async()=>({page});
  context.readSettingsPageState=async()=>opened;
  context.readSettingsMenuState=async()=>menu;
  context.readAdsPowerLoginState=async()=>({profile:{viewport,point:clock<3000?null:{x:24,y:700}}});
  context.evaluate=async(_page,expression)=>{
    if(expression.includes('inspectSettingsBlankPoint'))return null;
    if(expression.includes('Open profile menu'))return clock<3000;
    if(!actions.length)menu=false;
    return {readyState:'complete',viewport,point:menu?{x:110,y:650}:null};
  };
  context.mouseClick=async(_page,{x})=>{
    actions.push(x);
    assert.ok(clock>=3150);
    if(x===24)menu=true;
    else opened=true;
  };
  await context.runWithTaskBudget(()=>context.openAccountSettings(page,1,msg=>steps.push(msg)),()=>true,10000,undefined,true);
  assert.deepEqual(actions,[24,110]);
  assert.equal(steps.filter(s=>s.includes('等待页面启用')).length,1);
});
