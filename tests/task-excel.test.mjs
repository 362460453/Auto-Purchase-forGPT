import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import '../public/vendor/exceljs-4.4.0.min.js';
import {buildHistoryExcel, buildRenewalResultsExcel, buildResultsExcel, loadExportScreenshot, EXCEL_MIME} from '../public/task-excel.js';

const ExcelJS = globalThis.ExcelJS;
const bytes = new Uint8Array(await readFile(new URL('./fixtures/billing-export.png', import.meta.url)));
const picture = {bytes,width:900,height:500};
async function reopen(blob) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await blob.arrayBuffer());
  return workbook;
}

test('实际 XLSX 往返保留文本、卡号、套餐快照、CPA/Key，并将两张原始 PNG 锚定对应行', async () => {
  const json = JSON.stringify({access_token:'fixture-access',nested:{text:'引号"\n换行'}});
  const rows = [
    {email:'first@example.invalid',password:'=not-a-formula',adsPowerSerialNumber:'000123',cardNumber:'0001234567890123456',
      expires_at:'DO-NOT-EXPORT-EXPIRY',cvv:'DO-NOT-EXPORT-CVV',billingAddressLine1:'DO-NOT-EXPORT-ADDRESS'},
    {email:'second@example.invalid',password:'a,"b\nc'},
    {email:'third@example.invalid'},
  ];
  const states = [{subscriptionType:'Pro / $100 / 月',cpaJson:json,twoFactorKey:'FIXTURE-KEY',screenshotUrl:'/api/screenshots/one.png'},
    {executionMode:'additional',screenshotStatus:'skipped'},
    {screenshotUrl:'/api/screenshots/three.png'}];
  const seen = [];
  const result = await buildResultsExcel(rows, states, 'Pro / $500 / 月', {ExcelJS,
    loadScreenshot:async url=>{seen.push(url);return picture;}});
  assert.equal(result.blob.type, EXCEL_MIME);
  assert.equal(result.imageCount, 2);
  assert.deepEqual(result.missingImages, []);
  assert.deepEqual(seen, ['/api/screenshots/one.png','/api/screenshots/three.png']);
  const workbook = await reopen(result.blob);
  const sheet = workbook.getWorksheet('任务结果');
  assert.equal(sheet.rowCount, 4);
  assert.equal(sheet.columnCount, 15);
  assert.deepEqual(sheet.getRow(1).values.slice(1,6), ['邮箱','密码','订阅类型','cpa','2fa']);
  assert.equal(sheet.getCell('N1').value, '卡号');
  assert.equal(sheet.getCell('O1').value, 'Billing 截图');
  assert.equal(sheet.getCell('N2').value, '0001234567890123456');
  assert.equal(sheet.getCell('N2').type, ExcelJS.ValueType.String);
  assert.equal(sheet.getCell('N3').value, '');
  assert.equal(sheet.getCell('B2').value, '=not-a-formula');
  assert.equal(sheet.getCell('B2').type, ExcelJS.ValueType.String);
  assert.equal(sheet.getCell('F2').value, '000123');
  assert.equal(sheet.getCell('D2').value, json);
  assert.equal(sheet.getCell('E2').value, 'FIXTURE-KEY');
  assert.equal(sheet.getCell('B3').value, 'a,"b\nc');
  assert.equal(sheet.getCell('C2').value, 'Pro / $100 / 月');
  assert.equal(sheet.getCell('C3').value, '');
  assert.equal(sheet.getCell('C4').value, 'Pro / $500 / 月');
  assert.ok(!JSON.stringify(sheet.getSheetValues()).includes('DO-NOT-EXPORT'));
  assert.equal(sheet.views[0].ySplit, 1);
  assert.deepEqual(sheet.getImages(), []);
  const zip = await globalThis.JSZip.loadAsync(await result.blob.arrayBuffer());
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(xml, /<c r="O2"[^>]*vm="1">/);
  assert.match(xml, /<c r="O4"[^>]*vm="2">/);
  assert.doesNotMatch(xml, /<c r="O3"[^>]*vm=/);
  for (const n of [1,2]) assert.deepEqual(await zip.file(`xl/media/image${n}.png`).async('uint8array'), bytes);
  assert.ok(sheet.getRow(2).height <= 96);
  assert.equal(sheet.getColumn(15).width, 34);
  assert.equal(sheet.getRow(3).height, 32);
});

