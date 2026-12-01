const MAIL_ORIGIN = 'https://mail2.ap1x.xyz';
const emailPattern = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
export class EmailVerificationError extends Error {}

export function validateMailAccess(row) {
  const email = String(row?.email || '').trim().toLowerCase();
  const value = String(row?.mailAccess || '');
  // 实际导入串末尾还可能带恢复邮箱；账号取首字段，不能把凭据中的其他邮箱误当成第二个登录账号。
  const account = value.includes('----') ? value.split('----',1)[0].trim().toLowerCase()
    : value.trim().match(/^(?:账号|邮箱|email)\s*[:：]\s*([^\s|]+)\s*(?:\||$)/i)?.[1]?.toLowerCase();
  if (!email || !value || account !== email) throw Error('mailAccess 首字段与本行邮箱不一致');
  return {email, value};
}

export function isOpenAiCodeMail(item) {
  const sender = String(item.sender || '').trim();
  const addresses = sender.match(emailPattern) || [];
  return addresses.length === 1 && /@(?:[a-z0-9-]+\.)*openai\.com$/i.test(addresses[0])
    && /^(?:Your temporary ChatGPT (?:login|verification) code|Your OpenAI verification code)$/i.test(String(item.subject || '').trim());
}

export function eligibleMailCode(item, requestedAt, now, baseline) {
  // 网站只显示分钟。按该分钟与请求时间是否重叠筛选，重发时另用旧邮件 ID 排除同一分钟的旧信。
  if (!item?.id || baseline.has(item.id) || !isOpenAiCodeMail(item)
    || !Number.isFinite(item.receivedAt) || item.receivedAt + 60000 <= requestedAt || item.receivedAt > now) return '';
  const matches = [...new Set(String(item.body || '').match(/\b\d{6}\b/g) || [])];
  return matches.length === 1 ? matches[0] : '';
}

// 以下两个函数只读取当前 DOM；返回值含邮件正文时仅在任务闭包内使用，禁止传入日志或通用超时错误。
export function inspectEmailChallenge(email, action = 'state') {
  if (location.origin !== 'https://auth.openai.com' || location.pathname !== '/email-verification') return {stage:'unavailable'};
  const visible = node => {const r=node.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(node).visibility!=='hidden';};
  const text = node => String(node.innerText || node.textContent || '').trim();
  const body = document.body?.innerText || '';
  const accounts = [...new Set((body.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)||[]).map(s=>s.toLowerCase()))];
  const inputs = [...document.querySelectorAll('input')].filter(n=>visible(n)&&!n.disabled&&!n.readOnly
    && (n.autocomplete==='one-time-code'||n.name==='code'||n.inputMode==='numeric'
      || [...(n.labels||[])].some(label=>text(label)==='Code')));
  const input = inputs.length===1?inputs[0]:null;
  const labels = {resend:'Resend email',submit:'Continue'};
  const buttons = [...document.querySelectorAll('button,a,[role="button"]')].filter(n=>visible(n)&&text(n)===labels[action]);
  const node = action==='input'?input:buttons.length===1?buttons[0]:null;
  const r=node?.getBoundingClientRect();
  return {stage:'email',accountMatches:accounts.length===1&&accounts[0]===email,accountPresent:accounts.length>0,
    point:r&&!node.disabled&&node.getAttribute('aria-disabled')!=='true'?{x:r.left+r.width/2,y:r.top+r.height/2}:null,
    viewport:{width:innerWidth,height:innerHeight},inputLength:String(input?.value||'').length,
    invalid:input?.getAttribute('aria-invalid')==='true'||[...document.querySelectorAll('[role="alert"]')].filter(visible).some(n=>/invalid|incorrect|expired/i.test(text(n)))};
}

