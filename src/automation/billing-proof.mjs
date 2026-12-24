import {tabVisible, withNativeTab} from './page-focus.mjs';

// 账单截图只返回加载状态和几何信息，不将邮箱或账单正文写入日志。
export function inspectBillingProof(purchasedAmount) {
  if (location.origin !== 'https://chatgpt.com') return {ready:false, screenshotReady:false};
  const text = node => String(node.value || node.textContent || '').trim();
  const rendered = node => {
    const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const inView = (node, planText = false, hitArea = node) => {
    if (!node || !rendered(node)) return false;
    let rect = node.getBoundingClientRect();
    // 套餐标题所在的整行可能很宽，只检查实际文字的位置，避免把空白区域当成套餐。
    if (planText && document.createRange) {
      const range = document.createRange();
      range.selectNodeContents(node);
      rect = range.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    if (rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth) return false;
    // 设置弹窗内部滚动区域也可能裁掉邮箱，不能仅检查顶层 viewport。
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY) && (rect.top < bounds.top || rect.bottom > bounds.bottom)) return false;
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX) && (rect.left < bounds.left || rect.right > bounds.right)) return false;
    }
    const visibleAt = fraction => {
      const hit = document.elementFromPoint(rect.left + rect.width * fraction, rect.top + rect.height / 2);
      return Boolean(hit && hitArea.contains(hit));
    };
    // 单点被图标等挡住不否决整行。大面积遮挡仍等待，邮箱沿用原来的严格判断。
    return planText ? [0.1,0.3,0.5,0.7,0.9].filter(visibleAt).length >= 4 : visibleAt(0.5);
  };
  const labels = [...document.querySelectorAll('h1,h2,h3,p,span,div')].filter(rendered);
  const billingOpen = location.pathname === '/settings/billing' || labels.some(node => /^Billing$/.test(text(node)) && /^H[1-3]$/.test(node.tagName || ''));
  const emailLabel = labels.find(node => text(node) === 'Billing email');
  // 同一账号可能有多条历史套餐。交易行不代表当前订阅，遍历其余候选，优先选可见的标题。
  const outsideHistory = node => !node.closest('table,[role="table"],[role="row"],aside,nav,[data-message-author-role]');
  const plans = labels.filter(node => /^ChatGPT (Pro|Plus|Team|Business|Go)(?: \d+)?$/.test(text(node)) && outsideHistory(node));
  let visiblePlan = plans.find(node => inView(node, true));
  let email;
  // 只在 Billing email 附近找完整邮箱，标题先出现、值仍为空或加载中时继续等待。
  for (let root = emailLabel?.parentElement, depth = 0; root && root !== document.body && depth < 4; root = root.parentElement, depth++) {
    const matches = [...root.querySelectorAll('p,span,div,a,input')]
      .filter(node => rendered(node) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(node)));
    const values = new Set(matches.map(text));
    if (values.size > 1) break;
    email = matches.find(node => !matches.some(other => other !== node && node.contains(other)));
    if (email) break;
  }
  // 仅充值后检查首行的同档交易。历史欠款、其他产品和空列表都不能代替本次交易。
  const freePlan = !plans.length && Boolean(emailLabel) && labels.some(node => text(node) === 'ChatGPT Free' && outsideHistory(node));
  let transactionStatus = '';
  let paidProduct;
  if (purchasedAmount) {
    const table = [...document.querySelectorAll('table[aria-label="Transaction history"]')].find(rendered);
    const first = table && [...table.querySelectorAll('tbody tr')].find(rendered);
    if (first?.cells?.length >= 4) {
      const [product, date, status, amount] = [...first.cells].map(text);
      // 交易日期按账单时区显示，允许跨日，不能用往月同档已付记录跳过套餐检查。
      const parts = date.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      const day = parts && Date.UTC(+parts[3], +parts[1] - 1, +parts[2]);
      const recent = parts && Math.abs(day / 86400000 - Math.floor(Date.now() / 86400000)) <= 1;
      if (recent && (product === 'ChatGPT Pro' || product === 'ChatGPT Pro ' + purchasedAmount)
          && Number(amount.replace(/^\$/, '')) === Number(purchasedAmount) && /^(Due|Paid)$/.test(status)) {
        transactionStatus = status;
        // 已付记录可先于顶部套餐更新。直接以这行可见的套餐和已付状态作为截图凭据。
        if (status === 'Paid') {
          paidProduct = first.cells[0];
          // 发票链接覆盖整行，命中同一行内的链接也算可见。
          if (inView(paidProduct, true, first) && inView(first.cells[2], true, first)) visiblePlan = paidProduct;
        }
      }
    }
  }
  const plan = visiblePlan || paidProduct || plans[0];
  const ready = Boolean(emailLabel && plan) && !/Loading settings/i.test(document.body?.innerText || '');
  const emailVisible = inView(emailLabel) && inView(email);
  const planVisible = Boolean(visiblePlan);
  const positions = [plan, emailLabel, email].map(node => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height].map(n => Math.round(n));
  });
  return {billingOpen, ready, freePlan, transactionStatus, emailLoaded:Boolean(email), emailVisible, planVisible,
    screenshotReady:ready && emailVisible && planVisible, layout:JSON.stringify(positions)};
}

