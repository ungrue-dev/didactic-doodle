import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {start} from '../../scripts/loopback.mjs';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';
import {workspaceProposals,claimsWorkspaceExecution,reviewPresentation} from './workspace-proposals.js';

function client(url){
  const cookies=new Map();
  async function send(body,jar=cookies){
    const res=await fetch(url+'/api/chat',{method:'POST',headers:{Origin:url,'Content-Type':'application/json',Cookie:[...jar.values()].join('; ')},body:JSON.stringify(body)});
    for(const line of res.headers.getSetCookie()){const row=line.split(';')[0];cookies.set(row.split('=')[0],row)}
    return {status:res.status,data:await res.json()};
  }
  async function ok(body){const {status,data}=await send(body);assert.equal(status,200,JSON.stringify(data));return data}
  return {cookies,send,ok};
}

const floorMessage='Поставь порог для основного счёта в 500 BYN';
const floorArgs={accountId:'main',currency:'BYN',floorMinor:50000};
function model(outage=false){
  return (_url,options)=>{
    const req=JSON.parse(options.body),last=req.messages.at(-1),question=req.messages.findLast(m=>m.role==='user').content;
    if(question==='да, подтверждаю'){
      assert.equal(req.tools,undefined);assert(req.messages[0].content.includes('"kind":"workspaceDecision"'));
      assert(req.messages[0].content.includes('"recordedByText":false'));
      assert(req.messages[0].content.includes('"effect":"open_screen_only"'));
      assert(req.messages[0].content.includes('"label":"Сохранить порог"'));
      return Response.json({choices:[{message:{content:last.role==='user'?'Нажмите «Проверить изменение порога» — именно она вносит изменение.':'Откройте форму кнопкой «Проверить изменение порога», проверьте значения и нажмите «Сохранить порог».'}}]});
    }
    if(last.role==='user'){
      const incoming=question.includes('демо');
      const name=incoming?'reviewDestination':'prepareBalanceFloor';
      const args=incoming?{kind:'incoming'}:floorArgs;
      assert(req.tools.some(t=>t.function.name===name));
      return Response.json({choices:[{message:{tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
    }
    assert.equal(req.tools,undefined);
    assert.ok(!last.content.includes('decisionKey'));
    if(outage)return new Response('',{status:503});
    const result=req.messages.findLast(m=>m.role==='tool');
    const receipt=result&&JSON.parse(result.content);
    if(receipt?.preview?.kind==='balanceFloor'){
      assert.equal(receipt.presentation.cardButton.appliesChange,false);
      assert.equal(receipt.presentation.finalButton.label,'Сохранить порог');
      return Response.json({choices:[{message:{content:last.role==='tool'?'Проверьте данные кнопкой «Проверить изменение порога»: эта кнопка сразу сохраняет настройку.':'Нажмите «Проверить изменение порога», а затем в открытой форме «Сохранить порог».'}}]});
    }
    return Response.json({choices:[{message:{content:'Проверьте предложение в карточке.'}}]});
  };
}

test('saying yes to a proposed floor cannot claim a confirmation or change the bank setting',async t=>{
  const original=model();let followups=0;
  const responder=(url,options)=>{
    const req=JSON.parse(options.body);
    if(req.messages.findLast(m=>m.role==='user').content!=='Да, подтверждаю.')return original(url,options);
    followups++;
    assert.equal(req.tools,undefined);
    return Response.json({choices:[{message:{content:'Вы подтвердили изменение. Нажмите «Проверить изменение порога», затем «Сохранить порог».'}}]});
  };
  const demo=await start(0,{model:responder,seed:()=>42});t.after(demo.close);
  const a=client(demo.url),chatId=(await a.ok({action:'newChat'})).chat.id;
  const ask=message=>a.ok({action:'chat',chatId,requestId:randomUUID(),message});
  const before=await a.ok({action:'getFloors'});
  const first=await ask(floorMessage);
  assert.equal(first.workspaceReview.preview.floorMinor,50000);
  const answer=await ask('Да, подтверждаю.');
  assert.equal(followups,2);
  assert.equal(answer.source,'bank');assert.match(answer.message,/Проверить изменение порога.*Сохранить порог/u);
  assert.doesNotMatch(answer.message,/вы подтвердили|порог подтвержд[её]н/iu);
  assert.deepEqual(await a.ok({action:'getFloors'}),before);
  assert.equal(claimsWorkspaceExecution('Чтобы подтвердить изменение, нажмите «Сохранить порог».',{kind:'balanceFloor'}),false);
  assert.equal(claimsWorkspaceExecution('Это не означает, что вы подтвердили изменение.',{kind:'balanceFloor'}),false);
});

test('a session-bound proposal persists a pointer, checks bank facts again and consumes at most one human confirmation',async t=>{
  const demo=await start(0,{model:model(),seed:()=>42});t.after(demo.close);
  const a=client(demo.url), b=client(demo.url),chatId=(await a.ok({action:'newChat'})).chat.id;
  const ask=(message,id=randomUUID())=>a.ok({action:'chat',chatId,requestId:id,message});
  const first=await ask(floorMessage);
  assert.match(first.message,/Сохранить порог/u);
  const review=first.workspaceReview, args={chatId,reviewId:review.id};
  assert.equal(first.source,'model');assert.equal(review.preview.previousMinor,null);assert.equal(review.preview.floorMinor,50000);
  assert.deepEqual(first.actionLog,['workspace_review_ready']);
  const pointer=(await a.ok({action:'openArchive',chatId,includeIndex:false})).messages.at(-1).workspaceReview;
  assert.deepEqual(pointer,{id:review.id,chatId,preview:{kind:'balanceFloor'}});
  const open={action:'openWorkspaceReview',...args},apply={action:'applyWorkspaceReview',...args,confirmed:true};
  assert((await a.ok({action:'getFloors'})).accounts.every(r=>r.floorMinor===null));
  assert.deepEqual((await a.ok(open)).preview,review.preview);
  const reminder=await ask('да, подтверждаю');
  assert.match(reminder.message,/Сохранить порог/u);assert(!reminder.workspaceReview);
  assert((await a.ok({action:'getFloors'})).accounts.every(r=>r.floorMinor===null));
  await b.ok({action:'newChat'});await b.ok({action:'getOverview'});
  assert.equal((await b.send(open)).status,404);
  const mixed=new Map(a.cookies);mixed.set('vsession',b.cookies.get('vsession'));
  assert.equal((await a.send(open,mixed)).status,404);
  assert.equal((await a.send({...apply,confirmed:false})).status,400);
  assert.equal((await a.send({...apply,accountId:'usd'})).status,400);
  const raced=await Promise.all([a.send(apply),a.send(apply)]);
  assert.deepEqual(raced.map(r=>r.status).sort(),[200,409]);
  assert.equal((await a.ok({action:'getFloors'})).accounts.find(r=>r.id==='main').floorMinor,50000);
  await a.ok({action:'setFloor',accountId:'main',currency:'BYN',floorMinor:null});
  assert.equal((await a.send(apply)).status,409);
  const changed=await ask(floorMessage);await a.ok({action:'setFloor',accountId:'main',currency:'BYN',floorMinor:100});
  assert.equal((await a.send({action:'openWorkspaceReview',chatId,reviewId:changed.workspaceReview.id})).status,409);
  const reused=randomUUID();
  const unrelated=await ask('Как работает порог остатка?',reused);assert(!unrelated.workspaceReview);
  const conflict=await a.send({action:'chat',chatId,requestId:reused,message:floorMessage});
  assert.equal(conflict.status,409);assert.equal(conflict.data.code,'request_changed');assert(!conflict.data.workspaceReview);
  assert.equal((await a.ok({action:'getFloors'})).accounts.find(r=>r.id==='main').floorMinor,100);
});

test('a provider outage preserves the review and reopening a demo incoming cannot credit the bank twice',async t=>{
  const demo=await start(0,{model:model(true),seed:()=>42});t.after(demo.close);
  const a=client(demo.url),chatId=(await a.ok({action:'newChat'})).chat.id;
  const before=await a.ok({action:'getOverview'});
  const data=await a.ok({action:'chat',chatId,requestId:randomUUID(),message:'Открой форму демо-поступления'});
  assert.equal(data.source,'system');assert.equal(data.code,'model_upstream');assert.equal(data.workspaceReview.preview.kind,'incoming');
  const args={chatId,reviewId:data.workspaceReview.id};
  assert.equal((await a.send({action:'applyWorkspaceReview',confirmed:true,...args})).status,400);
  const one=await a.ok({action:'openWorkspaceReview',...args}),two=await a.ok({action:'openWorkspaceReview',...args});
  assert.equal((await a.ok({action:'getOverview'})).accounts[0].balanceMinor,before.accounts[0].balanceMinor);
  const credited=await a.ok({action:'incoming',ticket:one.actionTicket});
  const replay=await a.ok({action:'incoming',ticket:two.actionTicket});
  assert.deepEqual(replay,credited);
});

test('only the next answer to an actual directory offer can resolve an ordinal to a document',async t=>{
  let options;
  const responder=(_url,opts)=>{
    const req=JSON.parse(opts.body),last=req.messages.at(-1),question=req.messages.findLast(m=>m.role==='user').content;
    if(last.role==='user'){
      if(question==='второй')assert.equal(req.tool_choice.function.name,'reviewDestination');
      if(question==='Как погода?'){assert.notEqual(req.tool_choice?.function?.name,'reviewDestination');return Response.json({choices:[{message:{content:'Вы открыли другую тему.'}}]})}
      return Response.json({choices:[{message:{tool_calls:[{id:'one',type:'function',function:{name:'reviewDestination',arguments:'{"kind":"document"}'}}]}}]});
    }
    const result=JSON.parse(last.content);
    assert(!Object.hasOwn(result,'proof'));
    if(result.choices)options=result.choices;
    return Response.json({choices:[{message:{content:result.choices?'Выберите документ из списка.':'Проверьте карточку документа.'}}]});
  };
  const demo=await start(0,{model:responder});t.after(demo.close);
  const a=client(demo.url),chatId=(await a.ok({action:'newChat'})).chat.id;
  const ask=message=>a.ok({action:'chat',chatId,requestId:randomUUID(),message});
  assert(!(await ask('Открой документ')).workspaceReview);assert(options.length>=2);
  const selected=(await ask('второй')).workspaceReview;
  assert.equal(selected.preview.id,options[1].id);
  assert.deepEqual((await a.ok({action:'openWorkspaceReview',chatId,reviewId:selected.id})).preview,selected.preview);
  await ask('Открой документ');assert(!(await ask('Как погода?')).workspaceReview);
});

test('explicit screen requests require verified buttons, while factual questions keep their bank reads',async t=>{
  const {requestedWorkspaceReview}=await import('./workspace-proposals.js');
  let chart,date;
  const signedDoc='Дай смету на подпись.';
  const incoming='Открой форму демопоступления.';
  const info='Что показывает график в USD на последний день месяца?';
  const cases=[
    ['Открой график в USD на 2026-12-31.','reviewDestination'],
    ['Установи порог 500 BYN для основного счёта','prepareBalanceFloor'],
    ['Отмени обещание ООО «Маяк»','preparePromiseReview'],
    ['Добавь обещание на 250 BYN','registerPromise'],[signedDoc,'reviewDestination'],
    ['Прочитай документ и назови номер',undefined],['Перечисли названия документов',undefined],
    ['Покажи список квитанций',undefined],['Какие обещания отменены?',undefined],
    ['Покажи сохранённый порог',undefined],
    ['Не открывай график',undefined],['Какие остатки на счетах?',undefined],[info,undefined]
  ];
  for(const [text,required] of cases)assert.equal(requestedWorkspaceReview(text)?.name,required,text);
  const counters=new Map();
  const responder=(_url,opts)=>{
    const req=JSON.parse(opts.body),last=req.messages.at(-1),question=req.messages.findLast(m=>m.role==='user').content;
    const step=counters.get(question)||0;counters.set(question,step+1);
    const call=(name,args)=>({tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
    let message;
    if(question===info){
      if(last.role==='user'){
        assert.equal(req.tool_choice,undefined);assert(req.tools.some(t=>t.function.name==='monthlyCashflow'));
        message=call('monthlyCashflow',{currency:'USD',date:'monthEnd'});
      }else message={content:'Получил данные месячного прогноза.'};
    }else if(req.tool_choice==='none'){
      assert.equal(req.tools,undefined);
      const review=JSON.parse(req.messages.findLast(m=>m.role==='tool').content);
      assert(review.presentation.opensOnUserClick);assert.equal(review.presentation.screenOpened,false);
      if(question===incoming){
        assert.equal(review.presentation.amountKnown,false);
        message={content:last.role==='tool'?'Открыл форму демопоступления. Можно проверить сумму и реквизиты.':'Нажмите «'+review.presentation.buttonLabel+'».'};
      }else message={content:'Нажмите «'+review.presentation.buttonLabel+'», чтобы продолжить.'};
    }else{
      assert.equal(req.tool_choice.function.name,'reviewDestination');
      assert.deepEqual(req.tools.map(t=>t.function.name),['reviewDestination']);
      if(step===0 && question===chart)message=call('monthlyCashflow',{date:'monthEnd',currency:'USD'}); // Provider ignores named tool.
      else if(step===1 && question===chart)message={content:'Открываю его.'};
      else if(step===0 && question===signedDoc)message=call('documents',{});
      else message=call('reviewDestination',question===chart?{kind:'cashflow',currency:'USD',date}:
        question===signedDoc?{kind:'document'}:{kind:'incoming'});
    }
    return Response.json({choices:[{message}]});
  };
  const demo=await start(0,{model:responder});t.after(demo.close);
  const a=client(demo.url),chatId=(await a.ok({action:'newChat'})).chat.id;
  const ask=message=>a.ok({action:'chat',chatId,requestId:randomUUID(),message});
  const snapshot=await a.ok({action:'getOverview'});
  date=snapshot.monthlyCashflow.endInclusive;chart='Открой график в USD на '+date+'.';
  const c=await ask(chart);assert.equal(c.workspaceReview.preview.date,date);assert.equal(c.workspaceReview.preview.currency,'USD');
  assert.deepEqual(c.actionLog,['workspace_review_ready']);assert.equal(counters.get(chart),4);
  const doc=await ask(signedDoc);assert.equal(doc.workspaceReview.preview.id,'estimate');assert.deepEqual(doc.actionLog,['workspace_review_ready']);
  const offered=await ask(incoming);assert(offered.message.startsWith('Нажмите'));assert.equal(counters.get(incoming),3);
  const fetched=await ask(info);assert(!fetched.workspaceReview);assert.deepEqual(fetched.actionLog,['monthly_cashflow_read']);
});

test('review guidance uses the human controls of each actual screen',async()=>{
  const {reviewPresentation,conflatesReviewButtons}=await import('./workspace-proposals.js');
  const cases=[
    [{kind:'balanceFloor'},'Сохранить порог'],
    [{kind:'document',status:'pending'},'Подписать'],[{kind:'document',status:'signed'},null],
    [{kind:'incoming'},'Сгенерировать'],[{kind:'draft'},'Подтвердить'],
    [{kind:'reviewPromise',mode:'edit'},'Сохранить'],[{kind:'reviewPromise',mode:'cancel'},'Подтвердить отмену'],
    [{kind:'reviewPromise',mode:'match'},'Подтвердить сверку'],[{kind:'cashflow'},null],[{kind:'receipt'},null]
  ];
  for(const [preview,final] of cases){
    const steps=reviewPresentation(preview);assert.equal(steps.cardButton.appliesChange,false);
    assert.equal(steps.finalButton?.label??null,final);
    if(final)assert.equal(steps.finalButton.requiresSeparateHumanClick,true);
  }
  assert.equal(reviewPresentation({kind:'document',status:'pending'}).nextButton,undefined);
  const floor=reviewPresentation({kind:'balanceFloor'});
  assert(conflatesReviewButtons('Нажмите «Проверить изменение порога» — именно она сохранит и вносит изменение.',floor));
  assert(!conflatesReviewButtons('«Проверить изменение порога» откроет форму. Эта кнопка не вносит изменения. Для сохранения нажмите «Сохранить порог».',floor));
  assert(!conflatesReviewButtons('«Проверить изменение порога» откроет форму. В ней нажмите «Сохранить порог» — именно она вносит изменение.',floor));
  const preview={kind:'reviewPromise',mode:'cancel'},cancel=reviewPresentation(preview);
  assert(!conflatesReviewButtons('Проверьте выбранное план-поступление в карточке.',cancel));
  assert(conflatesReviewButtons('Нажмите «Проверить план-поступление», и запись отменится автоматически.',cancel));
  assert(claimsWorkspaceExecution('Отмена уже подтверждена.',preview));
  assert(claimsWorkspaceExecution('План-поступление уже отменено, но больше ничего делать не нужно.',preview));
  assert(!claimsWorkspaceExecution('План-поступление не отменено. Откройте карточку для проверки.',preview));
  assert(!claimsWorkspaceExecution('Запись будет отменена после нажатия «Подтвердить отмену».',preview));
});

test('stored currency-only chart action can reopen only on one bank-confirmed account',async()=>{
  const redis=fixtureRedis(),owner=randomUUID(),chatId=randomUUID(),bankSessionId=randomUUID();
  const day='2026-07-14';
  const accounts=[['main','Основной','BYN'],['reserve','Резервный','BYN'],['usd','Валютный','USD']]
    .map(([accountId,accountName,currency])=>({accountId,accountName,currency,days:[{date:day}]}));
  const read=async(path,...rest)=>{
    assert.deepEqual(rest,[]);assert.equal(path,'monthly-cashflow');
    return {accountId:null,month:'2026-07',start:'2026-07-01',endInclusive:'2026-07-31',today:day,accounts};
  };
  const request=(url,options)=>{assert.equal(url,redis.url);return redis.request(options)};
  const proposals=workspaceProposals(redis.env,request,owner,chatId,bankSessionId,Date.now()+60000,read);
  for(const currency of ['BYN','USD']){
    const id=randomUUID();
    const saved={decisionKey:randomUUID(),bankSessionId,name:'reviewDestination',args:{kind:'cashflow',currency,date:day},
      userMessage:'Открой график в '+currency+' на '+day,preview:{kind:'cashflow',label:'Открыть график',currency,date:day}};
    const key='vadarod:workspace-review:v1:local:'+owner+':'+chatId+':'+id;
    const resp=await redis.request({body:JSON.stringify(['SET',key,JSON.stringify(saved),'EX',60,'NX'])});
    assert.equal((await resp.json()).result,'OK');
    if(currency==='BYN')await assert.rejects(proposals.open(id,false),e=>e.code==='review_stale');
    else assert.deepEqual((await proposals.open(id,false)).preview,{...saved.preview,accountId:'usd',accountName:'Валютный'});
  }
});

test('retired settings cannot be recovered from an archive or applied in a bank session',async t=>{
  const {chatHistory}=await import('./chat-history.js');
  const redis=fixtureRedis();t.after(redis.expire);
  const owner=randomUUID(),id=randomUUID(),bankSessionId=randomUUID();
  const request=(_url,options)=>redis.request(options);
  const history=chatHistory(redis.env,request,owner);
  const chat=await history.create();
  const legacy={id,chatId:chat.id,preview:{kind:'taxUpdate'}};
  const user='Моё старое сообщение.',assistant='Прежний текст ответа.';
  // Seed the durable archive in the shape recorded by the preceding release.
  await history.append(chat.id,null,user,{message:assistant,workspaceReview:legacy});
  const read=await history.read(chat.id,0);
  assert.deepEqual(read.messages,[{role:'user',text:user},{role:'assistant',text:assistant}]);
  assert.equal(await history.hasWorkspaceReview(chat.id,id),false);
  assert.equal((await history.conversation(chat.id)).lastReview,undefined);
  const key='vadarod:workspace-review:v1:local:'+owner+':'+chat.id+':'+id;
  await redis.request({body:JSON.stringify(['SET',key,JSON.stringify({name:'prepareTaxUpdate',preview:legacy.preview,bankSessionId}),'EX',60,'NX'])});
  let bankCalls=0;
  const bank=async()=>{++bankCalls;throw Error('unexpected bank operation')};
  const reviews=workspaceProposals(redis.env,request,owner,chat.id,bankSessionId,Date.now()+60000,bank);
  for(const apply of [false,true])await assert.rejects(reviews.open(id,apply,bank),{status:404,code:'review_unavailable'});
  assert.equal(bankCalls,0);
});

test('removed HTTP actions and retired tool calls cannot expose or change a register',async t=>{
  let retiredTool;
  const model=(_url,options)=>{
    const {tools}=JSON.parse(options.body);
    assert.ok(tools.every(tool=>!['taxEstimate','prepareTaxUpdate'].includes(tool.function.name)));
    return Response.json({choices:[{message:{tool_calls:[{id:'retired',type:'function',function:{name:retiredTool,arguments:'{}'}}]}}]});
  };
  const demo=await start(0,{seed:()=>42,model});t.after(demo.close);
  const {send}=client(demo.url);
  for(const action of ['getTaxes','setTaxes']){
    const result=await send({action});
    assert.equal(result.status,400);
  }
  const overview=await send({action:'getOverview'});
  assert.equal(overview.status,200);assert.ok(overview.data.monthlyCashflow.accounts.length);
  assert.doesNotMatch(JSON.stringify(overview.data.monthlyCashflow),/tax|налог/iu);
  assert.equal('taxes' in overview.data,false);
  for(retiredTool of ['taxEstimate','prepareTaxUpdate']){
    const result=await send({action:'chat',message:'Проверь, пожалуйста.'});
    assert.equal(result.status,503);assert.equal(result.data.code,'model_malformed');
    assert.equal(result.data.workspaceReview,undefined);
  }
});

test('demo incoming is a bank-generated event with a separate human decision and no editable inputs',()=>{
  const preview={kind:'incoming'};
  const view=reviewPresentation(preview);
  assert.deepEqual(view.editableFields,[]);assert.equal(view.parametersSelectedBy,'bank');
  assert.equal(view.finalButton.label,'Сгенерировать');assert.equal(view.dismissButton,'Отменить');
  assert(claimsWorkspaceExecution('После открытия укажите сумму и выберите счёт.',preview));
  assert(claimsWorkspaceExecution('Можно выбрать валюту поступления.',preview));
  assert(!claimsWorkspaceExecution('Нажмите «Сгенерировать». Банк сам выберет сумму и счёт.',preview));
});
