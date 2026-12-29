import {profileStep} from './account-profile.mjs';
import {preparePageInput} from './page-focus.mjs';
import {setTimeout as wait} from 'node:timers/promises';
import {startAdsPowerProfile,stopAdsPowerProfile} from './adspower.mjs';
import {getMoreLoginActivePort, moreLoginConnection, readMoreLoginEmail, startMoreLoginProfile, stopMoreLoginProfile, validMoreLoginSerial} from './morelogin.mjs';
import {inspectProfileMenu} from './login-state.mjs';

// 本机调试端口只能服务一条账号任务，接口返回相同端口时停止后来的任务。
const inUseAccountPorts = new Set();

// 只复用当前编号下的登录页或首页。其他站点、付款页和已有对话都保持原样。
export function accountTarget(targets) {
  const candidates = targets.filter(item => {
    if (item.type !== 'page') return false;
    try {
      const url = new URL(item.url);
      return url.origin === 'https://chatgpt.com' && (url.pathname === '/' && !url.hash || url.pathname === '/auth/login')
        || url.origin === 'https://auth.openai.com' && /^\/(?:log-in|login|email-verification|mfa)(?:\/|$)/.test(url.pathname);
    } catch { return false; }
  });
  return candidates[0];
}

const validSerial = value=>typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value);
const validEmail = value=>typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

function accountConnection(input) {
  if (input.rechargeType === 'morelogin') return {...moreLoginConnection(input),rechargeType:'morelogin'};
  if (input.rechargeType !== undefined && input.rechargeType !== 'ads') throw new Error('不支持此浏览器');
  const apiBase = input.apiBase || process.env.ADSPOWER_API_BASE || 'http://127.0.0.1:50325';
  if (typeof apiBase !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/?$/.test(apiBase)) throw new Error('接口地址无效');
  return {apiBase:new URL(apiBase).origin,apiKey:input.apiKey || process.env.ADSPOWER_API_KEY || ''};
}

export function accountConfig(input) {
  const serialNumber = input?.serialNumber;
  if (!(input.rechargeType === 'morelogin' ? validMoreLoginSerial : validSerial)(serialNumber)) throw new Error('编号无效');
  const email = input.email;
  if (email !== undefined && !validEmail(email)) throw new Error('邮箱格式无效');
  return {serialNumber,email,...accountConnection(input)};
}

export async function findAccountRows(serials,{apiBase,apiKey},signal) {
  const headers = {'Content-Type':'application/json',...(apiKey ? {Authorization:'Bearer ' + apiKey} : {})};
  const response = await fetch(apiBase + '/api/v2/browser-profile/list',{
    method:'POST',headers,body:JSON.stringify({profile_no:serials,page:1,limit:serials.length}),signal,redirect:'error',
  });
  const {code,data,msg,message} = await response.json().catch(()=>null) || {};
  if (!response.ok || code !== 0 || !Array.isArray(data?.list)) {
    // 只按固定类别反馈，不能回显客户端原始响应中的环境资料。
    const detail = String(msg || message || '');
    const limited = response.status===429 || Number(code)===429 || /too many requests?|rate limit|frequen|频繁|限流|请求过快/i.test(detail);
    const denied = [401,403].includes(response.status) || /unauthoriz|forbidden|api[ _-]?key|权限|密钥/i.test(detail);
    const reason = limited ? 'AdsPower 查询过于频繁' : denied ? '请检查 AdsPower 接口密钥和权限'
      : response.status>=500 ? 'AdsPower 服务暂时不可用' : 'AdsPower 环境列表返回异常，请检查客户端版本和接口设置';
    throw Object.assign(Error(reason),{notice:reason,retryable:limited || (!denied && response.status>=500)});
  }
  const requested = new Set(serials);
  const matches = new Map();
  for (const profile of data.list) {
    const serial = String(profile?.profile_no ?? '');
    if (!requested.has(serial)) continue;
    // 接口会返回完整环境资料。只投影环境编号和账号邮箱，禁止把其他字段带回页面。
    const email = typeof profile.username === 'string' ? profile.username.trim() : '';
    const result = matches.has(serial) ? {lookupError:'找到多个同编号窗口，无法确认邮箱'}
      : validEmail(email) ? {email} : {lookupError:'该环境的账号字段没有可用邮箱'};
    matches.set(serial,result);
  }
  return serials.map(serial=>({serial,...(matches.get(serial) || {lookupError:'未找到对应的 AdsPower 环境'})}));
}

const isLocalAccountRequest = request => /^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')
  && (!request.headers.origin || request.headers.origin === 'http://' + request.headers.host);

