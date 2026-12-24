import { loadRecentHistory, scheduleHistoryRefresh, rememberHistoryRows, historyHeaders } from './task-history.js';
import { twoFactorStatusText, cpaStatusText, invoiceStatusText } from './task-export.js';
import { buildResultsExcel } from './task-excel.js';
import { parseCsv } from './csv.js';
import { BROWSER_SERIAL_COLUMN, browserNames, browserConnection as connectionFor, moreLoginDefaultBase, setBrowserSelectionBusy } from './browser-selection.js';

const $ = (selector) => document.querySelector(selector);
const csvColumns = {
  ads: ['adsPowerSerialNumber', 'email', 'cardNumber', 'expires_at', 'cvv', 'mailAccess'],
  morelogin: ['moreLoginSerialNumber', 'email', 'cardNumber', 'expires_at', 'cvv', 'mailAccess'],
  bit: ['bitBrowserId', 'email', 'cardNumber', 'expires_at', 'cvv', 'mailAccess'],
  'google-incognito': ['email', 'password', 'cardNumber', 'expires_at', 'cvv', 'mailAccess'],
};
let rechargeType = 'ads';
let rows = [];
const rowStates = [];
let failedIndexes = [];
let jobRunning = false;
let exportRunning = false;
let importVersion = 0;
let stopRequested = false;
let activeResultAccess = null;
let resultAccesses = [];
const defaultSettings = { apiBase: 'http://127.0.0.1:50325', apiKey: '', bitApiBase: 'http://127.0.0.1:54345', bitApiKey: '' };
function storedSettings() {
  try { return JSON.parse(localStorage.getItem('gpt-upgrade-settings') || '{}'); }
  catch { return {}; }
}
const stored = storedSettings();
const settings = {
  apiBase: stored.apiBase || defaultSettings.apiBase,
  apiKey: typeof stored.apiKey === 'string' ? stored.apiKey : defaultSettings.apiKey,
  bitApiBase: stored.bitApiBase || defaultSettings.bitApiBase,
  bitApiKey: typeof stored.bitApiKey === 'string' ? stored.bitApiKey : defaultSettings.bitApiKey,
  moreLoginApiBase: stored.moreLoginApiBase || moreLoginDefaultBase,
  moreLoginApiKey: typeof stored.moreLoginApiKey === 'string' ? stored.moreLoginApiKey : '',
  verificationPassword: typeof stored.verificationPassword === 'string' ? stored.verificationPassword : '',
};
// 沿用原地址池名称，按州筛选后整条抽取，街道、城市、州和邮编始终配套。
const OR_BILLING_ADDRESSES = Object.freeze([
  { street: '2219 School Street', city: 'Salem', state: 'OR', zip: '97463' },
  { street: '819 E 3rd Street', city: 'Eugene', state: 'OR', zip: '97302' },
  { street: '279 Bud View', city: 'Amity', state: 'OR', zip: '97496' },
  { street: '381 Anastacio Lake', city: 'Brookings', state: 'OR', zip: '97063' },
  { street: '839 Riverside Drive', city: 'Salem', state: 'OR', zip: '97431' },
  { street: '13631 Meadow Drive', city: 'Salem', state: 'OR', zip: '97216' },
  { street: '51683 S 1st Avenue', city: 'Adair Village', state: 'OR', zip: '97207' },
  { street: '523 Herman View', city: 'Adrian', state: 'OR', zip: '97286' },
  { street: '7119 Stoney Lane', city: 'Athena', state: 'OR', zip: '97335' },
  { street: '67649 Mills Divide', city: 'Gresham', state: 'OR', zip: '97075' },
  { street: '8228 Carolanne River', city: 'Portland', state: 'OR', zip: '97603' },
  { street: '64341 The Croft', city: 'Brookings', state: 'OR', zip: '97355' },
  { street: '13325 S Division Street', city: 'Athena', state: 'OR', zip: '97135' },
  { street: '4193 Whitney Junctions', city: 'Bandon', state: 'OR', zip: '97343' },
  { street: '553 McDermott Hollow', city: 'Brownsville', state: 'OR', zip: '97389' },
  { street: '80937 Patrick Lakes', city: 'Banks', state: 'OR', zip: '97601' },
  { street: '185 Providenci Fort', city: 'Albany', state: 'OR', zip: '97011' },
  { street: '11667 Spencer Mews', city: 'Arlington', state: 'OR', zip: '97415' },
  { street: '3014 Kuhic Crest', city: 'Astoria', state: 'OR', zip: '97535' },
  { street: '9693 Cronin Ports', city: 'Aumsville', state: 'OR', zip: '97371' },
  { street: '1970 Kub Coves', city: 'Brownsville', state: 'OR', zip: '97031' },
  { street: '363 Amely Falls', city: 'Burns', state: 'OR', zip: '97055' },
  { street: '925 Howard Street', city: 'Aurora', state: 'OR', zip: '97442' },
  { street: '735 SW 9th Ave. #110', city: 'Portland', state: 'OR', zip: '97205' },
  { street: '614 SW 11th Ave', city: 'Portland', state: 'OR', zip: '97205' },
  { street: '1221 SW Yamhill St Ste 100', city: 'Portland', state: 'OR', zip: '97205' },
  { street: '7601 North Point Pkwy', city: 'Alpharetta', state: 'GA', zip: '30009' },
  { street: '740 Rue Madora', city: 'Bear', state: 'DE', zip: '19701' },
  { street: '100 Biddle Ave', city: 'Newark', state: 'DE', zip: '19702' },
  { street: '808 Middleford Rd #5', city: 'Seaford', state: 'DE', zip: '19973' },
].map(address => Object.freeze(address)));
const billingStateDirectory = {
  OR: { label: 'Oregon / 俄勒冈州', addresses: OR_BILLING_ADDRESSES.filter(address => address.state === 'OR') },
  GA: { label: 'Georgia / 佐治亚州', addresses: OR_BILLING_ADDRESSES.filter(address => address.state === 'GA') },
  DE: { label: 'Delaware / 特拉华州', addresses: OR_BILLING_ADDRESSES.filter(address => address.state === 'DE') },
};
const givenNames = ['James', 'Michael', 'Robert', 'David', 'William', 'John', 'Daniel', 'Matthew', 'Andrew', 'Joseph', 'Christopher', 'Ryan', 'Brian', 'Kevin', 'Jason', 'Eric', 'Mark', 'Thomas', 'Scott', 'Jeffrey', 'Mary', 'Jennifer', 'Linda', 'Patricia', 'Elizabeth', 'Barbara', 'Susan', 'Jessica', 'Sarah', 'Karen', 'Nancy', 'Lisa', 'Betty', 'Margaret', 'Sandra', 'Ashley', 'Kimberly', 'Emily', 'Donna', 'Michelle'];
const familyNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Miller', 'Davis', 'Wilson', 'Anderson', 'Taylor', 'Thomas', 'Moore', 'Martin', 'Jackson', 'Thompson', 'White', 'Harris', 'Clark', 'Lewis', 'Walker', 'Hall', 'Allen', 'Young', 'King', 'Wright', 'Scott', 'Green', 'Baker', 'Adams', 'Nelson', 'Hill', 'Ramirez', 'Campbell', 'Mitchell', 'Roberts', 'Carter', 'Phillips', 'Evans', 'Turner', 'Parker'];

