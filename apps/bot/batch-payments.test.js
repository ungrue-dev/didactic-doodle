import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {start} from '../../scripts/loopback.mjs';

test('batch proposals preserve source order and independent human decisions across retries',async t=>{
  let proposed=[],toolResult;
  const model=(_url,options)=>{
    const {messages,tools,tool_choice}=JSON.parse(options.body), last=messages.at(-1);
    if(tool_choice==='none')assert.equal(tools,undefined);
    else{
      assert(tools.some(t=>t.function.name==='proposeBatch'));
      assert(!tools.some(t=>/confirm|approve|sign/i.test(t.function.name)));
    }
    if(last.role==='tool'){
      toolResult=JSON.parse(last.content);
      return Response.json({choices:[{message:{content:toolResult.validation?'Уточните данные строки '+toolResult.item+'.':'Проверьте каждый черновик.'}}]});
    }
    const call={id:'batch',type:'function',function:{name:'proposeBatch',arguments:JSON.stringify({items:proposed})}};
    return Response.json({choices:[{message:{tool_calls:[call]}}]});
  };
  const demo=await start(0,{model,seed:()=>42});
  t.after(demo.close);
  const jar=new Map();
  async function request(path,data){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const resp=await fetch(demo.url+path,{headers,method:data?'POST':'GET',body:data?JSON.stringify(data):undefined});
    for(const entry of resp.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const result=await resp.json();assert.equal(resp.status,200,JSON.stringify(result));return result;
  }
  const action=data=>request('/api/chat',data);
  const activity=async view=>(await request('/api/activity?view='+view))[view];
  const {chat}=await action({action:'newChat'});
  await action({action:'prepareIncoming'});
  const originals=await activity('transactions');
  const first={accountId:'main',payeeId:'p0',amountMinor:2500,currency:'BYN',quote:'25 BYN с основного счёта получателю p0'};
  const second={accountId:'usd',payeeId:'p1',amountMinor:4050,currency:'USD',quote:'40,50 USD с валютного счёта получателю p1'};
  const post=(message,requestId=randomUUID())=>action({action:'chat',chatId:chat.id,message,requestId});
  const message='Подготовь два перевода: '+first.quote+'; '+second.quote+'.';

  proposed=[first,{...second,amountMinor:4000}];
  let answer=await post(message);
  assert.equal(toolResult.validation,'amount_or_currency_needs_clarification');
  assert.equal(toolResult.item,2);assert(!answer.drafts);assert.deepEqual(await activity('pending'),[]);

  const missing={...second,quote:'получателю p1 с валютного счёта'};
  const {amountMinor:missingAmount,currency:missingCurrency,...incomplete}=missing;
  proposed=[first,incomplete];
  answer=await post('Подготовь два перевода: '+first.quote+'; '+missing.quote+'.');
  assert.equal(toolResult.item,2);assert(!answer.drafts);assert.deepEqual(await activity('pending'),[]);

  proposed=[first,missing];
  const clarificationId=randomUUID();
  const completed=await post('40,50 USD',clarificationId);
  assert.deepEqual(completed.drafts.map(c=>c.draft.amountMinor),[2500,4050]);
  const answeredAgain=await post('40,50 USD',clarificationId);
  assert.deepEqual(answeredAgain.drafts.map(c=>c.draft.id),completed.drafts.map(c=>c.draft.id));
  for(const item of completed.drafts)await action({action:'cancel',ticket:item.ticket});
  assert.deepEqual(await activity('pending'),[]);

  const requestId=randomUUID();
  proposed=[second,first];const prepared=await post(message,requestId);
  assert.deepEqual(prepared.drafts.map(c=>[c.draft.payeeId,c.draft.amountMinor,c.draft.currency,c.draft.accountId]),
    [['p0',2500,'BYN','main'],['p1',4050,'USD','usd']]);
  assert.equal(new Set(prepared.drafts.map(c=>c.ticket)).size,2);
  assert.deepEqual(await activity('transactions'),originals);

  proposed=[first,second];const replay=await post(message,requestId);
  assert.deepEqual(prepared.drafts.map(c=>c.draft.id),replay.drafts.map(c=>c.draft.id));
  const [a,b]=prepared.drafts;
  await action({action:'confirm',ticket:a.ticket});await action({action:'confirm',ticket:a.ticket});
  assert.equal((await activity('transactions')).length,originals.length+1);
  assert.deepEqual((await activity('pending')).map(r=>r.id),[b.draft.id]);
  const afterDecision=await post(message,requestId);
  assert.equal(afterDecision.draft.id,b.draft.id);
  assert.deepEqual(toolResult.transfers,[{id:a.draft.id,status:'confirmed'},{id:b.draft.id,status:'pending'}]);
  assert.equal((await activity('transactions')).length,originals.length+1);

  const common='Переведи по 10 BYN с основного счёта каждому: p0 и p2.';
  proposed=['p0','p2'].map(payeeId=>({payeeId,accountId:'main',amountMinor:1000,currency:'BYN',quote:payeeId}));
  const equalAmount=await post(common);
  assert.deepEqual(equalAmount.drafts.map(c=>[c.draft.payeeId,c.draft.amountMinor]),[['p0',1000],['p2',1000]]);
  assert.equal((await activity('pending')).length,3);
  assert.equal((await activity('transactions')).length,originals.length+1);

  proposed=[{...first,quote:'9 BYN с основного счёта',amountMinor:900},
    {...first,quote:'12 BYN с резервного счёта',amountMinor:1200,accountId:'reserve'}];
  const repeatedRecipient=await post('Подготовь два перевода получателю p0: '+proposed.map(p=>p.quote).join('; ')+'.');
  assert.deepEqual(repeatedRecipient.drafts.map(c=>[c.draft.payeeId,c.draft.amountMinor,c.draft.accountId]),
    [['p0',900,'main'],['p0',1200,'reserve']]);
});
