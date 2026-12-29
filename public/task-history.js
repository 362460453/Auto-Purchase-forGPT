const vaultKey = 'task-history-unlock-v1';

// 发起任务前先验证本机可持久保存解锁凭据。多个标签首次同时启动时只创建一次。
export async function historyHeaders() {
  function prepare() {
    let key = localStorage.getItem(vaultKey);
    if (key === null) {
      key = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,'0')).join('');
      localStorage.setItem(vaultKey,key);
    }
    if (!/^[a-f0-9]{64}$/.test(key) || localStorage.getItem(vaultKey) !== key) throw Error();
    return {'Content-Type':'application/json','X-History-Key':key};
  }
  try { return await navigator.locks.request(vaultKey,prepare); }
  catch { throw Error('无法保存历史解锁凭据，请检查浏览器本地存储权限及空间，任务未启动'); }
}

const storageKey = id => 'task-history-rows:' + id;

// 按批次和原行号只在发起任务的浏览器保存邮箱与卡号，重试不会改写旧批次。
export function rememberHistoryRows(id, rows) {
  try {
    const records = Object.fromEntries(rows.map((row, index) => [row.__uiIndex ?? index, {
      email:String(row.email ?? ''),
      cardNumber:String(row.cardNumber ?? ''),
    }]));
    localStorage.setItem(storageKey(id), JSON.stringify(records));
  } catch {
    const warning = document.querySelector('#history-warning');
    if (warning) {
      warning.hidden = false;
      warning.textContent = '浏览器未能保存卡号对应关系，请立即导出本批结果并检查本地存储空间。';
    }
  }
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
const time = timestamp => new Date(timestamp).toLocaleString('zh-CN', {hour12:false});
function counts(batch) {
  const parts = [batch.completed + '/' + batch.total + ' 完成', batch.failed + ' 失败', batch.cancelled + ' 取消'];
  if (batch.exceptions) parts.push(batch.exceptions + ' 待核查');
  if (batch.unknown) parts.push(batch.unknown + ' 结果未确认');
  return parts.join(' · ');
}

export function historyCard(batch) {
  const link = element('a', '', 'history-card');
  link.href = '/history.html?job=' + encodeURIComponent(batch.id);
  link.target = '_blank';
  link.rel = 'noopener';
  const badge = element('span', batch.status, 'history-badge');
  badge.dataset.status = batch.status;
  const title = batch.rechargeType === 'bit' ? `比特浏览器 · ${batch.title}` : batch.rechargeType === 'morelogin' ? `MoreLogin · ${batch.title}` : batch.title;
  link.append(element('strong', title), badge, element('span', counts(batch)),
    element('small', time(batch.started) + ' · ' + batch.id.slice(0,8)));
  return link;
}

let timer, version = 0;
export function scheduleHistoryRefresh() {
  clearTimeout(timer);
  timer = setTimeout(loadRecentHistory, 150);
}
export async function loadRecentHistory() {
  const lists = [
    {element:document.querySelector('#recent-jobs'),mode:'purchase'},
    {element:document.querySelector('#recent-checks'),mode:'check'},
    {element:document.querySelector('#recent-renewals'),mode:'renewal'},
  ].filter(list=>list.element);
  const current = ++version;
  try {
    const response = await fetch('/api/history', {cache:'no-store'});
    if (!response.ok) throw Error();
    const batches = await response.json();
    if (version !== current) return;
    for (const list of lists) {
      const cards = batches.filter(batch=>(batch.taskMode==='account'||batch.title==='账号检查'?'check':batch.taskMode || 'purchase')===list.mode).slice(0,10).map(historyCard);
      list.element.replaceChildren(...cards);
      if (!cards.length) list.element.textContent = '暂无任务记录';
    }
  } catch {
    if (version === current) for (const list of lists) list.element.textContent = '读取任务历史失败，请稍后重试';
  }
}

async function archiveRequest(id, action, index) {
  const key = localStorage.getItem(vaultKey);
  if (!key || !/^[a-f0-9-]{36}$/.test(id)) throw Error();
  const suffix = index === undefined ? '' : '/' + index;
  const response = await fetch('/api/history/' + id + '/' + action + suffix, {
    headers:{'X-History-Key':key},cache:'no-store',redirect:'error',mode:'same-origin',
  });
  if (!response.ok) throw Error();
  return response;
}

export function saveBlob(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),60000);
}

