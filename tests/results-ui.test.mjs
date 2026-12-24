import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { buildResultsExcel } from '../public/task-excel.js';
import { parseCsv } from '../public/csv.js';
import { BROWSER_SERIAL_COLUMN, browserNames, browserConnection as connectionFor, moreLoginDefaultBase } from '../public/browser-selection.js';
import '../public/vendor/exceljs-4.4.0.min.js';
import { buildResultsRows, twoFactorStatusText, cpaStatusText, invoiceStatusText } from '../public/task-export.js';

const source = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '');
function uiFixture() {
  const elements = new Map();
  const handlers = new Map();
  let downloaded;
  let downloadedName;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {value:'', textContent:'', children:[],
      classList:{toggle(){}}, addEventListener(name, callback){handlers.set(`${selector}:${name}`, callback);}, prepend(item){this.children.unshift(item);},
      selectedOptions:[{textContent:'Oregon'}],
    });
    return elements.get(selector);
  };
  element('#product').value = 'Pro';
  element('input[name="planAmount"]:checked').value = '200';
  const options = [{name:'additionalOptions', value:'2fa', checked:true}];
  const reads = [];
  const context = vm.createContext({
    BROWSER_SERIAL_COLUMN, browserNames, connectionFor, moreLoginDefaultBase, setBrowserSelectionBusy(){},
    parseCsv, buildResultsRows, buildResultsExcel:(...args)=>buildResultsExcel(...args, {ExcelJS:globalThis.ExcelJS}), twoFactorStatusText, cpaStatusText, invoiceStatusText, console, setTimeout, Blob,
    URL:{createObjectURL:blob => {downloaded = blob; return 'blob:fixture';}, revokeObjectURL(){}},
    localStorage:{getItem:() => null, setItem:() => {throw Error('不应写入设置');}},
    document:{querySelector:element, querySelectorAll:selector => selector === 'input[name="additionalOptions"]:checked' ? options : [],
      addEventListener(){}, createElement:() => ({textContent:'', click(){downloadedName=this.download;}})},
    EventSource:class {}, historyHeaders:()=>({'Content-Type':'application/json','X-History-Key':'f'.repeat(64)}), loadRecentHistory(){}, scheduleHistoryRefresh(){}, rememberHistoryRows(){},
    fetch:async (url, init) => {
      if (url === '/api/logs') return {ok:true, json:async () => []};
      if (url === '/api/jobs') return {ok:true, json:async () => ({jobId:'fixture-job', resultToken:'fixture-token'})};
      reads.push({url, init});
      return {ok:true, json:async () => [{index:0, twoFactorKey:'JBSWY3DPEHPK3PXP'}]};
    },
  });
  vm.runInContext(source, context);
  return {context, elements, reads, handlers, download:() => downloaded, downloadName:()=>downloadedName};
}

test('导出按钮补取私有 Key 后下载包含原始卡号的 xlsx，并恢复按钮可用状态', async () => {
  const {context, handlers, download, downloadName, elements} = uiFixture();
  vm.runInContext("rows=[{email:'fixture@example.invalid',adsPowerSerialNumber:'00001',cardNumber:'0001234567890123456'}];rowStates.push({jobId:'one',twoFactorKeyAvailable:true,twoFactorStatus:'completed'});resultAccesses=[{jobId:'one',resultToken:'fixture'}]",context);
  await handlers.get('#export-results:click')();
  assert.match(downloadName(), /^gpt-results-.*\.xlsx$/);
  const workbook = new globalThis.ExcelJS.Workbook();
  await workbook.xlsx.load(await download().arrayBuffer());
  assert.equal(workbook.worksheets[0].getCell('E2').value, 'JBSWY3DPEHPK3PXP');
  assert.equal(workbook.worksheets[0].getCell('F2').value, '00001');
  assert.equal(workbook.worksheets[0].getCell('N2').value, '0001234567890123456');
  assert.equal(elements.get('#export-results').disabled, false);
  assert.match(elements.get('#activity').textContent, /1 条任务和 0 张截图/);
});

test('导出期间重复点击不重复生成，异步结果使用固定账号和截图快照', async () => {
  const {context, handlers, elements} = uiFixture();
  vm.runInContext("rows=[{email:'first@example.invalid'}];rowStates.push({screenshotUrl:'/api/screenshots/first.png'})",context);
  let release, ready, captured, calls=0;
  const started = new Promise(resolve=>{ready=resolve;});
  context.buildResultsExcel = (rows, states)=>{
    calls++;captured={rows,states};ready();
    return new Promise(resolve=>{release=()=>resolve({blob:new Blob(['fixture']),imageCount:1,missingImages:[]});});
  };
  const work=handlers.get('#export-results:click')();
  await started;
  await handlers.get('#export-results:click')();
  vm.runInContext("rowStates[0].screenshotUrl='/api/screenshots/new.png';rows=[{email:'new@example.invalid'}];renderRows()",context);
  assert.equal(elements.get('#export-results').disabled, true);
  assert.equal(captured.rows[0].email, 'first@example.invalid');
  assert.equal(captured.states[0].screenshotUrl, '/api/screenshots/first.png');
  release();await work;
  assert.equal(calls,1);
  assert.equal(elements.get('#export-results').disabled, false);
});