function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (character) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character])); }
function csvRows(text, type) {
  const records = parseCsv(text);
  const header = (records.shift() || []).map((value, index) => index === 0 ? value.replace(/^\uFEFF/, '') : value);
  const columns = csvColumns[type] || csvColumns.ads;
  if (type !== 'google-incognito') {
    const serialColumn = header.indexOf(BROWSER_SERIAL_COLUMN);
    if (serialColumn >= 0) {
      if (header.includes(columns[0]) || header.lastIndexOf(BROWSER_SERIAL_COLUMN) !== serialColumn) throw new Error('CSV 浏览器序号列重复');
      header[serialColumn] = columns[0];
    }
  }
  // 比特客户端可提供 ID 表头，内部统一按 bitBrowserId 传递窗口 ID。
  if (type === 'bit' && !header.includes('bitBrowserId')) {
    const idIndex = header.findIndex(column => column.toLowerCase() === 'id');
    if (idIndex !== -1) header[idIndex] = 'bitBrowserId';
  }
  const requiredColumns = type === 'google-incognito' ? columns : type === 'bit' ? ['email'] : columns.slice(0, 2);
  const missing = requiredColumns.filter((column) => !header.includes(column));
  if (missing.length) throw new Error(`CSV 缺少字段：${missing.join('、')}`);
  // F 列 mailAccess 可缺省，只保留在当前行内存；旧模板密码及其他列不导入。
  const importedColumns = type === 'google-incognito' ? header : columns;
  return records.map((values) => Object.fromEntries(importedColumns.map((key) => [key, values[header.indexOf(key)] || ''])));
}
function randomInt(maxExclusive) {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return values[0] % maxExclusive;
}
function pick(list) {
  return list[randomInt(list.length)];
}
function generateBillingAddress(state) {
  const directory = billingStateDirectory[state];
  if (!directory) throw new Error(`不支持的 Billing 地址州：${state}`);
  const address = pick(directory.addresses);
  return {
    billingName: `${pick(givenNames)} ${pick(familyNames)}`,
    billingAddressLine1: address.street,
    billingAddressLine2: '',
    billingCity: address.city,
    billingState: address.state,
    billingPostalCode: address.zip,
    billingCountry: 'US',
  };
}
function renderBillingStates() {
  const select = $('#billing-state');
  const currentState = select.value || 'OR';
  const states = Object.keys(billingStateDirectory);
  select.innerHTML = states.map((state) => `<option value="${escapeHtml(state)}">${escapeHtml(billingStateDirectory[state].label)}</option>`).join('');
  select.value = states.includes(currentState) ? currentState : 'OR';
}
function bindBillingAddresses(taskRows, state) {
  return taskRows.map((row) => {
    const address = generateBillingAddress(state);
    // 地址在导入时从所选州常量池整条抽取并固定到当前任务行，执行和手动重试都复用同一地址，禁止跨行临时换地址。
    return {...row, ...address, billingRegionLabel: billingStateDirectory[state]?.label || state};
  });
}
function billingAddressText(row) {
  return [row.billingName, row.billingAddressLine1, row.billingAddressLine2, row.billingCity, row.billingState, row.billingPostalCode, 'United States']
    .filter(Boolean)
    .join(', ');
}
function purchaseSelected() { return $('#purchase-option')?.checked !== false; }
function selectedAdditionalOptions() { return [...document.querySelectorAll('input[name="additionalOptions"]:checked')].map(input=>input.value); }
function hasExecutionSelection() { return purchaseSelected() || selectedAdditionalOptions().length>0; }

function canRetryRow(index) {
  const state = rowStates[index] || {};
  if(jobRunning||!hasExecutionSelection()||state.status==='执行中')return false;
  if(!purchaseSelected())return Boolean(rows[index]);
  // 当前导入的任务行确认付款后保留结果，重新导入时从待执行开始。
  return !state.paymentConfirmed&&(state.status!=='已完成'||state.executionMode==='additional');
}
function retryIndexes() {
  const checking = selectedAdditionalOptions().includes('accountCheck');
  const indexes=purchaseSelected()?[...new Set([...failedIndexes,...rowStates.flatMap((state,index)=>state?.paymentReviewRequired?[index]:[])])]
    :rowStates.flatMap((state,index)=>state?.additionalStatus==='failed' && Boolean(state.additionalOptions?.includes('accountCheck'))===checking?[index]:[]);
  return indexes.filter(index=>canRetryRow(index));
}

