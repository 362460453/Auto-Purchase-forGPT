import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {inspectRenewalBilling,inspectHostedRenewal,payRenewalInvoice} from '../src/automation/renewal.mjs';
import {createPaidProfiles} from '../src/paid-profiles.mjs';

const amount = '$200.00';
const email = 'fixture@example.invalid';
const row = {email,cardNumber:'4111111111111111',expires_at:'09/31',cvv:'123'};
const due = {due:true,emailStatus:'match',href:'https://invoice.stripe.com/i/fixture',date:'12/10/2026',
  plan:'ChatGPT Pro 200',amount,point:{x:100,y:100}};

test('只识别列表最上面的待付 Pro 账单，已付款、赠卡和历史账单不替代它',()=>{
  const rect={left:90,right:110,top:90,bottom:110};
  const link={href:due.href,getBoundingClientRect:()=>rect,getClientRects:()=>[rect],contains:()=>true};
  const records=[['ChatGPT Pro 200','Paid'],['Gift card','Due'],['ChatGPT Pro 200','Due'],['ChatGPT Pro 100','Due']];
  const rows=records.map(([plan,status],i)=>({
    cells:[plan,`12/${12-i}/2026`,status,amount].map(textContent=>({textContent})),
    querySelectorAll:()=>[{...link,href:`${due.href}-${i}`}],
  }));
  const label={textContent:'Billing email',childElementCount:0,getClientRects:()=>[rect]};
  label.parentElement={children:[label,{textContent:email,getClientRects:()=>[rect]}]};
  const table={getClientRects:()=>[rect],querySelectorAll:()=>rows,getBoundingClientRect:()=>rect};
  const env={location:{origin:'https://chatgpt.com'},innerWidth:800,innerHeight:600,URL,
    getComputedStyle:()=>({visibility:'visible'}),document:{elementFromPoint:()=>link,
      querySelectorAll:selector=>selector.startsWith('table')?[table]:[label]}};
  const run=(selected=null)=>vm.runInNewContext(`(${inspectRenewalBilling})(${JSON.stringify(email)},${JSON.stringify(selected)})`,env);
  assert.equal(run().href,due.href+'-2');
  assert.equal(run().emailStatus,'match');
  assert.equal(run({plan:due.plan,date:'12/10/2026',amount}).paid,false);
  rows[2].cells[2].textContent='Paid';
  assert.equal(run({plan:due.plan,date:'12/10/2026',amount}).paid,true);
  rows[3].cells[2].textContent='Paid';
  assert.equal(run().due,false);
});

function driver({bill=due,matchingAmount=true,fieldsMatch=true,outcome='paid',unavailable=0,refreshedBill=bill,downloadInvoice,initialInvoiceReadError}={}) {
  const actions=[];
  let paymentClicked=false;
  let opens=0, documentVersion=1, invoiceOpen=false;
  const form={command:async()=>{},close:()=>{}};
  const billing={command:async method=>{
    if(method==='Target.getTargetInfo')return {targetInfo:{targetId:'billing'}};
    if(method==='Target.closeTarget')invoiceOpen=false;
    if(method==='Page.reload')documentVersion++;
    return {};
  }};
  const old={targetId:'old',type:'page',openerId:'billing',url:due.href};
  const other={targetId:'other',type:'page',openerId:'other-page',url:due.href};
  const newInvoice={targetId:'new',type:'page',openerId:'billing',url:due.href+'/redirected'};
  const browser={command:async()=>({targetInfos:[old,other,...(invoiceOpen?[newInvoice]:[])]})};
  const options={
    browser,getTargets:async()=>[{id:'old',webSocketDebuggerUrl:'old'},{id:'new',webSocketDebuggerUrl:'new'}],
    connect:async target=>{assert.equal(target,'new');return form;},
    evaluate:async (page,expression)=>{
      if(page===billing) {
        if(expression==='performance.timeOrigin')return documentVersion;
        return expression.includes('"plan":"ChatGPT Pro 200"')
          ? {paid:paymentClicked&&outcome==='paid'} : documentVersion===1?bill:refreshedBill;
      }
      if(initialInvoiceReadError) {
        const error=initialInvoiceReadError;
        initialInvoiceReadError=null;
        throw error;
      }
      if(opens<=unavailable)return {unavailable:true};
      return {ready:true,matchesAmount:matchingAmount,fieldsMatch,canSubmit:true,point:{x:100,y:100},
        declined:paymentClicked&&outcome==='declined'};
    },
    wait:async(read,accept)=>{
      for(let i=0;i<6;i++){
        const value=await read();
        if(accept(value))return value;
      }
      throw new Error('模拟等待超时');
    },
    click:async page=>{
      actions.push(page===billing?'invoice':'pay');
      if(page===billing){opens++;invoiceOpen=true;}
      paymentClicked=page===form;
    },
    fill:async (_page,selector,value)=>{actions.push([selector,value]);},
    step:()=>{},sleep:async()=>{},onSubmit:()=>actions.push('submitted'),onPaid:async (payment,invoice)=>{
      actions.push('verified');
      if (downloadInvoice) {
        assert.equal(invoice,form);
        await downloadInvoice(payment);
        assert.equal(invoiceOpen,true);
        actions.push('downloaded');
      }
    },
  };
  return {actions,run:(data=row)=>payRenewalInvoice(billing,data,options)};
}