test('导出错误恢复按钮且不泄露库错误里的凭据，私有结果读取失败不下载空结果', async () => {
  const {context, handlers, download, elements} = uiFixture();
  vm.runInContext("rows=[{email:'fixture@example.invalid'}];rowStates.push({})",context);
  context.buildResultsExcel=async()=>{throw new Error('SECRET-LIBRARY-ERROR');};
  await handlers.get('#export-results:click')();
  assert.match(elements.get('#activity').textContent,/Excel 导出失败/);
  assert.ok(!elements.get('#activity').textContent.includes('SECRET'));
  assert.equal(elements.get('#export-results').disabled,false);
  vm.runInContext("rowStates[0]={jobId:'one',twoFactorKeyAvailable:true};resultAccesses=[{jobId:'one',resultToken:'fixture'}]",context);
  context.fetch=async()=>({ok:false});
  await handlers.get('#export-results:click')();
  assert.match(elements.get('#activity').textContent,/私有结果读取失败/);
  assert.equal(download(),undefined);
});

test('验证密码由本地设置保存，只传给 2FA，不写入结果 Excel，保留已有配置', async () => {
  const {context, handlers, elements} = uiFixture();
  let saved;
  context.localStorage = {getItem:()=>JSON.stringify({custom:'keep'}), setItem:(_key,value)=>{saved=JSON.parse(value);}};
  vm.runInContext("loadSettingsForm(); $('#settings-dialog').close=()=>{}; $('#verification-password').value=' fixture-password ';", context);
  handlers.get('#settings-form:submit')({preventDefault(){}});
  assert.equal(saved.verificationPassword, ' fixture-password ');
  assert.equal(saved.custom, 'keep');
  let posted;
  context.fetch = async (_url,init) => {posted=JSON.parse(init.body);return{ok:true,json:async()=>({jobId:'fixture',resultToken:'token'})};};
  vm.runInContext("rows=[{adsPowerSerialNumber:'fixture',email:'fixture@example.invalid'}];rowStates.push({});",context);
  await vm.runInContext("startAdditional(0,'2fa')",context);
  assert.equal(posted.verificationPassword,' fixture-password ');
  assert.equal('password' in posted.row,false);
  assert.ok(!vm.runInContext('JSON.stringify(buildResultsRows(rows,rowStates))',context).includes('fixture-password'));
  vm.runInContext('jobRunning=false',context);
  await vm.runInContext("startAdditional(0,'cpa')",context);
  assert.equal('verificationPassword' in posted,false);
  assert.ok(!(elements.get('#events')?.children || []).some(item=>item.textContent.includes('fixture-password')));
});

test('AdsPower F 列 mailAccess 可选，旧五列按表头导入且忽略密码', async () => {
  const {context, handlers, download, elements} = uiFixture();
  handlers.get('#download-template:click')({preventDefault(){}});
  const template = await download().text();
  assert.deepEqual(Buffer.from(await download().arrayBuffer()), await readFile(new URL('../gpt-upgrade-template.csv', import.meta.url)));
  context.csv = template;
  const imported = JSON.parse(vm.runInContext("JSON.stringify(csvRows(csv, 'ads'))", context));
  assert.deepEqual(Object.keys(imported[0]), ['adsPowerSerialNumber', 'email', 'cardNumber', 'expires_at', 'cvv', 'mailAccess']);
  assert.equal(imported[0].expires_at, '0931');
  context.csv = '\uFEFFcvv,email,password,cardNumber,adsPowerSerialNumber,expires_at\r\n123,name@example.com,"SECRET,IGNORED",4111111111111111,10001,0931\r\n';
  const legacy = JSON.parse(vm.runInContext("JSON.stringify(csvRows(csv, 'ads'))", context));
  assert.deepEqual(legacy, imported);
  vm.runInContext("rows = csvRows(csv, 'ads'); renderRows()", context);
  assert.equal(elements.get('#password-heading').hidden, true);
  assert.ok(!elements.get('#task-body').innerHTML.includes('SECRET'));
  let posted;
  context.fetch = async (_url, init) => {posted = JSON.parse(init.body); return {ok:true, json:async () => ({jobId:'five', resultToken:'fixture'})};};
  await vm.runInContext('startJob(rows)', context);
  assert.deepEqual(posted.rows[0], {...imported[0], __uiIndex:0});
  assert.ok(!template.includes('password'));
});

test('F 列按当前行导入且只随该行 2FA 按钮请求发送，不进入截图请求或结果导出',async()=>{
  const {context}=uiFixture();
  context.csv='adsPowerSerialNumber,email,cardNumber,expires_at,cvv,mailAccess\r\n14714,first@example.invalid,,,,first@example.invalid----fixture-a\r\n14715,second@example.invalid,,,,second@example.invalid----fixture-b';
  vm.runInContext("rows=csvRows(csv,'ads');rowStates.push({},{});renderRows()",context);
  let posted;
  context.fetch=async(_url,init)=>{if(init?.body){posted=JSON.parse(init.body);return{ok:true,json:async()=>({jobId:'fixture',resultToken:'fixture'})};}return{ok:true,json:async()=>[]};};
  await vm.runInContext("startAdditional(1,'2fa')",context);
  assert.equal(posted.row.mailAccess,'second@example.invalid----fixture-b');
  assert.equal(posted.row.adsPowerSerialNumber,'14715');
  assert.ok(!JSON.stringify(posted).includes('fixture-a'));
  vm.runInContext("jobRunning=false;rowStates[1].additionalRunning=''",context);
  await vm.runInContext("startAdditional(0,'screenshot')",context);
  assert.equal(posted.row.mailAccess,undefined);
  assert.ok(!vm.runInContext('JSON.stringify(buildResultsRows(rows,rowStates))',context).includes('----fixture'));
});

