import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('账号检查只在账号页，按原行回填，登录状态独立，停止只针对本批',async t=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/name="additionalOptions" value="(cpa|2fa)"/);
  assert.match(html,/id="account-mode".*value="cpa".*value="2fa".*value="both"/);
  assert.match(html, /id="account-panel"[\s\S]*id="account-mode"[\s\S]*账号检查/);
  const controls=new Map([...html.matchAll(/id="(account-[^"]+)"/g)].map(([,id])=>[id,{}]));
  const get=id=>controls.get('account-'+id);
  const table=[], requests=[];
  const storage=new Map([['task-history-unlock-v1','a'.repeat(64)]]);
  for (const [name,value] of Object.entries({
    document:{getElementById:id=>controls.get(id),createElement:()=>({}),querySelector:()=>null},
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
    navigator:{locks:{request:(_,fn)=>fn()}},
  })) {
    const old=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name]);
  }
  Object.assign(get('rows'),{replaceChildren(){table.length=0;},closest:()=>({classList:{toggle(){}}}),
    insertRow(){const cells=[];table.push(cells);return {insertCell(){
      const cell={dataset:{},append(...buttons){this.buttons=buttons;}};
      cells.push(cell);return cell;
    }};}});
  get('concurrency').valueAsNumber=3;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    requests.push([url,options]);
    if(url==='/api/jobs') return Response.json({jobId:'fixture',resultToken:'fixture'});
    if(url==='/api/account-checks/fixture/stop') return Response.json({stopped:true});
    await get('stop').onclick();
    return Response.json({status:'有异常',rows:[
      {index:2,status:'失败',detail:'会话已失效',finished:true},
      {index:1,status:'已完成',detail:'已正常登录',finished:true},
    ]});
  });
  await import('../public/account.js?check-ui');
  const file=new File(['adsPowerSerialNumber,email,cardNumber\n8,a@example.invalid,ignore\n23,b@example.invalid,ignore\n10,c@example.invalid,ignore'],'test.csv');
  await get('file').onchange({target:{files:[file]}});
  const select=value=>{get('mode').value=value;get('mode').onchange();};
  select('check');
  await table[1][8].buttons[1].onclick();
  assert.deepEqual(requests.map(([url])=>url),['/api/jobs','/api/history/fixture','/api/account-checks/fixture/stop']);
  const input=JSON.parse(requests[0][1].body);
  assert.equal(input.purchase,false);
  assert.deepEqual(input.additionalOptions,['accountCheck']);
  assert.equal(input.concurrency,3);
  assert.deepEqual(input.rows,[{__uiIndex:1,browserSerialNumber:'23',email:'b@example.invalid'},{__uiIndex:2,browserSerialNumber:'10',email:'c@example.invalid'}]);
  const statuses=()=>table.map(c=>c[6].textContent);
  assert.deepEqual(statuses(),['待执行','已完成','未通过']);
  select('login');
  assert.deepEqual(statuses(),['待执行','待执行','待执行']);
  select('check');
  assert.equal(table[2][7].textContent,'会话已失效');
  await table[2][8].buttons[0].onclick();
  assert.deepEqual(JSON.parse(requests[3][1].body).rows,[input.rows[1]]);

  storage.set('gpt-upgrade-settings',JSON.stringify({verificationPassword:'fixture'}));
  requests.length=0;
  let count=0;
  globalThis.fetch=async(url,options)=>{
    requests.push([url,options]);
    if (url==='/api/jobs') return Response.json({jobId:'batch'+(++count),resultToken:'fixture'});
    if (url.endsWith('/results')) {
      assert.equal(options.headers.Authorization,'Bearer fixture');
      return Response.json(count===1 ? [{index:2,cpaJson:'third'},{index:1,cpaJson:'second'}] : [{index:1,twoFactorKey:'second-factor'}]);
    }
    if (url.endsWith('/stop')) return Response.json({stopped:true});
    await get('stop').onclick();
    return Response.json({status:'已完成',rows:[2,1].map(index=>({index,status:'已完成',finished:true,cpaStatus:'completed',twoFactorStatus:'completed'}))});
  };
  select('cpa');
  assert.deepEqual(statuses(),['待执行','待执行','待执行']);
  await table[1][8].buttons[1].onclick();
  const cpa=JSON.parse(requests[0][1].body);
  assert.deepEqual(cpa.additionalOptions,['cpa']);
  assert.deepEqual(cpa.rows,input.rows);
  assert.equal(cpa.verificationPassword,undefined);
  assert.equal(requests[2][0],'/api/account-tasks/batch1/stop');
  select('2fa');
  await table[1][8].buttons[0].onclick();
  const two=JSON.parse(requests[4][1].body);
  assert.equal(two.verificationPassword,'fixture');
  assert.deepEqual(two.additionalOptions,['2fa']);
  assert.deepEqual(two.rows,[input.rows[0]]);
  let blob;
  t.mock.method(URL,'createObjectURL',value=>{blob=value;return 'blob:test';});
  t.mock.method(globalThis,'setTimeout',()=>{});
  document.createElement=()=>({click(){}});
  await get('export').onclick();
  const book=new globalThis.ExcelJS.Workbook();
  await book.xlsx.load(await blob.arrayBuffer());
  assert.equal(book.worksheets[0].getCell('F3').value,'second');
  assert.equal(book.worksheets[0].getCell('G3').value,'second-factor');
  assert.equal(book.worksheets[0].getCell('F4').value,'third');
  assert.equal(book.worksheets[0].getCell('G4').value,'');
  select('both');
  await table[1][8].buttons[0].onclick();
  assert.deepEqual(JSON.parse(requests[8][1].body).additionalOptions,['cpa','2fa']);
});
