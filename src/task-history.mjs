const historyLabels = {
  'screenshot':'截图',
  'download invoice':'下载发票',
  'open invoice':'打开发票',
  'invoice':'发票',
  'cpa':'授权导出',
  '2fa':'两步验证',
  'transaction history':'交易记录',
  'billing email':'账单邮箱',
  'billing':'账单',
  'security and login':'安全与登录',
  'authenticator app':'验证器应用',
  'settings':'设置',
  'zoom':'缩放',
};
const historyLabelPattern = new RegExp(String.raw`\b(?:${Object.keys(historyLabels).join('|')})\b`, 'gi');

// 旧日志和实时事件共用历史展示文案；保留原事件供状态判断和排查。
function localizeHistoryText(text) {
  return text.replace(historyLabelPattern, label => historyLabels[label.toLowerCase()]);
}

// 历史按批次和原始行号归并；热重启后，缺少终态的旧任务只能标为结果未确认。
export function createTaskHistory(events = []) {
  const batches = new Map();
  function capture(event) {
    if (!event.jobId) return;
    let batch = batches.get(event.jobId);
    if (!batch) {
      batch = {id:event.jobId, started:event.timestamp, title:'任务', rows:new Map(), ended:'', expected:0};
      batches.set(event.jobId, batch);
    }
    // 按批次开始时间筛选，记录最后一条事件所在时间，跨天和中断的批次也能完整导出。
    if (event.timestamp > (batch.lastEvent || '')) batch.lastEvent = event.timestamp;
    function rowFor(index) {
      if (!batch.rows.has(index)) batch.rows.set(index, {index, serial:'', status:'排队中', detail:''});
      return batch.rows.get(index);
    }
    const message = event.message || '';
    if (event.type === 'job_started') {
      batch.started = event.timestamp;
      batch.archived = event.archived === true;
      if (['bit','morelogin'].includes(event.rechargeType)) batch.rechargeType = event.rechargeType;
      if (['renewal','account'].includes(event.taskMode)) batch.taskMode = event.taskMode;
      batch.title = localizeHistoryText(event.historyTitle || message.split('已启动')[0] || '任务');
      batch.expected = Number(message.match(/已启动：\s*(\d+) 条/)?.[1] || 0);
      for (const item of event.historyRows || []) rowFor(item.index).serial = item.serial;
    }
    if (['job_finished','job_failed'].includes(event.type)) {
      batch.ended = event.timestamp;
      batch.failed = event.type === 'job_failed';
    }
    const prefix = /^第 (\d+) 条 \/ (?:(?:AdsPower|比特浏览器|MoreLogin) ([^：]+)|谷歌无痕模式)：/.exec(message);
    const index = event.index ?? (prefix ? Number(prefix[1]) - 1 : undefined);
    if (!Number.isInteger(index) || index < 0) return;
    const row = rowFor(index);
    row.serial ||= event.serialNumber || prefix?.[2] || '';
    for (const key of ['archiveFailed','keyRecorded','authorizationRecorded']) if (event[key]) row[key] = true;
    if (event.subscriptionType) row.subscriptionType = event.subscriptionType;
    for (const key of ['screenshotStatus','invoiceStatus','twoFactorStatus','cpaStatus']) {
      if (event[key]) row[key] = event[key];
    }
    // 扣款确认后，最终事件只补充附加项结果，普通步骤不能覆盖主任务结果。
    if (row.finished && event.type !== 'row_succeeded') return;
    row.detail = localizeHistoryText(message.slice(prefix?.[0].length || 0)) || row.detail;
    row.status = '执行中';
    switch (event.type) {
      case 'row_payment_confirmed':
      case 'row_succeeded': row.status = '已完成'; break;
      case 'row_cancelled': row.status = event.paymentReviewRequired ? '付款待核实' : '已取消'; break;
      case 'row_failed': row.status = '失败'; break;
      case 'additional_finished':
        row.status = event.additionalStatus === 'cancelled' ? '已取消'
          : event.additionalStatus === 'failed' || /未完成|失败/.test(message) ? '失败' : '已完成';
        break;
      default: return;
    }
    row.finished ||= event.timestamp;
  }
  function describe(batch, active, includeRows) {
    const rows = [...batch.rows.values()].sort((a,b) => a.index - b.index)
      .map(row => !active && !row.finished ? {...row,status:'结果未确认'} : row);
    const count = status => rows.filter(row => row.status === status).length;
    const total = Math.max(rows.length, batch.expected);
    const completed = count('已完成'), cancelled = count('已取消'), failed = count('失败');
    const exceptions = count('付款待核实');
    const unknown = active ? 0 : total - completed - cancelled - failed - exceptions;
    const status = active ? '执行中' : batch.failed || failed || exceptions ? '有异常'
      : unknown || (!batch.ended && total === 0) ? '结果未确认' : cancelled ? '含取消' : '已完成';
    return {id:batch.id, started:batch.started, ended:batch.ended, title:batch.title, status, total,
      completed, failed, cancelled, exceptions, unknown, ...(batch.rechargeType ? {rechargeType:batch.rechargeType} : {}),
      ...(batch.taskMode ? {taskMode:batch.taskMode} : {}),
      ...(batch.archived ? {archived:true} : {}), ...(includeRows ? {rows} : {})};
  }
  events.forEach(capture);
  function startedBetween(from, to) {
    const ids = new Set();
    let rows = 0, last = to;
    // 用完整历史索引，不受常用历史数量限制。
    for (const batch of batches.values()) {
      const started = Date.parse(batch.started);
      if (!(started >= from && started <= to)) continue;
      ids.add(batch.id);
      rows += Math.max(batch.rows.size, batch.expected);
      last = Math.max(last, Date.parse(batch.lastEvent) || started);
    }
    return {from,to,ids,rows,last};
  }
  // 常用历史按开始时间取三类合计最近 100 批。原索引和归档保留，历史查询不受此上限影响。
  const ordered = () => [...batches.values()].sort((a,b)=>b.started.localeCompare(a.started) || b.id.localeCompare(a.id));
  function search(active, params) {
    const mode = params.get('mode');
    const number = (key,fallback) => !params.has(key) ? fallback : /^\d{1,15}$/.test(params.get(key)) ? Number(params.get(key)) : NaN;
    const from = number('from',0), to = number('to',Number.MAX_SAFE_INTEGER), offset = number('offset',0);
    if (!['purchase','renewal','check'].includes(mode) || !(from<=to) || !Number.isSafeInteger(offset)) return null;
    const matches = ordered().filter(batch=>{
      const kind = batch.taskMode==='account' || batch.title==='账号检查' ? 'check' : batch.taskMode || 'purchase';
      const time = Date.parse(batch.started);
      return kind===mode && time>=from && time<=to;
    });
    return {total:matches.length,items:matches.slice(offset,offset+100).map(batch=>describe(batch,active.has(batch.id),false))};
  }
  return {capture, startedBetween, search,
    list:active => ordered().slice(0,100)
      .map(batch => describe(batch, active.has(batch.id), false)),
    get:(id,active) => batches.has(id) ? describe(batches.get(id), active.has(id), true) : null};
}