test('前端从对应批次私有接口取得 Key，完成事件不清空 Key，日志不含 Key，离线仍可导出', async () => {
  const {context, elements, reads} = uiFixture();
  vm.runInContext("rows = [{email:'fixture@example.invalid', password:'fixture', adsPowerSerialNumber:'fixture'}]; rowStates.push({});", context);
  await vm.runInContext('startJob(rows)', context);
  context.payload = {jobId:'fixture-job', index:0, type:'post_purchase_progress',
    twoFactorStatus:'pending', twoFactorKeyAvailable:true, twoFactorKeyArchived:true, message:'附加任务结果已更新'};
  vm.runInContext('events.onmessage({data:JSON.stringify(payload)})', context);
  await vm.runInContext('refreshPrivateResults()', context);
  assert.equal(vm.runInContext('rowStates[0].twoFactorKey', context), 'JBSWY3DPEHPK3PXP');
  assert.equal(reads[0].url, '/api/jobs/fixture-job/results');
  assert.equal(reads[0].init.headers.Authorization, 'Bearer fixture-token');
  context.payload = {...context.payload, type:'row_succeeded', twoFactorStatus:'completed'};
  vm.runInContext('events.onmessage({data:JSON.stringify(payload)})', context);
  context.fetch = async () => { throw Error('服务已关闭'); };
  await vm.runInContext('refreshPrivateResults()', context);
  const csv = vm.runInContext('JSON.stringify(buildResultsRows(rows, rowStates))', context);
  assert.ok(csv.includes('JBSWY3DPEHPK3PXP'));
  assert.ok(csv.includes('已启用，密钥已存入历史'));
  assert.ok(!elements.get('#activity').textContent.includes('JBSWY3DPEHPK3PXP'));
  assert.equal(vm.runInContext('canRetryRow(0)', context), false);
});

test('旧批次仍在拉取 Key 时开始新批次，不把旧行号的 Key 写入新任务', async () => {
  const {context} = uiFixture();
  vm.runInContext("rows = [{email:'fixture@example.invalid'}]; rowStates.push({jobId:'old', twoFactorKeyAvailable:true}); resultAccesses = [{jobId:'old', resultToken:'token'}];", context);
  let deliver;
  let ready;
  const reading = new Promise(resolve => { ready = resolve; });
  context.fetch = async () => ({ok:true, json:() => new Promise(resolve => {deliver = resolve; ready();})});
  const refresh = vm.runInContext('refreshPrivateResults()', context);
  await reading;
  vm.runInContext("rowStates[0] = {jobId:'new'}", context);
  deliver([{index:0, twoFactorKey:'JBSWY3DPEHPK3PXP'}]);
  await refresh;
  assert.equal(vm.runInContext('rowStates[0].twoFactorKey', context), undefined);
});

test('前端补取 CPA 保留已有 Key，结果不进入 DOM 日志且可离线导出', async () => {
  const {context, elements} = uiFixture();
  vm.runInContext("rows = [{email:'fixture@example.invalid'}]; rowStates.push({jobId:'a', twoFactorKey:'fixture-key', cpaJsonAvailable:true, cpaStatus:'completed'}); resultAccesses = [{jobId:'a', resultToken:'token'}];", context);
  const cpaJson = JSON.stringify({access_token:'fixture-access'});
  context.fetch = async () => ({ok:true, json:async () => [{index:0, cpaJson}]});
  await vm.runInContext('refreshPrivateResults()', context);
  assert.equal(vm.runInContext('rowStates[0].cpaJson', context), cpaJson);
  assert.equal(vm.runInContext('rowStates[0].twoFactorKey', context), 'fixture-key');
  assert.ok(!elements.get('#task-body').innerHTML.includes('fixture-access'));
  context.fetch = async () => { throw Error('服务已关闭'); };
  await vm.runInContext('refreshPrivateResults()', context);
  assert.ok(vm.runInContext('JSON.stringify(buildResultsRows(rows, rowStates))', context).includes('fixture-access'));
});

test('独立 CPA 重试不传卡资料、不清空其他结果，失败保留旧秘密，成功替换当前 CPA', async () => {
  const {context} = uiFixture();
  vm.runInContext("rows = [{adsPowerSerialNumber:'paid',email:'fixture@example.invalid',password:'fixture',cardNumber:'MUST-NOT-SEND',billingCity:'MUST-NOT-SEND'}]; rowStates.push({status:'已完成',paymentConfirmed:true,jobId:'old',twoFactorKey:'old-key',cpaJson:'old-cpa',screenshotUrl:'/old.png'});",context);
  let posted, remembered;
  context.rememberHistoryRows = (id, rows) => { remembered = [id,rows[0].__uiIndex,rows[0].cardNumber]; };
  context.fetch = async (url,init) => {
    if (url === '/api/jobs/additional') { posted = JSON.parse(init.body); return {ok:true,json:async()=>({jobId:'extra',resultToken:'token'})}; }
    return {ok:true,json:async()=>[{index:0,cpaJson:'new-cpa'}]};
  };
  await vm.runInContext("startAdditional(0,'cpa')",context);
  assert.deepEqual(remembered, ['extra',0,'MUST-NOT-SEND']);
  assert.ok(!JSON.stringify(posted).includes('MUST-NOT-SEND'));
  assert.ok(!('password' in posted.row));
  context.payload={type:'additional_finished',jobId:'extra',index:0,option:'cpa',cpaStatus:'failed',cpaError:'授权未完成',cpaJsonAvailable:false};
  vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
  assert.equal(vm.runInContext('rowStates[0].cpaJson',context),'old-cpa');
  assert.equal(vm.runInContext('rowStates[0].twoFactorKey',context),'old-key');
  assert.equal(vm.runInContext('rowStates[0].screenshotUrl',context),'/old.png');
  assert.equal(vm.runInContext('rowStates[0].status',context),'已完成');
  context.payload={...context.payload,cpaStatus:'completed',cpaError:'',cpaJsonAvailable:true};
  vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
  await vm.runInContext('refreshPrivateResults()',context);
  assert.equal(vm.runInContext('rowStates[0].cpaJson',context),'new-cpa');
  assert.equal(vm.runInContext('canRetryRow(0)',context),false);
});

