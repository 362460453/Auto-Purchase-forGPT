import { preparePageInput } from './page-focus.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { startAdsPowerProfile, stopAdsPowerProfile } from './adspower.mjs';
import { startBitBrowserProfile, stopBitBrowserProfile } from './bitbrowser.mjs';
import { startMoreLoginProfile, stopMoreLoginProfile } from './morelogin.mjs';
import { startGoogleIncognitoBrowser, stopGoogleIncognitoBrowser } from './google-incognito.mjs';
import { inspectLatestInvoice, inspectInvoiceDownload, downloadInvoicePdf } from './invoice.mjs';
import { inspectBillingProof, setBillingBrowserZoom, readBillingBrowserZoom } from './billing-proof.mjs';
import { writeTemporaryScreenshot } from '../temp-screenshots.mjs';
import { resolveProSelection, inspectPersonalPlanType, inspectPricingPage, inspectPricingNavigation, inspectProPricingCard, inspectProCheckoutOptions, inspectProCheckout, inspectCheckoutSubmitButton } from './pro-plans.mjs';
import { resolveAdditionalOptions, completePostPurchase, initialPostPurchaseResult, interruptedPostPurchaseResult } from './post-purchase.mjs';
import { inspectAuthenticator, configureAuthenticator } from './two-factor.mjs';
import { createEmailVerificationDriver, verifyEmailChallenge } from './email-verification.mjs';
import { exportCodexCredential } from './codex-oauth.mjs';
import { createCodexDriver, inspectLoginInput } from './codex-driver.mjs';
import { waitForSubscriptionPayment } from './payment-wait.mjs';
import { payRenewalInvoice } from './renewal.mjs';
import { LOGIN_SELECTORS, inspectLoginPage, inspectProfileMenu, loginStateKind, assertLoginState } from './login-state.mjs';

export const PRODUCTS = ['Pro'];

const DOM_POLL_MILLISECONDS = 250;
const SETTINGS_POLL_MILLISECONDS = 1000;
const CHECKOUT_WAIT_MILLISECONDS = 45000;
// 以下等待参数只供未进入任务上下文的旧调用兼容；正式任务中的所有等待均使用同一个整行截止时间。
const PRO_CARD_WAIT_MILLISECONDS = 60000;
const PROFILE_AVATAR_WAIT_MILLISECONDS = 60000;
const STRIPE_WAIT_MILLISECONDS = 30000;
// 旧单函数调用保留默认参数；通过任务入口运行时同样被整行剩余预算覆盖。
const SUBSCRIBE_BUTTON_WAIT_MILLISECONDS = 60000;
const SUBSCRIBE_RESULT_WAIT_MILLISECONDS = 90000;
// 单条任务从领取开始最多 10 分钟，包含按钮启用和支付结果等待；到期只结束当前行。
const ROW_TIMEOUT_MILLISECONDS = 600000;
const ROW_STOP_MESSAGE = '用户终止本行，已结束等待';
const ROW_TIMEOUT_MESSAGE = '超过 10 分钟最大处理时间，已终止当前任务';
// 每行只建立一次截止时间；所有页面等待、CDP 命令和附加动作共享它，进入新阶段不得重新计时。
const taskWaitScope = new AsyncLocalStorage();
function runWithTaskBudget(work, isActive, deadline = Date.now() + ROW_TIMEOUT_MILLISECONDS, signal, renewal = false) {
  return taskWaitScope.run({ deadline, isActive, signal, renewal }, work);
}
// 手动终止与 10 分钟上限共用同一中断通道；注册表只保存当前行的控制句柄，不保存账号或卡资料。
function createRowInterruption({index, deadline, controller, registerRowControl, onInterrupt}) {
  let finished = false;
  let rejectWait;
  const wait = new Promise((_, reject) => { rejectWait = reject; });
  const interrupt = (manual = false) => {
    if (finished) return false;
    finished = true;
    const error = new Error(manual ? ROW_STOP_MESSAGE : ROW_TIMEOUT_MESSAGE);
    error.code = manual ? 'ROW_STOPPED' : 'ROW_TIMEOUT';
    onInterrupt(error);
    // 先确定整行结束原因，再中断未返回的 CDP/启动请求，避免连接错误覆盖用户终止原因。
    rejectWait(error);
    controller.abort(error);
    return true;
  };
  const timer = setTimeout(() => interrupt(), Math.max(0, deadline - Date.now()));
  const unregister = registerRowControl(index, () => interrupt(true));
  return {wait, finish() { finished = true; clearTimeout(timer); unregister?.(); }};
}
function waitDeadline(legacyMilliseconds) {
  return taskWaitScope.getStore()?.deadline ?? Date.now() + legacyMilliseconds;
}
function assertTaskActive(task = taskWaitScope.getStore()) {
  if (task && (!task.isActive() || task.signal?.aborted || Date.now() >= task.deadline)) {
    throw task.signal?.reason?.code === 'ROW_STOPPED' ? task.signal.reason : new Error(ROW_TIMEOUT_MESSAGE);
  }
}
function commandTimeout(legacyMilliseconds, task = taskWaitScope.getStore()) {
  assertTaskActive(task);
  return task ? Math.max(1, task.deadline - Date.now()) : legacyMilliseconds;
}
// Stripe 2026-09 把 Payment/Address iframe 从 elements-inner-payment / elements-inner-address
// 改成了同一份 elements-inner-accessory-target，只靠 componentName 区分；旧文件名仍要兼容。
const STRIPE_PAYMENT_TARGET_PATTERN = /elements-inner-[\w.-]*.*componentName=payment(?:&|$)/i;
const STRIPE_ADDRESS_TARGET_PATTERN = /elements-inner-[\w.-]*.*componentName=address(?:&|$)/i;
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

let commandSequence = 0;

function connectCdp(webSocketUrl, timeoutMilliseconds = 30000) {
  const task = taskWaitScope.getStore();
  timeoutMilliseconds = commandTimeout(timeoutMilliseconds);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketUrl);
    const pending = new Map();
    const listeners = new Map();
    let connecting = true;
    const failConnection = message => {
      if (!connecting) return;
      connecting = false;
      clearTimeout(connectTimer);
      // 握手超时后必须关闭旧连接，避免局部重连遗留迟到的 WebSocket；错误不带调试地址。
      try { socket.close(); } catch {}
      reject(new Error(message));
    };
    const connectTimer = setTimeout(() => failConnection('连接 CDP 超时'), timeoutMilliseconds);
    const abortConnection = () => {
      failConnection(ROW_TIMEOUT_MESSAGE);
      try { socket.close(); } catch {}
    };
    // 整行结束时同时中断握手和未返回的页面命令，防止迟到的 CDP 工作继续输入或点击。
    task?.signal?.addEventListener('abort', abortConnection, {once:true});

    socket.addEventListener('open', () => {
      if (!connecting) { socket.close(); return; }
      connecting = false;
      clearTimeout(connectTimer);
      resolve({
        socket,
        on(method, listener) {
          if (!listeners.has(method)) listeners.set(method, new Set());
          listeners.get(method).add(listener);
          return () => listeners.get(method)?.delete(listener);
        },
        command(method, params = {}, commandTimeoutMilliseconds = timeoutMilliseconds) {
          commandTimeoutMilliseconds = commandTimeout(commandTimeoutMilliseconds, task);
          const id = ++commandSequence;
          return new Promise((commandResolve, commandReject) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              commandReject(new Error(`CDP 命令超时：${method}`));
            }, commandTimeoutMilliseconds);
            pending.set(id, {
              resolve: (result) => { clearTimeout(timer); commandResolve(result); },
              reject: (error) => { clearTimeout(timer); commandReject(error); },
            });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try { socket.close(); } catch {}
        },
      });
    });
    socket.addEventListener('error', () => failConnection('无法连接浏览器的 CDP 页面'));
    socket.addEventListener('close', () => {
      task?.signal?.removeEventListener('abort', abortConnection);
      failConnection('CDP 连接在握手完成前关闭');
      for (const callback of pending.values()) callback.reject(new Error('CDP 连接已关闭'));
      pending.clear();
      listeners.clear();
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.method) {
        for (const listener of listeners.get(message.method) || []) listener(message.params);
        return;
      }
      const callback = pending.get(message.id);
      if (!callback) return;
      pending.delete(message.id);
      message.error ? callback.reject(new Error(message.error.message)) : callback.resolve(message.result);
    });
  });
}

async function getTargets(debugPort) {
  assertTaskActive();
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {signal:taskWaitScope.getStore()?.signal});
  if (!response.ok) throw new Error(`读取浏览器页面失败：HTTP ${response.status}`);
  return response.json();
}

function isChatGptHomeUrl(url) {
  const href = String(url || '');
  return /chatgpt\.com/i.test(href) && !/\/checkout\//i.test(href) && !/#pricing/i.test(href);
}

function isChatGptHomeTarget(item) {
  return item?.type === 'page' && isChatGptHomeUrl(item.url) && item.webSocketDebuggerUrl;
}

// 充值优先使用当前窗口的首页，避免把其他页面地址中带有站名的链接当成目标标签。
function preferredChatGptTarget(targets) {
  const chatGptPages = targets.filter(item => item.type === 'page' && item.webSocketDebuggerUrl).flatMap(item => {
    try {
      const url = new URL(item.url);
      return url.origin === 'https://chatgpt.com' ? [{item, isHome:url.pathname === '/' && !url.hash}] : [];
    } catch {
      return [];
    }
  });
  return (chatGptPages.find(tab => tab.isHome) || chatGptPages[0])?.item;
}

async function connectChatGptPage(debugPort, options = {}) {
  if (options.rechargeType === 'morelogin') return connectFingerprintChatGptPage(debugPort, options.onStep, 'MoreLogin');
  if (options.rechargeType === 'bit') return connectFingerprintChatGptPage(debugPort, options.onStep);
  const targets = await getTargets(debugPort);
  let target;
  if (options.preferExactHome) target = preferredChatGptTarget(targets);
  else {
    const chatPages = targets.filter((item) => item.type === 'page' && /chatgpt\.com/i.test(item.url || ''));
    target = (options.preferHome && chatPages.find(isChatGptHomeTarget)) || chatPages[0];
  }
  target ||= targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) throw new Error('浏览器没有可控制的页面');
  if (options.rechargeType === 'google-incognito') return connectCdp(target.webSocketDebuggerUrl);
  return connectTaskPage(target.webSocketDebuggerUrl);
}

async function connectFingerprintChatGptPage(debugPort, onStep = () => {}, name = '比特') {
  onStep(`查找${name}窗口中的 ChatGPT 标签`);
  const browserName = name === '比特' ? '比特浏览器' : name;
  const listTargets = () => getTargets(debugPort).catch(() => null);
  // 窗口先打开、调试标签随后就绪，等到能读取标签列表才决定是否新建。
  const targets = await waitForValue(listTargets, Array.isArray, CHECKOUT_WAIT_MILLISECONDS, `${name}窗口调试标签尚未就绪`);
  let target = preferredChatGptTarget(targets);
  if (!target) {
    onStep(`在当前${name}窗口新建 ChatGPT 标签`);
    target = await createChatGptTarget(debugPort, browserName);
  }
  return connectTaskPage(target.webSocketDebuggerUrl);
}

