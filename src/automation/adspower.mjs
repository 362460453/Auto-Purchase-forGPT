const DEFAULT_BASE = 'http://127.0.0.1:50325';
const headers = (apiKey = '') => ({'Content-Type':'application/json',...(apiKey ? {Authorization:`Bearer ${apiKey}`} : {})});
async function json(response) {
  const text = await response.text();
  let body = {};
  try { body = JSON.parse(text); } catch {}
  if (!response.ok || (typeof body.code === 'number' && body.code !== 0)) {
    const error = new Error(`AdsPower 请求失败: ${body.msg || response.statusText}`);
    error.apiCode = Number.isInteger(body.code) ? body.code : undefined;
    error.httpStatus = response.status;
    throw error;
  }
  return body;
}

// 客户端原文可能包含环境资料。账号页面只显示已知错误类别和数值错误码。
function startFailure(error) {
  const message = error.message || '';
  const reason = error.httpStatus === 429 || /too many requests|rate limit|频繁|限流/i.test(message) ? '请求过于频繁'
    : /already open|already running|使用中|已打开|已启动|占用/i.test(message) ? '窗口已打开或被占用'
    : /permission|forbidden|unauthorized|api.?key|权限|密钥/i.test(message) ? '请检查接口密钥或操作权限'
    : /proxy|代理/i.test(message) ? '代理异常'
    : /profile not found|profile does not exist|环境不存在/i.test(message) ? '未找到环境'
    : /fetch failed|timeout|timed out/i.test(message) ? '客户端连接失败或超时'
    : '客户端未能启动窗口';
  const code = error.apiCode ?? error.httpStatus;
  return code === undefined ? reason : `${reason}（错误码 ${code}）`;
}
function endpoint(body) { const data = body.data || body; const ws = data.ws?.puppeteer || data.ws?.puppeteer_url || data.ws || ''; const port = data.debug_port || data.debugPort || String(ws).match(/127\.0\.0\.1:(\d+)/)?.[1] || ''; return {debugPort:String(port || ''),browserWs:typeof ws === 'string' ? ws : ''}; }
export async function startAdsPowerProfile({serialNumber,apiBase = DEFAULT_BASE,apiKey = '',signal,openDetectionTab = false}) {
  const profileNo = String(serialNumber || '').trim();
  if (!profileNo) throw new Error('缺少 adsPowerSerialNumber');
  const base = apiBase.replace(/\/$/,'');
  // 仅账号入口显式打开检测页，其他任务保留原有的新旧接口参数。
  const payload = {profile_no:profileNo,last_opened_tabs:'0',proxy_detection:openDetectionTab ? '1' : '0',password_filling:'0',password_saving:'0'};
  const legacyQuery = new URLSearchParams({serial_number:profileNo});
  if (openDetectionTab) legacyQuery.set('ip_tab','1');
  const attempts = [
    () => fetch(`${base}/api/v2/browser-profile/start`,{method:'POST',headers:headers(apiKey),body:JSON.stringify(payload),signal}),
    () => fetch(`${base}/api/v1/browser/start?${legacyQuery}`,{headers:headers(apiKey),signal}),
  ];
  const errors = [], reasons = [];
  for (const attempt of attempts) {
    try {
      const result = endpoint(await json(await attempt()));
      if (result.debugPort || result.browserWs) return {serialNumber:profileNo,...result};
      reasons.push('未返回调试端口');
    } catch (error) {
      errors.push(error.message);
      reasons.push(startFailure(error));
    }
  }
  const failure = new Error(`无法启动 AdsPower 编号 ${profileNo}: ${errors.join(' | ')}`);
  failure.startReason = reasons[0] === reasons[1] ? reasons[0] : `新版接口${reasons[0]}，旧版接口${reasons[1]}`;
  throw failure;
}
export async function stopAdsPowerProfile({serialNumber, apiBase = DEFAULT_BASE, apiKey = ''}) {
  try {
    // 任务已结束后的关闭请求最多等 5 秒，避免 AdsPower API 无响应一直占用并发位；这不是业务阶段时限。
    await json(await fetch(`${apiBase.replace(/\/$/,'')}/api/v1/browser/stop?serial_number=${encodeURIComponent(String(serialNumber).trim())}`, {
      headers:headers(apiKey), signal:AbortSignal.timeout(5000),
    }));
    return true;
  } catch { return false; }
}