export async function handleAccountLookup({request,response,parseBody,send,pause=wait}) {
  response.setHeader('Cache-Control','no-store');
  if (!isLocalAccountRequest(request)) return send(response,403,{error:'请从本机控制台打开'});
  let serials, connection;
  try {
    const input = await parseBody(request);
    serials = input.serials;
    if (!Array.isArray(serials) || !serials.length || serials.length > 100
        || !serials.every(validSerial) || new Set(serials).size !== serials.length) throw new Error('编号列表无效');
    connection = accountConnection(input);
  } catch { return send(response,400,{error:'请检查编号列表和本机接口地址'}); }
  const controller = new AbortController();
  response.once('close',()=>controller.abort());
  // 仅重试只读列表查询，共享原来的 15 秒上限。改动输入后立即取消旧请求和等待。
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
  const delays = [1500,3000];
  try {
    for (let attempt=0; ; attempt++) {
      let rows;
      try {
        signal.throwIfAborted();
        rows = await findAccountRows(serials,connection,signal);
      } catch (error) {
        const temporary = error.retryable || error.cause?.code==='ECONNRESET' || error.cause?.code==='UND_ERR_SOCKET';
        if (!temporary || attempt>=delays.length || signal.aborted) throw error;
        await pause(delays[attempt],undefined,{signal});
        continue;
      }
      if (!response.destroyed) send(response,200,{rows});
      return;
    }
  } catch (error) {
    if (controller.signal.aborted || response.destroyed) return;
    const notice = signal.aborted ? 'AdsPower 环境查询超时' : error.notice || '无法连接 AdsPower，请检查客户端和本地接口地址';
    send(response,502,{error:notice});
  }
}

async function activePort(options) {
  if (options.rechargeType === 'morelogin') return getMoreLoginActivePort(options);
  const {serialNumber,apiBase,apiKey,signal} = options;
  const response = await fetch(apiBase + '/api/v1/browser/active?serial_number=' + serialNumber, {
    headers:apiKey ? {Authorization:'Bearer ' + apiKey} : {}, signal, redirect:'error',
  });
  const {code,data} = await response.json();
  if (!response.ok || code !== 0 || !data?.status) throw new Error();
  if (data.status === 'Inactive') return null;
  const port = String(data.debug_port || data.ws?.puppeteer?.match(/127\.0\.0\.1:(\d+)/)?.[1] || '');
  if (data.status !== 'Active' || !/^\d{1,5}$/.test(port) || Number(port)>65535) throw new Error();
  return port;
}

const prompts = {
  not_signed_in:'请在对应窗口登录',
  session_expired:'会话已过期，请在对应窗口重新登录',
  login_again:'请在对应窗口重新登录',
  check_verification:'请切到对应窗口的登录标签完成安全验证',
  invalid_code:'验证码有误，请在对应窗口核对',
  invalid_credentials:'登录资料有误，请在对应窗口核对',
};

// 只在官网访客首页找独立的登录入口，不碰认证表单、第三方登录和注册按钮。
export function inspectEntry(leftOnly = false) {
  if (!['https://chatgpt.com','https://auth.openai.com'].includes(location.origin)) return {};
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  if ([...document.querySelectorAll('input[type=password]')].some(visible)) return {prompt:'请在对应窗口输入密码'};
  if ([...document.querySelectorAll('input[type=email],input[name=email]')].some(visible)) return {prompt:'请在对应窗口输入邮箱'};
  if (location.origin !== 'https://chatgpt.com' || location.pathname !== '/' || location.hash ||
      document.visibilityState !== 'visible' || [...document.querySelectorAll('dialog[open],[role=dialog]')].some(visible)) return {};
  const left = [], right = [];
  for (const node of document.querySelectorAll('button,a,[role=button]')) {
    if (!visible(node) || node.disabled || node.getAttribute('aria-disabled') === 'true' ||
        !/^(log in|login|sign in|登录)$/i.test((node.innerText || '').trim())) continue;
    const box = node.getBoundingClientRect();
    const x = box.left + box.width/2, y = box.top + box.height/2;
    if (x <= 0 || x >= innerWidth || y <= 0 || y >= innerHeight || !node.contains(document.elementFromPoint(x,y))) continue;
    if (x < innerWidth/3 && y > innerHeight*0.65) left.push({x,y});
    if (x > innerWidth/2 && y < Math.min(200,innerHeight)) right.push({x,y});
  }
  const points = left.length || leftOnly ? left : right;
  return points.length === 1 ? {point:points[0]} : {};
}

