export const LOGIN_SELECTORS = {
  email: 'input[type="email"], input[name="email"]',
  password: 'input[type="password"], input[name="password"]',
  code: 'input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"]',
};

// 折叠侧栏只剩头像图标或姓名缩写。先找明确的账号入口，再允许底部侧栏内的头像型菜单。
export function inspectProfileMenu() {
  const viewport = {width:innerWidth, height:innerHeight};
  const nodes = [...document.querySelectorAll('button,a,[role="button"],[aria-haspopup="menu"],[aria-haspopup="true"],[data-testid="profile-button"],[data-testid="accounts-profile-button"]')];
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
  const candidates = nodes.flatMap(node => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (node.disabled || node.getAttribute('aria-disabled') === 'true' || rect.width <= 8 || rect.height <= 8
      || style.visibility === 'hidden' || style.display === 'none' || rect.right <= 0 || rect.top >= innerHeight
      || rect.left >= Math.min(420, innerWidth * 0.45) || rect.bottom <= innerHeight * 0.55) return [];
    const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    const x = left + Math.min(28, (Math.min(innerWidth, rect.right) - left) / 2);
    const y = (top + Math.min(innerHeight, rect.bottom)) / 2;
    const text = normalize(node.innerText || node.textContent);
    const label = normalize(node.getAttribute('aria-label') || text);
    const profileMenu = /^(Open profile menu|打开个人资料菜单)$/i.test(label)
      || ['profile-button','accounts-profile-button'].includes(node.getAttribute('data-testid'));
    const menu = ['menu','true'].includes(node.getAttribute('aria-haspopup'));
    const bottomRail = rect.left < 80 && rect.width <= 80 && rect.bottom >= innerHeight - 96;
    const hasAvatar = node.querySelector?.('img, [data-testid*="avatar"]')
      || (/^[\p{L}\p{N}]{1,3}$/u.test(text) && [...(node.querySelectorAll?.('span,div') || [])].some(child => {
        if (normalize(child.textContent) !== text) return false;
        const badge = child.getBoundingClientRect();
        const radius = getComputedStyle(child).borderTopLeftRadius;
        return badge.width >= 16 && badge.height >= 16 && (radius === '50%' || parseFloat(radius) >= Math.min(badge.width, badge.height) / 2);
      }));
    const compactAvatar = bottomRail && hasAvatar && (menu || node.closest?.('nav, aside'));
    const namedMenu = menu && /\b(Pro|Plus|Free|Business|Team|Go|Enterprise)\b/i.test(label);
    if (!profileMenu && (!compactAvatar && !namedMenu
      || /^(Help|More|New chat|Search chats|Library|Projects|Store)$|\b(Upgrade|GPT Store|Sora)\b/i.test(label))) return [];
    const hit = document.elementFromPoint(x, y);
    if (!hit || !node.contains(hit)) return [];
    return [{x,y,top:rect.top,profileMenu,priority:profileMenu?2:compactAvatar?1:0}];
  });
  candidates.sort((a,b) => b.priority - a.priority || b.top - a.top);
  return {point:candidates[0] || null, viewport};
}

