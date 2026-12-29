import {buildAccountExcel} from './task-excel.js';
import {cpaStatusText,twoFactorStatusText} from './task-export.js';
import {saveBlob,historyHeaders,rememberHistoryRows,loadRecentHistory} from './task-history.js';
import {parseCsv} from './csv.js';
import { BROWSER_SERIAL_COLUMN, browserConnection, browserSupportsAllPages, selectedBrowser, setBrowserSelectionBusy } from './browser-selection.js';
import './vendor/exceljs-4.4.0.min.js';

const columns = [BROWSER_SERIAL_COLUMN.toLowerCase(), 'email', 'gpt密码', 'gpt2fa', '快速接码'];

export function parseAccountIds(text) {
  const lines = text.split(/\r\n?|\n/).map((value,index)=>({value:value.trim(),line:index+1})).filter(({value})=>value);
  if (/^(adsid|browserSerialNumber|浏览器序号)$/i.test(lines[0]?.value || '')) lines.shift();
  const ids = new Set();
  for (const {value,line} of lines) {
    if (!/^[1-9]\d{0,9}$/.test(value)) throw new Error(`第 ${line} 行的 adsid 必须是单个数字编号`);
    if (ids.has(value)) throw new Error(`第 ${line} 行的 adsid 重复`);
    ids.add(value);
    if (ids.size > 100) throw new Error('一次最多查询 100 个编号');
  }
  if (!ids.size) throw new Error('请粘贴至少一个 adsid');
  return [...ids];
}

async function readAccountSheets(file, ExcelJS) {
  if (/\.csv$/i.test(file.name)) {
    const text = (await file.text()).replace(/^\uFEFF/,'');
    return [{label:'文件', records:parseCsv(text).map((values,index)=>({values,number:index+1}))}];
  }
  if (!/\.xlsx$/i.test(file.name)) throw new Error('请选择 .xlsx 或 .csv 文件');
  const workbook = new ExcelJS.Workbook();
  try { await workbook.xlsx.load(await file.arrayBuffer()); }
  catch { throw new Error('无法读取 Excel 文件，请检查文件格式'); }
  return workbook.worksheets.map((sheet,index)=>{
    const records = [];
    sheet.eachRow(row=>{
      const values = [];
      row.eachCell((cell,col)=>{values[col-1] = cell.text.trim();});
      if (values.some(Boolean)) records.push({values,number:row.number});
    });
    return {label:`第 ${index+1} 个工作表`,records};
  });
}

