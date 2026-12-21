export const PRO_AMOUNTS = ['100', '200', '500'];

// 14442 实机：Plan type 单选组包含 Personal / Business，实际状态来自 aria-checked。
export function inspectPersonalPlanType() {
  if (location.origin !== 'https://chatgpt.com'
    || !(location.hash === '#pricing' || /^\/plans\/?$/.test(location.pathname))) return null;
  const visible = node => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
  };
  const groups = [...document.querySelectorAll('[role="radiogroup"][aria-label="Plan type"]')].filter(visible);
  if (groups.length !== 1) return null;
  const radios = [...groups[0].querySelectorAll('[role="radio"]')].filter(visible);
  const label = node => String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
  const personal = radios.filter(node => label(node) === 'Personal');
  const business = radios.filter(node => label(node) === 'Business');
  if (radios.length !== 2 || personal.length !== 1 || business.length !== 1) return null;
  const rect = personal[0].getBoundingClientRect();
  return {
    selected: personal[0].getAttribute('aria-checked') === 'true'
      && business[0].getAttribute('aria-checked') === 'false',
    enabled: !personal[0].disabled && personal[0].getAttribute('aria-disabled') !== 'true'
      && groups[0].getAttribute('aria-disabled') !== 'true',
    point: {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2},
    viewport: {width:innerWidth, height:innerHeight},
  };
}

export function inspectPricingPage() {
  // 14627 实机已切换到 /plans；仍兼容旧 #pricing，且必须等套餐内容加载，不能只凭 URL 继续。
  if (location.origin !== 'https://chatgpt.com') return false;
  const pricingRoute = /^\/plans\/?$/.test(location.pathname) || location.hash === '#pricing';
  if (!pricingRoute) return false;
  const text = String(document.body?.innerText || '').replace(/\s+/g, ' ').trim();
  return text.includes('Upgrade your plan')
    || (text.includes('Frontier intelligence') && ['Buy now', 'Upgrade to Pro', 'Get started', 'Start now', 'Rejoin Pro'].some(label => text.includes(label)))
    || text.includes('Claim free offer')
    || /\bSee (?:all|plans?)\b/.test(text);
}

export function resolveProSelection({ rechargeType = 'ads', planAmount, multiplier } = {}) {
  if (rechargeType === 'google-incognito') {
    const value = multiplier ?? '20x';
    if (!['20x', '5x'].includes(value)) throw new Error('无痕模式只支持原有 20x / 5x 规格');
    return { multiplier: value, label: value };
  }
  // 兼容尚未刷新的旧控制台：20x 对应 $200，5x 对应 $100；未知值不能默认为便宜档。
  const amount = planAmount == null
    ? (multiplier == null ? '200' : { '20x': '200', '5x': '100' }[multiplier])
    : String(planAmount);
  if (!PRO_AMOUNTS.includes(amount)) throw new Error(`${({bit:'比特浏览器',morelogin:'MoreLogin'})[rechargeType] || 'AdsPower'} Pro 规格只支持 $100、$200、$500 / 月`);
  return { amount, label: `$${amount} / 月` };
}

