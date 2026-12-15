const dialog = document.querySelector('#diagnostics-dialog');
const form = document.querySelector('#diagnostics-form');
const from = document.querySelector('#diagnostics-from');
const to = document.querySelector('#diagnostics-to');
const summary = document.querySelector('#diagnostics-summary');
const submit = form.querySelector('[type="submit"]');
const presets = form.querySelectorAll('[data-period]');
let revision = 0;
let downloadUrl = '';

function localMinute(date) {
  return new Date(date.getTime() - date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}

function selectPeriod(period) {
  const end = new Date();
  const start = new Date(end);
  if (period === 'hour') {
    // 首尾分钟都包含在内，快捷选项取当前分钟及之前 59 分钟。
    start.setTime(end.getTime() - 59*60000);
  } else {
    start.setHours(0,0,0,0);
    if (period === 'yesterday') {
      start.setDate(start.getDate()-1);
      end.setTime(start.getTime());
    }
    if (period === 'week') start.setDate(start.getDate()-6);
    end.setHours(23,59,0,0);
  }
  from.value = localMinute(start);
  to.value = localMinute(end);
  preview(period);
}

async function preview(period) {
  const current = ++revision;
  downloadUrl = '';
  submit.disabled = true;
  for (const button of presets) button.setAttribute('aria-pressed', String(button.dataset.period === period));
  const start = new Date(from.value);
  const end = new Date(to.value);
  if (!from.value || !to.value || !form.checkValidity() ||
      localMinute(start) !== from.value || localMinute(end) !== to.value) {
    summary.textContent = '请选择完整、有效的起止时间。';
    return;
  }
  if (start > end) {
    summary.textContent = '结束时间不能早于开始时间。';
    return;
  }
  const query = new URLSearchParams({from:start.getTime(), to:end.getTime()+59999});
  summary.textContent = '正在统计任务…';
  try {
    const response = await fetch('/api/diagnostics/preview?' + query, {cache:'no-store'});
    if (!response.ok) throw Error();
    const {batches,rows} = await response.json();
    // 快速切换日期时，旧查询不得覆盖新范围或重新启用下载。
    if (current !== revision) return;
    if (!batches) {
      summary.textContent = '此时段没有开始的任务批次，请更换时间范围。';
      return;
    }
    summary.textContent = '共 ' + batches + ' 个批次，' + rows + ' 条任务。';
    downloadUrl = '/api/diagnostics/range?' + query;
    submit.disabled = false;
  } catch {
    if (current === revision) summary.textContent = '统计失败，请检查本地服务后重新选择时间。';
  }
}

document.querySelector('#diagnostics-open').addEventListener('click', () => {
  dialog.showModal();
  selectPeriod('today');
});
form.querySelector('.dialog-close').addEventListener('click', () => dialog.close());
for (const button of presets) button.addEventListener('click', () => selectPeriod(button.dataset.period));
form.addEventListener('input', () => preview());
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!downloadUrl || submit.disabled) return;
  // 使用浏览器直接下载压缩流，大批次也无需在页面内存中拼接整个文件。
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = '';
  link.click();
  dialog.close();
});
