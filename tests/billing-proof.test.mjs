import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {inspectBillingProof, setBillingBrowserZoom, readBillingBrowserZoom} from '../src/automation/billing-proof.mjs';

function fixture({email = 'fixture@example.invalid', clipped = false, covered = false, loading = ''} = {}) {
  const nodes = [];
  function node(tag, text, top, parent, extra = {}) {
    const n = {tag, textContent:text, parentElement:parent,
      rect:{left:100, right:400, top, bottom:top+24, width:300, height:24},
      style:{display:'block', visibility:'visible', overflowX:'visible', overflowY:'visible'}, ...extra};
    n.getBoundingClientRect = () => n.rect;
    n.closest = selector => {
      for (let p=n;p;p=p.parentElement) if (selector.split(',').includes(p.tag)) return p;
      return null;
    };
    n.contains = other => {for(let p=other; p; p=p.parentElement) if(p===n) return true; return false;};
    n.querySelectorAll = selector => nodes.filter(other => other!==n && n.contains(other) && selector.split(',').includes(other.tag));
    nodes.push(n);
    return n;
  }
  const root = node('html', '', 0, null);
  const body = node('body', '', 0, root, {innerText:loading});
  const panel = node('section', '', 0, body, {
    rect:{left:0,right:800,top:0,bottom:clipped?200:600,width:800,height:clipped?200:600},
    style:{overflowY:'auto'},
  });
  const plan = node('h2', 'ChatGPT Pro 100', 40, panel);
  const field = node('section', '', 180, panel);
  node('div', 'Billing email', 180, field);
  const value = node('div', email, 220, field);
  const context = vm.createContext({location:{origin:'https://chatgpt.com'},innerWidth:800,innerHeight:600,
    getComputedStyle:n=>n.style,
    document:{body,documentElement:root,querySelectorAll:selector=>nodes.filter(n=>selector.split(',').includes(n.tag)),
      elementFromPoint:(x,y)=>covered?body:[...nodes].reverse().find(n=>n.rect.top<=y && n.rect.bottom>=y)},
  });
  return {context, value, plan, panel, node, inspect:amount=>vm.runInContext(`(${inspectBillingProof.toString()})(${JSON.stringify(amount)})`,context)};
}

test('当前免费版和交易行分别识别，充值只核对首行同档交易，单截图不依赖交易',()=>{
  const f=fixture();
  f.context.Date={now:()=>Date.UTC(2026,11,17),UTC:Date.UTC};
  const table=f.node('table','',100,f.panel);
  const row=(product,status,amount,y)=>{
    const r=f.node('tr','',y,table);
    r.cells=[product,'12/17/2026',status,amount].map(value=>f.node('td',value,y,r));
    f.node('a','',y,r);
    return r;
  };
  const latest=row('ChatGPT Pro 200','Due','$200.00',100);
  const old=row('ChatGPT Pro 200','Due','$200.00',140);
  table.querySelectorAll=selector=>selector==='tbody tr'?[latest,old]:[];
  const query=f.context.document.querySelectorAll;
  f.context.document.querySelectorAll=selector=>selector==='table[aria-label="Transaction history"]'?[table]:query(selector);
  f.plan.textContent='ChatGPT Free';
  assert.equal(f.inspect('200').freePlan,true);
  assert.equal(f.inspect('200').transactionStatus,'Due');
  assert.equal(f.inspect('100').transactionStatus,'');
  f.plan.textContent='ChatGPT Pro 200';
  assert.equal(f.inspect().screenshotReady,true);
  assert.equal(f.inspect().transactionStatus,'');
  latest.cells[2].textContent='Paid';
  assert.equal(f.inspect(200).transactionStatus,'Paid');
  f.plan.textContent='ChatGPT Free';
  assert.equal(f.inspect(200).screenshotReady,true);
  assert.equal(f.inspect().screenshotReady,false);
  latest.cells[1].textContent='11/17/2026';
  assert.equal(f.inspect(200).screenshotReady,false);
  latest.cells[1].textContent='12/17/2026';
  latest.cells[0].textContent='ChatGPT Plus';
  assert.equal(f.inspect(200).transactionStatus,'');
});