test('部分截图失效仍导出其他图片与秘密结果，缺失标注仅写入导出副本', async () => {
  const states = [{screenshotUrl:'/api/screenshots/missing.png',screenshotStatus:'completed',cpaJson:'fixture-cpa',twoFactorKey:'fixture-key'},
    {screenshotUrl:'/api/screenshots/good.png'}, {additionalOptions:['screenshot']}];
  const before = JSON.stringify(states);
  const result = await buildResultsExcel([{}, {}, {}], states, '', {ExcelJS,loadScreenshot:async url=>{
    if (url.includes('missing')) throw new Error('MUST-NOT-LEAK');
    return picture;
  }});
  const workbook = await reopen(result.blob);
  const sheet = workbook.worksheets[0];
  assert.equal(result.imageCount, 1);
  assert.deepEqual(result.missingImages, [1]);
  assert.match(sheet.getCell('O2').value, /图片读取失败/);
  assert.match(sheet.getCell('I2').value, /图片不可用/);
  assert.equal(sheet.getCell('D2').value, 'fixture-cpa');
  assert.equal(sheet.getCell('E2').value, 'fixture-key');
  assert.equal(sheet.getCell('O4').value, '尚未取得截图');
  assert.ok(!JSON.stringify(sheet.getSheetValues()).includes('MUST-NOT-LEAK'));
  assert.equal(JSON.stringify(states), before);
});

test('无截图仍生成完整 Excel；超过单元格限制不会悄悄截断 CPA', async () => {
  const result = await buildResultsExcel([{email:'fixture@example.invalid'}], [{}], '', {ExcelJS});
  const workbook = await reopen(result.blob);
  assert.equal(workbook.worksheets[0].getImages().length, 0);
  assert.equal(workbook.worksheets[0].getCell('O2').value, '无截图');
  await assert.rejects(buildResultsExcel([{}], [{cpaJson:'PRIVATE'.repeat(6000)}], '', {ExcelJS}), error=>{
    assert.match(error.exportMessage, /第 1 条.*cpa.*长度限制/);
    assert.ok(!error.message.includes('PRIVATE'));
    return true;
  });
});

test('截图加载只读取本地 PNG，拒绝外部路径、失败响应和损坏文件', async t => {
  const calls = [];
  let body = bytes, status = 200;
  t.mock.method(globalThis, 'fetch', async (url, options)=>{
    calls.push({url,options});return new Response(body, {status});
  });
  const loaded = await loadExportScreenshot('/api/screenshots/fixture.png');
  assert.equal(loaded.width, 900);
  assert.equal(loaded.height, 500);
  assert.deepEqual(loaded.bytes, bytes);
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.cache, 'no-store');
  const namedScreenshot = '/api/screenshots/fixture%2Btag%40example.invalid_2026-12-11_15-03-09.png';
  assert.deepEqual((await loadExportScreenshot(namedScreenshot)).bytes, bytes);
  assert.equal(calls[1].url, namedScreenshot);
  for (const url of ['https://example.invalid/x.png','//example.invalid/x.png','/api/screenshots/../x.png',
    '/api/screenshots/..%2fx.png','/api/screenshots/..%5cx.png','/api/screenshots/x.png?token=secret']) {
    await assert.rejects(loadExportScreenshot(url), /路径/);
  }
  assert.equal(calls.length, 2);
  status=404;
  await assert.rejects(loadExportScreenshot('/api/screenshots/fixture.png'), /不可用/);
  status=200;body=new TextEncoder().encode('<html>Error</html>');
  await assert.rejects(loadExportScreenshot('/api/screenshots/fixture.png'), /PNG/);
});