// 账号和指纹浏览器缺少业务页时，共用后台新建逻辑，保留客户端检测页，只认本次返回的标签。
async function createChatGptTarget(debugPort, browserName = '浏览器') {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`, {signal:taskWaitScope.getStore()?.signal,redirect:'error'});
  const endpoint = response.ok ? await response.json() : null;
  if (!endpoint?.webSocketDebuggerUrl) throw new Error(`${browserName}未返回可用的标签创建接口`);
  const ws = new URL(endpoint.webSocketDebuggerUrl);
  if (ws.origin !== 'ws://127.0.0.1:' + debugPort || !ws.pathname.startsWith('/devtools/browser/')) {
    throw new Error('调试地址与当前窗口不一致');
  }
  const browser = await connectCdp(ws.href);
  let targetId;
  try {
    ({targetId} = await browser.command('Target.createTarget', {url:'https://chatgpt.com/',background:true}));
  } finally {
    browser.close();
  }
  if (!targetId) throw new Error(`${browserName}未返回新建 ChatGPT 标签标识`);
  return waitForValue(async () => (await getTargets(debugPort).catch(() => []))
    .find(item => item.type === 'page' && item.id === targetId && item.webSocketDebuggerUrl),
    Boolean, CHECKOUT_WAIT_MILLISECONDS, '新建的 ChatGPT 标签尚不可控制');
}

async function connectTaskPage(address) {
  const page = await connectCdp(address);
  try {
    await preparePageInput(page);
    return page;
  } catch (error) {
    page.close();
    throw error;
  }
}

async function evaluate(client, expression, awaitPromise = false, commandTimeoutMilliseconds) {
  const result = await client.command('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  }, commandTimeoutMilliseconds);
  if (result.exceptionDetails) throw new Error('页面脚本执行失败');
  return result.result?.value;
}

async function waitForValue(readValue, acceptValue, timeoutMilliseconds, timeoutMessage, pollMilliseconds = DOM_POLL_MILLISECONDS) {
  const deadline = waitDeadline(timeoutMilliseconds);
  let lastValue;
  while (Date.now() <= deadline) {
    assertTaskActive();
    lastValue = await readValue();
    assertTaskActive();
    if (acceptValue(lastValue)) return lastValue;
    await sleep(pollMilliseconds);
  }
  if (taskWaitScope.getStore()) throw new Error(ROW_TIMEOUT_MESSAGE);
  throw new Error(`${timeoutMessage}${lastValue ? `；页面状态：${JSON.stringify(lastValue)}` : ''}`);
}

async function mouseClick(client, point) {
  await client.command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await client.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await client.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
}

async function clickExactText(client, text, options = {}) {
  const labels = [text, ...(options.alternateTexts || [])].filter(Boolean);
  const expectedTexts = JSON.stringify(labels);
  const region = options.region || 'any';
  const selector = options.selector || 'button,a,[role="button"],[role="link"],[role="menuitem"],[role="radio"],[role="tab"],label';
  const readPoint = options.readPoint || (() => evaluate(client, `(() => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const labels = ${expectedTexts};
      const visible = (node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
      };
      const candidates = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .map((node) => {
          const label = normalize(node.innerText || node.textContent || node.getAttribute('aria-label'));
          const disabled = node.disabled || (${Boolean(options.retryNavigation)} && node.getAttribute('aria-disabled') === 'true');
          if (disabled || !visible(node) || !labels.includes(label)) return null;
          const rect = node.getBoundingClientRect();
          if (${Boolean(options.retryNavigation)} && (rect.left + rect.width/2 < 0 || rect.left + rect.width/2 > innerWidth || rect.top + rect.height/2 < 0 || rect.top + rect.height/2 > innerHeight)) return null;
          if (${Boolean(options.retryNavigation)} && typeof document.elementFromPoint === 'function') {
            const hit = document.elementFromPoint(rect.left + rect.width/2, rect.top + rect.height/2);
            if (!hit || (hit !== node && !node.contains(hit))) return null;
          }
          return {
            label,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
          };
        })
        .filter(Boolean);
      const filtered = ${JSON.stringify(region)} === 'top-right'
        ? candidates.filter((item) => item.left > innerWidth * 0.55 && item.top < Math.min(220, innerHeight * 0.35))
        : ${JSON.stringify(region)} === 'left'
        ? candidates.filter((item) => item.left < innerWidth * 0.45)
        : candidates;
      filtered.sort((left, right) => {
        if (${JSON.stringify(region)} === 'top-right') return right.left - left.left;
        if (right.label.length !== left.label.length) return right.label.length - left.label.length;
        return left.top - right.top;
      });
      return {
        readyState: document.readyState,
        point: filtered[0] || null,
        viewport: {width: innerWidth, height: innerHeight},
      };
    })()`));
  if (options.scrollIntoView) {
    const deadline = waitDeadline(options.timeoutMilliseconds || 15000);
    while (Date.now() <= deadline) {
      const state = await readPoint();
      const point = state?.point;
      const viewport = state?.viewport;
      const insideViewport = point && viewport
        && point.x >= 0 && point.x <= viewport.width
        && point.y >= 0 && point.y <= viewport.height;
      if (state?.readyState === 'complete' && insideViewport) break;
      if (viewport) {
        // 促销价页的 See all plans 可能还没进可视区；没找到目标时也要向下滚，不能停在当前两张卡片上。
        const deltaY = !point || point.y > (viewport.height || 0) ? 620 : -620;
        await client.command('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Math.max(1, viewport.width / 2),
          y: Math.max(1, viewport.height / 2),
          deltaX: 0,
          deltaY,
        });
      }
      await sleep(300);
    }
  }
  const readWithRecovery = async () => {
    const state = await readPoint();
    if (!state?.point && await options.recoverNavigation?.()) return {navigationComplete:true};
    return state;
  };
  const firstState = await waitForValue(
    readWithRecovery,
    (state) => state?.navigationComplete || (state?.point
      && (options.waitForPageLoad === false || state.readyState === 'complete')
      && state.point.x >= 0 && state.point.x <= state.viewport.width
      && state.point.y >= 0 && state.point.y <= state.viewport.height),
    options.timeoutMilliseconds || 15000,
    options.timeoutMessage || `没有找到可点击的 ${text}`,
    options.pollMilliseconds,
  );
  if (firstState.navigationComplete) return;
  // 首页入口及设置菜单可能在加载时换位，连续两次命中同一控件且坐标稳定后才点击。
  if (options.retryNavigation || options.readPoint) {
    let previous = firstState.point;
    const stabilityMilliseconds = options.stabilityMilliseconds || 600;
    await sleep(stabilityMilliseconds);
    const point = await waitForValue(async () => {
      const state = await readWithRecovery(), current = state?.point;
      if (state?.navigationComplete) return state;
      const inside = current && current.x >= 0 && current.x <= state.viewport.width
        && current.y >= 0 && current.y <= state.viewport.height;
      const stable = inside && previous && current.label === previous.label && current.region === previous.region
        && Math.abs(previous.x-current.x)<=2 && Math.abs(previous.y-current.y)<=2;
      previous = inside ? current : null;
      return stable ? current : null;
    }, Boolean, options.timeoutMilliseconds || 15000, `等待 ${text} 位置稳定`,
      options.pollMilliseconds ?? (stabilityMilliseconds + DOM_POLL_MILLISECONDS));
    if (!point.navigationComplete) {
      await mouseClick(client, point);
      options.onClicked?.();
    }
    return;
  }
  // 其他购买控件保留原有行为，设置导航的补点不能扩大到付款提交。
  await sleep(options.stabilityMilliseconds || 800);
  const stableState = await readPoint();
  const firstPoint = firstState.point;
  const stablePoint = stableState?.point;
  const moved = !stablePoint || Math.abs(firstPoint.x - stablePoint.x) > 4 || Math.abs(firstPoint.y - stablePoint.y) > 4;
  const clickPoint = moved
    ? (await waitForValue(readPoint, (state) => state?.readyState === 'complete' && state?.point, options.timeoutMilliseconds || 15000, `等待 ${text} 位置稳定超时`)).point
    : stablePoint;
  await mouseClick(client, clickPoint);
}

async function waitForNavigationTransition(confirmState, retryClick, timeoutMilliseconds, message, {
  onStep = () => {},
  retryMessage = '设置导航尚未跳转，已重新定位并补点一次，继续等待页面变化',
  pollMilliseconds, retryAfter = 8000,
} = {}) {
  const started = Date.now();
  let retried = false;
  // 仅触发一次当前导航控件的补点，仍等待原整行截止时间。
  return waitForValue(async () => {
    if (await confirmState()) return true;
    if (!retried && Date.now() - started >= retryAfter) {
      assertTaskActive();
      // 重试函数必须重新读取当前坐标；目标暂时不存在时继续等，不能点击旧位置。
      if (await retryClick()) {
        retried = true;
        onStep(retryMessage);
      }
    }
    return false;
  }, Boolean, timeoutMilliseconds, message, pollMilliseconds);
}

async function clickAndConfirm(client, text, options, confirmState, confirmTimeoutMilliseconds, confirmMessage) {
  if (options.retryNavigation && await confirmState()) return true;
  await clickExactText(client, text, options);
  if (options.retryNavigation) return waitForNavigationTransition(confirmState, async () => {
    if (await options.recoverNavigation?.()) return false;
    if (await confirmState()) return false;
    await clickExactText(client, text, options);
    return true;
  }, confirmTimeoutMilliseconds, confirmMessage, options);
  try {
    return await waitForValue(confirmState, Boolean, confirmTimeoutMilliseconds, confirmMessage);
  } catch (firstError) {
    // 整行预算用尽后不能补点控件；只有未使用任务预算的旧流程保留原局部超时恢复。
    if (taskWaitScope.getStore()) throw firstError;
    // 只补点当前控件一次：页面完成水合前的鼠标事件可能被吞掉，但不能据此重跑整条任务。
    try {
      await clickExactText(client, text, { ...options, timeoutMilliseconds: Math.min(3000, options.timeoutMilliseconds || 3000) });
    } catch {
      throw firstError;
    }
    try {
      return await waitForValue(confirmState, Boolean, confirmTimeoutMilliseconds, confirmMessage);
    } catch {
      throw firstError;
    }
  }
}

async function waitForPageText(client, text, timeoutMilliseconds, timeoutMessage) {
  return waitForValue(
    () => evaluate(client, `(() => ({
      href: location.href,
      found: (document.body?.innerText || '').includes(${JSON.stringify(text)})
    }))()`),
    (state) => state?.found,
    timeoutMilliseconds,
    timeoutMessage,
  );
}

async function readAdsPowerLoginState(page, checkOnly = false) {
  return assertLoginState(await evaluate(page, `(() => {
    const profile = (${inspectProfileMenu.toString()})();
    return {...(${inspectLoginPage.toString()})(${JSON.stringify(LOGIN_SELECTORS)}, Boolean(profile.point), ${checkOnly}), profile};
  })()`));
}

function isLoggedOutError(error) {
  return ['not_signed_in', 'account_not_found', 'account_deactivated'].includes(error?.code);
}

async function prepareAdsPricingPage(page, onStep, findPlans = false) {
  const read = async () => {
    await readAdsPowerLoginState(page);
    return evaluate(page, `(${inspectPricingNavigation.toString()})(${findPlans})`);
  };
  // 只处理已知记忆提示，先点框外；遮罩未关闭时允许点击同一个提示的 Got it。
  let outsideClicked = false, clickedAt = 0, acknowledged = false;
  return (await waitForValue(async () => {
    const state = await read();
    if (!state?.notice) return {state};
    if (!outsideClicked && state.outside) {
      onStep('点击记忆提示框外空白区域，等待遮罩消失');
      await mouseClick(page, state.outside);
      outsideClicked = true;
      clickedAt = Date.now();
    } else if (!acknowledged && state.dismiss && (!outsideClicked || Date.now() - clickedAt >= 2000)) {
      onStep('确认并关闭记忆提示');
      await mouseClick(page, state.dismiss);
      acknowledged = true;
    }
    return null;
  }, Boolean, PRO_CARD_WAIT_MILLISECONDS, '记忆提示框尚未消失')).state;
}

async function openAllAdsPlans(page, amount, prepare, onStep) {
  let clickedAt = 0, clicks = 0, previous = null, clickedLink = null;
  // 滚动、链接稳定及完整 Pro 卡片均使用整行剩余时间；只允许对同一入口补点一次。
  return waitForValue(async () => {
    const state = await prepare(true);
    const card = await readProCard(page, amount);
    if (card) return card;
    if (clicks === 2 || (clicks === 1 && Date.now() - clickedAt < 8000)) return null;
    if (state?.point && (!clickedLink || clickedLink === state.key)) {
      const stable = previous && previous.key === state.key && Math.abs(previous.point.x - state.point.x) <= 2
        && Math.abs(previous.point.y - state.point.y) <= 2;
      if (stable) {
        assertTaskActive();
        onStep(clicks ? `重新定位并补点 ${state.label}，等待完整 Pro 卡片` : `点击 ${state.label}，等待完整 Pro 卡片`);
        await mouseClick(page, state.point);
        clickedLink = state.key;
        clicks++;
        clickedAt = Date.now();
        previous = null;
      } else previous = state;
    } else {
      previous = null;
      if (state?.wheel && clicks === 0) {
        await page.command('Input.dispatchMouseEvent', {type:'mouseWheel', deltaX:0, ...state.wheel});
      }
    }
    return null;
  }, Boolean, PRO_CARD_WAIT_MILLISECONDS, '套餐入口不可点击或展开后未出现完整 Pro 卡片');
}

async function readPricingModalState(client) {
  return evaluate(client, `(${inspectPricingPage.toString()})()`);
}

async function ensurePersonalPlanType(client, prepare) {
  const readState = async () => {
    await prepare?.();
    return evaluate(client, `(${inspectPersonalPlanType.toString()})()`);
  };
  // 分类未确认时不能进入套餐选择；加载与切换共用整行截止时间，不能提前判失败或默认当作 Personal。
  const deadline = waitDeadline(PRO_CARD_WAIT_MILLISECONDS);
  const inside = state => state?.point && state.point.x >= 0 && state.point.x <= state.viewport.width
    && state.point.y >= 0 && state.point.y <= state.viewport.height;
  let clicks = 0, lastClickAt = 0;
  while (Date.now() < deadline) {
    assertTaskActive();
    const state = await readState();
    if (state?.selected || (state?.enabled && inside(state) && clicks < 2
      && (clicks === 0 || Date.now() - lastClickAt >= 8000))) {
      await sleep(400);
      assertTaskActive();
      const stable = await readState();
      if (state.selected && stable?.selected) return;
      if (!stable?.selected && stable?.enabled && inside(stable) && clicks < 2
        && (clicks === 0 || Date.now() - lastClickAt >= 8000)
        && Math.abs(state.point.x - stable.point.x) < 2 && Math.abs(state.point.y - stable.point.y) < 2) {
        await mouseClick(client, stable.point);
        clicks++;
        lastClickAt = Date.now();
      }
    } else if (state?.enabled && !inside(state)) {
      await client.command('Input.dispatchMouseEvent', {type:'mouseWheel', x:state.viewport.width / 2,
        y:state.viewport.height / 2, deltaX:0, deltaY:state.point.y < 0 ? -400 : 400});
    }
    // 8 秒仅允许对未生效的 Personal 补点一次，补点后仍等待原截止时间，不重跑任务。
    await sleep(DOM_POLL_MILLISECONDS);
  }
  assertTaskActive();
  throw new Error('尚未确认套餐分类 Personal 已选中，停止选择套餐');
}

async function readHomeUpgradeEntry(client, adsMode = true) {
  if (adsMode) {
    const state = await readAdsPowerLoginState(client);
    if (loginStateKind(state) !== 'home' || !state.upgradeEntry) return null;
    const {text, region, point} = state.upgradeEntry;
    return {text, region, point:{...point, label:text, region}, viewport:state.profile.viewport};
  }
  // 暂停开发的无痕模式保留原有入口范围。
  return evaluate(client, `(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
    };
    const inTopRight = (rect) => rect.left > innerWidth * 0.55 && rect.top < Math.min(220, innerHeight * 0.35);
    const buttons = [...document.querySelectorAll('button,a,[role="button"]')]
      .filter((node) => !node.disabled && visible(node));
    const findText = (text, region) => buttons.find((node) => {
      const label = normalize(node.innerText || node.textContent || node.getAttribute('aria-label'));
      if (label !== text) return false;
      const rect = node.getBoundingClientRect();
      return region !== 'top-right' || inTopRight(rect);
    });
    if (findText('Upgrade', 'top-right')) return {text:'Upgrade', region:'top-right'};
    if (findText('Free offer', 'top-right')) return {text:'Free offer', region:'top-right'};
    if (findText('Claim offer')) return {text:'Claim offer', region:'any'};
    return null;
  })()`);
}

async function readAllPlansState(client, amount) {
  const card = await readProCard(client, amount);
  return card || false;
}

async function readProCard(client, amount) {
  if (amount) return evaluate(client, `(${inspectProPricingCard.toString()})(${JSON.stringify(amount)})`);
  return evaluate(client, `(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const marker = [...document.querySelectorAll('body *')]
      .find((node) => /^(ChatGPT Pro|Maximum power)$/i.test(normalize(node.innerText || node.textContent)));
    if (!marker) return null;
    let card = marker;
    for (let depth = 0; card && depth < 10; depth += 1, card = card.parentElement) {
      const button = [...card.querySelectorAll('button,a,[role="button"]')]
        .find((node) => !node.disabled && normalize(node.innerText || node.textContent || node.getAttribute('aria-label')) === 'Upgrade to Pro');
      if (!button) continue;
      const rect = button.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      return {
        title: 'ChatGPT Pro',
        description: 'Pro',
        button: 'Upgrade to Pro',
        point: {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          top: rect.top,
          bottom: rect.bottom,
        },
        viewport: {width: innerWidth, height: innerHeight},
      };
    }
    return null;
  })()`);
}

async function clickProCard(client, onPlans, amount, prepare) {
  const readCard = async () => {
    await prepare?.();
    return readProCard(client, amount);
  };
  const expectedAction = amount ? 'Buy now / Upgrade to Pro / Get started / Start now / Rejoin Pro' : 'Upgrade to Pro';
  const cardWaitMilliseconds = amount ? PRO_CARD_WAIT_MILLISECONDS : 5000;
  // AdsPower 继续按卡片实际加载状态轮询，出现即继续；暂停开发的无痕模式保留 5 秒等待。
  const card = await waitForValue(
    readCard,
    Boolean,
    cardWaitMilliseconds,
    `等待 ${cardWaitMilliseconds / 1000} 秒，仍未找到 ChatGPT Pro / ${expectedAction}`,
  );
  const action = card.button;
  onPlans([{ title: card.title, description: card.description, button: card.button }]);
  let visibleCard = card;
  const deadline = waitDeadline(10000);
  while (Date.now() <= deadline) {
    const point = visibleCard?.point;
    const viewport = visibleCard?.viewport;
    if (point && viewport && point.x >= 0 && point.x <= viewport.width && point.y >= 0 && point.y <= viewport.height) break;
    if (point && viewport) {
      await client.command('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: viewport.width / 2,
        y: viewport.height / 2,
        deltaX: 0,
        deltaY: point.y > viewport.height ? 620 : -620,
      });
    }
    await sleep(300);
    visibleCard = await readCard();
  }
  assertTaskActive();
  if (!visibleCard?.point || visibleCard.point.y < 0 || visibleCard.point.y > visibleCard.viewport.height) {
    throw new Error(`已识别 Pro，但 ${action} 未滚动到可视区域`);
  }
  // 套餐列表展开后仍会继续排版；按钮稳定一秒后重新读取坐标，避免点击落在旧位置。
  await sleep(1000);
  visibleCard = await readCard();
  if (!visibleCard?.point || visibleCard.point.y < 0 || visibleCard.point.y > visibleCard.viewport.height) {
    throw new Error(`Pro 已识别，但 ${action} 在点击前离开了可视区域`);
  }
  if (amount && visibleCard.selectionStage !== 'checkout' && !visibleCard.selected) throw new Error(`Pro 月费未保持在 $${amount}，停止进入结账`);
  await mouseClick(client, visibleCard.point);

  const readTransition = async () => {
    await prepare?.();
    return evaluate(client, `(() => {
    const text = document.body?.innerText || '';
    return /\\/checkout\\//.test(location.href) || text.includes('Getting your plan ready');
    })()`);
  };
  try {
    await waitForValue(readTransition, Boolean, 12000, `${action} 已点击，但页面没有进入购买流程`);
  } catch (firstError) {
    if (taskWaitScope.getStore()) throw firstError;
    // React 水合阶段可能吞掉第一次鼠标事件；只重新定位并补点当前 Pro 卡片的购买按钮一次。
    const retryCard = await readCard();
    if (!retryCard?.point || retryCard.point.y < 0 || retryCard.point.y > retryCard.viewport.height) throw firstError;
    if (amount && retryCard.selectionStage !== 'checkout' && !retryCard.selected) throw firstError;
    await mouseClick(client, retryCard.point);
    try {
      await waitForValue(readTransition, Boolean, 12000, `补点 ${action} 后仍未进入购买流程`);
    } catch {
      throw firstError;
    }
  }
  return action;
}

async function selectProAmount(client, amount, prepare) {
  const readCard = async () => {
    await prepare?.();
    return readProCard(client, amount);
  };
  // 等待 Pro 卡片和价格按钮进入视口，共用整行剩余时间；坐标不稳定时不点击，避免选到邻近套餐。
  const deadline = waitDeadline(15000);
  while (Date.now() < deadline) {
    const card = await readCard();
    if (card?.selectionStage === 'checkout') return 'checkout';
    const p = card?.optionPoint;
    if (p && p.x >= 0 && p.x <= card.viewport.width && p.y >= 0 && p.y <= card.viewport.height) {
      await sleep(400);
      const stable = await readCard();
      const next = stable?.optionPoint;
      if (next && Math.abs(next.x - p.x) < 2 && Math.abs(next.y - p.y) < 2
        && next.x >= 0 && next.x <= stable.viewport.width && next.y >= 0 && next.y <= stable.viewport.height) {
        if (!stable.selected) await mouseClick(client, next);
        // 卡片月费及选中态都更新才点购买；正式任务继续等整行剩余时间，不能默认选 $100。
        await waitForValue(readCard, (value) => value?.selected, 5000, `Pro $${amount} 已点击，但卡片月费或选中状态没有更新`);
        return 'pricing';
      }
    } else if (card) {
      await client.command('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: card.viewport.width / 2, y: card.viewport.height / 2,
        deltaX: 0, deltaY: p && p.y < 0 ? -400 : 400,
      });
    }
    await sleep(DOM_POLL_MILLISECONDS);
  }
  assertTaskActive();
  throw new Error(`没有找到稳定可点击的 Pro $${amount} 规格按钮`);
}

async function readProCheckoutOptions(client, amount) {
  return evaluate(client, `(${inspectProCheckoutOptions.toString()})(${JSON.stringify(amount)})`);
}

async function selectProCheckoutAmount(client, amount) {
  const readOptions = async () => {
    await readAdsPowerLoginState(client);
    return readProCheckoutOptions(client, amount);
  };
  // 配置页加载、选中属性和布局均等待整行剩余时间；未找到对应金额时绝不沿用默认 $100 填卡。
  const deadline = waitDeadline(CHECKOUT_WAIT_MILLISECONDS);
  const inViewport = state => state?.optionPoint && state.optionPoint.x >= 0 && state.optionPoint.x <= state.viewport.width
    && state.optionPoint.y >= 0 && state.optionPoint.y <= state.viewport.height;
  while (Date.now() < deadline) {
    assertTaskActive();
    const state = await readOptions();
    if (state?.selected) return;
    if (state?.enabled && inViewport(state)) {
      await sleep(400);
      const stable = await readOptions();
      if (stable?.selected) return;
      if (stable?.enabled && inViewport(stable)
        && Math.abs(state.optionPoint.x - stable.optionPoint.x) < 2
        && Math.abs(state.optionPoint.y - stable.optionPoint.y) < 2) {
        await mouseClick(client, stable.optionPoint);
        await waitForValue(readOptions, next => next?.selected, CHECKOUT_WAIT_MILLISECONDS,
          `Pro 配置页 $${amount} 已点击，但单选状态尚未更新`);
        return;
      }
    } else if (state && !inViewport(state)) {
      await client.command('Input.dispatchMouseEvent', {type:'mouseWheel', x:state.viewport.width / 2,
        y:state.viewport.height / 2, deltaX:0, deltaY:state.optionPoint.y < 0 ? -400 : 400});
    }
    await sleep(DOM_POLL_MILLISECONDS);
  }
  assertTaskActive();
  throw new Error(`Pro 配置页尚未出现稳定可点击的 $${amount} 规格`);
}

async function waitForCheckout(client) {
  return waitForValue(
    () => evaluate(client, `(() => ({
      href: location.href,
      configurePlan: (document.body?.innerText || '').includes('Configure your plan')
    }))()`),
    (state) => /\/checkout\//.test(state?.href || '') && state?.configurePlan,
    CHECKOUT_WAIT_MILLISECONDS,
    '点击 Upgrade to Pro 后支付页面未加载完成',
  );
}

async function selectMultiplier(client, multiplier) {
  const label = `${multiplier} more usage than Plus`;
  const point = await waitForValue(
    () => evaluate(client, `(() => {
      const label = ${JSON.stringify(label)};
      const visible = (node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; };
      const node = [...document.querySelectorAll('[role="radio"],input[type="radio"],label,button')]
        .find((item) => visible(item) && (item.innerText || item.textContent || item.getAttribute('aria-label') || '').includes(label));
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    })()`),
    Boolean,
    15000,
    `没有找到 ${multiplier} 套餐选项`,
  );
  await mouseClick(client, point);

  const expectedAmount = multiplier === '20x' ? '$200.00' : '$100.00';
  await waitForValue(
    () => evaluate(client, `(() => {
      const label = ${JSON.stringify(label)};
      const radios = [...document.querySelectorAll('[role="radio"],input[type="radio"]')];
      const selected = radios.some((node) => {
        const text = node.innerText || node.textContent || node.getAttribute('aria-label') || '';
        return text.includes(label) && (node.checked || node.getAttribute('aria-checked') === 'true');
      });
      const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ');
      return {
        selected,
        // 单选卡片本身也显示价格，必须校验右侧 Due today 已更新，不能把旧价格当成功。
        amountReady: new RegExp('Due today\\\\s*' + ${JSON.stringify(expectedAmount.replace('$', '\\$'))}).test(bodyText),
      };
    })()`),
    (state) => state?.selected && state?.amountReady,
    10000,
    `${multiplier} 已点击，但价格没有更新为 ${expectedAmount}`,
  );
}

function keyDescriptor(character) {
  const value = String(character || '');
  if (/^\d$/.test(value)) return { key: value, code: `Digit${value}`, keyCode: value.charCodeAt(0) };
  if (/^[a-z]$/i.test(value)) {
    const upper = value.toUpperCase();
    return { key: value, code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
  }
  if (value === ' ') return { key: ' ', code: 'Space', keyCode: 32 };
  return { key: value, code: '', keyCode: value.charCodeAt(0) || 0 };
}

async function dispatchKey(client, key, code, keyCode) {
  await client.command('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
  await client.command('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
}

async function typeWithKeyboard(client, text, options = {}) {
  const intervalMilliseconds = Math.max(20, Number(options.intervalMilliseconds) || 35);
  const describeKey = options.describeKey || keyDescriptor;
  for (const character of String(text || '')) {
    const descriptor = describeKey(character);
    const modifiers = descriptor.modifiers === undefined ? {} : {modifiers:descriptor.modifiers};
    await client.command('Input.dispatchKeyEvent', {
      ...modifiers,
      type: 'rawKeyDown',
      key: descriptor.key,
      code: descriptor.code,
      windowsVirtualKeyCode: descriptor.keyCode,
      nativeVirtualKeyCode: descriptor.keyCode,
    });
    await client.command('Input.dispatchKeyEvent', {
      ...modifiers,
      type: 'char',
      key: descriptor.key,
      code: descriptor.code,
      text: character,
      unmodifiedText: character,
      windowsVirtualKeyCode: descriptor.keyCode,
      nativeVirtualKeyCode: descriptor.keyCode,
    });
    await client.command('Input.dispatchKeyEvent', {
      ...modifiers,
      type: 'keyUp',
      key: descriptor.key,
      code: descriptor.code,
      windowsVirtualKeyCode: descriptor.keyCode,
      nativeVirtualKeyCode: descriptor.keyCode,
    });
    // 外部表单对连续输入较敏感，保留按键间隔，避免字符被 Stripe 等页面吞掉。
    await sleep(intervalMilliseconds);
  }
}

function typeAccountEmail(client, email) {
  const punctuation = {
    '.':['Period',190], '@':['Digit2',50,8], '-':['Minus',189], '_':['Minus',189,8],
    '+':['Equal',187,8], "'":['Quote',222],
  };
  // 句点的 ASCII 46 和 Delete 的虚拟键码相同，邮箱输入用标准 Period 键。
  return typeWithKeyboard(client,email,{describeKey(character) {
    const entry = punctuation[character];
    if (!entry) return keyDescriptor(character);
    const [code,keyCode,modifiers] = entry;
    return {key:character,code,keyCode,modifiers};
  }});
}

async function clearFocusedField(client, currentLength) {
  await dispatchKey(client, 'End', 'End', 35);
  for (let index = 0; index < Math.max(8, Number(currentLength || 0) + 4); index += 1) {
    await dispatchKey(client, 'Backspace', 'Backspace', 8);
  }
}

async function focusAndType(client, selector, value, options = {}) {
  const initial = await evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView?.({block:'center', inline:'center'});
    element.focus();
    return {active: document.activeElement === element, length: String(element.value || '').length};
  })()`);
  if (!initial?.active) throw new Error(`输入框不存在或不能聚焦：${options.label || selector}`);

  // 所有输入都逐字符发送 keyDown/char/keyUp，随后 Tab 失焦，让页面自己的校验逻辑生效。
  await clearFocusedField(client, initial.length);
  await typeWithKeyboard(client, value, { intervalMilliseconds: options.intervalMilliseconds });
  await dispatchKey(client, 'Tab', 'Tab', 9);
  await sleep(300);

  // 银行卡三个字段会联动校验。填写过程中出现 incomplete 属于临时状态，必须等整组输入完成后再判断。
  if (options.validateAfterInput === false) return;

  const readState = () => evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    return {value: element.value || '', invalid: element.getAttribute('aria-invalid') === 'true'};
  })()`);
  const normalize = options.normalize || ((item) => String(item || '').trim());
  const accepted = state => state && normalize(state.value) === normalize(value) && !state.invalid;
  if (!accepted(await readState())) {
    throw new Error(`${options.label || selector} 的键盘输入未被页面接受`);
  }
}

async function chooseSelectWithKeyboard(client, selector, searchText, acceptedValues, label) {
  const initial = await evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView?.({block:'center', inline:'center'});
    element.focus();
    return {active: document.activeElement === element};
  })()`);
  if (!initial?.active) throw new Error(`下拉框不存在或不能聚焦：${label}`);
  await dispatchKey(client, 'Home', 'Home', 36);
  await typeWithKeyboard(client, searchText);
  await dispatchKey(client, 'Enter', 'Enter', 13);
  await dispatchKey(client, 'Tab', 'Tab', 9);
  await sleep(300);
  const selected = await evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    return element ? {value: element.value || '', text: element.selectedOptions?.[0]?.textContent || ''} : null;
  })()`);
  const normalized = [selected?.value, selected?.text].map((item) => String(item || '').trim().toLowerCase());
  if (!acceptedValues.some((item) => normalized.includes(String(item).trim().toLowerCase()))) {
    throw new Error(`${label} 的键盘选择未被页面接受`);
  }
}

function readStripeCardFormExpression() {
  return `(() => {
    const visible = (node) => {
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !node.disabled;
    };
    const number = document.querySelector('#payment-numberInput');
    const expiry = document.querySelector('#payment-expiryInput');
    const cvc = document.querySelector('#payment-cvcInput');
    const cardTab = [...document.querySelectorAll('button,[role="tab"]')]
      .find((node) => visible(node) && String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim() === 'Card');
    const cardRect = cardTab?.getBoundingClientRect();
    const numberRect = number?.getBoundingClientRect();
    return {
      numberReady: visible(number),
      expiryReady: visible(expiry),
      cvcReady: visible(cvc),
      cardTabVisible: Boolean(cardTab),
      cardSelected: Boolean(cardTab && (
        cardTab.getAttribute('aria-selected') === 'true'
        || cardTab.getAttribute('aria-checked') === 'true'
        || cardTab.getAttribute('data-state') === 'selected'
      )),
      cardPoint: cardRect ? {x: cardRect.left + cardRect.width / 2, y: cardRect.top + cardRect.height / 2} : null,
      signature: [
        visible(number),
        visible(expiry),
        visible(cvc),
        Math.round(numberRect?.left || 0),
        Math.round(numberRect?.top || 0),
        Math.round(numberRect?.width || 0),
        Math.round(numberRect?.height || 0),
      ].join(','),
    };
  })()`;
}

async function readStripeCardFormState(payment) {
  return evaluate(payment, readStripeCardFormExpression());
}

function isStripeCardFormReady(state) {
  return Boolean(state?.numberReady && state?.expiryReady && state?.cvcReady);
}

function summarizeStripeIframeTargets(targets) {
  const seen = [];
  for (const item of targets) {
    if (item.type !== 'iframe' || !/stripe/i.test(item.url || '')) continue;
    const url = String(item.url || '');
    const file = (url.split('#')[0].split('?')[0].split('/').pop() || '')
      .replace(/-[a-f0-9]{8,}.*$/i, '');
    const component = decodeURIComponent(url.match(/componentName=([^&]+)/i)?.[1] || '');
    const elementKind = decodeURIComponent(url.match(/elementId=([^&-]+)/i)?.[1] || '');
    const summary = [file, component && `componentName=${component}`, elementKind && `elementId=${elementKind}`]
      .filter(Boolean)
      .join(' ');
    if (summary && !seen.includes(summary)) seen.push(summary);
    if (seen.length >= 12) break;
  }
  return seen;
}

// 只读取账号设置中“邮箱”这一行，不能用账单邮箱、昵称、历史记录或页面中任意邮箱代替。
function inspectAccountEmail() {
  if (location.origin !== 'https://chatgpt.com' || location.pathname !== '/settings/account') return null;
  const emails = new Set();
  for (const node of document.querySelectorAll('main span')) {
    const row = node.parentElement?.parentElement;
    const label = row?.firstElementChild?.innerText?.split('\n')[0].trim();
    if (!/^(Email|Email address|电子邮件|邮箱|电子邮箱)$/i.test(label) || !node.offsetWidth || !node.offsetHeight
        || getComputedStyle(node).visibility === 'hidden') continue;
    const value = node.innerText.trim().toLowerCase();
    if (/^[^\s@*•]+@[^\s@*•]+\.[^\s@*•]+$/.test(value)) emails.add(value);
  }
  return emails.size === 1 ? [...emails][0] : null;
}

async function verifyPurchaseAccount(page, debugPort, row, onStep, onStatus) {
  // 只接受原始数字及常见分隔符。表格把卡号转成科学计数法时不能去掉字母后继续付款。
  if (!/^\d{12,19}$/.test(String(row.cardNumber).replace(/[\s-]/g, '')) ||
      !/^(0[1-9]|1[0-2])\/?\d{2}$/.test(String(row.expires_at)) || !/^\d{3,4}$/.test(String(row.cvv))) {
    throw new Error('本行银行卡资料格式异常，请核对卡号、有效期与安全码，未填写银行卡');
  }
  onStep('填卡前核对当前登录邮箱与导入行');
  const {targetInfo} = await page.command('Target.getTargetInfo');
  // 在同一浏览器上下文单独核对，避免离开结账页或误读其他标签。只关闭自己创建的标签。
  const {targetId} = await page.command('Target.createTarget', {url:'https://chatgpt.com/settings/account', background:true});
  if (!targetId) throw new Error('无法打开账号核对页，未填写银行卡');
  let account;
  try {
    const info = await page.command('Target.getTargetInfo', {targetId});
    if (info.targetInfo.browserContextId !== targetInfo.browserContextId) throw new Error('账号核对页与结账页不在同一环境');
    const target = await waitForValue(async () => (await getTargets(debugPort)).find(item => item.id === targetId)?.webSocketDebuggerUrl,
      Boolean, ROW_TIMEOUT_MILLISECONDS, '账号核对页尚未就绪');
    account = await connectCdp(target);
    let notified = false, slow = false, previous = '';
    const started = Date.now();
    await waitForValue(async () => {
      const state = await readAdsPowerLoginState(account).catch(error => {
        if (isLoggedOutError(error)) throw error;
        assertTaskActive();
        return null;
      });
      const actual = state?.ready && !state.manualVerification && !state.emailVerification && await evaluate(account, '(' + inspectAccountEmail.toString() + ')()').catch(() => null);
      if (actual && actual === previous) {
        if (actual !== String(row.email).trim().toLowerCase()) throw new Error('登录邮箱与本行导入邮箱不一致，未填写银行卡，请核对浏览器编号');
        return true;
      }
      previous = actual;
      // 加载慢只记进度，不能据此切换窗口。需要人工验证时提示一次，仍须通过原邮箱核对。
      if (!notified && (state?.manualVerification || state?.emailVerification || state?.hasPasswordInput)) {
        notified = true;
        onStatus('请在账号设置标签完成人工验证，核对通过前不会填卡');
      } else if (!notified && !slow && Date.now() - started >= 8000) {
        slow = true;
        onStep('正在后台等待账号设置页显示唯一登录邮箱，核对通过前不会填卡');
      }
      return false;
    }, Boolean, ROW_TIMEOUT_MILLISECONDS, '未能核对登录邮箱', 500);
    onStep('登录邮箱已与本行匹配');
  } finally {
    account?.close();
    await page.command('Target.closeTarget', {targetId}).catch(() => {});
  }
}

// 跨域表单也必须由本行结账文档持有。窗口内即使另有同款支付页，也不跨标签取第一个表单。
async function checkoutDocument(page) {
  const {frameTree:{frame}} = await page.command('Page.getFrameTree');
  if (!frame.loaderId || !/^https:\/\/chatgpt\.com\/checkout\//.test(frame.url)) throw new Error('未能确认本行结账页，未提交付款');
  return frame.loaderId;
}

async function ownedStripeTargets(checkout, targets, pattern) {
  const matches = targets.filter(item => item.type === 'iframe' && pattern.test(item.url || '') && item.webSocketDebuggerUrl);
  if (!checkout) return matches;
  const {page, loaderId} = checkout;
  if (await checkoutDocument(page) !== loaderId) throw new Error('结账页已更换，未提交付款');
  const owned = [];
  for (const target of matches) {
    if (!target.id || !/^https:\/\/js\.stripe\.com\//i.test(target.url)) continue;
    const owner = await page.command('DOM.getFrameOwner', {frameId:target.id}).catch(() => null);
    if (owner?.backendNodeId) owned.push(target);
  }
  if (owned.length > 1) throw new Error('当前结账页存在多个同类支付表单，无法唯一匹配，未提交付款');
  return owned;
}

async function verifyCardBinding(checkout, debugPort, row) {
  const [target] = await ownedStripeTargets(checkout, await getTargets(debugPort), STRIPE_PAYMENT_TARGET_PATTERN);
  if (!target || target.id !== checkout.paymentId) throw new Error('银行卡表单已更换或无法核对，未提交付款');
  const payment = await connectCdp(target.webSocketDebuggerUrl);
  try {
    if (!await stripeCardMatches(payment, row)) throw new Error('银行卡资料与本行不一致或无法核对，未提交付款');
  } finally {
    payment.close();
  }
}

async function waitForStripeTarget(debugPort, targetPattern, readySelector, label, checkout) {
  try {
    return await waitForValue(async () => {
      const targets = await getTargets(debugPort);
      const candidates = await ownedStripeTargets(checkout, targets, targetPattern);
      for (const target of candidates) {
        const frame = await connectCdp(target.webSocketDebuggerUrl, 5000);
        try {
          await frame.command('Runtime.enable');
          const waitForCardForm = readySelector === '#payment-numberInput';
          const state = waitForCardForm
            ? await readStripeCardFormState(frame)
            : await evaluate(frame, `(() => {
                const element = document.querySelector(${JSON.stringify(readySelector)});
                if (!element) return {ready:false};
                const rect = element.getBoundingClientRect();
                return {ready: rect.width > 0 && rect.height > 0 && !element.disabled};
              })()`);
          const ready = waitForCardForm ? isStripeCardFormReady(state) : Boolean(state?.ready);
          if (ready) return { frame, id:target.id };
          // Stripe 偶尔保留 PayPal 等其它方式；必须先点 Card，并等到卡号/有效期/CVV 都刷新出来，才能开始打字。
          if (waitForCardForm && state?.cardPoint && !state.cardSelected) await mouseClick(frame, state.cardPoint);
        } catch {
          frame.close();
        }
        frame.close();
      }
      return null;
    }, Boolean, STRIPE_WAIT_MILLISECONDS, `等待 ${label} 超时`);
  } catch (error) {
    // 超时只记录 iframe 文件名和 componentName，避免把 Stripe URL 里的邮箱或公钥写进日志。
    const observed = summarizeStripeIframeTargets(await getTargets(debugPort).catch(() => []));
    throw new Error(`${error.message}；当前 Stripe iframe：${observed.join(' | ') || '无'}`);
  }
}

async function waitForStripeCardPaymentReady(payment, onStep = () => {}) {
  onStep('等待 Card 支付表单刷新完成');
  await waitForValue(
    () => readStripeCardFormState(payment),
    isStripeCardFormReady,
    STRIPE_WAIT_MILLISECONDS,
    // 等待卡号、有效期、CVV 都出现；超时说明 Card 区块还在重绘，这时打字会被打断并关闭当前 Profile。
    '已进入支付页，但 Card 卡号/有效期/CVV 输入框仍未刷新完成',
  );
  // 套餐切换或点 Card 后 Stripe 会重建输入框；签名连续稳定后才允许输入卡号。
  const stable = await waitForValue(
    async () => {
      const before = await readStripeCardFormState(payment);
      await sleep(800);
      const after = await readStripeCardFormState(payment);
      return { before, after };
    },
    (state) => isStripeCardFormReady(state?.before)
      && isStripeCardFormReady(state?.after)
      && state.before.signature === state.after.signature,
    12000,
    'Card 支付表单仍在刷新，输入框位置尚未稳定',
  );
  return stable.after;
}

function normalizeDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function stripeExpiryKeyboardValue(value) {
  const expiresAt = normalizeDigits(value);
  // CSV 使用 MMYY（如 0931）；Stripe 的当前输入框会自行补齐单数月份前面的 0，因此键盘只输入 931。
  return expiresAt.length === 4 && expiresAt.startsWith('0') ? expiresAt.slice(1) : expiresAt;
}

// 只在本机内存做逐项比对。不要把期望卡资料写入网页脚本，也不要向错误、轮询结果或日志返回原值。
async function stripeCardMatches(payment, row, exact = true) {
  const values = await evaluate(payment, `(() => {
    const fields = ['#payment-numberInput','#payment-expiryInput','#payment-cvcInput'].map(selector => document.querySelector(selector));
    if (fields.some(node => !node || node.disabled || !node.offsetWidth || !node.offsetHeight ||
      node.getAttribute('aria-invalid') === 'true' || getComputedStyle(node).visibility === 'hidden')) return null;
    const errors = [...document.querySelectorAll('[role="alert"], .p-FieldError, [id$="-error"]')];
    if (errors.some(node => node.offsetWidth && node.offsetHeight && node.innerText.trim())) return null;
    return fields.map(node => node.value);
  })()`);
  if (!Array.isArray(values) || values.length !== 3) return false;
  const expected = [row.cardNumber, row.expires_at, row.cvv].map(normalizeDigits);
  if (!exact) return values.every((value, i) => normalizeDigits(value).length === expected[i].length);
  const matches = expected.every((digits, i) => digits && /^[\d\s/-]+$/.test(values[i]) && normalizeDigits(values[i]) === digits);
  if (!matches && values.every((value, i) => normalizeDigits(value).length === expected[i].length)) {
    throw new Error('银行卡资料与本行不一致，未提交付款');
  }
  return matches;
}

async function waitForCompletedStripeCard(payment, row, exact) {
  return waitForValue(() => stripeCardMatches(payment, row, exact), Boolean, STRIPE_WAIT_MILLISECONDS, '银行卡三项未通过最终校验');
}

async function readStripeFieldDigits(payment, selector) {
  return evaluate(payment, `String(document.querySelector(${JSON.stringify(selector)})?.value || '').replace(/\\D/g, '')`);
}

async function focusStripeField(payment, selector, label) {
  const initial = await evaluate(payment, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView?.({block:'center', inline:'center'});
    element.focus();
    return {active: document.activeElement === element, length: String(element.value || '').replace(/\\D/g, '').length};
  })()`);
  if (!initial?.active) throw new Error(`输入框不存在或不能聚焦：${label}`);
  return initial;
}

