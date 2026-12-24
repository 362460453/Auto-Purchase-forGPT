import {createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isTemporaryScreenshotName} from './temp-screenshots.mjs';

const fields = [
  'subscriptionType', 'accountCheckStatus', 'accountCheckError', 'screenshotStatus', 'screenshotError',
  'invoiceStatus', 'invoiceError', 'invoiceFileName', 'cpaStatus', 'cpaError', 'cpaJson',
  'twoFactorStatus', 'twoFactorError', 'twoFactorKey',
];
const invoiceName = /^invoice-[0-9a-f-]{36}\.pdf$/;
const durableFields = new Set(['invoiceFileName', 'cpaJson', 'twoFactorKey']);

// 同步刷盘后才替换目标，避免任务中断破坏已保存的结果。
function atomicWrite(target,bytes) {
  const tmp = target + '.' + randomUUID();
  try {
    writeFileSync(tmp,bytes,{mode:0o600,flag:'wx',flush:true});
    renameSync(tmp,target);
  } catch (error) {
    rmSync(tmp,{force:true});
    throw error;
  }
}

const attachment = (dir,index,ext) => join(dir,'第'+(index+1)+'行.'+ext);
const labels = new Map(Object.entries({pending:'待确认',completed:'已完成',failed:'失败',already_enabled:'原已启用',skipped:'未勾选'}));

// 仅从普通历史索引提取展示字段，绝不展开原始任务、私有结果或输入资料。
export function writeHistorySummary(root,batch) {
  if (!batch?.archived || !/^[a-f0-9-]{36}$/.test(batch.id)) return;
  const dir = join(root,'history',batch.id);
  const summary = {
    批次:batch.id, 任务:batch.title, 状态:batch.status, 开始时间:batch.started, 结束时间:batch.ended,
    明细:batch.rows.map(row=>({
      行号:row.index+1, 浏览器编号:row.serial, 执行状态:row.status, 详情:row.detail, 订阅类型:row.subscriptionType,
      截图:labels.get(row.screenshotStatus), 发票:labels.get(row.invoiceStatus),
      两步验证:labels.get(row.twoFactorStatus), 密钥已保存:!!row.keyRecorded,
      授权:labels.get(row.cpaStatus), 授权结果已保存:!!row.authorizationRecorded, 结束时间:row.finished,
    })),
  };
  atomicWrite(join(dir,'任务记录.json'),JSON.stringify(summary,null,2)+'\n');
}

// 只在原浏览器保留随机解锁凭据。每批独立派生密钥，行号和文件用途参与认证，禁止跨行替换。
function storage(root, id, credential) {
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{64}$/.test(credential || '')) throw Error('历史凭据不可用');
  const key = hkdfSync('sha256', Buffer.from(credential,'hex'), id, 'task-history-v1', 32);
  const dir = join(root,'history',id);
  const path = name => join(dir, name + '.enc');
  const aad = name => Buffer.from(id + '/' + name);
  function read(name) {
    const bytes = readFileSync(path(name));
    const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
    cipher.setAAD(aad(name));
    cipher.setAuthTag(bytes.subarray(12,28));
    return Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]);
  }
  function write(name, data) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(aad(name));
    const body = Buffer.concat([cipher.update(data),cipher.final()]);
    atomicWrite(path(name),Buffer.concat([iv,cipher.getAuthTag(),body]));
  }
  return {dir,read,write};
}