function isRowRunning(state) {
  return Boolean(state?.purchaseRunning || state?.additionalRunning);
}
function canStopRow(index) {
  const state = rowStates[index];
  return Boolean(jobRunning && activeResultAccess && state?.jobId === activeResultAccess.jobId
    && isRowRunning(state) && !state.rowStopRequested);
}
async function stopRow(index) {
  if (!Number.isInteger(index) || !canStopRow(index)) return;
  const access = activeResultAccess;
  const state = rowStates[index];
  state.rowStopRequested = true;
  renderRows();
  try {
    const response = await fetch(`/api/jobs/${access.jobId}/rows/${index}/stop`, {
      method:'POST', headers:{Authorization:`Bearer ${access.resultToken}`},
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '终止本行失败');
    // 等待终态事件再解锁；HTTP 202 只表示中断已受理，不能提前允许同一个 Profile 再次启动。
  } catch (error) {
    if (activeResultAccess !== access) return;
    rowStates[index].rowStopRequested = false;
    $('#activity').textContent = error.message || '终止本行失败，请重试';
    renderRows();
  }
}
function canContinueFromRow(index) {
  return Number.isInteger(index) && index >= 0 && index < rows.length
    && rows.slice(index).some((_, offset) => canRetryRow(index + offset));
}
function startFromRow(index) {
  if (!canContinueFromRow(index)) return;
  // 从本行向下按原列表顺序提交，保留原行号及首次绑定资料；已付款/已完成行不重复充值。
  const taskRows = rows.slice(index)
    .map((row, offset) => ({...row, __uiIndex:index + offset}))
    .filter((row) => canRetryRow(row.__uiIndex));
  return startJob(taskRows);
}
const additionalLabels = {screenshot:'截图', invoice:'下载发票', cpa:'CPA', '2fa':'2FA'};
function profileField() { return rechargeType === 'google-incognito' ? 'adsPowerSerialNumber' : csvColumns[rechargeType][0]; }
function browserConnection() { return connectionFor(rechargeType,settings); }
function canRunAdditional(index) {
  return rechargeType !== 'google-incognito' && !jobRunning && Boolean(rows[index]);
}
function renderRows() {
  const fingerprint = rechargeType !== 'google-incognito';
  setBrowserSelectionBusy('purchase',jobRunning);
  $('#start').textContent = selectedAdditionalOptions().includes('accountCheck') ? '开始账号检查' : '启动所选任务 ↗';
  $('#password-heading').hidden = fingerprint;
  $('#profile-heading').textContent = rechargeType === 'bit' ? '比特窗口 ID / 序号' : rechargeType === 'morelogin' ? 'MoreLogin 序号' : 'AdsPower 编号';
  $('#task-body').innerHTML = rows.map((row, index) => {
    const state = rowStates[index] || {};
    const checked = state.executionMode === 'additional' && state.additionalOptions?.includes('accountCheck');
    const reason = checked ? state.reason || '' : state.reason || [state.screenshotError, state.invoiceError, state.cpaError, state.twoFactorError].filter(Boolean).join('；');
    const reasonAttr = reason ? ` class="reason-cell" data-reason="${escapeHtml(reason)}" title="单击放大"` : '';
    const retryDisabled = canRetryRow(index) ? '' : ' disabled';
    const continueDisabled = canContinueFromRow(index) ? '' : ' disabled';
    const stopButton = isRowRunning(state)
      ? `<button type="button" class="row-stop" data-stop-index="${index}" title="结束本行等待并关闭浏览器，后续排队任务继续；不能撤销已提交的支付"${canStopRow(index) ? '' : ' disabled'}>${state.rowStopRequested ? '终止中…' : '终止本行'}</button>` : '';
    const screenshot = state.screenshotUrl
      ? `<button type="button" class="row-shot" data-screenshot="${escapeHtml(state.screenshotUrl)}" title="单击放大"><img src="${escapeHtml(state.screenshotUrl)}" alt="Billing 截图"></button>`
      : escapeHtml(state.screenshotError ? '截图失败' : '');
    const copyDisabled = state.screenshotUrl ? '' : ' disabled';
    const additionalButtons = fingerprint ? Object.entries(additionalLabels).map(([option, label]) =>
      `<button type="button" class="row-additional" data-additional="${option}" data-row-index="${index}" title="单独执行${label}，保留付款结果"${canRunAdditional(index) ? '' : ' disabled'}>${state.additionalRunning === option ? `${label}中…` : label}</button>`).join('') : '';
    const passwordCell = rechargeType === 'google-incognito' ? `<td>${escapeHtml(row.password)}</td>` : '';
    const status = state.rowStopRequested && !state.paymentConfirmed ? '终止中…'
      : checked && state.additionalStatus === 'completed' ? '已完成 · 已登录'
      : checked && state.paymentConfirmed ? '已付款 · ' + (state.additionalStatus === 'failed' ? '检查失败' : state.additionalStatus === 'cancelled' ? '检查取消' : state.additionalStatus === 'pending' ? '待检查' : '检查中')
      : state.status || '待执行';
    const profileText = row[profileField()] || (rechargeType === 'bit' ? '按邮箱匹配' : '');
    return `<tr><td>${escapeHtml(profileText)}</td><td>${escapeHtml(row.email)}</td>${passwordCell}<td>${escapeHtml(row.cardNumber)}</td><td>${escapeHtml(row.expires_at)}</td><td>${escapeHtml(row.cvv)}</td><td title="${escapeHtml(billingAddressText(row))}">${escapeHtml(billingAddressText(row))}</td><td>${escapeHtml(status)}</td><td>${escapeHtml(twoFactorStatusText(state))}</td><td>${escapeHtml(cpaStatusText(state))}</td><td>${escapeHtml(invoiceStatusText(state))}${state.invoiceFileName ? `<button type="button" class="secondary" data-save-invoice="${index}">保存发票</button>` : ''}</td><td${reasonAttr}>${escapeHtml(reason)}</td><td class="row-actions"><button type="button" class="row-retry" title="按当前执行选项重试本行" data-retry-index="${index}"${retryDisabled}>重试</button><button type="button" class="row-continue" data-continue-index="${index}" title="从本行往下执行所选任务"${continueDisabled}>从本行继续</button>${stopButton}${additionalButtons}</td><td><button type="button" class="row-copy" data-copy-screenshot="${escapeHtml(state.screenshotUrl || '')}"${copyDisabled}>复制</button></td><td>${screenshot}</td></tr>`;
  }).join('');
  $('#export-results').disabled = rows.length === 0 || exportRunning;
  $('#export-results').textContent = exportRunning ? '正在导出…' : '导出 Excel';
  for (const control of document.querySelectorAll('#purchase-option, #csv-file, #billing-state, #concurrency, input[name=planAmount], input[name=multiplier], input[name=additionalOptions]')) control.disabled = jobRunning || (control.id==='purchase-option'&&!fingerprint) || (['planAmount','multiplier'].includes(control.name)&&!purchaseSelected()) || (control.name === 'additionalOptions' && ['accountCheck', 'invoice', 'cpa', '2fa'].includes(control.value) && !fingerprint);
  $('#task-count').textContent = `${rows.length} 条`;
  $('#task-table-wrap').classList.toggle('scrollable', rows.length > 10);
  $('#task-list').hidden = rows.length===0; $('#start').disabled = jobRunning || !hasExecutionSelection() || rows.length === 0 || !rows.some((_, index) => canRetryRow(index)); $('#retry-failed').disabled = jobRunning || retryIndexes().length === 0; $('#stop-all').disabled = !jobRunning || stopRequested;
}
function loadSettingsForm() {
  $('#adspower-api-base').value = settings.apiBase;
  $('#adspower-api-key').value = settings.apiKey;
  $('#bitbrowser-api-base').value = settings.bitApiBase;
  $('#bitbrowser-api-key').value = settings.bitApiKey;
  $('#morelogin-api-base').value = settings.moreLoginApiBase;
  $('#morelogin-api-key').value = settings.moreLoginApiKey;
  $('#verification-password').value = settings.verificationPassword;
}
const settingsDialog = $('#settings-dialog');
const settingsTabs = [...document.querySelectorAll('[data-settings-tab]')];
function showSettingsTab(category) {
  for (const tab of settingsTabs) {
    const selected = tab.dataset.settingsTab === category;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $('#' + tab.getAttribute('aria-controls')).hidden = !selected;
  }
}
settingsTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => showSettingsTab(tab.dataset.settingsTab));
  tab.addEventListener('keydown', (event) => {
    const last = settingsTabs.length - 1;
    const next = {ArrowLeft:index === 0 ? last : index - 1, ArrowRight:index === last ? 0 : index + 1, Home:0, End:last}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    settingsTabs[next].click();
    settingsTabs[next].focus();
  });
});
$('#settings-open').addEventListener('click', () => {
  loadSettingsForm();
  showSettingsTab(rechargeType === 'google-incognito' ? 'ads' : rechargeType);
  settingsDialog.showModal();
  $('[data-settings-tab][aria-selected="true"]').focus();
});
for (const id of ['#settings-cancel', '#settings-close']) {
  $(id).addEventListener('click', () => settingsDialog.close());
}
$('#settings-form').addEventListener('invalid', (event) => {
  // 保存时原生表单也会校验隐藏分类，先切到第一个有误的字段所在页签。
  if (event.target !== $('#settings-form input:invalid')) return;
  const tabId = event.target.closest('.settings-pane')?.getAttribute('aria-labelledby');
  if (tabId) showSettingsTab($('#' + tabId).dataset.settingsTab);
}, true);
$('#settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  settings.apiBase = $('#adspower-api-base').value.trim().replace(/\/$/, '');
  settings.apiKey = $('#adspower-api-key').value.trim();
  settings.bitApiBase = $('#bitbrowser-api-base').value.trim().replace(/\/$/, '') || defaultSettings.bitApiBase;
  settings.bitApiKey = $('#bitbrowser-api-key').value.trim();
  settings.moreLoginApiBase = $('#morelogin-api-base').value.trim().replace(/\/$/, '') || moreLoginDefaultBase;
  settings.moreLoginApiKey = $('#morelogin-api-key').value.trim();
  // 现有密码由用户在本地设置，不写进源码或 CSV；保留空格，避免改变用户的实际密码。
  settings.verificationPassword = $('#verification-password').value;
  localStorage.setItem('gpt-upgrade-settings', JSON.stringify({...storedSettings(), ...settings}));
  settingsDialog.close();
  $('#activity').textContent = '本地设置已保存';
});
$('#recharge-type').addEventListener('change', (event) => {
  if (jobRunning) { event.target.value = rechargeType; return; }
  importVersion++;
  activeResultAccess = null;
  resultAccesses = [];
  rechargeType = event.target.value;
  const incognito = rechargeType === 'google-incognito';
  if (incognito) $('#purchase-option').checked = true;
  for (const option of document.querySelectorAll('input[name=additionalOptions]')) {
    option.disabled = ['accountCheck', 'invoice', 'cpa', '2fa'].includes(option.value) && incognito;
    if (option.disabled) option.checked = false;
  }
  $('#ads-plan-options').hidden = incognito;
  $('#incognito-plan-options').hidden = !incognito;
  $('#download-incognito-template').hidden = !incognito;
  rows = [];
  rowStates.length = 0;
  failedIndexes = [];
  $('#csv-file').value = '';
  $('#file-name').textContent = '尚未选择文件';
  $('#validation').hidden = true;
  renderRows();
  $('#activity').textContent = rechargeType === 'bit' ? '当前为比特浏览器，bitBrowserId 留空时按邮箱匹配窗口' : `当前为 ${browserNames[rechargeType]} 充值`;
});
$('#csv-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  // 先保留 File 再清空选择器，同一个文件下一次也会触发 change；取消选择不清空已有任务。
  event.target.value = '';
  if (!file || jobRunning) return;
  const mode = rechargeType;
  const version = ++importVersion;
  try {
    const content = await file.text();
    if (version !== importVersion || jobRunning) return;
    const importedRows = csvRows(content, mode);
    if (!importedRows.length) throw new Error('CSV 没有账号记录');
    if (importedRows.length > 100) throw new Error('单次最多支持 100 条记录');
    activeResultAccess = null;
    resultAccesses = [];
    rows = bindBillingAddresses(importedRows, $('#billing-state').value);
    rowStates.length = rows.length;
    rowStates.fill({});
    failedIndexes = [];
    $('#file-name').textContent = `${file.name} · ${rows.length} 条 · ${browserNames[mode]} · ${$('#billing-state').selectedOptions[0].textContent}`;
    $('#validation').hidden = true;
    renderRows();
  } catch (error) {
    if (version !== importVersion) return;
    rows = []; rowStates.length = 0; failedIndexes = [];
    renderRows();
    $('#validation').hidden = false;
    $('#validation').textContent = error.message;
    $('#start').disabled = true;
  }
});
function downloadCsvTemplate(columns, example, filename) {
  const blob = new Blob([`\uFEFF${columns.join(',')}\n${example}\n`], {type:'text/csv;charset=utf-8'});
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}
$('#download-template').addEventListener('click', (event) => {
  event.preventDefault();
  downloadCsvTemplate([BROWSER_SERIAL_COLUMN,...csvColumns.ads.slice(1),'gpt密码','gpt2fa','快速接码'],
    '10001,name@example.com,4111111111111111,0931,123,,,,', 'gpt-upgrade-template.csv');
});
$('#download-incognito-template').addEventListener('click', (event) => {
  event.preventDefault();
  downloadCsvTemplate(csvColumns['google-incognito'],
    'name@example.com,填入邮箱密码,4111111111111111,0931,123,name@example.com----client_id----refresh_token', 'gpt-upgrade-incognito-template.csv');
});
$('#refresh-history').addEventListener('click', loadRecentHistory);
void loadRecentHistory();
async function refreshPrivateResults() {
  const accesses = resultAccesses;
  for (const access of accesses) {
    // 已缓存在页面的结果服务关闭后仍可导出；只补取通知中存在但尚未收到的秘密。
    const needs = (state, key) => (state?.[`${key}JobId`] || state?.jobId) === access.jobId
      && state?.[`${key}Available`] && state?.[`${key}LoadedJobId`] !== access.jobId;
    if (!rowStates.some(state => ['twoFactorKey', 'cpaJson', 'invoiceFileName'].some(key => needs(state, key)))) continue;
    // 令牌只留在当前页面内存，Key 不经过广播、URL、localStorage 或执行日志。
    const response = await fetch(`/api/jobs/${access.jobId}/results`, {
      headers: {Authorization:`Bearer ${access.resultToken}`}, cache:'no-store',
    });
    if (!response.ok) throw new Error('附加任务私有结果读取失败，请勿刷新页面，稍后再次导出');
    const results = await response.json();
    if (accesses !== resultAccesses) return;
    for (const result of results) {
      const state = rowStates[result.index];
      if (!state) continue;
      for (const key of ['twoFactorKey', 'cpaJson', 'invoiceFileName']) {
        if (!needs(state, key)) continue;
        // 新的独立任务可以替换同项结果；空失败结果不得抹掉上次已拿到的秘密。
        if (typeof result[key] === 'string' && result[key]) state[key] = result[key];
        state[`${key}LoadedJobId`] = access.jobId;
      }
    }
  }
  renderRows();
}
function mergeAdditionalResult(previous,payload,options,jobId) {
  const next={...previous};
  if (payload.twoFactorKeyArchived !== undefined) next.twoFactorKeyArchived = payload.twoFactorKeyArchived;
  const keys={screenshot:'screenshotUrl',invoice:'invoiceFileName',cpa:'cpaJson','2fa':'twoFactorKey'};
  for(const option of options){
    if(!keys[option])continue;
    const prefix=option==='2fa'?'twoFactor':option;
    for(const field of [`${prefix}Status`,`${prefix}Error`])if(field in payload)next[field]=payload[field];
    const key=keys[option];
    if(key==='screenshotUrl'){if(payload[key])next[key]=payload[key];}
    else if(payload[`${key}Available`]){next[`${key}Available`]=true;next[`${key}JobId`]=jobId;}
  }
  return next;
}