// 读取官网登录控件，返回识别结果和坐标，避免把页面中的邮箱或验证数据带出。
export function inspectEmailStep(expected, expectedPassword = '') {
  const home = location.origin === 'https://chatgpt.com' && location.pathname === '/' && !location.hash;
  const login = location.origin === 'https://chatgpt.com' && location.pathname === '/auth/login'
    || location.origin === 'https://auth.openai.com' && /^\/(?:log-in|login)\/?$/.test(location.pathname);
  const auth = location.origin === 'https://auth.openai.com';
  if (document.visibilityState !== 'visible') return {};
  if (!home && !login && !auth) return {};

  const visible = node=>node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
  const shown = (scope,selector)=>[...scope.querySelectorAll(selector)].filter(visible);
  const point = node=>{
    if (!node || node.disabled || node.getAttribute('aria-disabled') === 'true') return null;
    const box = node.getBoundingClientRect();
    const x = box.left + box.width/2, y = box.top + box.height/2;
    if (x <= 0 || x >= innerWidth || y <= 0 || y >= innerHeight || !node.contains(document.elementFromPoint(x,y))) return null;
    return {x,y};
  };
  const expectedEmail = expected.toLowerCase();
  const hasVisibleEmail = ()=> (document.body?.innerText || '').toLowerCase().split(/\s+/).includes(expectedEmail);
  const passwords = shown(document,'input[type="password"]');
  if (auth && passwords.length) {
    const passwordEmailMatches = hasVisibleEmail() || shown(document,'input[type="email"],input[autocomplete="username"]')
      .some(field=>field.value?.trim().toLowerCase() === expectedEmail);
    const field = passwords.length === 1 ? passwords[0] : null;
    const form = field?.closest('form');
    const buttons = shown(form || document,'button,[role="button"]').filter(button=>
      /^(continue|next|继续|下一步)$/i.test((button.innerText || '').trim()));
    return {
      next:true,
      passwordReady:true,
      passwordEmailMatches,
      passwordField: field && !field.readOnly ? point(field) : null,
      passwordSubmit: buttons.length === 1 ? point(buttons[0]) : null,
      passwordEmpty: !field || !String(field.value || ''),
      passwordFocused: Boolean(field && document.activeElement === field),
      passwordMatched: Boolean(expectedPassword && field && field.value === expectedPassword),
      passwordInvalid: field?.getAttribute('aria-invalid') === 'true',
    };
  }
  // 邮箱验证可能直接在首页弹窗中显示，邮箱与操作按钮必须属于同一个可见弹窗。
  const dialogSelector = 'dialog[open],[role="dialog"],[aria-modal="true"]';
  const dialogs = home ? shown(document,dialogSelector) : [];
  const inboxScope = auth ? document : dialogs.length === 1 ? dialogs[0] : null;
  if (inboxScope && shown(inboxScope,'h1,h2,[role="heading"]').some(node=>
    /^(check your inbox|请查收邮件|查看收件箱)$/i.test(node.innerText.trim()))) {
    const tokens = ((auth ? document.body : inboxScope)?.innerText || '').toLowerCase().split(/\s+/);
    const hasAccount = tokens.includes(expectedEmail);
    const otherAccount = tokens.some(token=>token !== expectedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(token));
    const choices = shown(inboxScope,'button,a,[role="button"]').filter(node=>
      /^(continue with password|使用密码继续|改用密码继续)$/i.test(node.innerText.trim()));
    return {next:true,inbox:true,otherAccount,
      inboxPage:[location.origin,location.pathname,globalThis.performance?.timeOrigin].join('|'),
      passwordChoice:hasAccount && !otherAccount && choices.length === 1 ? point(choices[0]) : null};
  }
  const loginDialogs = dialogs.filter(dialog=>
    shown(dialog,'h1,h2,[role="heading"]').some(heading=>/^(log in or sign up|登录或注册)$/i.test(heading.innerText.trim())));
  const scope = home ? (loginDialogs.length === 1 ? loginDialogs[0] : null) : document;
  const fields = home && !scope ? [] : shown(scope,'input[type="email"],input[name="email"]');
  const next = shown(document,'input[type="password"],input[autocomplete="one-time-code"]').length > 0
    || (auth && /^\/(?:email-verification|mfa|log-in\/password)(?:\/|$)/.test(location.pathname));
  if (!scope || (!home && !login) || fields.length !== 1) return {next,home,
    verification:auth && /^\/mfa(?:\/|$)/.test(location.pathname)};
  const field = fields[0];
  const form = field.closest('form');
  const buttons = shown(form || scope,'button,[role="button"]').filter(button=>/^(continue|继续)$/i.test(button.innerText.trim()));
  const submit = buttons.length === 1 ? point(buttons[0]) : null;
  const fieldPoint = !field.readOnly ? point(field) : null;
  const value = field.value;
  const missingDot = expected.length === value.length + 1 && expected.split('').some((character,index)=>
    character === '.' && value === expected.slice(0,index)+expected.slice(index+1));
  return {next,field:fieldPoint,submit,empty:!value,matched:value === expected,missingDot,
    focused:document.activeElement === field};
}

