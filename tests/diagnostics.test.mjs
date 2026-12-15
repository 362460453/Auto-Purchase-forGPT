import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {gunzipSync} from 'node:zlib';
import {downloadDiagnostics,diagnosticLines} from '../src/diagnostics.mjs';

test('跨天压缩导出全部记录，保留正常、失败、取消和中断，隔离批次、原行号与隐私',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'task-diag-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const job=randomUUID(),other=randomUUID();
  const secret='secret-test@example.invalid';
  const event=(type,index,extra={})=>JSON.stringify({type,jobId:job,index,timestamp:'2026-12-01T23:59:59.000Z',
    message:'https://example.invalid/'+secret,cardNumber:'9'.repeat(16),twoFactorKey:secret,cpaJson:secret,apiKey:secret,screenshotUrl:secret,...extra});
  const records=[
    event('job_started',undefined,{historyTitle:'充值、截图',historyRows:[{index:3,serial:'15143'},{index:7,serial:'15111'}]}),
    event('row_started',3),...Array(1200).fill(event('step_started',3,{message:'第 4 条 / AdsPower 15143：直接打开账单页准备截图'})),
    event('row_payment_confirmed',3),event('row_failed',7,{message:'登录邮箱与本行导入邮箱不一致'+secret}),
    event('row_cancelled',8),event('row_started',0,{jobId:other}),
  ];
  await writeFile(join(dir,'events-2026-12-01.jsonl'),records.join('\n')+'\n{bad');
  await writeFile(join(dir,'events-2026-12-02.jsonl'),event('row_succeeded',3,{timestamp:'2026-12-02T00:00:01.000Z',screenshotStatus:'completed'}));
  const server=createServer((_,res)=>downloadDiagnostics(res,dir));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const res=await fetch('http://127.0.0.1:'+server.address().port);
  assert.match(res.headers.get('content-disposition'),/attachment.*jsonl.gz/);
  assert.equal(res.headers.get('cache-control'),'no-store');
  const text=gunzipSync(await res.arrayBuffer()).toString();
  assert.doesNotMatch(text,/secret|@|https:|9999999999999999|twoFactorKey/);
  const rows=text.trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.at(-1),{事件总数:records.length+1,跳过损坏行:1});
  assert.equal(rows.at(-2).本行耗时毫秒,2000);
  assert.equal(rows.at(-2).截图,'已完成');
  assert.ok(rows.some(e=>e.原因==='账号不符'));
  assert.ok(rows.some(e=>e.事件==='已取消'));
  assert.ok(rows.some(e=>e.批次===other));
  const batch=(await Array.fromAsync(diagnosticLines(dir,{job}))).join('');
  assert.ok(!batch.includes(other)&&batch.includes('15111'));
  const single=(await Array.fromAsync(diagnosticLines(dir,{job,index:3}))).join('');
  assert.ok(!single.includes(other)&&!single.includes('15111')&&single.includes('15143'));
  assert.ok(single.includes('确认付款')&&single.includes('已完成'));
});