function resultLabel(row, field, available) {
  const status = row[field+'Status'];
  const error = row[field+'Error'];
  const state = {pending:'未确认',completed:'已完成',failed:'未完成',already_enabled:'原已启用，未取得密钥',skipped:'未勾选'}[status];
  if (available) return (field==='twoFactor'?'密钥已保存':'已保存')
    + (status==='completed'?'':'，'+(error || state || '未确认'));
  if (row.imageError && field==='screenshot') return '截图未存入历史';
  if (status==='completed') return error || '已完成，历史未保留结果';
  return error || state || '—';
}

function detailCells(row) {
  return [row.index+1,row.serial || '—',row.email || '—',row.cardNumber || '—',
    row.noRenewal?'无需续费':row.status,row.detail || row.accountCheckError || '—',row.finished?time(row.finished):'—',
    row.subscriptionType || '—',resultLabel(row,'twoFactor',row.hasKey),resultLabel(row,'cpa',row.hasCpa),
    resultLabel(row,'screenshot',row.hasScreenshot),resultLabel(row,'invoice',row.hasInvoice)];
}

let exporting = false;
async function exportHistory(batch, selected, profile, single) {
  if (exporting) return;
  exporting = true;
  const status = document.querySelector('#history-export-status');
  status.textContent = '正在生成结果表格…';
  try {
    const {buildHistoryExcel,parseScreenshot} = await import('./task-excel.js');
    const index = single ? selected[0].index : undefined;
    const results = batch.archived ? await (await archiveRequest(batch.id,'export',index)).json() : [];
    const byIndex = new Map(results.map(item=>[item.index,item]));
    const states = selected.map(row=>{
      const item = byIndex.get(row.index);
      if (batch.archived && (!item || item.archiveFailed || ((row.keyRecorded || row.hasKey) && !item.twoFactorKey) || ((row.authorizationRecorded || row.hasCpa) && !item.cpaJson))) {
        throw Object.assign(Error(),{exportMessage:'第 '+(row.index+1)+' 行加密结果读取失败，请检查原始文件，其他行可单独导出'});
      }
      return {...row,...item,screenshotUrl:item?.hasScreenshot ? String(row.index) : ''};
    });
    const summary = [
      ['任务', batch.title], ['批次编号', batch.id], ['批次状态', batch.status],
      ['开始时间', time(batch.started)], ['结束时间', batch.ended ? time(batch.ended) : '—'],
      ['总数', batch.total], ['完成', batch.completed], ['失败', batch.failed], ['取消', batch.cancelled],
      ['付款待核实', batch.exceptions ?? 0], ['结果未确认', batch.unknown ?? 0], ['本次导出',states.length],
    ];
    const columns = ['行号',profile,'邮箱','卡号','执行结果','详情','结束时间','订阅类型','两步验证状态','授权状态','截图状态','发票状态','两步验证密钥','授权结果'];
    const rows = states.map(row=>[...detailCells(row),row.twoFactorKey || '',row.cpaJson || '']);
    const renewal = batch.taskMode === 'renewal';
    const {blob,imageCount,missingImages} = await buildHistoryExcel(summary,columns,rows,{
      renewal,account:batch.taskMode==='account'||batch.title==='账号检查',states,loadScreenshot:async number=>{
        const response = await archiveRequest(batch.id,'image',number);
        return parseScreenshot(new Uint8Array(await response.arrayBuffer()));
      },
    });
    const stamp = time(batch.started).replace(/[/:]/g,'-').replace(' ','_');
    saveBlob(blob,(batch.taskMode==='account'?'账号':batch.title==='账号检查'?'账号检查':renewal?'续费':'充值')+'记录_'+stamp+'_'+batch.id.slice(0,8)+(single?'_第'+(index+1)+'行':'')+'.xlsx');
    status.textContent = '已导出 '+states.length+' 条记录、'+imageCount+' 张截图'
      + (missingImages.length ? '，第 '+missingImages.map(n=>states[n-1].index+1).join('、')+' 行图片不可用' : '');
  } catch (error) {
    status.textContent = error.exportMessage || '读取历史或生成表格失败，未导出。请检查原浏览器及本地服务。';
  } finally { exporting = false; }
}

function attachment(batch, row, action) {
  const image = action === 'image';
  const button = element('button',image?'查看截图':'下载发票','secondary');
  button.type='button';
  button.onclick=async()=>{
    try {
      const blob = await (await archiveRequest(batch.id,action,row.index)).blob();
      if (image) {
        const url = URL.createObjectURL(blob);
        const link = element('a','');
        link.href = url;
        link.target='_blank';
        link.rel='noopener';
        link.click();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
      } else saveBlob(blob,'发票_'+batch.id.slice(0,8)+'_第'+(row.index+1)+'行.pdf');
    } catch { document.querySelector('#history-export-status').textContent='附件读取失败，请检查本机文件及原浏览器。'; }
  };
  return button;
}