test('重新导入已付款窗口从待执行开始，本页忽略旧批次的付款事件', async () => {
  const {context,handlers,elements}=uiFixture();
  context.crypto={getRandomValues:array=>array.fill(0)};
  const requests=[];
  context.fetch=async url=>{
    requests.push(url);
    return {ok:true,json:async()=>({jobId:'new-job',resultToken:'fixture'})};
  };
  vm.runInContext("rows=[{adsPowerSerialNumber:'paid'}];rowStates.push({paymentConfirmed:true,status:'已完成'});",context);
  const file={name:'fixture.csv',text:async()=> 'adsPowerSerialNumber,email\npaid,fixture@example.invalid'};
  await handlers.get('#csv-file:change')({target:{files:[file],value:'fixture.csv'}});
  assert.deepEqual(requests,[]);
  vm.runInContext("events.onmessage({data:JSON.stringify({type:'row_payment_confirmed',jobId:'old-job',index:0})})",context);
  assert.match(elements.get('#task-body').innerHTML,/<td>待执行<\/td>/);
  assert.equal(vm.runInContext('canRunAdditional(0)',context),true);
  assert.equal(vm.runInContext('canRetryRow(0)',context),true);
  await vm.runInContext('startJob(rows)',context);
  assert.deepEqual(requests,['/api/jobs']);
});

test('切换比特浏览器后导入窗口 ID，并仅发送比特设置和对应窗口资料', async () => {
  const {context,handlers,download,downloadName,elements} = uiFixture();
  const stored = new Map([['gpt-upgrade-settings',JSON.stringify({apiKey:'fixture-ads',other:'keep'})]]);
  context.localStorage = {getItem:key=>stored.get(key),setItem:(key,value)=>stored.set(key,value)};
  vm.runInContext("settings.apiKey='fixture-ads';loadSettingsForm();$('#settings-dialog').close=()=>{};$('#bitbrowser-api-key').value='fixture-bit';",context);
  handlers.get('#settings-form:submit')({preventDefault(){}});
  const settings = JSON.parse(stored.get('gpt-upgrade-settings'));
  assert.equal(settings.bitApiBase,'http://127.0.0.1:54345');
  assert.equal(settings.bitApiKey,'fixture-bit');
  assert.equal(settings.apiKey,'fixture-ads');
  assert.equal(settings.other,'keep');
  handlers.get('#recharge-type:change')({target:{value:'bit'}});
  handlers.get('#download-template:click')({preventDefault(){}});
  assert.deepEqual(Buffer.from(await download().arrayBuffer()),await readFile(new URL('../gpt-upgrade-template.csv', import.meta.url)));
  assert.equal(downloadName(),'gpt-upgrade-template.csv');
  context.crypto = {getRandomValues:array=>array.fill(0)};
  let posted;
  context.fetch = async (url, init) => {
    assert.equal(url,'/api/jobs');
    posted = JSON.parse(init.body);
    return {ok:true,json:async()=>({jobId:'bit',resultToken:'fixture'})};
  };
  const file={name:'bit.csv',text:async()=> 'ID,email,cardNumber,expires_at,cvv\nbit-window,fixture@example.invalid,fixture-card,0931,fixture-cvv'};
  await handlers.get('#csv-file:change')({target:{files:[file],value:'bit.csv'}});
  assert.match(elements.get('#file-name').textContent,/比特浏览器/);
  assert.equal(elements.get('#profile-heading').textContent,'比特窗口 ID / 序号');
  assert.match(elements.get('#task-body').innerHTML,/<td>bit-window<\/td>/);
  assert.equal(vm.runInContext('canRetryRow(0)',context),true);
  vm.runInContext("$('#purchase-option').checked=true",context);
  await vm.runInContext('startJob(rows)',context);
  assert.equal(posted.rechargeType,'bit');
  assert.equal(posted.apiKey,'fixture-bit');
  assert.equal(posted.rows[0].bitBrowserId,'bit-window');
  assert.equal(posted.rows[0].adsPowerSerialNumber,undefined);
  assert.equal(posted.planAmount,'200');
  assert.equal(vm.runInContext('buildResultsRows(rows,rowStates)[0][5]',context),'比特窗口 ID / 序号');
  assert.equal(vm.runInContext('buildResultsRows(rows,rowStates)[1][5]',context),'bit-window');
});

test('比特浏览器模板可省略窗口标识列，由服务端按邮箱匹配', async () => {
  const {context,handlers,elements} = uiFixture();
  handlers.get('#recharge-type:change')({target:{value:'bit'}});
  context.crypto = {getRandomValues:array=>array.fill(0)};
  let posted;
  context.fetch = async (url, init) => {
    assert.equal(url,'/api/jobs');
    posted = JSON.parse(init.body);
    return {ok:true,json:async()=>({jobId:'bit-by-email',resultToken:'fixture'})};
  };
  const file={name:'bit.csv',text:async()=> 'email,cardNumber,expires_at,cvv\nfixture@example.invalid,fixture-card,0931,fixture-cvv'};
  await handlers.get('#csv-file:change')({target:{files:[file],value:'bit.csv'}});
  assert.match(elements.get('#task-body').innerHTML,/<td>按邮箱匹配<\/td>/);
  await vm.runInContext('startJob(rows)',context);
  assert.equal(posted.rows[0].bitBrowserId,'');
  assert.equal(posted.rows[0].email,'fixture@example.invalid');
});