test('旧套餐在交易表里不能代替当前套餐，首个候选被裁切时仍检查后续可见标题',()=>{
  const f=fixture();
  f.plan.rect.top=-10;
  const table=f.node('table','',90,f.panel);
  f.node('span','ChatGPT Pro 100',90,table);
  assert.equal(f.inspect().screenshotReady,false);
  f.node('h3','ChatGPT Pro 200',135,f.panel);
  const result=f.inspect();
  assert.equal(result.screenshotReady,true);
  assert.equal(JSON.parse(result.layout)[0][1],135);
  f.plan.textContent='';
  f.panel.querySelectorAll('h3')[0].textContent='';
  assert.equal(f.inspect().ready,false);
});

test('按套餐文字范围检查，中心点失效仍可通过，大片遮挡或文字越界不通过',()=>{
  const f=fixture();
  const doc=f.context.document;
  const textRect={...f.plan.rect,width:100,right:200};
  f.plan.rect.right=900;
  doc.createRange=()=>({selectNodeContents:node=>assert.equal(node,f.plan),getBoundingClientRect:()=>textRect});
  const hit=doc.elementFromPoint;
  doc.elementFromPoint=(x,y)=>y<80 && x===150?doc.body:hit(x,y);
  assert.equal(f.inspect().screenshotReady,true);
  doc.elementFromPoint=(x,y)=>y<80 && x>=150?doc.body:hit(x,y);
  assert.equal(f.inspect().screenshotReady,false);
  doc.elementFromPoint=hit;
  textRect.left=-10;
  assert.equal(f.inspect().screenshotReady,false);
});

test('Billing 标题出现但邮箱未加载时不截图，完整值可见后才就绪且不返回邮箱', () => {
  const f=fixture({email:''});
  assert.equal(f.inspect().ready,true);
  assert.equal(f.inspect().screenshotReady,false);
  f.value.textContent='fixture@example.invalid';
  const state=f.inspect();
  assert.equal(state.screenshotReady,true);
  assert.ok(!JSON.stringify(state).includes('fixture@example.invalid'));
});

test('已进入 Billing 时先允许缩放，邮箱尚未渲染不阻塞进入缩放阶段', () => {
  const f=fixture({email:''});
  f.context.location.pathname='/settings/billing';
  f.context.document.querySelectorAll=()=>[];
  assert.equal(f.inspect().billingOpen,true);
  assert.equal(f.inspect().screenshotReady,false);
});

test('交易列表仍在同步或为空时允许截图，但仍需套餐和邮箱完整入镜', () => {
  for (const loading of ['Loading transactions…','No transactions']) {
    assert.equal(fixture({loading}).inspect().screenshotReady,true);
    assert.equal(fixture({loading,email:''}).inspect().screenshotReady,false);
    assert.equal(fixture({loading,covered:true}).inspect().screenshotReady,false);
  }
});

test('邮箱被滚动容器裁切、遮挡或设置仍加载中时不能误判截图就绪', () => {
  for(const options of [{clipped:true},{covered:true},{loading:'Loading settings'},{email:'Loading…'}]) {
    assert.equal(fixture(options).inspect().screenshotReady,false,JSON.stringify(options));
  }
  const f=fixture();f.context.location.origin='https://example.invalid';
  assert.equal(f.inspect().screenshotReady,false);
});