export function inspectMailbox(email, action = 'state', id = '') {
  if (location.origin !== 'https://mail2.ap1x.xyz') return {stage:'unavailable'};
  const visible = node => {if(!node)return false;const r=node.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(node).visibility!=='hidden';};
  const text = selector => String(document.querySelector(selector)?.textContent||'').trim();
  const input=document.querySelector('#pasteInput'),provider=document.querySelector('#providerSelect');
  const account=text('#mailAccountTitle').toLowerCase();
  const refresh=document.querySelector('#refreshMailButton');
  const hint=text('#mailFetchHint');
  const loaded=visible(refresh)&&!refresh.disabled&&/已一次性加载\s*\d+\s*封邮件/.test(hint);
  const rows=[...document.querySelectorAll('#mailList .mail-item')];
  const items=rows.map(n=>({id:n.getAttribute('data-message-id'),subject:n.querySelector('.mail-item-title')?.textContent||'',sender:n.querySelector('.mail-item-meta')?.textContent||''}));
  const selectors={input:'#pasteInput',provider:'#providerSelect',enter:'#importPasteButton',refresh:'#refreshMailButton',plain:'#plainModeButton'};
  const topRow=rows[0];
  const node=action==='open'
    ? (topRow?.getAttribute('data-message-id')===id ? topRow.querySelector('.mail-item-open') : null)
    : document.querySelector(selectors[action]||'#mailViewer');
  const r=visible(node)?node.getBoundingClientRect():null;
  const selected=rows.filter(n=>n.classList.contains('is-active'));
  const date=text('#mailTime').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2})$/);
  // 按当前 Profile 的浏览器时区解析显示时间，不套用 Node 所在机器的时区。
  let receivedAt=null;
  if(date){const [y,m,d,h,min]=date.slice(1).map(Number);const value=new Date(y,m-1,d,h,min);
    if(value.getFullYear()===y&&value.getMonth()===m-1&&value.getDate()===d&&value.getHours()===h&&value.getMinutes()===min)receivedAt=value.getTime();}
  return {stage:loaded?'loaded':visible(input)?'entry':'unavailable',accountMatches:account===email,
    // 加载时标题可能还是“选择账号”；占位内容不是其他账号，不能在输入前报串号。
    accountMismatch:visible(refresh)&&account.includes('@')&&account!==email,busy:Boolean(refresh?.disabled),failed:/失败|错误/.test(hint),
    provider:provider?.value,providerIndex:provider?[...provider.options].findIndex(n=>n.value==='outlook'):-1,
    point:r&&!node.disabled?{x:r.left+r.width/2,y:r.top+r.height/2}:null,viewport:{width:innerWidth,height:innerHeight},items,
    detail:action==='detail'?{id:selected.length===1?selected[0].getAttribute('data-message-id'):'',subject:text('#mailViewerTitle'),sender:text('#mailSender'),receivedAt,
      plain:document.querySelector('#plainModeButton')?.classList.contains('is-active')===true,body:document.querySelector('#mailBody')?.innerText||''}:undefined};
}