test('从本行继续按顺序提交当前及后续可执行行，保留原行号和绑定资料，跳过付款成功', async () => {
  const {context,elements}=uiFixture();
  context.fixtureRows=Array.from({length:7},(_,index)=>({adsPowerSerialNumber:String(100+index),
    email:`fixture-${index}@example.invalid`,cardNumber:`card-${index}`,expires_at:'0931',cvv:'fixture',
    billingAddressLine1:`address-${index}`,billingCity:`city-${index}`,billingCountry:'US'}));
  vm.runInContext("rows=fixtureRows;rowStates.push({status:'失败'}, {status:'已完成'}, {status:'失败'}, {status:'已完成',cpaJson:'saved-cpa'}, {status:'已取消'}, {}, {status:'失败',paymentConfirmed:true,twoFactorKey:'saved-key'});renderRows();",context);
  vm.runInContext("$('#concurrency').value='3'",context);
  let posted, remembered;
  context.rememberHistoryRows = (id, rows) => { remembered = [id,Array.from(rows, row => [row.__uiIndex,row.cardNumber])]; };
  context.fetch=async(url,init)=>url==='/api/jobs'
    ? (posted=JSON.parse(init.body),{ok:true,json:async()=>({jobId:'continued',resultToken:'fixture'})})
    : {ok:true,json:async()=>[]};
  await vm.runInContext('startFromRow(2)',context);
  assert.deepEqual(remembered, ['continued',[[2,'card-2'],[4,'card-4'],[5,'card-5']]]);
  assert.deepEqual(posted.rows.map(row=>row.__uiIndex),[2,4,5]);
  assert.equal(posted.concurrency,3);
  assert.equal(posted.planAmount,'200');
  for(const row of posted.rows) assert.deepEqual(row,{...context.fixtureRows[row.__uiIndex],__uiIndex:row.__uiIndex});
  assert.equal(vm.runInContext('rowStates[0].status',context),'失败');
  assert.equal(vm.runInContext('rowStates[3].cpaJson',context),'saved-cpa');
  assert.equal(vm.runInContext('rowStates[6].twoFactorKey',context),'saved-key');
  assert.equal(vm.runInContext('canContinueFromRow(2)',context),false);
});

test('从本行继续紧跟重试；本行完成仍可从后续开始，没有可执行行或执行中则禁用', async () => {
  const {context,elements,handlers}=uiFixture();
  vm.runInContext("rows=[{adsPowerSerialNumber:'paid'},{adsPowerSerialNumber:'pending'},{adsPowerSerialNumber:'done'}];rowStates.push({status:'已完成',paymentConfirmed:true},{},{status:'已完成'});renderRows();",context);
  assert.equal(vm.runInContext('canContinueFromRow(0)',context),true);
  assert.equal(vm.runInContext('canContinueFromRow(2)',context),false);
  const html=elements.get('#task-body').innerHTML;
  assert.match(html,/data-retry-index="0"[^>]*>重试<\/button><button[^>]*data-continue-index="0"[^>]*>从本行继续/);
  assert.match(html,/data-continue-index="2"[^>]* disabled/);
  for(const index of [-1,3,NaN,1.5]) {
    context.index=index;
    assert.equal(vm.runInContext('canContinueFromRow(index)',context),false);
  }
  let clicked;
  context.startFromRow=index=>{clicked=index;};
  const button={disabled:false,getAttribute:()=> '1'};
  const target={closest:selector=>selector==='[data-continue-index]'?button:null};
  handlers.get('#task-body:click')({target,stopPropagation(){}});
  assert.equal(clicked,1);
  button.disabled=true;clicked=undefined;
  handlers.get('#task-body:click')({target,stopPropagation(){}});
  assert.equal(clicked,undefined);
  vm.runInContext('jobRunning=true;renderRows()',context);
  assert.equal(vm.runInContext('canContinueFromRow(0)',context),false);
  assert.match(elements.get('#task-body').innerHTML,/data-continue-index="0"[^>]* disabled/);
});

test('终止本行只对运行行开放，使用当前批次及原行号，重复点击只发送一次请求',async()=>{
  const {context,elements}=uiFixture();
  vm.runInContext("rows=[{},{},{}];rowStates.push({status:'待执行',jobId:'run'},{status:'执行中',purchaseRunning:true,jobId:'run'},{status:'已完成',jobId:'run'});jobRunning=true;activeResultAccess={jobId:'run',resultToken:'token'};renderRows();",context);
  assert.equal(vm.runInContext('canStopRow(0)',context),false);
  assert.equal(vm.runInContext('canStopRow(1)',context),true);
  assert.equal(vm.runInContext('canStopRow(2)',context),false);
  assert.match(elements.get('#task-body').innerHTML,/从本行继续<\/button><button[^>]*data-stop-index="1"[^>]*>终止本行/);
  let posted,deliver;
  context.fetch=async(url,init)=>{posted={url,init};await new Promise(resolve=>{deliver=resolve;});return {ok:true,json:async()=>({accepted:true})};};
  const stopping=vm.runInContext('stopRow(1)',context);
  assert.equal(vm.runInContext('canStopRow(1)',context),false);
  assert.equal(vm.runInContext('rowStates[1].rowStopRequested',context),true);
  await vm.runInContext('stopRow(1)',context);
  assert.equal(posted.url,'/api/jobs/run/rows/1/stop');assert.equal(posted.init.headers.Authorization,'Bearer token');
  deliver();await stopping;
  assert.match(elements.get('#task-body').innerHTML,/终止中…/);
  context.payload={jobId:'run',type:'row_cancelled',index:1,message:'用户终止本行'};
  vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
  assert.equal(vm.runInContext('rowStates[1].status',context),'已取消');
  assert.equal(vm.runInContext('rowStates[1].rowStopRequested',context),false);
  assert.equal(vm.runInContext('jobRunning',context),true);
  assert.equal(vm.runInContext('failedIndexes.length',context),0);
});

