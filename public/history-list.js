import {historyCard} from './task-history.js';

const mode = new URLSearchParams(location.search).get('mode');
const titles = {purchase:'充值及附加任务',renewal:'续费任务',check:'账号检查'};
const title = document.querySelector('#title');
const form = document.querySelector('#filter');
const summary = document.querySelector('#summary');
const results = document.querySelector('#results');
const more = document.querySelector('#more');
const from = document.querySelector('#from');
const to = document.querySelector('#to');
let version = 0;
let next = 0;

async function query(offset=0) {
  const current = ++version;
  more.hidden = true;
  if (!offset) results.replaceChildren();
  const params = new URLSearchParams({mode,offset});
  const start = new Date(from.value).getTime();
  const end = new Date(to.value).getTime();
  if (start > end) {
    summary.textContent = '开始时间不能晚于结束时间。';
    return;
  }
  // 以本机时间筛选批次开始时间，包含结束分钟内的所有秒。
  if (from.value) params.set('from',start);
  if (to.value) params.set('to',end+59999);
  summary.textContent = '正在查询…';
  try {
    const response = await fetch('/api/history-search?'+params,{cache:'no-store'});
    if (!response.ok) throw Error();
    const {items,total} = await response.json();
    if (current !== version) return;
    results.append(...items.map(historyCard));
    next = offset+items.length;
    summary.textContent = total ? `共 ${total} 个批次，已显示 ${next} 个。按本机开始时间倒序，包含归档。` : '未找到符合条件的批次。';
    more.hidden = next >= total;
  } catch {
    if (current !== version) return;
    summary.textContent = '查询失败，请检查本地服务和时间范围后重试。';
    more.hidden = !offset;
  }
}

if (Object.hasOwn(titles,mode)) {
  document.title = title.textContent = titles[mode]+'历史';
  form.onsubmit = event=>{event.preventDefault();query();};
  form.onreset = ()=>queueMicrotask(()=>query());
  form.oninput = ()=>{version++;more.hidden=true;summary.textContent='时间范围已修改，点击查询更新结果。';};
  more.onclick = ()=>query(next);
  query();
} else {
  form.hidden = true;
  summary.textContent = '任务类型无效，请从控制台重新打开。';
}
