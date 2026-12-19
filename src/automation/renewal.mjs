// 14443 实机：待付状态是第三列 Due，发票链接在同一行，账单邮箱和标签在同一容器。
export function inspectRenewalBilling(email, selected = null) {
  if (location.origin !== 'https://chatgpt.com') return null;
  const visible = node => Boolean(node?.getClientRects().length) && getComputedStyle(node).visibility !== 'hidden';
  const tables = [...document.querySelectorAll('table[aria-label="Transaction history"]')].filter(visible);
  if (tables.length !== 1) return null;
  const table = tables[0];
  const records = [...table.querySelectorAll('tbody tr')].map(row => {
    const [plan, date, status, amount] = [...row.cells].map(cell => cell.textContent.trim());
    return {row, plan, date, status, amount};
  }).filter(record => record.status);
  if (!records.length && !/no (?:transactions|transaction history)/i.test(table.innerText)) return null;
  const firstDue = records.find(record => record.status === 'Due' && /^ChatGPT Pro(?:\s+(?:100|200|500))?$/.test(record.plan));
  if (!selected && !firstDue) return {due:false};
  const labels = [...document.querySelectorAll('div,span,dt')].filter(node =>
    !node.childElementCount && /^(Billing email|账单邮箱)$/i.test(node.textContent.trim()) && visible(node));
  const displayed = labels.length === 1
    ? [...labels[0].parentElement.children].find(node => node !== labels[0] && visible(node))?.textContent.trim().toLowerCase() : '';
  if (selected) {
    const matches = records.filter(({plan,date,amount}) => plan === selected.plan && date === selected.date && amount === selected.amount);
    return {paid:displayed === email && matches.length === 1 && matches[0].status === 'Paid'};
  }
  const {row,plan,date,amount} = firstDue;
  const links = [...row.querySelectorAll('a[aria-label^="Open invoice"]')];
  const link = links.length === 1 ? links[0] : null;
  const href = link ? new URL(link.href) : null;
  const rect = link?.getBoundingClientRect();
  const point = rect ? {x:(rect.left + rect.right)/2, y:(rect.top + rect.bottom)/2} : null;
  const inViewport = point && point.x >= 0 && point.x < innerWidth && point.y >= 0 && point.y < innerHeight;
  return {due:true, emailStatus:!displayed ? 'loading' : displayed === email ? 'match' : 'mismatch',
    plan,date,amount,href:href?.origin === 'https://invoice.stripe.com' && /^\/i\//.test(href.pathname) ? href.href : '',
    direction:point?.y < 0 ? -1 : 1,
    point:inViewport && visible(link) && link.contains(document.elementFromPoint(point.x,point.y)) ? point : null,
    wheel:{x:Math.min(innerWidth-1,Math.max(0,table.getBoundingClientRect().left+30)),y:innerHeight/2}};
}