test('终止请求网络失败允许重新操作，独立 CPA 终止保留付款和旧秘密',async()=>{
  const {context,elements,handlers}=uiFixture();
  vm.runInContext("rows=[{}];rowStates.push({status:'已完成',paymentConfirmed:true,jobId:'extra',additionalRunning:'cpa',twoFactorKey:'saved',cpaJson:'old'});jobRunning=true;activeResultAccess={jobId:'extra',resultToken:'token'};renderRows();",context);
  context.fetch=async()=>{throw Error('网络中断');};
  await vm.runInContext('stopRow(0)',context);
  assert.equal(vm.runInContext('canStopRow(0)',context),true);assert.match(elements.get('#activity').textContent,/网络中断/);
  let clicked;context.stopRow=index=>{clicked=index;};
  const button={disabled:false,getAttribute:()=> '0'},target={closest:selector=>selector==='[data-stop-index]'?button:null};
  handlers.get('#task-body:click')({target,stopPropagation(){}});assert.equal(clicked,0);
  context.payload={jobId:'extra',type:'additional_finished',index:0,option:'cpa',cpaStatus:'failed',cpaError:'用户终止本行'};
  vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
  assert.equal(vm.runInContext('rowStates[0].status',context),'已完成');
  assert.equal(vm.runInContext('rowStates[0].twoFactorKey',context),'saved');assert.equal(vm.runInContext('rowStates[0].cpaJson',context),'old');
  assert.equal(vm.runInContext('canStopRow(0)',context),false);
});

test('确认付款立即完成主任务，仍可终止附加步骤，附加失败及后续补做保留付款结果', () => {
  const {context,elements} = uiFixture();
  vm.runInContext("rows=[{}];rowStates.push({status:'失败'});failedIndexes=[0];jobRunning=true;activeResultAccess={jobId:'run'};",context);
  function deliver(type, fields = {}) {
    context.payload = {type,index:0,jobId:'run',...fields};
    vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
  }
  const paidAt = '2026-12-07T01:00:00Z';
  deliver('row_started',{additionalOptions:['screenshot','2fa']});
  assert.equal(vm.runInContext('rowStates[0].status',context),'执行中');
  deliver('row_payment_confirmed',{timestamp:paidAt});
  assert.match(elements.get('#task-body').innerHTML, /<td>已完成<\/td>/);
  assert.equal(vm.runInContext('canStopRow(0)',context),true);
  assert.equal(vm.runInContext('failedIndexes.length',context),0);
  const exported = vm.runInContext('buildResultsRows(rows, rowStates)[1]',context);
  assert.equal(exported[6],'已完成');
  assert.equal(exported[9],paidAt);
  deliver('row_stop_requested');
  assert.match(elements.get('#task-body').innerHTML, /<td>已完成<\/td>/);
  deliver('row_succeeded',{screenshotStatus:'failed',screenshotError:'截图超时',timestamp:'2026-12-07T01:10:00Z'});
  assert.match(elements.get('#task-body').innerHTML, /截图超时/);
  assert.equal(vm.runInContext('canStopRow(0)',context),false);
  deliver('additional_started',{option:'2fa',paymentConfirmed:true});
  assert.match(elements.get('#task-body').innerHTML, /<td>已完成<\/td>/);
  deliver('additional_finished',{option:'2fa',twoFactorStatus:'failed',twoFactorError:'验证未完成',timestamp:'2026-12-07T01:11:00Z'});
  assert.equal(vm.runInContext('rowStates[0].completedAt',context),paidAt);
  assert.match(elements.get('#task-body').innerHTML, /验证未完成/);
  assert.match(elements.get('#task-body').innerHTML, /<td>已完成<\/td>/);
});

test('当前任务支付待核实时允许手动重试和从本行继续',async()=>{
  const {context}=uiFixture();
  vm.runInContext("rows=[{adsPowerSerialNumber:'review'},{adsPowerSerialNumber:'next'}];rowStates.push({status:'待核实',paymentReviewRequired:true},{});",context);
  assert.equal(vm.runInContext('canRetryRow(0)',context),true);
  assert.deepEqual(Array.from(vm.runInContext('retryIndexes()',context)),[0]);
  let posted;
  context.fetch=async(url,init)=>{
    assert.equal(url,'/api/jobs');
    posted=JSON.parse(init.body);
    return {ok:true,json:async()=>({jobId:'new',resultToken:'token'})};
  };
  await vm.runInContext('startFromRow(0)',context);assert.deepEqual(posted.rows.map(row=>row.__uiIndex),[0,1]);
});

