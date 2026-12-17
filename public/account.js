import {parseCsv} from './csv.js';
import {EXCEL_MIME} from './task-excel.js';

const columns = ['adsid', '邮箱', 'gpt密码', 'gpt2fa', '快速接码'];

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

export async function checkWindow(serialNumber,settings,signal,update,email) {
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
      if (status === 'completed' || status === 'email_submitted' || status === 'failed') return status !== 'failed';
    }
  }
  throw new Error('连接已中断');
}

function setupAccounts() {
  const get = id=>document.getElementById('account-' + id);
  const labels = {pending:'待核对',opening:'打开中',waiting:'等待确认',failed:'未通过',completed:'已登录',email_submitted:'邮箱已提交',stopped:'已停止'};
  let rows = [], controller, importing = false;
  function refresh() {
    const done = rows.filter(row=>row.status === 'completed').length;
    get('summary').textContent = '已登录 ' + done + ' / ' + rows.length;
    const busy = importing || Boolean(controller);
    get('file').disabled = busy;
    for (const row of rows) {
      row.button.disabled = busy;
      row.testButton.disabled = busy || ['completed','email_submitted'].includes(row.status);
    }
    get('stop').disabled = !controller;
    get('run').disabled = busy || done === rows.length;
  }
  function showError(message) {
    get('error').textContent = message;
    get('error').hidden = false;
  }
  function load(accounts) {
    const body = get('rows');
    body.replaceChildren();
    body.closest('.table-wrap').classList.toggle('scrollable',accounts.length>10);
    rows = accounts.map(({serial,email,hasPassword,hasTwoFactor,hasQuickCode},index)=>{
      const tr = body.insertRow();
      tr.insertCell().textContent = index+1;
      tr.insertCell().textContent = serial;
      const emailCell = tr.insertCell();
      emailCell.textContent = email;
      emailCell.title = email;
      for (const provided of [hasPassword,hasTwoFactor,hasQuickCode]) {
        tr.insertCell().textContent = provided ? '已填写' : '未填写';
      }
      const state = tr.insertCell(), detail = tr.insertCell();
      const button = document.createElement('button');
      button.className = 'secondary';
      button.textContent = '打开并核对';
      const testButton = document.createElement('button');
      testButton.className = 'secondary';
      testButton.textContent = '测试邮箱提交';
      tr.insertCell().append(button,' ',testButton);
      const row = {serial,email,button,testButton,update(status,message) {
        row.status = state.dataset.status = status;
        state.textContent = labels[status];
        detail.textContent = message;
      }};
      row.update('pending','—');
      button.onclick = ()=>run([row]);
      testButton.onclick = ()=>run([row],row.email);
      return row;
    });
  }
  async function run(queue,email) {
    if (controller || importing) return;
    controller = new AbortController();
    const {signal} = controller;
    refresh();
    try {
      for (const row of queue) {
        if (signal.aborted) break;
        row.update('opening','正在打开窗口');
        try {
          const settings = JSON.parse(localStorage.getItem('gpt-upgrade-settings') || '{}');
          // 仅当前窗口确认成功后才切换下一个编号，异常或手动停止都保留余下的队列。
          if (!await checkWindow(row.serial,settings,signal,row.update,email)) break;
        } catch {
          if (signal.aborted) row.update('stopped','已停止等待');
          else row.update('failed','连接中断，请核对本机服务和设置');
          break;
        }
        refresh();
      }
    } finally { controller = null; refresh(); }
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
      get('filename').textContent = file.name;
    } catch (error) { showError(error.message || '读取账号文件失败'); }
    finally { importing = false; refresh(); }
  };
  get('run').onclick = ()=>run(rows.filter(row=>row.status !== 'completed'));
  get('stop').onclick = ()=>controller?.abort();
}

if (typeof document !== 'undefined') setupAccounts();