test('续费只打开本次发票新标签，按原行填卡并提交一次，核实原账单后才完成',async()=>{
  const {actions,run}=driver();
  assert.equal((await run()).paid,true);
  assert.deepEqual(actions,['invoice',['#cardNumber',row.cardNumber],['#cardExpiry','0931'],['#cardCvc','123'],'submitted','pay','verified']);
});

test('付款确认后保留本笔发票标签，直到发票下载完成',async()=>{
  const {actions,run}=driver({downloadInvoice:async payment=>{
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(payment.paid,true);
  }});
  assert.equal((await run()).paid,true);
  assert.deepEqual(actions.slice(-3),['pay','verified','downloaded']);
});

test('Stripe 新标签正文尚未建立或正在切换执行上下文时继续等待',async()=>{
  assert.equal(vm.runInNewContext(`(${inspectHostedRenewal})(${JSON.stringify(amount)})`,{
    location:{origin:'https://invoice.stripe.com',pathname:'/i/fixture'},
    document:{readyState:'loading',body:null},
  }),null);
  const navigation=driver({initialInvoiceReadError:Error('Execution context was destroyed.')});
  assert.equal((await navigation.run()).paid,true);
  const disconnected=driver({initialInvoiceReadError:Error('CDP 连接已关闭')});
  await assert.rejects(disconnected.run(),/连接已关闭/);
  assert.deepEqual(disconnected.actions,['invoice']);
});

test('无待付、邮箱不符、缺卡、金额不符、卡号复核不符均不提交',async()=>{
  const empty=driver({bill:{due:false}});
  assert.equal((await empty.run()).paid,false);
  assert.deepEqual(empty.actions,[]);
  const wrongAccount=driver({bill:{...due,emailStatus:'mismatch'}});
  await assert.rejects(wrongAccount.run(),/邮箱/);
  assert.deepEqual(wrongAccount.actions,[]);
  const missingCard=driver();
  await assert.rejects(missingCard.run({email}),/卡号/);
  assert.deepEqual(missingCard.actions,['invoice']);
  const wrongAmount=driver({matchingAmount:false});
  await assert.rejects(wrongAmount.run(),/超时/);
  assert.deepEqual(wrongAmount.actions,['invoice']);
  const wrongCard=driver({fieldsMatch:false});
  await assert.rejects(wrongCard.run(),/超时/);
  assert.ok(!wrongCard.actions.includes('pay'));
});

test('拒付或付款结果迟到都不会再次点击，续费事件也不写入充值付款记录',async()=>{
  for(const outcome of ['declined','pending']){
    const {actions,run}=driver({outcome});
    await assert.rejects(run(),outcome==='declined'?/RENEWAL_DECLINED/:/超时/);
    assert.equal(actions.filter(action=>action==='pay').length,1);
    assert.ok(!actions.includes('verified'));
  }
  const event={type:'row_payment_confirmed',taskMode:'renewal',serialNumber:'14443'};
  assert.deepEqual(createPaidProfiles([event]).list(),[]);
});

test('Stripe 发票页明确报错时刷新并只重开原账单一次',async()=>{
  const recovered=driver({unavailable:1});
  assert.equal((await recovered.run()).paid,true);
  assert.deepEqual(recovered.actions.slice(0,2),['invoice','invoice']);
  assert.equal(recovered.actions.filter(action=>action==='pay').length,1);
  const persistent=driver({unavailable:2});
  await assert.rejects(persistent.run(),/仍无法打开/);
  assert.deepEqual(persistent.actions,['invoice','invoice']);
  const moved=driver({unavailable:1,refreshedBill:{...due,date:'12/11/2026'}});
  await assert.rejects(moved.run(),/原待付账单已变化/);
  assert.deepEqual(moved.actions,['invoice']);
});
