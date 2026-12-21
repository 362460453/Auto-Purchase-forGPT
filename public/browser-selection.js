export const BROWSER_SERIAL_COLUMN = 'browserSerialNumber';
export const browserNames = {ads:'AdsPower', bit:'比特浏览器', morelogin:'MoreLogin', 'google-incognito':'谷歌无痕模式'};
export const moreLoginDefaultBase = 'http://127.0.0.1:40000';

export function selectedBrowser() {
  return document.querySelector?.('#recharge-type')?.value || 'ads';
}

export function browserSupportsAllPages(type = selectedBrowser()) {
  return type === 'ads' || type === 'morelogin';
}

export function browserConnection(type, settings) {
  if (type === 'morelogin') return {apiBase:settings.moreLoginApiBase || moreLoginDefaultBase,apiKey:settings.moreLoginApiKey || ''};
  if (type === 'bit') return {apiBase:settings.bitApiBase,apiKey:settings.bitApiKey};
  return {apiBase:settings.apiBase,apiKey:settings.apiKey};
}

const busyPages = new Set();
export function setBrowserSelectionBusy(page, busy) {
  if (busy) busyPages.add(page);
  else busyPages.delete(page);
  const select = document.querySelector?.('#recharge-type');
  if (select) select.disabled = busyPages.size > 0;
}
