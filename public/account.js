import {parseCsv} from './csv.js';
import {EXCEL_MIME} from './task-excel.js';

const columns = ['adsid', '邮箱', 'gpt密码', 'gpt2fa', '快速接码'];

export function parseAccountIds(text) {
  const lines = text.split(/\r\n?|\n/).map((value,index)=>({value:value.trim(),line:index+1})).filter(({value})=>value);
  if (/^adsid$/i.test(lines[0]?.value || '')) lines.shift();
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

export async function readAccountFile(file, ExcelJS = globalThis.ExcelJS) {
  const accounts = [];
  const serials = new Set();
  for (const {label,records} of await readAccountSheets(file,ExcelJS)) {
    if (!records.length) continue;
    const [header,...data] = records;
    const names = header.values.map(value=>value.toLowerCase());
    if (names.filter(Boolean).length !== columns.length || !columns.every(name=>names.includes(name))) {
      throw new Error(`${label}的表头不匹配，请使用账号模板的五列`);
    }
    const indexes = columns.map(name=>names.indexOf(name));
    for (const {values,number} of data) {
      const location = `${label}第 ${number} 行`;
      const [serial,email,password,twoFactor,quickCode] = indexes.map(index=>values[index] || '');
      if (!/^[1-9]\d{0,9}$/.test(serial)) throw new Error(`${location}的 adsid 必须是单个有效编号`);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`${location}的邮箱格式有误`);
      if (serials.has(serial)) throw new Error(`${location}的 adsid 重复，请核对`);
      if (accounts.length === 100) throw new Error('一次最多导入 100 个窗口');
      serials.add(serial);
      // 账号资料在本机解析，后三列只保留有无，不保留原值。
      accounts.push({serial,email,hasPassword:Boolean(password),hasTwoFactor:Boolean(twoFactor),hasQuickCode:Boolean(quickCode)});
    }
  }
  if (!accounts.length) throw new Error('文件中没有账号记录');
  return accounts;
}

export async function buildAccountTemplate(ExcelJS = globalThis.ExcelJS) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('账号');
  sheet.columns = columns.map((header,index)=>({
    header,width:index === 1 ? 32 : 18,style:{numFmt:'@'},
  }));
  return workbook.xlsx.writeBuffer();
}

export async function submitWindowEmail({serial:serialNumber,email},settings,signal,update) {
  const {apiBase,apiKey} = settings;
  const response = await fetch('/api/accounts/open',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({serialNumber,apiBase,apiKey,email}),signal});
  if (!response.ok) {
    update('failed',(await response.json()).error || '无法打开窗口');
    return false;
  }
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const {status,message} = JSON.parse(line);
      update(status,message);
      if (status === 'completed' || status === 'failed') return status === 'completed';
    }
  }
  throw new Error('连接已中断');
}

export async function runAccountQueue(pending,concurrency,settings,signal,refresh=()=>{}) {
  let nextIndex = 0;
  async function work() {
    // 同步领取下标，从任一空位补下一行，停止后不会再打开新窗口。
    while (!signal.aborted && nextIndex < pending.length) {
      const row = pending[nextIndex++];
      row.update('opening','正在打开窗口');
      try {
        await submitWindowEmail(row,settings,signal,row.update);
      } catch {
        if (signal.aborted) row.update('stopped','已停止等待');
        else row.update('failed','连接中断，无法确认关窗，暂停此并发位');
        // 断流后服务端无法再确认关窗，该工作线程不能继续领下一行。
        return;
      } finally { refresh(); }
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,pending.length)},work));
}

