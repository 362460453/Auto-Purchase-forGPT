import test from 'node:test';
import assert from 'node:assert/strict';
import {createTaskHistory} from '../src/task-history.mjs';

test('历史批次按原行号还原旧日志，附加异常、取消与缺少终态分别展示', () => {
  const history = createTaskHistory();
  const add = (type, fields) => history.capture({jobId:'job',timestamp:'2026-12-02T01:00:00Z',type,...fields});
  add('job_started',{historyRows:[{index:9,serial:'001'}],message:'附加任务已启动：3 条，并发 1'});
  add('additional_finished',{index:4,message:'第 5 条 / AdsPower 002：screenshot 有未完成项，请查看附加结果'});
  add('row_cancelled',{index:6,message:'第 7 条 / AdsPower 003：排队任务已终止，未开始执行'});
  const batch = history.get('job',new Set());
  assert.deepEqual(batch.rows.map(r=>[r.index,r.serial,r.status]),[[4,'002','失败'],[6,'003','已取消'],[9,'001','结果未确认']]);
  assert.deepEqual([batch.failed,batch.cancelled,batch.unknown,batch.total],[1,1,1,3]);
  assert.equal(history.list(new Set())[0].rows,undefined);
});

test('已付款的附加异常独立计数，历史页面不返回事件携带的私有字段', () => {
  const history = createTaskHistory([{jobId:'job',index:0,timestamp:'2026-12-02',type:'row_succeeded',
    message:'第 1 条 / AdsPower 004：Pro 支付成功；附加任务有未完成项，请查看任务结果',cpaJson:'private-fixture'}]);
  const batch = history.get('job',new Set());
  assert.equal(batch.exceptions,1);
  assert.equal(batch.failed,0);
  assert.equal(JSON.stringify(batch).includes('private-fixture'),false);
});