export async function readAccountFile(file, ExcelJS = globalThis.ExcelJS, type = 'ads') {
  const accounts = [];
  const serials = new Set();
  for (const {label,records} of await readAccountSheets(file,ExcelJS)) {
    if (!records.length) continue;
    const [header,...data] = records;
    const rawNames = header.values.map(value=>value.toLowerCase());
    const mailColumn = rawNames.indexOf('mailaccess');
    if (mailColumn !== rawNames.lastIndexOf('mailaccess')) throw Error('mailAccess 列重复');
    // 兼容旧模板的独立 mailAccess 列，登录和检查均不发送。
    const mailField = values=>values[mailColumn] ? {mailAccess:values[mailColumn]} : {};
    if (type === 'bit') {
      const ids = rawNames.map((name,i)=>['bitbrowserid','id',columns[0],'浏览器序号'].includes(name)?i:-1).filter(i=>i>=0);
      const mail = rawNames.findIndex(name=>['邮箱','email'].includes(name));
      if (ids.length > 1 || (ids.length === 0 && mail < 0)) throw Error('请核对比特窗口 ID 或邮箱列');
      for (const {values,number} of data) {
        const serial = values[ids[0]] || '', email = values[mail] || '';
        const key = serial || email.toLowerCase();
        if (!key || (serial && !/^[a-zA-Z0-9_-]+$/.test(serial)) || serials.has(key)) throw Error(`${label}第 ${number} 行的窗口标识无效或重复`);
        if (accounts.length === 100) throw Error('一次最多导入 100 个窗口');
        serials.add(key);
        accounts.push({serial,email,...mailField(values),lookupOnStart:!email});
      }
      continue;
    }
    const legacy = rawNames.includes('adsid');
    if (type === 'morelogin' && legacy) {
      throw new Error('MoreLogin 请使用浏览器序号列，避免误用 AdsPower 编号');
    }
    const serialAlias = type === 'morelogin' ? 'moreloginserialnumber' : 'adsid';
    const names = rawNames.map(name=>{
      if (name === serialAlias || (type==='ads' && name==='adspowerserialnumber') || name === '浏览器序号') return columns[0];
      return name === '邮箱' ? 'email' : name;
    });
    if (columns.slice(0,2).some(name=>names.filter(value=>value===name).length!==1) ||
        columns.slice(2).some(name=>names.filter(value=>value===name).length>1)) {
      throw new Error(`${label}的表头不匹配，请核对浏览器序号和邮箱列`);
    }
    const indexes = columns.map(name=>names.indexOf(name));
    const serialLabel = legacy ? 'adsid' : '浏览器序号';
    for (const {values,number} of data) {
      const location = `${label}第 ${number} 行`;
      const [serial,email,password,twoFactor,quickCode] = indexes.map(index=>values[index] || '');
      if (!/^[1-9]\d{0,9}$/.test(serial)) throw new Error(`${location}的 ${serialLabel} 必须是单个有效编号`);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`${location}的邮箱格式有误`);
      if (serials.has(serial)) throw new Error(`${location}的 ${serialLabel} 重复，请核对`);
      if (accounts.length === 100) throw new Error('一次最多导入 100 个窗口');
      serials.add(serial);
      // 账号资料在本机解析，后三列只保留有无，不保留原值。
      accounts.push({serial,email,...mailField(values),hasPassword:Boolean(password),hasTwoFactor:Boolean(twoFactor),hasQuickCode:Boolean(quickCode)});
    }
  }
  if (!accounts.length) throw new Error('文件中没有账号记录');
  return accounts;
}

export async function runAccountQueue(pending,concurrency,{apiBase,apiKey,rechargeType,verificationPassword},signal,refresh=()=>{}) {
  // 整批只发送一次，索引按实际提交的行快照映射，不能使用完成顺序或原表格行号。
  const rows = pending.map(({serial:serialNumber,email})=>({serialNumber,email}));
  const unfinished = new Set(pending.keys());
  try {
    const response = await fetch('/api/accounts/open',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        rows,concurrency,apiBase,apiKey,rechargeType,
        ...(typeof verificationPassword === 'string' && verificationPassword ? {verificationPassword} : {}),
      }),signal});
    if (!response.ok) return (await response.json()).error || '无法启动账号任务';
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const {index,status,message} = JSON.parse(line);
        if (!unfinished.has(index)) continue;
        pending[index].update(status,message);
        if (status === 'completed' || status === 'failed') unfinished.delete(index);
        refresh();
      }
    }
  } catch {
    // 停止等待和连接异常只更新未结束行，不覆盖已完成行。
  }
  for (const index of unfinished) {
    if (signal.aborted) pending[index].update('stopped','已停止等待');
    else pending[index].update('failed','连接中断，请核对窗口状态');
  }
}

