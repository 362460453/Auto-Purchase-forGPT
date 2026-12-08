const DEFAULT_BASE = 'http://127.0.0.1:54345';

async function requestBitBrowser(path, {apiBase = DEFAULT_BASE, apiKey = '', body, signal}) {
  let endpoint;
  try {
    const base = new URL(apiBase);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error();
    endpoint = base.href.replace(/\/$/, '') + path;
  } catch {
    throw new Error('比特浏览器本地接口地址无效，请检查设置');
  }
  let response;
  try {
    response = await fetch(endpoint, {
      method:'POST',
      headers:{'Content-Type':'application/json', ...(apiKey ? {'x-api-key':apiKey} : {})},
      body:JSON.stringify(body),
      redirect:'error',
      signal,
    });
  } catch {
    throw new Error('无法连接比特浏览器，请检查本地接口是否已启动');
  }
  if (response.status === 401 || response.status === 403) throw new Error('比特浏览器密钥验证失败，请检查设置');
  if (!response.ok) throw new Error(`比特浏览器接口请求失败（HTTP ${response.status}）`);
  // 接口响应可能包含连接地址或其他窗口资料，日志只写固定的失败原因。
  const result = await response.json().catch(() => null);
  if (result?.success !== true) throw new Error('比特浏览器未能处理窗口请求，请核对窗口 ID、密钥及窗口状态');
  return result.data;
}

export async function resolveBitBrowserWindowIds(references, connection, emails = []) {
  const sequenceOf = reference => /^\d+$/.test(reference) && Number.isSafeInteger(Number(reference)) ? Number(reference) : null;
  const normalizeEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const lookups = references.map((reference, index) => {
    const sequence = sequenceOf(reference);
    if (sequence !== null) return {key:`seq:${sequence}`, sequence};
    if (reference) return null;
    const email = normalizeEmail(emails[index]);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error(`提交的第 ${index + 1} 行缺少有效邮箱，请填写邮箱或完整窗口 ID`);
    }
    return {key:`email:${email}`, byEmail:true};
  });
  const requested = new Set(lookups.filter(Boolean).map(lookup => lookup.key));
  if (!requested.size) return references;

  const idsByLookup = new Map();
  const pageSize = 100;
  const signal = AbortSignal.timeout(10000);
  const sequences = lookups.flatMap(lookup => lookup?.sequence === undefined ? [] : [lookup.sequence]);
  const range = lookups.some(lookup => lookup?.byEmail) ? {} : {minSeq:Math.min(...sequences), maxSeq:Math.max(...sequences)};
  // 含邮箱时检查整个窗口列表，防止另一个分页里的同邮箱窗口被误判成唯一匹配。
  // 整批只读查询共用一次时限，避免本地接口不响应时一直卡在启动前。
  for (let page = 0; ; page++) {
    const data = await requestBitBrowser('/browser/list', {...connection, body:{page, pageSize, ...range}, signal});
    if (!Array.isArray(data?.list)) throw new Error('比特浏览器未返回有效窗口列表');
    for (const item of data.list) {
      const sequence = sequenceOf(String(item?.seq ?? ''));
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      for (const key of [`seq:${sequence}`, `email:${normalizeEmail(item?.userName)}`]) {
        if (!requested.has(key)) continue;
        if (!idsByLookup.has(key)) idsByLookup.set(key, new Set());
        idsByLookup.get(key).add(id);
      }
    }
    if (data.list.length < pageSize || (page + 1) * pageSize >= Number(data.totalNum)) break;
  }

  return references.map((reference, index) => {
    const lookup = lookups[index];
    if (!lookup) return reference;
    const matches = idsByLookup.get(lookup.key);
    if (matches?.size !== 1) {
      if (lookup.byEmail) throw new Error(`提交的第 ${index + 1} 行邮箱未匹配到唯一的比特窗口，请核对窗口的平台账号或填写完整窗口 ID`);
      throw new Error(`比特浏览器序号 ${reference} 未找到唯一窗口，请核对客户端序号或填写完整窗口 ID`);
    }
    return matches.values().next().value;
  });
}

function debugPortFrom(address, protocol) {
  if (typeof address !== 'string' || !address) return '';
  try {
    const url = new URL(address.includes('://') ? address : `${protocol}://${address}`);
    // 共用 CDP 流程从本机调试端口枚举页面，不能把远程地址误读成本机端口。
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.port : '';
  } catch {
    return '';
  }
}

export async function startBitBrowserProfile({serialNumber, apiBase, apiKey, signal}) {
  const id = String(serialNumber || '').trim();
  if (!id) throw new Error('缺少比特浏览器窗口 ID');
  const data = await requestBitBrowser('/browser/open', {apiBase, apiKey, body:{id, queue:true}, signal});
  const debugPort = debugPortFrom(data?.http, 'http') || debugPortFrom(data?.ws, 'ws');
  if (!debugPort) throw new Error('比特浏览器未返回可用的本机调试端口');
  return {serialNumber:id, debugPort};
}

export async function stopBitBrowserProfile({serialNumber, apiBase, apiKey}) {
  const id = String(serialNumber || '').trim();
  if (!id) return false;
  try {
    // 窗口关闭走清理请求，最多等 5 秒，避免接口卡住时一直占用并发位。
    await requestBitBrowser('/browser/close', {apiBase, apiKey, body:{id}, signal:AbortSignal.timeout(5000)});
    return true;
  } catch {
    return false;
  }
}