async function fillStripeCardFieldStep(payment, { selector, value, expectedDigitsLength, label }) {
  const typeField = async (intervalMilliseconds) => {
    await focusAndType(payment, selector, value, { validateAfterInput: false, intervalMilliseconds, label });
    // 每个字段完整输入并失焦后停顿，等待 Stripe 格式化完成，再处理下一个输入框。
    await sleep(800);
    return (await readStripeFieldDigits(payment, selector)).length;
  };

  let receivedDigitsLength = await typeField(140);
  if (receivedDigitsLength !== expectedDigitsLength) {
    // 只重输当前发生吞键的字段一次；其他已完成字段不动，也不重跑整条任务。
    receivedDigitsLength = await typeField(180);
  }
  if (receivedDigitsLength !== expectedDigitsLength) {
    throw new Error(`${label} 未完整输入：页面只接收到 ${receivedDigitsLength} 位，预期 ${expectedDigitsLength} 位`);
  }
}

async function fillStripeCardNumberStep(payment, cardNumber, onStep = () => {}) {
  const selector = '#payment-numberInput';
  const expectedDigits = normalizeDigits(cardNumber);
  const expectedDigitsLength = expectedDigits.length;
  // 卡号输入可能被 Stripe 刷新打断；在当前字段内继续补齐剩余位数，超时后才失败并关闭当前 Profile。
  const deadline = waitDeadline(STRIPE_WAIT_MILLISECONDS);
  let intervalMilliseconds = 140;
  let waitForRefresh = false;

  const currentDigits = async () => normalizeDigits(await readStripeFieldDigits(payment, selector));

  while (Date.now() <= deadline) {
    if (waitForRefresh) await waitForStripeCardPaymentReady(payment, onStep);
    waitForRefresh = false;
    let typed = '';
    try {
      typed = await currentDigits();
    } catch {
      onStep('卡号输入被页面刷新打断，等待 Card 支付表单出现后继续输入');
      intervalMilliseconds = 180;
      waitForRefresh = true;
      continue;
    }
    if (typed === expectedDigits) break;
    await focusStripeField(payment, selector, '银行卡号');
    typed = await currentDigits();
    if (typed && !expectedDigits.startsWith(typed)) {
      await clearFocusedField(payment, typed.length);
      typed = '';
    }
    const remaining = expectedDigits.slice(typed.length);
    for (const character of remaining) {
      if (Date.now() > deadline) break;
      try {
        await typeWithKeyboard(payment, character, { intervalMilliseconds });
        let after = await currentDigits();
        if (after.length === typed.length) {
          await sleep(120);
          after = await currentDigits();
        }
        if (!after || !expectedDigits.startsWith(after) || after.length <= typed.length) {
          // 页面刷新会丢掉后续按键；等 Card 表单重新出现后从已接收前缀继续输入，不重跑整条任务。
          onStep('卡号输入被页面刷新打断，等待 Card 支付表单出现后继续输入');
          intervalMilliseconds = 180;
          waitForRefresh = true;
          break;
        }
        typed = after;
      } catch {
        onStep('卡号输入被页面刷新打断，等待 Card 支付表单出现后继续输入');
        intervalMilliseconds = 180;
        waitForRefresh = true;
        break;
      }
    }
    if (!waitForRefresh && typed === expectedDigits) break;
    if (!waitForRefresh && typed !== expectedDigits) waitForRefresh = true;
  }

  const receivedDigitsLength = (await currentDigits()).length;
  if (receivedDigitsLength !== expectedDigitsLength) {
    throw new Error(`银行卡号 未完整输入：页面只接收到 ${receivedDigitsLength} 位，预期 ${expectedDigitsLength} 位`);
  }
  await dispatchKey(payment, 'Tab', 'Tab', 9);
  await sleep(800);
}

function stateName(state) {
  const names = {
    AL:'Alabama', AK:'Alaska', AZ:'Arizona', AR:'Arkansas', CA:'California', CO:'Colorado', CT:'Connecticut', DE:'Delaware', FL:'Florida', GA:'Georgia', HI:'Hawaii', ID:'Idaho', IL:'Illinois', IN:'Indiana', IA:'Iowa', KS:'Kansas', KY:'Kentucky', LA:'Louisiana', ME:'Maine', MD:'Maryland', MA:'Massachusetts', MI:'Michigan', MN:'Minnesota', MS:'Mississippi', MO:'Missouri', MT:'Montana', NE:'Nebraska', NV:'Nevada', NH:'New Hampshire', NJ:'New Jersey', NM:'New Mexico', NY:'New York', NC:'North Carolina', ND:'North Dakota', OH:'Ohio', OK:'Oklahoma', OR:'Oregon', PA:'Pennsylvania', RI:'Rhode Island', SC:'South Carolina', SD:'South Dakota', TN:'Tennessee', TX:'Texas', UT:'Utah', VT:'Vermont', VA:'Virginia', WA:'Washington', WV:'West Virginia', WI:'Wisconsin', WY:'Wyoming', DC:'District of Columbia',
  };
  const value = String(state || '').trim();
  return names[value.toUpperCase()] || value;
}

