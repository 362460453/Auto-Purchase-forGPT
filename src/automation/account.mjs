import {setTimeout as wait} from 'node:timers/promises';
import {startAdsPowerProfile} from './adspower.mjs';
import {loginStateKind} from './login-state.mjs';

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

export function accountConfig(input) {
  const serialNumber = input?.serialNumber;
  if (typeof serialNumber !== 'string' || !/^[1-9]\d{0,9}$/.test(serialNumber)) throw new Error('编号无效');
  const apiBase = input.apiBase || process.env.ADSPOWER_API_BASE || 'http://127.0.0.1:50325';
  if (typeof apiBase !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/?$/.test(apiBase)) throw new Error('接口地址无效');
  const email = input.email;
  if (email !== undefined && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error('邮箱格式无效');
  }
  return {serialNumber,email,apiBase:new URL(apiBase).origin,apiKey:input.apiKey || process.env.ADSPOWER_API_KEY || ''};
}

async function activePort({serialNumber,apiBase,apiKey,signal}) {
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
  check_verification:'请在对应窗口完成安全验证',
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

// 邮箱测试只读取当前官网弹窗的邮箱输入框和同一表单内的「继续」。
export function inspectEmailStep(expected) {
  const home = location.origin === 'https://chatgpt.com' && location.pathname === '/' && !location.hash;
  const login = location.origin === 'https://chatgpt.com' && location.pathname === '/auth/login'
    || location.origin === 'https://auth.openai.com' && /^\/(?:log-in|login)\/?$/.test(location.pathname);
  const auth = location.origin === 'https://auth.openai.com';
  if ((!home && !login && !auth) || document.visibilityState !== 'visible') return {};

  const visible = node=>node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
  const shown = (scope,selector)=>[...scope.querySelectorAll(selector)].filter(visible);
  const point = node=>{
    if (!node || node.disabled || node.getAttribute('aria-disabled') === 'true') return null;
    const box = node.getBoundingClientRect();
    const x = box.left + box.width/2, y = box.top + box.height/2;
    if (x <= 0 || x >= innerWidth || y <= 0 || y >= innerHeight || !node.contains(document.elementFromPoint(x,y))) return null;
    return {x,y};
  };
  const dialogs = shown(document,'dialog[open],[role="dialog"],[aria-modal="true"]').filter(dialog=>
    shown(dialog,'h1,h2,[role="heading"]').some(heading=>/^(log in or sign up|登录或注册)$/i.test(heading.innerText.trim())));
  const scope = home ? (dialogs.length === 1 ? dialogs[0] : null) : document;
  const fields = home && !scope ? [] : shown(scope,'input[type="email"],input[name="email"]');
  const next = shown(document,'input[type="password"],input[autocomplete="one-time-code"]').length > 0
    || (auth && /^\/(?:email-verification|mfa|log-in\/password)(?:\/|$)/.test(location.pathname));
  if (!scope || (!home && !login) || fields.length !== 1) return {next};
  const field = fields[0];
  const form = field.form || field.closest('form');
  const buttons = shown(home ? scope : form || scope,'button,[role="button"]').filter(button=>
    /^(continue|继续)$/i.test((button.innerText || button.getAttribute('aria-label') || '').trim())
    && (!button.form || button.form === form));
  const fieldPoint = !field.readOnly ? point(field) : null;
  const submitPoint = buttons.length === 1 ? point(buttons[0]) : null;
  const submit = submitPoint && fieldPoint && submitPoint.y > fieldPoint.y ? submitPoint : null;
  const value = field.value;
  const missingDot = expected.length === value.length + 1 && expected.split('').some((character,index)=>
    character === '.' && value === expected.slice(0,index)+expected.slice(index+1));
  return {next,field:fieldPoint,submit,empty:!value,matched:value === expected,missingDot,
    focused:document.activeElement === field};
}

const navigationInterrupted = error=>/execution context was destroyed|cannot find context|inspected target navigated/i.test(error.message);
const samePoint = (a,b)=>a && b && Math.hypot(a.x-b.x,a.y-b.y) < 2;

export async function submitAccountEmail(page, {email,signal,report,browser,pause=wait}) {
  const read = expression=>browser.evaluate(page,expression).catch(error=>{
    if (navigationInterrupted(error)) return {};
    throw error;
  });
  const readForm = ()=>read(`(${inspectEmailStep.toString()})(${JSON.stringify(email)})`);
  let entryClicked = false, previous, typed = false, repaired = false, submitted = false;
  for (;;) {
    signal.throwIfAborted();
    const state = await readForm();
    if (state.next) return submitted ? '' : '窗口已在邮箱提交后的页面，请核对当前进度';
    if (!submitted && state.field) {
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
        submitted = true;
        report('waiting','已点继续，等待下一页面');
      }
      previous = state;
    } else if (!submitted && !entryClicked) {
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

export async function monitorAccount(page, {signal, report, browser, pause=wait}) {
  let clicked = false, previous;
  let stable = 0;
  for (;;) {
    signal.throwIfAborted();
    let state, prompt;
    try {
      state = await browser.readAdsPowerLoginState(page,true);
    } catch (error) {
      if (error.code === 'account_deactivated') return '账号已停用';
      if (error.code === 'account_not_found') return '未找到账号';
      prompt = prompts[error.code];
      if (!prompt && !navigationInterrupted(error)) throw error;
    }
    if (prompt === prompts.not_signed_in) {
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
    // 登录回跳后可能迟到失效弹窗，每秒检查一次，连续三次看到已登录首页才通过。
    stable = state?.origin === 'https://chatgpt.com' && loginStateKind(state) === 'home' ? stable + 1 : 0;
    if (stable === 3) return '';
    report('waiting',prompt || (stable ? '正在确认登录状态' : '等待登录完成并返回首页'));
    await pause(1000,undefined,{signal});
  }
}

export async function openAccount(config, browser, report, signal) {
  let failure = '无法查询窗口，请检查本机指纹浏览器及接口密钥';
  const options = {...config,signal};
  let page;
  try {
    let port = await activePort(options);
    if (!port) {
      failure = '无法打开对应编号，请核对浏览器编号和窗口状态';
      const started = await startAdsPowerProfile(options);
      port = await activePort(options);
      if (!port || port !== started.debugPort) return '启动窗口与编号不一致，已停止';
    }
    failure = '连接对应窗口失败，请确认窗口仍打开';
    let target = accountTarget(await browser.getTargets(port));
    if (!target) {
      const response = await fetch('http://127.0.0.1:' + port + '/json/new?https://chatgpt.com/', {method:'PUT',signal,redirect:'error'});
      if (!response.ok) throw new Error();
      target = await response.json();
    }
    // 锁定该编号的本机端口和标签，登录跳转期间不切到别的窗口。
    const ws = new URL(target.webSocketDebuggerUrl);
    if (ws.origin !== 'ws://127.0.0.1:' + port || ws.pathname !== '/devtools/page/' + target.id) return '调试标签与窗口不匹配，已停止';
    page = await browser.connectCdp(ws.href);
    await page.command('Page.bringToFront');
    failure = '登录页连接已断开，请重新打开核对';
    const reason = config.email
      ? await submitAccountEmail(page,{email:config.email,signal,report,browser})
      : await monitorAccount(page,{signal,report,browser});
    if (reason) return reason;
    if (await activePort(options) !== port) return '窗口已变更，请重新核对';
    return '';
  } catch { return failure; }
  finally { page?.close(); } // 只断开调试连接，保留用户正在登录的窗口。
}

export async function handleAccount({request,response,parseBody,send,busyProfiles,browser}) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')
    || request.headers.origin && request.headers.origin !== 'http://' + request.headers.host) {
    return send(response,403,{error:'请从本机控制台打开'});
  }
  let config;
  try { config = accountConfig(await parseBody(request)); }
  catch { return send(response,400,{error:'请检查编号、邮箱和本机接口地址'}); }
  const key = 'ads:' + config.serialNumber;
  if (busyProfiles.has(key)) return send(response,409,{error:'该窗口正在执行其他任务'});
  if (response.destroyed) return;
  // 与充值、续费共用编号互斥。状态仅发给发起页，不进付款记录或全局广播。
  busyProfiles.add(key);
  const controller = new AbortController();
  response.once('close',()=>controller.abort());
  // 启动和人工登录共用整行十分钟，超时释放编号，绝不把等待中的窗口判为已登录。
  const budget = 600000;
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(budget)]);
  let last;
  const report = (status,message) => {
    if (!response.destroyed && last !== message) response.write(JSON.stringify({status,message}) + '\n');
    last = message;
  };
  try {
    response.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store'});
    report('opening','正在定位窗口');
    const reason = await browser.runWithTaskBudget(()=>openAccount(config,browser,report,signal),()=>!signal.aborted,Date.now()+budget,signal);
    if (signal.aborted) report('failed',config.email ? '十分钟内未确认进入下一页面，已停止等待' : '十分钟内未确认登录，已停止等待');
    else if (!reason && config.email) report('email_submitted','已点击继续并确认进入下一步');
    else report(reason ? 'failed' : 'completed',reason || '首页已连续三次确认登录');
  } finally {
    busyProfiles.delete(key);
    response.end();
  }
}
