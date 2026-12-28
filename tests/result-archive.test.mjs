import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile, rm, readdir, copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {createJobResults} from '../src/job-results.mjs';
import {buildHistoryExcel,parseScreenshot} from '../public/task-excel.js';
import {createTaskHistory} from '../src/task-history.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'task-archive-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store = createJobResults(root);
  const id = randomUUID(), credential = randomBytes(32).toString('hex');
  const rows = [8,2].map(index=>({__uiIndex:index,email:index+'@example.invalid',cvv:'exclude-cvv',mailAccess:'exclude-mail'}));
  const config = {credential,rows,options:['screenshot','invoice','2fa','cpa']};
  const token = store.create(id,config);
  const dir = join(root,'history',id);
  const capture = patch=>store.capture({jobId:id,index:8,type:'additional_progress',...patch});
  const read = (action,index)=>createJobResults(root).history(id,credential,action,index);
  return {root,dir,store,id,credential,config,token,capture,read};
}

test('刚收到密钥立即重建服务可导出，未确认启用和已确认分开，普通详情、广播与磁盘不含明文',async t=>{
  const f=await fixture(t);
  const secret = 'fixture-just-read';
  const event = f.capture({twoFactorKey:secret,twoFactorStatus:'pending',cpaJson:'fixture-authorization'});
  assert.equal(event.twoFactorKeyArchived,true);
  const [first] = f.read('export',8);
  assert.equal(first.twoFactorKey,secret);
  assert.equal(first.twoFactorStatus,'pending');
  const summary = f.read('archive',8);
  assert.equal(summary[0].hasKey,true);
  assert.equal(summary[0].hasCpa,true);
  assert.doesNotMatch(JSON.stringify([event,summary]),/fixture-just-read|fixture-authorization|exclude-/);
  for(const name of await readdir(f.dir)){
    const data=await readFile(join(f.dir,name));
    for(const value of [secret,'fixture-authorization','example.invalid',f.credential,f.token]) assert.ok(!data.includes(value));
  }
  f.capture({index:2,twoFactorKey:'different-row',twoFactorStatus:'completed'});
  f.capture({twoFactorStatus:'failed',twoFactorError:'未确认启用',twoFactorKey:'',cpaJson:''});
  f.capture({type:'job_finished',index:undefined,results:[{index:8,twoFactorKey:''}]});
  const records=f.read('export');
  assert.deepEqual(records.map(r=>[r.index,r.twoFactorKey,r.email,r.twoFactorStatus]),[
    [8,secret,'8@example.invalid','failed'],[2,'different-row','2@example.invalid','completed']]);
  assert.equal(records[0].cpaJson,'fixture-authorization');
  assert.equal(f.store.read(f.id,f.token)[0].twoFactorKey,secret);
  assert.doesNotMatch(JSON.stringify(records),/exclude-/);
  assert.throws(()=>f.store.history(f.id,'a'.repeat(64),'export'));
  assert.throws(()=>f.read('export',9));
  const other=randomUUID();
  f.store.create(other,f.config);
  await copyFile(join(f.dir,'8.enc'),join(f.root,'history',other,'8.enc'));
  assert.equal(f.store.history(other,f.credential,'export',8)[0].archiveFailed,true);
  await copyFile(join(f.dir,'2.enc'),join(f.dir,'8.enc'));
  assert.equal(f.read('export',8)[0].archiveFailed,true);
  assert.equal(f.read('export',2)[0].twoFactorKey,'different-row');
});

test('截图工作目录被清空后仍能读取，发票仅对应原行，历史单行和整批表格内嵌原图',async t=>{
  const f=await fixture(t);
  const image=await readFile(new URL('./fixtures/billing-export.png',import.meta.url));
  const invoice='invoice-'+randomUUID()+'.pdf';
  await mkdir(join(f.root,'screenshots'));
  await mkdir(join(f.root,'invoices'));
  await writeFile(join(f.root,'screenshots','original.png'),image);
  await writeFile(join(f.root,'invoices',invoice),'%PDF-fixture');
  f.capture({screenshotUrl:'/api/screenshots/original.png',screenshotStatus:'completed',invoiceStatus:'completed',invoiceFileName:invoice});
  assert.deepEqual(await readFile(join(f.dir,'第9行.png')),image);
  assert.equal(await readFile(join(f.dir,'第9行.pdf'),'utf8'),'%PDF-fixture');
  await rm(join(f.root,'screenshots'),{recursive:true});
  await rm(join(f.root,'invoices',invoice));
  f.capture({screenshotUrl:'/api/screenshots/original.png',twoFactorKey:'fixture-secret',twoFactorStatus:'completed'});
  assert.deepEqual(f.read('image',8),image);
  assert.equal(f.read('invoice',8).toString(),'%PDF-fixture');
  assert.throws(()=>f.read('invoice',2));
  assert.throws(()=>f.read('image','../8'));
  assert.ok(!JSON.stringify(f.read('archive')).includes(invoice));
  for(const renewal of [true,false]) for(const single of [true,false]){
    const states=f.read('export',single?8:undefined).sort((a,b)=>a.index-b.index);
    for(const state of states) if(state.hasScreenshot)state.screenshotUrl=String(state.index);
    const {blob,imageCount}=await buildHistoryExcel([['批次',f.id]],['行号','邮箱','截图状态','两步验证密钥'],
      states.map(r=>[r.index+1,r.email,r.screenshotStatus,r.twoFactorKey]),{
        renewal,states,loadScreenshot:async index=>parseScreenshot(f.read('image',Number(index))),
      });
    assert.equal(imageCount,1);
    const workbook = new globalThis.ExcelJS.Workbook();
    await workbook.xlsx.load(await blob.arrayBuffer());
    const sheet = workbook.getWorksheet(renewal?'续费明细':'充值明细');
    assert.equal(sheet.rowCount,single?2:3);
    assert.equal(sheet.getRow(sheet.rowCount).getCell(4).value,'fixture-secret');
    assert.equal(sheet.getImages().length,0);
    const zip = await globalThis.JSZip.loadAsync(await blob.arrayBuffer());
    assert.match(await zip.file('xl/worksheets/sheet2.xml').async('string'),new RegExp(`<c r="E${single?2:3}"[^>]*vm="1">`));
  }
});

