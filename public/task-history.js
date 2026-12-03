const storageKey = id => 'task-history-emails:' + id;

// 只在发起任务的浏览器保存邮箱和原行号，独立重试有自己的批次。
export function rememberHistoryEmails(id, rows) {
  try {
    const emails = Object.fromEntries(rows.map((row,i) => [row.__uiIndex ?? i, String(row.email || '')]));
    localStorage.setItem(storageKey(id), JSON.stringify(emails));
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
  const list = document.querySelector('#recent-jobs');
  const current = ++version;
  try {
    const response = await fetch('/api/history', {cache:'no-store'});
    if (!response.ok) throw Error();
    const batches = await response.json();
    if (version !== current) return;
    const cards = batches.map(batch => {
      const link = element('a', '', 'history-card');
      link.href = '/history.html?job=' + encodeURIComponent(batch.id);
      link.target = '_blank';
      link.rel = 'noopener';
      const badge = element('span', batch.status, 'history-badge');
      badge.dataset.status = batch.status;
      link.append(element('strong', batch.title), badge, element('span', counts(batch)),
        element('small', time(batch.started) + ' · ' + batch.id.slice(0,8)));
      return link;
    });
    list.replaceChildren(...cards);
    if (!cards.length) list.textContent = '暂无任务记录';
  } catch {
    if (version === current) list.textContent = '读取任务历史失败，请稍后重试';
  }
}

export async function loadHistoryDetail(id) {
  const heading = document.querySelector('#batch-title');
  const summary = document.querySelector('#batch-summary');
  const body = document.querySelector('#history-rows');
  try {
    const response = await fetch('/api/history/' + encodeURIComponent(id), {cache:'no-store'});
    if (!response.ok) throw Error(response.status === 404 ? '找不到该批次' : '读取任务记录失败');
    const batch = await response.json();
    let emails = {};
    try { emails = JSON.parse(localStorage.getItem(storageKey(id))) || {}; } catch {}
    heading.textContent = batch.title + ' · ' + time(batch.started);
    summary.textContent = [batch.status, counts(batch), '批次 ' + batch.id].join('　');
    body.replaceChildren(...batch.rows.map(row => {
      const tr = document.createElement('tr');
      for (const text of [row.index + 1,row.serial || '—',emails[row.index] || '—',row.status,row.detail || '—',row.finished ? time(row.finished) : '—']) {
        tr.append(element('td', text));
      }
      return tr;
    }));
    if (batch.status === '执行中') setTimeout(() => loadHistoryDetail(id), 2000);
  } catch (error) {
    summary.textContent = error.message || '读取任务记录失败';
  }
}