// 根据当前 Pro 卡片读取控件坐标和月费；不点击整页其他产品的 Buy now。
export function inspectProPricingCard(expectedAmount) {
  if (!['100', '200', '500'].includes(String(expectedAmount))) return null;
  const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const visible = (node) => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
  };
  const label = (node) => normalize(node.getAttribute('aria-label') || node.innerText || node.textContent);
  const point = (node) => {
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  // 实机页面提供明确的套餐边界；不能从 Pro 标题向上爬到包含 Plus/Go 的整张价格表。
  const cards = [...document.querySelectorAll('[data-pricing-plan="pro"]')].filter(visible);
  if (cards.length !== 1) return null;
  for (const card of cards) {
    const enabled = (node) => visible(node) && !node.disabled && node.getAttribute('aria-disabled') !== 'true';
    // 包括重新加入时的 Rejoin Pro。购买入口必须是当前 Pro 卡片内唯一可用的匹配按钮。
    const buyButtons = [...card.querySelectorAll('button,a,[role="button"]')]
      .filter((node) => enabled(node) && ['Buy now', 'Upgrade to Pro', 'Get started', 'Start now', 'Rejoin Pro'].includes(label(node)));
    const radios = [...card.querySelectorAll('[role="radiogroup"][aria-label="Pro usage"] [role="radio"]')].filter(enabled);
    const options = ['100', '200', '500'].map((amount) => radios.find((node) => label(node) === amount));
    // 14643 的 Pro 入口没有规格控件，要进入 Configure your plan 才能选档。
    // 有控件但尚未加载完整时继续等待，不能把半加载或禁用的规格误当成这种入口。
    const configureAtCheckout = card.querySelectorAll('[role="radiogroup"], [role="radio"], input[type="radio"]').length === 0;
    if ((!configureAtCheckout && options.some((node) => !node)) || buyButtons.length !== 1) continue;
    // 新版价格同时含读屏金额和动画数字，innerText 会重复数字；只读当前价格槽的完整读屏金额。
    const priceSlot = card.querySelector('[data-testid="pro-pricing-column-cost"]');
    const price = priceSlot?.querySelector('[data-testid="pricing-column-cost"] .sr-only');
    const frequency = priceSlot?.querySelector('[data-pricing-price-frequency]');
    const priceMatch = normalize(price?.textContent).match(/^\$\s*(100|200|500)(?:\.00)?$/);
    // 新版同时保留横排 / month 和隐藏的竖排 Per month；textContent 会连成 monthPer，必须读实际渲染文案。
    const monthly = /^(?:\/\s*month|Per month)$/i.test(normalize(frequency?.innerText));
    if (!priceSlot || !visible(priceSlot) || !priceMatch || !monthly) continue;
    const selectedIndex = ['100', '200', '500'].indexOf(String(expectedAmount));
    const selected = options[selectedIndex];
    const priceMatches = priceMatch?.[1] === String(expectedAmount);
    const selectedState = selected?.getAttribute('aria-checked') === 'true'
      && options.filter((node) => node.getAttribute('aria-checked') === 'true').length === 1;
    return {
      title: 'ChatGPT Pro', description: 'Frontier intelligence', button: label(buyButtons[0]),
      point: point(buyButtons[0]), optionPoint: selected ? point(selected) : null,
      amount: priceMatch?.[1] || '',
      selectionStage: configureAtCheckout ? 'checkout' : 'pricing',
      // 单选状态与当前月费必须一致，切换动画中暂时不一致时继续等待。
      selected: !configureAtCheckout && priceMatches && selectedState,
      viewport: { width: innerWidth, height: innerHeight },
    };
  }
  return null;
}

// 14643 实机：结账页 Pro plan 单选组用 aria-labelledby 关联标题，隐藏 input 只是表单镜像。
export function inspectProCheckoutOptions(expectedAmount) {
  const amounts = ['100', '200', '500'];
  if (location.origin !== 'https://chatgpt.com' || !/^\/checkout\//.test(location.pathname)
    || !amounts.includes(String(expectedAmount))) return null;
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  const visible = node => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
  };
  const groupLabel = group => normalize(group.getAttribute('aria-label')
    || (group.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' '));
  const groups = [...document.querySelectorAll('[role="radiogroup"]')]
    .filter(group => visible(group) && groupLabel(group) === 'Pro plan');
  if (groups.length !== 1) return null;
  const radios = [...groups[0].querySelectorAll('[role="radio"]')].filter(visible);
  const values = ['chatgptprolite', 'chatgptpro', 'chatgptpromax'];
  const options = amounts.map((amount, index) => radios.filter(node =>
    node.getAttribute('value') === values[index]
    && new RegExp('^\\$' + amount + '(?:\\.00)?(?:\\s|$)').test(normalize(node.innerText))));
  if (radios.length !== 3 || options.some(matches => matches.length !== 1)) return null;
  const option = options[amounts.indexOf(String(expectedAmount))][0];
  const rect = option.getBoundingClientRect();
  return {
    optionPoint: {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2},
    selected: option.getAttribute('aria-checked') === 'true'
      && radios.filter(node => node.getAttribute('aria-checked') === 'true').length === 1,
    enabled: !option.disabled && option.getAttribute('aria-disabled') !== 'true'
      && groups[0].getAttribute('aria-disabled') !== 'true',
    viewport: {width:innerWidth, height:innerHeight},
  };
}

