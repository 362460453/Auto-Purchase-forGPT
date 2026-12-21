import { setTimeout as wait } from 'node:timers/promises';

export const MORELOGIN_BASE = 'http://127.0.0.1:40000';
export function validMoreLoginSerial(value) {
  return typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647;
}

export function moreLoginConnection({apiBase, apiKey} = {}) {
  const base = apiBase || process.env.MORELOGIN_API_BASE || MORELOGIN_BASE;
  if (typeof base !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/?$/.test(base)) {
    throw new Error('MoreLogin 接口地址必须是本机 HTTP 地址');
  }
  const key = apiKey ?? process.env.MORELOGIN_API_KEY ?? '';
  if (typeof key !== 'string' || /[\r\n]/.test(key)) throw new Error('MoreLogin 接口令牌格式无效');
  return {apiBase:new URL(base).origin, apiKey:key};
}

async function request(path, body, options, timeout = 8000) {
  const {apiBase,apiKey} = moreLoginConnection(options);
  const signals = [AbortSignal.timeout(timeout)];
  if (options.signal) signals.push(options.signal);
  let response, payload;
  try {
    response = await fetch(apiBase + '/api/env/' + path, {
      method:'POST', redirect:'error', signal:AbortSignal.any(signals),
      headers:{'Content-Type':'application/json',...(apiKey ? {Authorization:apiKey} : {})},
      body:JSON.stringify(body),
    });
    payload = await response.json();
  } catch {
    options.signal?.throwIfAborted();
    throw new Error('无法访问 MoreLogin 本地接口，请检查客户端和接口地址');
  }
  if (!response.ok || payload?.code !== 0) {
    // 客户端原文可能带有环境资料，只返回可核对的错误码。
    const code = Number.isInteger(payload?.code) ? payload.code : response.status;
    throw new Error(`MoreLogin 接口请求失败（${path}，错误码 ${code}），请核对序号、令牌和窗口状态`);
  }
  return payload.data;
}

const validPort = port => /^\d{1,5}$/.test(port) && Number(port)>0 && Number(port)<=65535;
const validId = id => typeof id === 'string' && /^\d+$/.test(id);

export async function getMoreLoginActivePort(options) {
  const {profileId} = options;
  if (!validId(profileId)) throw new Error('缺少 MoreLogin 环境标识');
  const data = await request('status',{envId:profileId},options);
  if (data?.envId !== profileId) throw new Error('MoreLogin 返回的环境标识不一致');
  // 全局状态可能滞后或来自另一台电脑，本机流程使用 localStatus。
  if (data.localStatus === 'stopped') return null;
  const port = String(data.debugPort ?? '');
  if (data.localStatus !== 'running' || !validPort(port)) throw new Error('MoreLogin 本机调试端口未就绪');
  return port;
}

export async function stopMoreLoginProfile(options) {
  if (!validId(options.profileId)) return false;
  try {
    await request('close',{envId:options.profileId},{...options,signal:undefined},5000);
    return true;
  } catch { return false; }
}

export async function startMoreLoginProfile(options) {
  const {serialNumber,signal} = options;
  if (!validMoreLoginSerial(serialNumber)) throw new Error('MoreLogin 序号必须是客户端列表中的数字序号');
  signal?.throwIfAborted();
  // 启动请求发出后保留响应，取消时也要取得此次启动的环境 ID 才能定向关窗。
  const data = await request('start',{uniqueId:Number(serialNumber)},{...options,signal:undefined},120000);
  const profileId = data?.envId;
  try {
    signal?.throwIfAborted();
    const debugPort = String(data?.debugPort ?? '');
    if (!validId(profileId) || !validPort(debugPort)) throw new Error('MoreLogin 未返回有效的环境标识或调试端口');
    // 启动可能早于 CDP 就绪。只查询返回的本机端口，避免重复启动窗口。
    for (let attempt=0; attempt<40; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(1500);
      const check = await fetch(`http://127.0.0.1:${debugPort}/json/version`,{
        redirect:'error',signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
      }).then(response=>response.ok ? response.json() : null).catch(()=>null);
      if (check?.webSocketDebuggerUrl) {
        const ws = new URL(check.webSocketDebuggerUrl);
        if (ws.origin !== `ws://127.0.0.1:${debugPort}` || !ws.pathname.startsWith('/devtools/browser/')) {
          throw new Error('MoreLogin 调试地址与启动窗口不一致');
        }
        return {profileId,debugPort,browserWs:ws.href};
      }
      await wait(300,undefined,{signal});
    }
    throw new Error('MoreLogin 调试端口未就绪');
  } catch (error) {
    await stopMoreLoginProfile({...options,profileId});
    throw error;
  }
}

export async function readMoreLoginEmail(options) {
  const data = await request('detail',{envId:options.profileId},options);
  if (data?.id !== options.profileId) throw new Error('MoreLogin 环境标识不一致');
  // 接口包含密码等字段，此处只取账号邮箱，确保不会把其他内容写入日志或返回给前端。
  const email = typeof data.accountInfo?.username === 'string' ? data.accountInfo.username.trim() : '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}
