import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {createTaskHistory} from '../src/task-history.mjs';

test('历史批次按原行号还原旧日志，附加异常、取消与缺少终态分别展示', () => {
  const history = createTaskHistory();
  const add = (type, fields) => history.capture({jobId:'job',timestamp:'2026-12-02T01:00:00Z',type,...fields});
  add('job_started',{historyRows:[{index:9,serial:'001'}],message:'附加任务已启动：3 条，并发 1'});
  add('additional_finished',{index:4,message:'第 5 条 / AdsPower 002：screenshot 有未完成项，请查看附加结果'});
  add('row_cancelled',{index:6,message:'第 7 条 / AdsPower 003：排队任务已终止，未开始执行'});
  const batch = history.get('job',new Set());
  assert.deepEqual(batch.rows.map(r=>[r.index,r.serial,r.status]),[[4,'002','失败'],[6,'003','已取消'],[9,'001','结果未确认']]);
  assert.equal(batch.rows[0].detail,'截图 有未完成项，请查看附加结果');
  assert.deepEqual([batch.failed,batch.cancelled,batch.unknown,batch.total],[1,1,1,3]);
  assert.equal(history.list(new Set())[0].rows,undefined);
});

test('历史详情把新旧事件中的附加功能和界面名称显示为中文', () => {
  const history = createTaskHistory();
  const active = new Set(['job']);
  const add = (type, fields) => history.capture({jobId:'job',timestamp:'2026-12-07',type,...fields});
  add('job_started',{historyTitle:'截图、发票、CPA、2FA'});
  add('step_started',{index:2,message:'第 3 条 / AdsPower 006：点击 Billing，等待 Transaction history 最新交易'});
  assert.equal(history.get('job',active).rows[0].detail,'点击 账单，等待 交易记录 最新交易');
  add('additional_finished',{index:2,additionalStatus:'completed',
    message:'第 3 条 / AdsPower 006：screenshot + invoice + cpa + 2fa 已完成'});
  const batch = history.get('job',new Set());
  assert.equal(batch.title,'截图、发票、授权导出、两步验证');
  assert.equal(batch.rows[0].detail,'截图 + 发票 + 授权导出 + 两步验证 已完成');
  assert.equal(batch.rows[0].status,'已完成');
});

test('旧日志的充值成功计入完成，附加异常保留在详情，历史页面不返回私有字段', () => {
  const history = createTaskHistory([{jobId:'job',index:0,timestamp:'2026-12-02',type:'row_succeeded',
    message:'第 1 条 / AdsPower 004：Pro 支付成功；附加任务有未完成项，请查看任务结果',cpaJson:'private-fixture'}]);
  const batch = history.get('job',new Set());
  assert.equal(batch.exceptions,0);
  assert.equal(batch.failed,0);
  assert.equal(batch.completed,1);
  assert.equal(batch.status,'已完成');
  assert.match(batch.rows[0].detail,/附加任务有未完成项/);
  assert.equal(JSON.stringify(batch).includes('private-fixture'),false);
});

test('历史在确认付款时记录完成，附加步骤及中断只补充详情', () => {
  const history = createTaskHistory();
  const active = new Set(['job']);
  const add = (type, message) => history.capture({jobId:'job',index:0,timestamp:'2026-12-07',type,message});
  add('row_payment_confirmed','已确认支付成功');
  add('step_started','开始截图');
  assert.equal(history.get('job',active).rows[0].status,'已完成');
  assert.equal(history.get('job',new Set()).rows[0].status,'已完成');
  add('row_succeeded','支付成功；附加任务中断');
  const batch = history.get('job',new Set());
  assert.equal(batch.status,'已完成');
  assert.equal(batch.completed,1);
  assert.equal(batch.rows[0].detail,'支付成功；附加任务中断');
});