test('单项发票下载只传账号及 Profile，按原批次保存 PDF，失败保留旧文件和 Key',async()=>{
 const {context,elements}=uiFixture();
 vm.runInContext("rows=[{adsPowerSerialNumber:'paid',email:'fixture@example.invalid',cardNumber:'MUST-NOT-SEND'}];rowStates.push({status:'已完成',paymentConfirmed:true,twoFactorKey:'saved-key'});",context);
 const reads=[];context.fetch=async(url,init)=>{
  reads.push({url,init});
  if(url==='/api/jobs/additional'){assert.equal(JSON.parse(init.body).option,'invoice');assert.ok(!init.body.includes('MUST-NOT-SEND'));return{ok:true,json:async()=>({jobId:'invoice-job',resultToken:'fixture-token'})};}
  if(url.endsWith('/results'))return{ok:true,json:async()=>[{index:0,invoiceFileName:'invoice-private.pdf'}]};
  return{ok:true,blob:async()=>new Blob(['%PDF-fixture'])};
 };
 await vm.runInContext("startAdditional(0,'invoice')",context);
 context.payload={type:'additional_finished',jobId:'invoice-job',index:0,option:'invoice',invoiceStatus:'completed',invoiceFileNameAvailable:true};
 vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
 await vm.runInContext('refreshPrivateResults()',context);
 assert.equal(vm.runInContext('rowStates[0].twoFactorKey',context),'saved-key');
 assert.equal(vm.runInContext('rowStates[0].invoiceFileName',context),'invoice-private.pdf');
 assert.ok(!elements.get('#task-body').innerHTML.includes('invoice-private.pdf'));
 assert.ok(elements.get('#task-body').innerHTML.includes('保存发票'));
 await vm.runInContext('saveInvoice(0)',context);
 const saved=reads.find(r=>r.url.includes('/invoices/'));assert.equal(saved.url,'/api/jobs/invoice-job/invoices/0');assert.equal(saved.init.headers.Authorization,'Bearer fixture-token');
 context.payload={type:'additional_finished',jobId:'invoice-job',index:0,option:'invoice',invoiceStatus:'failed',invoiceFileNameAvailable:false,invoiceError:'fixture'};
 vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
 assert.equal(vm.runInContext('rowStates[0].invoiceFileName',context),'invoice-private.pdf');
 const csv=vm.runInContext('JSON.stringify(buildResultsRows(rows,rowStates))',context);assert.ok(csv.includes('发票状态'));assert.ok(!csv.includes('invoice-private.pdf'));
});


test('只选截图与发票时整批提交所有行，不传支付资料，不伪造付款或覆盖原结果',async()=>{
 const {context,elements}=uiFixture();
 context.csv='adsPowerSerialNumber,email\npaid,fixture@example.invalid\nunknown,other@example.invalid\n';
 vm.runInContext("rows=csvRows(csv,'ads');rowStates.push({paymentConfirmed:true,status:'已完成',subscriptionType:'Pro / $500 / 月',twoFactorKey:'saved-key'},{status:'失败',subscriptionType:'Pro / $200 / 月'});$('#purchase-option').checked=false;",context);
 context.document.querySelectorAll=selector=>selector==='input[name="additionalOptions"]:checked'?[{value:'screenshot'},{value:'invoice'}]:[];
 let posted;context.fetch=async(url,init)=>{
  if(url==='/api/jobs'){posted=JSON.parse(init.body);return{ok:true,json:async()=>({jobId:'extras',resultToken:'token'})};}
  return{ok:true,json:async()=>[{index:1,invoiceFileName:'fixture.pdf'}]};
 };
 await vm.runInContext('startJob(rows)',context);
 assert.equal(posted.purchase,false);assert.deepEqual(posted.additionalOptions,['screenshot','invoice']);
 assert.equal(posted.rows.length,2);assert.deepEqual(Object.keys(posted.rows[0]),['adsPowerSerialNumber','email','__uiIndex']);
 assert.ok(!('product'in posted));assert.ok(!('planAmount'in posted));assert.equal(vm.runInContext('rowStates[0].twoFactorKey',context),'saved-key');
 context.payload={type:'additional_started',jobId:'extras',index:1,purchase:false,paymentConfirmed:false,additionalOptions:['screenshot','invoice']};
 vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
 assert.equal(vm.runInContext('rowStates[1].status',context),'执行中');assert.equal(vm.runInContext('rowStates[1].paymentConfirmed',context),false);
 context.payload={type:'additional_finished',jobId:'extras',index:1,purchase:false,paymentConfirmed:false,additionalOptions:['screenshot','invoice'],additionalStatus:'completed',screenshotStatus:'completed',screenshotUrl:'/fixture.png',invoiceStatus:'completed',invoiceFileNameAvailable:true};
 vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);await vm.runInContext('refreshPrivateResults()',context);
 assert.equal(vm.runInContext('rowStates[1].paymentConfirmed',context),false);assert.equal(vm.runInContext('rowStates[1].invoiceFileName',context),'fixture.pdf');
 context.payload={type:'additional_finished',jobId:'extras',index:1,purchase:false,paymentConfirmed:false,additionalOptions:['screenshot','invoice'],additionalStatus:'failed',invoiceStatus:'failed',invoiceError:'fixture'};
 vm.runInContext('events.onmessage({data:JSON.stringify(payload)});jobRunning=false;renderRows()',context);
 assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(retryIndexes())',context)),[1]);assert.equal(elements.get('#retry-failed').disabled,false);
 vm.runInContext("$('#purchase-option').checked=true;renderRows()",context);assert.equal(elements.get('#retry-failed').disabled,true);
 vm.runInContext("$('#purchase-option').checked=false",context);

 vm.runInContext('jobRunning=false;renderRows()',context);assert.equal(vm.runInContext('canRetryRow(0)',context),true);
 vm.runInContext("$('#purchase-option').checked=true",context);assert.equal(vm.runInContext('canRetryRow(0)',context),false);assert.equal(vm.runInContext('canRetryRow(1)',context),true);
 const csv=vm.runInContext("buildResultsRows(rows,rowStates,'Pro / $200 / 月')",context);const records=csv;assert.equal(records[2][2],'');assert.equal(records[1][2],'Pro / $500 / 月');
});