test('无法保存时不伪造成功，保留当前页面可取的值，截图失败不阻止密钥归档',async t=>{
  const f=await fixture(t);
  assert.throws(()=>f.store.create(randomUUID(),{...f.config,credential:''}),/刷新控制台/);
  const pending=f.capture({screenshotUrl:'/api/screenshots/missing.png',twoFactorKey:'fixture-first',twoFactorStatus:'pending'});
  assert.equal(pending.archiveFailed,true);
  assert.equal(pending.twoFactorKeyArchived,true);
  assert.equal(f.read('export',8)[0].twoFactorKey,'fixture-first');
  await mkdir(join(f.dir,'2.enc'));
  const failed=f.capture({index:2,twoFactorKey:'fixture-second',twoFactorStatus:'pending'});
  assert.equal(failed.archiveFailed,true);
  assert.equal(failed.twoFactorKeyArchived,false);
  assert.equal(f.store.read(f.id,f.token).find(r=>r.index===2).twoFactorKey,'fixture-second');
});

test('日志重建后，确认付款的主状态与后续密钥、截图状态分别保留',()=>{
  const history=createTaskHistory(['job_started','row_payment_confirmed','post_purchase_progress'].map((type,i)=>({
    type,jobId:'fixture',timestamp:'2026-01-01',...(i===0?{archived:true,historyRows:[{index:7,serial:'001'}]}:{index:7}),
    ...(i===1?{subscriptionType:'订阅规格'}:{}),...(i===2?{twoFactorStatus:'pending',screenshotStatus:'completed'}:{}),
  })));
  const batch=history.get('fixture',new Set());
  assert.equal(batch.archived,true);
  assert.equal(batch.rows[0].status,'已完成');
  assert.equal(batch.rows[0].subscriptionType,'订阅规格');
  assert.equal(batch.rows[0].twoFactorStatus,'pending');
  assert.equal(batch.rows[0].screenshotStatus,'completed');
});

test('删除或破坏单个附件时标明缺失，不覆盖该行密钥',async t=>{
  const f=await fixture(t);
  const invoice='invoice-'+randomUUID()+'.pdf';
  await mkdir(join(f.root,'screenshots'));
  await writeFile(join(f.root,'screenshots','fixture.png'),'fixture-image');
  f.capture({screenshotUrl:'/api/screenshots/fixture.png',invoiceFileName:invoice,invoiceStatus:'completed',
    twoFactorKey:'fixture-archive',twoFactorStatus:'completed'});
  await rm(join(f.dir,'第9行.png'));
  const [item]=f.read('export',8);
  assert.equal(item.hasScreenshot,false);
  assert.equal(item.imageError,true);
  assert.equal(item.hasInvoice,false);
  assert.match(item.invoiceError,/缺失/);
  assert.equal(item.twoFactorKey,'fixture-archive');
});

test('可读批次文件保留原行号与进度，排除私有结果及卡资料',async t=>{
  const f=await fixture(t);
  const row={index:8,serial:'0001',status:'已完成',twoFactorStatus:'completed',keyRecorded:true,
    twoFactorKey:'exclude-key',cpaJson:'exclude-auth',cardNumber:'exclude-card',cvv:'exclude-cvv'};
  f.store.saveSummary({archived:true,id:f.id,title:'充值',rows:[row]});
  const text=await readFile(join(f.dir,'任务记录.json'),'utf8');
  assert.doesNotMatch(text,/exclude-/);
  const item=JSON.parse(text).明细[0];
  assert.equal(item.行号,9);
  assert.equal(item.浏览器编号,'0001');
  assert.equal(item.密钥已保存,true);
  assert.equal(item.两步验证,'已完成');
});