export async function verifyEmailChallenge(driver, row, requestedAt) {
  let email,value;
  try {({email,value}=validateMailAccess(row));} catch {throw new EmailVerificationError('mailAccess 首字段与本行邮箱不一致');}
  let phase='核对邮箱验证页面';
  const step=message=>{phase=message;driver.onStep(`2FA：${message}`);};
  const assertActive=()=>{if(!driver.isActive())throw Error('邮箱验证超过任务剩余时间');};
  const wait=async(read,accept)=>{while(driver.isActive()){const state=await read();assertActive();if(accept(state))return state;await driver.sleep(250);}assertActive();};
  const auth=async(action)=>{const state=await driver.auth(email,action);if(state.stage==='email'&&state.accountPresent&&!state.accountMatches)throw new EmailVerificationError('验证页与本行邮箱不一致');return state.accountMatches?state:{...state,point:null};};
  const mailbox=async(action,id)=>{const state=await driver.mail(email,action,id);if(state.accountMismatch)throw new EmailVerificationError('邮箱列表账号与本行不一致');if(state.failed)throw new EmailVerificationError('邮箱网站报告读取失败');return state;};
  const click=async(read,side,beforeClick=()=>{})=>wait(async()=>{
    const a=await read();if(!a.point)return false;
    const {x,y}=a.point;
    if(x<0||y<0||x>a.viewport.width||y>a.viewport.height){await driver.scroll(side,a);return false;}
    await driver.sleep(250);const b=await read();
    if(!b.point||Math.abs(x-b.point.x)>2||Math.abs(y-b.point.y)>2)return false;
    assertActive();beforeClick();await driver.click(side,b.point);return true;
  },Boolean);
  const refresh=async()=>{
    await click(()=>mailbox('refresh'),'mail');
    // 点击后短暂防抖，随后必须以加载完成文案和刷新按钮恢复为判据；业务上限仍是整行预算。
    await driver.sleep(500);
    return wait(()=>mailbox(),s=>s.stage==='loaded'&&s.accountMatches&&!s.busy);
  };
  try {
    await wait(()=>auth(),s=>s.stage==='email'&&s.accountMatches);
    step('创建本行邮箱读取标签');
    await driver.open();
    step('等待邮箱读取网站输入框');
    await wait(()=>mailbox('input'),s=>Boolean(s.point));
    const provider=await wait(()=>mailbox('provider'),s=>s.providerIndex>=0&&Boolean(s.point));
    if(provider.provider!=='outlook'){
      step('选择 Outlook 邮箱类型');
      await driver.chooseProvider();
      if((await mailbox()).provider!=='outlook')throw new EmailVerificationError('Outlook 邮箱类型的键盘选择未被页面接受');
    }
    step('输入本行邮箱读取字符串');
    await click(()=>mailbox('input'),'mail');await driver.type('mail',value);
    step('进入邮件列表并核对邮箱');
    await click(()=>mailbox('enter'),'mail');
    let state=await wait(()=>mailbox(),s=>s.stage==='loaded'&&s.accountMatches);
    const baseline=new Set();
    if(!Number.isFinite(requestedAt)){
      // 接手已经打开的验证页时没有初次发信时间，先记下现有邮件再重发一次。
      for(const item of (await refresh()).items)baseline.add(item.id);
      step('重新发送邮箱验证码');
      await driver.activate('auth');
      await click(()=>auth('resend'),'auth',()=>{requestedAt=driver.now();});
      await driver.activate('mail');
      state=await refresh();
    }
    step('查找本次 OpenAI 验证邮件');
    const inspected=new Set();
    let code='';
    while(driver.isActive()&&!code){
      // 网站将最新邮件放在第一条。第一条不合格时只刷新，避免点开位于下方的旧验证码。
      const item=state.items[0];
      if(item?.id&&!baseline.has(item.id)&&!inspected.has(item.id)&&isOpenAiCodeMail(item)){
        await click(()=>mailbox('open',item.id),'mail');
        await click(()=>mailbox('plain'),'mail');
        const detail=await wait(()=>mailbox('detail'),s=>s.detail?.id===item.id&&s.detail.plain);
        code=eligibleMailCode(detail.detail,requestedAt,driver.now(),baseline);
        inspected.add(item.id);
      }
      // 刷新限频只用于降低邮箱请求频率，不构成新的阶段结束时限。
      if(!code){
        await driver.sleep(3000);
        state=await refresh();
      }
    }
    assertActive();step('填写本次邮箱验证码并确认通过');await driver.activate('auth');
    await click(()=>auth('input'),'auth');await driver.type('auth',code);
    if((await auth()).inputLength!==6)throw Error('邮箱验证码输入未完成');
    await click(()=>auth('submit'),'auth');
    await wait(async()=>{const state=await auth();if(state.invalid)throw Error('邮箱验证码被拒绝');return driver.authenticator();},
      s=>['disabled','enabled','intro','setup','verify'].includes(s.stage));
    driver.onStep('2FA：邮箱验证通过，继续验证器设置');
  } catch(error) {
    // 只传递本模块固定文案；原始 CDP / 页面异常可能含邮件或 OAuth 字符串，不进入服务日志。
    throw error instanceof EmailVerificationError?error:new EmailVerificationError(`${phase}未完成，请检查当前页面和网络`);
  } finally {await driver.close();}
}