export function startArchive(root, id, credential, rows, options) {
  if (!/^[a-f0-9]{64}$/.test(credential || '')) throw Error('请刷新控制台后再启动，未取得历史保存凭据');
  const files = storage(root,id,credential);
  const entries = rows.map((row,i)=>({index:row.__uiIndex ?? i,email:String(row.email ?? '')}));
  try {
    mkdirSync(files.dir,{recursive:true,mode:0o700});
    files.write('batch',JSON.stringify({entries,options}));
    files.read('batch');
  } catch { throw Error('无法建立加密任务历史，请检查磁盘空间与写入权限，任务未启动'); }
  const saved = new Map(entries.map(({index})=>[index,{}]));
  return item => {
    const {index} = item;
    const prior = saved.get(index);
    if (!prior) throw Error('历史行号不匹配');
    const next = {...prior};
    for (const field of fields) {
      const value = item[field];
      if (typeof value !== 'string' || (!value && durableFields.has(field))) continue;
      if (field === 'invoiceFileName' && !invoiceName.test(value)) continue;
      next[field] = value;
    }
    if (item.status === 'skipped') next.noRenewal = true;
    // 单独保留截图副本，退出时仍照常清理工作目录。图片失败不能妨碍同一行保存密钥。
    if (item.screenshotUrl && !prior.hasScreenshot) {
      try {
        if (!item.screenshotUrl.startsWith('/api/screenshots/')) throw Error();
        const name = decodeURIComponent(item.screenshotUrl.slice('/api/screenshots/'.length));
        if (!isTemporaryScreenshotName(name)) throw Error();
        atomicWrite(attachment(files.dir,index,'png'),readFileSync(join(root,'screenshots',name)));
        next.hasScreenshot = true;
        delete next.imageError;
      } catch { next.imageError = true; }
    }
    if (next.invoiceFileName && (!prior.invoiceCopied || prior.invoiceFileName !== next.invoiceFileName)) {
      try {
        atomicWrite(attachment(files.dir,index,'pdf'),readFileSync(join(root,'invoices',next.invoiceFileName)));
        next.invoiceCopied = true;
      } catch { next.invoiceCopied = false; }
    }
    if (JSON.stringify(prior) !== JSON.stringify(next)) {
      const encoded = JSON.stringify(next);
      files.write(String(index),encoded);
      if (next.twoFactorKey && next.twoFactorKey !== prior.twoFactorKey && files.read(String(index)).toString() !== encoded) {
        throw Error('密钥保存校验失败');
      }
      saved.set(index,next);
    }
    return {twoFactorKeyArchived:Boolean(next.twoFactorKey),archiveFailed:Boolean(next.imageError || next.invoiceCopied === false)};
  };
}

export function readArchive(root,id,credential,action,index) {
  const files = storage(root,id,credential);
  const {entries,options} = JSON.parse(files.read('batch'));
  const selected = entries.filter(row => index === undefined || row.index === index);
  if (!selected.length) throw Error('没有对应行');
  if (action === 'image' || action === 'invoice') {
    if (!Number.isInteger(index)) throw Error('缺少行号');
    const {hasScreenshot,invoiceFileName,invoiceCopied} = JSON.parse(files.read(String(index)));
    if (action === 'image') {
      if (!hasScreenshot) throw Error('缺少截图');
      // 旧版加密图片仍可从原历史页读取。
      if (existsSync(join(files.dir,index+'-image.enc'))) return files.read(index+'-image');
      return readFileSync(attachment(files.dir,index,'png'));
    }
    if (invoiceCopied && existsSync(attachment(files.dir,index,'pdf'))) return readFileSync(attachment(files.dir,index,'pdf'));
    if (!invoiceName.test(invoiceFileName)) throw Error('缺少发票');
    return readFileSync(join(root,'invoices',invoiceFileName));
  }
  return selected.map(entry=>{
    let data;
    try { data = JSON.parse(files.read(String(entry.index))); }
    catch (error) {
      if (error.code !== 'ENOENT') return {...entry,archiveFailed:true};
      data = {};
    }
    const {twoFactorKey,cpaJson,invoiceFileName,...state} = data;
    if (state.hasScreenshot && !existsSync(attachment(files.dir,entry.index,'png')) && !existsSync(join(files.dir,entry.index+'-image.enc'))) {
      state.hasScreenshot = false;
      state.imageError = true;
    }
    const hasInvoice = Boolean(invoiceFileName && ((state.invoiceCopied && existsSync(attachment(files.dir,entry.index,'pdf'))) || existsSync(join(root,'invoices',invoiceFileName))));
    if (invoiceFileName && !hasInvoice) state.invoiceError = '发票文件已缺失';
    // 日常浏览只给出可用性；只有明确导出才读取到页面，绝不把文件名、令牌放进链接。
    return {...entry,...state,additionalOptions:options,hasInvoice,
      hasKey:Boolean(twoFactorKey),hasCpa:Boolean(cpaJson),...(action==='export'?{twoFactorKey,cpaJson}:{})};
  });
}
