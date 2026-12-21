// 仅记录 Profile、套餐和付款时间；不保存账号、支付资料或附加任务秘密。
export function createPaidProfiles(events = []) {
  const paid = new Map();
  const review = new Map();
  // 旧事件未区分供应商，一律按 AdsPower 恢复；比特窗口 ID 单独计入。
  const typeFor = type => ['bit','morelogin'].includes(type) ? type : 'ads';
  const keyFor = (serial, type) => `${typeFor(type)}:${String(serial).trim()}`;
  const labelFor = type => type === 'ads' ? {} : {rechargeType:type};
  const capture = event => {
    if (event.taskMode === 'renewal') return;
    if (event.type === 'row_cancelled' && event.paymentReviewRequired && event.serialNumber) {
      const serialNumber = String(event.serialNumber).trim();
      const key = keyFor(serialNumber, event.rechargeType);
      // 人工终止不能撤销已提交的付款；保留待核实提示，但不禁止用户主动重新提交。
      if (!paid.has(key)) review.set(key, {serialNumber, ...labelFor(typeFor(event.rechargeType)),
        subscriptionType:event.subscriptionType || '', paymentReviewRequired:true});
      return;
    }
    if (!['row_payment_confirmed', 'row_succeeded'].includes(event.type)) return;
    const legacy = /^第 \d+ 条 \/ (AdsPower|比特浏览器) ([^：]+)：(.*?) 支付成功[；]/.exec(event.message || '');
    const serial = event.serialNumber || legacy?.[2];
    if (!serial) return;
    const serialNumber = String(serial).trim();
    const type = typeFor(event.rechargeType || (legacy?.[1] === '比特浏览器' ? 'bit' : 'ads'));
    const key = keyFor(serialNumber, type);
    review.delete(key);
    paid.set(key, {serialNumber, ...labelFor(type),
      subscriptionType:event.subscriptionType || legacy?.[3] || paid.get(key)?.subscriptionType || '',
      paidAt:paid.get(key)?.paidAt || event.timestamp});
  };
  events.forEach(capture);
  return {capture, has:(serial, type) => paid.has(keyFor(serial, type)), needsReview:(serial, type) => review.has(keyFor(serial, type)),
    list:() => [...paid.values(), ...review.values()]};
}