test('浏览器 Zoom 使用原生快捷键，Mac/Windows 分别使用 Cmd/Ctrl，并核对每档实际缩放', async () => {
  for (const platform of ['darwin','win32']) {
    let zoom=1.25;
    const events=[], expectedZoom=[];
    const page={command:async(method,event)=>{
      if(method==='Runtime.evaluate') return {result:{value:true}};
      if(method==='Input.dispatchKeyEvent') {
        events.push(event);
        if(event.type==='rawKeyDown') zoom=event.key==='0'?1:({1:0.9,0.9:0.8,0.8:0.75}[zoom]);
      } else if(method==='Page.getLayoutMetrics') return {cssVisualViewport:{zoom,scale:1}};
      else assert.fail(method);
    }};
    await setBillingBrowserZoom(page,async(read,accept)=>{
      const actual=await read();assert.equal(accept(actual),true);expectedZoom.push(actual);return actual;
    },platform);
    assert.deepEqual(expectedZoom,[1,0.9,0.8,0.75]);
    assert.deepEqual(events.map(e=>e.type),Array(4).fill(['rawKeyDown','keyUp']).flat());
    assert.deepEqual(events.filter(e=>e.type==='rawKeyDown').map(e=>e.key),['0','-','-','-']);
    assert.ok(events.every(e=>e.modifiers===(platform==='darwin'?4:2)));
    assert.ok(events.every(e=>e.text===e.key && e.unmodifiedText===e.key));
    assert.equal(events[0].nativeVirtualKeyCode,platform==='darwin'?29:48);
    assert.equal(events[2].nativeVirtualKeyCode,platform==='darwin'?27:189);
  }
});

test('已有 75% 不重复缩放；快捷键无效或缺少浏览器 Zoom 时不能继续截图', async () => {
  const page={command:async(method)=>{
    if(method==='Page.getLayoutMetrics') return {cssVisualViewport:{zoom:0.75}};
    assert.fail(method);
  }};
  await setBillingBrowserZoom(page,()=>assert.fail('已有 75% 不应等待'),'darwin');
  // pinch scale 不能作为原生 Zoom 证据。
  assert.ok(Number.isNaN(await readBillingBrowserZoom({command:async()=>({cssVisualViewport:{scale:0.75}})})));
  let keys=0;
  await assert.rejects(setBillingBrowserZoom({command:async(method)=>{
    if(method==='Runtime.evaluate') return {result:{value:true}};
    if(method==='Input.dispatchKeyEvent') keys++;
    return {cssVisualViewport:{zoom:1.25}};
  }},async(read,accept)=>{
    assert.equal(accept(await read()),false);throw Error('整行超时');
  },'darwin'),/整行超时/);
  assert.equal(keys,2);
});

test('账单页按实测缩放继续，跳过中间档位或已到 75% 时不多按', async () => {
  for (const steps of [[1,0.75],[1.25,0.75],[1,0.8,0.75],[0.9,0.75],[0.8,0.75]]) {
    let index=0;
    const page={command:async(method,event)=>{
      if (method==='Runtime.evaluate') return {result:{value:true}};
      if (method==='Page.getLayoutMetrics') return {cssVisualViewport:{zoom:steps[index]}};
      if (event?.type==='rawKeyDown') {
        assert.equal(event.key,steps[index]===1.25?'0':'-');
        assert.ok(++index<steps.length);
      }
    }};
    await setBillingBrowserZoom(page, async (read,accept)=>{
      const zoom=await read();
      assert.ok(accept(zoom));
      return zoom;
    });
    assert.equal(steps[index],0.75);
  }
});

test('缩放按键被吞只补一次，前台复查发现已到 75% 不再缩小', async t => {
  let clock = 0;
  t.mock.method(Date,'now',()=>clock);
  for(const mode of ['已恢复','补按成功','始终无效']){
    let zoom=0.8, presses=0, activations=0;
    const page={command:async(method,event)=>{
      if (method==='Runtime.evaluate') return {result:{value:true}};
      if (method==='Page.getLayoutMetrics') return {cssVisualViewport:{zoom}};
      if (method==='Page.bringToFront' && ++activations===1 && mode==='已恢复') zoom=0.75;
      if (event?.type==='rawKeyDown' && ++presses===2 && mode==='补按成功') zoom=0.75;
    }};
    const work=setBillingBrowserZoom(page,async(read,accept)=>{
      for(let i=0;i<25;i++){
        const value=await read();
        if(accept(value)) return value;
        clock+=1000;
      }
      throw Error('测试截止');
    });
    if(mode==='始终无效') await assert.rejects(work,/测试截止/);
    else await work;
    assert.equal(presses,mode==='已恢复'?1:2);
    assert.equal(activations,1);
  }
});
