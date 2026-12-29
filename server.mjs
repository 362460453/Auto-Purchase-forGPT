import {downloadDiagnostics, parseDiagnosticRange} from './src/diagnostics.mjs';
import http from 'node:http';
import {createTaskHistory} from './src/task-history.mjs';
import {appendFile, mkdir, readFile, readdir} from 'node:fs/promises';
import {extname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {handleAccount,handleAccountLookup} from './src/automation/account.mjs';
import {accountBrowser, runUpgradeJob, runAdditionalJob, runAdditionalBatch, runRenewalBatch} from './src/automation/gpt-upgrade.mjs';
import {moreLoginConnection, validMoreLoginSerial} from './src/automation/morelogin.mjs';
import {resolveBitBrowserWindowIds} from './src/automation/bitbrowser.mjs';
import {resolveProSelection} from './src/automation/pro-plans.mjs';
import {resolveAdditionalOptions} from './src/automation/post-purchase.mjs';
import {createPaidProfiles} from './src/paid-profiles.mjs';
import {createJobResults} from './src/job-results.mjs';
import {invoiceDirectory} from './src/automation/invoice.mjs';
import {screenshotDirectory, isTemporaryScreenshotName, clearTemporaryScreenshots} from './src/temp-screenshots.mjs';

const projectDirectory = fileURLToPath(new URL('.', import.meta.url));
const root = join(projectDirectory, 'public');
const logDirectory = join(projectDirectory, 'data', 'logs');
const port = Number(process.env.PORT || 4173);
const clients = new Set();
const types = {'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8'};
const send = (response, status, body) => {
  if (response.headersSent) return;
  response.writeHead(status, {'Content-Type':'application/json; charset=utf-8'});
  response.end(JSON.stringify(body));
};
const sendText = (response, status, body, headers = {}) => {
  if (response.headersSent) return;
  response.writeHead(status, headers);
  response.end(body);
};
const parseBody = async (request) => { let text = ''; for await (const chunk of request) text += chunk; return JSON.parse(text || '{}'); };

function publicFilePath(urlPath) {
  const pathname = decodeURIComponent(String(urlPath || '/').split('?')[0]);
  const relativeName = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!relativeName || relativeName.includes('\0') || relativeName.split(/[\\/]/).includes('..')) return null;
  const filePath = resolve(root, relativeName);
  const rel = relative(root, filePath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return filePath;
}

function logFileName(timestamp) {
  return `events-${timestamp.slice(0, 10)}.jsonl`;
}

function persistedEvent(payload) {
  const event = {
    timestamp: payload.timestamp,
    type: payload.type,
    jobId: payload.jobId,
    index: Number.isInteger(payload.index) ? payload.index : undefined,
    message: payload.message,
    ...(['bit','morelogin'].includes(payload.rechargeType) ? {rechargeType:payload.rechargeType} : {}),
    ...(['renewal','account'].includes(payload.taskMode) ? {taskMode:payload.taskMode} : {}),
  };
  if (payload.type === 'row_payment_confirmed' || payload.paymentReviewRequired) {
    event.serialNumber = payload.serialNumber; event.subscriptionType = payload.subscriptionType;
    if (payload.paymentReviewRequired) event.paymentReviewRequired = true;
  }
  if (payload.type === 'job_started') {
    event.flowVersion = 1;
    event.archived = true;
    event.historyRows = payload.historyRows;
    event.historyTitle = payload.historyTitle;
  }
  // 附加项结果只保留状态，不能把截图地址、发票内容、授权或密钥写入日志。
  for (const field of ['screenshotStatus','invoiceStatus','cpaStatus','twoFactorStatus']) {
    if (['completed','failed','pending','skipped','already_enabled'].includes(payload[field])) event[field] = payload[field];
  }
  if (payload.archiveFailed) event.archiveFailed = true;
  // 仅记录曾成功写入的标记，文件丢失时须告警，不能把缺失的密钥当成从未取得。
  if (payload.twoFactorKeyArchived) event.keyRecorded = true;
  if (payload.cpaJsonAvailable && !payload.archiveFailed) event.authorizationRecorded = true;
  if (payload.type === 'row_started') event.subscriptionType = payload.subscriptionType;
  if (payload.type === 'additional_finished') event.additionalStatus = payload.additionalStatus;
  if (Array.isArray(payload.plans)) event.plans = payload.plans.map((plan) => ({title: plan.title}));
  return event;
}

async function appendEventLog(payload) {
  await mkdir(logDirectory, {recursive:true});
  await appendFile(join(logDirectory, logFileName(payload.timestamp)), `${JSON.stringify(persistedEvent(payload))}\n`, 'utf8');
}

async function recentEventLogs(limit = 1000) {
  await mkdir(logDirectory, {recursive:true});
  const events = [];
  for (const name of (await readdir(logDirectory)).filter((item) => item.endsWith('.jsonl')).sort()) {
    const content = await readFile(join(logDirectory, name), 'utf8');
    for (const line of content.split('\n').filter(Boolean)) {
      try {
        const event = JSON.parse(line);
        events.push(event);
      } catch {
        // 单行日志损坏不影响其余任务日志读取。
      }
    }
  }
  return limit ? events.slice(-limit) : events;
}

const jobs = new Map();
const privateResults = createJobResults(join(projectDirectory,'data'));
// 保留历史查询所用的付款记录，任务提交只检查当前批次资料和窗口占用。
const savedEvents = await recentEventLogs(0);
const paidProfiles = createPaidProfiles(savedEvents);
const history = createTaskHistory(savedEvents);
savedEvents.length = 0;
const busyProfiles = new Set();

let pendingLogs = Promise.resolve();
const publish = (payload) => {
  const event = privateResults.capture({timestamp:new Date().toISOString(), ...payload});
  if (event.archiveFailed) event.message = (event.message || '') + '；历史保存异常，请保留本页并立即导出结果';
  history.capture(persistedEvent(event));
  // 只在结果节点刷新可读记录，结束通知发出时批次尚未从执行池移除。
  const ended = ['job_finished','job_failed'].includes(event.type);
  if (ended || ['job_started','row_payment_confirmed','row_succeeded','row_failed','row_cancelled',
    'additional_progress','additional_finished','post_purchase_progress'].includes(event.type)) {
    try { privateResults.saveSummary(history.get(event.jobId,ended ? new Set() : jobs)); }
    catch {
      event.summaryFailed = true;
      event.message = (event.message || '') + '；可读任务记录写入失败，请检查磁盘空间';
    }
  }
  paidProfiles.capture(event);
  for (const client of [...clients]) {
    try { client.write(`data: ${JSON.stringify(event)}\n\n`); }
    catch { clients.delete(client); }
  }
  // 日志只保存流程状态和失败原因，不落盘 CSV、API-Key、完整卡资料或地址内容。
  pendingLogs = pendingLogs.then(() => appendEventLog(event)).catch((error) => console.error(`写入任务日志失败：${error.message}`));
  // 初次读到密钥的回调位于验证码提交之前。写盘失败只中止该附加项，当前页面仍能导出。
  if (event.twoFactorKeyArchived === false && event.twoFactorStatus === 'pending' && ['additional_progress','post_purchase_progress'].includes(event.type)) throw Error('密钥未存入历史');
};

function beginJob(busyKeys, labels, request, rows, options) {
  if (busyKeys.some(key => busyProfiles.has(key))) throw new Error('该 Profile 正在执行任务，请等待结束');
  const jobId = crypto.randomUUID();
  const resultToken = privateResults.create(jobId,{credential:request.headers['x-history-key'],rows,options});
  const job = {stopped:false, rowControls:new Map(), taskMode:labels.taskMode};
  jobs.set(jobId,job);
  busyKeys.forEach(key=>busyProfiles.add(key));
  const onEvent = payload => publish({jobId,...labels,...payload});
  return {
    jobId,resultToken,onEvent,shouldStop:()=>job.stopped,
    registerRowControl(index,stop) {
      job.rowControls.set(index,stop);
      return ()=>{if(job.rowControls.get(index)===stop)job.rowControls.delete(index);};
    },
    track(work) {
      work.then(results=>onEvent({type:'job_finished',results}))
        .catch(()=>onEvent({type:'job_failed',message:'任务执行异常，请检查当前附加结果及浏览器状态'}))
        .finally(()=>{jobs.delete(jobId);busyKeys.forEach(key=>busyProfiles.delete(key));});
    },
  };
}

http.createServer(async (request, response) => {
  try {
    await handleRequest(request, response);
  } catch (error) {
    if (response.headersSent || response.destroyed) { response.destroy(); return; }
    console.error(`请求处理失败：${error.message}`);
    sendText(response, 500, 'Internal Server Error');
  }
}).listen(port, '127.0.0.1', () => console.log(`GPT upgrade console: http://127.0.0.1:${port}`));

async function handleRequest(request, response) {
  if (request.method === 'POST' && request.url === '/api/accounts/lookup') {
    return handleAccountLookup({request,response,parseBody,send});
  }
  if (request.method === 'POST' && request.url === '/api/accounts/open') {
    return handleAccount({request,response,parseBody,send,busyProfiles,
      browser:accountBrowser});
  }
  const resultMatch = request.url.match(/^\/api\/jobs\/([a-zA-Z0-9-]+)\/results$/);
  if (request.method === 'GET' && resultMatch) {
    const result = privateResults.read(resultMatch[1], String(request.headers.authorization || '').replace(/^Bearer /, ''));
    response.setHeader('Cache-Control', 'no-store');
    send(response, result ? 200 : 403, result || {error:'无权读取本批任务结果'});
    return;
  }
  const invoiceMatch=request.url.match(/^\/api\/jobs\/([a-zA-Z0-9-]+)\/invoices\/(\d+)$/);
  if(request.method==='GET'&&invoiceMatch){
    const result=privateResults.read(invoiceMatch[1],String(request.headers.authorization||'').replace(/^Bearer /,''));
    response.setHeader('Cache-Control','no-store');
    if(!result){send(response,403,{error:'无权读取本批发票'});return;}
    const file=result.find(row=>row.index===Number(invoiceMatch[2]))?.invoiceFileName;
    if(!/^invoice-[0-9a-f-]{36}\.pdf$/.test(file||'')){send(response,404,{error:'本行尚无已下载发票'});return;}
    try{sendText(response,200,await readFile(join(invoiceDirectory,file)),{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="invoice.pdf"','Cache-Control':'no-store'});}
    catch{send(response,404,{error:'发票文件不存在，请单独重新下载'});}
    return;
  }
  if (request.url === '/api/events') {
    response.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache',Connection:'keep-alive'});
    clients.add(response);
    request.on('close', () => clients.delete(response));
    return;
  }
  const timedDiagnostics = /^\/api\/diagnostics\/(preview|range)(?:\?(.*))?$/.exec(request.url);
  if (request.method === 'GET' && timedDiagnostics) {
    response.setHeader('Cache-Control','no-store');
    const times = parseDiagnosticRange(timedDiagnostics[2]);
    if (!times) { send(response,400,{error:'请选择有效的起止时间'}); return; }
    const range = history.startedBetween(times.from,times.to);
    if (timedDiagnostics[1] === 'preview') {
      send(response,200,{batches:range.ids.size,rows:range.rows}); return;
    }
    if (!range.ids.size) { send(response,404,{error:'所选时间段没有开始的任务批次'}); return; }
    await pendingLogs;
    await downloadDiagnostics(response, logDirectory, {range});
    return;
  }
  const diagnostics = /^\/api\/diagnostics(?:\/([a-f0-9-]{36})(?:\/(\d{1,2}))?)?$/.exec(request.url);
  if (request.method === 'GET' && diagnostics) {
    const [,job,rawIndex] = diagnostics;
    const index = rawIndex === undefined ? undefined : Number(rawIndex);
    if (job) {
      const batch = history.get(job, jobs);
      if (!batch || (index !== undefined && !batch.rows.some(row => row.index === index))) {
        send(response,404,{error:'找不到该任务记录'}); return;
      }
    }
    // 确保点击导出之前已经推送给前端的事件也包含在文件中。
    await pendingLogs;
    await downloadDiagnostics(response, logDirectory, {job,index});
    return;
  }
  const archivePath = /^\/api\/history\/([a-f0-9-]{36})\/(archive|export|image|invoice)(?:\/(\d{1,2}))?$/.exec(request.url);
  if (request.method === 'GET' && archivePath) {
    response.setHeader('Cache-Control','no-store');
    const [,id,action,raw] = archivePath;
    const index = raw === undefined ? undefined : Number(raw);
    const file = action === 'image' || action === 'invoice';
    try {
      const result = privateResults.history(id,request.headers['x-history-key'],action,index);
      if (file) sendText(response,200,result,{'Content-Type':action==='image'?'image/png':'application/pdf','X-Content-Type-Options':'nosniff'});
      else send(response,200,result);
    } catch {
      send(response,file?404:403,{error:file?'附件不可用':'无法打开加密历史，请使用发起任务的浏览器和原地址'});
    }
    return;
  }
  if (request.method === 'GET' && request.url.startsWith('/api/history-search?')) {
    response.setHeader('Cache-Control','no-store');
    const result = history.search(jobs,new URLSearchParams(request.url.slice('/api/history-search?'.length)));
    send(response,result ? 200 : 400,result || {error:'任务类型或时间范围无效'});
    return;
  }
  const historyPath = /^\/api\/history(?:\/([a-zA-Z0-9-]+))?$/.exec(request.url);
  if (request.method === 'GET' && historyPath) {
    response.setHeader('Cache-Control', 'no-store');
    const result = historyPath[1] ? history.get(historyPath[1], jobs) : history.list(jobs);
    send(response, result ? 200 : 404, result || {error:'批次不存在'});
    return;
  }
  if (request.method === 'GET' && request.url === '/api/logs') {
    try { send(response, 200, await recentEventLogs()); } catch (error) { send(response, 500, {error:error.message}); }
    return;
  }
  if (request.method === 'GET' && request.url === '/api/paid-profiles') {
    response.setHeader('Cache-Control', 'no-store');
    send(response, 200, paidProfiles.list());
    return;
  }
  if (request.method === 'POST' && request.url === '/api/renewals') {
    try {
      const {rows:inputRows, options, concurrency=1, apiBase, apiKey, rechargeType='ads'} = await parseBody(request);
      if (!['ads','morelogin'].includes(rechargeType)) throw new Error('续费请选择 AdsPower 或 MoreLogin');
      const moreLogin = rechargeType === 'morelogin';
      const field = moreLogin ? 'moreLoginSerialNumber' : 'adsPowerSerialNumber';
      const connection = moreLogin ? moreLoginConnection({apiBase,apiKey})
        : {apiBase:apiBase||process.env.ADSPOWER_API_BASE,apiKey:apiKey||process.env.ADSPOWER_API_KEY};
      if (!Array.isArray(inputRows) || !inputRows.length || inputRows.length>100) throw new Error('请导入 1–100 条续费任务');
      if (!Array.isArray(options) || !options.length || options.some(option=>!['renewal','screenshot','invoice'].includes(option))) {
        throw new Error('请选择续费、截图或下载发票');
      }
      if (!Number.isInteger(concurrency) || concurrency<1 || concurrency>10) throw new Error('并发数须为 1–10 的整数');
      const renewal = options.includes('renewal');
      const additionalOptions = resolveAdditionalOptions(options.filter(option=>option!=='renewal'));
      const rows = inputRows.map((source,index)=>{
        const row = {[field]:String(source?.[field] ?? source?.browserSerialNumber ?? '').trim(),email:String(source?.email??'').trim(),__uiIndex:source?.__uiIndex ?? index};
        const validSerial = moreLogin ? validMoreLoginSerial(row[field]) : /^\d+$/.test(row[field]);
        if (!validSerial || !/^[^\s@]+@[^\s@]+$/.test(row.email)) {
          throw new Error(`第 ${index+1} 条任务的 ${moreLogin ? 'MoreLogin 序号' : 'AdsPower 编号'}或邮箱不正确`);
        }
        if (renewal) for (const field of ['cardNumber','expires_at','cvv']) row[field]=String(source[field]??'');
        return row;
      });
      const indexes = rows.map(row => row.__uiIndex);
      if (indexes.some(index => !Number.isInteger(index) || index < 0 || index >= 100) || new Set(indexes).size !== indexes.length) {
        throw new Error('任务行号无效或重复');
      }
      const keys = rows.map(row=>`${rechargeType}:${row[field]}`);
      if (new Set(keys).size !== keys.length) throw new Error(`同一批次不能重复使用同一个 ${moreLogin ? 'MoreLogin 序号' : 'AdsPower 编号'}`);
      const batch = beginJob(keys,{taskMode:'renewal',...(moreLogin ? {rechargeType} : {})},request,rows,options);
      const historyRows = rows.map(row => ({index:row.__uiIndex, serial:row[field]}));
      batch.onEvent({type:'job_started',historyRows,historyTitle:'续费任务',message:`续费任务已启动：${rows.length} 条，并发 ${concurrency}`});
      batch.track(runRenewalBatch({rows,renewal,additionalOptions,concurrency,rechargeType,...batch,...connection}));
      send(response,202,{jobId:batch.jobId,resultToken:batch.resultToken});
    } catch (error) { send(response,400,{error:error.message}); }
    return;
  }
  if (request.method === 'POST' && ['/api/jobs', '/api/jobs/additional'].includes(request.url)) {
    try {
      const input = await parseBody(request);
      if (input.verificationPassword !== undefined && (typeof input.verificationPassword !== 'string' || input.verificationPassword.length > 1024)) {
        throw new Error('验证密码格式无效');
      }
      const additional = request.url.endsWith('/additional');
      const rechargeType = input.rechargeType ?? 'ads';
      if (!['ads', 'bit', 'morelogin', 'google-incognito'].includes(rechargeType)) throw new Error('请选择支持的浏览器');
      const bitMode = rechargeType === 'bit';
      const moreLogin = rechargeType === 'morelogin';
      const profileField = bitMode ? 'bitBrowserId' : moreLogin ? 'moreLoginSerialNumber' : 'adsPowerSerialNumber';
      const browserEvent = bitMode || moreLogin ? {rechargeType} : {};
      if(input.purchase!==undefined&&typeof input.purchase!=='boolean')throw new Error('充值选项必须是布尔值');
      const purchase=!additional&&input.purchase!==false;
      if (!purchase && rechargeType === 'google-incognito') throw new Error('仅指纹浏览器支持独立附加任务');
      const taskRows = additional ? [input.row] : input.rows;
      if (!Array.isArray(taskRows) || !taskRows.length || taskRows.some(row => !row || typeof row !== 'object')) throw new Error('请先导入 CSV');
      if (taskRows.length > 100) throw new Error('单次最多支持 100 条记录');
      // 可选邮箱读取凭据只在当前行传递；格式错误不能回显字符串中的 OAuth 秘密。
      if (taskRows.some(row => row.mailAccess !== undefined && (typeof row.mailAccess !== 'string' || row.mailAccess.length > 16384))) {
        throw new Error('mailAccess 必须是长度不超过 16384 的字符串');
      }
      // 指纹浏览器任务不接收密码，登录失效时改为等待人工处理。
      if (!additional && rechargeType !== 'google-incognito') {
        input.rows = taskRows.map(({password: _ignored, ...row}) => row);
      }
      if (additional) {
        if (!['screenshot', 'invoice', 'cpa', '2fa'].includes(input.option)) throw new Error('请选择一个附加功能');
        if (!Number.isInteger(input.row.__uiIndex) || input.row.__uiIndex < 0 || input.row.__uiIndex >= 100) throw new Error('任务行号无效');
      } else {
        const indexes = taskRows.map((row, index) => row.__uiIndex ?? index);
        if (indexes.some(index => !Number.isInteger(index) || index < 0 || index >= 100) || new Set(indexes).size !== indexes.length) {
          throw new Error('任务行号无效或重复');
        }
        if(purchase)resolveProSelection(input);
        input.additionalOptions = resolveAdditionalOptions(input.additionalOptions, rechargeType, !purchase);
        if(rechargeType!=='google-incognito'&&!input.additionalOptions.includes('2fa')){
          input.rows=input.rows.map(({mailAccess:_ignored,...row})=>row);
        }
      }
      const options=additional?[input.option]:input.additionalOptions;
      // 旧页面也不能再把账号操作排在扣款或账单任务之后。
      if (options.some(key=>key==='cpa'||key==='2fa')) {
        if (purchase || options.some(key=>key!=='cpa'&&key!=='2fa')) throw Error('CPA 和 2FA 已迁至账号页，请单独执行');
        browserEvent.taskMode = 'account';
      }
      if(!purchase){
        if(!options.length)throw new Error('请至少选择充值或一个附加功能');
        if(options.includes('cpa')&&taskRows.some(row=>!row.email))throw new Error('CPA 需要当前行邮箱');
        if(!additional)input.rows=taskRows.map((row,index)=>({[profileField]:row[profileField],email:row.email,__uiIndex:row.__uiIndex??index,
          ...(options.includes('2fa')&&row.mailAccess?{mailAccess:row.mailAccess}:{})}));
      }
      const references = rechargeType !== 'google-incognito' ? taskRows.map(row => String(row[profileField] ?? row.browserSerialNumber ?? '').trim()) : [];
      if (bitMode && references.some(id => id && !/^[A-Za-z0-9_-]+$/.test(id))) throw new Error('比特浏览器窗口 ID 或序号格式无效，请核对 bitBrowserId 列');
      if (moreLogin && references.some(reference => !validMoreLoginSerial(reference))) throw new Error('请填写 MoreLogin 列表中的数字序号');
      if (!bitMode && !moreLogin && references.some(reference => !reference)) throw new Error('AdsPower 编号不能为空');
      const {apiBase,apiKey} = moreLogin ? moreLoginConnection(input) : {
        apiBase:input.apiBase || (bitMode ? process.env.BITBROWSER_API_BASE : process.env.ADSPOWER_API_BASE),
        apiKey:input.apiKey || (bitMode ? process.env.BITBROWSER_API_KEY : process.env.ADSPOWER_API_KEY),
      };
      const serials = bitMode ? await resolveBitBrowserWindowIds(references, {apiBase, apiKey}, taskRows.map(row => row.email)) : references;
      if (bitMode || moreLogin || taskRows.some(row=>row.browserSerialNumber !== undefined)) {
        // 序号、账号邮箱或完整 ID 可能指向同一个窗口，启停和互斥统一使用解析后的 ID。
        if (additional) input.row = {...input.row, [profileField]:serials[0]};
        else input.rows = input.rows.map((row, index) => ({...row, [profileField]:serials[index]}));
      }
      if (new Set(serials).size !== serials.length) throw new Error('同一批次不能重复使用同一个 Profile');
      // 同一个浏览器窗口同一时间只允许一个批次使用。
      const busyKeys = serials.map(serial => `${rechargeType}:${serial}`);
      // 独立账号检查不接收充值页的停止排队指令。
      if (!purchase && !additional && input.additionalOptions.includes('accountCheck')) browserEvent.taskMode = 'accountCheck';
      const batch = beginJob(busyKeys,browserEvent,request,taskRows,additional ? [input.option] : input.additionalOptions);
      const {jobId,resultToken} = batch;
      const common = {...batch, rechargeType, apiBase, apiKey,
        // 验证密码仅留在本批运行上下文，不加入任务结果、广播或磁盘日志。
        verificationPassword: (additional ? input.option === '2fa' : input.additionalOptions.includes('2fa')) ? input.verificationPassword || '' : ''};
      const optionNames = {accountCheck:'账号检查',screenshot:'截图',invoice:'发票',cpa:'CPA','2fa':'2FA'};
      const historyTitle = [...(purchase ? ['充值'] : []), ...(additional ? [input.option] : input.additionalOptions).map(key => optionNames[key])].join('、');
      // 批次清单只记录原行号和 Profile，便于还原尚未开始的账号。
      const historyRows = taskRows.map((row,index) => ({index:row.__uiIndex ?? index,serial:references[index] || serials[index] || ''}));
      publish({type:'job_started',jobId,...browserEvent,purchase,historyTitle,historyRows,message:additional ? '独立附加任务已启动' : `${purchase?'充值任务':historyTitle==='账号检查'?'账号检查':'附加任务'}已启动：${taskRows.length} 条，并发 ${input.concurrency || 1}`});
      // 独立入口只传账号与 Profile，根本不进入购买服务，也不传银行卡或账单地址。
      const work = additional
        ? runAdditionalJob({...common, option:input.option, row:{[profileField]:input.row[profileField],
          email:input.row.email, __uiIndex:input.row.__uiIndex,
          ...(input.option==='2fa'&&input.row.mailAccess?{mailAccess:input.row.mailAccess}:{})}})
        : purchase ? runUpgradeJob({...input,...common})
        : runAdditionalBatch({...common,rows:input.rows,additionalOptions:input.additionalOptions,concurrency:input.concurrency});
      batch.track(work);
      send(response, 202, {jobId, resultToken});
    } catch (error) { send(response, 400, {error:error.message}); }
    return;
  }
  const stopRowMatch = request.url.match(/^\/api\/jobs\/([a-zA-Z0-9-]+)\/rows\/(\d+)\/stop$/);
  if (request.method === 'POST' && stopRowMatch) {
    const [, jobId, rawIndex] = stopRowMatch;
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0 || index >= 100) { send(response, 400, {error:'任务行号无效'}); return; }
    const job = jobs.get(jobId);
    if (!job) { send(response, 404, {error:'该批任务已结束'}); return; }
    const token = String(request.headers.authorization || '').replace(/^Bearer /, '');
    if (!privateResults.read(jobId, token)) { send(response, 403, {error:'无权终止本批任务'}); return; }
    // 只查当前批次的原 UI 行号；取消不会修改停止排队标记，也不会中止其他并发 Profile。
    const stop = job.rowControls.get(index);
    if (!stop) { send(response, 409, {error:'该行尚未执行或已经结束'}); return; }
    send(response, 202, {accepted:stop()});
    return;
  }
  if (request.method === 'POST' && request.url === '/api/jobs/stop') {
    // 只停止领取排队任务，已经在跑的条目继续跑完，不强制关闭其他并发 Profile。
    let stopped = 0;
    for (const job of jobs.values()) {
      if (!job.stopped && !job.taskMode) {
        job.stopped = true;
        stopped += 1;
      }
    }
    if (stopped) publish({type:'job_stop_requested',message:'已终止排队任务，正在运行的任务会继续跑完'});
    send(response, 202, {stopped});
    return;
  }
  const stopBatch = /^\/api\/(renewals|account-checks|account-tasks)\/([a-zA-Z0-9-]+)\/stop$/.exec(request.url);
  if (request.method === 'POST' && stopBatch) {
    const [,kind,jobId] = stopBatch;
    const mode = kind === 'renewals' ? 'renewal' : kind === 'account-tasks' ? 'account' : 'accountCheck';
    const job = jobs.get(jobId);
    const token = String(request.headers.authorization||'').replace(/^Bearer /,'');
    if (job?.taskMode !== mode || !privateResults.read(jobId,token)) {
      send(response,404,{error:mode === 'renewal' ? '找不到正在执行的续费任务' : '找不到正在执行的账号任务'});
      return;
    }
    job.stopped=true;
    send(response,202,{stopped:true});
    return;
  }
  if (request.method === 'GET' && request.url.startsWith('/api/screenshots/')) {
    try {
      const encodedName = request.url.slice('/api/screenshots/'.length).split('?')[0];
      const name = decodeURIComponent(encodedName);
      if (!isTemporaryScreenshotName(name)) {
        sendText(response, 404, 'Not found');
        return;
      }
      const image = await readFile(join(screenshotDirectory, name));
      const downloadName = encodeURIComponent(name).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16)}`);
      sendText(response, 200, image, {
        'Content-Type':'image/png',
        'Cache-Control':'no-store',
        'Content-Disposition':`inline; filename*=UTF-8''${downloadName}`,
      });
    } catch {
      sendText(response, 404, 'Not found');
    }
    return;
  }
  const pathname = String(request.url || '/').split('?')[0];
  if (pathname === '/favicon.ico') {
    sendText(response, 204, '');
    return;
  }
  const filePath = publicFilePath(pathname);
  if (!filePath) {
    sendText(response, 404, 'Not found');
    return;
  }
  try {
    const body = await readFile(filePath);
    sendText(response, 200, body, {'Content-Type':types[extname(filePath)] || 'application/octet-stream'});
  } catch {
    sendText(response, 404, 'Not found');
  }
}

process.on('SIGINT', () => {
  // 直接跑 server.mjs 时，Ctrl+C 视为关闭项目，删掉本次临时截图。
  void clearTemporaryScreenshots().finally(() => process.exit(0));
});