const events = new EventSource('/api/events');
events.onmessage = (event) => {
  const payload = JSON.parse(event.data);
  if (['job_started','row_payment_confirmed','row_cancelled','row_failed','row_succeeded','additional_finished','job_finished','job_failed'].includes(payload.type)) scheduleHistoryRefresh();
  if (payload.summaryFailed) {
    const warning = $('#history-warning');
    warning.hidden = false;
    warning.textContent = '可读任务记录写入失败，请检查磁盘空间和权限。';
  }
  if (payload.archiveFailed) {
    const warning = $('#history-warning');
    warning.hidden = false;
    warning.textContent = '第 ' + (payload.index + 1) + ' 行历史保存异常，请保留原页面并立即导出结果。';
  }
  if (payload.taskMode === 'renewal') {
    document.dispatchEvent(new CustomEvent('renewal-event',{detail:payload}));
    return;
  }
  // 未启动任务的新导入只更新历史列表，其他批次的事件不能把当前行标成已付款。
  if (payload.jobId && (activeResultAccess ? payload.jobId !== activeResultAccess.jobId : !jobRunning)) return;
  $('#activity').textContent = payload.message || (payload.type === 'job_finished' ? '本批任务已结束' : '');
  if (payload.type === 'job_stop_requested') { stopRequested = true; renderRows(); }
  if (payload.type === 'job_finished' || payload.type === 'job_failed') {
    jobRunning = false; stopRequested = false;
    for (const state of rowStates) {
      state.rowStopRequested = false;
      state.purchaseRunning = false;
      if (state.additionalRunning) {
        for(const option of state.additionalRunning.split(',')){
          const prefix=option==='2fa'?'twoFactor':option;
          if(!['completed','already_enabled'].includes(state[`${prefix}Status`])){state[`${prefix}Status`]='failed';state[`${prefix}Error`]='附加任务中断，请单独重试';}
        }
        state.additionalStatus='failed';
        if (state.additionalRunning === 'accountCheck') state.reason='账号检查中断，未确认登录状态';
        if(!state.paymentConfirmed&&!state.paymentReviewRequired)state.status=state.additionalRunning === 'accountCheck' ? '失败' : '附加异常';
        state.additionalRunning = '';
      }
    }
    renderRows();
  }
  if (Number.isInteger(payload.index) && rowStates[payload.index]) {
    const previous = rowStates[payload.index];
    if (payload.type === 'row_stop_requested') previous.rowStopRequested = true;
    if (['row_succeeded', 'row_failed', 'row_cancelled', 'additional_finished'].includes(payload.type)) {
      previous.rowStopRequested = false;
      previous.purchaseRunning = false;
    }
    if (payload.type === 'row_payment_confirmed') {
      // 主任务在确认扣款时完成，所选附加项仍可继续运行或从本行终止。
      previous.paymentConfirmed = true;
      previous.paymentReviewRequired = false;
      previous.subscriptionType = payload.subscriptionType || previous.subscriptionType;
      previous.status = '已完成';
      previous.reason = '';
      previous.completedAt = payload.timestamp;
      failedIndexes = failedIndexes.filter(index => index !== payload.index);
    }
    if (['additional_started', 'additional_progress', 'additional_finished'].includes(payload.type)) {
      const options=payload.additionalOptions || (payload.option?[payload.option]:previous.additionalOptions||[]);
      const paid=Boolean(previous.paymentConfirmed);
      const finished=payload.type==='additional_finished';
      const checking=options.includes('accountCheck');
      const failed=payload.additionalStatus==='failed'||options.some(option=>(payload[`${option==='2fa'?'twoFactor':option}Status`]||previous[`${option==='2fa'?'twoFactor':option}Status`])==='failed');
      rowStates[payload.index]={...mergeAdditionalResult(previous,payload,options,payload.jobId),jobId:payload.jobId,
        paymentConfirmed:paid,executionMode:'additional',additionalOptions:options,
        reason:checking && finished && failed ? payload.accountCheckError || '账号检查失败' : '',
        additionalStatus:finished?(payload.additionalStatus||(failed?'failed':'completed')):'running',
        status:paid?'已完成':previous.paymentReviewRequired?'待核实':!finished?'执行中':payload.additionalStatus==='cancelled'?'已取消':failed?(checking?'失败':'附加异常'):'已完成',
        subscriptionType:paid||previous.paymentReviewRequired?previous.subscriptionType:'',
        additionalRunning:finished?'':options.join(','),completedAt:paid?previous.completedAt:finished?payload.timestamp:''};
    }
    // 保留每行本次执行的套餐快照，后续修改全局规格不能改写已完成账号的导出结果。
    if (payload.type === 'row_started' || payload.type === 'browser_started') {
      rowStates[payload.index] = {...previous, jobId:payload.jobId, status:'执行中',purchaseRunning:true,executionMode:'purchase',reason:'',completedAt:'',
        subscriptionType:payload.subscriptionType || previous.subscriptionType,
        additionalOptions:payload.additionalOptions || previous.additionalOptions};
    }
    if (payload.type === 'row_failed' && !previous.paymentConfirmed) {
      rowStates[payload.index] = {...previous, status:'失败', reason:payload.message || '未知异常', completedAt:payload.timestamp};
      failedIndexes = [...new Set([...failedIndexes, payload.index])];
    }
    if (payload.type === 'post_purchase_progress') {
      rowStates[payload.index]=mergeAdditionalResult(previous,payload,previous.additionalOptions||[],payload.jobId);
    }
    if (payload.type === 'row_succeeded') {
      rowStates[payload.index]={...mergeAdditionalResult(previous,payload,previous.additionalOptions||[],payload.jobId),paymentConfirmed:true,paymentReviewRequired:false,status:'已完成',reason:'',completedAt:previous.completedAt||payload.timestamp};
      failedIndexes = failedIndexes.filter((index) => index !== payload.index);
    }
    // 取消排队中的检查也要结束该行的检查状态，不覆盖原付款时间。
    if (payload.type === 'row_cancelled' && payload.purchase === false && previous.additionalOptions?.includes('accountCheck')) {
      previous.additionalStatus = 'cancelled';
    }
    if (payload.type === 'row_cancelled' && !previous.paymentConfirmed) {
      const review=payload.purchase===false?previous.paymentReviewRequired:Boolean(payload.paymentReviewRequired);
      rowStates[payload.index]={...previous,paymentReviewRequired:review,status:review?'待核实':'已取消',reason:payload.message||'排队任务已终止，未开始执行',completedAt:payload.timestamp};
      failedIndexes = failedIndexes.filter((index) => index !== payload.index);
    }
    if (payload.type === 'payment_confirmation_required') {
      rowStates[payload.index] = {...previous, status:'待人工支付', reason:''};
      failedIndexes = failedIndexes.filter((index) => index !== payload.index);
    }
    renderRows();
  }
  if (['post_purchase_progress', 'row_succeeded', 'additional_progress', 'additional_finished', 'job_finished'].includes(payload.type)) {
    void refreshPrivateResults().catch(error => { $('#activity').textContent = error.message; });
  }
  if (payload.type === 'plans_discovered' && Array.isArray(payload.plans)) {
    $('#discovered-plans').hidden = false;
    $('#discovered-plans').innerHTML = `<span>浏览器识别到的个人版套餐：</span> ${payload.plans.map((plan) => `<b>${escapeHtml(plan.title)}</b>`).join(' · ')}`;
  }

};

