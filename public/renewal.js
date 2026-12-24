import {parseCsv} from './csv.js';
import {loadRecentHistory,rememberHistoryRows,historyHeaders} from './task-history.js';
import {buildRenewalResultsExcel} from './task-excel.js';
import { BROWSER_SERIAL_COLUMN, browserConnection, browserSupportsAllPages, selectedBrowser, setBrowserSelectionBusy } from './browser-selection.js';

const panel = document.querySelector('#renewal-panel');
const get = selector => panel.querySelector(selector);
const fileInput = get('#renewal-file');
const concurrency = get('#renewal-concurrency');
const start = get('#renewal-start');
const stop = get('#renewal-stop');
const exportAll = get('#renewal-export');
const status = get('#renewal-status');
const options = [...panel.querySelectorAll('input[name="renewalOptions"]')];
const results = get('#renewal-rows');
let rows = [];
let reading = 0;
let batch;
let pending;
let exporting = false;
let fileBrowser;
const displayedState = row => ['已完成', '付款待核实'].includes(row.renewalState) ? row.renewalState : row.state;

const resumableStates = new Set(['待执行', '失败', '已取消']);
const selectedOptions = () => options.filter(option => option.checked).map(option => option.value);
const canStartBatch = selected => browserSupportsAllPages() && selectedBrowser() === fileBrowser && !batch?.running && !pending && Boolean(concurrency.value)
  && concurrency.validity.valid && selected.length > 0;
// 已确认付款、无需续费和付款结果未确认的行保留原状态，避免再次提交支付。
const canRenewRow = row => resumableStates.has(row.renewalState || '待执行');
const canResumeRow = (row, renewal) => renewal ? canRenewRow(row) : resumableStates.has(row.state);

function syncControls() {
  const running = Boolean(batch?.running || pending);
  setBrowserSelectionBusy('renewal',running);
  for (const control of [fileInput,concurrency,...options]) control.disabled = running || !browserSupportsAllPages();
  const selected = selectedOptions();
  const renewal = selected.includes('renewal');
  start.disabled = !canStartBatch(selected) || !rows.some(row => !renewal || canRenewRow(row));
  stop.disabled = !batch?.running || batch.stopped;
  exportAll.disabled = exporting || !rows.length;
}

async function stopRow(index, row) {
  const currentBatch = batch;
  if (!currentBatch?.running || !row.running || row.stopRequested || rows[index] !== row) return;
  row.stopRequested = true;
  renderRows();
  try {
    const response = await fetch(`/api/jobs/${currentBatch.jobId}/rows/${index}/stop`, {
      method:'POST', headers:{Authorization:`Bearer ${currentBatch.resultToken}`},
    });
    if (!response.ok) {
      const body = await response.json().catch(()=>({}));
      throw new Error(body.error || '终止本行失败');
    }
    // 受理后等待本行终态，付款确认状态及已产生的附加结果由服务端决定。
  } catch (error) {
    if (batch !== currentBatch || !currentBatch.running || !row.running) return;
    row.stopRequested = false;
    status.textContent = error.message || '终止本行失败，请重试';
    renderRows();
  }
}

function renderRows() {
  results.replaceChildren();
  get('#renewal-list').hidden = !rows.length;
  const selected = selectedOptions();
  const renewal = selected.includes('renewal');
  const ready = canStartBatch(selected);
  for (const [index,row] of rows.entries()) {
    const tr = results.insertRow();
    for (const text of [row.adsPowerSerialNumber,row.email,row.cardNumber,displayedState(row),row.detail]) {
      const cell = tr.insertCell();
      cell.textContent=text;
      cell.title=text;
    }
    const actions = tr.insertCell();
    actions.className = 'row-actions';
    for (const [label, className, candidates] of [
      ['重试', 'row-retry', [row]],
      ['从本行继续', 'row-continue', rows.slice(index)],
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.textContent = label;
      button.disabled = !ready || !candidates.some(item => canResumeRow(item, renewal));
      button.addEventListener('click', () => startBatch(candidates, true));
      actions.append(button);
    }
    if (batch?.running && row.running) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'row-stop';
      button.textContent = row.stopRequested ? '终止中…' : '终止本行';
      button.disabled = Boolean(row.stopRequested);
      button.addEventListener('click',()=>stopRow(index,row));
      actions.append(button);
    }
    const exportRow = document.createElement('button');
    exportRow.type = 'button';
    exportRow.className = 'row-additional';
    exportRow.textContent = '导出本行';
    exportRow.disabled = exporting;
    exportRow.addEventListener('click', () => exportRenewals([row], true));
    actions.append(exportRow);
    const shot = tr.insertCell();
    if (row.screenshotUrl) {
      const link = document.createElement('a');
      link.textContent='查看截图';
      link.href=row.screenshotUrl;
      link.target='_blank';
      link.rel='noopener';
      shot.append(link);
    } else shot.textContent=row.screenshotError || '—';
    const invoice = tr.insertCell();
    if (row.invoiceAccess) {
      const button = document.createElement('button');
      button.type='button';
      button.className='secondary';
      button.textContent='保存发票';
      const {jobId,resultToken} = row.invoiceAccess;
      button.addEventListener('click',async ()=>{
        try {
          const response=await fetch(`/api/jobs/${jobId}/invoices/${index}`,{headers:{Authorization:`Bearer ${resultToken}`}});
          if (!response.ok) throw new Error('发票读取失败');
          const href=URL.createObjectURL(await response.blob());
          const link=document.createElement('a');
          link.href=href;
          link.download=`invoice-${row.adsPowerSerialNumber}.pdf`;
          link.click();
          setTimeout(()=>URL.revokeObjectURL(href),1000);
        } catch { status.textContent='发票读取失败'; }
      });
      invoice.append(button);
    } else invoice.textContent=row.invoiceError || '—';
  }
  syncControls();
}