// 只读取可见 UI；不返回邮箱、输入值或带认证参数的 URL，避免超时诊断泄露凭据。
export function inspectLoginPage(selectors, hasProfileMenu = false, checkOnly = false) {
  const visible = (node) => {
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const editable = (selector) => [...document.querySelectorAll(selector)]
    .some((node) => visible(node) && !node.disabled && !node.readOnly);
  const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  // 15507 的失效弹窗标题是普通 div。表单可见时立即判失败，不等页面就绪或背景头像消失。
  if (checkOnly && location.origin === 'https://chatgpt.com' &&
      [...document.querySelectorAll('form[data-testid="modal-expired-session"]')].some(visible)) {
    return {origin:location.origin,path:location.pathname,ready:document.readyState !== 'loading',
      home:false,error:'session_expired'};
  }
  const body = normalize(document.body?.innerText);
  const buttons = [...document.querySelectorAll('button,a,[role="button"]')].filter(visible);
  const label = (node) => normalize(node.innerText || node.textContent || node.getAttribute('aria-label'));
  const onChatGpt = location.origin === 'https://chatgpt.com';
  const onAuth = location.origin === 'https://auth.openai.com';
  const loginRoute = onChatGpt && /^\/auth\/(?:login|signup|sign-up)(?:\/|$)/i.test(location.pathname)
    // /log-in/password 也用于设置中的身份复核，保留既有密码验证流程。
    || onAuth && /^\/(?:log-in|login|sign-in|sign-up|signup|create-account)\/?$/i.test(location.pathname);
  const loginButton = buttons.some(node => /^(Log in|Login|Sign in|Log in or sign up|登录)$/i.test(label(node)));
  const signupButton = buttons.some(node => /^(Sign up(?: for free)?|Create (?:an )?account|注册|免费注册)$/i.test(label(node)));
  const ready = document.readyState !== 'loading';
  const profileMenu = hasProfileMenu || buttons.some((node) => /^(Open profile menu|打开个人资料菜单)$/i.test(node.getAttribute('aria-label') || ''));
  // 登录判断和实际点击共用同一入口。左下角只认侧栏账号行中独立的升级按钮，不点头像或弹出菜单。
  const readUpgradeEntry = () => {
    if (!onChatGpt || location.pathname !== '/' || location.hash || document.visibilityState === 'hidden') return null;
    const entries = [];
    for (const node of buttons) {
      const text = label(node);
      if (!/^(Upgrade|Free offer|免费优惠|Claim offer|获取优惠)$/.test(text)
        || node.disabled || node.getAttribute('aria-disabled') === 'true'
        || node.closest('[role="menu"],[role="menuitem"],dialog,[role="dialog"],[aria-modal="true"],[aria-haspopup]')) continue;
      const rect = node.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight || !node.contains(document.elementFromPoint(x,y))) continue;
      const topRight = rect.left > innerWidth * 0.55 && rect.top < Math.min(220, innerHeight * 0.35);
      // 同一首页可能同时显示两个 Claim offer，按位置分别判断唯一性。账号检查仍沿用原判据。
      const claim = /^(Claim offer|获取优惠)$/.test(text);
      let region;
      if (claim && checkOnly) region = 'any';
      else if (topRight) region = 'top-right';
      else if ((claim || text === 'Upgrade') && rect.left < Math.min(420, innerWidth * 0.45) && rect.bottom >= innerHeight - 96) {
        const row = node.closest('.sidebar-item');
        if (!row?.closest('#app-shell-sidebar,aside') || !/(?:\bFree\b|免费版)/i.test(row.innerText)) continue;
        region = 'account-row';
      } else if (claim) region = 'any';
      else continue;
      entries.push({text, region, point:{x,y}});
    }
    const unique = matches => matches.length === 1 ? matches[0] : null;
    return unique(entries.filter(item => item.region === 'top-right' && item.text === 'Upgrade'))
      || unique(entries.filter(item => item.region === 'account-row' && item.text === 'Upgrade'))
      || unique(entries.filter(item => item.region === 'account-row' && item.text !== 'Upgrade'))
      || unique(entries.filter(item => item.region === 'top-right' && /^(Free offer|免费优惠)$/.test(item.text)))
      || unique(entries.filter(item => item.region === 'top-right' && /^(Claim offer|获取优惠)$/.test(item.text)))
      || unique(entries.filter(item => item.region === 'any'));
  };
  const upgradeEntry = readUpgradeEntry();
  let error = '';
  // 只把认证页面的文案当作登录错误，避免历史对话里的同名文字误伤已登录账号。
  if (onAuth || loginRoute || onChatGpt && !profileMenu && !upgradeEntry) {
    if (/account_deactivated|account (?:has been|was) (?:deleted|deactivated)|账户已被删除或停用|账号已被删除或停用/i.test(body)) error = 'account_deactivated';
    else if (/wrong email or password|incorrect email (?:address )?or password|电子邮箱地址或密码不正确/i.test(body)) error = 'invalid_credentials';
    else if (/account_not_found|no account (?:was )?found|we (?:could not|couldn't) find (?:your|an) account|账号不存在|未找到账号/i.test(body)) error = 'account_not_found';
    else if (/invalid (?:verification )?code|incorrect code|code (?:has )?expired|验证码.{0,8}(?:不正确|无效|过期)/i.test(body)) error = 'invalid_code';
  }
  const hasCodeInput = editable(selectors.code);
  const emailVerification = onAuth
    && /email-verification/.test(location.pathname) && hasCodeInput;
  const manualVerification = ((onAuth || loginRoute) && /authenticator|security key|passkey|验证器|安全密钥|通行密钥/i.test(body))
    || (!profileMenu && /verify (?:that )?you are human|确认你是人类|验证您是人类/i.test(body))
    || (hasCodeInput && !emailVerification)
    || /phone-verification|\/mfa(?:\/|$)/.test(location.pathname);
  const hasEmailInput = editable(selectors.email);
  const hasPasswordInput = editable(selectors.password);
  const unauthenticated = ready && !manualVerification && !emailVerification && (loginRoute
    || (onChatGpt && !profileMenu && (loginButton || signupButton)));
  if (unauthenticated && !error) error = 'not_signed_in';
  // 仅独立检查读取可见认证提示。弹窗后面可能残留头像，也不能把历史对话当作失效提示。
  if (checkOnly && ready && (onChatGpt || onAuth)) {
    const messages = [...document.querySelectorAll('dialog[open],[role="dialog"],[aria-modal="true"],[role="alertdialog"],[role="alert"],h1,h2')]
      .filter(node => visible(node) && !node.closest('aside,nav,[data-message-author-role]'))
      .map(node => normalize(node.innerText));
    const actions = buttons.filter(node => !node.closest('aside [role="listitem"],[data-message-author-role]')).map(label);
    const expired = /(?:session|login|authentication)(?: token)? (?:has |is )?(?:expired|invalid|timed out|ended|no longer valid)|(?:会话|登录状态|登录凭证|登入狀態|工作階段)(?:已|已经|已經)?(?:失效|过期|超时|過期|逾時|无效|结束)/i;
    const again = /(?:log|sign) (?:back in|in again|in to continue)|re-?(?:login|authenticate)|(?:logged|signed) out|重新(?:登录|登入|登錄)|再次登录|已退出登录|请先登录/i;
    if (messages.some(text => expired.test(text))) error = 'session_expired';
    else if (messages.some(text => again.test(text)) || actions.some(text => /^(?:log|sign) (?:back in|in again)$|^re-?login$|^(?:重新登录|再次登录|重新登入|重新登錄)$/i.test(text))) error = 'login_again';
    else if (manualVerification || emailVerification) error = 'check_verification';
    else if (!error && (onAuth || loginRoute || loginButton || signupButton || hasPasswordInput || hasEmailInput)) error = 'not_signed_in';
  }
  return {
    origin: location.origin,
    path: location.pathname,
    ready,
    error,
    emailVerification,
    manualVerification,
    hasEmailInput,
    hasPasswordInput,
    upgradeEntry,
    home: onChatGpt && location.pathname === '/'
      && (!checkOnly || (!location.hash && document.visibilityState === 'visible' && (profileMenu || upgradeEntry?.region === 'account-row')))
      && (profileMenu || (!loginButton && !signupButton && Boolean(upgradeEntry))),
  };
}

export function loginStateKind(state) {
  if (state?.error) return 'error';
  if (!state?.ready) return 'loading';
  if (state.manualVerification) return 'manual';
  if (state.emailVerification) return 'code';
  if (state.hasPasswordInput) return 'password';
  if (state.hasEmailInput) return 'email';
  if (state.home) return 'home';
  return 'loading';
}

export function assertLoginState(state) {
  const messages = {
    session_expired: '登录会话已失效，请重新登录',
    login_again: '首页提示需要重新登录',
    check_verification: '账号需要人工验证，未确认正常登录',
    not_signed_in: 'ChatGPT 未登录：当前环境显示登录或注册页面，请先手动登录后重试',
    account_not_found: 'ChatGPT 未登录：未找到账号，请先确认已注册',
    account_deactivated: 'OpenAI 返回 account_deactivated：账号已删除或停用，无法继续登录或订阅',
    invalid_credentials: 'OpenAI 提示电子邮箱地址或密码不正确',
    invalid_code: 'OpenAI 提示邮箱验证码不正确或已过期',
  };
  if (state?.error) {
    const error = new Error(messages[state.error] || 'OpenAI 登录失败');
    error.code = state.error;
    throw error;
  }
  return state;
}