async function fillStripeCard(debugPort, row, onStep = () => {}, checkout) {
  const target = await waitForStripeTarget(
    debugPort,
    STRIPE_PAYMENT_TARGET_PATTERN,
    '#payment-numberInput',
    'Stripe Card 输入框',
    checkout,
  );
  const payment = target.frame;
  try {
    const expiryKeyboardValue = stripeExpiryKeyboardValue(row.expires_at);
    await waitForStripeCardPaymentReady(payment, onStep);
    onStep('Card 支付表单已稳定，逐字符输入银行卡号');
    await fillStripeCardNumberStep(payment, row.cardNumber, onStep);
    onStep('银行卡号已完整输入，逐字符输入有效期');
    await fillStripeCardFieldStep(payment, {
      selector: '#payment-expiryInput',
      value: expiryKeyboardValue,
      expectedDigitsLength: normalizeDigits(row.expires_at).length,
      label: '银行卡有效期',
    });
    onStep('有效期已完整输入，逐字符输入 CVV');
    await fillStripeCardFieldStep(payment, {
      selector: '#payment-cvcInput',
      value: row.cvv,
      expectedDigitsLength: normalizeDigits(row.cvv).length,
      label: 'CVV',
    });
    onStep('CVV 已完整输入，统一执行 Stripe 最终校验');
    await waitForCompletedStripeCard(payment, row, Boolean(checkout));
    if (checkout) checkout.paymentId = target.id;
  } finally {
    payment.close();
  }
}