test('充值可单独运行；无执行项时禁用启动；附加完成后仍保留待核实付款保护',async()=>{
 const {context,elements}=uiFixture();vm.runInContext("rows=[{adsPowerSerialNumber:'fixture',email:'fixture@example.invalid'}];rowStates.push({});$('#purchase-option').checked=false;",context);
 context.document.querySelectorAll=()=>[];let calls=0,posted;
 context.fetch=async(_url,init)=>{calls++;posted=JSON.parse(init.body);return{ok:true,json:async()=>({jobId:'fixture',resultToken:'token'})};};
 vm.runInContext('renderRows()',context);assert.equal(elements.get('#start').disabled,true);await vm.runInContext('startJob(rows)',context);assert.equal(calls,0);
 vm.runInContext("$('#purchase-option').checked=true",context);await vm.runInContext('startJob(rows)',context);assert.equal(posted.purchase,true);assert.deepEqual(posted.additionalOptions,[]);
 vm.runInContext("rowStates[0]={paymentReviewRequired:true,status:'待核实'}",context);
 context.payload={type:'additional_finished',index:0,option:'screenshot',purchase:false,paymentConfirmed:false,screenshotStatus:'completed'};
 vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);assert.equal(vm.runInContext('rowStates[0].status',context),'待核实');
});


test('同一个文件可重新导入，取消文件选择保留当前任务，重新导入清除上次的待核实标记',async()=>{
  const {context,handlers,elements}=uiFixture();
  context.crypto={getRandomValues:array=>array.fill(0)};
  const file={name:'fixture.csv',text:async()=> 'adsPowerSerialNumber,email\nreview,fixture@example.invalid'};
  for(let i=0;i<2;i++){
    const target={files:[file],value:'same-file.csv'};
    await handlers.get('#csv-file:change')({target});
    assert.equal(target.value,'');
    assert.equal(vm.runInContext('rows.length',context),1);
    assert.equal(vm.runInContext('rowStates[0].paymentReviewRequired',context),undefined);
    assert.match(elements.get('#task-body').innerHTML,/<td>待执行<\/td>/);
    assert.equal(elements.get('#start').disabled,false);
    assert.equal(elements.get('#retry-failed').disabled,true);
    assert.match(elements.get('#file-name').textContent,/fixture.csv/);
    vm.runInContext("rowStates[0]={status:'待核实',paymentReviewRequired:true}",context);
  }
  await handlers.get('#csv-file:change')({target:{files:[],value:''}});
  assert.equal(vm.runInContext('rows.length',context),1);
  assert.equal(vm.runInContext('rowStates[0].status',context),'待核实');
  vm.runInContext("events.onmessage({data:JSON.stringify({type:'row_payment_confirmed',index:0,subscriptionType:'Pro / $200 / 月'})})",context);
  assert.equal(vm.runInContext('rowStates[0].paymentReviewRequired',context),false);
  assert.equal(vm.runInContext('canRetryRow(0)',context),false);
});

test('MoreLogin 下载同一份通用模板，导入后请求独立的本机接口地址',async()=>{
  const {context,handlers,download,downloadName}=uiFixture();
  handlers.get('#recharge-type:change')({target:{value:'morelogin'}});
  handlers.get('#download-template:click')({preventDefault(){}});
  assert.deepEqual(Buffer.from(await download().arrayBuffer()),await readFile(new URL('../gpt-upgrade-template.csv', import.meta.url)));
  assert.equal(downloadName(),'gpt-upgrade-template.csv');
  context.csv='browserSerialNumber,email\n7,fixture@example.invalid';
  const rows=vm.runInContext('csvRows(csv,rechargeType)',context);
  assert.equal(rows[0].moreLoginSerialNumber,'7');
  assert.equal(vm.runInContext('browserConnection().apiBase',context),'http://127.0.0.1:40000');
  assert.throws(()=>vm.runInContext("csvRows('adsPowerSerialNumber,email\\n7,fixture@example.invalid','morelogin')",context),/缺少字段/);
});

test('历史保存失败持续提醒，不能把仅在页面的密钥标为已存入历史',async()=>{
  const {context,elements}=uiFixture();
  vm.runInContext("rows=[{email:'fixture@example.invalid',adsPowerSerialNumber:'100'}];rowStates.push({});",context);
  await vm.runInContext('startJob(rows)',context);
  context.payload={jobId:'fixture-job',index:0,type:'post_purchase_progress',archiveFailed:true,
    twoFactorStatus:'pending',twoFactorKeyAvailable:true,twoFactorKeyArchived:false};
  vm.runInContext('events.onmessage({data:JSON.stringify(payload)})',context);
  assert.equal(elements.get('#history-warning').hidden,false);
  assert.match(elements.get('#history-warning').textContent,/立即导出/);
  assert.match(vm.runInContext('twoFactorStatusText(rowStates[0])',context),/未存入历史/);
});