export function createEmailVerificationDriver({page,debugPort,isActive,onStep,readAuthenticator,connectCdp,getTargets,evaluate,mouseClick,typeWithKeyboard,clearFocusedField,dispatchKey,sleep}) {
  let mailPage,targetId,authTargetId;
  const active=()=>{if(!isActive())throw Error('任务已结束');};
  const inspect=(target,fn,args)=>evaluate(target,`(${fn.toString()})(...${JSON.stringify(args)})`,false,3000);
  const command=async(target,method,args)=>{
    try{return await target.command(method,args);}catch{throw new EmailVerificationError(`邮箱标签控制失败（${method}）`);}
  };
  return {
    isActive,onStep,now:Date.now,sleep,authenticator:readAuthenticator,
    auth:async(email,action)=>(await inspect(page,inspectEmailChallenge,[email,action]).catch(()=>null))||{stage:'unavailable'},
    mail:async(email,action,id)=>(await inspect(mailPage,inspectMailbox,[email,action,id]).catch(()=>null))||{stage:'unavailable'},
    async open(){
      active();const {targetInfo}=await command(page,'Target.getTargetInfo');authTargetId=targetInfo.targetId;
      const created=await command(page,'Target.createTarget',{url:'about:blank',...(targetInfo.browserContextId?{browserContextId:targetInfo.browserContextId}:{})});targetId=created.targetId;
      while(isActive()){
        const target=(await getTargets(debugPort).catch(()=>[])).find(t=>t.id===targetId&&t.webSocketDebuggerUrl);
        if(target){mailPage=await connectCdp(target.webSocketDebuggerUrl).catch(()=>null);if(mailPage)break;}await sleep(250);
      }
      active();await command(mailPage,'Page.enable');await command(mailPage,'Runtime.enable');
      const navigation=await command(mailPage,'Page.navigate',{url:MAIL_ORIGIN+'/'});
      if(navigation?.errorText)throw new EmailVerificationError('邮箱读取网站导航失败，请检查该 Profile 的网络');
    },
    async activate(side){active();await command(page,'Target.activateTarget',{targetId:side==='mail'?targetId:authTargetId});},
    click:(side,point)=>{active();return mouseClick(side==='mail'?mailPage:page,point);},
    scroll:(side,state)=>{active();return(side==='mail'?mailPage:page).command('Input.dispatchMouseEvent',{type:'mouseWheel',x:Math.max(1,Math.min(state.viewport.width-20,state.point.x)),y:state.viewport.height/2,deltaX:0,deltaY:state.point.y<0?-300:300});},
    async chooseProvider(){
      active();
      // 使用与现有 Stripe 下拉框一致的聚焦和逐字键盘选择，避免打开系统弹出菜单后 CDP 按键被吞。
      const focused=await evaluate(mailPage,`(()=>{if(location.origin!==${JSON.stringify(MAIL_ORIGIN)})return false;const n=document.querySelector('#providerSelect');n?.focus();return n&&document.activeElement===n;})()`,false);
      if(!focused)throw new EmailVerificationError('邮箱类型下拉框未就绪');
      await dispatchKey(mailPage,'Home','Home',36);await typeWithKeyboard(mailPage,'Microsoft',{intervalMilliseconds:100});
      await dispatchKey(mailPage,'Enter','Enter',13);await dispatchKey(mailPage,'Tab','Tab',9);await sleep(300);
    },
    async type(side,value){
      active();const target=side==='mail'?mailPage:page,origin=side==='mail'?MAIL_ORIGIN:'https://auth.openai.com';
      const selector=side==='mail'?'#pasteInput':'input[autocomplete="one-time-code"],input[name="code"],input[inputmode="numeric"]';
      const readField=()=>evaluate(target,`(()=>{
        if(location.origin!==${JSON.stringify(origin)}||(${side==='auth'}&&location.pathname!=='/email-verification'))return null;
        const fields=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(n=>n.getClientRects().length&&!n.disabled&&!n.readOnly);
        const field=fields.length===1?fields[0]:null;
        if(!field)return null;
        return {focused:field===document.activeElement,length:field.value.length,accepted:field.value===${JSON.stringify(value)}};
      })()`,false);
      const state=await readField();
      if(!state?.focused)throw new EmailVerificationError('指定的邮箱验证输入框未取得焦点');
      if(!state.accepted){
        if(state.length)await clearFocusedField(target,state.length);
        // F 列按用户指定整串输入，避免长 OAuth 字符串逐键输入时丢字。验证码仍逐字符输入。
        if(side==='mail')await command(target,'Input.insertText',{text:value});
        else await typeWithKeyboard(target,value,{intervalMilliseconds:100});
      }
      await dispatchKey(target,'Tab','Tab',9);
      await sleep(250);
      if(!(await readField())?.accepted)throw new EmailVerificationError(side==='mail'?'邮箱网站没有完整接收 F 列字符串':'验证页没有完整接收六位验证码');
    },
    async close(){try{if(targetId)await page.command('Target.closeTarget',{targetId}).catch(()=>{});}finally{mailPage?.close();}},
  };
}