async function exportRenewals(selectedRows, single = false) {
  if (exporting || !selectedRows.length) return;
  // 固定当前行、状态及截图链接，导出期间收到的批次事件只更新页面。
  const snapshot = selectedRows.map(row => ({...row, state:displayedState(row)}));
  exporting = true;
  status.textContent = '正在生成续费表格并嵌入截图…';
  renderRows();
  try {
    const {blob, imageCount, missingImages} = await buildRenewalResultsExcel(snapshot);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const stamp = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai', dateStyle:'short', timeStyle:'medium'})
      .format(new Date()).replace(' ', '_').replaceAll(':', '-');
    const rowLabel = single ? `_第${snapshot[0].__uiIndex + 1}行` : '';
    link.download = `续费任务${rowLabel}_${stamp}.xlsx`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const missing = missingImages.map(number => snapshot[number - 1].__uiIndex + 1);
    status.textContent = `已导出 ${snapshot.length} 条续费任务和 ${imageCount} 张截图`
      + (missing.length ? `，第 ${missing.join('、')} 行截图不可用，已在文件中标明` : '');
  } catch (error) {
    status.textContent = error.exportMessage || '续费表格导出失败，请重试';
  } finally {
    exporting = false;
    renderRows();
  }
}

exportAll.addEventListener('click', () => exportRenewals(rows));

document.querySelector('#recharge-type')?.addEventListener('change',()=>{
  reading++;
  if (!browserSupportsAllPages()) status.textContent='续费请选择 AdsPower 或 MoreLogin';
  else if (rows.length && selectedBrowser() !== fileBrowser) status.textContent='浏览器已切换，请重新导入对应的续费文件';
  else status.textContent=rows.length ? `已导入 ${rows.length} 条` : '尚未选择文件';
  renderRows();
});

fileInput.addEventListener('change',async ()=>{
  const file=fileInput.files[0];
  fileInput.value='';
  if(!file || !browserSupportsAllPages())return;
  const fileType=selectedBrowser();
  const request=++reading;
  try {
    const records=parseCsv(await file.text());
    if(request!==reading || batch?.running || pending)return;
    const header=(records.shift()||[]).map((value,index)=>index===0?value.replace(/^\uFEFF/,''):value);
    const serialHeaders = fileType === 'morelogin' ? [BROWSER_SERIAL_COLUMN,'moreLoginSerialNumber'] : [BROWSER_SERIAL_COLUMN,'adsPowerSerialNumber'];
    const serialIndexes = header.flatMap((value,index)=>serialHeaders.includes(value)?[index]:[]);
    if(serialIndexes.length!==1) throw new Error('请核对浏览器序号列，使用当前浏览器对应的序号');
    header[serialIndexes[0]]='adsPowerSerialNumber';
    const fields=['adsPowerSerialNumber','email','cardNumber','expires_at','cvv'];
    if(fields.slice(0,2).some(field=>header.filter(value=>value===field).length!==1)
      || fields.slice(2).some(field=>header.filter(value=>value===field).length>1)) throw new Error('请核对 CSV 表头和重复列');
    if(!records.length || records.length>100) throw new Error('请导入 1–100 条续费任务');
    const indexes=fields.map(field=>header.indexOf(field));
    rows=records.map((values,index)=>({
      ...Object.fromEntries(fields.map((field,i)=>[field,values[indexes[i]]||''])),
      __uiIndex:index,rechargeType:fileType,state:'待执行',detail:'',
    }));
    batch=null;
    fileBrowser=fileType;
    status.textContent=`${file.name} · ${rows.length} 条`;
  } catch(error) {
    if(request!==reading || batch?.running || pending)return;
    rows=[];
    status.textContent=error.message;
  }
  renderRows();
});