export function inspectProCheckout(expectedAmount) {
  const text = String(document.body?.innerText || '').replace(/\s+/g, ' ').trim();
  // 月费识别档位，Due today 单独识别含税应付。金额缺失、重复或不完整时不猜测。
  const amountAfter = label => {
    const parts = text.split(label);
    if (parts.length !== 2) return null;
    const match = parts[1].match(/^\s*(?:USD\s*)?\$\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?)(?=\s|$)/i);
    return match ? Number(match[1].replace(/,/g, '')) : null;
  };
  const dueToday = amountAfter(/\bDue today\b/i);
  const monthly = /\bMonthly subscription\b/i;
  return {
    checkout: location.origin === 'https://chatgpt.com' && /^\/checkout\//.test(location.pathname),
    pro: /\bChatGPT Pro\b|\bPro plan\b|^Pro\b/i.test(text),
    monthlyMatches: !monthly.test(text) || amountAfter(monthly) === Number(expectedAmount),
    dueToday,
    amountMatches: dueToday !== null && dueToday === Number(expectedAmount),
  };
}

export function inspectCheckoutSubmitButton() {
  // Upgrade to Pro 在套餐页也可能出现；只有 ChatGPT 结账页才将其视为支付提交按钮。
  const absent = { found: false, enabled: false, label: '' };
  if (location.origin !== 'https://chatgpt.com' || !/^\/checkout\//.test(location.pathname)) return absent;
  const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const candidates = [...document.querySelectorAll('button,[role="button"]')].filter((node) => {
    const rect = node.getBoundingClientRect();
    const label = normalize(node.innerText || node.textContent || node.getAttribute('aria-label'));
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden'
      && (label === 'Upgrade to Pro' || (/\bSubscribe\b/i.test(label) && !/\bUnsubscribe\b/i.test(label) && label.length <= 48));
  });
  if (candidates.length !== 1) return absent;
  const button = candidates[0];
  const rect = button.getBoundingClientRect();
  return { found: true, enabled: !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getAttribute('aria-busy') !== 'true',
    point: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    viewport: { width: innerWidth, height: innerHeight },
    label: normalize(button.innerText || button.textContent || button.getAttribute('aria-label')) };
}

// 套餐页可以独立滚动。先识别已知提示框，再定位真实可命中的套餐链接及其滚动容器。
export function inspectPricingNavigation(findPlans) {
  if (location.origin !== 'https://chatgpt.com') return null;
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  const controls = 'a[href],button,[role="button"],[role="link"]';
  const label = node => normalize(node.innerText || node.getAttribute('aria-label'));
  const visible = node => {
    const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const enabled = node => visible(node) && !node.disabled && node.getAttribute('aria-disabled') !== 'true';
  const pointFor = (node, bounds) => {
    const rect = node.getBoundingClientRect();
    const left = Math.max(rect.left, bounds.left), right = Math.min(rect.right, bounds.right);
    const top = Math.max(rect.top, bounds.top), bottom = Math.min(rect.bottom, bounds.bottom);
    if (left >= right || top >= bottom) return null;
    const x = (left + right) / 2;
    const y = [0.5, 0.25, 0.75].map(fraction => top + fraction * (bottom - top))
      .find(candidate => node.contains(document.elementFromPoint(x, candidate)));
    return y === undefined ? null : {x, y};
  };
  const viewport = {left:0,top:0,right:innerWidth,bottom:innerHeight};
  const dialogs = [...document.querySelectorAll('dialog,[role="dialog"],[role="alertdialog"]')].filter(visible);
  const notice = dialogs.reverse().find(dialog =>
    /\bMore relevant, personalized replies\b/i.test(normalize(dialog.innerText))
    && [...dialog.querySelectorAll(controls)].some(node => /^Got it$/i.test(label(node))));
  if (notice) {
    const rect = notice.getBoundingClientRect();
    const points = [
      {x:(rect.left + rect.right)/2,y:rect.top/2},
      {x:rect.left/2,y:(rect.top + rect.bottom)/2},
      {x:(rect.right + innerWidth)/2,y:(rect.top + rect.bottom)/2},
      {x:(rect.left + rect.right)/2,y:(rect.bottom + innerHeight)/2},
    ];
    // 点击空白遮罩时必须避开链接、按钮和表单。未知弹窗不自动关闭。
    const outside = points.find(({x,y}) => {
      if (x < 2 || y < 2 || x >= innerWidth-2 || y >= innerHeight-2) return false;
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return false;
      const hit = document.elementFromPoint(x,y);
      return hit && !notice.contains(hit) && !hit.closest(controls + ',input,select,textarea,label');
    });
    const dismiss = [...notice.querySelectorAll(controls)].find(node => enabled(node) && /^Got it$/i.test(label(node)));
    return {notice:true, outside, dismiss: dismiss && pointFor(dismiss,viewport)};
  }
  if (!findPlans || !(location.hash === '#pricing' || /^\/plans\/?$/.test(location.pathname))) return null;

  const pricing = dialogs.find(dialog => /Upgrade your plan|Claim free offer|Frontier intelligence/i.test(dialog.innerText))
    || document.querySelector('main') || document.body;
  const links = [...pricing.querySelectorAll(controls)]
    .filter(node => enabled(node) && /^See (?:all(?: plans?)?|plans?)$/i.test(label(node)))
    .filter(node => {
      const href = node.getAttribute('href');
      return !href || /^https:\/\/chatgpt\.com(?:\/|$)/i.test(node.href);
    });
  let wheel;
  for (const node of links) {
    const bounds = {...viewport};
    let scrollArea;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (!/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) continue;
      const rect = parent.getBoundingClientRect();
      bounds.top = Math.max(bounds.top,rect.top);
      bounds.bottom = Math.min(bounds.bottom,rect.bottom);
      bounds.left = Math.max(bounds.left,rect.left);
      bounds.right = Math.min(bounds.right,rect.right);
      if (!scrollArea && /^(auto|scroll)$/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) scrollArea = parent;
    }
    const point = pointFor(node,bounds);
    if (point) {
      const destination = node.getAttribute('href') ? new URL(node.href) : null;
      return {point, label:label(node), key:JSON.stringify([location.pathname, location.hash, label(node), destination?.pathname, destination?.hash])};
    }
    const rect = node.getBoundingClientRect();
    if (wheel || bounds.top >= bounds.bottom) continue;
    const center = rect.top + rect.height / 2;
    const scrollTarget = scrollArea || document.scrollingElement;
    const scrollPoint = pointFor(scrollArea || pricing, viewport);
    if (!scrollTarget || !scrollPoint) continue;
    const direction = center < (bounds.top + bounds.bottom) / 2 ? -1 : 1;
    const remaining = direction < 0 ? scrollTarget.scrollTop
      : scrollTarget.scrollHeight - scrollTarget.clientHeight - scrollTarget.scrollTop;
    if (remaining < 1) continue;
    const distance = Math.max(bounds.top - center, center - bounds.bottom, 0);
    wheel = {...scrollPoint, deltaY:direction * Math.min(450, distance + 64, remaining)};
  }
  if (wheel) return {wheel};
  if (links.length) return null; // 链接被遮挡时等它重新可点击，避免滚过目标。
  // 有些版本由弹窗内部滚动，中心点落在不可滚动的标题/侧栏上时滚轮不会进入套餐列表。
  const scrollArea = [pricing, ...pricing.querySelectorAll('div,section,main')].find(node =>
    /^(auto|scroll)$/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight
    && pointFor(node, viewport));
  const point = pointFor(scrollArea || pricing, viewport);
  return point ? {wheel:{...point,deltaY:620}} : null;
}
