import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';
import {promiseRoute} from '../fresh-synthetic-bank/promises.mjs';
import {fixtures} from '../fresh-synthetic-bank/core.mjs';
import {verifiedPromise} from './promised-incoming.js';
import {start} from '../../scripts/loopback.mjs';

const now=Date.UTC(2026,11,16,12);
const accounts=[{id:'main',currency:'BYN',status:'open'},{id:'reserve',currency:'BYN',status:'open'},
  {id:'usd',currency:'USD',status:'open'},{id:'archive',currency:'BYN',status:'closed'}];
const terms={payer:'Картон',amountMinor:2500,currency:'BYN',date:'2026-12-17'};

test('stored promises preserve explicit assignments and default new or older missing accounts by currency',()=>{
  const state=fixtures(42,now),seed=Object.values(state.promises);
  assert.deepEqual(new Set(seed.filter(r=>r.status==='open').map(r=>r.accountId)),new Set(['main','reserve','usd']));
  const route=(id,action,body)=>promiseRoute(state,'POST',id,action,body,now,accounts);
  const requestId=randomUUID();
  const {result:{id}}=route(null,null,{...terms,accountId:'reserve',requestId});
  assert.equal(route(null,null,{...terms,accountId:'reserve',requestId}).result.id,id);
  assert.throws(()=>route(null,null,{...terms,accountId:'main',requestId}),e=>e.status===409);
  const record=state.promises[id];
  route(id,'edit',{...terms,date:'2026-12-18',version:record.version});
  assert.equal(record.accountId,'reserve');
  for(const [currency,accountId] of [['USD','reserve'],['USD','main'],['BYN','archive'],['BYN','other']]){
    assert.throws(()=>route(id,'edit',{...terms,currency,accountId,version:record.version}),e=>e.status===400);
    assert.equal(record.accountId,'reserve');
  }
  route(id,'edit',{...terms,currency:'USD',version:record.version});assert.equal(record.accountId,'usd');
  route(id,'edit',{...terms,currency:'USD',accountId:null,version:record.version});assert.equal(record.accountId,'usd');
  delete record.accountId; // Stored by a previous release.
  route(id,'edit',{...terms,currency:'USD',version:record.version});
  assert.equal(record.accountId,'usd');
  route(id,'edit',{...terms,currency:'USD',accountId:'usd',version:record.version});
  assert.equal(record.accountId,'usd');
  const standard=route(null,null,{...terms,requestId:randomUUID()}).result.id;
  assert.equal(state.promises[standard].accountId,'main');
});

test('model receipt account follows the user’s actual destination and subsequent corrections',()=>{
  const args={...terms,date:'завтра'};
  const msg='Картон обещал завтра 25 BYN';
  for(const [text,expected] of [['на резервный счёт','reserve'],['на счёт main','main'],['на основной','main']])
    assert.equal(verifiedPromise(args,[msg+' '+text]).accountId,expected);
  assert.equal(verifiedPromise(args,[msg+' на основной счёт','Поправка: на резервный']).accountId,'reserve');
  assert.equal(verifiedPromise(args,[msg+' на основной счёт','Счёт не указан']).accountId,null);
  assert(!Object.hasOwn(verifiedPromise(args,[msg]),'accountId'));
  for(const text of ['на основной или резервный счёт','на основной или резервный','на неизвестный счёт','на архивный счёт'])
    assert.equal(verifiedPromise(args,[msg+' '+text]),null,text);
  assert.equal(verifiedPromise({...args,accountId:'reserve'},[msg]),null);
  assert.equal(verifiedPromise({...args,accountId:'main'},[msg+' на резервный счёт']),null);
});