function hideReasonZoom() {
  const zoom = $('#reason-zoom');
  zoom.hidden = true;
  $('#reason-text').textContent = '';
  $('#reason-copy-status').textContent = '';
}
function hideScreenshotZoom() {
  const zoom = $('#screenshot-zoom');
  zoom.hidden = true;
  const image = zoom.querySelector('img');
  if (image) image.removeAttribute('src');
}
function showReasonZoom(text) {
  hideScreenshotZoom();
  const zoom = $('#reason-zoom');
  zoom.hidden = false;
  $('#reason-text').textContent = text;
  $('#reason-copy-status').textContent = '';
}
$('#copy-reason').addEventListener('click', async () => {
  const text = $('#reason-text').textContent;
  try {
    await navigator.clipboard.writeText(text);
    if ($('#reason-text').textContent === text) $('#reason-copy-status').textContent = '已复制';
  } catch {
    if ($('#reason-text').textContent === text) $('#reason-copy-status').textContent = '复制失败，请选中文字后按 Ctrl+C / ⌘C';
  }
});
function showScreenshotZoom(url) {
  hideReasonZoom();
  const zoom = $('#screenshot-zoom');
  const image = zoom.querySelector('img');
  image.src = url;
  zoom.hidden = false;
}
async function copyScreenshot(url, button) {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error('截图已失效，请使用该行的截图按钮重新截图');
    const blob = await response.blob();
    const png = blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    button.textContent = '已复制';
    $('#activity').textContent = '截图已复制到剪贴板';
    setTimeout(() => { button.textContent = '复制'; }, 1600);
  } catch (error) {
    button.textContent = '复制失败';
    $('#activity').textContent = error.message || '复制截图失败';
    setTimeout(() => { button.textContent = '复制'; }, 1600);
  }
}
$('#task-body').addEventListener('click', (event) => {
  const stopButton = event.target.closest('[data-stop-index]');
  if (stopButton) {
    event.stopPropagation();
    if (!stopButton.disabled) void stopRow(Number(stopButton.getAttribute('data-stop-index')));
    return;
  }
  const additionalButton = event.target.closest('[data-additional]');
  if (additionalButton) {
    event.stopPropagation();
    if (!additionalButton.disabled) void startAdditional(Number(additionalButton.dataset.rowIndex), additionalButton.dataset.additional);
    return;
  }
  const retryButton = event.target.closest('[data-retry-index]');
  if (retryButton) {
    event.stopPropagation();
    const index = Number(retryButton.getAttribute('data-retry-index'));
    if (!Number.isInteger(index) || !rows[index] || !canRetryRow(index)) return;
    // 单行重试只提交当前行，复用首次绑定的账号、卡和地址，不借用其他行。
    startJob([{...rows[index], __uiIndex:index}]);
    return;
  }
  const continueButton = event.target.closest('[data-continue-index]');
  if (continueButton) {
    event.stopPropagation();
    if (!continueButton.disabled) void startFromRow(Number(continueButton.getAttribute('data-continue-index')));
    return;
  }
  const invoiceButton=event.target.closest('[data-save-invoice]');
  if(invoiceButton){void saveInvoice(Number(invoiceButton.getAttribute('data-save-invoice')));return;}
  const copyButton = event.target.closest('[data-copy-screenshot]');
  if (copyButton) {
    event.stopPropagation();
    const url = copyButton.getAttribute('data-copy-screenshot') || '';
    if (!url || copyButton.disabled) return;
    copyScreenshot(url, copyButton);
    return;
  }
  const shot = event.target.closest('[data-screenshot]');
  if (shot) {
    event.stopPropagation();
    showScreenshotZoom(shot.getAttribute('data-screenshot') || '');
    return;
  }
  const cell = event.target.closest('[data-reason]');
  if (!cell) return;
  event.stopPropagation();
  showReasonZoom(cell.getAttribute('data-reason') || '');
});
document.addEventListener('click', (event) => {
  if (event.target.closest('#reason-zoom') || event.target.closest('[data-reason]') || event.target.closest('[data-screenshot]') || event.target.closest('[data-copy-screenshot]') || event.target.closest('#screenshot-zoom')) return;
  hideReasonZoom();
  hideScreenshotZoom();
});
function selectedPlan() {
  return rechargeType !== 'google-incognito'
    ? {planAmount:document.querySelector('input[name="planAmount"]:checked').value}
    : {multiplier:document.querySelector('input[name="multiplier"]:checked').value};
}
function selectedSubscriptionType() {
  const plan = selectedPlan();
  return `${$('#product').value} / ${plan.planAmount ? `$${plan.planAmount} / 月` : plan.multiplier}`;
}
$('#export-results').addEventListener('click', async () => {
  if (!rows.length || exportRunning) return;
  exportRunning = true;
  renderRows();
  const sourceRows = rows;
  try {
    try { await refreshPrivateResults(); }
    catch (error) { $('#activity').textContent = error.message; return; }
    if (sourceRows !== rows) { $('#activity').textContent = '任务列表已更换，请重新导出'; return; }
    // 补取私有结果后固定快照，后续 SSE、重试或重新导入不能使图片与账号跨行错配。
    const exportRows = rows.map(row => ({...row}));
    const exportStates = exportRows.map((_, index) => ({...rowStates[index]}));
    $('#activity').textContent = '正在生成 Excel 并嵌入截图…';
    const {blob, imageCount, missingImages} = await buildResultsExcel(exportRows, exportStates, purchaseSelected()?selectedSubscriptionType():'');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `gpt-results-${new Date().toISOString().replace(/[:.]/g, '-')}.xlsx`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    $('#activity').textContent = `已导出 ${exportRows.length} 条任务和 ${imageCount} 张截图（Excel）` +
      (missingImages.length ? `；第 ${missingImages.join('、')} 条截图不可用，已在文件中标明` : '；CPA / 2FA 已保存，请同时查看各项状态');
  } catch (error) {
    // 不显示库异常中的单元格原文，防止 CPA、Key 或密码进入页面错误消息。
    $('#activity').textContent = error.exportMessage || 'Excel 导出失败，当前页面结果仍保留，请重试';
  } finally {
    exportRunning = false;
    renderRows();
  }
});
async function saveInvoice(index) {
  const state=rowStates[index];
  const profileId=rows[index]?.[profileField()];
  const jobId=state?.invoiceFileNameLoadedJobId||state?.invoiceFileNameJobId||state?.jobId;
  const access=resultAccesses.find(item=>item.jobId===jobId);
  if(!access||!state?.invoiceFileName)return;
  try{
    const response=await fetch(`/api/jobs/${jobId}/invoices/${index}`,{headers:{Authorization:`Bearer ${access.resultToken}`},cache:'no-store'});
    if(!response.ok)throw new Error('发票读取失败，请单独重新下载');
    const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');
    link.href=url;link.download=`invoice-${profileId || index + 1}.pdf`;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    $('#activity').textContent='发票 PDF 已保存';
  }catch(error){$('#activity').textContent=error.message;}
}