export async function loadHistoryDetail(id) {
  const heading = document.querySelector('#batch-title');
  const profileHeading = document.querySelector('#history-profile-heading');
  const summary = document.querySelector('#batch-summary');
  const body = document.querySelector('#history-rows');
  const exportButton = document.querySelector('#history-export');
  const note = document.querySelector('#archive-note');
  try {
    const response = await fetch('/api/history/' + encodeURIComponent(id), {cache:'no-store'});
    if (!response.ok) throw Error(response.status === 404 ? '找不到该批次' : '读取任务记录失败');
    const batch = await response.json();
    let records = {}, legacyEmails = {}, locked = false;
    const archive = new Map();
    if (batch.archived) {
      try {
        const data = await (await archiveRequest(batch.id,'archive')).json();
        for (const item of data) archive.set(item.index,item);
      } catch { locked = true; }
    }
    try {
      const saved = localStorage.getItem(storageKey(id));
      if (saved) records = JSON.parse(saved) || {};
      else legacyEmails = JSON.parse(localStorage.getItem('task-history-emails:' + id)) || {};
    } catch { /* 旧记录仍可查看状态 */ }
    heading.textContent = batch.title + ' · ' + time(batch.started);
    profileHeading.textContent = batch.rechargeType === 'bit' ? '比特窗口 ID / 序号' : batch.rechargeType === 'morelogin' ? 'MoreLogin 序号' : 'AdsPower 编号';
    summary.textContent = [batch.status, counts(batch), '批次 ' + batch.id].join('　');
    const rows = batch.rows.map(row => {
      const saved = records[row.index] || {};
      const item = archive.get(row.index);
      const missing = (row.keyRecorded && !item?.hasKey) || (row.authorizationRecorded && !item?.hasCpa);
      const mismatch = item?.email && saved.email && item.email.trim() !== saved.email.trim();
      return {...row,...item,email:item?.email || saved.email || legacyEmails[row.index],cardNumber:mismatch?'':saved.cardNumber,
        archiveFailed:Boolean(row.archiveFailed || item?.archiveFailed || missing || mismatch)};
    });
    if (note) {
      const problem = locked ? '加密结果无法打开，请使用发起任务的浏览器及原控制台地址。'
        : rows.some(row=>row.archiveFailed || row.imageError || (row.invoiceStatus === 'completed' && !row.hasInvoice && batch.archived)) ? '部分历史保存或读取异常，请核对对应行并保留原任务页。' : '';
      note.dataset.error = String(Boolean(problem));
      note.textContent = problem || (batch.archived
        ? '普通记录和新附件可在本机直接打开，密钥与授权结果加密保存。请勿清除本浏览器的站点数据。导出表格包含明文密钥和授权结果，请妥善保管。发票可按行下载。'
        : '旧批次只能导出当时保存的记录，无法补回未保存的密钥和附件。');
    }
    const diagnostics = '/api/diagnostics/' + encodeURIComponent(batch.id);
    const batchLink = document.querySelector('#batch-diagnostics');
    if (batchLink) { batchLink.href = diagnostics; batchLink.hidden = false; }
    body.replaceChildren(...rows.map(row => {
      const tr = document.createElement('tr');
      const cells = detailCells(row).map(text => element('td',text));
      if (row.hasScreenshot) cells[10].replaceChildren(attachment(batch,row,'image'));
      if (row.hasInvoice) cells[11].replaceChildren(attachment(batch,row,'invoice'));
      if (locked) cells.slice(8).forEach(cell=>{cell.textContent='未解锁';});
      if (row.archiveFailed && !locked) cells[5].textContent += '（历史保存或读取异常）';
      tr.append(...cells);
      const download = element('a','本行诊断');
      download.href = diagnostics + '/' + row.index;
      download.download = '';
      const actions = element('td','');
      const single = element('button','导出本行','row-additional');
      single.disabled = locked;
      single.onclick = ()=>exportHistory(batch,[row],profileHeading.textContent,true);
      actions.append(single,download);
      tr.append(actions);
      return tr;
    }));
    if (exportButton) {
      exportButton.hidden = false;
      exportButton.disabled = locked || !rows.length;
      exportButton.onclick = ()=>exportHistory(batch,rows,profileHeading.textContent,false);
    }
    if (batch.status === '执行中') setTimeout(() => loadHistoryDetail(id), 2000);
  } catch (error) {
    summary.textContent = error.message || '读取任务记录失败';
  }
}
