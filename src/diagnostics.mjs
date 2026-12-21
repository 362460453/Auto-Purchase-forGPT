import {createReadStream} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';

// 同事可以直接分享诊断包。只返回固定枚举和受限的结构化数据，绝不转发日志原文、网页内容或私有结果。
const events = new Map(Object.entries({
  job_started:'批次开始', job_stop_requested:'停止排队', job_finished:'批次结束', job_failed:'批次失败',
  row_started:'开始执行', browser_started:'窗口已启动', step_started:'步骤', login_verification_required:'等待人工核验',
  plans_discovered:'发现套餐', payment_confirmation_required:'等待付款确认', row_payment_confirmed:'确认付款',
  row_stop_requested:'终止本行', row_succeeded:'已完成', row_failed:'失败', row_cancelled:'已取消',
  post_purchase_progress:'附加项更新', additional_started:'独立附加开始', additional_progress:'独立附加更新',
  additional_finished:'独立附加结束',
}));
const steps = [
  [/账号检查，直接打开首页/, '账号检查打开首页'], [/账号检查，等待首页/, '账号检查等待登录状态'],
  [/填卡前核对/, '核对登录邮箱'], [/登录邮箱已与本行匹配/, '账号匹配通过'], [/提交前复核/, '复核银行卡'],
  [/已直达账单页/, '直达成功'], [/未能直达/, '切换菜单导航'], [/直接打开账单页/, '直达账单'],
  [/邮箱尚未加载/, '等待账单邮箱'], [/邮箱被遮挡/, '邮箱未完整入镜'], [/套餐信息被遮挡/, '套餐未完整入镜'],
  [/账单内容尚未加载/, '等待账单内容'], [/正在保存截图/, '保存截图'], [/截图已保存/, '截图完成'], [/截图失败/, '截图异常'],
  [/缩放|缩小到/, '调整账单缩放'], [/弹窗|遮罩|提示框|空白处|记忆提示/, '处理弹窗'],
  [/头像|账号菜单/, '打开账号菜单'], [/点击 Settings|进入设置|点击设置/i, '打开设置'],
  [/核对账单邮箱和最上方/, '检查待付账单'], [/点击待付账单/, '进入续费付款页'], [/逐字段填写本行银行卡/, '填写续费银行卡'],
  [/重新核对卡号/, '复核续费银行卡'], [/提交一次付款/, '等待续费结果'], [/发票|invoice/i, '发票'], [/交易|transaction history/i, '查询交易'], [/待付账单|续费/, '续费账单'],
  [/打开账单|Billing/i, '打开账单'], [/2FA|验证器|两步验证/i, '两步验证'], [/CPA|授权|Codex/i, '授权导出'],
  [/标签/, '定位浏览器标签'], [/启动.*浏览器|启动 (?:AdsPower|MoreLogin)/, '启动窗口'], [/登录|验证码/, '检查登录'],
  [/补点升级/, '补点升级入口'], [/定位到左下角/, '定位账号旁升级入口'], [/定位到右上角/, '定位右上升级入口'],
  [/定位到首页优惠/, '定位优惠入口'], [/套餐页已加载/, '套餐页就绪'], [/已点击首页入口/, '等待套餐页'],
  [/升级入口|Upgrade|Free offer|Claim offer/i, '识别升级入口'], [/首页/, '加载首页'],
  [/Personal|个人套餐/i, '确认个人套餐'], [/See (all|plan)|完整.*卡片/i, '展开套餐'],
  [/已确认 Pro/, '档位已确认'], [/选档|配置页|规格按钮/, '选择档位'], [/购买按钮|进入购买页面/, '进入结账'],
  [/支付页|结账页/, '等待结账页'], [/识别 Pro/, '识别套餐'],
  [/支付处理中/, '支付处理中'], [/点击结账|点击 Subscribe/, '已点击订阅'], [/确认支付成功/, '付款已确认'],
  [/支付成功|附加任务/, '处理附加任务'], [/Due today|等待结账/i, '核对应付金额'],
  [/卡号输入被/, '恢复卡号输入'], [/最终校验通过/, '银行卡校验通过'], [/最终校验/, '校验银行卡'],
  [/输入有效期/, '填写有效期'], [/输入 CVV/, '填写安全码'], [/输入银行卡号/, '填写卡号'], [/Card|银行卡/i, '等待银行卡表单'],
  [/输入被打断|选择被打断/, '恢复地址输入'], [/账单国家/, '确认国家'], [/等待 City/, '等待地址字段'],
  [/City/i, '填写城市'], [/State/i, '选择州'], [/ZIP/i, '填写邮编'], [/姓名|Address line/i, '填写姓名与街道'],
  [/账单地址/, '核对账单地址'], [/截图/, '截图'],
];
const reasons = [
  [/登录会话已失效/, '会话失效'], [/需要重新登录/, '需要重新登录'], [/需要人工验证/, '需要人工验证'],
  [/邮箱与本行导入邮箱不一致/, '账号不符'], [/未能核对登录邮箱|暂未读到唯一/, '账号未核实'],
  [/银行卡资料格式异常/, '卡资料格式异常'], [/银行卡资料与本行不一致/, '卡资料未通过复核'], [/多个同类支付表单|表单已更换|结账页已更换/, '支付表单归属异常'],
  [/拒付|declin|余额不足/i, '拒付'], [/Due today.*不符|金额不一致/i, '金额不符'],
  [/未登录|未找到账号|account_deactivated/, '登录失效'], [/被遮挡|未完整入镜/, '截图内容不完整'],
  [/超过 10 分钟|超时|timeout/i, '超时'], [/网络|ERR_CONNECTION|fetch failed/i, '网络异常'],
  [/CDP|连接已关闭|窗口.*失败/, '浏览器连接异常'], [/用户终止|已终止/, '已终止'], [/未完成项|附加任务中断/, '附加未完成'],
  [/没有待付账单/, '无待付账单'], [/失败|异常/, '其他异常'],
];
const statuses = new Map(Object.entries({completed:'已完成',failed:'失败',pending:'等待中',skipped:'未选择',cancelled:'已取消',already_enabled:'原已开启'}));
const fields = {screenshotStatus:'截图',invoiceStatus:'发票',cpaStatus:'授权导出',twoFactorStatus:'两步验证',additionalStatus:'附加任务'};
const jobPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const validIndex = index => Number.isInteger(index) && index >= 0 && index < 100;
const serial = value => /^\d{1,10}$/.test(String(value)) ? String(value) : undefined;
const classify = (rules, message) => rules.find(([pattern]) => pattern.test(message))?.[1];
const line = value => JSON.stringify(value) + '\n';

