import {embedImages} from './cell-images.js';
import { buildRenewalResultsRows, buildResultsRows } from './task-export.js';
// 随控制台加载本地组件，服务关闭后已在页面内存中的 CPA/Key 仍能导出，不依赖 CDN。
import './vendor/exceljs-4.4.0.min.js';

export const EXCEL_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function exportError(message) {
  return Object.assign(new Error(message), {exportMessage:message});
}

export async function loadExportScreenshot(url) {
  // 只读取当前服务生成的 PNG，不跟随外部重定向，也不使用远程图片链接代替内嵌图片。
  if (!/^\/api\/screenshots\/(?:[a-zA-Z0-9._~!'()*-]|%[0-9a-fA-F]{2})+\.png$/.test(url)
    || /%(?:2f|5c)/i.test(url)) throw new Error('截图路径无效');
  // 图片读取是本地文件操作，15 秒无响应则标明图片缺失，避免整份结果无法导出。
  const response = await fetch(url, {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error('截图不可用');
  const bytes = new Uint8Array(await response.arrayBuffer());
  return parseScreenshot(bytes);
}

export function parseScreenshot(bytes) {
  const signature = [137,80,78,71,13,10,26,10];
  if (bytes.length < 45 || bytes.length > 15 * 1024 * 1024
    || !signature.every((byte, index) => bytes[index] === byte)
    || String.fromCharCode(...bytes.slice(12,16)) !== 'IHDR'
    || String.fromCharCode(...bytes.slice(-8,-4)) !== 'IEND') throw new Error('截图不是完整 PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16), height = view.getUint32(20);
  if (!width || !height || width > 20000 || height > 20000) throw new Error('截图尺寸无效');
  return {bytes, width, height};
}

export async function buildResultsWorkbook(rows, states, pendingSubscriptionType = '', {
  ExcelJS, loadScreenshot = loadExportScreenshot,
} = {}) {
  const records = buildResultsRows(rows, states, pendingSubscriptionType);
  const profileWidth = records[0][5] === '比特窗口 ID / 序号' ? 35 : 18;
  return buildWorkbookWithScreenshots(records, states, {
    ExcelJS, loadScreenshot, sheetName:'任务结果', imageHeading:'Billing 截图',
    widths:[34,22,23,36,30,profileWidth,16,44,26,28,32,32,28,24,34],
  });
}

async function buildWorkbookWithScreenshots(records, states, {ExcelJS, loadScreenshot, sheetName, widths, imageHeading, workbook = new ExcelJS.Workbook()}) {
  const screenshotStatusColumn = records[0].indexOf('截图状态') + 1;
  records[0].push(imageHeading);
  const imageColumn = records[0].length;
  records.slice(1).forEach(record => record.push(''));
  const sheet = addTextSheet(workbook, records, sheetName, widths);
  const images = [];
  const missingImages = [];
  // 按原任务行序号绑定图片；单张图片失效不丢弃其他账号结果，也不修改页面里的任务状态。
  for (let index = 0; index < records.length - 1; index++) {
    const state = states[index] || {};
    const row = sheet.getRow(index + 2);
    if (!state.screenshotUrl) {
      row.getCell(imageColumn).value = state.screenshotError ? '截图失败' : state.additionalOptions?.includes('screenshot') ? '尚未取得截图' : '无截图';
      continue;
    }
    try {
      const {bytes, width, height} = await loadScreenshot(state.screenshotUrl);
      const scale = Math.min(1, 220 / width, 120 / height);
      row.height = Math.max(32, (height * scale + 8) * 0.75);
      const cell = row.getCell(imageColumn);
      cell.numFmt = 'General';
      // Excel 和新版 WPS 均通过 vm 元数据读取单元格里的原图。
      cell.value = {error:'#VALUE!'};
      images.push({address:cell.address, bytes});
    } catch {
      missingImages.push(index + 1);
      row.getCell(screenshotStatusColumn).value = '已截图；导出时图片不可用';
      row.getCell(imageColumn).value = '图片读取失败或已清理，请重新截图后导出';
    }
  }
  return {workbook, images, sheetId:sheet.id, imageCount:images.length, missingImages};
}

export async function buildResultsExcel(rows, states, pendingSubscriptionType = '', options = {}) {
  const ExcelJS = options.ExcelJS || globalThis.ExcelJS;
  if (!ExcelJS?.Workbook) throw exportError('Excel 导出组件未就绪，请检查本地服务');
  const result = await buildResultsWorkbook(rows, states, pendingSubscriptionType, {...options,ExcelJS});
  return encodeWorkbook(result);
}

export async function buildRenewalResultsExcel(rows, {ExcelJS = globalThis.ExcelJS, loadScreenshot = loadExportScreenshot} = {}) {
  if (!ExcelJS?.Workbook) throw exportError('Excel 导出组件未就绪，请检查本地服务');
  const result = await buildWorkbookWithScreenshots(buildRenewalResultsRows(rows), rows, {
    ExcelJS, loadScreenshot, sheetName:'续费任务', imageHeading:'账单截图',
    widths:[10,18,36,24,22,16,53,24,24,24,34],
  });
  return encodeWorkbook(result);
}

export async function buildAccountExcel(records) {
  const workbook = new globalThis.ExcelJS.Workbook();
  addTextSheet(workbook, [['原行号','浏览器序号','邮箱','CPA状态','2FA状态','cpa','2fa'],...records],
    '账号结果',[10,24,36,30,42,48,36]);
  return encodeWorkbook({workbook,images:[]});
}

export async function buildHistoryExcel(summary, columns, rows, {renewal, account, states, loadScreenshot, ExcelJS = globalThis.ExcelJS}) {
  if (!ExcelJS?.Workbook) throw exportError('表格组件未就绪，请检查本地服务');
  const workbook = new ExcelJS.Workbook();
  const asText = records => records.map(record => record.map(value => String(value ?? '')));
  addTextSheet(workbook, asText([['项目', '内容'], ...summary]), '批次信息', [22, 50]);
  const result = await buildWorkbookWithScreenshots(asText([columns,...rows]), states, {
    workbook, ExcelJS, loadScreenshot, sheetName:account?'账号明细':renewal?'续费明细':'充值明细', imageHeading:'账单截图',
    widths:[10, 18, 36, 24, 17, 55, 24, 24, 32, 32, 32, 32, 38, 42, 34],
  });
  return encodeWorkbook(result);
}

function addTextSheet(workbook, records, sheetName, widths) {
  // Excel 单元格最多 32767 字符；错误只含行号和列名，避免静默截断原始记录。
  for (let row = 1; row < records.length; row++) {
    for (let column = 0; column < records[row].length; column++) {
      if (records[row][column].length > 32767) throw exportError(`第 ${row} 条的“${records[0][column]}”超过 Excel 单元格长度限制，未导出，请先单独保存该结果`);
    }
  }
  const sheet = workbook.addWorksheet(sheetName, {views:[{state:'frozen', xSplit:1, ySplit:1}]});
  sheet.columns = widths.map(width => ({width}));
  sheet.addRows(records);
  sheet.autoFilter = {from:{row:1,column:1}, to:{row:records.length,column:records[0].length}};
  sheet.eachRow((row, index) => {
    row.height = index === 1 ? 30 : 32;
    row.eachCell({includeEmpty:true}, cell => {
      cell.numFmt = '@';
      cell.font = {name:'Calibri', size:11, ...(index === 1 ? {bold:true,color:{argb:'FFFFFFFF'}} : {})};
      cell.alignment = {vertical:'top', wrapText:true};
      cell.fill = {type:'pattern',pattern:'solid',fgColor:{argb:index === 1 ? 'FF243B53' : index % 2 ? 'FFF3F6F9' : 'FFFFFFFF'}};
    });
  });
  return sheet;
}

async function encodeWorkbook(result) {
  const {workbook, imageCount, missingImages} = result;
  try {
    const buffer = await embedImages(await workbook.xlsx.writeBuffer(), result);
    return {blob:new Blob([buffer], {type:EXCEL_MIME}), imageCount, missingImages};
  } catch {
    throw exportError('Excel 文件生成失败，当前页面结果仍保留，请重试');
  }
}
