import { randomUUID } from 'node:crypto';
import {startArchive, readArchive, writeHistorySummary} from './result-archive.mjs';

export function createJobResults(root) {
  const jobs = new Map();
  return {
    create(jobId, config) {
      const token = randomUUID();
      const archive = config && startArchive(root, jobId, config.credential, config.rows, config.options);
      jobs.set(jobId, { token, rows: new Map(), archive });
      return token;
    },
    capture(event) {
      const job = jobs.get(event.jobId);
      // 两种秘密分别合并，后续附加项状态更新不能清掉已取得的另一种结果。
      const sanitize = item => {
        const { twoFactorKey, cpaJson, invoiceFileName, ...safe } = item;
        const secrets = {};
        for (const [field, value] of Object.entries({twoFactorKey, cpaJson, invoiceFileName})) {
          if (typeof value !== 'string') continue;
          safe[`${field}Available`] = Boolean(value);
          if (value) secrets[field] = value;
        }
        if (job && Number.isInteger(item.index) && Object.keys(secrets).length) {
          job.rows.set(item.index, {...job.rows.get(item.index), index:item.index, ...secrets});
        }
        if (job?.archive && Number.isInteger(item.index)) {
          try {
            const status = job.archive(item);
            if (twoFactorKey) safe.twoFactorKeyArchived = status.twoFactorKeyArchived;
            if (status.archiveFailed) safe.archiveFailed = true;
          } catch {
            safe.archiveFailed = true;
            if (twoFactorKey) safe.twoFactorKeyArchived = false;
          }
        }
        return safe;
      };
      // SSE 与日志只携带可用性；秘密仅凭当前批次随机令牌读取。
      const safe = sanitize(event);
      if (Array.isArray(safe.results)) safe.results = safe.results.map(sanitize);
      if (job && ['job_finished','job_failed'].includes(event.type)) delete job.archive;
      return safe;
    },
    saveSummary(batch) { writeHistorySummary(root,batch); },
    history(jobId, credential, action, index) {
      return readArchive(root,jobId,credential,action,index);
    },
    read(jobId, token) {
      const job = jobs.get(jobId);
      if (!job || !token || token !== job.token) return null;
      return [...job.rows.values()];
    },
  };
}
