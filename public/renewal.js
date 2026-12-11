import {parseCsv} from './csv.js';
import {loadRecentHistory,rememberHistoryRows} from './task-history.js';

const panel = document.querySelector('#renewal-panel');
const get = selector => panel.querySelector(selector);
const fileInput = get('#renewal-file');
const concurrency = get('#renewal-concurrency');
const start = get('#renewal-start');
const stop = get('#renewal-stop');
const status = get('#renewal-status');
const options = [...panel.querySelectorAll('input[name="renewalOptions"]')];
const results = get('#renewal-rows');
let rows = [];
let reading = 0;
let batch;
let pending;

function syncControls() {
  const running = Boolean(batch?.running || pending);
  for (const control of [fileInput,concurrency,...options]) control.disabled = running;
  start.disabled = running || !rows.length || !concurrency.value || !concurrency.validity.valid || !options.some(option=>option.checked)
    || (options[0].checked && rows.some(row=>row.state==='付款待核实'));
  stop.disabled = !batch?.running || batch.stopped;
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
  for (const [index,row] of rows.entries()) {
    const tr = results.insertRow();
    for (const text of [row.adsPowerSerialNumber,row.email,row.cardNumber,row.state,row.detail]) {
      const cell = tr.insertCell();
      cell.textContent=text;
      cell.title=text;
    }
    const actions = tr.insertCell();
    if (batch?.running && row.running) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'row-stop';
      button.textContent = row.stopRequested ? '终止中…' : '终止本行';
      button.disabled = Boolean(row.stopRequested);
      button.addEventListener('click',()=>stopRow(index,row));
      actions.append(button);
    }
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
    if (row.invoiceFileNameAvailable && batch) {
      const button = document.createElement('button');
      button.type='button';
      button.className='secondary';
      button.textContent='保存发票';
      const {jobId,resultToken} = batch;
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

fileInput.addEventListener('change',async ()=>{
  const file=fileInput.files[0];
  fileInput.value='';
  if(!file)return;
  const request=++reading;
  try {
    const records=parseCsv(await file.text());
    if(request!==reading)return;
    const header=records.shift()||[];
    const fields=['adsPowerSerialNumber','email','cardNumber','expires_at','cvv'];
    if(fields.slice(0,2).some(field=>header.filter(value=>value===field).length!==1)
      || fields.slice(2).some(field=>header.filter(value=>value===field).length>1)) throw new Error('请核对 CSV 表头和重复列');
    if(!records.length || records.length>100) throw new Error('请导入 1–100 条续费任务');
    const indexes=fields.map(field=>header.indexOf(field));
    rows=records.map((values,index)=>({
      ...Object.fromEntries(fields.map((field,i)=>[field,values[indexes[i]]||''])),
      __uiIndex:index,state:'待执行',detail:'',
    }));
    batch=null;
    status.textContent=`${file.name} · ${rows.length} 条`;
  } catch(error) {
    if(request!==reading)return;
    rows=[];
    status.textContent=error.message;
  }
  renderRows();
});

function handleEvent(payload) {
  if (payload.jobId!==batch?.jobId) return;
  const row=rows[payload.index];
  if (row) {
    const states={row_started:'执行中',additional_started:'执行中',row_payment_confirmed:'已完成',
      row_failed:'失败',row_succeeded:payload.status==='skipped'?'无需续费':'已完成',
      row_cancelled:payload.paymentReviewRequired?'付款待核实':'已取消',
      additional_finished:{completed:'已完成',failed:'失败',cancelled:'已取消'}[payload.additionalStatus]};
    if(states[payload.type]) row.state=states[payload.type];
    if (['row_started','additional_started'].includes(payload.type)) row.running = true;
    if (payload.type === 'row_stop_requested') row.stopRequested = true;
    if (['row_failed','row_succeeded','row_cancelled','additional_finished'].includes(payload.type)) {
      row.running = false;
      row.stopRequested = false;
    }
    if(payload.message) row.detail=payload.message.replace(/^第 \d+ 条 \/ AdsPower [^：]+：/,'');
    for(const key of ['screenshotUrl','screenshotError','invoiceError','invoiceFileNameAvailable']) {
      if(payload[key]!==undefined) row[key]=payload[key];
    }
  }
  if(payload.type==='job_finished'||payload.type==='job_failed') {
    batch.running=false;
    for (const row of rows) {
      row.running = false;
      row.stopRequested = false;
      if (row.state === '执行中' || row.state === '待执行') row.state = '结果未确认';
    }
    status.textContent=payload.type==='job_failed'?'续费任务异常结束':'本批任务已结束';
  }
  renderRows();
}

document.addEventListener('renewal-event',event=>{
  if(pending) pending.push(event.detail);
  else handleEvent(event.detail);
});

start.addEventListener('click',async ()=>{
  if(start.disabled)return;
  const selected=options.filter(option=>option.checked).map(option=>option.value);
  pending=[];
  syncControls();
  try {
    const {apiBase,apiKey}=JSON.parse(localStorage.getItem('gpt-upgrade-settings')||'{}');
    const submitted=rows.map(({adsPowerSerialNumber,email,cardNumber,expires_at,cvv})=>({adsPowerSerialNumber,email,
      ...(selected.includes('renewal')?{cardNumber,expires_at,cvv}:{})}));
    const response=await fetch('/api/renewals',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({rows:submitted,options:selected,concurrency:Number(concurrency.value),apiBase,apiKey})});
    const data=await response.json();
    if(!response.ok)throw new Error(data.error||'续费任务未启动');
    batch={...data,running:true};
    rememberHistoryRows(batch.jobId,selected.includes('renewal')?rows:submitted);
    for(const row of rows) Object.assign(row,{state:'待执行',running:false,stopRequested:false,detail:'',screenshotUrl:'',screenshotError:'',invoiceError:'',invoiceFileNameAvailable:false});
    status.textContent='续费任务已启动';
    for(const event of pending)handleEvent(event);
  } catch(error) {
    status.textContent=error.message||'续费任务未启动';
  } finally {
    pending=null;
    renderRows();
  }
});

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

panel.addEventListener('input',syncControls);
get('#renewal-refresh-history').addEventListener('click',loadRecentHistory);