export function inspectHostedRenewal(amount, expectedFields) {
  if (location.origin !== 'https://invoice.stripe.com' || !/^\/i\//.test(location.pathname)) return null;
  // 新标签先有 Stripe URL，再建立页面正文。正文尚未建立时继续等表单，避免读页报错而关闭窗口。
  const text = document.body?.innerText;
  if (!text) return null;
  if (/^\s*Something went wrong\b/i.test(text)) return {unavailable:true};
  if (!/\bOpenAI OpCo, LLC\b|\bOpenAI, LLC\b/.test(text)) return null;
  const matchesAmount = [...document.querySelectorAll('[data-testid="invoice-total-amount"]')]
    .some(node => node.textContent.trim().replaceAll(',','') === amount.replaceAll(',',''));
  const fields = ['#cardNumber','#cardExpiry','#cardCvc'].map(selector => document.querySelector(selector));
  const form = fields[0]?.form;
  const ready = Boolean(form) && fields.every(field => field?.form === form && !field.disabled && !field.readOnly && field.getClientRects().length);
  const fieldsMatch = ready && expectedFields?.every((value,index) => fields[index].value.replace(/\D/g,'') === value
    && fields[index].getAttribute('aria-invalid') !== 'true');
  const buttons = [...(form?.querySelectorAll('button[type="submit"][data-testid="hosted-payment-submit-button"]') || [])];
  const button = buttons.length === 1 ? buttons[0] : null;
  const rect = button?.getBoundingClientRect();
  const point = rect ? {x:(rect.left+rect.right)/2,y:(rect.top+rect.bottom)/2} : null;
  const hit = point && document.elementFromPoint(point.x,point.y);
  const canSubmit = button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getAttribute('aria-busy') !== 'true'
    && /^Pay(?:\s|$)/.test(button.innerText.trim()) && hit && button.contains(hit);
  // 只带出页面实际命中的付款提示片段，避免把相邻邮箱、卡资料或发票内容写入日志。
  const failure = matchesAmount && !/\binvoice paid\b/i.test(text)
    ? text.match(/\b(?:your card (?:was|has been|is) declined(?: for insufficient funds)?|your payment (?:was declined|failed)|(?:your card has )?insufficient funds)\b[.!]?(?: (?:Please )?(?:try (?:again|a different card|another payment method)|use a different card|contact your bank)[.!]?)?/i)?.[0] || ''
    : '';
  return {ready,matchesAmount,fieldsMatch,canSubmit:Boolean(canSubmit),point,failure};
}

export function renewalCardValues(row) {
  const digits = value => String(value ?? '').replace(/[\s/-]/g,'');
  const values = [digits(row.cardNumber), digits(row.expires_at), digits(row.cvv)];
  if (!/^\d{12,19}$/.test(values[0]) || !/^(0[1-9]|1[0-2])\d{2}$/.test(values[1]) || !/^\d{3,4}$/.test(values[2])) {
    throw new Error('待付账单需要本行有效的卡号、有效期（MMYY）和安全码');
  }
  return values;
}

export async function submitHostedRenewal(billing, invoice, row, due, {
  readBilling, evaluate, wait, sleep, click, fill, step, onSubmit, onPaid,
}) {
  const read = async fields => {
    try {
      return await evaluate(invoice, `(${inspectHostedRenewal.toString()})(${JSON.stringify(due.amount)},${JSON.stringify(fields ?? null)})`);
    } catch (error) {
      // Stripe 重定向会短暂替换执行上下文。只轮询这类导航瞬态，真实断连交给行任务处理。
      if (/^(Cannot find (?:context with specified id|default execution context)|Execution context was destroyed)/i.test(error.message)) return null;
      throw error;
    }
  };
  step('核对发票商户、应付金额和银行卡表单');
  const state = await wait(() => read(), value => value?.unavailable || value?.ready && value.matchesAmount,
    45000, '未确认官方发票金额与待付账单一致');
  if (state.unavailable) return null;
  const fields = renewalCardValues(row);
  step('逐字段填写本行银行卡');
  for (const [index,selector] of ['#cardNumber','#cardExpiry','#cardCvc'].entries()) {
    await fill(invoice,selector,fields[index],['银行卡号','有效期','安全码'][index]);
  }
  step('重新核对卡号、发票金额和付款按钮');
  const payable = value => value?.fieldsMatch && value.matchesAmount && value.canSubmit;
  const button = await wait(async () => {
    const first = await read(fields);
    if (!payable(first)) return null;
    await sleep(350);
    const next = await read(fields);
    return payable(next) && Math.abs(first.point.x-next.point.x)<=2 && Math.abs(first.point.y-next.point.y)<=2 ? next : null;
  }, Boolean, 45000, '卡资料或付款按钮尚未通过最终核对');
  step('提交一次付款，等待同一笔账单显示已付款');
  onSubmit();
  await click(invoice,button.point);

  // 只用账单页上同一笔的 Paid 确认成功。付款标签保留给可能出现的人工验证。
  let lastRefresh = Date.now();
  const selected = {plan:due.plan,date:due.date,amount:due.amount};
  let previousFailure = '';
  await wait(async () => {
    if ((await readBilling(selected).catch(() => null))?.paid) return true;
    const failure = (await read().catch(() => null))?.failure || '';
    // 提交前已存在的旧提示不能证明本次失败。导航中断、文案变化或提示消失都重新计数。
    if (failure && failure !== button.failure && failure === previousFailure) {
      const reason = /insufficient funds/i.test(failure) ? '银行卡余额不足'
        : /^your card/i.test(failure) ? '银行卡付款被拒绝'
        : /declined/i.test(failure) ? '付款被拒绝' : '付款失败，页面未说明具体原因';
      const detail = reason + '（付款页原文：' + failure + '）';
      step('连续两次确认' + detail + '，5 秒后关闭窗口');
      // 必须在清理发票标签之前停留，仍受原整行截止时间和人工终止控制。
      await sleep(5000);
      throw Object.assign(new Error(detail),{code:'RENEWAL_PAYMENT_FAILED'});
    }
    previousFailure = failure;
    if (failure && failure !== button.failure) {
      // 首次命中先等待一秒再复查同笔账单和提示，防止页面瞬时错误触发关窗。
      await sleep(1000);
      return false;
    }
    if (Date.now()-lastRefresh >= 12000) {
      lastRefresh = Date.now();
      await billing.command('Page.reload').catch(() => {});
    }
    return false;
  }, Boolean, 90000, '尚未核实当前账单是否已付款');
  const result = {paid:true, subscriptionType:due.plan, amount:due.amount};
  // 续费附加步骤可能需要本次付款标签。等附加步骤结束后再交由调用方清理标签。
  await onPaid(result, invoice);
  return result;
}

export async function payRenewalInvoice(billing, row, {
  browser, getTargets, connect, evaluate, wait, sleep, click, fill, step, onSubmit, onPaid,
  dismissBillingPopup = () => false,
}) {
  const readBilling = selected => evaluate(billing, `(${inspectRenewalBilling.toString()})(${JSON.stringify(row.email.toLowerCase())},${JSON.stringify(selected ?? null)})`);
  const readDue = (original = null) => {
    let previous;
    return wait(async () => {
      if (await dismissBillingPopup()) {
        previous = null;
        return null;
      }
      const state = await readBilling();
      if (!state || state.due && state.emailStatus === 'loading') return null;
      if (original && (!state.due || ['plan','date','amount'].some(key=>state[key]!==original[key]))) {
        throw new Error('原待付账单已变化，请重新核对');
      }
      if (!state.due) return state;
      if (state.emailStatus !== 'match') throw new Error('账单邮箱与导入的本行邮箱不一致');
      if (!state.href || !/^\$\d[\d,]*\.\d{2}$/.test(state.amount) || !state.date || !state.plan) {
        throw new Error('最上方待付账单的发票链接、日期或金额无法确认');
      }
      if (!state.point) {
        previous = null;
        await billing.command('Input.dispatchMouseEvent',{type:'mouseWheel',...state.wheel,deltaX:0,deltaY:300*state.direction});
        return null;
      }
      const stable = previous?.href === state.href && previous.amount === state.amount
        && Math.abs(previous.point.x-state.point.x) <= 2 && Math.abs(previous.point.y-state.point.y) <= 2;
      previous = state;
      return stable ? state : null;
    }, Boolean, 45000, '未确认最上方待付账单');
  };
  step('核对账单邮箱和最上方待付账单');
  const due = await readDue();
  if (!due.due) return {paid:false};

  // 仅接受本次从账单标签弹出的 Stripe 标签。Stripe 可能在新标签中改写链接，匹配打开者而不是旧标签或支付链接文本。
  const {targetInfo:{targetId:openerId}} = await billing.command('Target.getTargetInfo');
  const openAndSubmit = async invoiceDue => {
    const before = new Set((await browser.command('Target.getTargets')).targetInfos.map(target => target.targetId));
    let targetId, invoice;
    try {
      step('点击待付账单并确认新标签');
      // 账单稳定后也可能迟到弹窗，消除后重新确认原账单和坐标，不能沿用遮挡前的位置。
      if (await dismissBillingPopup()) invoiceDue = await readDue(invoiceDue);
      const current = await readBilling();
      if (current?.emailStatus !== 'match' || current.href !== invoiceDue.href || current.amount !== invoiceDue.amount
        || !current.point || Math.abs(current.point.x-invoiceDue.point.x)>2 || Math.abs(current.point.y-invoiceDue.point.y)>2) {
        throw new Error('待付账单已变化，请重新核对');
      }
      await click(billing,current.point);
      const target = await wait(async () => {
        const {targetInfos} = await browser.command('Target.getTargets');
        const opened = targetInfos.filter(target => target.type === 'page' && target.openerId === openerId && !before.has(target.targetId));
        if (opened.length > 1) throw new Error('打开了多个新标签，无法确认续费发票');
        const candidate = opened[0];
        if (!candidate || !candidate.url.startsWith('https://invoice.stripe.com/i/')) return null;
        targetId = candidate.targetId;
        return (await getTargets()).find(target => target.id === targetId && target.webSocketDebuggerUrl);
      }, Boolean, 45000, '待付账单的 Stripe 标签尚未打开');
      invoice = await connect(target.webSocketDebuggerUrl);
      await invoice.command('Page.bringToFront');
      return await submitHostedRenewal(billing,invoice,row,invoiceDue,{readBilling,evaluate,wait,sleep,click,fill,step,onSubmit,onPaid});
    } finally {
      invoice?.close();
      if (targetId) await billing.command('Target.closeTarget',{targetId}).catch(() => {});
    }
  };

  const first = await openAndSubmit(due);
  if (first) return first;
  // 14443 实机的新发票可能显示 Stripe 通用错误。提交前仅刷新并重新打开原待付账单一次。
  step('Stripe 发票页报错，刷新账单并重新打开原发票');
  const oldDocument = await evaluate(billing,'performance.timeOrigin');
  await billing.command('Page.reload');
  await wait(()=>evaluate(billing,'performance.timeOrigin').catch(()=>null),
    value=>Number.isFinite(value)&&value!==oldDocument,45000,'账单页面刷新未完成');
  const recovered = await openAndSubmit(await readDue(due));
  if (!recovered) throw new Error('Stripe 发票页面仍无法打开，本次未提交付款');
  return recovered;
}