function setupAccounts() {
  const get = id=>document.getElementById('account-' + id);
  const labels = {pending:'待执行',opening:'打开中',waiting:'等待确认',manual:'等待手动关闭',failed:'未通过',
    completed:'已完成',stopped:'已停止',unavailable:'无法执行'};
  const isComplete = row=>row.status === 'completed';
  const canRun = row=>Boolean(row.email) && ['pending','failed','stopped'].includes(row.status);
  let rows = [], controller, importing = false, lookupTimer, lookup;
  function refresh() {
    const done = rows.filter(isComplete).length;
    get('summary').textContent = '已完成 ' + done + ' / ' + rows.length;
    const busy = importing || Boolean(controller) || Boolean(lookup);
    get('file').disabled = busy;
    get('ids').disabled = importing || Boolean(controller);
    get('concurrency').disabled = busy;
    const lastRunnable = rows.findLastIndex(canRun);
    rows.forEach((row,index)=>{
      row.button.disabled = busy || !canRun(row);
      row.continueButton.disabled = busy || index > lastRunnable;
    });
    get('stop').disabled = !controller;
    get('run').disabled = busy || lastRunnable < 0;
  }
  function showError(message) {
    get('error').textContent = message;
    get('error').hidden = false;
  }
  function load(accounts) {
    const body = get('rows');
    body.replaceChildren();
    body.closest('.table-wrap').classList.toggle('scrollable',accounts.length>10);
    rows = accounts.map(({serial,email,hasPassword,hasTwoFactor,hasQuickCode,lookupError},index)=>{
      const tr = body.insertRow();
      tr.insertCell().textContent = index+1;
      tr.insertCell().textContent = serial;
      const emailCell = tr.insertCell();
      emailCell.textContent = email || '—';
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
      continueButton.title = '按当前并发数从本行向下执行，跳过已完成和无法执行的行';
      const actions = tr.insertCell();
      actions.className = 'row-actions';
      actions.append(button,continueButton);
      const row = {serial,email,button,continueButton,update(status,message) {
        row.status = state.dataset.status = status;
        state.textContent = labels[status];
        detail.textContent = message;
      }};
      row.update(lookupError ? 'unavailable' : 'pending',lookupError || '—');
      button.onclick = ()=>run([row]);
      continueButton.onclick = ()=>runFrom(index);
      return row;
    });
  }
  function readSettings() {
    return JSON.parse(localStorage.getItem('gpt-upgrade-settings') || '{}');
  }
  async function run(queue, concurrency=1) {
    if (controller || importing || lookup) return;
    let settings;
    try { settings = readSettings(); }
    catch { showError('无法读取指纹浏览器设置，请重新保存设置'); return; }
    get('error').hidden = true;
    // 领取任务前固定每行的编号、邮箱和状态回调，完成顺序不会改变原行的绑定。
    const pending = queue.filter(canRun).map(({serial,email,update})=>({serial,email,update}));
    controller = new AbortController();
    const {signal} = controller;
    refresh();
    try { await runAccountQueue(pending,concurrency,settings,signal,refresh); }
    finally { controller = null; refresh(); }
  }
  get('template').onclick = async ()=>{
    const button = get('template');
    button.disabled = true;
    try {
      const buffer = await buildAccountTemplate();
      const url = URL.createObjectURL(new Blob([buffer],{type:EXCEL_MIME}));
      const link = document.createElement('a');
      link.href = url;
      link.download = '账号导入模板.xlsx';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    } catch { showError('生成账号模板失败，请刷新后重试'); }
    finally { button.disabled = false; }
  };
  get('file').onchange = async event=>{
    const file = event.target.files[0];
    if (!file) return;
    event.target.value = '';
    get('error').hidden = true;
    importing = true;
    refresh();
    try {
      load(await readAccountFile(file));
      get('ids').value = '';
      get('filename').textContent = file.name;
    } catch (error) { showError(error.message || '读取账号文件失败'); }
    finally { importing = false; refresh(); }
  };
  get('ids').oninput = ()=>{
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
    if (!serials) { refresh(); return; }
    const request = new AbortController();
    lookup = request;
    get('filename').textContent = '正在按编号查询 AdsPower 环境…';
    refresh();
    // 连续编辑时只处理最后一次粘贴的列表，避免迟到响应覆盖新结果。
    lookupTimer = setTimeout(async ()=>{
      try {
        const {apiBase,apiKey} = readSettings();
        const response = await fetch('/api/accounts/lookup',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({serials,apiBase,apiKey}),signal:request.signal,
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '查询编号失败');
        if (lookup !== request) return;
        load(result.rows);
        const matched = result.rows.filter(row=>row.email).length;
        get('filename').textContent = `AdsPower 已匹配 ${matched} / ${serials.length} 个邮箱`;
      } catch (error) {
        if (lookup === request) {
          get('filename').textContent = 'AdsPower 环境查询未完成';
          showError(error.message || '查询编号失败');
        }
      } finally {
        if (lookup === request) {
          lookup = undefined;
          refresh();
        }
      }
    },350);
  };
  function runFrom(index) {
    const concurrency = get('concurrency').valueAsNumber;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) {
      showError('并发数请输入 1 到 10 之间的整数');
      return;
    }
    return run(rows.slice(index),concurrency);
  }
  get('run').onclick = ()=>runFrom(0);
  get('stop').onclick = ()=>controller?.abort();
}

if (typeof document !== 'undefined') setupAccounts();