test('chat signs the account into the human preview and bank matches the actual credit account',async t=>{
  let args,payload;
  const demo=await start(0,{seed:()=>42,model:(_url,options)=>{
    const {messages,tools}=JSON.parse(options.body),last=messages.at(-1);
    if(last.role==='tool'){
      payload=JSON.parse(last.content);
      return Response.json({choices:[{message:{role:'assistant',content:'Проверьте реквизиты предложенного обещания.'}}]});
    }
    const spec=tools.find(t=>t.function.name==='registerPromise').function.parameters;
    assert(spec.properties.accountId && !spec.required.includes('accountId'));
    return Response.json({choices:[{message:{role:'assistant',tool_calls:[{id:'p',type:'function',function:{name:'registerPromise',arguments:JSON.stringify(args)}}]}}]});
  }});t.after(demo.close);
  const jar=new Map();
  async function http(path,body,status=200){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const response=await fetch(demo.url+path,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
    for(const entry of response.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const data=await response.json();assert.equal(response.status,status,data.code||data.error);return data;
  }
  const action=(body,status)=>http('/api/chat',body,status),chatId=(await action({action:'newChat'})).chat.id;
  await action({action:'getOverview'});
  const ledger=(await http('/api/activity?view=transactions')).transactions;
  const opening=await action({action:'listPromises'});
  const tx=ledger.find(tx=>tx.accountId==='main' && opening.incoming.some(r=>r.id===tx.id));
  assert(tx);
  const amount=(tx.amountMinor/100).toFixed(2);
  args={payer:'Картон',amountMinor:tx.amountMinor,currency:'BYN',date:'завтра',accountId:'reserve'};
  const ask=message=>action({action:'chat',chatId,requestId:randomUUID(),message});
  const prepared=await ask('Картон обещал завтра '+amount+' BYN на резервный счёт.');
  const card=prepared.promiseReview;
  assert.equal(card.terms.accountId,'reserve');assert.equal(card.accountName,'Резервный');assert.equal(payload.accountName,'Резервный');
  assert.deepEqual((await action({action:'listPromises'})).records,opening.records);
  await action({action:'acceptPromise',ticket:card.ticket,accountId:'main'},400);
  const [claims,signature]=card.ticket.split('.');
  const decoded=JSON.parse(Buffer.from(claims,'base64url'));decoded.terms.accountId='main';
  await action({action:'acceptPromise',ticket:Buffer.from(JSON.stringify(decoded)).toString('base64url')+'.'+signature},400);
  const accepted=await action({action:'acceptPromise',ticket:card.ticket});
  assert.equal(accepted.decision,'accepted');assert.deepEqual(await action({action:'acceptPromise',ticket:card.ticket}),accepted);
  const {id}=accepted;
  await action({action:'matchPromise',id,version:1,transactionId:tx.id},409);
  const edit={payer:card.terms.payer,amountMinor:card.terms.amountMinor,currency:'BYN',date:card.terms.date};
  await action({action:'editPromise',id,version:1,terms:edit});
  await action({action:'matchPromise',id,version:2,transactionId:tx.id},409);
  await action({action:'editPromise',id,version:2,terms:{...edit,accountId:'main'}});
  await action({action:'matchPromise',id,version:3,transactionId:tx.id,accountId:'reserve'},409);
  await action({action:'matchPromise',id,version:3,transactionId:tx.id,accountId:'main'});
  const matched=(await action({action:'listPromises'})).records.find(r=>r.id===id);
  assert.equal(matched.transactionId,tx.id);assert.equal(matched.status,'matched');
  assert.deepEqual((await http('/api/activity?view=transactions')).transactions,ledger);
  args={...args,accountId:'usd'};
  assert(!(await ask('Картон обещал завтра '+amount+' BYN на валютный счёт.')).promiseReview);
  assert.equal(payload.validation,'promise_account_unavailable');
});

const createRequest='добавь обещание, мне должны выплатить 100 бун 12 декабря';
const payerAnswer='Ромашка';
const question='Кто должен выплатить деньги?';
const completedTerms={payer:payerAnswer,amountMinor:10000,currency:'BYN',date:'12 декабря'};

async function intentHttp(t,mode,completion){
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,1,9)});
  const redis=fixtureRedis(),serviceKey='s'.repeat(40),approvalKey='a'.repeat(40);
  async function listen(server){
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    return 'http://127.0.0.1:'+server.address().port;
  }
  const bankUrl=await listen(bank({filename:':memory:',serviceKey,approvalKey,seed:()=>42}));
  const env={...redis.env,BANK_URL:bankUrl,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,
    SESSION_DB:':memory:',SESSION_SECRET:'x'.repeat(40),OPENROUTER_API_KEY:'local-fixture',JEV_ENABLED:String(mode!=='off')};
  const decisions=[],modelCalls=[],writes=[];
  async function transport(url,options){
    if(url===redis.url)return redis.request(options);
    if(new URL(url).origin===bankUrl){
      const path=new URL(url).pathname;
      if(options.method==='POST' && path!=='/v1/sessions')writes.push(path);
      return fetch(url,options);
    }
    const input=JSON.parse(options.body);
    if(url==='https://openrouter.ai/api/alpha/decisions'){
      decisions.push(input);
      if(mode==='failure')return Response.json({error:'fixture unavailable'},{status:503});
      return Response.json({answers:{intent:{type:'choice',choice:mode==='wrong'?'payment_create':'promise_create'}}});
    }
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    modelCalls.push(input);
    return Response.json({choices:[{message:completion(input)}]});
  }
  env.APP_ORIGIN=await listen(app(makeHandler(env,transport)));
  t.after(redis.expire);
  const jar=new Map();
  async function action(name,fields={},expected=200,clientJar=jar){
    const headers={'content-type':'application/json',origin:env.APP_ORIGIN,cookie:[...clientJar.values()].join('; ')};
    const response=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers,body:JSON.stringify({action:name,...fields})});
    for(const entry of response.headers.getSetCookie()){const pair=entry.split(';')[0];clientJar.set(pair.split('=')[0],pair)}
    const data=await response.json();assert.equal(response.status,expected,name+' '+JSON.stringify(data));
    return {...data,timing:response.headers.get('server-timing')};
  }
  return {action,jar,decisions,modelCalls,writes};
}
const say=content=>({role:'assistant',content});
const call=(name,args)=>({role:'assistant',tool_calls:[{id:'p',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
function promiseCompletion(input){
  const current=input.messages.findLast(m=>m.role==='user').content;
  if(current===createRequest)return say(question);
  if(current===payerAnswer && input.messages.at(-1).role==='user')return call('registerPromise',completedTerms);
  return say('Проверьте карточку и нажмите «Записать обещание».');
}
for(const mode of ['on','off','failure','wrong']){
  test('HTTP promise clarification, explicit review and forecast with JeV '+mode,async t=>{
    const {action,decisions,modelCalls,writes}=await intentHttp(t,mode,promiseCompletion);
    const chatId=(await action('newChat')).chat.id;
    const ask=message=>action('chat',{chatId,message,requestId:randomUUID()});
    const opening=await action('listPromises');
    const originalBalance=(await action('getOverview')).accounts;
    const first=await ask(createRequest);
    assert.equal(first.source,'model');assert.equal(first.message,question);assert(!first.promiseReview);
    const firstCall=modelCalls[0];
    assert.equal(firstCall.tool_choice,'none');assert.equal(firstCall.tools,undefined);
    const collection=firstCall.messages.filter(m=>m.role==='system' && m.content.startsWith('{'))
      .map(m=>JSON.parse(m.content)).find(context=>context.promiseCollection)?.promiseCollection;
    assert.deepEqual(collection?.missing,['payer']);
    assert.equal(collection.terms.amountMinor,10000);
    assert.equal(collection.terms.currency,'BYN');
    assert.equal(collection.terms.date,'12 декабря');
    assert.deepEqual((await action('listPromises')).records,opening.records);
    const response=await ask(payerAnswer);
    assert.equal(response.source,'model');
    const forced=modelCalls.find(input=>input.tool_choice?.function?.name==='registerPromise');
    assert.deepEqual(forced?.tools.map(tool=>tool.function.name),['registerPromise']);
    assert.equal(decisions.length,mode==='off'?0:2);
    const timing=mode==='off'?'skipped':mode==='failure'?'degraded':'ok intent='+(mode==='wrong'?'payment_create':'promise_create');
    for(const reply of [first,response])assert.ok(reply.timing?.includes('desc="'+timing+'"'),reply.timing);
    const card=response.promiseReview;
    assert.deepEqual(card?.terms,{...completedTerms,date:'2026-12-12',accountId:'main'});
    assert.equal(card.accountName,'Основной');
    assert.deepEqual((await action('listPromises')).records,opening.records);
    assert.deepEqual(writes,[]);
    const receipt=await action('acceptPromise',{ticket:card.ticket});
    assert.equal(receipt.decision,'accepted');assert.equal(receipt.actor,'human');
    const repeat=await action('acceptPromise',{ticket:card.ticket});
    assert.equal(repeat.id,receipt.id);assert.equal(repeat.at,receipt.at);
    const final=await action('listPromises');
    assert.equal(final.records.length,opening.records.length+1);
    const record=final.records.find(row=>row.id===receipt.id);
    assert.equal(record.payer,payerAnswer);assert.equal(record.status,'open');assert.equal(record.accountId,'main');
    assert.equal(record.dueDate,'2026-12-12');assert.equal(record.amountMinor,10000);assert.equal(record.currency,'BYN');
    for(const period of final.periods){
      const original=opening.periods.find(p=>p.kind===period.kind);
      const delta=period.kind==='month'?10000:0;
      assert.deepEqual(period.unassigned,[]);
      for(const row of period.accounts){
        const before=original.accounts.find(a=>a.accountId===row.accountId);
        assert.equal(row.promisedMinor-before.promisedMinor,row.accountId==='main'?delta:0);
      }
      assert.equal(period.currencies.find(r=>r.currency==='BYN').promisedMinor-original.currencies.find(r=>r.currency==='BYN').promisedMinor,delta);
    }
    assert.deepEqual((await action('getOverview')).accounts,originalBalance);
  });
}

test('incorrect JeV promise classifications cannot create a card from questions, negation, or a payment instruction',async t=>{
  const examples=[
    'Какие есть обещания от Ромашки на 100 BYN 12 декабря?',
    'Если Ромашка пообещает 100 BYN 12 декабря, как изменится мой прогноз?',
    'Не добавляй обещание: Ромашка, 100 BYN 12 декабря.',
    'Как перевести Ромашке 100 BYN 12 декабря?',
  ];
  const {action,decisions,writes}=await intentHttp(t,'on',input=>{
    const last=input.messages.at(-1);
    if(input.messages.findLast(m=>m.role==='user').content==='Покажи остатки по счетам'){
      return last.role==='user'?call('accounts',{}):say('Получены остатки по открытым счетам.');
    }
    // Model and classifier both suggest creation even though the user did not ask for it.
    if(last.role==='user' && input.tools?.some(tool=>tool.function.name==='registerPromise')){
      return call('registerPromise',{...completedTerms,payer:'Ромашка',date:'12 декабря'});
    }
    return say('Могу показать сведения из истории.');
  });
  const opening=await action('listPromises');
  for(const message of examples){
    const chatId=(await action('newChat')).chat.id;
    const out=await action('chat',{chatId,message,requestId:randomUUID()});
    assert.equal(out.source,'model',message);
    assert.ok(!out.promiseReview && !out.draft && !out.drafts,message);
    assert.ok(!out.actionLog?.includes('promise_preview'),message);
  }
  const otherChat=(await action('newChat')).chat.id;
  const balance=await action('chat',{chatId:otherChat,message:'Покажи остатки по счетам',requestId:randomUUID()});
  assert.equal(balance.source,'model');assert.ok(balance.actionLog.includes('accounts_read'));
  assert.ok(!balance.promiseReview);
  assert.equal(decisions.length,examples.length+1);
  assert.deepEqual((await action('listPromises')).records,opening.records);
  assert.deepEqual(writes,[]);
});

test('only an explicit counterparty save reaches the bank and retries do not duplicate it',async t=>{
  const local=await start(0);
  t.after(local.close);
  let cookie='';
  async function post(data){
    const res=await fetch(local.url+'/api/chat',{method:'POST',headers:{origin:local.url,'content-type':'application/json',cookie},body:JSON.stringify(data)});
    const session=res.headers.getSetCookie().find(c=>c.startsWith('vsession='));
    if(session)cookie=session.split(';')[0];
    return {status:res.status,data:await res.json()};
  }
  const action={action:'createCounterparty',requestId:randomUUID(),name:'ООО «Мельница»',confirmed:true};
  assert.equal((await post(action)).status,409);
  const before=await post({action:'getOverview'});
  assert.equal(before.status,200);
  assert.equal((await post({...action,confirmed:false})).status,400);
  assert.equal((await post({...action,name:'   '})).status,400);
  const first=await post(action);
  assert.deepEqual(first,{status:200,data:{counterparty:{name:action.name}}});
  assert.deepEqual(await post(action),first);
  assert.equal((await post({...action,name:'ИП Звон'})).status,409);
  const numbered={...action,requestId:randomUUID(),name:'001234567'};
  const identity={name:'УНП 001234567',unp:'001234567'};
  assert.deepEqual(await post(numbered),{status:200,data:{counterparty:identity}});
  assert.deepEqual(await post({...numbered,name:identity.name}),{status:200,data:{counterparty:identity}});
  const people=await post({action:'listPromisePayers'});
  assert.equal(people.status,200);
  assert.deepEqual(people.data.payers.filter(p=>p.unp===identity.unp),[identity]);
  assert.equal((await post({...numbered,name:'УНП 1234'})).status,400);
  const after=await post({action:'getOverview'});
  assert.deepEqual(after.data.accounts,before.data.accounts);
});

test('payer list follows the current promise question and preserves its amount and date until human review',async t=>{
  const declaration='мне пообещали 100 руб 20 декабря';
  const {action,jar,modelCalls,writes}=await intentHttp(t,'off',input=>{
    const context=input.messages.filter(m=>m.role==='system' && m.content.startsWith('{'))
      .map(m=>JSON.parse(m.content)).find(m=>m.promiseCollection)?.promiseCollection;
    if(input.tool_choice?.function?.name==='registerPromise')return call('registerPromise',context.terms);
    if(context && !context.complete){
      assert.deepEqual(context.terms,{amountMinor:10000,date:'20 декабря',currency:'BYN'});
      assert.deepEqual(context.missing,['payer']);
      assert.equal(input.tool_choice,'none');assert.equal(input.tools,undefined);
      return say(context.showList?'Выберите плательщика из списка или введите имя.':question);
    }
    return say('Проверьте карточку обещания.');
  });
  const chatId=(await action('newChat')).chat.id;
  const ask=(message,fields={},status)=>action('chat',{message,chatId,requestId:randomUUID(),...fields},status);
  const original=await action('listPromises');
  const foreign=new Map();
  await action('getOverview',{},200,foreign);
  const ownPayer='ИП Только здесь 100';
  await action('createCounterparty',{name:ownPayer,confirmed:true,requestId:randomUUID()});
  const initialWrites=[...writes];
  const first=await ask(declaration);
  assert.equal(first.payerDirectory.requested,false);
  assert.equal(first.payerDirectory.source,'bank');
  assert.ok(first.payerDirectory.payers.length>1);
  assert.ok(first.payerDirectory.payers.every(row=>Object.keys(row).join()==='name'));
  assert.ok(first.payerDirectory.payers.some(row=>original.records.some(p=>p.payer===row.name)));
  const list=await ask('покажи список');
  assert.equal(list.payerDirectory.requested,true);
  assert.equal(list.source,'model');assert.deepEqual(list.payerDirectory.payers,first.payerDirectory.payers);
  const history=await action('getChat',{chatId});
  assert.equal(history.messages.at(-1).payerDirectoryAvailable,true);
  assert.ok(!history.messages.slice(0,-1).some(m=>m.payerDirectoryAvailable));
  assert.ok(!history.messages.some(m=>m.payerDirectory));
  assert.ok(list.payerDirectory.payers.some(p=>p.name===ownPayer));
  const otherChat=(await action('newChat',{},200,foreign)).chat.id;
  const foreignResult=await action('chat',{message:declaration,chatId:otherChat,requestId:randomUUID()},200,foreign);
  assert.ok(!foreignResult.payerDirectory.payers.some(p=>p.name===ownPayer));
  await action('openArchive',{chatId},404,foreign);
  // Archive ownership alone cannot restore or answer a question from a different bank session.
  const otherBank=new Map([['varchive',jar.get('varchive')],['vsession',foreign.get('vsession')]]);
  assert.ok(!(await action('openArchive',{chatId},200,otherBank)).messages.some(m=>m.payerDirectoryAvailable));
  await action('chat',{message:'Плательщик: '+ownPayer,chatId,requestId:randomUUID(),payerQuestionId:list.payerDirectory.questionId},409,otherBank);
  const restored=await ask('Покажи список');
  assert.deepEqual(restored.payerDirectory.payers,list.payerDirectory.payers);
  const payer=ownPayer,selection='Плательщик: '+payer;
  const stale=await ask(selection,{payerQuestionId:first.payerDirectory.questionId},409);
  assert.equal(stale.code,'payer_question_changed');
  const other=(await action('newChat')).chat.id;
  await action('chat',{message:selection,chatId:other,payerQuestionId:list.payerDirectory.questionId},409);
  const review=await ask(selection,{payerQuestionId:restored.payerDirectory.questionId});
  assert.deepEqual(review.promiseReview?.terms,{payer,amountMinor:10000,date:'2026-12-20',currency:'BYN',accountId:'main'});
  assert.ok(!review.payerDirectory);
  assert.deepEqual(writes,initialWrites);
  assert.deepEqual((await action('listPromises')).records,original.records);
  assert.ok(!(await action('openArchive',{chatId})).messages.some(m=>m.payerDirectoryAvailable));
  for(const publicText of [declaration,'покажи список',selection]){
    assert.ok(modelCalls.some(input=>input.messages.at(-1)?.content===publicText),'model receives '+publicText);
  }
});

test('empty model narration keeps the current bank payer question and the resulting human review',async t=>{
  const {action,modelCalls,writes}=await intentHttp(t,'on',input=>{
    if(input.tool_choice?.function?.name==='registerPromise'){
      const {promiseCollection}=input.messages.filter(m=>m.role==='system' && m.content.startsWith('{'))
        .map(m=>JSON.parse(m.content)).find(c=>c.promiseCollection);
      return call('registerPromise',promiseCollection.terms);
    }
    return {role:'assistant',content:null};
  });
  const chatId=(await action('newChat')).chat.id;
  const ask=(message,fields={},status)=>action('chat',{message,chatId,requestId:randomUUID(),...fields},status);
  const before=(await action('listPromises')).records;
  const declaration='Добавь план-поступление на 100 BYN 12 декабря';
  const initial=await ask(declaration);
  assert.equal(initial.code,'promise_clarification');assert.equal(initial.source,'system');
  assert.match(initial.error,/кто должен вам заплатить/iu);
  assert.equal(initial.payerDirectory.source,'bank');assert.ok(initial.payerDirectory.questionId);
  assert.equal(initial.promiseReview,undefined);
  const archive=await action('openArchive',{chatId});
  assert.equal(archive.messages.at(-1).role,'notice');
  assert.equal(archive.messages.at(-1).payerDirectoryAvailable,true);
  const current=await ask('Покажи список');
  assert.deepEqual(current.payerDirectory.payers,initial.payerDirectory.payers);
  assert.notEqual(current.payerDirectory.questionId,initial.payerDirectory.questionId);
  const payer=current.payerDirectory.payers[0].name,selection='Плательщик: '+payer;
  const stale=await ask(selection,{payerQuestionId:initial.payerDirectory.questionId},409);
  assert.equal(stale.code,'payer_question_changed');
  const review=await ask(selection,{payerQuestionId:current.payerDirectory.questionId});
  assert.equal(review.source,'system');assert.equal(review.code,'promise_review_status');
  assert.ok(review.promiseReview.ticket && review.actionLog.includes('promise_preview'));
  assert.deepEqual(review.promiseReview.terms,{payer,amountMinor:10000,date:'2026-12-12',currency:'BYN',accountId:'main'});
  assert.match(review.error,/Записать план-поступление/u);
  assert.equal(review.payerDirectory,undefined);
  const correction=await ask('Нет, не 12 декабря, а 19 декабря');
  assert.deepEqual(correction.promiseReview.terms,{...review.promiseReview.terms,date:'2026-12-19'});
  assert(!(await action('openArchive',{chatId})).messages.some(m=>m.payerDirectoryAvailable));
  assert.equal(modelCalls.filter(m=>m.tool_choice?.function?.name==='registerPromise').length,2);
  assert.deepEqual(writes,[]);assert.deepEqual((await action('listPromises')).records,before);
});

test('misclassified incoming typos, negative money and invented save claims stay out of the bank and the visible answer',async t=>{
  const negative='Запиши обещание: плательщик Ромашка, минус 10 BYN 12 декабря.';
  const misspelled='Добвь обещние, мне должны выплотить 120 бун 12 декабяр';
  const corrected='Добавь обещание. Ромашка обещала выплатить 120 BYN 12 декабря.';
  const mismatched='Добавь обещание: Липа обещала выплатить 120 BYN 12 декабря.';
  const {action,modelCalls,writes}=await intentHttp(t,'wrong',input=>{
    const current=input.messages.findLast(m=>m.role==='user').content;
    if(current===negative)return say('Обещание добавлено. Создал.');
    if(current===misspelled)return say('Опиши следующий шаг по проверенным фактам. Кто платит и когда?');
    if(input.tool_choice?.function?.name==='registerPromise'){
      return call('registerPromise',{payer:'Ромашка',amountMinor:12000,currency:'BYN',date:'12 декабря'});
    }
    if(current===mismatched)return say('Карточка готова, нажмите «Записать обещание».');
    return say('Обещание добавлено: Ромашка, 120 BYN. Запись готова.');
  });
  const original=await action('listPromises');
  const ask=(chatId,message)=>action('chat',{chatId,message,requestId:randomUUID()});
  const first=(await action('newChat')).chat.id;
  const rejected=await ask(first,negative);
  assert.equal(rejected.code,'promise_clarification');assert.match(rejected.error,/сумм/iu);
  assert.equal(rejected.promiseReview,undefined);
  const second=(await action('newChat')).chat.id;
  const clarification=await ask(second,misspelled);
  assert.equal(clarification.code,'promise_clarification');
  assert.match(clarification.error,/плательщик/iu);assert.match(clarification.error,/дат/iu);
  assert.doesNotMatch(clarification.error,/Опиши|счёт списания|получател/iu);
  assert.ok(modelCalls.every(input=>input.tool_choice==='none' && input.tools===undefined));
  const result=await ask(second,corrected);
  assert.equal(result.code,'promise_review_status');
  assert.deepEqual(result.promiseReview.terms,{payer:'Ромашка',amountMinor:12000,currency:'BYN',date:'2026-12-12',accountId:'main'});
  assert.match(result.error,/Записать план-поступление/iu);
  assert.doesNotMatch(result.error,/обещание добавлено|запись готова|создал/iu);
  assert.ok(result.actionLog.includes('promise_preview'));
  const third=(await action('newChat')).chat.id;
  const phantom=await ask(third,mismatched);
  assert.equal(phantom.code,'promise_review_status');
  assert.equal(phantom.promiseReview,undefined);
  assert.match(phantom.error,/ещё не подготовлена/iu);
  assert.deepEqual((await action('listPromises')).records,original.records);assert.deepEqual(writes,[]);
});

test('starting in chat offers bank payers immediately and keeps the selected name while collecting the amount and date',async t=>{
  const starts=['новое обещание','добавь обещание','запиши обещание','давай добавим обещание','хочу добавить обещание',
    'Хочу добавить обещание на 150 BYN к 12 декабря.'];
  const {action,modelCalls,writes}=await intentHttp(t,'off',input=>{
    const current=input.messages.findLast(m=>m.role==='user').content;
    if(current==='покажи обещания')return input.messages.at(-1).role==='user'?call('promises',{}):say('Вот действующие обещания.');
    const collection=input.messages.filter(m=>m.role==='system' && m.content.startsWith('{'))
      .map(m=>JSON.parse(m.content)).find(m=>m.promiseCollection)?.promiseCollection;
    assert.ok(collection);
    if(input.tool_choice?.function?.name==='registerPromise')return call('registerPromise',collection.terms);
    if(collection.complete)return say('Проверьте карточку обещания.');
    assert.equal(input.tool_choice,'none');assert.equal(input.tools,undefined);
    if(collection.missing.includes('payer')){
      assert.ok(collection.payerCandidates.length);return say('Кто должен заплатить? Выберите плательщика.');
    }
    return say(collection.missing.includes('amountMinor')?'Укажите сумму, валюту и дату обещанного поступления.':'Когда ожидается поступление?');
  });
  const ask=(chatId,message,extra={})=>action('chat',{chatId,message,requestId:randomUUID(),...extra});
  // The first conversation starts with an empty cookie jar and no dashboard call.
  let initial,firstChat;
  for(const start of starts){
    const chatId=(await action('newChat')).chat.id;
    const turn=await ask(chatId,start);
    assert.equal(turn.source,'model',start);
    assert.equal(turn.payerDirectory.source,'bank',start);
    assert.ok(turn.payerDirectory.questionId && turn.payerDirectory.payers.length,start);
    assert.ok(turn.payerDirectory.payers.every(p=>Object.keys(p).join()==='name'),start);
    assert.equal(turn.promiseReview,undefined);
    if(!initial){initial=turn;firstChat=chatId}
  }
  const bankBefore=(await action('listPromises')).records;
  const name=initial.payerDirectory.payers[0].name,selection='Плательщик: '+name;
  const first=await ask(firstChat,selection,{payerQuestionId:initial.payerDirectory.questionId});
  assert.equal(first.payerDirectory,undefined);assert.equal(first.promiseReview,undefined);
  const amount=await ask(firstChat,'120 BYN');
  assert.equal(amount.payerDirectory,undefined);assert.equal(amount.promiseReview,undefined);
  const complete=await ask(firstChat,'12 декабря');
  assert.deepEqual(complete.promiseReview?.terms,{payer:name,amountMinor:12000,currency:'BYN',date:'2026-12-12',accountId:'main'});
  const read=await ask(firstChat,'покажи обещания');
  assert.ok(read.actionLog.includes('promises_read'));assert.equal(read.payerDirectory,undefined);
  assert.equal(read.promiseReview,undefined);
  assert.deepEqual((await action('listPromises')).records,bankBefore);
  assert.deepEqual(writes,[]);
  for(const text of [...starts,selection,'120 BYN','12 декабря','покажи обещания']){
    assert.ok(modelCalls.some(input=>input.messages.findLast(m=>m.role==='user')?.content===text),'model receives '+text);
  }
});

test('chat counterparty requests prepare a human form and only its explicit save changes the bank',async t=>{
  const company='ООО „Лён“';
  let falseClaim=true;
  const {action,modelCalls,writes}=await intentHttp(t,'off',input=>{
    const contexts=input.messages.filter(m=>m.role==='system' && m.content.startsWith('{')).map(m=>JSON.parse(m.content));
    const ui=contexts.find(m=>m.counterpartyForm || m.counterpartyRequestDeclined);
    if(ui){
      assert.equal(input.tool_choice,'none');assert.equal(input.tools,undefined);assert.equal(ui.bankChanged,false);
      if(falseClaim){falseClaim=false;return say('Я уже добавил контрагента.')}
      return say(ui.counterpartyRequestDeclined?'Хорошо, добавление отменено.':'Проверьте название в форме и сохраните его отдельной кнопкой.');
    }
    const collection=contexts.find(m=>m.promiseCollection)?.promiseCollection;
    if(input.tool_choice?.function?.name==='registerPromise')return call('registerPromise',collection.terms);
    return say(collection?.missing.includes('payer')?question:'Проверьте ответ в чате.');
  });
  const newChat=async()=>(await action('newChat')).chat.id;
  const ask=(chatId,message,extra={})=>action('chat',{chatId,message,requestId:randomUUID(),...extra});
  const chat=await newChat(),other=await newChat();
  const original=(await action('listPromises')).records;
  for(const entry of ['Добавить контрагента','Создать контрагента']){
    const otherEntry=await ask(other,entry);
    assert.deepEqual(otherEntry.counterpartyForm,{mode:'standalone',name:''},entry);
    await ask(other,'не надо');
  }
  assert.deepEqual((await ask(other,'Создай контрагента УНП ab1234567')).counterpartyForm,{mode:'standalone',name:'УНП AB1234567'});
  const named='ООО «Макет „Тихий принт“»',unp='990653275';
  const expectedPair={mode:'standalone',name:'',identityChoices:{name:named,unp}};
  assert.deepEqual((await ask(other,'Добавь контрагента '+named+', УНП '+unp)).counterpartyForm,expectedPair);
  assert.deepEqual((await ask(other,'по названию')).counterpartyForm,{mode:'standalone',name:named});
  await ask(other,'Создай контрагента');
  assert.deepEqual((await ask(other,'УНП '+unp+', '+named)).counterpartyForm,expectedPair);
  assert.deepEqual((await ask(other,'по УНП')).counterpartyForm,{mode:'standalone',name:'УНП '+unp});
  assert.deepEqual(writes,[]);
  const empty=await ask(chat,'Создай контрагента');
  assert.deepEqual(empty.counterpartyForm,{mode:'standalone',name:''});
  assert.equal(empty.source,'model');assert(!empty.message.includes('уже добавил'));
  assert.equal((await ask(other,company)).counterpartyForm,undefined);
  assert.deepEqual((await ask(chat,company)).counterpartyForm,{mode:'standalone',name:company});
  assert.deepEqual((await ask(chat,'Добавь нового контрагента '+company)).counterpartyForm,{mode:'standalone',name:company});
  assert.equal((await ask(chat,'не добавляй нового контрагента '+company)).counterpartyForm,undefined);
  await ask(chat,'Создай контрагента');assert.equal((await ask(chat,'не надо')).counterpartyForm,undefined);
  await ask(chat,'Создай контрагента');assert.equal((await ask(chat,'покажи счета')).counterpartyForm,undefined);
  assert.equal((await ask(chat,company)).counterpartyForm,undefined);
  const placeholder=await ask(chat,'мне пообещали 100 руб 20 декабря');
  const offered=await ask(chat,'Добавь нового контрагента '+company);
  assert.deepEqual(offered.counterpartyForm,{mode:'promise',name:company,questionId:offered.payerDirectory.questionId});
  assert.notEqual(offered.counterpartyForm.questionId,placeholder.payerDirectory.questionId);
  assert(!offered.payerDirectory.payers.some(p=>p.name===company));
  assert.equal(offered.promiseReview,undefined);assert.equal(offered.draft,undefined);assert.deepEqual(writes,[]);
  const name=(await action('createCounterparty',{name:company,requestId:randomUUID(),confirmed:true})).counterparty.name;
  const selected='Плательщик: '+name;
  await action('chat',{chatId:other,message:selected,requestId:randomUUID(),payerQuestionId:offered.counterpartyForm.questionId},409);
  const result=await ask(chat,selected,{payerQuestionId:offered.counterpartyForm.questionId});
  assert.deepEqual(result.promiseReview?.terms,{payer:name,date:'2026-12-20',amountMinor:10000,currency:'BYN',accountId:'main'});
  assert.deepEqual((await action('listPromises')).records,original);
  assert.deepEqual(writes,['/v1/promise-payers']);
  for(const text of ['Создай контрагента',company,'Добавь нового контрагента '+company,'не добавляй нового контрагента '+company,'не надо',selected])
    assert(modelCalls.some(input=>input.messages.findLast(m=>m.role==='user')?.content===text));
});

test('false promise confirmations preserve the actionable counterparty form and never appear in chat history',async t=>{
  const wrong='Принято. Обещание добавлено: **ООО „Лён“** должно выплатить **100.00 BYN** **12 декабря**.';
  const requests=[];
  const {action,writes}=await intentHttp(t,'off',input=>{
    const contexts=input.messages.filter(m=>m.role==='system' && m.content.startsWith('{')).map(m=>JSON.parse(m.content));
    const ui=contexts.find(m=>m.counterpartyForm);
    if(ui){
      assert.equal(ui.promiseRegisteredByThisRequest,false);assert.equal(ui.counterpartySavedByThisRequest,false);
      assert.equal(ui.editableNameField,'УНП или наименование контрагента');assert.equal(ui.promiseReviewAvailable,false);
      assert.equal(input.tool_choice,'none');assert.equal(input.tools,undefined);
      requests.push(input.messages.findLast(m=>m.role==='user').content);
      return say(wrong);
    }
    const collection=contexts.find(m=>m.promiseCollection)?.promiseCollection;
    if(input.tool_choice?.function?.name==='registerPromise')return call('registerPromise',collection.terms);
    return say(collection?.missing.includes('payer')?question:'Проверьте карточку обещания.');
  });
  const chatId=(await action('newChat')).chat.id,company='ООО „Лён“';
  const ask=(message,extra={})=>action('chat',{chatId,message,requestId:randomUUID(),...extra});
  const original=(await action('listPromises')).records;
  await ask('мне пообещали 100 BYN 12 декабря');
  const prompt='Добавь нового контрагента '+company;
  const offered=await ask(prompt);
  assert.deepEqual(requests,[prompt,prompt]);assert.deepEqual(writes,[]);
  assert.equal(offered.source,'system');assert.equal(offered.code,'counterparty_form_status');
  assert.match(offered.error,/Сохранить и выбрать/u);assert(!offered.message);assert(!offered.promiseReview);
  assert.deepEqual(offered.counterpartyForm,{mode:'promise',name:company,questionId:offered.payerDirectory.questionId});
  assert(!offered.payerDirectory.payers.some(p=>p.name===company));
  const history=await action('getChat',{chatId});
  assert.equal(history.messages.at(-1).role,'notice');assert.equal(history.messages.at(-1).text,offered.error);
  assert.equal(history.messages.at(-1).payerDirectoryAvailable,true);assert(!JSON.stringify(history).includes('Обещание добавлено'));
  assert.deepEqual((await action('listPromises')).records,original);
  const saved=await action('createCounterparty',{name:company,requestId:randomUUID(),confirmed:true});
  const review=await ask('Плательщик: '+saved.counterparty.name,{payerQuestionId:offered.counterpartyForm.questionId});
  assert.deepEqual(review.promiseReview?.terms,{payer:company,date:'2026-12-12',amountMinor:10000,currency:'BYN',accountId:'main'});
  assert.deepEqual(writes,['/v1/promise-payers']);assert.deepEqual((await action('listPromises')).records,original);
});

test('a date correction replaces only the latest unconfirmed plan in this bank chat',async t=>{
  const {action}=await intentHttp(t,'off',input=>{
    const collection=input.messages.filter(m=>m.role==='system' && m.content.startsWith('{'))
      .map(m=>JSON.parse(m.content)).find(c=>c.promiseCollection)?.promiseCollection;
    if(input.tool_choice?.function?.name==='registerPromise')return call('registerPromise',collection.terms);
    if(collection?.missing.includes('payer'))return say('Укажите плательщика.');
    return say('Проверьте реквизиты.');
  });
  const chatId=(await action('newChat')).chat.id,other=(await action('newChat')).chat.id;
  const ask=(message,id=chatId,requestId=randomUUID(),status=200)=>action('chat',{chatId:id,requestId,message},status);
  const list=async()=>(await action('listPromises')).records;
  const before=await list();
  const open=await ask('Добавь план-поступление на 100 BYN 12 декабря на резервный счёт');
  assert.ok(open.payerDirectory.questionId);
  const first=(await ask('УНП 001234567')).promiseReview;
  assert.deepEqual(first.terms,{payer:'УНП 001234567',amountMinor:10000,date:'2026-12-12',currency:'BYN',accountId:'reserve'});
  assert.equal((await ask('Лучше на 19 декабря',other)).promiseReview,undefined);
  const id=randomUUID(),change='Нет, не 12 декабря, а 19 декабря.';
  const corrected=(await ask(change,chatId,id)).promiseReview;
  assert.deepEqual(corrected.terms,{...first.terms,date:'2026-12-19'});
  assert.deepEqual((await ask(change,chatId,id)).promiseReview,corrected,'a lost reply recovers the same live card');
  assert.deepEqual(await list(),before);
  const foreign=new Map();const foreignChat=(await action('newChat',{},200,foreign)).chat.id;
  const elsewhere=await action('chat',{chatId:foreignChat,requestId:randomUUID(),message:'Лучше на 19 декабря'},200,foreign);
  assert.equal(elsewhere.promiseReview,undefined);
  await action('acceptPromise',{ticket:corrected.ticket},400,foreign);
  for(const operation of ['acceptPromise','declinePromise'])await action(operation,{ticket:first.ticket},409);
  const final=(await ask('Лучше на 20 декабря')).promiseReview;
  assert.deepEqual(final.terms,{...first.terms,date:'2026-12-20'});
  await ask(change,chatId,id,409);
  await action('acceptPromise',{ticket:corrected.ticket},409);
  const decisions=await Promise.all([action('acceptPromise',{ticket:final.ticket}),action('acceptPromise',{ticket:final.ticket})]);
  assert.deepEqual(decisions[0].id,decisions[1].id);
  const saved=await list();assert.equal(saved.length,before.length+1);
  assert.equal(saved.find(row=>row.id===decisions[0].id).dueDate,'2026-12-20');
  await ask('Лучше на 21 декабря',chatId,randomUUID(),409);
  assert.deepEqual(await list(),saved);
});