function handleEvent(payload) {
  if (!batch || payload.jobId!==batch.jobId) return;
  const row=batch.indexes.has(payload.index) ? rows[payload.index] : undefined;
  if (row) {
    const states={row_started:'执行中',additional_started:'执行中',row_payment_confirmed:'已完成',
      row_failed:'失败',row_succeeded:payload.status==='skipped'?'无需续费':'已完成',
      row_cancelled:payload.paymentReviewRequired?'付款待核实':'已取消',
      additional_finished:{completed:'已完成',failed:'失败',cancelled:'已取消'}[payload.additionalStatus]};
    if (states[payload.type]) {
      row.state = states[payload.type];
      if (batch.renewal) row.renewalState = row.state;
    }
    if (['row_started','additional_started'].includes(payload.type)) row.running = true;
    if (payload.type === 'row_stop_requested') row.stopRequested = true;
    if (['row_failed','row_succeeded','row_cancelled','additional_finished'].includes(payload.type)) {
      row.running = false;
      row.stopRequested = false;
      row.finishedAt ||= payload.timestamp;
    }
    if (payload.type === 'row_payment_confirmed') {
      row.finishedAt = payload.timestamp;
      row.subscriptionType = payload.subscriptionType;
    }
    if(payload.message) row.detail=payload.message.replace(/^第 \d+ 条 \/ (?:AdsPower|MoreLogin) [^：]+：/,'');
    if (payload.screenshotUrl) row.screenshotUrl = payload.screenshotUrl;
    for (const key of ['screenshotStatus', 'screenshotError', 'invoiceStatus', 'invoiceError']) {
      if (payload[key] !== undefined) row[key] = payload[key];
    }
    if (payload.invoiceFileNameAvailable) {
      // 按发票生成时的批次令牌和原行号读取，重试其他行后仍能保存。
      row.invoiceAccess = {jobId:batch.jobId, resultToken:batch.resultToken};
    }
  }
  if(payload.type==='job_finished'||payload.type==='job_failed') {
    batch.running=false;
    for (const index of batch.indexes) {
      const row = rows[index];
      row.running = false;
      row.stopRequested = false;
      if (row.state === '执行中' || row.state === '待执行') {
        row.state = '结果未确认';
        row.finishedAt ||= payload.timestamp;
        if (batch.renewal) row.renewalState = row.state;
      }
    }
    status.textContent=payload.type==='job_failed'?'续费任务异常结束':'本批任务已结束';
  }
  renderRows();
}

document.addEventListener('renewal-event',event=>{
  if(pending) pending.push(event.detail);
  else handleEvent(event.detail);
});

async function startBatch(candidates, resume = false) {
  const selected = selectedOptions();
  if (!canStartBatch(selected)) return;
  const renewal = selected.includes('renewal');
  const rechargeType=fileBrowser;
  const taskRows = candidates.filter(row => rows[row.__uiIndex] === row
    && (resume ? canResumeRow(row, renewal) : !renewal || canRenewRow(row)));
  if (!taskRows.length) return;
  // 子批次复用导入时绑定的账号和卡资料，事件与历史按原行号回填。
  const submitted = taskRows.map(({adsPowerSerialNumber,email,cardNumber,expires_at,cvv,__uiIndex}) => ({
    [BROWSER_SERIAL_COLUMN]:adsPowerSerialNumber, email, __uiIndex, ...(renewal ? {cardNumber,expires_at,cvv} : {}),
  }));
  pending = [];
  renderRows();
  try {
    const settings=JSON.parse(localStorage.getItem('gpt-upgrade-settings')||'{}');
    const connection=browserConnection(rechargeType,settings);
    const response=await fetch('/api/renewals',{method:'POST',headers:await historyHeaders(),redirect:'error',
      body:JSON.stringify({rows:submitted,options:selected,concurrency:Number(concurrency.value),rechargeType,...connection})});
    const data=await response.json();
    if(!response.ok)throw new Error(data.error||'续费任务未启动');
    batch = {...data, running:true, renewal, indexes:new Set(submitted.map(row => row.__uiIndex))};
    rememberHistoryRows(batch.jobId, taskRows);
    for (const row of taskRows) {
      Object.assign(row, {state:'待执行', running:false, stopRequested:false, detail:'', additionalOptions:selected});
      if (row.renewalState !== '已完成') row.finishedAt = '';
      if (renewal) row.renewalState = row.state;
    }
    status.textContent='续费任务已启动';
    for(const event of pending)handleEvent(event);
  } catch(error) {
    status.textContent=error.message||'续费任务未启动';
  } finally {
    pending=null;
    renderRows();
  }
}

start.addEventListener('click', () => startBatch(rows));

stop.addEventListener('click',async ()=>{
  if(stop.disabled)return;
  const running=batch;
  running.stopped=true;
  syncControls();
  try {
    const response=await fetch(`/api/renewals/${running.jobId}/stop`,{method:'POST',headers:{Authorization:`Bearer ${running.resultToken}`}});
    if(!response.ok)throw new Error('停止排队失败');
    if(running.running)status.textContent='已停止排队，正在执行的任务继续';
  } catch(error) {
    running.stopped=false;
    status.textContent=error.message;
    syncControls();
  }
});

panel.addEventListener('input',renderRows);
get('#renewal-refresh-history').addEventListener('click',loadRecentHistory);