// 浏览器原生 Zoom：Mac 用 Cmd，Windows/Linux 用 Ctrl；不使用 CSS 或设备模拟缩放。
export async function setBillingBrowserZoom(page, waitForValue, platform = process.platform, onStep = () => {}, smaller = false) {
  const mac = platform === 'darwin';
  const shortcut = async (key, code, windowsVirtualKeyCode, macKeyCode) => {
    // macOS 的 CDP 原生 NSEvent 从 text 构造 characters；缺失时 Cmd+- 不会被菜单快捷键识别。
    const event = {key, code, text:key, unmodifiedText:key, modifiers:mac ? 4 : 2, windowsVirtualKeyCode,
      nativeVirtualKeyCode:mac ? macKeyCode : windowsVirtualKeyCode};
    await page.command('Input.dispatchKeyEvent', {type:'rawKeyDown', ...event});
    await page.command('Input.dispatchKeyEvent', {type:'keyUp', ...event});
  };
  // 75% 之后只降一档。有的浏览器直接跳到约 67%，不能继续按减号去追 70%。
  const levels = smaller ? [1, 0.9, 0.8, 0.75, 0.70] : [1, 0.9, 0.8, 0.75];
  const levelOf = zoom => smaller && Math.abs(zoom - 2/3) < 0.005 ? levels.length - 1
    : levels.findIndex(level => Math.abs(zoom - level) < 0.005);
  const percent = zoom => Number.isFinite(zoom) ? Math.round(zoom * 100) + '%' : '未返回缩放值';
  const initialZoom = await readBillingBrowserZoom(page);
  onStep(`浏览器实际缩放为 ${percent(initialZoom)}`);
  let level = levelOf(initialZoom);
  // 已达标时完全不动焦点。只有需要浏览器原生快捷键时才查看实际选中的标签。
  if (level === levels.length - 1) return;
  return withNativeTab(page, async () => {
    const ensureSelected = async (retry = false) => {
      if (!retry && await tabVisible(page)) return false;
      onStep(retry ? '原生缩放未生效，激活账单标签复查' : '账单标签已隐藏，激活后再使用原生缩放');
      await page.command('Page.bringToFront');
      // 等待浏览器实际选中本页，沿用整行截止时间。未确认时不发送快捷键。
      await waitForValue(() => tabVisible(page), Boolean, 600000, '等待账单标签可见后缩放');
      return true;
    };
    while (level < levels.length - 1) {
      if (await ensureSelected()) {
        // 隐藏时读到的比例可能滞后，切回后不得把已达标的页面再缩小一档。
        level = levelOf(await readBillingBrowserZoom(page));
        if (level === levels.length - 1) return;
      }
      const reset = level < 0;
      const press = () => reset ? shortcut('0', 'Digit0', 48, 29) : shortcut('-', 'Minus', 189, 27);
      const target = percent(levels[level + 1]);
      onStep(reset ? '正在重置账单页缩放' : levels[level] === 0.75 ? '账单未完整入镜，正在将浏览器缩放再降一档' : `正在将账单页缩小到 ${target}`);
      await press();
      const before = reset ? initialZoom : levels[level];
      const unchanged = value => Number.isFinite(value) && Math.abs(value - before) < 0.005;
      const started = Date.now();
      let retried = false;
      // 快捷键被吞时，8 秒后仅在实际比例没变化时补一次，仍共用整行截止时间。
      const zoom = await waitForValue(async () => {
        const current = await readBillingBrowserZoom(page);
        if (retried || !unchanged(current) || Date.now() - started < 8000) return current;
        await ensureSelected(true);
        const checked = await readBillingBrowserZoom(page);
        if (unchanged(checked)) {
          retried = true;
          onStep(`账单页仍为 ${percent(checked)}，重新发送一次缩放快捷键`);
          await press();
        }
        return checked;
      }, value => levelOf(value) > level, 600000, `等待账单页缩放到 ${target}`);
      level = levelOf(zoom);
      onStep(`账单页已确认缩放为 ${percent(zoom)}`);
    }
  });
}

export async function readBillingBrowserZoom(page) {
  const metrics = await page.command('Page.getLayoutMetrics');
  // cssVisualViewport.zoom 是浏览器页面缩放；scale 是 pinch zoom，不能用它或 DPR 冒充。
  return metrics.cssVisualViewport?.zoom ?? NaN;
}