async function readStripeAddressControl(client, selector, focusValue = null) {
  return evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    const ready = rect.width > 0 && rect.height > 0 && !element.disabled && !element.readOnly;
    const read = () => {
      const value = String(element.value || '');
      const option = element.selectedOptions?.[0];
      const text = String(option?.textContent || '').trim();
      const prompt = /^(?:(?:select|choose)(?:\\s+.+)?|state|province)$/i;
      const placeholder = element.tagName === 'SELECT' && (option?.disabled || prompt.test(value.trim()) || prompt.test(text));
      return {value, text, filled:Boolean(value.trim()) && !placeholder};
    };
    const before = read();
    const focusValue = ${JSON.stringify(focusValue)};
    // 只给已确认的前缀或空字段聚焦，防止回到重绘后已被自动填充的控件时继续打字。
    if (ready && focusValue !== null && (focusValue === '' ? !before.filled : before.value === focusValue)) {
      element.scrollIntoView?.({block:'center', inline:'center'});
      element.focus();
    }
    return {...read(), ready, focused:document.activeElement === element,
      caretAtEnd:element.selectionStart == null || element.selectionStart === String(element.value || '').length,
      invalid:element.getAttribute('aria-invalid') === 'true'};
  })()`);
}

async function fillStripeAddressFieldIfEmpty(client, selector, value, options = {}) {
  const label = options.label || '地址字段';
  const expected = String(value || '').trim();
  const onStep = options.onStep || (() => {});
  const start = await waitForValue(async () => {
    const state = await readStripeAddressControl(client, selector, '');
    return state?.ready && (state.filled || state.focused) ? {filled:state.filled} : null;
  }, Boolean, STRIPE_WAIT_MILLISECONDS, `${label} 输入框尚未准备好`);
  if (start.filled) {
    onStep(`${label} 已有内容，跳过输入`);
    return 'skipped';
  }

  const typeSuffix = async (prefix, intervalMilliseconds) => {
    let typed = prefix;
    for (const character of expected.slice(prefix.length)) {
      const state = await readStripeAddressControl(client, selector);
      if (!typed && state?.filled) return 'prefilled';
      if (!state?.ready || !state.focused || !state.caretAtEnd || state.value !== typed) break;
      await typeWithKeyboard(client, character, {intervalMilliseconds});
      typed += character;
    }
  };

  const waitForResult = async allowResume => {
    let previous = null;
    let tabbed = false;
    // 只等整行剩余时间。两次一致才认定输入已稳定，或认定本次输入确实只留下了前缀。
    return await waitForValue(async () => {
      const state = await readStripeAddressControl(client, selector);
      const complete = state?.ready && state.value.trim() === expected;
      if (complete && state.focused && !tabbed) {
        await dispatchKey(client, 'Tab', 'Tab', 9);
        tabbed = true;
        previous = null;
        return null;
      }
      const action = complete && !state.invalid && !state.focused ? 'done'
        : allowResume && state?.ready && state.value !== expected && expected.startsWith(state.value) ? 'resume' : '';
      const result = action ? {action, prefix:state.value} : null;
      const stable = result && previous?.action === action && previous.prefix === result.prefix;
      previous = result;
      return stable ? result : null;
    }, Boolean, STRIPE_WAIT_MILLISECONDS, `${label} 尚未稳定接受键盘输入`);
  };

  if (await typeSuffix('', options.intervalMilliseconds) === 'prefilled') {
    onStep(`${label} 已有内容，跳过输入`);
    return 'skipped';
  }
  const first = await waitForResult(true);
  if (first.action === 'done') return 'typed';

  // 只补本次输入留下的前缀，最多一次。控件改填了其他内容时保留原值并等待校验。
  const resumed = await readStripeAddressControl(client, selector, first.prefix);
  if (resumed?.ready && resumed.focused && resumed.value === first.prefix) {
    onStep(`${label} 输入被打断，继续补齐当前字段`);
    if (first.prefix) await dispatchKey(client, 'End', 'End', 35);
    await typeSuffix(first.prefix, 180);
  }
  await waitForResult(false);
  return 'typed';
}

async function chooseStripeSelectIfEmpty(client, selector, searchText, acceptedValues, label, onStep = () => {}) {
  const start = await waitForValue(async () => {
    const state = await readStripeAddressControl(client, selector, '');
    return state?.ready && (state.filled || state.focused) ? {filled:state.filled} : null;
  }, Boolean, STRIPE_WAIT_MILLISECONDS, `${label} 下拉框尚未准备好`);
  if (start.filled) {
    onStep(`${label} 已有内容，跳过选择`);
    return 'skipped';
  }
  const focused = async () => (await readStripeAddressControl(client, selector))?.focused;
  const choose = async () => {
    if (!(await focused())) return;
    await dispatchKey(client, 'Home', 'Home', 36);
    for (const character of searchText) {
      if (!(await focused())) break;
      await typeWithKeyboard(client, character);
    }
    if (await focused()) await dispatchKey(client, 'Enter', 'Enter', 13);
    if (await focused()) await dispatchKey(client, 'Tab', 'Tab', 9);
  };
  const normalize = value => value.trim().toLowerCase();
  const accepted = acceptedValues.map(value => normalize(String(value)));
  // 失焦后州选项可能随表单重绘，连续两次确认实际选中项再填邮编。
  const waitForSelection = async allowRetry => {
    let previous = '';
    return await waitForValue(async () => {
      const state = await readStripeAddressControl(client, selector);
      const matched = state?.ready && state.filled && !state.invalid && !state.focused
        && [state.value, state.text].some(value => accepted.includes(normalize(value)));
      const action = matched ? 'done' : allowRetry && state?.ready && !state.filled ? 'retry' : '';
      const stable = action === previous;
      previous = action;
      return stable ? action : '';
    }, Boolean, STRIPE_WAIT_MILLISECONDS, `${label} 尚未稳定选中`);
  };
  await choose();
  if (await waitForSelection(true) === 'retry') {
    const refreshed = await readStripeAddressControl(client, selector, '');
    if (refreshed?.ready && refreshed.focused && !refreshed.filled) {
      onStep(`${label} 选择被打断，重新选择当前州`);
      await choose();
    }
    await waitForSelection(false);
  }
  return 'typed';
}

async function readStripeCountryState(address) {
  return evaluate(address, `(() => {
    const element = document.querySelector('#billingAddress-countryInput, select[name="country"], input[name="country"]');
    if (!element) return {found:false, isUnitedStates:false, isSelect:false};
    const value = String(element.value || '').trim();
    const text = String(element.selectedOptions?.[0]?.textContent || '').trim();
    const shown = String(element.innerText || element.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    const tokens = [value, text, shown].map((item) => item.toLowerCase());
    const isUnitedStates = tokens.some((item) => item === 'us' || item === 'usa' || item.includes('united states'));
    return {found:true, isUnitedStates, isSelect: element.tagName === 'SELECT'};
  })()`);
}

async function ensureStripeCountryUnitedStates(address, onStep = () => {}) {
  const countrySelector = '#billingAddress-countryInput, select[name="country"], input[name="country"]';
  const current = await readStripeCountryState(address);
  if (!current?.found) throw new Error('没有找到账单国家输入框');
  // 国家字段特殊：必须是美国。已是美国才跳过；其他国家即使有值也要替换成 United States。
  if (current.isUnitedStates) {
    onStep('账单国家已是 United States，跳过');
    return;
  }

  onStep('账单国家不是美国，切换为 United States');
  if (current.isSelect) {
    await chooseSelectWithKeyboard(
      address,
      countrySelector,
      'United States',
      ['US', 'USA', 'United States'],
      'Country or region',
    );
  } else {
    await focusAndType(address, countrySelector, 'United States', {
      intervalMilliseconds: 80,
      label: 'Country or region',
    });
  }
  // 切换国家会重绘地址表单；等美国格式稳定后再填后续字段，超时风险由 City/State/ZIP 等待承担。
  await sleep(600);
  const after = await readStripeCountryState(address);
  if (!after?.isUnitedStates) throw new Error('账单国家未能切换为 United States');
}

async function waitForStripeAddressDetailFields(address) {
  return waitForValue(
    () => evaluate(address, `(() => {
      const visible = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && !element.disabled;
      };
      return {
        city: visible('#billingAddress-localityInput, input[name="locality"]'),
        state: visible('#billingAddress-administrativeAreaInput, select[name="administrativeArea"]'),
        postalCode: visible('#billingAddress-postalCodeInput, input[name="postalCode"]'),
      };
    })()`),
    (state) => state?.city && state?.state && state?.postalCode,
    5000,
    '等待 5 秒仍未显示 City、State、ZIP code',
  );
}

async function fillStripeBillingAddress(debugPort, row, onStep = () => {}, checkout) {
  const target = await waitForStripeTarget(
    debugPort,
    STRIPE_ADDRESS_TARGET_PATTERN,
    '#billingAddress-nameInput, input[name="name"]',
    'Stripe Billing address 输入框',
    checkout,
  );
  const address = target.frame;
  try {
    const keyboardOptions = { intervalMilliseconds: 100 };
    onStep('先判断账单国家是否为美国');
    await ensureStripeCountryUnitedStates(address, onStep);

    onStep('填写账单姓名和 Address line 1；已有内容则跳过');
    await fillStripeAddressFieldIfEmpty(address, '#billingAddress-nameInput, input[name="name"]', row.billingName, {
      ...keyboardOptions,
      label: 'Full name',
      onStep,
    });
    await fillStripeAddressFieldIfEmpty(address, '#billingAddress-addressLine1Input, input[name="addressLine1"]', row.billingAddressLine1, {
      ...keyboardOptions,
      label: 'Address line 1',
      onStep,
    });

    onStep('等待 City、State、ZIP code 出现');
    await waitForStripeAddressDetailFields(address);
    if (String(row.billingAddressLine2 || '').trim()) {
      await fillStripeAddressFieldIfEmpty(address, '#billingAddress-addressLine2Input, input[name="addressLine2"]', row.billingAddressLine2, {
        ...keyboardOptions,
        label: 'Address line 2',
        onStep,
      });
    }

    onStep('填写 City；已有内容则跳过');
    await fillStripeAddressFieldIfEmpty(address, '#billingAddress-localityInput, input[name="locality"]', row.billingCity, {
      ...keyboardOptions,
      label: 'City',
      onStep,
    });
    const fullStateName = stateName(row.billingState);
    onStep('选择 State；已有内容则跳过');
    await chooseStripeSelectIfEmpty(
      address,
      '#billingAddress-administrativeAreaInput, select[name="administrativeArea"]',
      fullStateName,
      [row.billingState, fullStateName],
      'State',
      onStep,
    );
    onStep('填写 ZIP code；已有内容则跳过');
    await fillStripeAddressFieldIfEmpty(address, '#billingAddress-postalCodeInput, input[name="postalCode"]', row.billingPostalCode, {
      ...keyboardOptions,
      label: 'ZIP code',
      onStep,
    });
    onStep('账单地址已就绪');
  } finally {
    address.close();
  }
}

async function readSubscribeButtonState(page) {
  return evaluate(page, `(${inspectCheckoutSubmitButton.toString()})()`);
}

async function watchCheckoutUpdates(page) {
  // 地址变更可能触发慢请求，按钮仍可见。只计数结账页的应用请求，不读取或保存报文。
  const pending = new Set();
  let revision = 0;
  const removeRequest = page.on('Network.requestWillBeSent', ({requestId, type, request}) => {
    if (!['XHR', 'Fetch'].includes(type) || !/^https:\/\/(?:chatgpt\.com|api\.stripe\.com)\//i.test(request.url)) return;
    pending.add(requestId);
    revision++;
  });
  const finished = ({requestId}) => { pending.delete(requestId); };
  const removeFinish = page.on('Network.loadingFinished', finished);
  const removeFailure = page.on('Network.loadingFailed', finished);
  await page.command('Network.enable', {maxPostDataSize:0});
  return {
    idleRevision: () => pending.size ? null : revision,
    close() { removeRequest(); removeFinish(); removeFailure(); },
  };
}

// 同一次页面读取内核对按钮、规格和应付，避免重算中从不同渲染帧拼出可付款状态。
async function readProCheckoutState(page, amount, requireOptions, includeButton = false) {
  return evaluate(page, `(() => {
    const amount = ${JSON.stringify(amount)};
    const checkout = (${inspectProCheckout.toString()})(amount);
    const options = (${inspectProCheckoutOptions.toString()})(amount);
    return {...checkout, tierConfirmed: checkout.monthlyMatches && (options ? options.selected : ${!requireOptions}),
      ${includeButton ? `...(${inspectCheckoutSubmitButton.toString()})()` : ''}};
  })()`);
}

async function readSubscribeOutcome(page) {
  return evaluate(page, `(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (node) => {
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const body = normalize(document.body?.innerText || '');
    const alertNodes = [...document.querySelectorAll(
      '[role="alert"], [aria-live="assertive"], [aria-live="polite"], [data-sonner-toast], [data-testid*="alert" i], [class*="alert" i], [class*="error" i]',
    )].filter(visible);
    const alertTexts = alertNodes
      .map((node) => normalize(node.innerText || node.textContent))
      .filter(Boolean);
    // 仅明确的支付错误结束等待；普通状态通知、转圈、按钮禁用都不是失败证据。
    const declinedFromBody = (body.match(/Your (?:payment|card) (?:was|has been) declined\\./i) || [])[0] || '';
    const error = alertTexts.find((text) => /declined|try a different card|payment failed|couldn['’]t (be )?process/i.test(text))
      || declinedFromBody;
    const leftCheckout = !/\\/checkout\\//i.test(location.href);
    const successText = /you('re| are) all set|welcome to chatgpt pro|subscription (is )?now active|thanks for subscribing/i.test(body);
    const processing = [...document.querySelectorAll('button,[role="button"]')].some((node) => {
      if (!visible(node)) return false;
      const label = normalize(node.innerText || node.textContent || node.getAttribute('aria-label'));
      const subscribeLike = /\\bSubscribe\\b/i.test(label) || label === 'Upgrade to Pro' || node.getAttribute('aria-busy') === 'true';
      if (!subscribeLike) return false;
      return node.disabled
        || node.getAttribute('aria-disabled') === 'true'
        || node.getAttribute('aria-busy') === 'true';
    });
    return {
      href: location.href,
      error,
      success: !error && (leftCheckout || successText),
      processing,
    };
  })()`);
}

async function readSubscribeProgress(page, debugPort) {
  const targets = await getTargets(debugPort).catch(() => []);
  const chatPages = targets.filter((item) => item?.type === 'page' && /chatgpt\.com/i.test(item.url || ''));
  const checkoutOpen = chatPages.some((item) => /\/checkout\//i.test(item.url || ''));
  const homeOpened = chatPages.some((item) => isChatGptHomeUrl(item.url));
  // 支付成功后同一标签会变成首页；先看 CDP 标签 URL，避免卡在正在卸载的 checkout 文档上做 evaluate。
  if (homeOpened && !checkoutOpen) {
    return { href: '', error: '', success: true, processing: false };
  }
  const fromPage = await readSubscribeOutcome(page).catch(() => null);
  return {
    href: fromPage?.href || '',
    error: fromPage?.error || '',
    success: Boolean(fromPage?.success || (homeOpened && !checkoutOpen)),
    processing: Boolean(fromPage?.processing),
  };
}

function describeSubscribeProgress(state, prefix) {
  if (state?.error) return `${prefix}出现支付结果`;
  if (state?.success) return `${prefix}已离开结账页`;
  return `${prefix}页面已开始处理支付`;
}

async function clickSubscribeAndAwaitResult(page, debugPort, onStep = () => {}, proofContext = {}) {
  if (proofContext.rechargeType !== 'google-incognito') {
    if (!proofContext.planAmount || !proofContext.checkoutUpdates) throw new Error('缺少本行最终应付金额的校验条件，未提交付款');
    let reportedBinding = false;
    const readButton = async () => {
      await readAdsPowerLoginState(page);
      const revision = proofContext.checkoutUpdates.idleRevision();
      const state = await readProCheckoutState(page, proofContext.planAmount, proofContext.requireCheckoutOptions, true);
      return {...state, quoteRevision:revision === proofContext.checkoutUpdates.idleRevision() ? revision : null};
    };
    return waitForSubscriptionPayment({
      readButton,
      readOutcome: async submitted => {
        const outcome = await (submitted ? readSubscribeProgress(page, debugPort) : readSubscribeOutcome(page));
        // 跳回登录页也会离开结账；必须排除明确掉线，才能把这次跳转记为付款成功。
        if (submitted && outcome?.success) {
          try {
            await readAdsPowerLoginState(page);
          } catch (error) {
            if (isLoggedOutError(error)) throw error;
            assertTaskActive();
            // 导航刚开始时页面上下文可能被替换，等待新文档，避免把短暂重建写成支付失败。
            return {processing:true};
          }
        }
        return outcome;
      },
      submit: async button => {
        // 稳定后重新读取唯一按钮及坐标；按钮重新禁用或离开视口时继续等，绝不强点。
        await sleep(600);
        // 填写地址和税费重算期间可能重绘表单，最终读价前重验同一标签、同一表单及三项卡资料。
        if (!reportedBinding) {
          onStep('提交前复核本行银行卡及结账页');
          reportedBinding = true;
        }
        await proofContext.verifyBinding();
        const current = await readButton();
        const point = current?.point;
        if (!current?.enabled || current.label !== button.label || !point) return false;
        if (point.y < 0 || point.y > current.viewport.height) {
          await page.command('Input.dispatchMouseEvent', { type: 'mouseWheel', x: current.viewport.width / 2,
            y: current.viewport.height / 2, deltaX: 0, deltaY: point.y < 0 ? -400 : 400 });
          return false;
        }
        if (point.x < 0 || point.x > current.viewport.width) return false;
        if (!button.point || Math.abs(point.x - button.point.x) > 4 || Math.abs(point.y - button.point.y) > 4) return false;
        // 地址失焦后可能异步重算税费。只采用按钮可用且两次读取一致的报价。
        if (button.quoteRevision === null || current.quoteRevision !== button.quoteRevision
          || !current.checkout || !current.pro || !button.tierConfirmed || !current.tierConfirmed
          || current.dueToday === null || current.dueToday !== button.dueToday) return false;
        if (!current.amountMatches) {
          throw new Error(`账单地址填写后 Due today 为 $${current.dueToday.toFixed(2)}，与所选 $${proofContext.planAmount}.00 不符，未提交付款`);
        }
        assertTaskActive();
        // 鼠标提交开始后就可能扣款，中途终止不能当作未支付；结果未确认时记录待核实提示。
        proofContext.onPaymentSubmitted?.();
        await mouseClick(page, point);
        return true;
      },
      wait: () => sleep(DOM_POLL_MILLISECONDS),
      isActive: proofContext.isActive,
      onStep,
    });
  }
  onStep('账单地址已填写，等待结账订阅按钮可点击（最多 60 秒）');
  const button = await waitForValue(
    () => readSubscribeButtonState(page),
    (state) => state?.found && state?.enabled,
    SUBSCRIBE_BUTTON_WAIT_MILLISECONDS,
    '资料填写后已等待 60 秒，但结账订阅按钮（Upgrade to Pro / Subscribe）仍不可点击',
  );
  const clickOptions = {
    timeoutMilliseconds: 10000,
    timeoutMessage: `没有找到可点击的 ${button.label}`,
    stabilityMilliseconds: 600,
  };
  const progressed = async () => {
    const state = await readSubscribeProgress(page, debugPort);
    return (state.error || state.success || state.processing) ? state : false;
  };

  onStep(`第一次点击 ${button.label || 'Subscribe'}`);
  proofContext.onPaymentSubmitted?.();
  await clickExactText(page, button.label || 'Subscribe', clickOptions);
  let state;
  let usedRetry = false;
  try {
    state = await waitForValue(progressed, Boolean, 10000, '第一次点击后页面未开始处理支付');
    onStep(describeSubscribeProgress(state, '第一次点击后'));
  } catch {
    // 第一次点击被吞掉时只补点当前按钮一次，不重跑整条任务。
    usedRetry = true;
    onStep('第一次点击后 10 秒内页面未开始处理，按同一按钮补点一次');
    await clickExactText(page, button.label || 'Subscribe', { ...clickOptions, timeoutMilliseconds: 3000 });
    state = await waitForValue(progressed, Boolean, 10000, '补点后页面仍未开始处理支付');
    onStep(describeSubscribeProgress(state, '补点后'));
  }
  if (state.error) throw new Error(state.error);
  if (state.success) {
    onStep(usedRetry ? '补点后支付已完成，无需再等 90 秒' : '第一次点击后支付已完成，无需再等 90 秒');
    return state;
  }

  const startedAt = Date.now();
  onStep('支付处理中，等待成功或拒付（最多 90 秒）');
  const outcome = await waitForValue(
    () => readSubscribeProgress(page, debugPort),
    (item) => Boolean(item?.error || item?.success),
    SUBSCRIBE_RESULT_WAIT_MILLISECONDS,
    // 支付网关确认可能超过 45 秒；90 秒内既不跳转也不拒付则当前任务失败，整条任务仍受 10 分钟上限约束。
    '已点击 Subscribe，但 90 秒内没有出现支付成功或拒付提示',
  );
  const waitedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
  const clickSource = usedRetry ? '补点后' : '第一次点击后';
  if (outcome.error) {
    onStep(`${clickSource}等待 ${waitedSeconds} 秒后出现拒付`);
    throw new Error(outcome.error);
  }
  onStep(`${clickSource}等待 ${waitedSeconds} 秒后支付成功`);
  return outcome;
}

function hasBillingAddressInRow(row) {
  return ['billingName', 'billingAddressLine1', 'billingCity', 'billingState', 'billingPostalCode']
    .every((field) => String(row[field] || '').trim());
}

async function verifyExistingStripeBillingAddress(debugPort, checkout) {
  const target = await waitForStripeTarget(
    debugPort,
    STRIPE_ADDRESS_TARGET_PATTERN,
    '#billingAddress-nameInput, input[name="name"]',
    'Stripe Billing address 输入框',
    checkout,
  );
  const address = target.frame;
  try {
    await ensureStripeCountryUnitedStates(address);
    const state = await evaluate(address, `(() => {
      const fieldState = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return {visible:false, filled:false};
        const rect = element.getBoundingClientRect();
        return {
          visible: rect.width > 0 && rect.height > 0,
          filled: Boolean(String(element.value || '').trim()),
        };
      };
      const fields = {
        name: fieldState('#billingAddress-nameInput, input[name="name"]'),
        addressLine1: fieldState('#billingAddress-addressLine1Input, input[name="addressLine1"]'),
        city: fieldState('#billingAddress-localityInput, input[name="locality"]'),
        state: fieldState('#billingAddress-administrativeAreaInput, select[name="administrativeArea"]'),
        postalCode: fieldState('#billingAddress-postalCodeInput, input[name="postalCode"]'),
        country: fieldState('#billingAddress-countryInput, select[name="country"]'),
      };
      return {
        complete: Object.values(fields).every((field) => field.visible && field.filled),
        // 只返回字段是否可见、是否填写，禁止把真实地址内容写入任务日志。
        visible: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.visible])),
        filled: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.filled])),
      };
    })()`);
    if (!state?.complete) {
      const fieldLabels = {
        name: 'Full name',
        addressLine1: 'Address line 1',
        city: 'City',
        state: 'State',
        postalCode: 'ZIP code',
        country: 'Country or region',
      };
      const unavailableFields = Object.entries(state?.visible || {})
        .filter(([, visible]) => !visible)
        .map(([field]) => fieldLabels[field] || field);
      const emptyFields = Object.entries(state?.filled || {})
        .filter(([field, filled]) => state?.visible?.[field] && !filled)
        .map(([field]) => fieldLabels[field] || field);
      if (unavailableFields.length) {
        throw new Error(`账单地址区域已加载，但没有找到这些输入框：${unavailableFields.join('、')}`);
      }
      throw new Error(`账单地址输入框均已找到，但任务没有可填写的账单地址数据；当前为空：${emptyFields.join('、')}`);
    }
  } finally {
    address.close();
  }
}

const ACCOUNT_SETTINGS_CONTROLS = '[role="menu"] button,[role="menu"] a,[role="menu"] [role="button"],[role="menuitem"]';

function inspectSettingsBlankPoint(scope = 'home', requireDialog = false) {
  const renewal = scope === 'renewal';
  const billing = scope === 'billing';
  if (location.origin !== 'https://chatgpt.com'
    || (renewal ? !(location.pathname === '/' || /^\/settings(?:\/|$)/.test(location.pathname)) || location.hash === '#pricing'
      : billing ? !['/', '/settings/billing'].includes(location.pathname)
      : /^\/(auth|checkout|settings)(\/|$)/.test(location.pathname) || location.hash === '#pricing')) return null;
  const dialogSelector = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  const interactive = 'a,button,input,select,textarea,label,summary,form,iframe,video,[role="button"],[role="link"],[role="menu"],[role="menuitem"],[role="radio"],[role="tab"],[contenteditable],[onclick],[tabindex]:not([tabindex="-1"])';
  const visibleDialogs = [...document.querySelectorAll(dialogSelector)].filter(node => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  });
  const reviewPayment = /Review payment method|检查付款方式|核对付款方式|查看付款方式/i;
  const manualDialog = /CAPTCHA|verify (?:your identity|your email|you are human)|verification code|security check|two-factor authentication|sign in|log in|sign up|身份验证|验证码|安全检查|两步验证/i;
  const text = node => String(node.innerText || node.textContent || '').trim();
  // 续费通知文案随套餐和拒付原因变化。保护设置面板本身、登录及安全验证，不能点进表单。
  const safeToDismiss = renewal
    ? visibleDialogs.length && !visibleDialogs.some(node => manualDialog.test(text(node))
      || /(?:^|\n)(?:Security and login|安全和登录|安全与登录)\s*(?:\n|$)/i.test(text(node))
      // 付款提示内有 1×1 的银行卡单选框。它不需要人工输入，仍可点遮罩，保留验证码和支付表单。
      || node.querySelector?.('input:not([type="radio"]):not([type="hidden"]),textarea,select,iframe,[contenteditable="true"]'))
    : billing
    ? visibleDialogs.some(node => reviewPayment.test(text(node)))
    : !visibleDialogs.some(node => manualDialog.test(text(node))
      || /^(Settings|设置)(?:\s|$)/i.test(text(node)) || node.querySelector?.('input,iframe'));
  if (!safeToDismiss || (requireDialog && !visibleDialogs.length)) return null;
  const dialogs = visibleDialogs.map(node => node.getBoundingClientRect());
  const points = [[.5,.15],[.86,.32],[.86,.65],[.5,.85],[.26,.35],[.26,.65]];
  // 优先根据弹框边界找空白，最后检查页面中的空白位置。命中真实控件或弹框内容都不点击。
  for (const rect of dialogs) {
    points.unshift(
      [(rect.left+rect.right)/(2*innerWidth),rect.top/(2*innerHeight)],
      [(rect.right+innerWidth)/(2*innerWidth),(rect.top+rect.bottom)/(2*innerHeight)],
      [(rect.left+rect.right)/(2*innerWidth),(rect.bottom+innerHeight)/(2*innerHeight)],
    );
  }
  for (const [relativeX,relativeY] of points) {
    const x = Math.round(relativeX*innerWidth), y = Math.round(relativeY*innerHeight);
    if (x<2 || y<2 || x>=innerWidth-2 || y>=innerHeight-2
      || dialogs.some(rect=>x>=rect.left && x<=rect.right && y>=rect.top && y<=rect.bottom)) continue;
    const hit = document.elementFromPoint(x,y);
    if (!hit || hit.closest(dialogSelector)) continue;
    if (!hit.closest(interactive) && getComputedStyle(hit).cursor !== 'pointer') return {x,y};
    // 有些遮罩自己监听点击。只有无控件语义、覆盖整个视口的固定背景才允许例外。
    if (renewal && hit.tagName === 'DIV' && getComputedStyle(hit).position === 'fixed'
      && !hit.closest('[role], [tabindex], [contenteditable], a, button, form, label') && !hit.parentElement?.closest(interactive)) {
      const rect = hit.getBoundingClientRect();
      if (rect.left <= 0 && rect.top <= 0 && rect.right >= innerWidth && rect.bottom >= innerHeight) return {x,y};
    }
  }
  return null;
}

function createOverlayDismissal(page, onStep, scope = 'home') {
  // 仅续费在同一行的首页、设置、账单和截图期间重复检测，其他流程保持原规则。
  const renewal = taskWaitScope.getStore()?.renewal;
  if (renewal) scope = 'renewal';
  let clicked = false;
  return async ({allowBlank = false, skip = () => false} = {}) => {
    if (clicked && !renewal) return false;
    const read = () => evaluate(page, `(${inspectSettingsBlankPoint.toString()})(${JSON.stringify(scope)},${!allowBlank})`).catch(() => null);
    const first = await read();
    if (!Number.isFinite(first?.x) || !Number.isFinite(first?.y)) {
      clicked = false;
      return false;
    }
    if (clicked) return false;
    // 弹窗可能仍在动画或已自行消失，复查同一空白点后再点击。
    await sleep(250);
    if (await skip()) return false;
    const point = await read();
    if (!point || point.x !== first.x || point.y !== first.y) return false;
    assertTaskActive();
    clicked = true;
    onStep(renewal ? '点击续费弹窗外的空白处' : scope === 'billing' ? '点击付款方式提示外的空白处' : '点击首页提示外的空白处');
    await mouseClick(page, point);
    if (renewal) {
      // 动画结束后重新读取遮挡状态，同一个未消失的弹窗最多补点一次。
      await sleep(350);
      const remaining = await read();
      if (remaining && remaining.x === point.x && remaining.y === point.y && !await skip()) {
        assertTaskActive();
        await mouseClick(page, remaining);
        await sleep(350);
        const last = await read();
        clicked = last?.x === point.x && last?.y === point.y;
      } else clicked = false;
    }
    return true;
  };
}

async function readSettingsMenuState(page) {
  return evaluate(page, `(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
    };
    // 记忆提示也带 Settings，只有账号菜单中的设置入口才代表头像点击成功。
    return [...document.querySelectorAll(${JSON.stringify(ACCOUNT_SETTINGS_CONTROLS)})]
      .some((node) => !node.disabled && visible(node) && /^(Settings|设置)$/i.test(normalize(node.innerText || node.textContent || node.getAttribute('aria-label'))));
  })()`);
}

async function readSettingsPageState(page) {
  return evaluate(page, `(() => {
    const path = location.pathname || '';
    const bodyText = document.body?.innerText || '';
    // Settings 兼容独立页面及弹窗，两种布局均须有设置内容才能继续。
    const settingsVisible = [...document.querySelectorAll('[role="dialog"],dialog')].some(node => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && /Settings|设置/i.test(node.innerText || '')
        && /Security and login|Billing|账单/i.test(node.innerText || '');
    });
    return settingsVisible || ((path === '/settings' || path.startsWith('/settings/'))
      && (/Settings|General|Billing|账单|设置/i.test(bodyText)));
  })()`);
}

async function readBillingPanelState(page, purchasedAmount) {
  return evaluate(page, `(${inspectBillingProof.toString()})(${JSON.stringify(purchasedAmount)})`);
}

async function saveViewportScreenshot(page, email) {
  await page.command('Page.enable').catch(() => {});
  const result = await page.command('Page.captureScreenshot', { format: 'png', fromSurface: true });
  if (!result?.data) throw new Error('CDP 没有返回图片数据');
  return writeTemporaryScreenshot(email, Buffer.from(result.data, 'base64'));
}

async function ensureHomePageForBillingProof(page, debugPort, onStep = () => {}) {
  const targets = await getTargets(debugPort).catch(() => []);
  const homeTarget = targets.find(isChatGptHomeTarget);
  const checkoutOpen = targets.some((item) => item?.type === 'page' && /\/checkout\//i.test(item.url || ''));
  // 支付成功后同一标签会变成首页；先看标签 URL，不要卡在旧 checkout 文档的 evaluate 上。
  if (homeTarget && !checkoutOpen) {
    const href = await evaluate(page, 'location.href', false, 2000).catch(() => '');
    if (isChatGptHomeUrl(href)) {
      onStep('ChatGPT 页面已打开，准备进入设置');
      return { page, extra: null };
    }
    onStep('ChatGPT 首页已打开，立即查找左下角头像');
    const homePage = await connectTaskPage(homeTarget.webSocketDebuggerUrl);
    await homePage.command('Page.enable').catch(() => {});
    await homePage.command('Runtime.enable').catch(() => {});
    return { page: homePage, extra: homePage };
  }
  const href = await evaluate(page, 'location.href', false, 2000).catch(() => '');
  if (isChatGptHomeUrl(href)) {
    onStep('ChatGPT 页面已打开，准备进入设置');
    return { page, extra: null };
  }
  onStep('返回 chatgpt.com 首页');
  const navigation = await page.command('Page.navigate', { url: 'https://chatgpt.com/' });
  // 页面自己的登录跳转可能取消这次导航。继续检查实际页面，避免把跳转中的 ERR_ABORTED 当成断网。
  if (navigation?.errorText && navigation.errorText !== 'net::ERR_ABORTED') throw new Error('返回 ChatGPT 首页失败，请检查该 Profile 的网络');
  return { page, extra: null };
}

async function openAccountSettings(page, debugPort, onStep = () => {}) {
  const attached = await ensureHomePageForBillingProof(page, debugPort, onStep);
  const homePage = attached.page;
  try {
    // Billing 与 2FA 共用 Settings；支持独立设置页及用户截图中的弹窗，已打开时直接复用。
    if (await readSettingsPageState(homePage).catch(() => false)) return attached;
    onStep('等待首页左下角头像加载，与整行任务共享剩余时间，出现后立即继续');
    const validPoint = state => Boolean(state?.point) && state.point.x >= 0 && state.point.x <= state.viewport.width
      && state.point.y >= 0 && state.point.y <= state.viewport.height;
    const readPoint = async () => (await readAdsPowerLoginState(homePage))?.profile;
    const menuOrSettings = async () => await readSettingsPageState(homePage) || await readSettingsMenuState(homePage);
    const renewal = taskWaitScope.getStore()?.renewal;
    const dismissHomePopup = createOverlayDismissal(homePage, onStep);
    const skip = () => readSettingsPageState(homePage);
    let nextRecoveryAt = Date.now()+8000;
    const clearObstruction = async () => {
      if (await dismissHomePopup({skip})) return true;
      // 没识别到弹窗时沿用导航受阻后的空白恢复，等待仍使用整行截止时间。
      if (Date.now()<nextRecoveryAt) return false;
      nextRecoveryAt = Date.now()+2000;
      return dismissHomePopup({allowBlank:true, skip});
    };
    // 账号菜单已打开或 Settings 已由页面跳转时直接接续，避免再次点头像反而关掉菜单。
    const openMenu = async () => {
      let previousPoint, disabledReported = false;
      // 续费头像出现后只等 150 毫秒复核坐标，未出现时继续轮询，不能因页面慢而提前失败。
      const settle = renewal ? 150 : DOM_POLL_MILLISECONDS;
      const entry = await waitForValue(async () => {
        if (await menuOrSettings()) return {opened:true};
        if (await dismissHomePopup({skip}) && renewal) {
          previousPoint = null;
          return null;
        }
        const state = await readPoint();
        const point = validPoint(state) ? state.point : null;
        if (!point && !renewal) await clearObstruction();
        // 实机首页会先渲染禁用的头像占位，记录一次等待原因，不在不可点击阶段发送鼠标事件。
        if (renewal && !point && !disabledReported && await evaluate(homePage,
          `Boolean(document.querySelector('button[aria-label="Open profile menu"][aria-disabled="true"]'))`)) {
          disabledReported = true;
          onStep('首页头像已显示，等待页面启用头像按钮');
        }
        const stable = point && previousPoint && Math.abs(point.x-previousPoint.x)<=2 && Math.abs(point.y-previousPoint.y)<=2;
        previousPoint = point;
        return stable ? {point} : null;
      }, Boolean, PROFILE_AVATAR_WAIT_MILLISECONDS, '等待可点击且位置稳定的左下角头像', settle);
      if (!entry.opened) {
        onStep('点击左下角头像，等待账号菜单');
        await mouseClick(homePage, entry.point);
        let retriedAt = 0, redirected = false;
        // 头像点下后提示可能才出现，补点用完后仍须每秒检查。菜单没打开时不能一直等到整行超时。
        const checkMenu = async () => {
          if (await menuOrSettings()) return true;
          if (!renewal || redirected || await dismissHomePopup({skip})) return false;
          if (!retriedAt || Date.now() - retriedAt < 2000) return false;
          // 仅已登录首页、无验证且头像仍可见时直达账单，不再反复点击头像。
          const state = await readAdsPowerLoginState(homePage,true);
          if (loginStateKind(state) !== 'home' || !validPoint(state.profile) || await menuOrSettings()) return false;
          assertTaskActive();
          onStep('头像补点后菜单仍未打开，直接进入账单');
          redirected = true;
          await homePage.command('Page.navigate',{url:'https://chatgpt.com/settings/billing'});
          return false;
        };
        await waitForNavigationTransition(checkMenu, async () => {
          if (!renewal) await clearObstruction();
          if (await menuOrSettings()) return false;
          const state = await readPoint();
          if (!validPoint(state)) return false;
          await sleep(settle);
          if (await menuOrSettings()) return false;
          const stable = await readPoint();
          if (!validPoint(stable) || Math.abs(state.point.x-stable.point.x)>2 || Math.abs(state.point.y-stable.point.y)>2) return false;
          await mouseClick(homePage, stable.point);
          retriedAt = Date.now();
          return true;
        }, PROFILE_AVATAR_WAIT_MILLISECONDS, '头像点击后等待 Settings 菜单', {
          onStep,
          // 续费等两秒仍无菜单再复核补点，其他入口沿用八秒，避免点击已打开的头像菜单。
          retryAfter: renewal ? 2000 : 8000,
          pollMilliseconds: SETTINGS_POLL_MILLISECONDS,
        });
      }
    };
    await openMenu();
    if (await readSettingsPageState(homePage)) return attached;

    nextRecoveryAt = Date.now()+8000;
    let missingMenuSince, reopened = false;
    onStep('点击 Settings');
    await clickAndConfirm(
      homePage,
      'Settings',
      {
        alternateTexts: ['设置'],
        selector: ACCOUNT_SETTINGS_CONTROLS,
        retryNavigation: true, onStep,
        recoverNavigation: async () => {
          if (await clearObstruction()) await openMenu();
          // 弹窗收起时可能连同已打开的菜单一起消失，确认持续两秒缺失后重新展开一次。
          if (renewal && !reopened && !await menuOrSettings()) {
            missingMenuSince ??= Date.now();
            if (Date.now() - missingMenuSince >= 2000) {
              reopened = true;
              await openMenu();
            }
          } else missingMenuSince = undefined;
          return readSettingsPageState(homePage);
        },
        timeoutMilliseconds: 10000,
        timeoutMessage: '头像菜单里没有找到可点击的 Settings',
        // 首页资源慢不代表菜单不可用。每秒检查并复测坐标，按钮未出现时继续使用整行剩余时间。
        waitForPageLoad: false,
        pollMilliseconds: SETTINGS_POLL_MILLISECONDS,
        stabilityMilliseconds: SETTINGS_POLL_MILLISECONDS,
      },
      () => readSettingsPageState(homePage),
      10000,
      'Settings 已点击，但设置页面没有打开',
    );

    return attached;
  } catch (error) {
    attached.extra?.close();
    throw error;
  }
}

// 优先直达账单页。仅在导航失败或确实被重定向时回退菜单，慢加载继续使用整行剩余时间。
async function navigateToBillingProof(page, onStep) {
  onStep('直接打开账单页准备截图');
  const url = 'https://chatgpt.com/settings/billing';
  const navigation = await page.command('Page.navigate', {url}).catch(() => null);
  if (!navigation?.frameId || (navigation.errorText && navigation.errorText !== 'net::ERR_ABORTED')) return false;
  const started = Date.now();
  return await waitForValue(async () => {
    const state = await readAdsPowerLoginState(page).catch(error => {
      if (isLoggedOutError(error)) throw error;
      assertTaskActive();
      return null;
    });
    if (!state?.ready) return null;
    if (state.origin === 'https://chatgpt.com' && state.path === '/settings/billing') return 'direct';
    // 给首页自动跳转留出水合时间。这里只切换导航方式，不提前结束任务。
    if (state.origin === 'https://chatgpt.com' && !state.manualVerification && Date.now() - started >= 8000) return 'menu';
    return null;
  }, Boolean, ROW_TIMEOUT_MILLISECONDS, '账单页尚未就绪', 500) === 'direct';
}

// 只刷新本标签的账单文档。页面已切走时禁止重载，尤其不能重新提交结账页。
async function refreshBillingProof(page, onStep) {
  const billing = /^https:\/\/chatgpt\.com\/settings\/billing(?:[?#]|$)/;
  const {frameTree:{frame}} = await page.command('Page.getFrameTree');
  if (!frame.loaderId || !billing.test(frame.url)) return navigateToBillingProof(page, onStep);
  onStep('正在刷新账单页，复查套餐和交易状态');
  await page.command('Page.reload', {loaderId:frame.loaderId});
  // 刷新指令返回时旧页面仍可能可读，等新文档接管再检查，沿用整行截止时间。
  await waitForValue(async () => {
    const {frameTree:{frame:next}} = await page.command('Page.getFrameTree');
    if (!next.loaderId || next.loaderId === frame.loaderId) return false;
    if (!billing.test(next.url) || next.unreachableUrl) throw new Error('刷新后未能打开账单页');
    return true;
  }, Boolean, ROW_TIMEOUT_MILLISECONDS, '等待账单页刷新');
  return true;
}

async function captureAccountBillingProof(page, { email, debugPort, purchasedAmount }, onStep = () => {}) {
  let extra = null;
  let homePage;
  try {
    let dismissBillingPopup;
    if (await navigateToBillingProof(page, onStep)) {
      homePage = page;
      dismissBillingPopup = createOverlayDismissal(page, onStep, 'billing');
      onStep('已直达账单页');
    } else {
      onStep('未能直达账单页，改用设置菜单');
      const attached = await openAccountSettings(page, debugPort, onStep);
      homePage = attached.page;
      extra = attached.extra;
      dismissBillingPopup = createOverlayDismissal(homePage, onStep, 'billing');
      onStep('打开账单页，准备截图');
      await clickAndConfirm(
        homePage,
        'Billing',
        {
          alternateTexts: ['账单'],
          retryNavigation: true, onStep, waitForPageLoad: false,
          region: 'left',
          recoverNavigation: async () => {
            await dismissBillingPopup();
            return (await readBillingPanelState(homePage)).billingOpen;
          },
          timeoutMilliseconds: 10000,
          timeoutMessage: '设置弹窗里没有找到可点击的 Billing',
          stabilityMilliseconds: 600,
        },
        // 进入 Billing 就先缩放，不能以尚在屏幕外的邮箱作为缩放前置条件。
        async () => (await readBillingPanelState(homePage)).billingOpen,
        20000,
        'Billing 已点击，但账单内容没有出现',
      );
    }

    onStep('将账单页缩放到 75%，等待套餐和账单邮箱完整入镜');
    await setBillingBrowserZoom(homePage, waitForValue, process.platform, onStep);
    let stableLayout = '';
    let lastReason = '';
    let clippedLayout = '';
    let reduced = false;
    let awaitingPaid = false;
    let refreshAt = 0;
    // 网络慢时邮箱值可能晚于标题；只用整行剩余时间等待，未入镜或超时不能保存缺邮箱的截图。
    await waitForValue(async () => {
      await dismissBillingPopup();
      const state = await readBillingPanelState(homePage, purchasedAmount);
      // 没有交易记录不阻塞截图。明确见过待付后，刷新时的空表不能充当已付凭据。
      const due = purchasedAmount && state.transactionStatus === 'Due';
      if (due) awaitingPaid = true;
      if (state.transactionStatus === 'Paid') awaitingPaid = false;
      if (!due) refreshAt = 0;
      if (awaitingPaid) {
        stableLayout = clippedLayout = '';
        const reason = due ? '本次交易显示待付，持续 5 秒后刷新账单' : '等待本次交易状态重新显示';
        if (lastReason !== reason) onStep(`等待截图，${reason}`);
        lastReason = reason;
        // 只在连续待付 5 秒后刷新，期间转已付立即走截图；加载中不刷新，也不重置整行时限。
        if (due && !refreshAt) refreshAt = Date.now() + 5000;
        if (due && Date.now() >= refreshAt) {
          if (!await refreshBillingProof(homePage, onStep)) throw new Error('未能重新打开账单页');
          refreshAt = 0;
          dismissBillingPopup = createOverlayDismissal(homePage, onStep, 'billing');
        }
        return false;
      }
      const zoom = await readBillingBrowserZoom(homePage);
      const percent = Math.round(zoom * 100);
      const acceptedZoom = [75, 70, 67].includes(percent);
      // 先排除加载和布局变化，连续两次放不下才降一档。只调整截图，不重开页面或重跑付款。
      const clipped = percent === 75 && !reduced && state.ready && state.emailLoaded
        && (!state.planVisible || !state.emailVisible);
      if (clipped && clippedLayout && clippedLayout === state.layout) {
        reduced = true;
        stableLayout = '';
        await setBillingBrowserZoom(homePage, waitForValue, process.platform, onStep, true);
        return false;
      }
      clippedLayout = clipped ? state.layout : '';
      // 仅报告变化的等待原因，便于异地定位卡点，不记录邮箱、地址和页面正文。
      if (!state.screenshotReady || !acceptedZoom) {
        stableLayout = '';
        const reason = !Number.isFinite(zoom) ? '浏览器未返回缩放比例'
          : !acceptedZoom ? `当前缩放为 ${percent}%，等待账单页缩放恢复`
          : !state.ready && state.freePlan ? '当前套餐仍为免费版，等待账单同步'
          : !state.ready ? '账单内容尚未加载完成'
          : !state.emailLoaded ? '账单邮箱尚未加载'
          : !state.emailVisible ? '账单邮箱被遮挡或未完整入镜'
          : '套餐信息被遮挡或未完整入镜';
        if (lastReason !== reason) onStep(`等待截图，${reason}`);
        lastReason = reason;
        return false;
      }
      const layout = `${percent}:${state.layout}`;
      if (stableLayout === layout) return true;
      stableLayout = layout;
      return false;
    }, Boolean, ROW_TIMEOUT_MILLISECONDS, '缩放后账单邮箱或套餐尚未完整显示');
    onStep('套餐与账单邮箱已完整入镜，正在保存截图');
    const screenshotUrl = await saveViewportScreenshot(homePage, email);
    onStep('账单截图已保存');
    return { screenshotUrl };
  } catch (error) {
    // 此时 Subscribe 已经成功，截图失败不能把任务打进失败重试列表，否则会重复扣款。
    onStep(`账户 Billing 截图失败：${error.message}`);
    return { screenshotUrl: '', screenshotError: error.message };
  } finally {
    if (extra) extra.close();
  }
}

async function downloadHostedInvoice(browser, invoicePage, onStep) {
  onStep('点击下载发票，等待完整 PDF 下载');
  const proof = await downloadInvoicePdf(browser,invoicePage,{
    read:()=>evaluate(invoicePage,`(${inspectInvoiceDownload.toString()})()`),
    wait:waitForValue,click:mouseClick,pause:sleep,assertActive:assertTaskActive,
  });
  onStep('发票 PDF 已下载');
  return proof;
}

async function captureAccountInvoice(page, {debugPort}, onStep = () => {}) {
  let extra=null, invoicePage=null, browser=null, targetId=null, stage='打开 Billing';
  try {
    const attached=await openAccountSettings(page,debugPort,onStep);extra=attached.extra;
    const billing=attached.page;
    const dismissBillingPopup = createOverlayDismissal(billing, onStep, 'billing');
    const read = async () => {
      await dismissBillingPopup();
      return evaluate(billing,`(${inspectLatestInvoice.toString()})()`);
    };
    await dismissBillingPopup();
    onStep('点击 Billing，等待 Transaction history 最新交易');
    const ready = async()=>Boolean((await read())?.ready);
    const recovery = taskWaitScope.getStore()?.renewal
      ? {retryNavigation:true,onStep,recoverNavigation:ready,waitForPageLoad:false} : {};
    await clickAndConfirm(billing,'Billing',{alternateTexts:['账单'],region:'left',stabilityMilliseconds:600,...recovery},ready,20000,'Billing 的交易记录尚未加载');
    let state;
    while(true){
      assertTaskActive();state=await read();
      const inViewport=s=>s?.enabled&&s.point.x>=0&&s.point.x<=s.viewport.width&&s.point.y>=0&&s.point.y<=s.viewport.height;
      if(inViewport(state)){
        await sleep(400);const stable=await read();
        if(inViewport(stable)&&stable.href===state.href&&Math.abs(stable.point.x-state.point.x)<2&&Math.abs(stable.point.y-state.point.y)<2){state=stable;break;}
      }else if(state){await billing.command('Input.dispatchMouseEvent',{type:'mouseWheel',...state.wheel,deltaX:0,deltaY:state.scrollUp?-300:300});}
      await sleep(250);
    }
    const previous=new Set((await getTargets(debugPort)).map(t=>t.id));
    const expected=new URL(state.href);
    stage='打开最新交易发票';onStep('点击 Transaction history 最新交易的发票入口');
    await mouseClick(billing,state.point);
    const target=await waitForValue(async()=> (await getTargets(debugPort)).find(t=>{
      if(t.type!=='page'||previous.has(t.id))return false;
      try{const u=new URL(t.url);return u.origin===expected.origin&&u.pathname===expected.pathname;}catch{return false;}
    }),Boolean,45000,'最新交易的 Stripe 发票页面尚未打开');
    targetId=target.id;invoicePage=await connectTaskPage(target.webSocketDebuggerUrl);
    await invoicePage.command('Page.enable');
    const response=await fetch(`http://127.0.0.1:${debugPort}/json/version`,{signal:taskWaitScope.getStore()?.signal});
    const endpoint=await response.json();browser=await connectCdp(endpoint.webSocketDebuggerUrl);
    stage='下载发票 PDF';
    return await downloadHostedInvoice(browser,invoicePage,onStep);
  }catch(error){
    return{invoiceFileName:'',invoiceStatus:'failed',invoiceError:`${stage}失败：${isLoggedOutError(error) || /^发票/.test(error.message) ? error.message : '浏览器页面或下载连接未就绪，请单独重试'}`};
  }finally{
    if(targetId)await (browser||page).command('Target.closeTarget',{targetId}).catch(()=>{});
    invoicePage?.close();browser?.close();extra?.close();
  }
}

