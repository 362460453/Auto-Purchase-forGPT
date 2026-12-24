export function invoiceStatusText(state = {}) {
  if(state.invoiceStatus==='completed')return state.invoiceFileName?'已下载':'已下载，文件待读取';
  if(state.invoiceStatus==='failed')return `未完成：${state.invoiceError||'下载未完成'}`;
  return state.invoiceStatus==='pending'||state.additionalOptions?.includes('invoice')?'待处理':'未勾选';
}

export function cpaStatusText(state = {}) {
  if (state.cpaStatus === 'completed') return state.cpaJson ? '已导出' : '已授权，结果待读取';
  if (state.cpaStatus === 'failed') return `未完成：${state.cpaError || '授权未完成'}`;
  return state.cpaStatus === 'pending' || state.additionalOptions?.includes('cpa') ? '待处理' : '未勾选';
}

export function twoFactorStatusText(state = {}) {
  if (state.twoFactorStatus === 'already_enabled') return '原已启用，未取得密钥';
  if (state.twoFactorKeyArchived === false) return '密钥未存入历史，请立即导出';
  if (state.twoFactorKeyArchived && state.twoFactorStatus !== 'completed') return state.twoFactorStatus === 'failed'
    ? '密钥已存入历史，启用未确认：' + (state.twoFactorError || '请检查账号设置') : '密钥已存入历史，待确认启用';
  if (state.twoFactorStatus === 'completed') return state.twoFactorKeyArchived ? '已启用，密钥已存入历史'
    : state.twoFactorKey ? '已启用，仅本页可用，请导出' : '已启用，密钥待读取';
  if (state.twoFactorStatus === 'failed') return `未完成：${state.twoFactorError || '请核对账号安全设置'}`;
  if (state.twoFactorStatus === 'pending') return state.twoFactorKey ? '密钥仅本页可用，待确认启用' : '待处理';
  return state.additionalOptions?.includes('2fa') ? '待处理' : '未勾选';
}

export function screenshotStatusText(state = {}) {
  return state.screenshotUrl ? '已完成'
    : state.screenshotError ? `未完成：${state.screenshotError}`
    : state.screenshotStatus === 'skipped' ? '未勾选'
    : state.additionalOptions?.includes('screenshot') ? '未完成' : '';
}

export function buildRenewalResultsRows(rows) {
  const header = ['原行号', rows.some(row=>row.rechargeType === 'morelogin') ? 'MoreLogin 序号' : 'AdsPower 编号', '邮箱', '卡号', '订阅类型', '任务状态', '详情', '截图状态', '发票状态', '结束时间'];
  const time = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai', dateStyle:'short', timeStyle:'medium'});
  return [header, ...rows.map((row, index) => {
    const finished = row.finishedAt ? new Date(row.finishedAt) : null;
    return [
      (row.__uiIndex ?? index) + 1, row.adsPowerSerialNumber, row.email, row.cardNumber,
      row.subscriptionType, row.state, row.detail, screenshotStatusText(row),
      row.invoiceAccess ? '已下载' : invoiceStatusText(row),
      finished && Number.isFinite(finished.getTime()) ? time.format(finished) : '',
    ].map(value => String(value ?? ''));
  })];
}

export function buildResultsRows(rows, states, pendingSubscriptionType = '') {
  const bitMode = rows.some(row => 'bitBrowserId' in row);
  const moreLogin = rows.some(row => 'moreLoginSerialNumber' in row);
  const header = ['邮箱', '密码', '订阅类型', 'cpa', '2fa', bitMode ? '比特窗口 ID / 序号' : moreLogin ? 'MoreLogin 序号' : 'AdsPower编号', '任务状态', '失败原因', '截图状态', '结束时间', '2FA状态', 'CPA状态', '发票状态', '卡号'];
  const records = rows.map((row, index) => {
    const state = states[index] || {};
    const screenshotStatus = screenshotStatusText(state);
    // 只导出本次流程读取的 Key，绝不从导入文件伪造；未确认启用时由独立状态列明确标记。
    return [row.email, row.password, state.subscriptionType || (state.executionMode==='additional'?'':pendingSubscriptionType), state.cpaJson || '', state.twoFactorKey || '',
      bitMode ? row.bitBrowserId : moreLogin ? row.moreLoginSerialNumber : row.adsPowerSerialNumber, state.status || '待执行', state.reason || '', screenshotStatus, state.completedAt || '', twoFactorStatusText(state), cpaStatusText(state), invoiceStatusText(state), row.cardNumber];
  });
  // Excel 所有业务字段按文本保存，保留编号前导零、JSON 和换行，不把用户内容当公式。
  return [header, ...records].map(record => record.map(value => String(value ?? '')));
}
