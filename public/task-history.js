const storageKey = id => 'task-history-rows:' + id;

// 按批次和原行号只在发起任务的浏览器保存邮箱与卡号，重试不会改写旧批次。
export function rememberHistoryRows(id, rows) {
  try {
    const records = Object.fromEntries(rows.map((row, index) => [row.__uiIndex ?? index, {
      email:String(row.email ?? ''),
      cardNumber:String(row.cardNumber ?? ''),
    }]));
    localStorage.setItem(storageKey(id), JSON.stringify(records));
  } catch { /* 本地空间不足时仍可按 Profile 查看历史。 */ }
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

let timer, version = 0;
export function scheduleHistoryRefresh() {
  clearTimeout(timer);
  timer = setTimeout(loadRecentHistory, 150);
}
export async function loadRecentHistory() {
  const lists = [
    {element:document.querySelector('#recent-jobs'),renewal:false},
    {element:document.querySelector('#recent-renewals'),renewal:true},
  ].filter(list=>list.element);
  const current = ++version;
  try {
    const response = await fetch('/api/history', {cache:'no-store'});
    if (!response.ok) throw Error();
    const batches = await response.json();
    if (version !== current) return;
    const card = batch => {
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
    };
    for (const list of lists) {
      const cards = batches.filter(batch=>(batch.taskMode==='renewal')===list.renewal).map(card);
      list.element.replaceChildren(...cards);
      if (!cards.length) list.element.textContent = '暂无任务记录';
    }
  } catch {
    if (version === current) for (const list of lists) list.element.textContent = '读取任务历史失败，请稍后重试';
  }
}

async function exportRenewalHistory(button, batch, columns, rows) {
  if (button.disabled) return;
  const status = document.querySelector('#history-export-status');
  button.disabled = true;
  status.textContent = '正在生成表格…';
  try {
    // 导出使用当前详情页的快照，自动刷新不影响正在生成的文件。
    const {buildRenewalHistoryExcel} = await import('./task-excel.js');
    const summary = [
      ['任务', batch.title], ['批次编号', batch.id], ['批次状态', batch.status],
      ['开始时间', time(batch.started)], ['结束时间', batch.ended ? time(batch.ended) : '—'],
      ['总数', batch.total], ['完成', batch.completed], ['失败', batch.failed], ['取消', batch.cancelled],
      ['付款待核实', batch.exceptions ?? 0], ['结果未确认', batch.unknown ?? 0],
    ];
    const blob = await buildRenewalHistoryExcel(summary, columns, rows);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const stamp = time(batch.started).replace(/[/:]/g, '-').replace(' ', '_');
    link.download = `续费记录_${stamp}_${batch.id.slice(0,8)}.xlsx`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent = `已导出 ${rows.length} 条记录`;
  } catch (error) {
    status.textContent = error.exportMessage || '导出失败，请重试';
  } finally {
    button.disabled = false;
  }
}

export async function loadHistoryDetail(id) {
  const heading = document.querySelector('#batch-title');
  const profileHeading = document.querySelector('#history-profile-heading');
  const summary = document.querySelector('#batch-summary');
  const body = document.querySelector('#history-rows');
  const exportButton = document.querySelector('#history-export');
  try {
    const response = await fetch('/api/history/' + encodeURIComponent(id), {cache:'no-store'});
    if (!response.ok) throw Error(response.status === 404 ? '找不到该批次' : '读取任务记录失败');
    const batch = await response.json();
    let records = {}, legacyEmails = {};
    try {
      const saved = localStorage.getItem(storageKey(id));
      if (saved) records = JSON.parse(saved) || {};
      else legacyEmails = JSON.parse(localStorage.getItem('task-history-emails:' + id)) || {};
    } catch { /* 浏览器记录不可读时仍展示服务端任务结果。 */ }
    heading.textContent = batch.title + ' · ' + time(batch.started);
    profileHeading.textContent = batch.rechargeType === 'bit' ? '比特窗口 ID / 序号' : batch.rechargeType === 'morelogin' ? 'MoreLogin 序号' : 'AdsPower 编号';
    summary.textContent = [batch.status, counts(batch), '批次 ' + batch.id].join('　');
    const rows = batch.rows.map(row => {
      const {email, cardNumber} = records[row.index] || {};
      return [row.index + 1, row.serial || '—', email || legacyEmails[row.index] || '—', cardNumber || '—',
        row.status, row.detail || '—', row.finished ? time(row.finished) : '—'];
    });
    const diagnostics = '/api/diagnostics/' + encodeURIComponent(batch.id);
    const batchLink = document.querySelector('#batch-diagnostics');
    if (batchLink) { batchLink.href = diagnostics; batchLink.hidden = false; }
    body.replaceChildren(...rows.map(cells => {
      const tr = document.createElement('tr');
      tr.append(...cells.map(text => element('td', text)));
      const download = element('a', '导出本行');
      download.href = diagnostics + '/' + (cells[0] - 1);
      download.download = '';
      const actions = element('td', '');
      actions.append(download);
      tr.append(actions);
      return tr;
    }));
    if (exportButton) {
      exportButton.hidden = batch.taskMode !== 'renewal';
      if (!exportButton.hidden) {
        const columns = [...document.querySelectorAll('.history-detail thead th')].slice(0,-1).map(cell => cell.textContent);
        exportButton.onclick = () => exportRenewalHistory(exportButton, batch, columns, rows);
      }
    }
    if (batch.status === '执行中') setTimeout(() => loadHistoryDetail(id), 2000);
  } catch (error) {
    summary.textContent = error.message || '读取任务记录失败';
  }
}