async function configureAccountTwoFactor(page, context, onStep, onProgress) {
  let extra;
  let currentStep = '连接当前账号页面';
  const report = (message) => { currentStep = message; onStep(message); };
  try {
    if (!context.isActive()) throw new Error('任务已结束');
    // 已在验证器向导或二次验证页时直接继续，避免返回首页丢掉当前 Key 和验证进度。
    const resumable = ['enabled', 'disabled', 'intro', 'setup', 'verification_required', 'password_required'];
    const current = await evaluate(page, `(${inspectAuthenticator.toString()})()`, false).catch(() => ({stage:'unavailable'}));
    const attached = resumable.includes(current?.stage) ? {page, extra:null} : await openAccountSettings(page, context.debugPort, report);
    const securityPage = attached.page;
    extra = attached.extra;
    const read = (action = 'state') => evaluate(securityPage,
      `(${inspectAuthenticator.toString()})(${JSON.stringify(action)})`, false, 3000)
      .catch(() => action === 'secret' ? '' : ({stage:'unavailable'}));
    if (!resumable.includes((await read())?.stage)) {
      report('打开 Security and login');
      // 安全页等待验证器开关，与整行任务共享剩余时间；未确认开关时不能修改其他安全设置。
      await clickAndConfirm(securityPage, 'Security and login', {
        region: 'left', timeoutMilliseconds: 10000, stabilityMilliseconds: 600,
      }, async () => resumable.includes((await read())?.stage), 10000,
      'Security and login 未显示 Authenticator app');
    }
    return await configureAuthenticator({
      read, now: Date.now, sleep, onStep, isActive: context.isActive,
      verifyEmail: requestedAt => verifyEmailChallenge(createEmailVerificationDriver({
        page:securityPage, debugPort:context.debugPort, isActive:context.isActive, onStep, readAuthenticator:read,
        connectCdp:connectTaskPage, getTargets, evaluate, mouseClick, typeWithKeyboard, clearFocusedField, dispatchKey, sleep,
      }), context.row, requestedAt),
      click: point => mouseClick(securityPage, point),
      scroll: state => securityPage.command('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: Math.min(state.viewport.width - 20, Math.max(1, state.point.x)),
        y: state.viewport.height / 2, deltaX: 0, deltaY: state.point.y < 0 ? -300 : 300,
      }),
      type: async code => {
        await typeWithKeyboard(securityPage, code, { intervalMilliseconds: 100 });
        await dispatchKey(securityPage, 'Tab', 'Tab', 9);
      },
      typePassword: async password => {
        // 仅在官方密码框逐字符输入现有密码，Tab 后精确核对；失败不输出密码或页面原文。
        const inputState = () => evaluate(securityPage, `(${inspectLoginInput.toString()})('password', ${JSON.stringify(password)})`, false);
        const before = await inputState();
        if (!before?.focused) throw new Error('密码输入框未就绪');
        if (before.accepted) return;
        await clearFocusedField(securityPage, before.length);
        await typeWithKeyboard(securityPage, password, {intervalMilliseconds:100});
        await dispatchKey(securityPage, 'Tab', 'Tab', 9);
        if (!(await inputState())?.accepted) throw new Error('密码输入未被页面接受');
      },
    }, onProgress, {verificationPassword:context.verificationPassword, mailAccess:context.row?.mailAccess, browserName:context.browserName});
  } catch {
    // 安全页可能包含 Key 或验证码，禁止传播原始页面异常到日志。
    return { twoFactorStatus: 'failed', twoFactorError: `${currentStep}未完成，请检查当前 Profile 页面与网络` };
  } finally {
    extra?.close();
  }
}

async function readLoginVerificationState(page) {
  return evaluate(page, `(() => {
    const visible = (node) => {
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
    };
    const codeInput = [...document.querySelectorAll('input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name="code"]')].find(visible);
    const body = document.body?.innerText || '';
    return {hasCodeInput: Boolean(codeInput), mentionsCode: /verification code|login code|验证码|验证码已发送/i.test(body)};
  })()`);
}

async function readLatestChatGptCode(page) {
  return evaluate(page, `(() => {
    const body = String(document.body?.innerText || '').replace(/\\s+/g, ' ');
    const match = body.match(/(?:enter this code|your code is|验证码)[^0-9]{0,50}(\\d{6})/i);
    return match?.[1] || '';
  })()`);
}

function inferMailType(email) {
  const domain = String(email || '').trim().toLowerCase().split('@').pop() || '';
  if (/^(outlook|hotmail|live|msn)\./.test(domain)) return 'outlook';
  if (/^(gmail|googlemail)\./.test(domain)) return 'gmail';
  throw new Error(`无法根据邮箱域名识别 mail2 类型：${domain || '空邮箱域名'}`);
}

async function chooseMailTypeByDomain(page, email) {
  const kind = inferMailType(email);
  const state = await evaluate(page, `(() => {
    const select = document.querySelector('select');
    if (!select) return null;
    select.scrollIntoView?.({block:'center', inline:'center'});
    select.focus();
    const options = [...select.options].map((option, index) => ({index, text: option.textContent || '', value: option.value || ''}));
    const pattern = ${kind === 'outlook' ? '/outlook|microsoft/i' : '/gmail|google/i'};
    const match = options.find((option) => pattern.test(option.text) || pattern.test(option.value));
    return {active: document.activeElement === select, match, options};
  })()`);
  if (!state?.active || !state.match) throw new Error(`mail2 没有找到与邮箱域名匹配的类型：${kind}`);
  await dispatchKey(page, 'Home', 'Home', 36);
  for (let index = 0; index < state.match.index; index += 1) await dispatchKey(page, 'ArrowDown', 'ArrowDown', 40);
  await dispatchKey(page, 'Enter', 'Enter', 13);
  await dispatchKey(page, 'Tab', 'Tab', 9);
  await sleep(300);
  const selected = await evaluate(page, `(() => {
    const select = document.querySelector('select');
    return select?.selectedOptions?.[0]?.textContent || '';
  })()`);
  if (!String(selected).trim()) throw new Error('mail2 邮箱类型选择失败');
}

async function readMailCode(row, debugPort) {
  const version = await fetch(`http://127.0.0.1:${debugPort}/json/version`).then((response) => response.ok ? response.json() : null).catch(() => null);
  const targetResult = version?.webSocketDebuggerUrl ? await connectCdp(version.webSocketDebuggerUrl).catch(() => null) : null;
  if (!targetResult) throw new Error('无法连接谷歌无痕浏览器以读取邮箱验证码');
  let mailPage;
  try {
    const created = await targetResult.command('Target.createTarget', {url: 'https://mail2.ap1x.xyz/'});
    const deadline = waitDeadline(30000);
    while (Date.now() <= deadline) {
      const targets = await getTargets(debugPort).catch(() => []);
      const target = targets.find((item) => item.id === created.targetId && item.webSocketDebuggerUrl);
      if (target) { mailPage = await connectCdp(target.webSocketDebuggerUrl); break; }
      await sleep(250);
    }
    if (!mailPage) throw new Error('mail2 邮箱页面未打开');
    await mailPage.command('Page.enable');
    await mailPage.command('Runtime.enable');
    await waitForValue(
      () => evaluate(mailPage, `Boolean(document.querySelector('select')) && Boolean(document.querySelector('textarea, input[type="text"], input:not([type])'))`),
      Boolean,
      30000,
      'mail2 页面输入框未加载完成',
    );
    await chooseSelectWithKeyboard(mailPage, 'select', row.mailType, [row.mailType], '邮箱类型');
    await focusAndType(mailPage, 'textarea, input[type="text"], input:not([type])', row.mailAccess, {
      label: 'mail2 邮箱查询字符串',
      validateAfterInput: false,
      intervalMilliseconds: 10,
    });
    await clickExactText(mailPage, '进入邮件列表', {
      alternateTexts: ['Enter mail list'],
      timeoutMilliseconds: 15000,
      stabilityMilliseconds: 300,
    });
    return await waitForValue(
      () => readLatestChatGptCode(mailPage),
      (value) => /^\d{6}$/.test(String(value || '')),
      30000,
      'mail2 最近的 ChatGPT 邮件中没有六位验证码',
    );
  } finally {
    try { if (mailPage) mailPage.close(); } catch {}
    targetResult.close();
  }
}

async function completeEmailVerification(page, row, debugPort, onStatus) {
  const state = await readLoginVerificationState(page);
  if (!state?.hasCodeInput && !state?.mentionsCode) return;
  onStatus('ChatGPT 需要邮箱验证码，正在通过 mail2 读取最近邮件');
  const code = await readMailCode(row, debugPort);
  await focusAndType(page, 'input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name="code"], input[type="text"]', code, {
    label: 'ChatGPT 邮箱验证码',
    normalize: (value) => String(value || '').replace(/\D/g, ''),
  });
  await clickExactText(page, 'Continue', {
    alternateTexts: ['Verify', '验证'],
    timeoutMilliseconds: 10000,
    stabilityMilliseconds: 300,
  }).catch(() => {});
  await waitForValue(
    () => evaluate(page, `(() => !document.querySelector('input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name="code"]'))()`),
    Boolean,
    10000,
    'ChatGPT 验证码已输入，但登录页面没有继续',
  ).catch(() => {});
  onStatus('邮箱验证码已输入，已继续 ChatGPT 登录');
}