const navigationInterrupted = error=>/execution context was destroyed|cannot find context|inspected target navigated/i.test(error.message);
const samePoint = (a,b)=>a && b && Math.hypot(a.x-b.x,a.y-b.y) < 2;

// 每行跨登录和人工验证阶段共用记录。换文档、路由或经过密码框才算新一轮，按钮短暂消失不重置。
function passwordChoiceTracker() {
  let previous, clickedPage, count = 0;
  return async (state,page,{browser,signal,report})=>{
    if (state.passwordReady) clickedPage = undefined;
    const key = state.inboxPage || 'inbox';
    const stable = previous?.key === key && samePoint(previous.point,state.passwordChoice);
    previous = state.inbox ? {key,point:state.passwordChoice} : undefined;
    if (!state.inbox || state.otherAccount || !state.passwordChoice) return false;
    if (clickedPage === key || count >= 2) {
      report('waiting',count >= 2 ? '已两次选择使用密码继续，请核对验证页面' : '已点使用密码继续，等待密码框');
    } else if (stable) {
      signal.throwIfAborted();
      clickedPage = key;
      count++;
      await browser.mouseClick(page,state.passwordChoice);
      report('waiting',count === 1 ? '已点使用密码继续，等待密码框' : '再次出现收件箱，已点使用密码继续');
    } else report('waiting','已识别使用密码继续，正在核对按钮位置');
    return true;
  };
}

async function waitForPasswordEntry(page,options) {
  const {readForm,signal,report,pause,trackChoice} = options;
  for (;;) {
    signal.throwIfAborted();
    const state = await readForm();
    signal.throwIfAborted();
    if (state.otherAccount) return '验证页面的邮箱与当前行不一致，已停止';
    const handled = await trackChoice(state,page,options);
    if (state.passwordReady || state.verification || state.avatar || state.allSet) return '';
    if (!handled) report('waiting','等待使用密码继续按钮，每 3 秒检查一次');
    await pause(3000,undefined,{signal});
  }
}

async function fillConfiguredPassword(page,{verificationPassword,signal,report,browser,pause,readForm}) {
  // 只提交一次设置中的密码；不把密码写入步骤文案或失败原因。
  let previous, typed = false, submitted = false;
  for (;;) {
    signal.throwIfAborted();
    const state = await readForm();
    signal.throwIfAborted();
    if (state.avatar || state.verification || state.allSet) return '';
    if (!state.passwordReady) return '';
    if (typed && state.passwordInvalid) return '密码验证被拒绝，请检查设置中的身份验证密码';
    if (!state.passwordField) {
      report('waiting','等待密码输入框');
      await pause(1000,undefined,{signal});
      continue;
    }
    if (!typed) {
      if (samePoint(previous?.passwordField,state.passwordField)) {
        await browser.mouseClick(page,state.passwordField);
        const focused = await readForm();
        if (!focused.passwordFocused || !samePoint(state.passwordField,focused.passwordField)) {
          return '密码输入框已变化，请重新核对';
        }
        if (!focused.passwordEmpty) await browser.clearFocusedField(page, Math.max(8, verificationPassword.length));
        await browser.typeWithKeyboard(page, verificationPassword, {intervalMilliseconds:100});
        await browser.dispatchKey(page,'Tab','Tab',9);
        typed = true;
        previous = undefined;
        report('waiting','已输入设置中的身份验证密码');
        continue;
      }
      previous = state;
    } else if (!submitted) {
      const confirmed = await readForm();
      if (!confirmed.passwordMatched) return '密码输入未被页面接受';
      if (!confirmed.passwordSubmit) {
        report('waiting','等待密码页下一步按钮');
        await pause(1000,undefined,{signal});
        continue;
      }
      if (samePoint(previous?.passwordSubmit,confirmed.passwordSubmit)) {
        await browser.mouseClick(page,confirmed.passwordSubmit);
        submitted = true;
        report('waiting','已点击下一步，等待登录结果');
        return '';
      }
      previous = confirmed;
    } else return '';
    await pause(1000,undefined,{signal});
  }
}

async function continueAfterPassword(page, options) {
  if (!options.verificationPassword) return '';
  return fillConfiguredPassword(page, options);
}

// 账号任务只认当前官网标签的个人菜单或折叠头像，普通套餐文字和升级按钮不算。
const avatarExpression = `location.origin === 'https://chatgpt.com' && (${inspectProfileMenu.toString()})().point?.priority > 0`;

