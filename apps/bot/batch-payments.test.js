import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {start} from '../../scripts/loopback.mjs';
import {matchesDraftAmounts} from './draft-summary.js';

test('batch proposals preserve source order and independent human decisions across retries',async t=>{
  let proposed=[],toolResult,forceDirectory=false,wrongSummary=false,corrected=false;
  let wrongButton=false,buttonNarrations=0;
  const wrongLabels='Для первого и второго черновика доступны «Подтвердить» и «Отказаться». Чтобы отказаться, нажмите "Отказаться" в нужной карточке.';
  const model=(_url,options)=>{
    const {messages,tools,tool_choice}=JSON.parse(options.body), last=messages.at(-1);
    if(tool_choice==='none')assert.equal(tools,undefined);
    else{
      assert(tools.some(t=>t.function.name==='proposeBatch'));
      assert(!tools.some(t=>/confirm|approve|sign/i.test(t.function.name)));
    }
    if(tool_choice==='none' && last.role==='user'){
      assert(messages.some(m=>m.role==='system' && m.content.includes('"validation":"batch_limit"')));
      return Response.json({choices:[{message:{content:'За раз можно подготовить до восьми платежей. Разделите поручение.'}}]});
    }
    if(forceDirectory && last.role==='user'){
      assert.equal(tool_choice?.function?.name,'proposeBatch');
      const context=messages.filter(m=>m.role==='system').map(m=>{try{return JSON.parse(m.content)}catch{return {}}}).find(v=>v.sourceAccounts);
      assert(context.sourceAccounts.some(a=>a.id==='reserve'));
      assert.equal(context.requestedRows.length,proposed.length);
      assert(context.recipientDirectory.some(p=>p.id==='p0'));
    }
    if(last.role==='tool'){
      toolResult=JSON.parse(last.content);
      if(wrongButton && toolResult.reviewedDrafts){
        buttonNarrations++;
        assert.ok(messages[0].content.includes('"actions":["Подтвердить","Отменить"]'));
        assert.ok(!messages[0].content.includes('Отказаться'));
        return Response.json({choices:[{message:{content:wrongLabels}}]});
      }
      if(wrongSummary && toolResult.reviewedDrafts){
        assert.equal(toolResult.reviewedDrafts[0].amount,'25.00 BYN');
        assert(!JSON.stringify(messages).includes('amountMinor'));
        if(!corrected){corrected=true;return Response.json({choices:[{message:{content:'Черновик на 2 500 BYN.'}}]})}
      }
      return Response.json({choices:[{message:{content:toolResult.validation?'Уточните данные строки '+toolResult.item+'.':'Проверьте каждый черновик.'}}]});
    }
    const items=forceDirectory && wrongSummary?proposed.map((item,index)=>index?item:{...item,payeeId:proposed[1].payeeId,amountMinor:100}):proposed;
    const call={id:'batch',type:'function',function:{name:'proposeBatch',arguments:JSON.stringify({items})}};
    return Response.json({choices:[{message:{tool_calls:[call]}}]});
  };
  const demo=await start(0,{model,seed:()=>42});
  t.after(demo.close);
  const jar=new Map();
  async function request(path,data,status=200){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const resp=await fetch(demo.url+path,{headers,method:data?'POST':'GET',body:data?JSON.stringify(data):undefined});
    for(const entry of resp.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const result=await resp.json();assert.equal(resp.status,status,result.code);return result;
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
  wrongButton=true;
  proposed=[second,first];const prepared=await post(message,requestId);
  wrongButton=false;
  assert.equal(buttonNarrations,1);
  assert.equal(prepared.source,'model');
  assert.equal(prepared.message,'Для первого и второго черновика доступны «Подтвердить» и «Отменить». Чтобы отказаться, нажмите "Отменить" в нужной карточке.');
  assert.deepEqual((await activity('pending')).map(d=>d.id).sort(),prepared.drafts.map(c=>c.draft.id).sort());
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
  assert.deepEqual(afterDecision.actionLog,['status_read','awaiting_confirmation']);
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

  const directory=[...new Map(originals.map(t=>[t.payeeId,{id:t.payeeId,name:t.payeeName}])).values()];
  const sourceNames=directory.slice(0,8).map(p=>p.name);
  proposed=sourceNames.map((name,i)=>{
    const currency=i%2?'USD':'BYN',accountId=i%2?'usd':'main';
    const value=i?i+1:25;
    return {accountId,payeeId:directory[i].id,currency,amountMinor:value*100,
      quote:`Подготовь перевод ${value} ${currency} с ${i%2?'валютного':'основного'} счёта получателю ${name}`};
  });
  const eight=proposed.map(p=>p.quote).join('; '),eightId=randomUUID();
  forceDirectory=true;wrongSummary=true;
  const boundary=await post(eight,eightId);
  assert(corrected);assert(!boundary.message.includes('2 500 BYN'));
  wrongSummary=false;
  assert.equal(boundary.drafts.length,8);
  assert.equal(new Set(boundary.drafts.map(c=>c.ticket)).size,8);
  assert.deepEqual(boundary.drafts.map(c=>[c.draft.payeeId,c.draft.amountMinor,c.draft.currency]),
    proposed.map(p=>[p.payeeId,p.amountMinor,p.currency]));
  const existed=await activity('pending');
  assert.deepEqual((await post(eight,eightId)).drafts.map(c=>c.draft.id),boundary.drafts.map(c=>c.draft.id));
  const extra={...first,quote:'Подготовь перевод 25 BYN с основного счёта получателю p0'};
  proposed.push(extra);
  const tooMany=await post(eight+'; '+extra.quote);
  assert.equal(tooMany.source,'model');assert(!tooMany.drafts && !tooMany.draft);
  assert.deepEqual(await activity('pending'),existed);
  assert.equal((await activity('transactions')).length,originals.length+1);
});

test('draft narrative checks decimal, currency, grouping and sign against the bank',()=>{
  const cards=[{draft:{amountMinor:600000,currency:'BYN'}},{draft:{amountMinor:25,currency:'USD'}}];
  for(const text of ['6 000,00 BYN и 0.25 USD','USD 0,25','Сумма: 6 000','6 тыс. BYN'])
    assert.equal(matchesDraftAmounts(text,cards),true,text);
  for(const text of ['600 000 BYN','6 000 USD','Сумма: 600 000','0,25 BYN','−0.25 USD','USD -0.25','Сумма: -0,25'])
    assert.equal(matchesDraftAmounts(text,cards),false,text);
});

test('two drafts for one verified payee bind shared terms and each monetary occurrence without posting money',async t=>{
  let nomination,lastTool;
  const model=(_url,opt)=>{
    const req=JSON.parse(opt.body),last=req.messages.at(-1);
    if(last.role==='tool'){
      lastTool=JSON.parse(last.content);
      return Response.json({choices:[{message:{content:lastTool.validation?'Уточните реквизиты.':'Проверьте подготовленные черновики.'}}]});
    }
    const context=req.messages.map(m=>{try{return JSON.parse(m.content)}catch{return null}}).find(m=>m?.requestedRows);
    assert.equal(req.tool_choice?.function?.name,'proposeBatch');
    return Response.json({choices:[{message:{tool_calls:[{id:'one-payee',type:'function',function:{name:'proposeBatch',
      arguments:JSON.stringify({items:nomination(context.requestedRows)})}}]}}]});
  };
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  const jar=new Map();
  async function req(path,body){
    const resp=await fetch(demo.url+path,{headers:{Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'},
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    for(const line of resp.headers.getSetCookie()){const pair=line.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const data=await resp.json();assert.equal(resp.status,200,JSON.stringify(data));return data;
  }
  const action=body=>req('/api/chat',body);
  const {chat}=await action({action:'newChat'});
  const send=(message,requestId=randomUUID())=>action({action:'chat',chatId:chat.id,message,requestId});
  const ledger=()=>req('/api/activity?view=transactions').then(d=>d.transactions);
  const pending=()=>req('/api/activity?view=pending').then(d=>d.pending);
  const balance=await action({action:'getOverview'}).then(d=>d.accounts);
  const initial=await ledger(),payee=initial.find(row=>row.payeeId==='p0').payeeName;
  const args=(amountMinor,quote)=>({quote,payeeId:'p0',amountMinor,currency:'BYN',accountId:'main'});
  async function pair(msg,make,sums,recipient='p0'){
    nomination=make;const key=randomUUID();
    const res=await send(msg,key);
    assert.ok(res.drafts,JSON.stringify({msg,out:lastTool}));
    const drafts=res.drafts.map(c=>c.draft);
    assert.deepEqual(drafts.map(d=>[d.payeeId,d.accountId,d.amountMinor]),sums.map(sum=>[recipient,'main',sum]));
    assert.equal(new Set(res.drafts.map(c=>c.ticket)).size,2);
    assert.equal(new Set(drafts.map(d=>d.id)).size,2);
    assert.deepEqual((await send(msg,key)).drafts.map(c=>c.draft.id),drafts.map(d=>d.id));
  }
  const stem='Подготовь два отдельных платежа ';
  await pair('Подготовь два отдельных платежа получателю Бумага «Крапинка» с основного счёта: 200 и 400 BYN.',
    rows=>rows,[20000,40000],'p3');
  await pair(stem+'получателю '+payee+' на 200 и 400 BYN с основного счёта',
    ()=>[args(40000,payee),args(20000,payee)],[20000,40000]);
  await pair(stem+'с основного счёта на 200 BYN и 400 BYN получателю '+payee,rows=>rows,[20000,40000]);
  await pair(stem+'получателю '+payee+' с основного: первый — 200 BYN, второй — 400 BYN',rows=>rows,[20000,40000]);
  await pair('Подготовь 2 платежа по 200 BYN с основного счёта получателю '+payee,rows=>rows,[20000,20000]);
  await pair('2 платежа по 200 BYN с основного счёта получателю '+payee,rows=>rows,[20000,20000]);
  const full=amount=>'Подготовь перевод '+amount+' BYN с основного счёта получателю '+payee;
  await pair(full(200)+'; '+full(400),()=>[args(40000,payee),args(20000,payee)],[20000,40000]);
  await pair(full(200)+'; '+full(200),()=>[args(20000,payee),args(20000,payee)],[20000,20000]);
  const separateRecipients='Два перевода с основного: получателю p0 10 BYN и получателю p1 20 BYN';
  nomination=rows=>{
    assert.deepEqual(rows.map(({quote,payeeId,accountId,amountMinor})=>[quote,payeeId,accountId,amountMinor]),
      [['получателю p0 10 BYN','p0','main',1000],['получателю p1 20 BYN','p1','main',2000]]);
    return rows;
  };
  const addressed=await send(separateRecipients);
  assert.deepEqual(addressed.drafts.map(c=>[c.draft.payeeId,c.draft.amountMinor,c.draft.accountId]),
    [['p0',1000,'main'],['p1',2000,'main']]);
  assert.equal(new Set(addressed.drafts.map(c=>c.ticket)).size,2);
  nomination=rows=>rows.map((row,i)=>({...row,payeeId:i?'p0':'p1'}));
  const beforeSwap=await pending(),swapped=await send(separateRecipients);
  assert(!swapped.draft && !swapped.drafts);assert.deepEqual(await pending(),beforeSwap);
  const existing=await pending();
  const correct=stem+'получателю '+payee+' на 200 и 400 BYN с основного счёта';
  for(const [text,make] of [
    [correct,()=>[args(20000,payee),args(30000,payee)]],
    [correct,()=>[args(20000,payee),{...args(40000,payee),payeeId:'p1'}]],
    [correct,()=>[args(20000,payee),{...args(40000,payee),accountId:'reserve'}]],
    [correct,()=>[args(20000,payee),{...args(40000,payee),currency:'USD'}]],
    [correct,()=>[args(20000,payee),args(20000,payee)]],
    [correct,()=>[args(20000,'неизвестный фрагмент'),args(40000,payee)]],
    [correct,()=>[args(20000,'20'),args(40000,payee)]],
    [correct,()=>[args(20000,'Ма'),args(40000,payee)]],
    [correct.replace('400','−400'),()=>[args(20000,payee),args(40000,payee)]],
    [correct.replace('400','не 400'),()=>[args(20000,payee),args(40000,payee)]],
  ]){
    nomination=make;
    const out=await send(text);assert(!out.draft && !out.drafts,text);assert.equal(lastTool.draftCreated,false);
    assert.deepEqual(await pending(),existing);
  }
  nomination=rows=>rows;
  const incomplete=await send(stem+'получателю '+payee+' на 200 и 400 BYN');
  assert(!incomplete.draft && !incomplete.drafts);assert.equal(lastTool.validation,'source_account_needs_clarification');
  assert.deepEqual(await pending(),existing);
  const clarificationId=randomUUID(),completed=await send('с основного',clarificationId);
  assert.deepEqual(completed.drafts.map(c=>c.draft.amountMinor),[20000,40000]);
  assert.deepEqual((await send('с основного',clarificationId)).drafts.map(c=>c.draft.id),completed.drafts.map(c=>c.draft.id));
  const noUnits=await send(stem+'получателю '+payee+' на 200 и 400');
  assert(!noUnits.drafts);assert.equal(lastTool.validation,'amount_or_currency_needs_clarification');
  const units=await send('в BYN');
  assert(!units.drafts);assert.equal(lastTool.validation,'source_account_needs_clarification');
  const source=await send('основного счёта');
  assert.deepEqual(source.drafts.map(c=>c.draft.amountMinor),[20000,40000]);
  for(const [reply,sums] of [['на 200 и на 400 BYN с основного',[20000,40000]],['по 200 BYN с основного',[20000,20000]]]){
    const first=await send(stem+'получателю Бумага «Крапинка»');
    assert(!first.draft && !first.drafts);assert.equal(lastTool.validation,'amount_or_currency_needs_clarification');
    const before=await pending(),key=randomUUID(),second=await send(reply,key);
    assert.deepEqual(second.drafts.map(c=>[c.draft.payeeId,c.draft.amountMinor,c.draft.accountId]),sums.map(sum=>['p3',sum,'main']));
    assert.deepEqual((await send(reply,key)).drafts.map(c=>c.draft.id),second.drafts.map(c=>c.draft.id));
    assert.equal((await pending()).length,before.length+2);
  }
  await send(stem+'получателю Бумага «Крапинка»');
  const beforeConflict=await pending();
  nomination=()=>[args(20000,'200'),args(40000,'400 BYN')];
  const conflict=await send('на 200 и на 400 BYN с основного получателю '+payee);
  assert(!conflict.draft && !conflict.drafts);assert.deepEqual(await pending(),beforeConflict);
  assert.deepEqual(await ledger(),initial);
  assert.deepEqual((await action({action:'getOverview'})).accounts,balance);
});

test('a complete single payment uses its named account and exact directory recipient',async t=>{
  const terms={payeeId:'p3',accountId:'main',currency:'BYN',amountMinor:20000};
  let checked=0;
  const model=(_url,options)=>{
    const {messages,tool_choice}=JSON.parse(options.body);
    let response={content:'Уточните условия.'};
    if(tool_choice?.function?.name==='propose'){
      const context=messages.filter(m=>m.role==='system' && m.content.startsWith('{')).map(m=>JSON.parse(m.content)).find(m=>m.verifiedTerms);
      assert.deepEqual(context.verifiedTerms,terms);
      checked++;
      response={tool_calls:[{id:'one',type:'function',function:{name:'propose',arguments:JSON.stringify(terms)}}]};
    }else if(tool_choice==='none')response={content:'Черновик на 200 BYN готов для проверки.'};
    return Response.json({choices:[{message:response}]});
  };
  const demo=await start(0,{model,seed:()=>42});
  t.after(demo.close);
  const jar=new Map();
  async function query(path,data){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const res=await fetch(demo.url+path,{headers,method:data?'POST':'GET',body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const cookie=entry.split(';')[0];jar.set(cookie.split('=')[0],cookie)}
    const result=await res.json();
    assert.equal(res.status,200,result.error);
    return result;
  }
  const action=data=>query('/api/chat',data);
  const {chat}=await action({action:'newChat'});
  const before=await action({action:'getOverview'});
  const ledger=()=>query('/api/activity?view=transactions');
  const initial=await ledger();
  const post=message=>action({action:'chat',chatId:chat.id,requestId:randomUUID(),message});
  const sentence='Подготовь платёж на 200 BYN с основного счёта получателю Бумага «Крапинка»';
  for(const ambiguous of [sentence+' или с резервного.',sentence+' при условии поступления.',sentence.replace('200 BYN','200 USD')]){
    assert.equal((await post(ambiguous)).draft,undefined);
    assert.equal(checked,0);
  }
  const result=await post(sentence+'.');
  assert.equal(checked,1);
  assert.equal(result.source,'model');
  assert.equal(result.draft.payeeId,terms.payeeId);
  assert.equal(result.draft.accountId,terms.accountId);
  assert.equal(result.draft.amountMinor,terms.amountMinor);
  assert.deepEqual((await query('/api/activity?view=pending')).pending.map(p=>p.id),[result.draft.id]);
  assert.deepEqual((await action({action:'getOverview'})).accounts,before.accounts);
  assert.deepEqual(await ledger(),initial);
});

test('spoken transfers, corrections and a declined repeat keep only the authorised bank terms',async t=>{
  const calls=[],verified=[];
  const requestTool=(name,args)=>({tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  let invalidRefusal=false,correctionSummaries=0;
  const model=(_url,options)=>{
    const {messages,tool_choice,tools}=JSON.parse(options.body),name=tool_choice?.function?.name;
    const user=messages.findLast(m=>m.role==='user').content;
    calls.push({user,name,tool_choice});
    const contexts=messages.filter(m=>m.role==='tool' || m.role==='system' && m.content.startsWith('{'))
      .map(m=>{try{return JSON.parse(m.content)}catch{return {}}});
    const evidence=contexts.findLast(c=>c.verifiedTerms)?.verifiedTerms;
    let message;
    if(name==='proposeBatch'){
      const rows=contexts.find(c=>c.requestedRows).requestedRows;
      message=requestTool(name,{items:rows});
    }else if(name==='propose')message=requestTool(name,evidence);
    else if(name==='collect')message=requestTool(name,{mode:'start'});
    else if(name==='transactions')message=requestTool(name,{});
    else if(contexts.some(c=>c.repeatDeclined)){
      assert.equal(tool_choice,'none');assert.equal(tools,undefined);
      message=invalidRefusal?requestTool('propose',{payeeId:'p0',amountMinor:1000,accountId:'main',currency:'BYN'}):{content:'Не буду повторять перевод.'};
    }else{
      const latest=contexts.at(-1)||{};
      if(latest.missingFields)verified.push(latest);
      if(user.startsWith('12…') && latest.reviewedDrafts && correctionSummaries++===0){
        message={content:'Что уточнить? Опиши проверенный результат по строкам. Названия из accountChoices есть в истории.'};
      }else message={content:latest.missingFields?'Уточните '+latest.missingFields.join(', ')+'.':
        latest.reviewedDrafts?'Проверьте карточку каждого черновика.':'Прочитайте доступные варианты.'};
    }
    return Response.json({choices:[{message}]});
  };
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  const jar=new Map();
  async function query(path,data){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const res=await fetch(demo.url+path,{headers,method:data?'POST':'GET',body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const cookie=entry.split(';')[0];jar.set(cookie.split('=')[0],cookie)}
    const result=await res.json();assert.equal(res.status,200,data?.message+' '+(result.code||''));return result;
  }
  const action=data=>query('/api/chat',data), activity=async view=>(await query('/api/activity?view='+view))[view];
  const newChat=async()=>(await action({action:'newChat'})).chat.id;
  let chatId=await newChat();
  const ask=message=>action({action:'chat',chatId,requestId:randomUUID(),message});
  const accounts=(await action({action:'getOverview'})).accounts,before=await activity('transactions');
  const payee=id=>before.find(tx=>tx.payeeId===id).payeeName;
  const [p,q]=['p1','p0'].map(payee);
  const batch=await ask('Два перевода нужны: с основного счёта 5,60 BYN получателю '+p+'; а с резервного счёта 8,35 BYN получателю '+q+'. Подготовь оба.');
  assert.deepEqual(batch.drafts?.map(c=>[c.draft.payeeId,c.draft.accountId,c.draft.amountMinor]),[['p1','main',560],['p0','reserve',835]]);
  chatId=await newChat();
  const single=await ask('Платёж надо… ну, переведи с основного '+p+' 3,75 BYN. Только подготовь.');
  assert.equal(single.draft?.amountMinor,375);assert.equal(single.draft?.payeeId,'p1');
  chatId=await newChat();
  const named=await ask('Оплати, пожалуйста, получателю '+p);
  assert(!named.draft && !named.payeeDirectory);assert.equal(verified.at(-1).verifiedTerms.payeeId,'p1');
  await ask('С основного в BYN. Сумму пока не указал.');
  assert.deepEqual(verified.at(-1).verifiedTerms,{payeeId:'p1',currency:'BYN',accountId:'main'});
  assert.equal(verified.at(-1).missingFields.length,1);
  const fixed=await ask('12… нет, поправка: 7,25 BYN');
  assert.equal(fixed.draft?.amountMinor,725);assert.equal(fixed.draft?.payeeId,'p1');
  assert.equal(correctionSummaries,2);assert.doesNotMatch(fixed.message,/accountChoices|Опиши проверенный/iu);
  assert.equal(fixed.draft?.accountId,'main');assert.equal(fixed.draft?.currency,'BYN');
  const pending=await activity('pending');assert.equal(pending.length,4);

  chatId=await newChat();
  for(const text of ['Оплати, пожалуйста, получателю '+p+' при условии одобрения',
    'Подготовь перевод минус 10 BYN с основного счёта получателю '+p,'Не повторяй последний перевод.']){
    assert(!(await ask(text)).draft);assert.ok(!calls.some(c=>c.user===text && c.name==='propose'));
  }
  await ask('/повтор '+q);
  const refusal='Не повторяй.';
  invalidRefusal=true;
  const declined=await ask(refusal);
  assert.equal(declined.code,'repeat_declined');
  assert.ok(calls.filter(c=>c.user===refusal).every(c=>c.tool_choice==='none'));
  invalidRefusal=false;
  const after=await ask('t198');assert(!after.draft);
  assert.ok(!calls.some(c=>c.user==='t198' && c.name==='transactions'));
  assert.deepEqual(await activity('pending'),pending);
  assert.deepEqual((await action({action:'getOverview'})).accounts,accounts);
  assert.deepEqual(await activity('transactions'),before);
});

test('retry of the exact last payment fragment reopens only a live draft in its original bank session',async t=>{
  let time=Date.now(),calls=0;
  t.mock.method(Date,'now',()=>time);
  const model=(_url,options)=>{
    calls++;
    const input=JSON.parse(options.body),tool=input.tool_choice?.function?.name;
    const message=tool==='collect'?{tool_calls:[{id:'one',type:'function',function:{name:'collect',arguments:'{"mode":"update"}'}}]}:
      {content:tool==='propose'?'Черновик готов.':'Проверьте реквизиты в карточке.'};
    return Response.json({choices:[{message}]});
  };
  const host=await start(0,{model,seed:()=>42});t.after(host.close);
  const jar=new Map();
  async function post(data,session=jar){
    const res=await fetch(host.url+'/api/chat',{method:'POST',
      headers:{'Content-Type':'application/json',Origin:host.url,Cookie:[...session.values()].join('; ')},body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const pair=entry.split(';')[0];session.set(pair.split('=')[0],pair)}
    return {status:res.status,data:await res.json()};
  }
  const action=async body=>{const r=await post(body);assert.equal(r.status,200,JSON.stringify(r.data));return r.data};
  await action({action:'getOverview'});
  async function prepare(amount){
    const {chat}=await action({action:'newChat'});
    const ask=message=>({action:'chat',chatId:chat.id,requestId:randomUUID(),message});
    const first=await action(ask('Переведи Типография «Демо-473» '+amount+' BYN'));
    assert.equal(first.draft,undefined);
    const final=ask('с основного'),response=await action(final);
    assert.ok(response.draft,JSON.stringify(response));
    return {final,id:response.draft.id};
  }
  const {final,id}=await prepare(19);
  const before=calls,first=await action(final);
  assert.equal(first.draft.id,id);assert.equal(first.draft.amountMinor,1900);
  assert.deepEqual(first.actionLog,['status_read','awaiting_confirmation']);
  assert.equal((await action(final)).draft.id,id);
  assert.equal(calls,before,'A transport retry only reads the original bank records');
  assert.equal((await post({...final,message:'с резервного'})).status,409);
  const other=new Map();await post({action:'getOverview'},other);
  other.set('varchive',jar.get('varchive'));
  assert.equal((await post(final,other)).status,409);
  await action({action:'cancel',ticket:first.ticket});
  assert.equal((await action(final)).draft,undefined);
  const second=await prepare(23),confirmed=await action(second.final);
  await action({action:'confirm',ticket:confirmed.ticket});
  assert.equal((await action(second.final)).draft,undefined);
  const changed=await prepare(5),old=await action(changed.final);
  const replacement=await action({action:'replaceDraft',ticket:old.ticket,terms:{accountId:'main',payeeId:'p1',amountMinor:400,currency:'BYN'}});
  assert.notEqual(replacement.draft.id,changed.id);
  assert.equal((await action(changed.final)).draft,undefined);
  const expiring=await prepare(7);
  time+=301000;
  const expired=await action(expiring.final);
  assert.equal(expired.draft,undefined);assert.deepEqual(expired.actionLog,['status_read']);
});

test('a numbered amount clarification keeps the verified accounts and recipients and creates two separate pending drafts once',async t=>{
  const rounds=[];
  const model=(_url,options)=>{
    const {messages,tools,tool_choice}=JSON.parse(options.body),name=tool_choice?.function?.name;
    const context=messages.find(m=>m.role==='system' && m.content.includes('"requestedRows"'));
    let message;
    if(name==='proposeBatch'){
      assert.deepEqual(tools.map(t=>t.function.name),[name]);
      rounds.push(JSON.parse(context.content).requestedRows);
      message={tool_calls:[{id:'wrong',type:'function',function:{name:'payees',arguments:'{}'}}]};
    }else if(messages.some(m=>m.content?.includes('requiresIndividualHumanConfirmation')))message={content:'Проверьте каждый черновик.'};
    else message={content:'Подтвердите получателя, а затем назовите сумму.'};
    return Response.json({choices:[{message:{role:'assistant',...message}}]});
  };
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  const jar=new Map();
  async function query(path,data){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const res=await fetch(demo.url+path,{headers,method:data?'POST':'GET',body:data?JSON.stringify(data):undefined});
    for(const entry of res.headers.getSetCookie()){const cookie=entry.split(';')[0];jar.set(cookie.split('=')[0],cookie)}
    const result=await res.json();assert.equal(res.status,200,JSON.stringify(result));return result;
  }
  const action=data=>query('/api/chat',data), activity=async view=>(await query('/api/activity?view='+view))[view];
  const chatId=(await action({action:'newChat'})).chat.id;
  const ask=(message,requestId=randomUUID())=>action({action:'chat',chatId,requestId,message});
  const accounts=(await action({action:'getOverview'})).accounts,before=await activity('transactions');
  const first=await ask('Подготовь два перевода. Первый: 5 BYN с основного счёта получателю Бумага „Крапинка“. Второй: с резервного счёта получателю Типография «Демо-473»; сумму второго уточню.');
  assert.equal(first.drafts,undefined);
  assert.match(first.message,/сумм.*2/u);
  assert.deepEqual(rounds[0].map(r=>[r.payeeId,r.accountId,r.amountMinor]),[['p3','main',500],['p1','reserve',undefined]]);
  for(const invalid of ['Первый — 51 BYN','Второй — -7 рублей','Второй — 7 USD','Второй — 7 или 8 рублей']){
    const reply=await ask(invalid);
    assert.ok(!reply.draft && !reply.drafts,invalid);
  }
  assert.deepEqual(await activity('pending'),[]);
  const requestId=randomUUID(),answer='Второй — 7 рублей',completed=await ask(answer,requestId);
  assert.deepEqual(completed.drafts?.map(({draft})=>[draft.payeeId,draft.accountId,draft.amountMinor,draft.currency,draft.status]),
    [['p3','main',500,'BYN','pending'],['p1','reserve',700,'BYN','pending']]);
  assert.equal(new Set(completed.drafts.map(c=>c.ticket)).size,2);
  assert.deepEqual((await ask(answer,requestId)).drafts.map(c=>c.draft.id),completed.drafts.map(c=>c.draft.id));
  const later=await ask('Второй — 8 рублей');assert.ok(!later.draft && !later.drafts);
  assert.deepEqual((await activity('pending')).map(d=>d.id).sort(),completed.drafts.map(c=>c.draft.id).sort());
  assert.deepEqual(await activity('transactions'),before);
  assert.deepEqual((await action({action:'getOverview'})).accounts,accounts);
});