test('续费整表和单行保留原行号，账单截图内嵌，图片不可用时标记对应行', async () => {
  const first = {__uiIndex:2, adsPowerSerialNumber:'00102', email:'first@example.invalid',
    cardNumber:'0001234567890123456', expires_at:'仅付款', cvv:'仅付款', state:'已完成',
    invoiceAccess:{resultToken:'仅用于发票读取'}, subscriptionType:'ChatGPT Pro 200',
    finishedAt:'2026-12-11T07:03:09Z', screenshotUrl:'/api/screenshots/first.png'};
  const second = {__uiIndex:7, adsPowerSerialNumber:'00107', email:'second@example.invalid',
    state:'失败', screenshotUrl:'/api/screenshots/second.png'};
  const loadScreenshot = async url => {
    if (url === second.screenshotUrl) throw new Error('截图已清理');
    return picture;
  };
  for (const rows of [[first], [first, second]]) {
    const result = await buildRenewalResultsExcel(rows, {ExcelJS, loadScreenshot});
    const workbook = await reopen(result.blob);
    const sheet = workbook.getWorksheet('续费任务');
    assert.equal(sheet.rowCount, rows.length + 1);
    assert.deepEqual(sheet.getRow(2).values.slice(1,11), [
      '3','00102','first@example.invalid','0001234567890123456','ChatGPT Pro 200','已完成','','已完成','已下载','2026-12-11 15:03:09',
    ]);
    assert.equal(sheet.getImages().length, 0);
    assert.equal(result.imageCount, 1);
    const zip = await globalThis.JSZip.loadAsync(await result.blob.arrayBuffer());
    assert.match(await zip.file('xl/worksheets/sheet1.xml').async('string'), /<c r="K2"[^>]*vm="1">/);
    assert.deepEqual(await zip.file('xl/media/image1.png').async('uint8array'), bytes);
    if (rows.length > 1) {
      assert.deepEqual(result.missingImages, [2]);
      assert.equal(sheet.getCell('A3').value, '8');
      assert.match(sheet.getCell('H3').value, /图片不可用/);
      assert.equal(sheet.getCell('I3').value, '未勾选');
    }
  }
});

test('续费历史工作簿保留批次信息与详情页的全部原始记录', async () => {
  const summary = [['批次编号', 'fixture-renewal'], ['总数', 2], ['批次状态', '有异常']];
  const columns = ['行号','AdsPower 编号','邮箱','卡号','执行结果','详情','结束时间'];
  const rows = [
    [2,'00142','first@example.invalid','0001234567890123456','已完成','续费已付款 $200.00','2026/12/11 15:38:00'],
    [9,'00243','legacy@example.invalid','—','付款待核实','=文本保留\n请核实原账单','—'],
  ];
  const {blob} = await buildHistoryExcel(summary, columns, rows, {ExcelJS,renewal:true,states:[{},{}]});
  const workbook = await reopen(blob);
  const metadata = workbook.getWorksheet('批次信息');
  const detail = workbook.getWorksheet('续费明细');
  assert.deepEqual(metadata.getRow(2).values.slice(1), summary[0]);
  assert.equal(metadata.getCell('B3').value, '2');
  assert.deepEqual(detail.getRow(1).values.slice(1), [...columns,'账单截图']);
  assert.deepEqual(detail.getRow(2).values.slice(1,8), rows[0].map(String));
  assert.deepEqual(detail.getRow(3).values.slice(1,8), rows[1].map(String));
  assert.equal(detail.getCell('D2').numFmt, '@');
  assert.equal(detail.getCell('F3').formula, undefined);
});

test('充值、续费、历史共用原生图片，缺图行不占图片编号', async () => {
  const states = [{screenshotUrl:'a'}, {}, {screenshotUrl:'b'}];
  const options = {loadScreenshot:async()=>picture};
  for (const [result, sheet, col] of [
    [await buildResultsExcel([{}, {}, {}],states,'',options),1,'O'],
    [await buildRenewalResultsExcel(states,options),1,'K'],
    [await buildHistoryExcel([],['截图状态'],[[''],[''],['']],{...options,states}),2,'B'],
  ]) {
    const zip = await globalThis.JSZip.loadAsync(await result.blob.arrayBuffer());
    const xml = await zip.file(`xl/worksheets/sheet${sheet}.xml`).async('string');
    const links = await zip.file('xl/richData/_rels/richValueRel.xml.rels').async('string');
    const metadata = await zip.file('xl/metadata.xml').async('string');
    assert.doesNotMatch(xml, /DISPIMG|<drawing/);
    assert.match(metadata, /<valueMetadata count="2">/);
    assert.equal((await reopen(result.blob)).getWorksheet(sheet).getCell(col+'3').value,'无截图');
    for (const [i,row] of [[1,2],[2,4]]) {
      assert.match(xml,new RegExp(`<c r="${col}${row}"[^>]*vm="${i}">`));
      assert.ok(metadata.includes(`<xlrd:rvb i="${i-1}"/>`));
      assert.ok(links.includes(`Target="../media/image${i}.png"`));
      assert.deepEqual(await zip.file(`xl/media/image${i}.png`).async('uint8array'),bytes);
    }
  }
});