async function fillLoginIfNeeded(page, row, onStatus, rechargeType, debugPort, isActive = () => true) {
  if (rechargeType !== 'google-incognito') {
    // 明确未登录立即结束本行。仅仍在加载或已进入安全验证的页面继续用整行时间等待。
    const deadline = waitDeadline(ROW_TIMEOUT_MILLISECONDS);
    const notified = new Set();
    while (isActive() && Date.now() < deadline) {
      assertTaskActive();
      const state = await readAdsPowerLoginState(page);
      const kind = loginStateKind(state);
      if (kind === 'home') return;
      if (['email', 'password', 'manual', 'code'].includes(kind) && !notified.has(kind)) {
        const browserName = fingerprintBrowserName(rechargeType);
        onStatus(`ChatGPT 需要登录验证，请在 ${browserName} 窗口手动完成密码/验证码或安全验证；本程序不读取密码`);
        notified.add(kind);
      }
      await sleep(DOM_POLL_MILLISECONDS);
    }
    throw new Error('等待 ChatGPT 人工登录超时，尚未确认登录成功');
  }
  const entryState = await waitForValue(
    () => evaluate(page, `(() => {
      const visible = (node) => { if (!node) return false; const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; };
      const emailInput = document.querySelector('input[type="email"], input[name="email"]');
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const inTopRight = (rect) => rect.left > innerWidth * 0.55 && rect.top < Math.min(220, innerHeight * 0.35);
      const homeEntry = [...document.querySelectorAll('button,a,[role="button"]')].some((node) => {
        const rect = node.getBoundingClientRect();
        const text = normalize(node.innerText || node.textContent || node.getAttribute('aria-label'));
        if (!visible(node) || node.disabled) return false;
        if (text === 'Upgrade' && inTopRight(rect)) return true;
        if (text === 'Free offer' && inTopRight(rect)) return true;
        return text === 'Claim offer';
      });
      return {hasEmailInput: visible(emailInput), homeEntry};
    })()`),
    (state) => state?.hasEmailInput || state?.homeEntry,
    45000,
    'ChatGPT 首页已打开，但既没有出现登录框，也没有出现右上角 Upgrade / Free offer 或 Claim offer',
  );
  if (!entryState.hasEmailInput) return;

  await focusAndType(page, 'input[type="email"], input[name="email"]', row.email, { label: 'ChatGPT 登录邮箱' });
  await clickExactText(page, 'Continue', { timeoutMilliseconds: 20000, timeoutMessage: '没有找到登录邮箱后的 Continue' });
  const nextStep = await waitForValue(
    () => evaluate(page, `(() => ({
      hasPassword: Boolean(document.querySelector('input[type="password"], input[name="password"]')),
      verification: Boolean(document.querySelector('input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name="code"]')),
    }))()`),
    (state) => state?.hasPassword || state?.verification,
    20000,
    '等待 ChatGPT 密码或邮箱验证码输入框超时',
  );
  if (nextStep.hasPassword) {
    await focusAndType(page, 'input[type="password"], input[name="password"]', row.password, { label: 'ChatGPT 登录密码' });
    await clickExactText(page, 'Continue', { timeoutMilliseconds: 20000, timeoutMessage: '没有找到登录密码后的 Continue' });
    onStatus('已用键盘输入账号密码，等待 ChatGPT 登录结果');
  }
  if (rechargeType === 'google-incognito') await completeEmailVerification(page, row, debugPort, onStatus);
}

async function openChatGptAndPreparePayment(profile, row, product, selection, onStatus, onPlans, onStep, proofContext = {}) {
  const adsMode = proofContext.rechargeType !== 'google-incognito';
  const page = await connectChatGptPage(profile.debugPort, {
    rechargeType:proofContext.rechargeType, preferExactHome:adsMode, onStep,
  });
  try {
    await page.command('Page.enable');
    await page.command('Runtime.enable');

    const initialPageState = await evaluate(page, `(() => ({
      origin: location.origin,
      pathname: location.pathname,
      hash: location.hash,
    }))()`);
    const isChatGptHome = initialPageState?.origin === 'https://chatgpt.com'
      && initialPageState?.pathname === '/'
      && !initialPageState?.hash;

    if (adsMode) {
      onStep('检查当前 ChatGPT 登录状态');
      await readAdsPowerLoginState(page);
    }
    if (!isChatGptHome) {
      // AdsPower 会恢复上次关闭时的 checkout/#pricing 页面；每条任务必须从首页重新开始状态机。
      onStep('检测到上次残留页面，先返回 chatgpt.com 首页');
      const navigation = await page.command('Page.navigate', { url: 'https://chatgpt.com/' });
      if (navigation?.errorText && (!adsMode || navigation.errorText !== 'net::ERR_ABORTED')) throw new Error(`返回 ChatGPT 首页失败：${navigation.errorText}`);
    } else {
      onStep(proofContext.rechargeType === 'bit' ? '比特浏览器当前已在 chatgpt.com 首页' : `${fingerprintBrowserName(proofContext.rechargeType)} 当前已在 chatgpt.com 首页`);
    }

    onStep('等待 chatgpt.com 首页或登录入口加载完成');
    await waitForValue(
      () => adsMode ? readAdsPowerLoginState(page) : evaluate(page, `(() => {
        const emailInput = document.querySelector('input[type="email"], input[name="email"]');
        return {
          ready: document.readyState !== 'loading',
          origin: location.origin,
          pathname: location.pathname,
          hash: location.hash,
          hasEmailInput: Boolean(emailInput),
        };
      })()`),
      (state) => state?.ready && (adsMode
        ? state.origin === 'https://auth.openai.com' || state.origin === 'https://chatgpt.com'
        : state.origin === 'https://chatgpt.com' && ((state.pathname === '/' && !state.hash) || state.hasEmailInput)),
      30000,
      '已请求返回 chatgpt.com，但 30 秒内没有进入首页或登录入口',
    );

    const prepare = selection.amount ? findPlans => prepareAdsPricingPage(page, onStep, findPlans) : undefined;
    onStep(selection.amount ? '确认 ChatGPT 已登录' : '处理 ChatGPT 登录');
    await fillLoginIfNeeded(page, row, onStatus, proofContext.rechargeType || 'ads', profile.debugPort, proofContext.isActive);

    onStep('等待 ChatGPT 首页完全加载并稳定');
    await sleep(1200);

    onStep('识别首页升级入口');
    const dismissHomePopup = createOverlayDismissal(page, onStep);
    let lastEntry;
    const readEntry = async () => {
      if (adsMode) await dismissHomePopup();
      await prepare?.();
      const current = await readHomeUpgradeEntry(page, adsMode);
      if (current && current.region !== lastEntry) {
        const label = current.region === 'account-row' ? '左下角账号旁的升级按钮'
          : current.text === 'Upgrade' ? '右上角升级按钮' : '首页优惠入口';
        onStep(`定位到${label}，等待位置稳定`);
        lastEntry = current.region;
      }
      return current;
    };
    const entry = await waitForValue(readEntry, Boolean, 45000, '首页尚未出现可点击的升级或优惠入口');
    await clickAndConfirm(
      page,
      entry.text,
      {
        region: entry.region,
        timeoutMilliseconds: 20000,
        timeoutMessage: '首页升级入口尚不可点击',
        stabilityMilliseconds: 1000,
        scrollIntoView: !adsMode && entry.region !== 'top-right',
        // 重新识别整组入口，避免右上角消失后继续等待旧坐标，或误点账号菜单中的同名项。
        waitForPageLoad: !adsMode,
        readPoint: adsMode ? readEntry : undefined,
        onClicked: () => onStep('已点击首页入口，等待套餐页加载'),
        retryNavigation: proofContext.rechargeType === 'bit',
        onStep,
        retryMessage: '套餐页尚未打开，已重新定位并补点升级入口一次',
      },
      async () => { await prepare?.(); return readPricingModalState(page); },
      10000,
      '已点击首页入口，但尚未确认套餐页及套餐内容加载完成',
    );
    onStep('已点击首页入口，套餐页已加载');

    if (selection.amount) {
      onStep('确认套餐分类 Personal；若为 Business 则切换');
      await ensurePersonalPlanType(page, prepare);
      onStep('已确认 Personal 个人套餐');
    }

    // 优先读取已经显示的 Pro 卡片；只有未显示时才尝试打开完整套餐。
    if (selection.amount) {
      await prepare();
      if (!await readProCard(page, selection.amount)) {
        onStep('在套餐页滚动查找 See all plans / See plan');
        await openAllAdsPlans(page, selection.amount, prepare, onStep);
      }
    } else {
      onStep('点击 See all plans');
      await clickAndConfirm(
        page,
        'See all plans',
        {
          alternateTexts: ['See all'],
          timeoutMilliseconds: 20000,
          timeoutMessage: '滚动套餐页面后仍没有找到可见的 See all plans',
          stabilityMilliseconds: 800,
          scrollIntoView: true,
        },
        () => readAllPlansState(page, selection.amount),
        5000,
        `See all plans 已点击，但等待 5 秒仍未显示完整 Pro 卡片`,
      );
      onStep('See all plans 已点击，完整套餐列表已加载');
    }

    onStep('等待并识别 Pro，与整行任务共享剩余时间');
    if (product !== 'Pro') throw new Error(`当前流程不支持产品：${product}`);
    let selectionStage;
    if (selection.amount) {
      onStep(`识别 Pro ${selection.label} 的选档位置`);
      selectionStage = await selectProAmount(page, selection.amount, prepare);
      if (selectionStage === 'checkout') onStep(`Pro 卡片没有规格按钮，先进入配置页再选择 ${selection.label}`);
    }
    onStep('Pro 已识别，点击同一卡片内的购买按钮');
    const buyAction = await clickProCard(page, onPlans, selection.amount, prepare);
    onStep(`${buyAction} 已点击，正在进入购买页面`);

    onStep('等待 ChatGPT Pro 支付页');
    if (selection.amount) {
      const configureAtCheckout = selectionStage === 'checkout';
      if (configureAtCheckout) {
        onStep(`等待 Pro 配置页，选择 ${selection.label} 并核对单选状态`);
        await selectProCheckoutAmount(page, selection.amount);
      }
      // 地址未填写时税费属于暂估，只核对结账页和选中档位。
      await waitForValue(
        async () => { await readAdsPowerLoginState(page); return readProCheckoutState(page, selection.amount, configureAtCheckout); },
        state => state?.checkout && state.pro && state.tierConfirmed,
        CHECKOUT_WAIT_MILLISECONDS,
        `未能确认 Pro 结账页的 $${selection.amount} 档位`,
      );
      onStep(`已确认 Pro ${selection.label}，将在账单地址填写后核对应付金额`);
    } else {
      await waitForCheckout(page);
      onStep(`选择 ${selection.multiplier} 套餐并等待价格更新`);
      await selectMultiplier(page, selection.multiplier);
    }

    const checkout = adsMode ? {page, loaderId:await checkoutDocument(page)} : null;
    if (checkout) await verifyPurchaseAccount(page, profile.debugPort, row, onStep, onStatus);
    onStep('确认 Card 并用键盘输入当前行银行卡');
    await fillStripeCard(profile.debugPort, row, onStep, checkout);
    onStep('银行卡号、有效期和 CVV 已全部输入，Stripe 最终校验通过');

    const checkoutUpdates = selection.amount ? await watchCheckoutUpdates(page) : null;
    try {
      if (hasBillingAddressInRow(row)) {
        onStep('选择美国并用键盘输入当前行账单地址');
        await fillStripeBillingAddress(profile.debugPort, row, onStep, checkout);
      } else {
        onStep('检查付款页已有账单地址');
        await verifyExistingStripeBillingAddress(profile.debugPort, checkout);
      }

      await clickSubscribeAndAwaitResult(page, profile.debugPort, onStep, {
        ...proofContext, checkoutUpdates, verifyBinding:() => verifyCardBinding(checkout, profile.debugPort, row),
        planAmount:selection.amount, requireCheckoutOptions:selectionStage === 'checkout',
      });
    } finally {
      checkoutUpdates?.close();
    }
    // 仅明确支付成功后才进入附加任务，点击/处理中/拒付都不能当作成功。
    proofContext.onPaymentConfirmed();
    onStep('支付成功，开始处理已勾选的附加选项');
    return await runPostPurchaseActions(page, profile, row, {
      ...proofContext, purchasedAmount:adsMode ? selection.amount : undefined,
    }, onStep, onStatus);
  } finally {
    page.close();
  }
}

// 购买与独立补做共用附加动作；此函数不包含套餐、卡资料或支付提交逻辑。
async function runPostPurchaseActions(page, profile, row, proofContext, onStep, onStatus) {
  const browserName = fingerprintBrowserName(proofContext.rechargeType);
  return await completePostPurchase(proofContext.additionalOptions,
      () => captureAccountBillingProof(page, {
        email:row.email, debugPort:profile.debugPort, purchasedAmount:proofContext.purchasedAmount,
      }, onStep), onStep, {
        exportCpa: onProgress => exportCodexCredential(createCodexDriver({
          manager:page, debugPort:profile.debugPort, isActive:proofContext.isActive, onStep, onVerification:onStatus, browserName,
          connectCdp:connectTaskPage, getTargets, evaluate, mouseClick, clearFocusedField, typeWithKeyboard, dispatchKey, sleep,
        }), row, onProgress),
        downloadInvoice: proofContext.downloadInvoice || (() => captureAccountInvoice(page, {debugPort:profile.debugPort}, onStep)),
        setupTwoFactor: onProgress => configureAccountTwoFactor(page, { ...proofContext, row, debugPort: profile.debugPort, browserName }, onStep, onProgress),
        onProgress: proofContext.onPostPurchaseProgress,
      });
}

// 只导航和读取首页，不点弹窗、登录、升级或付款。加载期间继续轮询，共享整行截止时间。
async function checkAccountHome(page, step) {
  step('账号检查，直接打开首页');
  const navigation = await page.command('Page.navigate', {url:'https://chatgpt.com/'});
  // 导航中断时可能仍显示上次打开的首页，不能凭旧头像判定本次登录有效。
  if (navigation.errorText) {
    return {accountCheckStatus:'failed',accountCheckError:'首页打开失败，请检查网络'};
  }
  step('账号检查，等待首页确认登录状态');
  let stable = 0;
  await waitForValue(async () => {
    let state;
    try {
      state = await readAdsPowerLoginState(page, true);
    } catch (error) {
      // 导航和重定向会短暂替换页面上下文。明确的认证异常交给当前行处理。
      if (!/execution context was destroyed|cannot find context|inspected target navigated/i.test(error.message)) throw error;
    }
    // 头像可能先于失效弹窗出现。至少连续 4 次跨秒确认（约 3 秒），给弹窗渲染留出时间。
    stable = loginStateKind(state) === 'home' ? stable + 1 : 0;
    return stable >= 4;
  }, Boolean, ROW_TIMEOUT_MILLISECONDS, '首页始终未能确认登录状态', 1000);
  return {accountCheckStatus:'completed',accountCheckError:''};
}

const additionalFields = {accountCheck:['accountCheckStatus','accountCheckError'],screenshot:['screenshotUrl','screenshotError','screenshotStatus'], invoice:['invoiceFileName','invoiceError','invoiceStatus'], cpa:['cpaJson','cpaError','cpaStatus'], '2fa':['twoFactorKey','twoFactorError','twoFactorStatus']};

function fingerprintBrowserName(type) {
  return type === 'morelogin' ? 'MoreLogin' : type === 'bit' ? '比特浏览器' : 'AdsPower';
}
function fingerprintBrowserField(type) {
  return type === 'morelogin' ? 'moreLoginSerialNumber' : type === 'bit' ? 'bitBrowserId' : 'adsPowerSerialNumber';
}

function fingerprintBrowser(rechargeType) {
  // 仅按供应商替换窗口启停和标识，页面流程共用。
  const field = fingerprintBrowserField(rechargeType);
  const name = fingerprintBrowserName(rechargeType);
  if (rechargeType === 'morelogin') return {field,name,start:startMoreLoginProfile,stop:stopMoreLoginProfile};
  if (rechargeType === 'bit') return {field,name,start:startBitBrowserProfile,stop:stopBitBrowserProfile};
  return {field,name,start:startAdsPowerProfile,stop:stopAdsPowerProfile};
}

export async function runAdditionalJob({jobId, row, renewalMode = false, option, options, rechargeType = 'ads', apiBase, apiKey, verificationPassword = '', onEvent = () => {}, registerRowControl = () => {}}) {
  const selectedOptions=resolveAdditionalOptions(options ?? [option], rechargeType, true);
  if(!selectedOptions.length)throw new Error('至少选择一个附加功能');
  const checkOnly = selectedOptions.includes('accountCheck');
  const label = checkOnly ? '账号检查' : selectedOptions.join(' + ');
  option=selectedOptions.length===1?selectedOptions[0]:undefined;
  const browser = fingerprintBrowser(rechargeType);
  const serialNumber = String(row?.[browser.field] || '').trim();
  if (!serialNumber || (selectedOptions.includes('cpa') && !row.email)) throw new Error('附加任务账号资料不完整');
  const index = row.__uiIndex;
  if (!Number.isInteger(index) || index < 0 || index >= 100) throw new Error('任务行号无效');
  const prefix = `第 ${index + 1} 条 / ${browser.name} ${serialNumber}`;
  let active = true;
  const deadline = Date.now() + ROW_TIMEOUT_MILLISECONDS;
  const controller = new AbortController();
  let page;
  let interruptionError;
  let loginFailure = '';
  let currentStep = `启动 ${browser.name}`;
  let vendorStartFailure = '';
  let profile;
  let result = checkOnly ? {accountCheckStatus:'pending',accountCheckError:''} : initialPostPurchaseResult(selectedOptions);
  const fields = selectedOptions.flatMap(item=>additionalFields[item]);
  // 只发布本次选中的附加项，避免空默认值覆盖其他已取得的结果。
  const selected = () => Object.fromEntries(fields.map(key => [key, result[key]]));
  const emit = payload => { if (active) onEvent({index, option, additionalOptions:selectedOptions, paymentConfirmed:false, purchase:false, ...payload}); };
  const stop = () => browser.stop({serialNumber, apiBase, apiKey,profileId:profile?.profileId}).catch(() => {});
  const step = message => { currentStep = message; emit({type:'step_started', message:`${prefix}：${message}`}); };
  const interruption = createRowInterruption({index, deadline, controller, registerRowControl, onInterrupt:error => {
    interruptionError = error;
    if (error.code === 'ROW_STOPPED') emit({type:'row_stop_requested', message:`${prefix}：正在终止本行`});
    active = false;
  }});
  emit({type:'additional_started', ...selected(), message:checkOnly ? `${prefix}：开始账号检查` : `${prefix}：执行所选附加功能：${label}`});
  const work = runWithTaskBudget(async () => {
    assertTaskActive();
    profile = await browser.start({serialNumber, apiBase, apiKey, signal:controller.signal}).catch(error => {
      if (rechargeType !== 'ads') vendorStartFailure = error.message;
      throw error;
    });
    if (!active) { await stop(); throw new Error(ROW_TIMEOUT_MESSAGE); }
    page = await connectChatGptPage(profile.debugPort, {preferHome:true, preferExactHome:checkOnly, rechargeType, onStep:step});
    if (!active) { page.close(); throw new Error(ROW_TIMEOUT_MESSAGE); }
    await page.command('Page.enable');
    await page.command('Runtime.enable');
    if (checkOnly) return checkAccountHome(page, step);
    await readAdsPowerLoginState(page);
    return runPostPurchaseActions(page, profile, row, {
      jobId, index, rechargeType, verificationPassword, additionalOptions:selectedOptions, isActive:() => active && Date.now() < deadline,
      onPostPurchaseProgress: patch => {
        if (!active) return;
        result = {...result, ...patch};
        emit({type:'additional_progress', ...selected(), message:`${prefix}：${label} 结果已更新`});
      },
    }, step, message => emit({type:'login_verification_required', message:`${prefix}：${message}`}));
  }, () => active, deadline, controller.signal, renewalMode);
  try {
    result = await Promise.race([work, interruption.wait]);
  } catch (error) {
    if (isLoggedOutError(error) || (checkOnly && ['session_expired','login_again','check_verification','invalid_credentials','invalid_code'].includes(error.code))) loginFailure = error.message;
    const reason = interruptionError?.message || loginFailure || vendorStartFailure || '浏览器未就绪或连接中断，请单独重试';
    if (checkOnly) {
      result = {accountCheckStatus:interruptionError?.code === 'ROW_STOPPED' ? 'cancelled' : 'failed',
        accountCheckError:loginFailure || interruptionError?.message || currentStep + '失败，请检查浏览器和网络'};
    } else {
      const pending=selectedOptions.filter(item=>result[`${item==='2fa'?'twoFactor':item}Status`]==='pending');
      result = interruptedPostPurchaseResult(result, reason);
      for(const item of pending)result[`${item==='2fa'?'twoFactor':item}Error`]=`${currentStep}未完成：${reason}`;
    }
  } finally {
    interruption.finish();
    active = false;
    controller.abort();
    page?.close();
    await stop();
  }
  const proof = selected();
  const additionalStatus=interruptionError?.code==='ROW_STOPPED'?'cancelled':fields.some(key=>key.endsWith('Error')&&proof[key])?'failed':'completed';
  const summary = checkOnly ? proof.accountCheckError || '已正常登录'
    : additionalStatus === 'completed' ? '已完成' : loginFailure || '有未完成项，请查看附加结果';
  onEvent({type:'additional_finished', index, option, additionalOptions:selectedOptions, paymentConfirmed:false, purchase:false, additionalStatus, ...proof,
    message:`${prefix}：${label} ${summary}`});
  return [{index, paymentConfirmed:false, additionalStatus, ...proof}];
}