test('最近任务详情按批次和原行号显示完整卡号，旧批次保留邮箱', async () => {
  const source = (await readFile(new URL('../public/task-history.js', import.meta.url), 'utf8')).replace(/^export /gm, '');
  const html = await readFile(new URL('../public/history.html', import.meta.url), 'utf8');
  assert.match(html, /<th>邮箱<\/th><th>卡号<\/th><th>执行结果<\/th>/);

  const saved = new Map([['task-history-emails:legacy', JSON.stringify({8:'legacy@example.invalid'})]]);
  const createNode = () => ({
    children:[],
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
  });
  const nodes = new Map(['#batch-title','#batch-summary','#history-rows','#history-profile-heading'].map(id => [id,createNode()]));
  const batch = {title:'充值',started:'2026-12-07',status:'已完成',completed:2,total:2,failed:0,cancelled:0,
    rows:[{index:2,serial:'101',status:'已完成'}, {index:8,serial:'103',status:'已完成'}]};
  const context = vm.createContext({
    localStorage:{getItem:key => saved.get(key) ?? null,setItem:(key,value) => saved.set(key,value)},
    document:{createElement:createNode,querySelector:id => nodes.get(id)},
    fetch:async url => ({ok:true,json:async () => ({...batch,id:url.split('/').at(-1),rechargeType:url.endsWith('/paid')?'bit':undefined})}),
  });
  vm.runInContext(source, context);

  const card = '0000000000000000001';
  context.imported = [
    {__uiIndex:8,email:'last@example.invalid',cardNumber:card,cvv:'OMIT-CVV',expires_at:'OMIT-EXPIRY',mailAccess:'OMIT-MAIL'},
    {__uiIndex:2,email:'first@example.invalid'},
  ];
  vm.runInContext("rememberHistoryRows('paid', imported); rememberHistoryRows('retry', [{...imported[0], cardNumber:'0000000000000000002'}]);", context);
  assert.deepEqual(JSON.parse(saved.get('task-history-rows:paid'))[8], {email:'last@example.invalid',cardNumber:card});
  const details = () => nodes.get('#history-rows').children.map(row => row.children.slice(0,5).map(cell => cell.textContent));
  await vm.runInContext("loadHistoryDetail('paid')", context);
  assert.equal(nodes.get('#history-profile-heading').textContent,'比特窗口 ID / 序号');
  assert.deepEqual(details(), [[3,'101','first@example.invalid','—','已完成'], [9,'103','last@example.invalid',card,'已完成']]);
  await vm.runInContext("loadHistoryDetail('legacy')", context);
  assert.equal(nodes.get('#history-profile-heading').textContent,'AdsPower 编号');
  assert.deepEqual(details()[1], [9,'103','legacy@example.invalid','—','已完成']);
});

test('浏览器重开后使用一致的凭据，存储被禁用时先阻止启动，不能生成临时凭据执行',async()=>{
  const source=(await readFile(new URL('../public/task-history.js',import.meta.url),'utf8')).replace(/^export /gm,'');
  const saved=new Map();
  async function open(allow){
    const c=vm.createContext({crypto, navigator:{locks:{request:(_name,fn)=>fn()}},
      localStorage:{getItem:key=>saved.get(key)??null,setItem:(key,value)=>{if(allow)saved.set(key,value);}}});
    return vm.runInContext(source+'\nhistoryHeaders()',c);
  }
  await assert.rejects(open(false),/任务未启动/);
  const a=await open(true),b=await open(true);
  assert.match(a['X-History-Key'],/^[a-f0-9]{64}$/);
  assert.equal(a['X-History-Key'],b['X-History-Key']);
});

test('三类常用历史合计 100 批，超限历史可按时间和类型分页查询、打开详情',()=>{
  const start = Date.parse('2026-12-01T00:00:00Z');
  const events = Array.from({length:110},(_,i)=>({
    jobId:'batch-'+i,type:'job_started',timestamp:new Date(start+i*60000).toISOString(),
    historyTitle:i===1?'账号检查':i===2?'续费任务':'充值',...(i===2?{taskMode:'renewal'}:{}),
  }));
  const history = createTaskHistory(events), active = new Set();
  const common = history.list(active);
  assert.equal(common.length,100);
  assert.equal(common.at(-1).id,'batch-10');
  const search = query=>history.search(active,new URLSearchParams(query));
  assert.equal(search('mode=purchase').total,108);
  assert.equal(search('mode=purchase&offset=100').items.at(-1).id,'batch-0');
  assert.equal(search('mode=check').items[0].id,'batch-1');
  assert.equal(search('mode=renewal').items[0].id,'batch-2');
  assert.equal(search('mode=check&from='+(start+60001)).total,0);
  assert.equal(search('mode=purchase&to='+(start+59999)).total,1);
  assert.equal(search('mode=purchase&from=3&to=2'),null);
  assert.equal(search('mode=check&from=invalid'),null);
  assert.equal(search('mode=no'),null);
  assert.equal(history.get('batch-0',active).id,'batch-0');
});

test('迁移后账号导出归入账号历史，之前的同名独立任务留在原分类',()=>{
  const history=createTaskHistory(['old','new'].map(jobId=>({jobId,type:'job_started',historyTitle:'CPA、2FA',
    timestamp:'2026-12-01T00:00:00Z',...(jobId==='new'?{taskMode:'account'}:{})})));
  const ids=mode=>history.search(new Set(),new URLSearchParams({mode})).items.map(item=>item.id);
  assert.deepEqual(ids('check'),['new']);
  assert.deepEqual(ids('purchase'),['old']);
});
