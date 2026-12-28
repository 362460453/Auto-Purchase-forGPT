import {preparePageInput} from './page-focus.mjs';
import {randomInt} from 'node:crypto';

function inspectProfileForm(fullName) {
  if (location.origin!=='https://auth.openai.com' || document.visibilityState!=='visible') return null;
  const visible=n=>n.getClientRects().length && getComputedStyle(n).visibility==='visible';
  if (![...document.querySelectorAll('h1,h2,[role="heading"]')].some(h=>visible(h)&&h.innerText.trim()==='How old are you?')) return null;
  const names=[...document.querySelectorAll('input[name="name"]')].filter(visible);
  const ages=[...document.querySelectorAll('input[name="age"][type="number"]')].filter(visible);
  const [name]=names,[age]=ages;
  if (names.length!==1 || ages.length!==1 || !name.form || name.form!==age.form) return null;
  const buttons=[...name.form.elements].filter(n=>n.type==='submit' && visible(n) && n.innerText.trim()==='Continue');
  if (buttons.length!==1) return null;
  function point(n) {
    const box=n.getBoundingClientRect(), x=box.left+box.width/2,y=box.top+box.height/2;
    if (n.disabled || n.readOnly || n.getAttribute('aria-disabled')==='true' || x<=0 || y<=0 || x>=innerWidth || y>=innerHeight) return null;
    const hit=document.elementFromPoint(x,y);
    if (!n.contains(hit) && hit?.closest('label')?.control!==n) return null;
    return {x,y};
  }
  // 只在本页记录人工输入的时间。每次编辑重新计时，避免首位数字或修改中的值被提前提交。
  const marker=Symbol.for('account-profile-last-input');
  if (!(marker in age)) {
    age[marker]=null;
    age.addEventListener('input',event=>{age[marker]=event.isTrusted ? performance.now() : null;});
  }
  const edited=age[marker];
  return {
    namePoint:point(name), empty:!name.value && !age.value, focused:document.activeElement===name,
    matched:name.value===fullName && name.validity.valid,
    edited,
    ready:edited!==null && performance.now()-edited>=1200 && /^[1-9]\d{1,2}$/.test(age.value) &&
      !age.disabled && !age.readOnly && age.validity.valid && age.getAttribute('aria-invalid')!=='true',
    submit:point(buttons[0]),
  };
}

// 每个登录标签独立生成一次英文名。年龄留在页面内，人工填写稳定后才提交。
export function profileStep() {
  const names=['Alex','Jordan','Taylor','Avery','Cameron','Sam','Riley','Casey','Morgan','Robin','Jamie','Blake'];
  const fullName=names[randomInt(names.length)];
  let typed=false, submitted=false;
  const manual='请在对应窗口填写姓名和实际年龄并点击 Continue，完成后自动检查首页头像';
  return async (page,{browser,signal,pause})=>{
    if (submitted) return '已点击 Continue，等待登录结果，如页面提示错误请人工核对';
    const read=async()=>{
      signal.throwIfAborted();
      const state=await browser.evaluate(page,`(${inspectProfileForm})(${JSON.stringify(fullName)})`);
      signal.throwIfAborted();
      return state;
    };
    const stable=(a,b)=>a && b && Math.hypot(a.x-b.x,a.y-b.y)<2;
    let state=await read();
    if (!state) return manual;
    if (!typed) {
      if (!state.empty || !state.namePoint) return manual;
      await preparePageInput(page);
      await pause(180,undefined,{signal});
      const next=await read();
      if (!next?.empty || !stable(state.namePoint,next.namePoint)) return manual;
      await browser.mouseClick(page,next.namePoint);
      const focused=await read();
      if (!focused?.focused || !focused.empty) return manual;
      typed=true;
      await browser.typeWithKeyboard(page,fullName,{intervalMilliseconds:90});
      if (!(await read())?.matched) return manual;
      await browser.dispatchKey(page,'Tab','Tab',9);
      state=await read();
    }
    if (!state?.matched) return manual;
    if (state.ready && state.submit) {
      await pause(180,undefined,{signal});
      const next=await read();
      if (!next?.matched || !next.ready || next.edited!==state.edited || !stable(state.submit,next.submit))
        return '正在等待年龄输入和继续按钮稳定';
      submitted=true;
      await browser.mouseClick(page,next.submit);
      return '已点击 Continue，等待登录结果';
    }
    return '已填写英文名，请输入实际年龄，停止输入 1.2 秒后自动点击 Continue 并同意页面条款';
  };
}