export async function runAdditionalBatch({rows, additionalOptions, concurrency=1, shouldStop=()=>false, rechargeType='ads', ...common}) {
  const options=resolveAdditionalOptions(additionalOptions, rechargeType, true);
  const {field, name} = fingerprintBrowser(rechargeType);
  if(!options.length)throw new Error('至少选择一个附加功能');
  const bounded=Math.max(1,Math.min(10,Math.floor(Number(concurrency)||1)));
  // 每行只启动一次 Profile，所有所选附加功能共用该行 10 分钟；从不进入购买状态机。
  const results=await runWithConcurrency(rows,bounded,async(row,index)=>{
    const clean={[field]:row[field],email:row.email,__uiIndex:row.__uiIndex??index,
      ...(options.includes('2fa')&&row.mailAccess?{mailAccess:row.mailAccess}:{})};
    try{return (await runAdditionalJob({...common,rechargeType,row:clean,options}))[0];}
    catch{
      const proof=options.includes('accountCheck') ? {accountCheckStatus:'failed',accountCheckError:'账号检查校验或启动失败'}
        : interruptedPostPurchaseResult(initialPostPurchaseResult(options),'附加任务校验或启动失败');
      const selected=Object.fromEntries(options.flatMap(item=>additionalFields[item]).map(key=>[key,proof[key]]));
      common.onEvent?.({type:'additional_finished',index:clean.__uiIndex,additionalOptions:options,purchase:false,paymentConfirmed:false,additionalStatus:'failed',...selected,message:`第 ${clean.__uiIndex+1} 条 / ${name} ${clean[field]}：附加任务校验或启动失败`});
      return{index:clean.__uiIndex,additionalStatus:'failed',...selected};
    }
  },shouldStop);
  for(let index=0;index<rows.length;index++)if(!results[index]){
    const uiIndex=rows[index].__uiIndex??index;
    results[index]={index:uiIndex,status:'cancelled'};
    common.onEvent?.({type:'row_cancelled',index:uiIndex,purchase:false,message:`第 ${uiIndex+1} 条 / ${name} ${rows[index][field]}：排队任务已终止，未开始执行`});
  }
  return results;
}

export async function runRenewalBatch({rows, renewal, additionalOptions, concurrency, shouldStop, rechargeType = 'ads', ...common}) {
  if (!renewal) return runAdditionalBatch({rows,additionalOptions,concurrency,shouldStop,...common,rechargeType,renewalMode:true});
  const provider = fingerprintBrowser(rechargeType);
  const {jobId,apiBase,apiKey,onEvent,registerRowControl} = common;
  const results = await runWithConcurrency(rows,concurrency,async (row,position) => {
    const index = row.__uiIndex ?? position;
    const serialNumber = row[provider.field];
    const prefix = `第 ${index+1} 条 / ${provider.name} ${serialNumber}：`;
    const controller = new AbortController();
    const deadline = Date.now()+ROW_TIMEOUT_MILLISECONDS;
    let active = true;
    let submitted = false;
    let payment;
    let proof = initialPostPurchaseResult(additionalOptions);
    let page, settings, browser, profile;
    let stage = `启动 ${provider.name}`;
    const emit = (type,message,details={}) => onEvent({type,index,serialNumber,message:prefix+message,...details});
    const step = message => { stage=message; if(active) emit('step_started',message); };
    const stop = () => provider.stop({serialNumber,apiBase,apiKey,profileId:profile?.profileId});
    const interruption = createRowInterruption({index,deadline,controller,registerRowControl,onInterrupt:error=>{
      if (error.code === 'ROW_STOPPED') emit('row_stop_requested','正在终止本行');
      active = false;
    }});
    emit('row_started',stage);
    let terminal = 'row_succeeded';
    let message = '没有待付账单，本行结束';
    let paymentReviewRequired = false;
    const work = runWithTaskBudget(async () => {
      profile = await provider.start({serialNumber,apiBase,apiKey,signal:controller.signal});
      if (!active) { await stop(); return; }
      step('打开账单');
      page = await connectChatGptPage(profile.debugPort,{preferHome:true,rechargeType,onStep:step});
      settings = await openAccountSettings(page,profile.debugPort,step);
      const billing = settings.page;
      const dismissBillingPopup = createOverlayDismissal(billing,step,'billing');
      const billingReady = async () => {
        await dismissBillingPopup();
        return (await readBillingPanelState(billing)).billingOpen;
      };
      step('进入账单，检查是否有遮挡弹窗');
      await clickAndConfirm(billing,'Billing',{
        alternateTexts:['账单'],region:'left',stabilityMilliseconds:600,waitForPageLoad:false,
        retryNavigation:true,onStep:step,recoverNavigation:billingReady,
      },billingReady,20000,'账单设置尚未打开');
      const ws = profile.browserWs || (await fetch(`http://127.0.0.1:${profile.debugPort}/json/version`,{
        signal:controller.signal,
      }).then(response=>response.json())).webSocketDebuggerUrl;
      browser = await connectCdp(ws);
      const result = await payRenewalInvoice(billing,row,{
        browser,getTargets:()=>getTargets(profile.debugPort),connect:connectTaskPage,evaluate,wait:waitForValue,sleep,click:mouseClick,step,
        dismissBillingPopup,
        fill:(client,selector,value,label)=>focusAndType(client,selector,value,{label,normalize:normalizeDigits,intervalMilliseconds:110}),
        onSubmit:()=>{assertTaskActive();submitted=true;},
        onPaid:async (result, invoicePage)=>{
          if (!active) return;
          payment=result;
          message=`续费已付款 ${result.amount}`;
          emit('row_payment_confirmed',message,{subscriptionType:result.subscriptionType,paymentConfirmed:true});
          proof = await runPostPurchaseActions(billing,profile,row,{jobId,index,rechargeType,additionalOptions,
            downloadInvoice:()=>downloadHostedInvoice(browser,invoicePage,step),
            onPostPurchaseProgress:patch=>{
              if (!active) return;
              proof = patch;
              emit('post_purchase_progress','续费附加结果已更新',patch);
            },
          },step,()=>{});
        },
      });
      if (!result.paid) proof=initialPostPurchaseResult([]);
    },()=>active,deadline,controller.signal,true);
    try {
      await Promise.race([work,interruption.wait]);
    } catch (error) {
      const paymentFailed = error.code === 'RENEWAL_PAYMENT_FAILED';
      const known = /^(?:MoreLogin |账单邮箱与导入|最上方待付账单|打开了多个新标签|待付账单需要本行|待付账单已变化|原待付账单已变化|Stripe 发票页面仍无法打开)/.test(error.message);
      if (!payment) {
        paymentReviewRequired = submitted && !paymentFailed;
        terminal = paymentReviewRequired || error.code === 'ROW_STOPPED' ? 'row_cancelled' : 'row_failed';
        message = paymentReviewRequired ? '付款已提交，结果待核实'
          : paymentFailed ? error.message
          : error.code === 'ROW_STOPPED' ? ROW_STOP_MESSAGE
          : known ? error.message
          : error.message === ROW_TIMEOUT_MESSAGE ? `${stage}超时，${ROW_TIMEOUT_MESSAGE}`
          : /^CDP 连接.*关闭$/.test(error.message) ? `${stage}时浏览器连接已断开`
          : `${stage}未完成，请检查窗口及账单页面`;
      }
      proof = interruptedPostPurchaseResult(proof,'续费任务已结束');
    } finally {
      interruption.finish();
      active=false;
      controller.abort();
      browser?.close();
      settings?.extra?.close();
      page?.close();
      // 启动请求被取消时 AdsPower 可能已打开窗口，仍按当前行编号请求关闭。
      await stop();
    }
    const result = {index,status:payment ? 'paid' : terminal === 'row_succeeded' ? 'skipped'
      : paymentReviewRequired ? 'review' : terminal === 'row_cancelled' ? 'cancelled' : 'failed',
      paymentConfirmed:Boolean(payment),paymentReviewRequired,...proof};
    if (payment && (proof.screenshotError || proof.invoiceError)) message += '，部分附加任务未完成';
    emit(terminal,message,result);
    return result;
  },shouldStop);
  return rows.map((row,position)=>{
    const index = row.__uiIndex ?? position;
    if (results[position]) return {...results[position], index};
    const message = `第 ${index+1} 条 / ${provider.name} ${row[provider.field]}：排队任务已终止`;
    onEvent({type:'row_cancelled',index,message});
    return {index,status:'cancelled'};
  });
}

async function runWithConcurrency(rows, concurrency, worker, shouldStop = () => false) {
  const results = new Array(rows.length);
  let cursor = 0;
  const poolSize = Math.min(rows.length, concurrency);
  const takeNextIndex = () => {
    // 领取下标必须同步完成，不能在 await 之后再加游标，否则会超过设定并发。
    if (shouldStop()) return -1;
    if (cursor >= rows.length) return -1;
    const index = cursor;
    cursor += 1;
    return index;
  };
  const workers = Array.from({ length: poolSize }, async () => {
    // 启动时一次占满并发空位；任意一条结束就按列表顺序领取下一条，保持同时运行数等于 concurrency，剩余不足时自然减少。
    for (;;) {
      const index = takeNextIndex();
      if (index < 0) return;
      try {
        results[index] = await worker(rows[index], index);
      } catch (error) {
        // 单条任务异常不能让这个空位退出，否则实际并发会低于设定值；其他空位继续跑。
        results[index] = { index, status: 'failed', error: error.message };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function validatePaymentRow(row, rechargeType) {
  const profileField = fingerprintBrowserField(rechargeType);
  const requiredFields = rechargeType === 'google-incognito'
    ? ['email', 'password', 'cardNumber', 'expires_at', 'cvv']
    : [profileField, 'email', 'cardNumber', 'expires_at', 'cvv'];
  const missingFields = requiredFields.filter((field) => !String(row[field] || '').trim());
  if (missingFields.length) throw new Error(`当前任务缺少字段：${missingFields.join('、')}`);
  if (rechargeType === 'google-incognito' && !String(row.mailAccess || '').trim()) throw new Error('当前任务缺少 mailAccess');
  if (!/^(US|USA|United States)?$/i.test(String(row.billingCountry || 'US').trim())) {
    throw new Error('当前流程的 billingCountry 只允许 US / United States');
  }
}

export async function runUpgradeJob({
  jobId,
  rows,
  concurrency = 1,
  product = 'Pro',
  multiplier,
  planAmount,
  additionalOptions,
  rechargeType = 'ads',
  apiBase,
  apiKey,
  verificationPassword = '',
  onEvent = () => {},
  shouldStop = () => false,
  registerRowControl = () => {},
}) {
  if (!PRODUCTS.includes(product)) throw new Error(`不支持的 GPT 产品：${product}`);
  const selection = resolveProSelection({ rechargeType, planAmount, multiplier });
  const selectedOptions = resolveAdditionalOptions(additionalOptions, rechargeType);
  if (!['ads', 'bit', 'morelogin', 'google-incognito'].includes(rechargeType)) throw new Error(`不支持的充值类型：${rechargeType}`);
  const incognito = rechargeType === 'google-incognito';
  const browser = fingerprintBrowser(rechargeType);

  const boundedConcurrency = Math.max(1, Math.min(10, Number(concurrency) || 1));
  // 排队前固定本批每行快照，原行号、编号、邮箱、卡资料和地址不可在并发中重新配对。
  const boundRows = rows.map(row => Object.freeze({...row}));
  const results = await runWithConcurrency(boundRows, boundedConcurrency, async (row, index) => {
    const serialNumber = String(row[browser.field] || '').trim();
    const uiIndex = Number.isInteger(row.__uiIndex) ? row.__uiIndex : index;
    const prefix = `第 ${uiIndex + 1} 条 / ${incognito ? '谷歌无痕模式' : `${browser.name} ${serialNumber}`}`;
    let profile;
    let currentStep = '任务校验';
    let active = true;
    const deadline = Date.now() + ROW_TIMEOUT_MILLISECONDS;
    const controller = new AbortController();
    let interruptionError;
    let paymentSubmitted = false;
    let paymentConfirmed = false;
    let postPurchaseResult = initialPostPurchaseResult(selectedOptions);
    const stopBrowser = () => incognito
      ? stopGoogleIncognitoBrowser(profile)
      : browser.stop({ serialNumber, apiBase, apiKey, profileId:profile?.profileId }).catch(() => {});
    const emit = (payload) => {
      if (!active) return;
      onEvent(payload);
    };

    const runRow = async () => {
      // 卡、账号和账单地址始终来自同一任务行，禁止跨行借用。
      validatePaymentRow(row, rechargeType);
      currentStep = incognito ? '启动谷歌无痕浏览器' : `启动 ${browser.name}`;
      emit({ type: 'row_started', index: uiIndex, subscriptionType: `${product} / ${selection.label}`, additionalOptions: selectedOptions, message: `${prefix}：${currentStep}` });
      assertTaskActive();
      profile = incognito
        ? await startGoogleIncognitoBrowser()
        : await browser.start({ serialNumber, apiBase, apiKey, signal:controller.signal });
      if (!active) { await stopBrowser(); throw new Error(ROW_TIMEOUT_MESSAGE); }
      emit({ type: 'browser_started', index: uiIndex, message: `${prefix}：已打开${incognito ? '谷歌无痕浏览器' : browser.name}，进入 chatgpt.com` });

      const proof = await openChatGptAndPreparePayment(profile, row, product, selection, (message) => {
        emit({ type: 'login_verification_required', index: uiIndex, message: `${prefix}：${message}` });
      }, (plans) => emit({ type: 'plans_discovered', index: uiIndex, plans }), (step) => {
        if (!active) return;
        currentStep = step;
        emit({ type: 'step_started', index: uiIndex, message: `${prefix}：${step}` });
      }, { jobId, index: uiIndex, rechargeType, verificationPassword, additionalOptions: selectedOptions,
        isActive: () => active && Date.now() < deadline,
        onPaymentSubmitted: () => { if (active) paymentSubmitted = true; },
        onPaymentConfirmed: () => {
          if (!active) return;
          paymentConfirmed = true;
          emit({type:'row_payment_confirmed', index:uiIndex, serialNumber, subscriptionType:`${product} / ${selection.label}`,
            message:`${prefix}：已确认支付成功`});
        },
        onPostPurchaseProgress: progress => {
          if (!active) return;
          postPurchaseResult = { ...postPurchaseResult, ...progress };
          emit({ type: 'post_purchase_progress', index: uiIndex, ...postPurchaseResult, message: `${prefix}：附加任务结果已更新${progress.cpaError ? `；${progress.cpaError}` : ''}` });
        },
      });
      if (!active) throw new Error(ROW_TIMEOUT_MESSAGE);
      return proof || {};
    };

    const interruption = createRowInterruption({index:uiIndex, deadline, controller, registerRowControl, onInterrupt:error => {
      interruptionError = error;
      if (error.code === 'ROW_STOPPED') emit({type:'row_stop_requested', index:uiIndex, message:`${prefix}：正在终止本行`});
      active = false;
    }});
    const work = runWithTaskBudget(runRow, () => active, deadline, controller.signal);
    work.catch(() => {});
    try {
      const proof = await Promise.race([work, interruption.wait]);
      interruption.finish();
      if (!active) throw new Error(ROW_TIMEOUT_MESSAGE);
      if (!paymentConfirmed) throw new Error('尚未确认支付成功');
      active = false;
      controller.abort();
      await stopBrowser();
      // 支付与附加结果分别保存；附加项失败也不能重跑已付款任务。
      onEvent({
        type: 'row_succeeded',
        index: uiIndex,
        ...proof,
        message: `${prefix}：${product} / ${selection.label} 支付成功；${proof.screenshotError || proof.invoiceError || proof.cpaError || proof.twoFactorError ? '附加任务有未完成项，请查看任务结果' : '已完成所选附加任务'}`,
      });
      return { index: uiIndex, serialNumber, status: 'succeeded', ...proof };
    } catch (error) {
      interruption.finish();
      const stopped = interruptionError?.code === 'ROW_STOPPED';
      const cause = interruptionError?.message || error.message;
      active = false;
      controller.abort();
      await stopBrowser();
      if (paymentConfirmed) {
        // 已付款时只结束附加项，截图、CPA 和已读取的 Key 原样保留，禁止进入充值重试。
        const proof = interruptedPostPurchaseResult(postPurchaseResult, stopped ? ROW_STOP_MESSAGE : undefined);
        onEvent({ type: 'row_succeeded', index: uiIndex, ...proof,
          message: `${prefix}：${product} / ${selection.label} 支付成功；${stopped ? '用户终止剩余附加任务' : '附加任务中断'}，请查看任务结果`,
        });
        return { index: uiIndex, serialNumber, status: 'succeeded', ...proof };
      }
      // 点击订阅后若页面转到登录，已无法确认是否扣款，沿用付款待核实状态。
      const paymentReviewRequired = paymentSubmitted && (stopped || isLoggedOutError(error));
      const reason = `${currentStep}${stopped ? '已终止' : '失败'}：${cause}${paymentReviewRequired ? '；付款已提交但结果未确认，可手动重试；请留意账单是否已扣款' : ''}`;
      // 排队取消和主动终止都不计入批量失败重试；支付已提交时单独保留待核实记录。
      onEvent({ type: stopped || paymentReviewRequired ? 'row_cancelled' : 'row_failed', index: uiIndex, serialNumber,
        paymentReviewRequired, subscriptionType:`${product} / ${selection.label}`,
        message: `${prefix}：${reason}；已结束本行并请求关闭浏览器` });
      return { index: uiIndex, serialNumber, status: paymentReviewRequired ? 'payment_review' : stopped ? 'cancelled' : 'failed', error: reason };
    } finally {
      interruption.finish();
      active = false;
      controller.abort();
    }
  }, shouldStop);

  // 终止后只取消尚未领取的排队任务；已在跑的条目会正常写进 results。
  for (let index = 0; index < boundRows.length; index += 1) {
    if (results[index]) continue;
    const row = boundRows[index];
    const serialNumber = String(row[browser.field] || '').trim();
    const uiIndex = Number.isInteger(row.__uiIndex) ? row.__uiIndex : index;
    const prefix = `第 ${uiIndex + 1} 条 / ${incognito ? '谷歌无痕模式' : `${browser.name} ${serialNumber}`}`;
    results[index] = { index: uiIndex, serialNumber, status: 'cancelled' };
    onEvent({ type: 'row_cancelled', index: uiIndex, message: `${prefix}：排队任务已终止，未开始执行` });
  }
  return results;
}


// 账号页只共享窗口通信、操作和登录状态读取，不调用充值或续费任务。
export const accountBrowser = {
  runWithTaskBudget, connectCdp, createChatGptTarget, getTargets, readAdsPowerLoginState, evaluate, mouseClick,
  typeAccountEmail, typeWithKeyboard, clearFocusedField, dispatchKey,
};