async function startAdditional(index, option) {
  if (!canRunAdditional(index) || !additionalLabels[option]) return;
  const sourceRows = rows;
  // 先补取旧批次的秘密再开始新任务，跨批次结果按字段分别归属。
  try { await refreshPrivateResults(); }
  catch (error) { $('#activity').textContent = error.message; return; }
  if (sourceRows !== rows || !canRunAdditional(index)) return;
  const row = rows[index];
  const previousAccess = activeResultAccess;
  jobRunning = true;
  activeResultAccess = null;
  rowStates[index] = {...rowStates[index], additionalRunning:option,executionMode:'additional'};
  renderRows();
  try {
    const response = await fetch('/api/jobs/additional', {method:'POST', headers:await historyHeaders(), redirect:'error',
      body:JSON.stringify({option, rechargeType, row:{[profileField()]:row[profileField()], email:row.email, __uiIndex:index,
        ...(option==='2fa'&&row.mailAccess?{mailAccess:row.mailAccess}:{})},
        ...browserConnection(),
        ...(option==='2fa'?{verificationPassword:settings.verificationPassword}:{})})});
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '附加任务启动失败');
    activeResultAccess = {jobId:body.jobId, resultToken:body.resultToken};
    rememberHistoryRows(body.jobId, [{...row,__uiIndex:index}]);
    resultAccesses.push(activeResultAccess);
    rowStates[index].jobId = body.jobId;
    void refreshPrivateResults().catch(error => { $('#activity').textContent = error.message; });
  } catch (error) {
    activeResultAccess = previousAccess;
    jobRunning = false;
    rowStates[index].additionalRunning = '';
    $('#activity').textContent = error.message;
    renderRows();
  }
}