// 仅匹配官网首页的完成确认页，普通 Continue、验证码表单和对话内容不能触发刷新。
function isAccountAllSet() {
  if (location.origin !== 'https://chatgpt.com' || location.pathname !== '/' || location.hash) return false;
  const text = document.body?.innerText || '';
  if (!/^\s*you['’]re all set\s*$/im.test(text) || !/by continuing, you agree to our terms/i.test(text.replace(/\s+/g,' '))) return false;
  const visible = node=>node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  if ([...document.querySelectorAll('input,textarea,[contenteditable="true"]')].some(visible)) return false;
  return [...document.querySelectorAll('button,[role="button"]')].some(node=>visible(node) && /^continue$/i.test(node.innerText.trim()));
}

const allSetExpression = `(${isAccountAllSet.toString()})()`;

export async function submitAccountEmail(page, {email,verificationPassword='',signal,report,browser,pause=wait,trackChoice=passwordChoiceTracker(),onAvatar=()=>{}}) {
  const read = expression=>browser.evaluate(page,expression).catch(error=>{
    if (navigationInterrupted(error)) return {};
    throw error;
  });
  const readForm = async()=>{
    const state = await read(`${allSetExpression} ? {allSet:true} : ${avatarExpression} ? {avatar:true} : (${inspectEmailStep.toString()})(${JSON.stringify(email)}, ${JSON.stringify(verificationPassword || '')})`);
    if (state.avatar) onAvatar();
    return state;
  };
  const passwordOptions = {verificationPassword,signal,report,browser,pause,readForm};
  const awaitPassword = async()=>{
    const reason = await waitForPasswordEntry(page,{readForm,signal,report,browser,pause,trackChoice});
    if (reason) return reason;
    return continueAfterPassword(page, passwordOptions);
  };
  let entryClicked = false, previous, typed = false, repaired = false;
  for (;;) {
    signal.throwIfAborted();
    const state = await readForm();
    if (state.passwordReady) {
      if (!state.passwordEmailMatches) return '无法确认密码页的邮箱与当前行一致，请核对窗口';
      return continueAfterPassword(page, passwordOptions);
    }
    if (state.avatar || state.verification || state.allSet) return '';
    if (state.inbox) return awaitPassword();
    if (state.next) return '窗口已在邮箱提交后的页面，请核对当前进度';
    if (state.field) {
      if (typed && !state.matched && (!state.missingDot || repaired)) return '邮箱输入不完整，未点击继续';
      if (!state.empty && !state.matched && !state.missingDot) return '邮箱框已有不同内容，未点击继续';
      const canType = (!typed && state.empty) || (state.missingDot && !repaired);
      if (canType && samePoint(previous?.field,state.field) &&
          previous.empty === state.empty && previous.missingDot === state.missingDot) {
        await browser.mouseClick(page,state.field);
        const focused = await readForm();
        if (!focused.focused || !samePoint(state.field,focused.field)
            || focused.empty !== state.empty || focused.missingDot !== state.missingDot) return '邮箱输入框已变化，请重新核对';
        if (state.missingDot) {
          repaired = true;
          await browser.clearFocusedField(page,email.length-1);
          const cleared = await readForm();
          if (!cleared.focused || !cleared.empty) return '无法重新填写邮箱，未点击继续';
        }
        await browser.typeAccountEmail(page,email);
        await browser.dispatchKey(page,'Tab','Tab',9);
        typed = true;
        previous = undefined;
        continue;
      }
      if (state.matched && samePoint(previous?.submit,state.submit) && previous.matched) {
        await browser.mouseClick(page,state.submit);
        report('waiting','已提交邮箱，等待下一页面');
        return awaitPassword();
      }
      previous = state;
    } else if (!entryClicked) {
      const {point} = await read(`(${inspectEntry.toString()})(true)`);
      if (samePoint(previous?.entry,point)) {
        await browser.mouseClick(page,point);
        entryClicked = true;
        report('waiting','已点左下角登录，等待邮箱输入框');
      }
      previous = {entry:point};
    } else previous = undefined;
    await pause(1000,undefined,{signal});
  }
}

export async function monitorAccount(page, {signal, report, browser, pause=wait, manual=false, email, trackChoice=passwordChoiceTracker()}) {
  const handleProfile = profileStep();
  let clicked = false, previous, attempts = 0, beforeReload, requestedAt;
  // 确认页稳定停留 5 秒才允许补刷一次，避免慢加载时反复打断跳转。
  const retryDelay = 5000;
  let stableSince, stableOrigin;
  for (;;) {
    signal.throwIfAborted();
    if (page.socket && page.socket.readyState !== WebSocket.OPEN) return '确认登录头像前登录页已断开';
    let prompt;
    try {
      // 指令返回只代表浏览器收到请求。原标签的文档时间变化才能证明页面重新加载。
      const avatar = attempts ? `location.pathname === '/' && (${avatarExpression})` : avatarExpression;
      // 资料页和验证码页分开处理，提交后仍需识别登录头像。
      const state = await browser.evaluate(page,`location.origin === 'https://auth.openai.com'
        && [...document.querySelectorAll('h1,h2,[role="heading"]')].some(h=>h.innerText.trim()==='How old are you?')
        ? 'profile-details' : ${allSetExpression}
        ? {allSet:true,origin:performance.timeOrigin,ready:document.readyState === 'complete'} : (${avatar})`);
      if (state === true) return '';
      if (state === 'profile-details') {
        previous = stableOrigin = undefined;
        report('verifying',await handleProfile(page,{browser,signal,pause}));
        await pause(1000,undefined,{signal});
        continue;
      }
      if (state?.allSet) {
        signal.throwIfAborted();
        previous = undefined;
        const now = Date.now();
        if (!state.ready || stableOrigin !== state.origin) {
          stableOrigin = state.origin;
          stableSince = now;
        }
        const loaded = attempts && state.origin !== beforeReload;
        if (!attempts || (attempts === 1 && state.ready && now - Math.max(stableSince,requestedAt) >= retryDelay)) {
          attempts++;
          beforeReload = state.origin;
          requestedAt = now;
          report('verifying',attempts === 1 ? '已识别登录确认页，正在请求刷新' : '确认页仍在，正在补刷一次');
          await page.command('Page.reload');
          report('verifying','浏览器已接收第 ' + attempts + ' 次刷新请求，等待首页头像');
        } else {
          const detail = loaded ? '页面已重新加载，仍在确认页' : '尚未确认页面重新加载';
          report('verifying',detail + (attempts === 2 && now - requestedAt >= retryDelay ? '，请人工确认，继续等待首页头像' : '，等待首页头像'));
        }
        await pause(1000,undefined,{signal});
        continue;
      }
      stableOrigin = undefined;
      // 验证阶段仍可能再次出现密码入口，只检查同一邮箱，不再次提交密码或验证码。
      if (email) {
        const form = await browser.evaluate(page,`(${inspectEmailStep.toString()})(${JSON.stringify(email)})`);
        if (form.otherAccount) return '验证页面的邮箱与当前行不一致，已停止';
        if (await trackChoice(form,page,{browser,signal,report})) {
          await pause(1000,undefined,{signal});
          continue;
        }
      }
      // 没有头像时才读取人工处理提示，不用其他页面状态判定成功。
      await browser.readAdsPowerLoginState(page,true);
    } catch (error) {
      if (error.code === 'account_deactivated') return '账号已停用';
      if (error.code === 'account_not_found') return '未找到账号';
      prompt = prompts[error.code];
      if (!prompt && !navigationInterrupted(error)) throw error;
    }
    if (manual && prompt === prompts.not_signed_in) prompt = '请切到对应窗口的登录标签完成登录和验证';
    if (!manual && prompt === prompts.not_signed_in) {
      const entry = await browser.evaluate(page,'(' + inspectEntry.toString() + ')()')
        .catch(error=>{
          if (navigationInterrupted(error)) return {};
          throw error;
        });
      prompt = entry.prompt || prompt;
      const point = entry.point;
      // 相隔一轮重读，入口稳定才点一次。看到登录表单以后交给操作者完成认证。
      if (!clicked && samePoint(previous,point)) {
        signal.throwIfAborted();
        await browser.mouseClick(page,point);
        clicked = true;
        prompt = '已点击登录，等待登录页面';
      }
      previous = point;
    } else previous = undefined;
    report(manual ? 'verifying' : 'waiting',prompt || '等待登录头像出现');
    await pause(1000,undefined,{signal});
  }
}

export async function waitForAccountClose(options, originalPort, report, pause=wait, closing=false) {
  const {signal} = options;
  for (;;) {
    signal.throwIfAborted();
    let port;
    try { port = await activePort(options); }
    catch {
      signal.throwIfAborted();
      report(closing ? 'closing' : 'manual','暂时无法查询窗口状态，正在重试');
    }
    signal.throwIfAborted();
    // 关闭标签或查询失败不能当作完成，只有该编号确认非运行中才完成。
    if (port === null) return '';
    if (port !== undefined) {
      if (originalPort && port !== originalPort) return '该编号已切换窗口，未确认原窗口关闭';
      if (closing) report('closing','已确认登录，等待窗口关闭');
      else report('manual','窗口仍在运行，请关闭对应窗口以释放并发名额');
    }
    await pause(3000,undefined,{signal});
  }
}

export async function openAccount(config, browser, report, signal, onWindow = ()=>{}) {
  let failure = '无法查询窗口，请检查本机指纹浏览器及接口密钥';
  const options = {...config,signal};
  let page, occupiedPort;
  try {
    let port;
    if (config.rechargeType === 'morelogin') {
      // MoreLogin 启停支持序号，查询本机状态需要启动响应里的环境 ID。
      failure = 'MoreLogin 启动失败，请核对序号、令牌和客户端';
      const started = await startMoreLoginProfile(options);
      options.profileId = config.profileId = started.profileId;
      onWindow();
      port = started.debugPort;
      failure = 'MoreLogin 环境的已保存账号无法核对';
      const email = await readMoreLoginEmail(options);
      const mismatch = config.email && email && config.email.toLowerCase() !== email.toLowerCase();
      if (mismatch || (!config.email && !email)) {
        await stopMoreLoginProfile(options);
        return email ? 'MoreLogin 环境的邮箱与导入行不一致' : '该 MoreLogin 环境尚未保存邮箱，请使用文件导入';
      }
      config.email ||= email;
    } else {
      port = await activePort(options);
      onWindow();
    }
    if (!port && config.rechargeType !== 'morelogin') {
      failure = '浏览器启动请求失败';
      // 账号任务保留环境自带的检测页，地址和端口由客户端按当前环境生成。
      let started;
      try {
        started = await startAdsPowerProfile({...options, openDetectionTab:true});
      } catch (error) {
        signal.throwIfAborted();
        // 启动响应可能丢失。只按原编号复查，不重新发起启动，后续仍需再次核对端口。
        port = await activePort(options).catch(()=>null);
        if (!port) return error.startReason || failure;
        report('opening','启动响应异常，已按原编号找到运行中的窗口，正在核对');
      }
      if (started) {
        failure = '已收到启动响应，但无法复查窗口状态';
        port = await activePort(options);
        if (!port) return '已收到启动响应，但客户端显示窗口未运行';
        if (port !== started.debugPort) return '启动窗口与编号不一致，已停止';
      }
    }
    signal.throwIfAborted();
    if (inUseAccountPorts.has(port)) return '调试端口已被其他账号任务占用，已停止';
    inUseAccountPorts.add(port);
    occupiedPort = port;
    failure = '连接对应窗口失败，请确认窗口仍打开';
    const target = accountTarget(await browser.getTargets(port)) || await browser.createChatGptTarget(port);
    // 锁定该编号的本机端口和标签，登录跳转期间不切到别的窗口。
    const ws = new URL(target.webSocketDebuggerUrl);
    if (ws.origin !== 'ws://127.0.0.1:' + port || ws.pathname !== '/devtools/page/' + target.id) return '调试标签与窗口不匹配，已停止';
    page = await browser.connectCdp(ws.href);
    if (await activePort(options) !== port) return '窗口已变更，请重新核对';
    // 账号需要人工接手，核对窗口后仅切换一次，保留默认检测页。
    failure = '无法切到对应的登录标签';
    await page.command('Page.bringToFront');
    // 并发窗口或切换应用会让自动输入失焦，输入连接释放后交还真实焦点。
    await preparePageInput(page);
    failure = '登录页连接已断开，请重新打开核对';
    let avatarConfirmed = false;
    const trackChoice = passwordChoiceTracker();
    if (config.email) {
      const reason = await submitAccountEmail(page,{
        email:config.email,
        verificationPassword:config.verificationPassword || '',
        signal,report,browser,trackChoice,
        onAvatar:()=>{avatarConfirmed=true;},
      });
      if (reason) return reason;
    }
    signal.throwIfAborted();
    // 人工验证阶段接管原端口锁，仅重连原标签，不沿用自动操作的十分钟计时。
    occupiedPort = undefined;
    return {port,endpoint:ws.href,avatarConfirmed,trackChoice};
  } catch { return failure; }
  finally {
    try { page?.close(); }
    finally { if (occupiedPort) inUseAccountPorts.delete(occupiedPort); }
  }
}

async function confirmAccount(config, {port,endpoint,avatarConfirmed,trackChoice}, browser, signal, report) {
  const options = {...config,signal};
  let page;
  const disconnect = ()=>page?.close();
  try {
    signal.throwIfAborted();
    if (!avatarConfirmed) {
      page = await browser.connectCdp(endpoint);
      signal.addEventListener('abort',disconnect,{once:true});
      const reason = await monitorAccount(page,{signal,report,browser,manual:Boolean(config.email),email:config.email,trackChoice});
      if (reason) return reason;
    }
    // 关窗前再次核对编号和端口。提前关窗或窗口被替换都不能触发关闭指令。
    signal.throwIfAborted();
    if (await activePort(options) !== port) return '窗口已关闭或变更，未能确认原窗口';
    signal.throwIfAborted();
    report('closing','已确认登录头像，正在关闭对应窗口');
    const requested = await (config.rechargeType === 'morelogin' ? stopMoreLoginProfile : stopAdsPowerProfile)(options);
    if (!requested) report('manual','已确认登录，自动关闭请求失败，请手动关闭该窗口');
    return await waitForAccountClose(options,port,report,wait,requested);
  } catch { return '未能确认登录和关窗，请核对窗口状态'; }
  finally {
    signal.removeEventListener('abort',disconnect);
    disconnect();
    inUseAccountPorts.delete(port);
  }
}

async function runAccountRow(config, browser, controller, emit) {
  // 自动操作最多十分钟，转入人工验证后持续监测，停止任务会中断检测。
  const budget = 600000;
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(budget)]);
  let last, mayBeOpen = false;
  const report = (status,message) => {
    if (!controller.signal.aborted && last !== message) emit(status,message);
    last = message;
  };
  report('opening','正在定位窗口');
  const result = await browser.runWithTaskBudget(
    ()=>openAccount(config,browser,report,signal,()=>{mayBeOpen=true;}),
    ()=>!signal.aborted,Date.now()+budget,signal);
  const reason = typeof result === 'string'
    ? (signal.aborted ? '自动操作已超时' : result)
    : await confirmAccount(config,result,browser,controller.signal,report);
  if (controller.signal.aborted) return;
  // 识别失败也要等原窗口关闭才补位，关窗本身不能把失败变成成功。
  if (mayBeOpen && reason) {
    await waitForAccountClose({...config,signal:controller.signal},null,(status,message)=>{
      report(status,reason + '，' + message);
    });
  }
  report(reason ? 'failed' : 'completed',reason || '已确认登录头像并关闭对应窗口');
}

