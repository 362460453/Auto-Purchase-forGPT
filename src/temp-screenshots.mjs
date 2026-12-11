import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const screenshotDirectory = fileURLToPath(new URL('../data/screenshots/', import.meta.url));

const invalidFilenameCharacters = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const screenshotTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'short',
  timeStyle: 'medium',
});

export function isTemporaryScreenshotName(name) {
  return name.endsWith('.png') && name.search(invalidFilenameCharacters) === -1;
}

function screenshotAccountName(email) {
  const cleaned = String(email || '').trim().toWellFormed().replace(invalidFilenameCharacters, '_');
  let name = '';
  // 预留日期、时间和重名序号的空间，按字节截断并保留完整字符。
  let remainingBytes = 220;
  for (const character of cleaned) {
    remainingBytes -= Buffer.byteLength(character);
    if (remainingBytes < 0) break;
    name += character;
  }
  return name || '未填写邮箱';
}

export async function writeTemporaryScreenshot(email, bytes, capturedAt = new Date()) {
  const timestamp = screenshotTime.format(capturedAt).replace(' ', '_').replaceAll(':', '-');
  const stem = `${screenshotAccountName(email)}_${timestamp}`;
  try {
    await mkdir(screenshotDirectory, { recursive: true });
    // 同邮箱同秒的截图也要分别保存，并发写入不得覆盖已有文件。
    for (let copyNumber = 1; ; copyNumber++) {
      const name = copyNumber === 1 ? `${stem}.png` : `${stem}-${copyNumber}.png`;
      try {
        await writeFile(join(screenshotDirectory, name), bytes, { flag: 'wx' });
        return `/api/screenshots/${encodeURIComponent(name)}`;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  } catch {
    // 文件系统原始报错含路径，不能让包含邮箱的文件名进入任务日志。
    throw new Error('无法保存账单截图');
  }
}

export async function clearTemporaryScreenshots() {
  // 截图只给当前运行会话复制，关闭本地服务后立刻删掉，不进 git、不长期留 Billing 页面。
  await rm(screenshotDirectory, { recursive: true, force: true });
}