async function startJob(taskRows) {
  if (jobRunning || !taskRows.length) return;
  if(!hasExecutionSelection()){$('#validation').hidden=false;$('#validation').textContent='请至少选择充值或一个附加功能';return;}
  const rowsSnapshot=rows;
  try{await refreshPrivateResults();}catch(error){$('#activity').textContent=error.message;return;}
  if(jobRunning||rows!==rowsSnapshot)return;
  const purchase=purchaseSelected(),additionalOptions=selectedAdditionalOptions();
  if(!purchase&&!additionalOptions.length)return;
  if (additionalOptions.includes('accountCheck') && (purchase || additionalOptions.length !== 1)) {
    $('#activity').textContent = '请单独勾选账号检查';
    return;
  }
  activeResultAccess = null;
  const subscriptionType=purchase?selectedSubscriptionType():'';
  taskRows=taskRows.map((row,index)=>({...row,__uiIndex:row.__uiIndex??index})).filter(row=>canRetryRow(row.__uiIndex));
  if(!taskRows.length)return;
  for (const row of taskRows) {
    const previous = rowStates[row.__uiIndex] || {};
    rowStates[row.__uiIndex] = {...previous, status:previous.paymentConfirmed?'已完成':'待执行',
      completedAt:previous.paymentConfirmed?previous.completedAt:'', executionMode:purchase?'purchase':'additional',
      ...(additionalOptions.includes('accountCheck') ? {additionalStatus:'pending', reason:''} : {}),
      additionalOptions, subscriptionType:purchase?subscriptionType:(previous.paymentConfirmed||previous.paymentReviewRequired?previous.subscriptionType:'')};
  }
  // 只执行附加功能时不传卡资料或 Billing 地址，后台也再次剔除；不把所选充值金额当成已订阅套餐。
  const fingerprint = rechargeType !== 'google-incognito';
  const idField = profileField();
  const purchaseRows = fingerprint&&!additionalOptions.includes('2fa')
    ? taskRows.map(({mailAccess:_ignored,...row})=>row) : taskRows;
  const input={rows:purchase?purchaseRows:taskRows.map(row=>({[idField]:row[idField],email:row.email,__uiIndex:row.__uiIndex,
    ...(additionalOptions.includes('2fa')&&row.mailAccess?{mailAccess:row.mailAccess}:{})})),
    purchase,concurrency:Number($('#concurrency').value),rechargeType,additionalOptions,...browserConnection(),
    ...(fingerprint&&additionalOptions.includes('2fa')?{verificationPassword:settings.verificationPassword}:{}),
    ...(purchase?{product:$('#product').value,...selectedPlan()}:{})};
  jobRunning = true;
  stopRequested = false;
  renderRows();
  $('#activity').textContent = '正在启动任务';
  try {
    const response = await fetch('/api/jobs', {method:'POST', headers:await historyHeaders(), redirect:'error', body:JSON.stringify(input)});
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '任务启动失败');
    activeResultAccess = {jobId:body.jobId, resultToken:body.resultToken};
    rememberHistoryRows(body.jobId, taskRows);
    resultAccesses.push(activeResultAccess);
    for (const row of taskRows) rowStates[row.__uiIndex] = {...rowStates[row.__uiIndex], jobId:body.jobId};
    void refreshPrivateResults().catch(error => { $('#activity').textContent = error.message; });
  } catch (error) {
    jobRunning = false;
    stopRequested = false;
    $('#validation').hidden = false;
    $('#validation').textContent = error.message || '任务启动失败';
    renderRows();
  }
}

document.addEventListener('change', ({target}) => {
  if (target?.id !== 'purchase-option' && target?.name !== 'additionalOptions') return;
  // 切到只读检查时清除充值及其他勾选。离开检查模式也不自动恢复充值。
  if (target.checked && target.id === 'account-check-option') {
    $('#purchase-option').checked = false;
    for (const option of document.querySelectorAll('input[name=additionalOptions]')) option.checked = option === target;
  } else if (target.checked) {
    $('#account-check-option').checked = false;
  }
  renderRows();
});

$('#start').addEventListener('click', () => startJob(rows));
$('#retry-failed').addEventListener('click', () => { const retryRows = retryIndexes().map((index) => ({...rows[index], __uiIndex:index})); if (retryRows.length) startJob(retryRows); });
$('#stop-all').addEventListener('click', async () => {
  stopRequested = true;
  renderRows();
  const response = await fetch('/api/jobs/stop', {method:'POST'});
  if (!response.ok) {
    stopRequested = false;
    renderRows();
    $('#validation').hidden = false;
    $('#validation').textContent = '终止排队任务失败';
  }
});
renderBillingStates();