// 仅账号任务共用本机的十个名额，不占用充值或续费的并发池。
let reservedSlots = 0;
export async function handleAccount({request,response,parseBody,send,busyProfiles,browser}) {
  if (!isLocalAccountRequest(request)) return send(response,403,{error:'请从本机控制台打开'});
  let configs, concurrency, batch;
  try {
    const input = await parseBody(request);
    batch = input.rows !== undefined;
    concurrency = batch ? input.concurrency : 1;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10)
      return send(response,400,{error:'并发数请输入 1 到 10 之间的整数'});
    if (input.verificationPassword !== undefined
        && (typeof input.verificationPassword !== 'string' || input.verificationPassword.length > 1024)) {
      return send(response,400,{error:'身份验证密码无效'});
    }
    // 仅本批内存使用，不写入日志；留空则密码页仍转人工。
    const verificationPassword = typeof input.verificationPassword === 'string' ? input.verificationPassword : '';
    if (batch) {
      if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > 100)
        return send(response,400,{error:'账号任务需包含 1 到 100 行'});
      const connection = accountConnection(input);
      configs = input.rows.map(({serialNumber,email})=>{
        const moreLogin = connection.rechargeType === 'morelogin';
        if (!(moreLogin ? validMoreLoginSerial : validSerial)(serialNumber)
          || !(moreLogin && email === undefined) && !validEmail(email)) throw new Error();
        return {serialNumber,email,verificationPassword,...connection};
      });
    } else configs = [{...accountConfig(input),verificationPassword}]; // 兼容未刷新页面的单行请求。
  } catch { return send(response,400,{error:'请检查编号、邮箱和本机接口地址'}); }

  const keys = configs.map(config=>(config.rechargeType || 'ads') + ':' + config.serialNumber);
  if (new Set(keys).size !== keys.length) return send(response,400,{error:'同一批次请勿重复提交编号'});
  if (keys.some(key=>busyProfiles.has(key))) return send(response,409,{error:'所选窗口正在执行其他任务'});
  const slots = Math.min(configs.length,concurrency);
  if (reservedSlots + slots > 10) return send(response,409,{error:'多个页面的账号并发合计不能超过 10'});
  if (response.destroyed) return;

  const controller = new AbortController();
  response.once('close',()=>controller.abort());
  // 一批仅占一条响应流。按请求内下标回传进度，不把邮箱或密钥写入全局日志。
  const owned = new Set(keys);
  for (const key of owned) busyProfiles.add(key);
  reservedSlots += slots;
  let cursor = 0;
  async function worker() {
    while (!controller.signal.aborted && cursor < configs.length) {
      // 领取下标与取出行之间不能等待，只有上一窗口确认关闭后才继续领下一行。
      const index = cursor++;
      const emit = (status,message)=>{
        if (!response.destroyed) response.write(JSON.stringify({index,status,message}) + '\n');
      };
      try {
        await runAccountRow(configs[index],browser,controller,emit);
      } catch {
        // 异常断流无法确认窗口是否关闭，停用这个名额，不能冒险多开。
        if (!controller.signal.aborted) emit('failed','窗口状态异常，已暂停此并发位');
        return;
      } finally {
        busyProfiles.delete(keys[index]);
        owned.delete(keys[index]);
      }
    }
  }
  try {
    response.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store'});
    await Promise.all(Array.from({length:slots},worker));
  } finally {
    controller.abort();
    for (const key of owned) busyProfiles.delete(key);
    reservedSlots -= slots;
    response.end();
  }
}