// 浏览器按本机时区把起止分钟换成毫秒，结束分钟包含到最后一毫秒。
export function parseDiagnosticRange(query) {
  const params = new URLSearchParams(query);
  const raw = ['from','to'].map(key => params.get(key));
  if (params.size !== 2 || !raw.every(value => /^\d{1,15}$/.test(value))) return null;
  const [from,to] = raw.map(Number);
  if (from > to || to > 253402300799999) return null;
  return {from,to};
}

function diagnosticEvent(event, times, filter) {
  const message = typeof event.message === 'string' ? event.message : '';
  const prefix = /^第 (\d+) 条 \/ (?:(?:AdsPower|MoreLogin) (\d+)|比特浏览器 [^：]+|谷歌无痕模式)：/.exec(message);
  const index = event.index ?? (prefix ? Number(prefix[1])-1 : undefined);
  const batch = typeof event.jobId === 'string' && jobPattern.test(event.jobId) ? event.jobId : undefined;
  if (filter.job && batch !== filter.job) return;
  const time = Date.parse(event.timestamp);
  if (filter.range) {
    const {ids,from,to} = filter.range;
    // 只保留选中批次的事件。旧版停止排队事件没有批次号，只按事件时间筛选。
    if (batch ? !ids.has(batch) : !(time >= from && time <= to)) return;
  }
  if (filter.index !== undefined && index !== filter.index && !['job_started','job_finished','job_failed','job_stop_requested'].includes(event.type)) return;
  const entry = {时间:Number.isFinite(time) ? new Date(time).toISOString() : undefined, 批次:batch,
    事件:events.get(event.type) || '其他事件', 行号:validIndex(index) ? index+1 : undefined,
    浏览器:event.rechargeType === 'bit' ? '比特' : event.rechargeType === 'morelogin' ? 'MoreLogin' : /谷歌无痕/.test(message) ? '无痕' : '指纹浏览器',
    编号:serial(event.serialNumber ?? prefix?.[2]), 待核实:event.paymentReviewRequired === true || undefined};
  if (event.type === 'job_started') {
    const title = typeof event.historyTitle === 'string' ? event.historyTitle : '';
    entry.任务 = title === '账号检查' ? '账号检查' : event.taskMode === 'renewal' ? '续费' : /充值/.test(title+message) ? '充值' : /附加|截图|发票|CPA|2FA/.test(title+message) ? '独立附加' : '未知';
    entry.并发 = Number(message.match(/并发\s*(10|[1-9])\b/)?.[1]) || undefined;
    entry.选项 = ['截图','发票','CPA','2FA'].filter(name => title.includes(name)).map(name => ({CPA:'授权导出','2FA':'两步验证'}[name] || name));
    entry.流程版本 = event.flowVersion === 1 ? 1 : undefined;
    if (Array.isArray(event.historyRows)) entry.任务行 = event.historyRows.filter(row => validIndex(row?.index)
      && (filter.index === undefined || filter.index === row.index)).map(row => ({行号:row.index+1,编号:serial(row.serial)}));
  }
  if (event.type === 'step_started') {
    entry.步骤 = classify(steps, message) || '其他步骤';
    if (entry.步骤 === '调整账单缩放') entry.缩放百分比 = Number(message.match(/\b(50|67|70|75|80|90|100|110|125|150|175|200)%/)?.[1]) || undefined;
  }
  entry.原因 = classify(reasons, message);
  if (event.type === 'row_failed' || event.type === 'row_cancelled') entry.所在步骤 = classify(steps,message);
  if (event.type === 'additional_finished' && !event.additionalStatus) {
    entry.附加任务 = /失败|未完成/.test(message) ? '失败' : /已完成/.test(message) ? '已完成' : undefined;
  }
  entry.档位 = String(event.subscriptionType || '').match(/\$(100|200|500)\b/)?.[1];
  for (const [field,label] of Object.entries(fields)) if (statuses.has(event[field])) entry[label] = statuses.get(event[field]);
  if (batch && validIndex(index) && Number.isFinite(time)) {
    const key = batch + ':' + index;
    const current = times.get(key) || {start:time,last:time};
    entry.本行耗时毫秒 = Math.max(0,time-current.start);
    entry.距上条毫秒 = Math.max(0,time-current.last);
    if (['row_succeeded','row_failed','row_cancelled','additional_finished'].includes(event.type)) times.delete(key);
    else times.set(key,{start:current.start,last:time});
  }
  return entry;
}