function setupAccounts() {
  const get = id=>document.getElementById('account-' + id);
  const mode = ()=>get('mode').value || 'login';
  const checking = ()=>mode()==='check';
  const tasks = {check:['accountCheck'],cpa:['cpa'],'2fa':['2fa'],both:['cpa','2fa']};
  const exporting = ()=>['cpa','2fa','both'].includes(mode());
  const supported = ()=>browserSupportsAllPages() || (mode()!=='login' && selectedBrowser()==='bit');
  const sourceNote = get('source-note').textContent;
  const loginHint = get('hint').textContent;
  let activeBatch;
  const labels = {running:'检查中',queued:'排队中',pending:'待执行',opening:'打开中',waiting:'等待确认',verifying:'等待人工验证',closing:'正在关闭',manual:'等待手动关闭',failed:'未通过',
    completed:'已完成',stopped:'已停止',unavailable:'无法执行'};
  const isComplete = row=>row.status === 'completed';
  const canRun = row=>supported() && fileBrowser === selectedBrowser() && Boolean(row.email || row.lookupOnStart) && (checking() ? row.status !== 'unavailable' : ['pending','failed','stopped'].includes(row.status));
  let rows = [], controller, importing = false, lookupTimer, lookup, fileBrowser = selectedBrowser();
  function refresh() {
    const done = rows.filter(isComplete).length;
    get('summary').textContent = '已完成 ' + done + ' / ' + rows.length;
    const busy = importing || Boolean(controller) || Boolean(lookup);
    setBrowserSelectionBusy('account',busy);
    get('requery').hidden = !queryFailed || selectedBrowser()!=='ads';
    get('requery').disabled = busy;
    get('file').disabled = busy || !supported();
    get('ids').disabled = importing || Boolean(controller) || !supported();
    get('concurrency').disabled = busy;
    const lastRunnable = rows.findLastIndex(canRun);
    rows.forEach((row,index)=>{
      row.button.disabled = busy || !canRun(row);
      row.continueButton.disabled = busy || index > lastRunnable;
    });
    get('mode').disabled = busy;
    if (get('mode').options) get('mode').options[0].disabled = selectedBrowser()==='bit';
    get('export').hidden = !exporting();
    get('export').disabled = !rows.length || importing || Boolean(lookup);
    get('source-note').textContent = exporting() ? '支持账号文件或粘贴序号。CPA 需要对应邮箱，未匹配时请导入含邮箱的文件。' : checking() ? '支持导入账号文件或逐行粘贴浏览器序号。检查只使用当前窗口的登录状态。' : sourceNote;
    get('hint').textContent = exporting() ? '单行或批量执行，组合时先 CPA 后 2FA。可导出当前名单的结果，或在最近账号任务里按批次、单行导出。' : checking() ? '只检查首页登录状态，未登录或会话失效会标记为未通过。检查结束后自动关闭窗口。' : loginHint;
    get('run').textContent = checking() ? '开始账号检查' : '执行';
    get('stop').textContent = mode()!=='login' ? '停止排队' : '停止等待';
    get('stop').disabled = mode()!=='login' ? !activeBatch || activeBatch.stopped : !controller;
    get('run').disabled = busy || lastRunnable < 0;
  }
  function showError(message) {
    get('error').textContent = message;
    get('error').hidden = false;
  }
  function load(accounts) {
    unread.clear();
    const body = get('rows');
    body.replaceChildren();
    body.closest('.table-wrap').classList.toggle('scrollable',accounts.length>10);
    rows = accounts.map(({serial,email,hasPassword,hasTwoFactor,hasQuickCode,lookupError,lookupOnStart,mailAccess},index)=>{
      const tr = body.insertRow();
      tr.insertCell().textContent = index+1;
      tr.insertCell().textContent = serial || '按邮箱匹配';
      const emailCell = tr.insertCell();
      emailCell.textContent = email || (lookupOnStart && fileBrowser==='morelogin' ? '启动时读取' : '—');
      if (email) emailCell.title = email;
      for (const provided of [hasPassword,hasTwoFactor,hasQuickCode]) {
        tr.insertCell().textContent = provided === undefined ? '—' : provided ? '已填写' : '未填写';
      }
      const state = tr.insertCell(), detail = tr.insertCell();
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = '单行执行';
      const continueButton = document.createElement('button');
      continueButton.type = 'button';
      continueButton.className = 'row-continue';
      continueButton.textContent = '从本行继续';
      const actions = tr.insertCell();
      actions.className = 'row-actions';
      actions.append(button,continueButton);
      // 各模式共享名单，独立保存进度，结果始终绑定原始行。
      const results = {};
      const row = {index,serial,email,mailAccess,output:{},lookupOnStart,button,continueButton,display() {
        const {status,message} = results[mode()] || (lookupError ? {status:'unavailable',message:lookupError} : {status:'pending',message:'—'});
        row.status = state.dataset.status = status;
        state.textContent = exporting() && status==='running' ? '执行中' : labels[status];
        detail.textContent = message;
        continueButton.title = checking() ? '从本行向下检查所有可用账号' : '从本行向下执行，跳过已完成和无法执行的行';
        button.textContent = checking() ? '单行检查' : '单行执行';
      },update(status,message) {
        results[mode()] = {status,message};
        row.display();
      }};
      row.display();
      button.onclick = ()=>run([row]);
      continueButton.onclick = ()=>runFrom(index);
      return row;
    });
  }
  function readSettings() {
    return JSON.parse(localStorage.getItem('gpt-upgrade-settings') || '{}');
  }
  // 仅凭本批令牌读取结果。单行重试按原行号合并，空结果不覆盖已取得的另一项。
  const unread = new Map();
  let generation = 0;
  async function readResults(batch) {
    const queue = unread.get(batch);
    if (!queue) return;
    const finalRead = batch.finished;
    const response = await fetch('/api/jobs/'+batch.jobId+'/results',{
      headers:{Authorization:'Bearer '+batch.resultToken},cache:'no-store',redirect:'error'});
    if (!response.ok) throw Error('账号结果读取失败，请保留本页并重试导出');
    for (const item of await response.json()) {
      const row = queue.get(item.index);
      if (!row) continue;
      for (const key of ['cpaJson','twoFactorKey']) {
        // 导出和重试可能同时取回结果，较晚返回的旧批次不能覆盖较新的结果。
        if (!item[key] || (row.output[key+'Version'] || 0)>batch.version) continue;
        row.output[key]=item[key];
        row.output[key+'Version']=batch.version;
      }
    }
    if (finalRead) unread.delete(batch);
  }
  get('export').onclick = async ()=>{
    const source = rows;
    try {
      for (const batch of unread.keys()) await readResults(batch);
      if (rows!==source) return;
      const records = source.map(({index,serial,email,output})=>[String(index+1),serial,email,
        cpaStatusText(output),twoFactorStatusText(output),output.cpaJson||'',output.twoFactorKey||'']);
      const {blob} = await buildAccountExcel(records);
      saveBlob(blob,'账号结果_'+Date.now()+'.xlsx');
    } catch (error) { showError(error.exportMessage || '导出失败，请保留本页并重试或查看账号历史'); }
  };
  async function runBatch(queue,concurrency,settings) {
    const additionalOptions=tasks[mode()];
    const withKey=additionalOptions.includes('2fa');
    const missing=queue.find(row=>!row.email);
    if (additionalOptions.includes('cpa') && missing) throw Error('第 '+(missing.index+1)+' 行缺少邮箱，请导入带邮箱的账号文件');
    const submitted = queue.map(({index,serial,email,mailAccess})=>({__uiIndex:index,browserSerialNumber:serial,email,
      ...(withKey && mailAccess ? {mailAccess} : {})}));
    const response = await fetch('/api/jobs',{method:'POST',headers:await historyHeaders(),redirect:'error',
      body:JSON.stringify({rows:submitted,concurrency,rechargeType:fileBrowser,...browserConnection(fileBrowser,settings),
        purchase:false,additionalOptions,...(withKey ? {verificationPassword:settings.verificationPassword || ''} : {})})});
    const result = await response.json();
    if (!response.ok) throw Error(result.error || '账号任务启动失败');
    result.version=++generation;
    activeBatch = result;
    if (exporting()) {
      unread.set(result,new Map(queue.map(row=>[row.index,row])));
      for (const row of queue) {
        if (withKey) delete row.output.twoFactorKeyArchived;
        if (additionalOptions.includes('cpa')) row.output.cpaStatus='pending';
        if (withKey) row.output.twoFactorStatus='pending';
      }
    }
    rememberHistoryRows(result.jobId,submitted);
    const pending = new Map(queue.map(row=>[row.index,row]));
    const statuses = {'已完成':'completed','失败':'failed','已取消':'stopped','执行中':'running','排队中':'queued'};
    for (const row of queue) row.update('queued','等待执行');
    refresh();
    // 读取原批次快照，避免快速结束的行在启动请求返回前已发完事件。
    try {
      while (true) {
        const snapshot = await fetch('/api/history/'+result.jobId,{cache:'no-store'});
        if (!snapshot.ok) throw Error();
        const batch = await snapshot.json();
        for (const item of batch.rows) {
          const row = pending.get(item.index);
          if (!row) continue;
          if (exporting()) {
            if (additionalOptions.includes('cpa')) row.output.cpaStatus=item.cpaStatus || (item.finished?'failed':'pending');
            if (withKey) {
              row.output.twoFactorStatus=item.twoFactorStatus || (item.finished?'failed':'pending');
              if (item.keyRecorded) row.output.twoFactorKeyArchived=true;
              if (item.archiveFailed && !item.keyRecorded) row.output.twoFactorKeyArchived=false;
            }
          }
          const detail = [item.detail || item.status];
          if (item.finished && exporting()) {
            if (additionalOptions.includes('cpa')) detail.push('CPA '+(item.cpaStatus==='completed'?'完成':'未完成'));
            if (withKey) detail.push('2FA '+(item.twoFactorStatus==='already_enabled'?'原已启用':item.twoFactorStatus==='completed'?'完成':'未完成'));
          }
          row.update(statuses[item.status] || 'failed',detail.join(' · '));
          if (item.finished) pending.delete(item.index);
        }
        refresh();
        if (batch.status !== '执行中') break;
        await new Promise(resolve=>setTimeout(resolve,1000));
      }
      result.finished=true;
    } catch { throw Error('进度读取中断，请在最近账号任务中核对结果'); }
    finally {
      for (const row of pending.values()) row.update('failed','结果未确认，请查看账号记录');
      if (exporting()) {
        try { await readResults(result); }
        catch { throw Error('账号结果读取失败，请保留本页并重试导出'); }
      }
    }
  }
  async function run(queue, concurrency=1) {
    if (controller || importing || lookup || !supported() || fileBrowser !== selectedBrowser()) return;
    let settings;
    try { settings = readSettings(); }
    catch { showError('无法读取指纹浏览器设置，请重新保存设置'); return; }
    get('error').hidden = true;
    // 领取任务前固定每行的编号、邮箱和状态回调，完成顺序不会改变原行的绑定。
    const pending = queue.filter(canRun);
    if (!pending.length) return;
    controller = new AbortController();
    const {signal} = controller;
    refresh();
    try {
      if (mode()!=='login') {
        try { await runBatch(pending,concurrency,settings); }
        catch (error) { showError(error.message); }
        finally { activeBatch = null; }
        return;
      }
      const error = await runAccountQueue(pending,concurrency,{
        ...browserConnection(fileBrowser,settings),
        rechargeType:fileBrowser,
        verificationPassword:typeof settings.verificationPassword === 'string' ? settings.verificationPassword : '',
      },signal,refresh);
      if (error) showError(error);
    }
    finally { controller = null; refresh(); }
  }
  get('file').onchange = async event=>{
    const file = event.target.files[0];
    if (!file || !supported()) return;
    event.target.value = '';
    get('error').hidden = true;
    importing = true;
    refresh();
    try {
      const type=selectedBrowser();
      const imported=await readAccountFile(file,globalThis.ExcelJS,type);
      queryFailed=false;
      fileBrowser=type;
      load(imported);
      get('ids').value = '';
      get('filename').textContent = file.name;
    } catch (error) { showError(error.message || '读取账号文件失败'); }
    finally { importing = false; refresh(); }
  };
  let queryFailed = false;
  get('ids').oninput = ()=>queryIds(false);
  get('requery').onclick = ()=>queryIds(true);
  function queryIds(manual) {
    if (controller || importing || (manual && (lookup || !queryFailed || selectedBrowser()!=='ads'))) return;
    queryFailed = false;
    clearTimeout(lookupTimer);
    lookup?.abort();
    lookup = undefined;
    get('error').hidden = true;
    get('filename').textContent = '尚未选择文件';
    load([]);
    const value = get('ids').value;
    let serials;
    if (value.trim()) {
      try { serials = parseAccountIds(value); }
      catch (error) { showError(error.message); }
    }
    if (!serials || !supported()) { refresh(); return; }
    fileBrowser=selectedBrowser();
    if (fileBrowser === 'bit') {
      load(serials.map(serial=>({serial,lookupOnStart:true})));
      get('filename').textContent = `已准备 ${serials.length} 个比特浏览器序号`;
      refresh();
      return;
    }
    if (fileBrowser === 'morelogin') {
      load(serials.map(serial=>({serial,lookupOnStart:true})));
      get('filename').textContent = `已准备 ${serials.length} 个 MoreLogin 序号，启动时读取绑定的邮箱`;
      refresh();
      return;
    }
    const request = new AbortController();
    lookup = request;
    get('filename').textContent = '等待编号输入完成…';
    refresh();
    // 手输时等停顿 1.2 秒再整批查询，避免短暂停顿把半截编号发给 AdsPower。
    lookupTimer = setTimeout(async ()=>{
      if (lookup !== request) return;
      get('filename').textContent = '正在按编号查询 AdsPower 环境…';
      try {
        const {apiBase,apiKey} = readSettings();
        const response = await fetch('/api/accounts/lookup',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({serials,apiBase,apiKey}),signal:request.signal,
        });
        const result = await response.json();
        if (!response.ok) throw Object.assign(Error(),{notice:result.error});
        if (lookup !== request) return;
        load(result.rows);
        const matched = result.rows.filter(row=>row.email).length;
        get('filename').textContent = `AdsPower 已匹配 ${matched} / ${serials.length} 个邮箱`;
      } catch (error) {
        if (lookup === request) {
          get('filename').textContent = 'AdsPower 环境查询未完成';
          queryFailed=true;
          showError(error.notice || '本地查询连接中断，请重新查询编号');
        }
      } finally {
        if (lookup === request) {
          lookup = undefined;
          refresh();
        }
      }
    },manual ? 0 : 1200);
  }
  function runFrom(index) {
    const concurrency = get('concurrency').valueAsNumber;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) {
      showError('并发数请输入 1 到 10 之间的整数');
      return;
    }
    return run(rows.slice(index),concurrency);
  }
  get('run').onclick = ()=>runFrom(0);
  get('refresh').onclick = loadRecentHistory;
  get('mode').onchange = ()=>{
    get('error').hidden = true;
    rows.forEach(row=>row.display());
    refresh();
  };
  get('stop').onclick = async ()=>{
    if (mode()==='login') return controller?.abort();
    const batch = activeBatch;
    if (!batch || batch.stopped) return;
    batch.stopped = true;
    refresh();
    try {
      const response = await fetch((checking()?'/api/account-checks/':'/api/account-tasks/')+batch.jobId+'/stop',{method:'POST',headers:{Authorization:'Bearer '+batch.resultToken}});
      if (!response.ok) throw Error();
    } catch {
      if (activeBatch === batch) { batch.stopped=false; showError('停止账号任务排队失败'); refresh(); }
    }
  };
  document.querySelector?.('#recharge-type')?.addEventListener('change',()=>{
    if (selectedBrowser()==='bit' && mode()==='login') { get('mode').value='check'; rows.forEach(row=>row.display()); }
    if (!supported()) get('filename').textContent='账号页请选择 AdsPower 或 MoreLogin';
    else if (rows.length && fileBrowser !== selectedBrowser()) get('filename').textContent='浏览器已切换，请重新粘贴序号或导入文件';
    else if (!rows.length) get('filename').textContent='尚未选择文件';
    refresh();
  });
  if (selectedBrowser()==='bit') get('mode').value='check';
  refresh();
}

if (typeof document !== 'undefined') setupAccounts();