// 逐日逐行读取，绕开页面最近 1000 条限制。损坏的行只计数，不拷贝原文。
export async function* diagnosticLines(directory, filter = {}) {
  const files = (await readdir(directory)).filter(name => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort();
  const {range} = filter;
  const iso = ms => new Date(ms).toISOString();
  const firstDay = range && iso(range.from).slice(0,10);
  const lastDay = range && iso(range.last).slice(0,10);
  const times = new Map();
  let count = 0, invalid = 0;
  yield line({格式版本:1,导出时间:new Date().toISOString(),系统:process.platform,运行时:process.version,范围:range?'按批次开始时间':filter.index !== undefined?'单行':filter.job?'批次':'全部',
    ...(range && {开始时间:iso(range.from),结束时间:iso(range.to),批次数:range.ids.size,任务行数:range.rows})});
  for (const name of files) {
    // 日志文件按世界时分日，不能直接用用户选择的本地日期作为文件名。
    const day = name.slice(7,17);
    if (range && (day < firstDay || day > lastDay)) continue;
    const stream = createReadStream(join(directory,name), {encoding:'utf8'});
    const lines = createInterface({input:stream,crlfDelay:Infinity});
    try {
      for await (const raw of lines) {
        if (!raw.trim()) continue;
        let event;
        try { event = JSON.parse(raw); } catch { invalid++; continue; }
        if (!event || typeof event.type !== 'string') { invalid++; continue; }
        const entry = diagnosticEvent(event,times,filter);
        if (entry) { count++; yield line(entry); }
      }
    } finally { lines.close(); stream.destroy(); }
  }
  yield line({事件总数:count,跳过损坏行:invalid});
}

function localMinute(ms) {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset()*60000).toISOString().slice(0,16).replace(/[-:]/g,'').replace('T','-');
}

export async function downloadDiagnostics(response, directory, {job,index,range} = {}) {
  const stamp = new Date().toISOString().slice(0,19).replace(/[-:]/g,'');
  const scope = range ? localMinute(range.from)+'_'+localMinute(range.to) : job ? job.slice(0,8) + (index === undefined ? '' : '-'+(index+1)) : 'all';
  const filename = '任务诊断-' + scope + '-' + stamp + '.jsonl.gz';
  response.writeHead(200, {'Content-Type':'application/gzip','Cache-Control':'no-store',
    'Content-Disposition':"attachment; filename=\"diagnostics-"+scope+"-"+stamp+".jsonl.gz\"; filename*=UTF-8''"+encodeURIComponent(filename)});
  await pipeline(diagnosticLines(directory,{job,index,range}),createGzip(),response);
}
