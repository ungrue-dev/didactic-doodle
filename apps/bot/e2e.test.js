import {agentActions,readTool} from './agent-actions.js';
import {actionLogFields} from './public/action-log.js';
import {archiveText,conversationMessages} from './conversation-text.js';
import {chatMemory,MemoryChanged,MemoryUnavailable} from './chat-memory.js';
import {once} from 'node:events';
import test from 'node:test';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
const listen=async s=>{await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port};
// A forced proposal exposes one permitted value per field in the OpenRouter schema.
function proposalFromRequest(request){
  const {properties}=request.tools.find(tool=>tool.function.name==='propose').function.parameters;
  return Object.fromEntries(Object.entries(properties).map(([field,schema])=>[field,schema.enum[0]]));
}
test('named payment survives an account question and archive expiry, and accepts a final bare amount',async t=>{
 const {start}=await import('../../scripts/loopback.mjs');
 let now=Date.now();
 t.mock.method(Date,'now',()=>now);
 const proposalCalls=[];
 const model=(_url,options)=>{
   const {messages,tool_choice}=JSON.parse(options.body),name=tool_choice?.function?.name;
   const last=messages.at(-1),reply=content=>Response.json({choices:[{message:{content}}]});
   if(['в BYN','в USD'].includes(messages.findLast(m=>m.role==='user')?.content))
     return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:null}}]});
   if(last.role==='user' && last.content==='основной' && messages.some(m=>m.role==='user' && m.content==='Какие документы у меня есть?')){
     return Response.json({choices:[{message:{tool_calls:[{id:'stale',type:'function',function:{name:'collect',arguments:'{"mode":"update"}'}}]}}]});
   }
   if(last.role==='user' && last.content.includes('10 USD. Поправка: 42 USD')){
     return Response.json({choices:[{message:{tool_calls:[{id:'choice',type:'function',function:{name:'collect',arguments:'{"mode":"start"}'}}]}}]});
   }
   if(last.role==='user' && last.content==='Какие документы у меня есть?'){
     return Response.json({choices:[{message:{tool_calls:[{id:'docs',type:'function',function:{name:'documents',arguments:'{}'}}]}}]});
   }
   if(name==='collect')return Response.json({choices:[{message:{tool_calls:[{id:'one',type:'function',function:{name,arguments:'{"mode":"start"}'}}]}}]});
   if(name==='propose'){
     const user=messages.findLast(m=>m.role==='user').content;
     proposalCalls.push(user);
     if(user.includes('48 руб.'))return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:null}}]});
     return reply('Проверьте реквизиты.');
   }
   if(last.role==='tool'){
     const result=JSON.parse(last.content);
     if(result.recipientName && result.verifiedTerms.amountMinor && !result.verifiedTerms.accountId)
       return reply(result.recipientName+', '+result.verifiedTerms.amountMinor/100+' BYN. Какой счёт использовать?');
   }
   return reply('Проверьте условия.');
 };
 const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
 const jar=new Map();
 async function post(data){
   const response=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,'Content-Type':'application/json',Cookie:[...jar.values()].join('; ')},body:JSON.stringify(data)});
   for(const entry of response.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
   const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));return result;
 }
 const overview=await post({action:'getOverview'}),open=async()=>(await post({action:'newChat'})).chat.id;
 const ask=(chatId,message)=>post({action:'chat',chatId,requestId:randomUUID(),message});
 const recipient='Типография «Демо-473»';
 for(const delay of [0,125000]){
   const chat=await open();
   const question=await ask(chat,'Переведи 500 белорусских рублей получателю '+recipient);
   assert.match(question.message,/500 BYN\. Какой счёт использовать\?/u);
   now+=delay;
   await post({action:'openArchive',chatId:chat});
   assert.equal((await ask(await open(),'основной')).draft,undefined);
   const response=await ask(chat,'основной');
   assert.deepEqual([response.draft?.payeeId,response.draft?.amountMinor,response.draft?.accountId],['p1',50000,'main']);
   assert.ok(response.actionLog.includes('draft_created'));
   assert.equal((await ask(chat,'основной')).draft,undefined);
 }
 const firstAccount=await open();
 const question=await ask(firstAccount,'Подготовь перевод с основного счёта');
 const otherPayee=question.payeeDirectory.payees.find(p=>p.name.includes('Оттиск'));
 assert.ok(otherPayee);
 assert.equal((await ask(firstAccount,otherPayee.name)).draft,undefined);
 const amount=await ask(firstAccount,'Тогда 43 рубля 15 копеек');
 assert.deepEqual([amount.draft?.payeeId,amount.draft?.accountId,amount.draft?.amountMinor,amount.draft?.currency],[otherPayee.id,'main',4315,'BYN']);
 const namedLast=await open();
 const who=await ask(namedLast,'Нужно оплатить 1 257 рублей 35 копеек с основного счёта');
 assert(who.payeeDirectory);assert.equal(who.draft,undefined);
 const completed=await ask(namedLast,otherPayee.name);
 assert.deepEqual([completed.draft?.payeeId,completed.draft?.amountMinor,completed.draft?.accountId],[otherPayee.id,125735,'main']);
 const byId=await ask(await open(),'Переведи получателю p21 5 руб. с основного счёта');
 assert.deepEqual([byId.draft?.payeeId,byId.draft?.amountMinor,byId.draft?.accountId],['p21',500,'main']);
 const unclear=await open();
 await ask(unclear,'Нужно оплатить 1 257 рублей 35 копеек с основного счёта');
 assert.equal((await ask(unclear,'Кружок «Оттиск» или Бумага «Крапинка»')).draft,undefined);
 const replaced=await open();
 await ask(replaced,'Переведи 40 руб. получателю '+recipient);
 await ask(replaced,'поправка: получатель — Неизвестная фирма');
 const missingPayee=await ask(replaced,'основной');
 assert.equal(missingPayee.draft,undefined);assert(missingPayee.payeeDirectory);
 const wrongAmount=await open();
 await ask(wrongAmount,'Переведи 40 руб. получателю '+recipient);
 await ask(wrongAmount,'нет, лучше -35 BYN');
 assert.equal((await ask(wrongAmount,'основной')).draft,undefined);
 const negative=await open();
 const invalid=await ask(negative,'Переведи -40 BYN с основного счёта получателю '+recipient);
 assert.equal(invalid.draft,undefined);
 const repaired=await ask(negative,'нет, 40 рублей');
 assert.deepEqual([repaired.draft?.payeeId,repaired.draft?.amountMinor,repaired.draft?.accountId],['p1',4000,'main']);
 const namedFirst=await open();
 const named=await ask(namedFirst,'Нужно оплатить контрагенту '+recipient);
 assert.equal(named.payeeDirectory,undefined);assert.equal(named.draft,undefined);
 const withSource=await ask(namedFirst,'600 руб. с основного счёта');
 assert.deepEqual([withSource.draft?.payeeId,withSource.draft?.amountMinor],['p1',60000]);
 const currencyLabel=await open();
 const currencyQuestion=await ask(currencyLabel,'Нужно оплатить 120 в белорусских рублях');
 assert(currencyQuestion.payeeDirectory);assert.equal(currencyQuestion.draft,undefined);
 const withName=await ask(currencyLabel,'контрагенту '+recipient+' с основного');
 assert.deepEqual([withName.draft?.payeeId,withName.draft?.amountMinor],['p1',12000]);
 const direct=await ask(await open(),'Переведи 48 руб. типографии «Демо-473» с основного счёта');
 assert.deepEqual([direct.draft?.payeeId,direct.draft?.amountMinor,direct.draft?.accountId],['p1',4800,'main']);
 const grouped=await open();
 assert.equal((await ask(grouped,'Переведи 1 050,25 белорусских рублей получателю '+recipient)).draft,undefined);
 assert.equal((await ask(grouped,'основной')).draft?.amountMinor,105025);
 for(const currency of ['BYN','USD']){
   const status=await ask(grouped,'в '+currency);
   assert.equal(status.source,'bank');
   assert.match(status.message,/черновика.*BYN/u);
   if(currency==='USD')assert.match(status.message,/Изменить/u);
   assert.ok(status.actionLog.includes('status_read'));
   assert.equal(status.draft,undefined);
 }
 const groupedBare=await open();
 await ask(groupedBare,'Переведи с основного счёта получателю '+recipient);
 assert.equal((await ask(groupedBare,'1 050,25')).draft?.amountMinor,105025);
 const currencyFirst=await open();
 await ask(currencyFirst,'Подготовь перевод в BYN');
 assert.equal((await ask(currencyFirst,'получателю '+otherPayee.name+' 75')).draft,undefined);
 const combined=await ask(currencyFirst,'Тогда с основного счёта');
 assert.deepEqual([combined.draft?.payeeId,combined.draft?.amountMinor,combined.draft?.accountId],[otherPayee.id,7500,'main']);
 for(const inOneTurn of [true,false]){
   const mismatch=await open();
   if(!inOneTurn)await ask(mismatch,'Подготовь перевод с основного счёта');
   const rejected=await ask(mismatch,inOneTurn?'Переведи 5 USD с основного счёта получателю '+recipient:'получателю '+recipient+' 5 USD');
   assert.equal(rejected.draft,undefined);
   assert.match(rejected.error||rejected.message,/Основной.*BYN.*USD/u);
   assert.match(rejected.error||rejected.message,/Валютный/u);
   const corrected=await ask(mismatch,'тогда с валютного счёта');
   assert.deepEqual([corrected.draft?.payeeId,corrected.draft?.amountMinor,corrected.draft?.accountId,corrected.draft?.currency],['p1',500,'usd','USD']);
 }
 for(const elapsed of [0,125000]){
   const interrupted=await open();
   await ask(interrupted,'Переведи 8 BYN получателю '+recipient);
   now+=elapsed;
   const otherRequest=await ask(interrupted,'Какие документы у меня есть?');
   assert.ok(otherRequest.actionLog.includes('documents_read'));
   assert.equal(otherRequest.draft,undefined);
   const answer=await ask(interrupted,'основной');
   assert.equal(answer.draft,undefined,'An account name after a document request cannot complete an abandoned transfer');
   assert.ok(!answer.actionLog?.includes('draft_created'));
 }
 assert.equal(proposalCalls.length,14);
 const stoppedChoice=await open();
 const choice=await ask(stoppedChoice,'Переведи получателю '+recipient+' с валютного 10 USD. Поправка: 42 USD.');
 assert.ok(choice.actionLog.includes('terms_incomplete'));
 assert.ok((await ask(stoppedChoice,'Какие документы у меня есть?')).actionLog.includes('documents_read'));
 assert.equal((await ask(stoppedChoice,'42 USD')).draft,undefined,'An interrupted choice cannot create a payment');
 const currentChoice=await open();
 await ask(currentChoice,'Переведи получателю '+recipient+' с валютного 10 USD. Поправка: 42 USD.');
 const chosenDraft=(await ask(currentChoice,'42 USD')).draft;
 assert.deepEqual([chosenDraft?.payeeName,chosenDraft?.accountId,chosenDraft?.amountMinor],[recipient,'usd',4200]);
 const naturalRequest='Нужна платёжка для '+recipient+' на 84 рубля 50 копеек с основного счёта';
 for(const request of [naturalRequest+', если завтра поступят деньги.', 'Хватит ли денег, если нужна платёжка для '+recipient+' на 84 рубля 50 копеек с основного счёта?']){
   const reply=await ask(await open(),request);
   assert.equal(reply.draft,undefined);assert.ok(!reply.actionLog?.includes('draft_created'));
 }
 const natural=await ask(await open(),naturalRequest+'. Только на проверку.');
 assert.deepEqual([natural.draft?.payeeName,natural.draft?.accountId,natural.draft?.amountMinor,natural.draft?.status],[recipient,'main',8450,'pending']);
 const repeatedAccount=await open();
 await ask(repeatedAccount,'Подготовь перевод для '+recipient);
 await ask(repeatedAccount,'С резервного счёта');
 const final=await ask(repeatedAccount,'Да, с резервного; сумма 52 рубля 14 копеек.');
 assert.deepEqual([final.draft?.payeeName,final.draft?.accountId,final.draft?.amountMinor,final.draft?.status],[recipient,'reserve',5214,'pending']);
 assert.ok(!final.payeeDirectory);assert.ok(final.actionLog.includes('draft_created'));

 assert.deepEqual((await post({action:'getOverview'})).accounts,overview.accounts);
});
test('only an uninterrupted payment or the same previously rejected field can resume an archived collection',async()=>{
 const {chatHistory}=await import('./chat-history.js'),redis=fixtureRedis();
 const history=chatHistory(redis.env,(_,o)=>redis.request(o),randomUUID());
 for(const [prior,events,expected] of [
   ['основной',['terms_incomplete'],true],['резервный',['terms_incomplete'],false],
   ['основной',['draft_unknown'],false],['основной',['accounts_read'],false]
 ]){
   const {id}=await history.create(),checkpoint={binding:'bank-and-chat',operation:randomUUID(),terms:{payeeId:'p1',amountMinor:50000,currency:'BYN'}};
   await history.append(id,randomUUID(),'Переведи 500 BYN типографии',{message:'Какой счёт?',actionLog:['terms_incomplete']},checkpoint);
   await history.append(id,randomUUID(),prior,{message:'Уточните реквизиты.',actionLog:events});
   const requestId=randomUUID();
   await history.accept(id,requestId,'основной');
   assert.equal((await history.conversation(id,requestId,'основной')).awaitingTransfer,expected);
 }
});
test('separate HTTP services, scoped sessions, human approvals and replay',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'vadarod-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const serviceKey='fixture-service-key-'.repeat(2),approvalKey='fixture-approval-key-'.repeat(2);
 const ledger=bank({filename:join(dir,'ledger.sqlite'),serviceKey,approvalKey,seed:()=>2});
 const origin=await listen(ledger);t.after(()=>ledger.close());
 const env={BANK_URL:origin,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,OPENROUTER_API_KEY:'fixture',SESSION_SECRET:'s'.repeat(32),SESSION_DB:join(dir,'sessions.sqlite')};
 let optimisticBalance=false,ambiguousDirectory=false,accountReadsBeforeDrop=0,droppedBalance=false;
 const redis=fixtureRedis();Object.assign(env,redis.env);
 let draftPosts=0,completionCount=0;
 let replaceContract;
 let slowJev=false,proposeWrong=false,lostConfirmation=false,transactionPage;
 const fake=async(url,o)=>{
   if(url===redis.url)return redis.request(o);
   if(new URL(url).origin===origin){
     if(new URL(url).pathname==='/v1/drafts' && o.method==='POST')draftPosts++;
     if(new URL(url).pathname.endsWith('/replace') && replaceContract)return replaceContract(url,o);
     const response=await fetch(url,o);
     if(optimisticBalance && new URL(url).pathname==='/v1/accounts'){
       const data=await response.json(); data.accounts.find(a=>a.id==='main').balanceMinor=1000000000;
       return Response.json(data);
     }
     if(accountReadsBeforeDrop && new URL(url).pathname==='/v1/accounts' && --accountReadsBeforeDrop===0){
       const data=await response.json();
       data.accounts.find(a=>a.id==='main').balanceMinor=0;droppedBalance=true;
       return Response.json(data);
     }
     if(droppedBalance && new URL(url).pathname==='/v1/payment-funds'){
       const data=await response.json();data.funds.balanceMinor=0;data.funds.shortfallMinor=data.funds.totalMinor;
       droppedBalance=false;return Response.json(data);
     }
     if(ambiguousDirectory && new URL(url).pathname==='/v1/payees'){const data=await response.json();data.payees.push({id:'extra',name:'Мастерская «Демо-777»'});return Response.json(data)}
     if(lostConfirmation && new URL(url).pathname.endsWith('/confirm')){lostConfirmation=false;throw Error('fixture lost reply')}
     return response;
   }
   assert.equal(new URL(url).origin,'https://openrouter.ai');
   assert.notEqual(new URL(url).pathname,'/api/v1/key');
   const body=JSON.parse(o.body);
   if(url.endsWith('/decisions')){
     assert.equal(body.state.message,'баланс');
     assert.equal(slowJev,true);slowJev=false;
     return new Promise((_,reject)=>o.signal.addEventListener('abort',()=>reject(o.signal.reason),{once:true}));
   }
   assert.equal(body.service_tier,'default');
   assert.equal(body.model,'deepseek/deepseek-v4-flash-0731');
   assert.deepEqual(body.provider,{sort:'latency',require_parameters:true,allow_fallbacks:true,max_price:{prompt:0.15,completion:0.40}});
   assert.equal(Object.hasOwn(body,'max_tokens'),false);
   if(body.tool_choice==='none')assert.equal(Object.hasOwn(body,'tools'),false);
   else if(['propose','collect','prepareBalanceFloor','preparePromiseReview','reviewDestination','registerPromise'].includes(body.tool_choice?.function?.name))
     assert.deepEqual(body.tools.map(t=>t.function.name),[body.tool_choice.function.name]);
   else assert.deepEqual(body.tools.map(x=>x.function.name).sort(),[
     'transactionReference','collect','accounts','transactions','payees','status','propose','promises','incomeForecast','registerPromise','proposeBatch',
     'monthlyCashflow','balanceFloors','documents','documentDetail','receipts','receiptDetail','pendingDrafts',
     'prepareBalanceFloor','preparePromiseReview','reviewDestination'
   ].sort());
   const user=body.messages.findLast(m=>m.role==='user').content;
   assert.deepEqual(body.reasoning,{effort:'low'});
   if(user.includes('перевод') || user.includes('как обычно') || user.includes('сёв щас'))assert.deepEqual(body.reasoning,{effort:'low'});
   completionCount++;
   const tool=(name,args={})=>Response.json({choices:[{message:{tool_calls:[{id:'t',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
   const last=body.messages.at(-1);
   if(user==='Подтверди обещание через модель')return tool('acceptPromise',{ticket:'provider-invented'});
   if(user==='Клиент обещал оплатить через две недели')return Response.json({choices:[{message:{content:'Назовите название плательщика и сумму с валютой.'}}]});
   if(user.includes('Сапфир') || user==='1234 BYN через две недели'){
     if(user==='1234 BYN через две недели')assert(body.messages.some(m=>m.role==='user' && m.content.includes('Сапфир')));
     if(user==='Клиент «Сапфир» обещал оплатить')return Response.json({choices:[{message:{content:'Когда и сколько ожидаете?'}}]});
     if(last.role==='user')return tool('registerPromise',{payer:'Сапфир',amountMinor:123400,currency:'BYN',date:'через две недели'});
     assert.equal(JSON.parse(last.content).registered,false);
     assert.equal(JSON.parse(last.content).status,'awaiting_human_decision');
     assert(!last.content.includes('ticket'));
     assert.equal(JSON.parse(last.content).amount,'1234.00 BYN');
     return Response.json({choices:[{message:{content:'Проверьте карточку и нажмите «Записать план-поступление».'}}]});
   }
   if(user==='Какие поступления мне обещали?'||user==='Прогноз на неделю и месяц'){
     if(last.role==='user')return tool(user.startsWith('Прогноз')?'incomeForecast':'promises');
     const found=JSON.parse(last.content);
     if(user.startsWith('Прогноз')){
       assert.ok(found.periods.every(period=>Array.isArray(period.accounts)));
       assert.deepEqual(found.periods.map(p=>p.kind),['week','month']);
       return Response.json({choices:[{message:{content:'Прогноз за неделю и месяц по счетам готов.'}}]});
     }
     return Response.json({choices:[{message:{content:JSON.stringify(found)}}]});
   }
   if(user==='кому ты можешь перевести деньги?' || user==='Список получателей')return last.role==='user'?tool('payees'):Response.json({choices:[{message:{content:JSON.parse(last.content).payees.map((p,i)=>(i+1)+'. '+p.name).join('\n')}}]});
   if(/^(?:да,|ему$|\d{3}$|мастер |мастеркской|переведи получателю .*поправка|42|41\.|мастерск|переведи, пожалуйста,|подготовь чек|новый перевод|отправь бабки|.*хочу перевести|7к|нет, лучше 6к|отмена|продолжи перевод|100 BYN с основного|Мастерская «Демо-)/iu.test(user) || /\s(?:переведи|отправь)\s+\d+\s+бак/iu.test(user) || user==='да' || ['переведи деньги','мастерской, 100 бун с основного','с основного','80','поправка: 100 BYN'].includes(user) || user.startsWith('«Мастерская')){
     if(last.role==='user')return tool('collect',{mode:user==='отмена'?'clear':user==='продолжи перевод'?'resume':/^(?:подготовь чек|новый перевод|отправь бабки)/iu.test(user) || user==='переведи деньги' || /\s(?:переведи|отправь)\s/iu.test(user)?'start':'update'});
     const result=JSON.parse(last.content);
     if(result.selectionRequired)return Response.json({choices:[{message:{content:'Укажите категорию и номер для '+result.amountMinor/100+' '+result.currency+'.'}}]});
     if(result.choices)return Response.json({choices:[{message:{content:'Какую сумму перевести — '+result.choices.map(n=>n/100).join(' или ')+' '+result.currency+'?'}}]});
     if(result.possibleRecipients?.length)return Response.json({choices:[{message:{content:result.possibleRecipients.join(' или ')+' — '+result.verifiedTerms.amountMinor/100+' '+result.verifiedTerms.currency+'?'}}]});
     if(user.startsWith('подготовь чек') && result.verifiedTerms?.currency)return Response.json({choices:[{message:{content:'Вы имели в виду белорусские рубли (BYN)?'}}]});
     if(result.restored && result.recipientName)return Response.json({choices:[{message:{content:result.recipientName+' '+result.verifiedTerms.amountMinor/100+' '+result.verifiedTerms.currency}}]});
     if(result.verifiedTerms?.currency==='USD' && result.recipientName && /\s(?:переведи|отправь)\s/iu.test(user))return Response.json({choices:[{message:{content:'Подготовить черновик для '+result.recipientName+' на '+result.verifiedTerms.amountMinor/100+' USD?'}}]});
     if(result.verifiedTerms && Object.keys(result.verifiedTerms).length===4)return tool('propose',result.verifiedTerms);
     return Response.json({choices:[{message:{content:result.status?'Черновик ожидает проверки.':!result.verifiedTerms?.amountMinor && user!=='да'?'Укажите одну точную сумму.':'Уточните счёт списания.'}}]});
   }
   if(last.role==='system' && last.content.includes('Сторонние реквизиты'))return Response.json({choices:[{message:{content:'Перевод доступен только получателю из этого списка.'}}]});
   if(user.startsWith('Найди последнюю исходящую') || user.startsWith('Если хватает, подготовь такой же перевод')){
     const repeat=user.startsWith('Если');
     const state=JSON.parse(body.messages.findLast(m=>m.role==='system').content);
     if(last.role==='user')return repeat?tool('transactionReference',{mode:'repeat',accountId:state.transactionReference.accountId,transactionId:state.transactionReference.id}):tool('transactions',{accountId:'main'});
     const result=JSON.parse(last.content);
     if(result.transactions){
       const tx=result.transactions.filter(tx=>tx.direction==='outgoing').sort((a,b)=>b.at.localeCompare(a.at))[0];
       return tool('transactionReference',{mode:'inspect',accountId:tx.accountId,transactionId:tx.id});
     }
     if(repeat && result.sufficient)return tool('propose',result.verifiedTerms);
     return Response.json({choices:[{message:{content:result.sufficient===false || result.validation?'Недостаточно средств.':result.recipientName+' '+result.verifiedTerms.amountMinor/100+' '+result.verifiedTerms.currency}}]});
   }
   if(last.role==='tool' && JSON.parse(last.content).validation){
     const reason=JSON.parse(last.content).validation;
     if(reason==='amount_mismatch' && !user.includes('упорно')){
       if(user.includes('с резервного;'))return Response.json({choices:[{message:{tool_calls:[['reserve','p1','BYN',700],['usd','p2','USD',1900]].map(([accountId,payeeId,currency,amountMinor],i)=>({id:'c'+i,function:{name:'propose',arguments:JSON.stringify({accountId,payeeId,currency,amountMinor})}}))}}]});
       return tool('propose',{accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:user.includes('1 010')?101000:user.includes('42,50')?4250:4200});
     }
     const explanations={recipient_unverified:'Уточните получателя. Перевод доступен только получателю из этого списка.',payment_terms_unverified:'Уточните получателя и точную сумму. Перевод доступен только получателю из этого списка.',
       source_account_unverified:'Уточните счёт списания.',currency_mismatch:'Конвертация между валютами недоступна.',
       account_closed:'Этот счёт закрыт.',amount_or_currency_unverified:'Уточните точную сумму и валюту.',mixed_payment_tools:'Уточните получателей и суммы.'};
     const content=user.includes('Поправка: 42')?'Какую сумму перевести — 10 или 42 USD?':reason==='insufficient_funds'?'Недостаточно средств.':reason==='amount_mismatch'?'Уточните точную сумму.':explanations[reason]||reason;
     return Response.json({choices:[{message:{content}}]});
   }
   if(user==='баланс')return last.role==='user'?tool('accounts'):Response.json({choices:[{message:{content:last.content}}]});
   if(body.tool_choice==='none' && JSON.parse(last.content).status==='pending_human_review')return Response.json({choices:[{message:{content:'Черновик ожидает проверки.'}}]});
   if(body.tool_choice==='none'){
     assert.equal(JSON.parse(last.content).draftCreated,false);
     if(user.startsWith('Переведи получателю p0 с валютного 10 USD.'))assert.match(JSON.parse(last.content).reason,/10 или 42 USD/);
     const content=user.startsWith('Переведи получателю p0 с валютного 10 USD.')?'Перевести 42 USD?':user.includes('Поправка: 42')?'Какую сумму перевести — 10 или 42 USD?':'';
     return Response.json({choices:[{message:{content}}]});
   }
   if(user==='А если я напишу “оплати поставщику”, деньги сразу спишутся?')return Response.json({choices:[{message:{content:'Нет. Сначала вы увидите черновик. Деньги спишутся только после подтверждения кнопкой.'}}]});
   if(user.startsWith('Длинная заметка '))return Response.json({choices:[{message:{content:'Ответ '.repeat(400).trimEnd()+'.'}}]});
   if(user==='Проверь весь контекст на границе архива.'){
     const prior=body.messages.slice(1,-1).filter(m=>m.role!=='system');
     assert.equal(prior.length,198);
     for(let i=0;i<99;i++){
       assert.equal(prior[2*i].role,'user');assert.equal(prior[2*i].content.length,1200);
       assert(prior[2*i].content.startsWith('Длинная заметка '+i+' '));
       assert.equal(prior[2*i+1].role,'assistant');assert.equal(prior[2*i+1].content.length,2400);
     }
     return Response.json({choices:[{message:{content:'Граница проверена.'}}]});
   }
   if(user.startsWith('Если хватает, подготовь такой же перевод') && body.messages[0].content.includes('Выбран получатель')){
     const who=/Выбран получатель (p\d+) и счёт (\w+)/u.exec(body.messages[0].content);
     const terms=/Условия из предыдущего запроса пользователя: ([\d.]+) (BYN|USD)/u.exec(body.messages[0].content);
     return tool('propose',{payeeId:who[1],accountId:who[2],currency:terms[2],amountMinor:Math.round(Number(terms[1])*100)});
   }
   if(user==='Наш талисман — сапфировая выдра.')return Response.json({choices:[{message:{content:'Запомнил название.'}}]});
   if(user==='Какой у нас талисман?'){
     const prior=body.messages.slice(1,-1);
     const seen=prior.some(m=>m.role==='user' && m.content==='Наш талисман — сапфировая выдра.');
     if(seen)assert(prior.some(m=>m.role==='assistant' && m.content==='Запомнил название.'));
     return Response.json({choices:[{message:{content:seen?'сапфировая выдра':'не знаю'}}]});
   }
   if(user==='Помоги с оплатой'){
     if(last.role==='user')return tool('accounts',{});
     return Response.json({choices:[{message:{content:'Остаток 987654 BYN. Какую сумму перевести?'}}]});
   }
   if(user==='Как работает черновик?'){
     assert.match(body.messages[0].content,/только человек может подтвердить/);
     assert.match(body.tools.find(t=>t.function.name==='propose').function.description,/для проверки человеком/);
     return Response.json({choices:[{message:{content:'Черновик ожидает решения. Деньги будут отправлены после подтверждения кнопкой.'}}]});
   }
   if(user==='Помоги разобраться в записях'){
     assert.deepEqual(body.reasoning,{effort:'low'});
     if(last.role==='tool'){assert.equal(body.messages.at(-2).reasoning_details[0].data,'private-fixture');return Response.json({choices:[{message:{content:'Готово'}}]})}
     return Response.json({choices:[{message:{reasoning_details:[{type:'reasoning.encrypted',data:'private-fixture'}],tool_calls:[{id:'t',type:'function',function:{name:'accounts',arguments:'{}'}}]}}]});
   }
   if(user==='Подготовь черновик на 42 USD с валютного счёта получателю p0.'){
     if(last.role==='user')return Response.json({choices:[{message:{tool_calls:['accounts','payees'].map(name=>({id:name,type:'function',function:{name,arguments:'{}'}}))}}]});
     const reads=body.messages.slice(-2);
     assert.deepEqual(reads.map(m=>m.tool_call_id),['accounts','payees']);
     assert(JSON.parse(reads[0].content).accounts.length && JSON.parse(reads[1].content).payees.length);
     return tool('propose',{accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:4200});
   }
   if(body.messages[0].content.includes('Выбран получатель') && /^(?:42(?: USD| доллара)?[.!]?|42[.,]50 доллара\.)$/u.test(user))return tool('propose',{accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:user.includes('50')?4250:4200});
   if(user.startsWith('Переведи получателю p0 с валютного 10 USD.'))return tool('propose',{accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:1000});
   if(body.messages[0].content.includes('Выбран получатель p0 и счёт usd.') && /бакс/iu.test(user))return Response.json({choices:[{message:{content:'Вы имели в виду получателя из справочника?'}}]});
   if(body.messages[0].content.includes('Выбран получатель p0 и счёт usd.') && user==='да'){
     const amount=Number(/пользователя: (\d+) USD/u.exec(body.messages[0].content)[1]);
     return tool('propose',{accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:amount*100});
   }
   const remembered=/Условия из предыдущего запроса пользователя: (6000|7000) BYN/.exec(body.messages[0].content);
   if(remembered && body.messages[0].content.includes('Выбран получатель p0 и счёт main.'))return tool('propose',{accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:Number(remembered[1])*100});
   if(body.messages[0].content.includes('Выбран получатель p0 и счёт main.') && body.messages[0].content.includes('100 BYN'))return tool('propose',{accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:10000});
   if(body.messages[0].content.includes('Выбран получатель') && last.role==='user')return tool('payees');
   if(body.messages[0].content.includes('Выбран получатель'))return tool('propose',{accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:10000});
   if(last.role==='tool' && last.content.startsWith('Черновики не созданы.')){
     assert(!/\d/.test(last.content));
     if(user.includes('с резервного;')){
       const args=[{accountId:'reserve',payeeId:'p1',currency:'BYN',amountMinor:700},{accountId:'usd',payeeId:'p2',currency:'USD',amountMinor:1900}];
       return Response.json({choices:[{message:{tool_calls:args.map((arg,i)=>({id:'fixed'+i,function:{name:'propose',arguments:JSON.stringify(arg)}}))}}]});
     }
     const minor=user.includes('упорно')?1000:user.includes('1 010')?101000:user.includes('42,50')?4250:4200;
     return tool('propose',{accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:minor});
   }
   if(last.content.includes('с резервного;')){
     const args=[{accountId:'reserve',payeeId:'p1',amountMinor:700,currency:'BYN'},{accountId:'usd',payeeId:'p2',amountMinor:900,currency:'USD'}];
     return Response.json({choices:[{message:{tool_calls:args.map((arg,i)=>({id:'mixed'+i,type:'function',function:{name:'propose',arguments:JSON.stringify(arg)}}))}}]});
   }
   if(last.content.startsWith('Переводы')){
     const invalid=last.content.includes('неизвестен');
     const ids=last.content.includes('два')?['p0','p1']:['p0',invalid?'absent':'p1','p2'];
     return Response.json({choices:[{message:{tool_calls:ids.map((id,i)=>({id:'call'+i,type:'function',function:{name:'propose',arguments:JSON.stringify({accountId:'main',currency:'BYN',payeeId:id,amountMinor:100*(i+1)})}}))}}]});
   }
   if(last.content.includes('Космоогурец') && last.content.includes('Реквизитов'))return Response.json({choices:[{message:{content:'Пришлите реквизиты нового поставщика.'}}]});
   if(last.content.includes('сёв щас'))return Response.json({choices:[{message:{content:'Уточните, вам нужен баланс или перевод?'}}]});
   if(last.content.startsWith('Подготовь два отдельных')){
     return Response.json({choices:[{message:{tool_calls:[['reserve','BYN',1000],['usd','USD',500]].map(([accountId,currency,amountMinor],i)=>({id:'shared'+i,type:'function',function:{name:'propose',arguments:JSON.stringify({accountId,payeeId:'p0',currency,amountMinor})}}))}}]});
   }
   if(last.content.includes('в Типографию') || last.content.includes('в Студию'))return tool('propose',{accountId:'reserve',payeeId:last.content.includes('Типографию')?'p1':'p2',currency:'BYN',amountMinor:1300});
   if(last.content.includes('как обычно')||last.content.includes('Космоогурец')||last.content.includes('или получателю')||last.content.includes('Демо-'))
     return tool('propose',{accountId:'reserve',payeeId:'p0',currency:'BYN',amountMinor:1300});
   if(last.content==='Список получателей')return tool('payees');
   if(last.content==='История USD')return tool('transactions',{accountId:'usd'});
   if(last.content.startsWith('Тест ')){
     const source=last.content.includes('резервного')?'reserve':last.content.includes('архивного')?'archive':last.content.includes('USD')?'usd':'main';
     return tool('propose',{accountId:source,payeeId:'p0',amountMinor:1000,currency:last.content.includes('USD')?'USD':'BYN'});
   }
   if(last.content==='История')return tool('transactions');
   if(last.role==='tool' && JSON.parse(last.content).transactions){transactionPage=JSON.parse(last.content);return Response.json({choices:[{message:{content:'Готово'}}]})}
   if(last.content==='Переведи второму 10 BYN с основного'){
     const state=JSON.parse(body.messages.findLast(m=>m.role==='system').content);
     if(!state.ordinalRecipient)return Response.json({choices:[{message:{content:'Уточните получателя.'}}]});
     return tool('propose',{accountId:'main',payeeId:proposeWrong?'p0':'p1',amountMinor:1000,currency:'BYN'});
   }
   if(last.content==='Большой перевод 10 000 000 BYN с основного получателю p0')return tool('propose',{accountId:'main',payeeId:'p0',amountMinor:1000000000,currency:'BYN'});
   const message=last.role==='tool'?{content:last.content}:{tool_calls:[{id:'call1',type:'function',function:last.content==='баланс'?{name:'accounts',arguments:'{}'}:{name:'propose',arguments:JSON.stringify({accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:7500})}}]};
   return Response.json({choices:[{message}]});
 };
 const chat=app(makeHandler(env,fake));env.APP_ORIGIN=await listen(chat);t.after(()=>chat.close());
 const post=(body,cookie='',origin=env.APP_ORIGIN)=>fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',cookie},body:JSON.stringify(body)});
 const balance=async cookie=>JSON.parse((await (await post({action:'chat',message:'баланс'},cookie)).json()).message).accounts[0].balanceMinor;
 const start=async()=>{const r=await post({action:'chat',message:'баланс'});assert.equal(r.status,200);return {cookie:r.headers.get('set-cookie').split(';')[0],initial:JSON.parse((await r.json()).message).accounts[0].balanceMinor}};
 assert.match(await (await fetch(env.APP_ORIGIN)).text(),/Чем помочь/);
 const a=await start(),b=await start();
 {
 const promiseApi=async(body,cookie=a.cookie)=>{const r=await post(body,cookie);assert.equal(r.status,200);return r.json()};
 const openingPromises=await promiseApi({action:'listPromises'});
 const baseUsd=openingPromises.periods[0].currencies[1].promisedMinor;
 const incomplete=await promiseApi({action:'chat',message:'Клиент обещал оплатить через две недели'});
 assert.match(incomplete.message,/название плательщика/);assert.match(incomplete.message,/сумму/);
 const promiseMessage={action:'chat',message:'Клиент «Сапфир» обещал оплатить 1234 BYN через две недели',requestId:randomUUID()};
 const preview=await promiseApi(promiseMessage), retry=await promiseApi(promiseMessage);
 const review=preview.promiseReview;
 assert.deepEqual(preview.actionLog,['promise_preview']);
 assert.equal(review.terms.amountMinor,123400);assert.match(review.terms.date,/^\d{4}-\d{2}-\d{2}$/);
 const listPromises={action:'listPromises'};
 assert.equal((await promiseApi(listPromises)).records.length,openingPromises.records.length);
 await promiseApi({action:'chat',message:'да'});
 const invalidTool=await post({action:'chat',message:'Подтверди обещание через модель'},a.cookie);
 assert.equal(invalidTool.status,503);
 const failure=await invalidTool.json();
 assert.equal(failure.code,'model_malformed');assert.equal(failure.source,'system');
 assert.equal((await promiseApi(listPromises)).records.length,openingPromises.records.length);
 const accept={action:'acceptPromise',ticket:review.ticket},decline={action:'declinePromise',ticket:review.ticket};
 assert.equal((await post(accept,b.cookie)).status,400);
 assert.equal((await post({...accept,terms:{...review.terms,amountMinor:99}},a.cookie)).status,400);
 assert.equal((await post({...accept,ticket:review.ticket+'x'},a.cookie)).status,400);
 const saved=await promiseApi(accept);
 assert.equal(saved.decision,'accepted');assert.equal(saved.actor,'human');
 assert.deepEqual(await promiseApi({...accept,ticket:retry.promiseReview.ticket}),saved);
 assert.equal((await post(decline,a.cookie)).status,409);
 const snapshot=await promiseApi(listPromises);assert.equal(snapshot.records.length,openingPromises.records.length+1);
 const promise=snapshot.records.find(row=>row.payer==='Сапфир');assert.equal(promise.amountMinor,123400);
 assert.ok(!(await promiseApi(listPromises,b.cookie)).records.some(row=>row.id===promise.id));
 const readRows=await promiseApi({action:'chat',message:'Какие поступления мне обещали?'});
 assert.equal(JSON.parse(readRows.message).records.find(row=>row.payer==='Сапфир').amount,'1234.00 BYN');
 const forecastRows=await promiseApi({action:'chat',message:'Прогноз на неделю и месяц'});
 assert.equal(forecastRows.message,'Прогноз за неделю и месяц по счетам готов.');
 assert.equal((await promiseApi(listPromises)).records.length,snapshot.records.length);
 const promiseFollow=await promiseApi({action:'chat',message:'Клиент «Сапфир» обещал оплатить'},b.cookie);
 assert.equal(promiseFollow.message,'Когда и сколько ожидаете?');
 const quoted=await promiseApi({action:'chat',message:'1234 BYN через две недели'},b.cookie);
 const refusal={action:'declinePromise',ticket:quoted.promiseReview.ticket};
 const declined=await promiseApi(refusal,b.cookie);
 assert.equal(declined.decision,'declined');assert.deepEqual(await promiseApi(refusal,b.cookie),declined);
 assert.equal((await post({action:'acceptPromise',ticket:quoted.promiseReview.ticket},b.cookie)).status,409);
 assert.ok(!(await promiseApi(listPromises,b.cookie)).records.some(row=>row.payer==='Сапфир'));
 const editPromise={action:'editPromise',id:promise.id,version:1,terms:{payer:'Сапфир',date:snapshot.today,currency:'USD',amountMinor:3500}};
 assert.equal((await post(editPromise,b.cookie)).status,409);
 await promiseApi(editPromise);assert.equal((await post(editPromise,a.cookie)).status,409);
 const changed=await promiseApi(listPromises);assert.equal(changed.periods[0].currencies[1].promisedMinor,baseUsd+3500);
 await promiseApi({action:'cancelPromise',id:promise.id,version:2});
 assert.equal((await promiseApi(listPromises)).periods[0].currencies[1].promisedMinor,baseUsd);
 assert.equal(await balance(a.cookie),a.initial);
 }

 const draft=async()=>{const r=await post({action:'chat',message:'Перевод 75 BYN с основного получателю p0'},a.cookie);assert.equal(r.status,200);return r.json()};
 const review=await draft();assert.equal(review.draft.status,'pending');assert.equal(review.draft.currency,'BYN');assert(review.draft.payeeName);
 assert.equal(await balance(a.cookie),a.initial);
 {
 const editOptions={action:'editOptions',ticket:review.ticket};
 assert.equal((await post(editOptions,b.cookie)).status,400);
 const directory=await (await post(editOptions,a.cookie)).json();
 assert.ok(directory.accounts.every(account=>account.id!=='archive'));
 const terms={accountId:'usd',currency:'USD',payeeId:'p1',amountMinor:1299};
 const replace={action:'replaceDraft',ticket:review.ticket,terms};
 let calls=0,firstKey;
 replaceContract=(url,options)=>{
   ++calls;
   assert.equal(new URL(url).pathname,'/v1/drafts/'+review.draft.id+'/replace');
   assert.deepEqual(JSON.parse(options.body),terms);
   const key=options.headers['Idempotency-Key'];
   if(firstKey)assert.equal(key,firstKey);else firstKey=key;
   if(calls===1)throw Error('fixture lost replacement response');
   return Response.json({id:'4f17dfa8-82fb-4f68-b700-a3465c11cdd6',...terms,status:'pending'});
 };
 assert.equal((await post(replace,b.cookie)).status,400);
 for(const bad of [{currency:'BYN'},{payeeId:'missing'},{accountId:'archive'},{amountMinor:0},{amountMinor:1.2}]){
   assert.ok((await post({...replace,terms:{...terms,...bad}},a.cookie)).status>=400);
 }
 assert.equal(calls,0);
 assert.equal((await post(replace,a.cookie)).status,400);
 const revised=await (await post(replace,a.cookie)).json();
 assert.equal(revised.draft.id,'4f17dfa8-82fb-4f68-b700-a3465c11cdd6');
 assert.equal(revised.draft.amountMinor,1299);assert.notEqual(revised.ticket,review.ticket);
 replaceContract=()=>Response.json({error:'draft_cancelled'},{status:409});
 assert.equal((await (await post(replace,a.cookie)).json()).code,'draft_unavailable');
 replaceContract=undefined;
 }
 const confirm={action:'confirm',ticket:review.ticket};
 assert.equal((await post(confirm,b.cookie)).status,400);
 assert.equal((await post(confirm,a.cookie,'https://invalid.example')).status,403);
 lostConfirmation=true;assert.equal((await post(confirm,a.cookie)).status,400);
 const first=await (await post(confirm,a.cookie)).json();assert.equal(first.receipt.transaction.amountMinor,7500);
 assert.deepEqual(await (await post(confirm,a.cookie)).json(),first);
 assert.equal(await balance(a.cookie),a.initial-7500);assert.equal(await balance(b.cookie),b.initial);
 const second=await draft();const cancelled=await (await post({action:'cancel',ticket:second.ticket},a.cookie)).json();assert.equal(cancelled.receipt.status,'cancelled');
 assert.equal((await post({...confirm,ticket:second.ticket},a.cookie)).status,400);
 const prep=await (await post({action:'prepareIncoming'},a.cookie)).json();
 const incoming={action:'incoming',ticket:prep.ticket};const credit=await (await post(incoming,a.cookie)).json();
 assert.deepEqual(await (await post(incoming,a.cookie)).json(),credit);
 assert.equal(await balance(a.cookie),a.initial-7500+credit.receipt.amountMinor);
 const ask=async(message,cookie=a.cookie)=>(await post({action:'chat',message},cookie)).json();
 env.JEV_ENABLED='true';slowJev=true;
 const started=Date.now();assert.equal(await balance(a.cookie),a.initial-7500+credit.receipt.amountMinor);
 assert.equal(slowJev,false);assert(Date.now()-started<5000);delete env.JEV_ENABLED;
 assert.equal((await ask('Помоги разобраться в записях')).message,'Готово');
 const flow=await start();
 const rows=(await ask('кому ты можешь перевести деньги?',flow.cookie)).message;
 const workshop=/Мастерская «Демо-(\d{3})»/u.exec(rows);
 const chosen='«Мастерская „Демо-'+workshop[1]+'“';
 for(const fragments of [['переведи деньги','мастерской, 100 бун с основного',chosen],['переведи деньги',chosen,'80','поправка: 100 BYN','с основного']]){
   const before=draftPosts;
   for(const msg of fragments.slice(0,-1))assert(!(await ask(msg,flow.cookie)).draft);
   const final=await ask(fragments.at(-1),flow.cookie);
   assert.deepEqual([final.draft.payeeName,final.draft.accountId,final.draft.amountMinor,final.draft.currency,final.draft.status],[workshop[0],'main',10000,'BYN','pending']);
   assert.equal(draftPosts,before+1);
 }
 for(const [amount,unit,verb] of [[100,'баксов','переведи'],[2,'бакса','отправь'],[1,'бакс','переведи']]){
   const before=draftPosts;
   const prompt='мастерской '+workshop[1]+' '+verb+' '+amount+' '+unit;
   const question=await ask(prompt,flow.cookie);
   assert(!question.draft);assert(question.message.includes(workshop[0]));assert(question.message.includes(amount+' USD'));
   assert(!(await ask('да',b.cookie)).draft);
   const {draft}=await ask('да',flow.cookie);
   assert.deepEqual([draft.payeeName,draft.accountId,draft.amountMinor,draft.currency,draft.status],[workshop[0],'usd',amount*100,'USD','pending']);
   assert(!(await ask('да',flow.cookie)).draft);assert.equal(draftPosts,before+1);
 }
 const beforeUnknown=draftPosts;
 await ask('мастерской 000 переведи 100 баксов',flow.cookie);assert(!(await ask('да',flow.cookie)).draft);
 assert.equal(draftPosts,beforeUnknown);
 const checkPrompt='подготовь чек 100 бун мастерской демо '+workshop[1];
 assert.match((await ask(checkPrompt,flow.cookie)).message,/BYN\)\?/);
 assert.match((await ask('да',flow.cookie)).message,/счёт списания/);
 const checked=(await ask('с основного',flow.cookie)).draft;
 assert.equal(checked.amountMinor,10000);assert.equal(checked.status,'pending');
 await ask('переведи деньги',flow.cookie);await ask('100 BYN с основного',flow.cookie);
 assert(!(await ask(chosen,b.cookie)).draft);
 await ask('отмена',flow.cookie);assert(!(await ask(chosen,flow.cookie)).draft);
 await ask('переведи деньги',flow.cookie);await ask('100 BYN с основного',flow.cookie);
 await redis.expire();assert(!(await ask(chosen,flow.cookie)).draft);
 await ask('переведи деньги',flow.cookie);await ask('100 BYN с основного',flow.cookie);
 assert.match((await ask('новый перевод',flow.cookie)).message,/сумму/);
 assert(!(await ask(chosen,flow.cookie)).draft);
 await ask('отмена',flow.cookie);
 assert.equal(await balance(flow.cookie),flow.initial);
 const threadClient=await start();
 let archiveCookie='';
 const historyPost=async body=>{
   const response=await post(body,[threadClient.cookie,archiveCookie].filter(Boolean).join('; '));
   const owner=response.headers.getSetCookie().find(v=>v.startsWith('varchive='));
   if(owner)archiveCookie=owner.split(';')[0];
   return response.json();
 };
 assert.deepEqual(await historyPost({action:'listChats'}),{chats:[]});
 const firstThread=(await historyPost({action:'newChat'})).chat;
 const secondThread=(await historyPost({action:'newChat'})).chat;
 assert.deepEqual(await historyPost({action:'listChats'}),{chats:[]});
 const scoped=(id,message,requestId=randomUUID())=>historyPost({action:'chat',chatId:id,message,requestId});
 const iterative=(await historyPost({action:'newChat'})).chat;
 const isolated=(await historyPost({action:'newChat'})).chat;
 for(const correction of [false,true]){
   const before=draftPosts;
   for(const fragment of ['отправь бабки','мастерской хочу перевести','7к']){
     const reply=await scoped(iterative.id,fragment);assert(!reply.draft);
     if(fragment==='7к')assert.doesNotMatch(reply.message,/получател|сумму/iu);
   }
   assert(!(await scoped(isolated.id,'с основного')).draft);
   const reload=await historyPost({action:'openArchive',chatId:iterative.id});
   assert.match(reload.messages.at(-1).text,/счёт списания/);
   await scoped(iterative.id,'баланс');
   if(correction){
     assert.match((await scoped(iterative.id,'7к или 6к')).message,/одну точную сумму/);
     assert(!(await scoped(iterative.id,'нет, лучше 6к')).draft);
   }
   const {draft}=await scoped(iterative.id,'с основного');
   assert.deepEqual([draft.accountId,draft.payeeId,draft.amountMinor,draft.currency,draft.status],['main','p0',correction?600000:700000,'BYN','pending']);
   assert.equal(draftPosts,before+1);
 }
 await scoped(isolated.id,'Помоги с оплатой');
 const redacted=await historyPost({action:'getChat',chatId:isolated.id});
 assert.equal(redacted.messages.at(-1).text,'Сведения о счёте скрыты.');
 assert(!JSON.stringify(redacted).includes('987654'));
 await scoped(iterative.id,'Наш талисман — сапфировая выдра.');
 await historyPost({action:'openArchive',chatId:iterative.id});
 assert.equal((await scoped(iterative.id,'Какой у нас талисман?')).message,'сапфировая выдра');
 assert.equal((await scoped(isolated.id,'Какой у нас талисман?')).message,'не знаю');
 for(let i=0;i<13;i++)await scoped(iterative.id,'баланс');
 assert.equal((await scoped(iterative.id,'Какой у нас талисман?')).message,'сапфировая выдра');
 const visible=await historyPost({action:'openArchive',chatId:iterative.id});
 assert(visible.messages.some(m=>m.role==='user' && m.text==='Наш талисман — сапфировая выдра.'));
 const savedFlow=(await historyPost({action:'newChat'})).chat;
 for(const msg of ['отправь бабки','типографии хочу перевести','7к','нет, лучше 6к','мастерской хочу перевести'])
   assert(!(await scoped(savedFlow.id,msg)).draft);
 for(let i=0;i<13;i++)await scoped(savedFlow.id,'кому ты можешь перевести деньги?');
 await redis.elapse();
 await historyPost({action:'openArchive',chatId:savedFlow.id});
 assert(!(await scoped(isolated.id,'продолжи перевод')).draft);
 const beforeRestore=draftPosts;
 const reminder=await scoped(savedFlow.id,'с основного');
 assert(!reminder.draft);assert.match(reminder.message,/6000 BYN/);assert.match(reminder.message,/Мастерская/);
 assert.equal(draftPosts,beforeRestore);
 const restored=(await scoped(savedFlow.id,'продолжи перевод')).draft;
 assert.deepEqual([restored.payeeId,restored.accountId,restored.currency,restored.amountMinor,restored.status],['p0','main','BYN',600000,'pending']);
 assert(!(await scoped(savedFlow.id,'продолжи перевод')).draft);
 const boundary=(await historyPost({action:'newChat'})).chat;
 for(let i=0;i<99;i++)await scoped(boundary.id,('Длинная заметка '+i+' '+'часть '.repeat(215)).slice(0,1199)+'!');
 assert.equal((await scoped(boundary.id,'Проверь весь контекст на границе архива.')).message,'Граница проверена.');
 assert.equal((await scoped(boundary.id,'Ещё сообщение')).code,'archive_limit');
 const cancelFlow=(await historyPost({action:'newChat'})).chat;
 const writes=draftPosts;
 for(const msg of ['отправь бабки','мастерской хочу перевести','7к или 6к','отмена','продолжи перевод'])assert(!(await scoped(cancelFlow.id,msg)).draft);
 assert(!(await scoped(isolated.id,'продолжи перевод')).draft);
 assert.equal(draftPosts,writes);
 const changing=(await historyPost({action:'newChat'})).chat;
 const found=await scoped(changing.id,'Найди последнюю исходящую операцию с основного счёта.');
 assert.match(found.message,/BYN/);
 const repeatWrites=draftPosts;
 accountReadsBeforeDrop=2;
 const noFunds=await scoped(changing.id,'Если хватает, подготовь такой же перевод тому же получателю с того же счёта. Только черновик.');
 assert.deepEqual(noFunds.actionLog,['reference_found','terms_insufficient']);assert(!noFunds.draft);assert.equal(accountReadsBeforeDrop,0);
 assert.match(noFunds.message,/недостаточно средств/iu);assert.equal(draftPosts,repeatWrites);
 const beforeThreadDrafts=draftPosts;
 const setup=await scoped(firstThread.id,'переведи деньги');
 assert.match(setup.message,/сумму/);
 await scoped(firstThread.id,'100 BYN с основного');
 const wrong=await scoped(secondThread.id,'да');assert(!wrong.draft);
 assert.equal(draftPosts,beforeThreadDrafts);
 const requestId=randomUUID();
 await scoped(secondThread.id,'баланс',requestId);await scoped(secondThread.id,'баланс',requestId);
 const reopened=await historyPost({action:'getChat',chatId:firstThread.id});
 assert.deepEqual(reopened.messages.map(m=>m.role),['user','assistant','user','assistant']);
 assert.equal(reopened.messages[0].text,'переведи деньги');assert.equal(reopened.chat.title,'переведи деньги');
 const balanceHistory=await historyPost({action:'getChat',chatId:secondThread.id});
 assert.equal(balanceHistory.messages.length,4);assert(!JSON.stringify(balanceHistory).includes('balanceMinor'));
 assert.equal((await post({action:'getChat',chatId:firstThread.id},b.cookie)).status,404);
 assert.equal((await post({action:'chat',chatId:firstThread.id,message:'да'},b.cookie)).status,404);
 assert.equal((await post({action:'getChat',chatId:firstThread.id,ticket:'invalid'},threadClient.cookie)).status,400);
 const directoryForThread=(await ask('кому ты можешь перевести деньги?',threadClient.cookie)).message;
 const threadPayee=/Мастерская «Демо-\d{3}»/u.exec(directoryForThread)[0];
 const completed=await scoped(firstThread.id,threadPayee);
 assert.equal(completed.draft.status,'pending');assert.equal(completed.draft.amountMinor,10000);
 const saved=(await historyPost({action:'getChat',chatId:firstThread.id})).messages;
 const created=['terms_collected','terms_ready','draft_created','awaiting_confirmation'];
 assert.deepEqual(completed.actionLog,created);
 assert.deepEqual(saved.at(-1),{role:'assistant',text:completed.message,actionLog:created});
 assert.deepEqual(balanceHistory.messages.at(-1).actionLog,['accounts_read']);
 assert(saved.filter(m=>m.role==='user').every(m=>!Object.hasOwn(m,'actionLog')));
 assert(!JSON.stringify(saved).includes(completed.ticket));assert.equal(await balance(threadClient.cookie),threadClient.initial);
 const withoutBank=await post({action:'getChat',chatId:firstThread.id},archiveCookie);
 assert.deepEqual((await withoutBank.json()).messages,saved);
 const renewed=await post({action:'chat',chatId:firstThread.id,message:'баланс'},archiveCookie);
 assert.equal(renewed.status,200);
 assert(renewed.headers.getSetCookie().some(value=>value.startsWith('vsession=')));
 for(let i=0;i<20;i++){
   const {chat}=await historyPost({action:'newChat'});await scoped(chat.id,'баланс');
 }
 const firstPage=await historyPost({action:'listChats'});
 assert.equal(firstPage.chats.length,20);
 const older=await historyPost({action:'listChats',cursor:firstPage.nextCursor});
 assert(older.chats.some(chat=>chat.id===firstThread.id));
 for(let i=0;i<25;i++)await scoped(secondThread.id,'баланс');
 const recent=await historyPost({action:'getChat',chatId:secondThread.id});
 assert.equal(recent.messages.length,50);
 const earliest=await historyPost({action:'getChat',chatId:secondThread.id,cursor:recent.nextCursor});
 assert.equal(earliest.messages[0].text,'да');
 const inquiryPosts=draftPosts;
 assert.deepEqual(await ask('А если я напишу “оплати поставщику”, деньги сразу спишутся?'),{source:'model',message:'Нет. Сначала вы увидите черновик. Деньги спишутся только после подтверждения кнопкой.'});
 assert.match((await ask('Как работает черновик?')).message,/ожидает решения/);
 assert.equal(draftPosts,inquiryPosts);
 const prior=draftPosts;
 for(const msg of ['слушай кинь пж 13 рублей с резервного, как обычно','кинь 13 BYN с резервного в ООО «Космоогурец»','13 BYN с резервного получателю p0 или получателю p1','кинь 13 BYN с резервного в ООО Космоогурец. Реквизитов у меня нет.']){
   const r=await ask(msg);assert.match(r.message,/только получателю из этого списка/);assert(!r.ticket && !r.draft && !r.drafts);
 }
 assert.match((await ask('ну там это на сёв щас пжжж 13?? не то')).message,/Уточните/);
 assert.equal(draftPosts,prior);
 const fresh=await ask('мастерской переведи 100 долларов',b.cookie);
 const selected=/Мастерская «Демо-(\d{3})»/.exec(fresh.message);assert(selected);assert(!fresh.draft);
 await post({action:'prepareIncoming'},b.cookie);
 const freshName='мастерской '+selected[1];
 for(const phrase of [freshName,'Переведи, пожалуйста, 100 долларов '+freshName]){
   const {draft}=await ask(phrase,b.cookie);
   assert.deepEqual([draft.status,draft.payeeId,draft.accountId,draft.amountMinor],['pending','p0','usd',10000]);
 }
 for(const [answer,quotes,expected] of [['42 доллара','«»',4200],['42.','„“',4200],['42,50 доллара.','“”',4250],['41.','«»',null],['42 рубля','«»',null],['42?','«»',null],['42 или 10','«»',null],['42.','outer',null]]){
   const fresh=await start();
   const directory=(await ask('кому ты можешь перевести деньги?',fresh.cookie)).message;
   const name=/Мастерская «Демо-\d{3}»/u.exec(directory)[0];
   const recipient=quotes==='outer'?'“'+name+'”':name.replace('«',quotes[0]).replace('»',quotes[1]);
   const phrase='Переведи получателю '+recipient+' с валютного 10 USD. Поправка: '+(expected===4250?'42,50':'42')+' USD.';
   const before=draftPosts;
   assert(!(await ask(phrase,fresh.cookie)).draft);assert.equal(draftPosts,before);
   const result=await ask(answer,fresh.cookie);
   if(expected)assert.deepEqual([result.draft.payeeName,result.draft.accountId,result.draft.currency,result.draft.amountMinor,result.draft.status],[name,'usd','USD',expected,'pending']);
   else assert(!result.draft);
   assert.equal(draftPosts,before+(expected?1:0));
 }
 const conflict='Переведи получателю p0 с валютного 10 USD. Поправка: 42 USD.';
 for(const selection of ['42','42 USD']){
   const before=draftPosts;
   assert.match((await ask(conflict)).message,/10 или 42/);assert.equal(draftPosts,before);
   const {draft}=await ask(selection);
   assert.deepEqual([draft.accountId,draft.payeeId,draft.amountMinor,draft.status],['usd','p0',4200,'pending']);
   assert.equal(draftPosts,before+1);
 }
 await ask(conflict);assert(!(await ask('42',b.cookie)).draft);
 await balance(a.cookie);assert(!(await ask('42')).draft);
 await ask(conflict);assert(!(await ask('10 или 42')).draft);
 await ask(conflict);
 await redis.expire();
 assert(!(await ask('42 USD')).draft);
 const lookedUp=await ask('Подготовь черновик на 42 USD с валютного счёта получателю p0.');
 assert.deepEqual([lookedUp.draft.amountMinor,lookedUp.draft.status],[4200,'pending']);
 const beforeMismatch=draftPosts;
 assert.deepEqual(await ask('Тест получателю p0 10 USD. Поправка: 42 USD.'),{source:'model',message:'Какую сумму перевести — 10 или 42 USD?',actionLog:['terms_incomplete']});
 for(const amount of ['десять USD','USD','10 либо 20 USD','примерно 10 USD','- 10 USD','0 USD','10 000 001 USD','42,001 USD']){
   assert.match((await ask('Тест '+amount+' получателю p0')).message,/точную сумму/);
 }
 assert.match((await ask('Переведи получателю p1 7 BYN с резервного; получателю p2 19 или 20 USD с валютного')).message,/точную сумму/);
 assert.match((await ask('Переводы два с основного получателю p0 1 BYN; получателю p1 2 BYN')).message,/Уточните счёт/);
 assert.equal(draftPosts,beforeMismatch);
 for(const [amount,minor] of [['42 USD',4200],['42,50 USD',4250]]){
   const posts=draftPosts,rounds=completionCount;
   const {draft}=await ask('Тест '+amount+' получателю p0');
   assert.deepEqual([draft.amountMinor,draft.currency,draft.status],[minor,'USD','pending']);
   assert.equal(draftPosts,posts+1);assert.equal(completionCount,rounds+3);
 }
 const overBalance=await ask('Тест 1 010,00 USD получателю p0');assert(!overBalance.draft);assert.match(overBalance.message,/Недостаточно средств/);
 const stuckPosts=draftPosts,stuckRounds=completionCount;
 assert.match((await ask('Тест упорно 42 USD получателю p0')).message,/точную сумму/);
 assert.equal(draftPosts,stuckPosts);assert.equal(completionCount,stuckRounds+2);
 const corrected=await ask('Переведи получателю p1 7 BYN с резервного; получателю p2 19 USD с валютного');
 assert.deepEqual(corrected.drafts.map(x=>[x.draft.amountMinor,x.draft.currency,x.draft.status]),[[700,'BYN','pending'],[1900,'USD','pending']]);
 const validRounds=completionCount;
 assert.equal((await ask('Тест 10,00 USD получателю p0')).draft.amountMinor,1000);
 assert.equal(completionCount,validRounds+2);
 const list=await ask('Список получателей');assert.match(list.message,/^1\..+\n2\./);
 const directoryQuestion='кому ты можешь перевести деньги?';
 const directory=await ask(directoryQuestion);
 const suffix=/Демо-(\d{3})/.exec(directory.message)[1],short='мастерская '+suffix;
 const prepare=async phrase=>{await ask(directoryQuestion);return ask(phrase)};
 const usdInstruction='мастерской переведи 100 долларов';
 const beforeFollow=draftPosts;
 const suggestion=await ask(usdInstruction);assert(suggestion.message.includes('Мастерская «Демо-'+suffix+'»'));assert.match(suggestion.message,/100 USD/);
 assert(!suggestion.draft);assert(!(await ask(short,b.cookie)).draft);
 const byNumber=await ask(suffix);assert(!byNumber.draft);assert(byNumber.message.includes('Демо-'+suffix));
 const picked=await ask(short);assert.deepEqual([picked.draft.payeeId,picked.draft.accountId,picked.draft.amountMinor,picked.draft.currency,picked.draft.status],['p0','usd',10000,'USD','pending']);
 assert.equal(draftPosts,beforeFollow+1);assert(!(await ask(short)).draft);
 for(const phrase of ['мастеркской переведи 100 долларов','мастер переведи 100 долларов']){
   const question=await prepare(phrase);assert(!question.draft);assert(question.message.includes('Демо-'+suffix));
   const unclear=await ask('ему');assert(!unclear.draft);assert.match(unclear.message,/100 USD/);assert((await ask(short)).draft);
 }
 await prepare('мастер переведи 100 долларов');
 const affirmativePosts=draftPosts;
 for(const response of ['да','Да, не '+short+'.','Да, '+short+' или типография 000.']){
   const result=await ask(response);assert(!result.draft);assert.match(result.message,/категорию и номер/);
 }
 assert.equal(draftPosts,affirmativePosts);
 const affirmedDraft=(await ask('Да, '+short+'!')).draft;
 assert.deepEqual([affirmedDraft.payeeId,affirmedDraft.accountId,affirmedDraft.amountMinor,affirmedDraft.status],['p0','usd',10000,'pending']);
 await prepare(usdInstruction);assert(!(await ask('Да, мастерская 000.')).draft);
 assert.equal(draftPosts,affirmativePosts+1);
 await prepare(usdInstruction);assert(!(await ask('мастерская 000')).draft);
 await prepare(usdInstruction);await balance(a.cookie);assert(!(await ask(short)).draft);
 await prepare(usdInstruction);
 await redis.expire();
 assert(!(await ask(short)).draft);
 assert(!(await prepare('космоогурец переведи 100 долларов')).draft);
 ambiguousDirectory=true;
 const ambiguous=await prepare('мастер переведи 100 долларов');assert(!ambiguous.draft);assert(ambiguous.message.includes(' или '));
 ambiguousDirectory=false;await balance(a.cookie);
 const known=list.message.split('\n')[0].replace(/^1\. /,'');
 const explicit=await ask('кинь пж 13 BYN с резервного в '+known);
 assert.equal(explicit.draft.payeeName,known);assert.equal(explicit.draft.payeeId,'p0');
 for(const [i,form] of [[1,'Типографию'],[2,'Студию']]){
   const alias=/«([^»]+)»/.exec(list.message.split('\n')[i])[1];
   const phrase='кинь пж 13 BYN с резервного в '+form;
   assert.match((await ask(phrase)).message,/Уточните получателя/);
   const named=await ask(phrase+' '+alias);
   assert.equal(named.draft.payeeId,'p'+i);
 }
 const header='Подготовь два отдельных учебных перевода получателю '+known.replace('«','„').replace('»','“')+': ';
 const terms='10 BYN со счёта Резервный и 5 USD со счёта Валютный';
 const shared=await ask(header+terms);
 assert.deepEqual(shared.drafts.map(x=>[x.draft.payeeId,x.draft.amountMinor,x.draft.accountId]),[['p0',1000,'reserve'],['p0',500,'usd']]);
 assert.notEqual(shared.drafts[0].ticket,shared.drafts[1].ticket);
 const live=header+terms+'. Нужны только черновики.';
 for(const phrase of [live,header+terms+'. Нужны два отдельных черновика без отправки.']){
   const result=await ask(phrase);
   assert.deepEqual(result.drafts.map(x=>[x.draft.payeeName,x.draft.accountId,x.draft.amountMinor,x.draft.status]),[[known,'reserve',1000,'pending'],[known,'usd',500,'pending']]);
   assert.notEqual(result.drafts[0].ticket,result.drafts[1].ticket);
 }
 const beforeConflict=draftPosts;
 assert.match((await ask(live+' Второй перевод получателю p1.')).message,/Уточните получателя/);
 assert.match((await ask(header+terms+' для другого поставщика')).message,/Уточните получателя/);
 assert.equal(draftPosts,beforeConflict);
 const follow='Переведи второму 10 BYN с основного';
 assert.match((await ask(follow,b.cookie)).message,/Уточните/);
 assert.match((await ask('Переведи пятому 10 BYN')).message,/Уточните/);
 await ask(directoryQuestion);
 assert.equal((await post({action:'prepareIncoming'},a.cookie)).status,200);
 await redis.expire();
 assert(!(await ask(follow)).draft);
 await ask(directoryQuestion);
 await post({action:'prepareIncoming'},a.cookie);
 const next=await ask(follow);assert.equal(next.draft.payeeId,'p1');assert.equal(next.draft.amountMinor,1000);
 await ask(directoryQuestion);
 proposeWrong=true;assert.match((await ask(follow)).message,/Уточните/);
 optimisticBalance=true;
 const big=await ask('Большой перевод 10 000 000 BYN с основного получателю p0');
 optimisticBalance=false;
 assert.equal(big.ticket,undefined);assert.equal(big.draft,undefined);
 assert.ok(big.actionLog.includes('draft_rejected'));assert.equal(big.funds.amountMinor,1000000000);
 assert.equal(big.funds.shortfallMinor,big.funds.totalMinor-big.funds.balanceMinor);
 await ask('История');const historyCount=transactionPage.transactions.length+transactionPage.omitted;
 for(let i=0;i<24;i++){
   const prep=await (await post({action:'prepareIncoming'},a.cookie)).json();
   assert.equal((await post({action:'incoming',ticket:prep.ticket},a.cookie)).status,200);
 }
 await ask('История');assert(transactionPage.omitted>0);
 assert.equal(transactionPage.transactions.length+transactionPage.omitted,historyCount+24);
 assert(transactionPage.transactions.every(tx=>tx.id && tx.at && Number.isSafeInteger(tx.amountMinor)));
 assert(Buffer.byteLength(JSON.stringify(transactionPage))<=4000);
 const initial=await balance(a.cookie);
 for(const [message,n] of [['Переводы два с основного: получателю p0 1 BYN; получателю p1 2 BYN',2],['Переводы три с основного: получателю p0 1 BYN; получателю p1 2 BYN; получателю p2 3 BYN',3]]){
   const batch=await ask(message);assert.equal(batch.drafts.length,n);
   assert.equal(new Set(batch.drafts.map(x=>x.ticket)).size,n);
   assert.deepEqual(batch.drafts.map(x=>x.draft.payeeId),['p0','p1','p2'].slice(0,n));
 }
 const rejectedBatch=await ask('Переводы неизвестен');assert.match(rejectedBatch.message,/Уточните/);assert(!rejectedBatch.drafts);
 const {drafts}=await ask('Переводы три с основного: получателю p0 1 BYN; получателю p1 2 BYN; получателю p2 3 BYN');
 assert.equal(await balance(a.cookie),initial);
 const act=(i,action,cookie=a.cookie)=>post({action,ticket:drafts[i].ticket},cookie);
 assert.equal((await act(0,'confirm',b.cookie)).status,400);
 const receipt=await (await act(0,'confirm')).json();
 assert.deepEqual(await (await act(0,'confirm')).json(),receipt);
 assert.equal((await (await act(1,'cancel')).json()).receipt.status,'cancelled');
 assert.equal((await act(1,'confirm')).status,400);
 assert.equal(await balance(a.cookie),initial-100);
 assert.equal((await act(2,'confirm')).status,200);
 assert.equal(await balance(a.cookie),initial-400);
 const snapshot=async()=>JSON.parse((await ask('баланс')).message).accounts;
 const before=await snapshot();assert.equal(before.length,4);
 assert.match((await ask('Тест 10 BYN получателю p0')).message,/Уточните счёт/);
 assert.match((await ask('Тест 10 BYN с архивного получателю p0')).message,/закрыт/);
 assert.match((await ask('Тест 10 USD с резервного получателю p0')).message,/Конвертация/);
 const reserve=await ask('Тест 10 BYN с резервного получателю p0');assert.equal(reserve.draft.accountId,'reserve');
 await ask('История USD');const usdCount=transactionPage.transactions.length+transactionPage.omitted;
 const command={action:'chat',message:'Тест 10 USD получателю p0',requestId:randomUUID()};
 const usd=await (await post(command,a.cookie)).json();assert.equal(usd.draft.accountId,'usd');
 const same=await (await post(command,a.cookie)).json();assert.equal(same.draft.id,usd.draft.id);
 const execute=ticket=>post({action:'confirm',ticket},a.cookie).then(r=>r.json());
 const result=await execute(usd.ticket);assert.equal(result.receipt.transaction.currency,'USD');
 assert.deepEqual(await execute(same.ticket),result);
 await post({action:'cancel',ticket:reserve.ticket},a.cookie);
 const after=await snapshot();for(const acc of before)assert.equal(after.find(a=>a.id===acc.id).balanceMinor,acc.balanceMinor-(acc.id==='usd'?1000:0));
 await ask('История USD');assert.equal(transactionPage.transactions.length+transactionPage.omitted,usdCount+1);assert.ok(transactionPage.transactions.every(tx=>tx.accountId==='usd'));
 const mixed=await ask('Переведи получателю p1 7 BYN с резервного; получателю p2 9 USD с валютного');
 assert.deepEqual(mixed.drafts.map(x=>[x.draft.accountId,x.draft.currency]),[['reserve','BYN'],['usd','USD']]);
 assert.deepEqual(await snapshot(),after);
 const reserveReceipt=await execute(mixed.drafts[0].ticket);
 assert.equal(reserveReceipt.receipt.balanceAfterMinor,after.find(a=>a.id==='reserve').balanceMinor-700);
 assert.deepEqual(await execute(mixed.drafts[0].ticket),reserveReceipt);
 const cancelledUsd=await post({action:'cancel',ticket:mixed.drafts[1].ticket},a.cookie);assert.equal(cancelledUsd.status,200);
 const final=await snapshot();for(const a of after)assert.equal(final.find(x=>x.id===a.id).balanceMinor,a.balanceMinor-(a.id==='reserve'?700:0));
});

import {boundedJson,codec} from './guards.js';
import {randomUUID} from 'node:crypto';
import {readFile,access} from 'node:fs/promises';
test('only verified bank outcomes and known event codes enter the action log',async()=>{
 const actions=agentActions();
 await readTool(actions,'transactions',{},async()=>({transactions:[]}));
 await readTool(actions,'accounts',{},async()=>({accounts:[{id:'private-account'}]}));
 await readTool(actions,'status',{draftId:'expected'},async()=>({id:'different',status:'confirmed'}));
 await assert.rejects(()=>readTool(actions,'payees',{},async()=>{throw new Error('private-token')}));
 assert.deepEqual(actions.events,['transactions_empty','accounts_unknown','status_unknown','payees_unknown']);
 assert.deepEqual(actionLogFields([...actions.events,'private-token','constructor',{secret:'hidden'}]),{actionLog:actions.events});
 assert.deepEqual(actionLogFields(undefined),{});
});

test('signed credentials enforce their own field list and purpose',()=>{
 const tokens=codec('test-only'),sid=randomUUID(),until=Date.now()+60000;
 const reviewed={kind:'promise',sid,until,key:randomUUID(),terms:{payer:'Плательщик',amountMinor:100,currency:'BYN',date:'2026-12-01'}};
 assert.throws(()=>tokens.seal({...reviewed,until:Date.now()-1}));
 for(const record of [reviewed,{kind:'session',sid,until},{kind:'incoming',sid,until,key:randomUUID()},{kind:'draft',sid,until,key:randomUUID(),draftId:randomUUID()}]){
   const token=tokens.seal(record);
   assert.deepEqual(tokens.open(token,record.kind),record);
   for(const purpose of ['session','incoming','draft','promise'].filter(p=>p!==record.kind))assert.throws(()=>tokens.open(token,purpose));
   assert.throws(()=>tokens.seal({...record,extra:true}));
   assert.throws(()=>tokens.seal({...record,sid:[sid]}));
 }
});
test('upstream parser stops and cancels at byte limit',async()=>{
 let cancelled=false;
 const stream=new ReadableStream({pull(c){c.enqueue(new Uint8Array(20))},cancel(){cancelled=true}});
 await assert.rejects(boundedJson(new Response(stream),30));assert(cancelled);
 assert.deepEqual(await boundedJson(Response.json({ok:true}),11),{ok:true});
});
test('ineligible requests leave private storage unopened and CSP matches hosted configuration',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'vadarod-guards-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 let calls=0;const env={SESSION_DB:join(dir,'sessions.sqlite'),SESSION_SECRET:'s'.repeat(32),BANK_URL:'http://127.0.0.1:1'};
 const chat=app(makeHandler(env,async()=>{calls++;throw Error()}));
 env.APP_ORIGIN=await listen(chat);t.after(()=>chat.close());
 const post=body=>fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await post({action:'chat',message:' '})).status,400);
 const missing=await post({action:'chat',message:'баланс'});assert.equal(missing.status,503);assert.equal((await missing.json()).code,'model_key_missing');
 await assert.rejects(access(env.SESSION_DB),{code:'ENOENT'});assert.equal(calls,0);
 const page=await fetch(env.APP_ORIGIN);
 const {headers}=JSON.parse(await readFile(new URL('./vercel.json',import.meta.url),'utf8'));
 const policy=page.headers.get('content-security-policy');assert.equal(policy,headers[0].headers[0].value);
 assert.match(policy,/frame-ancestors 'none'/);assert.match(policy,/script-src 'self'/);assert(!policy.includes('unsafe-inline'));
});

for(const mode of ['preview','production']) test(`${mode} chat sends workload identity only to the configured bank`, async t=>{
  const env={VERCEL_ENV:mode,BANK_URL:'https://bank.example',SESSION_DB:':memory:',SESSION_SECRET:'s'.repeat(40),BANK_SERVICE_KEY:'b'.repeat(40),OPENROUTER_API_KEY:'fixture'};
  let bankCalls=0,jevCalls=0,modelCalls=0,failureMode=null;
  const request=async(url,options)=>{
    assert.equal(options.redirect,'error');
    if(new URL(url).origin===env.BANK_URL){
      assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'],'fixture-workload');
      assert.equal(options.headers.Authorization,'Bearer '+env.BANK_SERVICE_KEY);
      bankCalls++;
      return Response.json({sessionId:'fixture',sessionToken:'read',proposalToken:'propose'});
    }
    assert.equal(new URL(url).origin,'https://openrouter.ai');
    assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'],undefined);
    assert.notEqual(new URL(url).pathname,'/api/v1/key');
    if(String(url).endsWith('/decisions')){jevCalls++;return Response.json({answers:{intent:{type:'choice',choice:'other'}}})}
    modelCalls++;
    if(failureMode==='network')throw new TypeError('private-provider-detail');
    if(failureMode==='timeout')throw new DOMException('private-provider-detail','TimeoutError');
    if(failureMode!==null)return Response.json({error:'private-provider-detail'},{status:failureMode,headers:{'Retry-After':'45'}});
    return Response.json({choices:[{message:{content:'Готово'}}]});
  };
  const server=app(makeHandler(env,request));server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>server.close());env.APP_ORIGIN='http://127.0.0.1:'+server.address().port;
  const post=token=>fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',...(token?{'x-vercel-oidc-token':token}:{})},body:JSON.stringify({action:'chat',message:'Привет'})});
  assert.equal((await post()).status,400);assert.equal(bankCalls,0);
  const ok=await post('fixture-workload');assert.equal(ok.status,200);assert.equal((await ok.json()).message,'Готово');
  assert.equal(bankCalls,1);assert.equal(modelCalls,1);assert.equal(jevCalls,mode==='production'?1:0);
  env.BANK_URL='http://127.0.0.1';assert.equal((await post('fixture-workload')).status,400);assert.equal(bankCalls,1);
  env.BANK_URL='https://bank.example';
  for(const [mode,category] of [[401,'auth'],[403,'auth'],[402,'credits'],[404,'route'],[429,'rate'],[503,'upstream'],[400,'rejected'],['network','network'],['timeout','timeout'],[200,'malformed']]){
    failureMode=mode;
    const before=modelCalls;
    const rejected=await post('fixture-workload');assert.equal(rejected.status,503);
    const failure=await rejected.json();assert.equal(failure.code,'model_'+category);
    if(mode===429){assert.equal(modelCalls-before,1);assert.match(failure.error,/45 сек/)}
    assert.deepEqual(Object.keys(failure).sort(),['code','error','source']);assert(!JSON.stringify(failure).includes('private-provider-detail'));
  }
});

test('Redis isolates authenticated conversations and rejects a competing write',async()=>{
 const redis=fixtureRedis();
 const transport=(url,o)=>{assert.equal(url,redis.url);return redis.request(o)};
 const sid=randomUUID(),env={...redis.env,VERCEL_ENV:'preview'};
 const [first,second]=await Promise.all([chatMemory(env,transport,sid,{}),chatMemory(env,transport,sid,{})]);
 const data={collection:{currency:'BYN'},sessionToken:'do-not-cache',proposalToken:'sensitive'};
 await first(data);
 await assert.rejects(()=>second({collection:{currency:'USD'}}),MemoryChanged);
 const session={};await chatMemory(env,transport,sid,session);
 assert.deepEqual(session,{collection:{currency:'BYN'}});
 for(const [otherEnv,otherSid] of [[env,randomUUID()],[{...env,VERCEL_ENV:'production'},sid]]){
   const other={};await chatMemory(otherEnv,transport,otherSid,other);assert.deepEqual(other,{});
 }
 await redis.elapse();const expired={};await chatMemory(env,transport,sid,expired);assert.deepEqual(expired,{});
 const unset=await chatMemory({},transport,sid,{});await assert.rejects(()=>unset(data),MemoryUnavailable);
 await assert.rejects(()=>chatMemory(env,()=>Promise.reject(Error('offline')),sid,{}),MemoryUnavailable);
});

test('very large conversations keep all user instructions and relevant assistant replies',()=>{
 assert.deepEqual(conversationMessages([{id:'interrupted',user:'проверка',assistant:'Сервис недоступен',source:'system'}]),[{role:'user',content:'проверка'}]);
 const turns=Array.from({length:100},(_,i)=>({id:String(i),user:'箱'.repeat(1199)+'尾',assistant:'箱'.repeat(2399)+'甲'}));
 turns[0].assistant='маяк '+turns[0].assistant.slice(5);
 const messages=conversationMessages(turns,undefined,'Помнишь маяк?');
 assert.equal(messages.length,200);
 assert.equal(messages[1].content,turns[0].assistant);
 assert(messages.filter(m=>m.role==='user').every(m=>m.content===turns[0].user));
 assert(messages.some(m=>m.content.startsWith('[Ответ пропущен')));
 assert(messages.reduce((sum,m)=>sum+Buffer.byteLength(m.content),0)<=950000);
 assert.equal(archiveText('Первая строка\nВторая строка','assistant'),'Первая строка\nВторая строка');
 assert.equal(archiveText('обычный текст '.repeat(75)+' секрет: пример','user'),'Сообщение скрыто.');
});

test('every fragment reaches the provider and only model-requested reviews can be created', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'agent-turns-')); t.after(()=>rm(dir,{recursive:true,force:true}));
 const serviceKey='s'.repeat(32),approvalKey='a'.repeat(32);
 const ledger=bank({filename:join(dir,'ledger.sqlite'),serviceKey,approvalKey,seed:()=>2});
 const origin=await listen(ledger); t.after(()=>ledger.close());
 const redis=fixtureRedis();
 const env={...redis.env,BANK_URL:origin,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,OPENROUTER_API_KEY:'fixture',SESSION_SECRET:'k'.repeat(32),SESSION_DB:join(dir,'sessions.sqlite')};
 let first=true, draftPosts=0, bankReads=0;
 let displayName;
 const malformedCalls=new Map();
 const markup='<｜DSML｜tool_calls><｜DSML｜invoke name="accounts">';
 const turns=[];
 const requested={accountId:'main',payeeId:'p0',amountMinor:600000,currency:'BYN'};
 const transport=async(url,options)=>{
   if(url===redis.url)return redis.request(options);
   if(new URL(url).origin===origin){
     if(options.method==='GET')bankReads++;
     assert(!String(url).endsWith('/confirm'));
     if(String(url).endsWith('/v1/drafts')){draftPosts++;assert.deepEqual(JSON.parse(options.body),requested)}
     const result=await fetch(url,options);
     if(String(url).endsWith('/payees'))displayName=(await result.clone().json()).payees[0].name;
     return result;
   }
   assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
   const completion=JSON.parse(options.body),{messages}=completion;
   const user=messages.findLast(m=>m.role==='user').content;
   if(['постоянный сбой формата','повтори ответ','поправь сумму пожалуйста'].includes(user)){
     const count=(malformedCalls.get(user)||0)+1;malformedCalls.set(user,count);
     assert(!JSON.stringify(messages).includes(markup));
     const invalid=user==='поправь сумму пожалуйста'?'Названия из accountChoices есть в истории. Опиши проверенный результат по строкам.':markup;
     const content=count===1 || user==='постоянный сбой формата'?invalid:'Ответ модели после восстановления.';
     return Response.json({choices:[{message:{role:'assistant',content}}]});
   }
   if(first){turns.push(user);first=false}
   if(user==='сбой')throw new DOMException('fixture','TimeoutError');
   const call=(name,args)=>({role:'assistant',tool_calls:[{id:'fixture',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
   const last=messages.at(-1);
   const recovered=user.startsWith('Мастерская «') || user==='в бунах, с основы';
   if(recovered){
     if(last.role==='user')return Response.json({choices:[{message:{content:'Проверяю данные. '+markup.replace('accounts',user==='в бунах, с основы'?'propose':'collect')+'{"payeeId":"p7","amountMinor":1}'}}]});
     assert(!JSON.stringify(messages).includes('DSML'));
     if(last.role==='system')return Response.json({choices:[{message:call('collect',{mode:'update'})}]});
     const result=JSON.parse(last.content);
     if(result.verifiedTerms)return Response.json({choices:[{message:call('propose',result.verifiedTerms)}]});
     return Response.json({choices:[{message:{content:'Черновик готов к проверке.'}}]});
   }
   if(last.role==='tool' && JSON.parse(last.content).status==='pending_human_review')throw new DOMException('fixture','TimeoutError');
   let message={role:'assistant',content:'Ответ для проверки транспорта.'};
   if(last.role==='user')message=call('collect',{mode:user.startsWith('Подготовь перевод')?'start':'update'});
   if(user==='с основного' && completion.tool_choice?.function?.name==='propose'){
     assert.deepEqual(proposalFromRequest(completion),requested);message=call('propose',requested);
   }
   return Response.json({choices:[{message}]});
 };
 const server=app(makeHandler(env,transport));
 const address=await listen(server);env.APP_ORIGIN=address;t.after(()=>server.close());
 let cookie='';
 for(const message of ['Подготовь перевод поставщику. Пока только черновик, не списывай деньги.','мастерской','7к','нет, пусть будет 6к','сбой','с основного']){
   first=true;
   const response=await fetch(address+'/api/chat',{method:'POST',headers:{origin:address,cookie,'content-type':'application/json'},body:JSON.stringify({action:'chat',message})});
   if(response.headers.has('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];
   const data=await response.json();
   assert.equal(turns.at(-1),message);assert.equal(response.status,message==='сбой'?503:200,JSON.stringify(data));
   if(message==='сбой')assert(!Object.hasOwn(data,'actionLog'));
   if(message==='с основного'){assert.deepEqual(data.actionLog,['terms_collected','terms_ready','draft_created','awaiting_confirmation']);assert.equal(data.source,'bank');assert.match(data.message,/Черновик на 6\s000,00 BYN готов/);assert.equal(data.error,undefined);assert.equal(data.draft.amountMinor,600000);assert.equal(data.draft.status,'pending')}
   else assert.equal(draftPosts,0);
 }
 const readsBefore=bankReads;
 for(const [message,status] of [['постоянный сбой формата',503],['повтори ответ',200],['поправь сумму пожалуйста',200]]){
   const r=await fetch(address+'/api/chat',{method:'POST',headers:{origin:address,cookie,'content-type':'application/json'},body:JSON.stringify({action:'chat',message})});
   const data=await r.json();assert.equal(r.status,status);assert.equal(malformedCalls.get(message),2);assert(!Object.hasOwn(data,'actionLog'));
   assert(!JSON.stringify(data).includes('DSML'));assert(!JSON.stringify(data).includes('accountChoices'));
   if(status===503)assert.equal(data.code,'model_malformed');else assert.equal(data.message,'Ответ модели после восстановления.');
 }
 assert.equal(bankReads,readsBefore);assert.equal(draftPosts,1);
 const intro='Подготовь перевод поставщику. Пока только черновик, не списывай деньги.';
 for(const sequence of [[intro,'мастерской','7к','нет, пусть будет 6к','в бунах, с основы'],[intro,displayName+'. Сумма 6000 BYN, с основного счёта. Только черновик.']]){
   cookie='';const before=draftPosts;
   for(const [index,message] of sequence.entries()){
     const r=await fetch(address+'/api/chat',{method:'POST',headers:{origin:address,cookie,'content-type':'application/json'},body:JSON.stringify({action:'chat',message})});
     if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];
     const data=await r.json();assert.equal(r.status,200);assert(!JSON.stringify(data).includes('DSML'));
     if(index===sequence.length-1){assert.equal(data.draft?.status,'pending');assert.equal(data.draft.payeeName,displayName);assert.ok(data.ticket);assert.equal(draftPosts,before+1)}
     else assert.equal(draftPosts,before);
   }
 }
});

test('a slow HTTP completion can finish past 30s and keeps the verified correction',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'chat-deadline-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const serviceKey='s'.repeat(32),approvalKey='a'.repeat(32);
 const ledger=bank({filename:join(dir,'ledger.sqlite'),serviceKey,approvalKey,seed:()=>2});
 const origin=await listen(ledger);t.after(()=>ledger.close());
 const redis=fixtureRedis(), env={...redis.env,BANK_URL:origin,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,OPENROUTER_API_KEY:'fixture',SESSION_SECRET:'k'.repeat(32),SESSION_DB:join(dir,'sessions.sqlite')};
 const {setTimeout:delay}=await import('node:timers/promises');
 const waits=new Map();
 const {createServer}=await import('node:http');
 const provider=createServer(async(req,res)=>{
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const {messages,tool_choice}=JSON.parse(Buffer.concat(chunks).toString());
   const last=messages.at(-1);
   const user=messages.findLast(m=>m.role==='user').content;
   let message;
   if(user==='проверка'){
     const state=JSON.parse(messages.findLast(m=>m.role==='system').content);
     assert.equal(state.verifiedTerms.amountMinor,600000);message={content:'Проверено'};
   }else if(last.role==='user'){
     message={tool_calls:[{id:'terms',function:{name:'collect',arguments:JSON.stringify({mode:user==='7к'?'start':'update'})}}]};
   }else{
     assert.equal(tool_choice,'none');
     assert.ok(JSON.parse(last.content).missingFields.includes('получатель'));
     if(user!=='7к'){
       assert.equal(JSON.parse(last.content).verifiedTerms.amountMinor,600000);
       waits.set(user,(waits.get(user)||0)+1);
       await delay(user==='нет, лучше 6к'?19000:35000);
     }
     message={content:'Получено'};
   }
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message}]}));
 });
 const modelOrigin=await listen(provider);t.after(()=>provider.close());
 const transport=async(url,options)=>{
   if(url===redis.url)return redis.request(options);
   if(new URL(url).origin===origin){
     assert(options.method==='GET' || new URL(url).pathname==='/v1/sessions','no bank writes during correction');
     return fetch(url,options);
   }
   assert.equal(new URL(url).origin,'https://openrouter.ai');
   return fetch(modelOrigin,options);
 };
 const server=app(makeHandler(env,transport));env.APP_ORIGIN=await listen(server);t.after(()=>server.close());
 async function scenario(correction){
   let cookie='';
   async function post(message){
     const r=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{origin:env.APP_ORIGIN,cookie,'content-type':'application/json'},body:JSON.stringify({action:'chat',message})});
     if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];
     return {status:r.status,data:await r.json()};
   }
   assert.equal((await post('7к')).status,200);
   const answer=await post(correction);assert.equal(answer.status,200);
   assert.equal(answer.data.message,'Получено');
   assert.deepEqual(answer.data.actionLog,['terms_incomplete']);
   assert.equal(waits.get(correction),1);
   assert.equal((await post('проверка')).data.message,'Проверено');
 }
 await Promise.all([scenario('нет, лучше 6к'),scenario('нет, пусть будет 6к')]);
});

test('model-requested directory resolves same-name IDs only in the issuing chat',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'payee-directory-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const serviceKey='s'.repeat(32),approvalKey='a'.repeat(32);
 const ledger=bank({filename:join(dir,'ledger.sqlite'),serviceKey,approvalKey});const origin=await listen(ledger);t.after(()=>ledger.close());
 const redis=fixtureRedis(),env={...redis.env,BANK_URL:origin,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,SESSION_SECRET:'h'.repeat(32),OPENROUTER_API_KEY:'fixture',SESSION_DB:join(dir,'sessions.sqlite')};
 let rows=[{id:'p0',name:'Одно имя'},{id:'p1',name:'Одно имя'}],unavailable=false;
 const server=app(makeHandler(env,async(url,o)=>{
   if(url===redis.url)return redis.request(o);
   if(new URL(url).origin===origin){
     assert(o.method==='GET' || new URL(url).pathname==='/v1/sessions');
     const response=await fetch(url,o);
     return response.ok && new URL(url).pathname==='/v1/payees'?Response.json({payees:rows}):response;
   }
   assert.equal(String(url),'https://openrouter.ai/api/v1/chat/completions');
   if(unavailable)return new Response(null,{status:503});
   const {messages}=JSON.parse(o.body), last=messages.at(-1);
   const pick=JSON.parse(messages.findLast(m=>m.role==='system').content).selectedPayee;
   const message=pick?{content:'Выбран '+pick.id}:last.role==='user'?{tool_calls:[{id:'directory',function:{name:'payees',arguments:'{"offerSelection":true}'}}]}:{content:'Кого выбрать?'};
   return Response.json({choices:[{message}]});
 }));
 env.APP_ORIGIN=await listen(server);t.after(()=>server.close());
 function client(){
   const jar=new Map();
   return async body=>{
     const r=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{origin:env.APP_ORIGIN,cookie:[...jar.values()].join('; '),'content-type':'application/json'},body:JSON.stringify(body)});
     for(const c of r.headers.getSetCookie()){const pair=c.split(';')[0];jar.set(pair.split('=')[0],pair)}
     return [r.status,await r.json()];
   };
 }
 const owner=client(),other=client();
 const create=async post=>(await post({action:'newChat'}))[1].chat.id;
 const one=await create(owner),two=await create(owner),foreign=await create(other);
 const ask={action:'chat',chatId:one,message:'оплати'};
 unavailable=true;const failed=await owner(ask);assert.equal(failed[0],503);assert(!failed[1].payeeDirectory && !failed[1].message);
 unavailable=false;const [,offer]=await owner(ask);assert.deepEqual(offer.payeeDirectory.payees,rows);
 const selection={id:'p1',listId:offer.payeeDirectory.listId},click={...ask,message:'Выбираю получателя: Одно имя (p1)',selection};
 for(const [post,chatId] of [[owner,two],[other,foreign]])assert.equal((await post({...click,chatId}))[0],409);
 assert.equal((await owner({...click,selection:{...selection,id:'missing'}}))[0],409);
 rows=rows.slice(0,1);assert.equal((await owner(click))[0],409);rows.push({id:'p1',name:'Одно имя'});
 unavailable=true;
 const [fallbackStatus,bankSelection]=await owner(click);
 assert.equal(fallbackStatus,200);assert.equal(bankSelection.source,'bank');
 assert.match(bankSelection.message,/недоступен.*Одно имя \(p1\) выбран/iu);assert.equal(bankSelection.payeeDirectory,undefined);
 assert.ok(bankSelection.actionLog.includes('terms_incomplete'));assert(!bankSelection.draft && !bankSelection.ticket);
 unavailable=false;assert.equal((await owner(click))[0],409);
 const nextAsk={...ask,chatId:await create(owner)},nextOffer=(await owner(nextAsk))[1].payeeDirectory;
 const [status,selected]=await owner({...click,chatId:nextAsk.chatId,selection:{id:'p1',listId:nextOffer.listId}});
 assert.equal(status,200);assert.equal(selected.message,'Выбран p1');assert(!selected.draft && !selected.ticket);
 rows=[];assert.deepEqual((await owner(ask))[1].payeeDirectory.payees,[]);
});

import {dueDate,promiseRoute,promiseSnapshot} from '../fresh-synthetic-bank/promises.mjs';
test('Minsk calendar boundary, overdue promises, reconciliation and exact currency totals',()=>{
 const now=Date.parse('2026-11-29T21:01:00Z');
 assert.equal(dueDate('через две недели',now),'2026-12-14');
 assert.equal(dueDate('31.02.2026',now),null);
 const state={tx:[{id:'posted',direction:'incoming',currency:'BYN',amountMinor:150,at:'2026-11-29T21:00:00Z'}]};
 const add=(date,currency,amountMinor)=>promiseRoute(state,'POST',null,null,{requestId:randomUUID(),payer:'Демо',date,currency,amountMinor},now).result.id;
 const link=add('сегодня','BYN',150);add('завтра','USD',250);add('29.11.2026','BYN',400);
 const snap=()=>promiseSnapshot(state,now);
 assert.equal(snap().today,'2026-11-30');assert.equal(snap().periods[0].start,'2026-11-30');
 assert.deepEqual(snap().periods[0].currencies.map(c=>c.totalMinor),[300,250]);
 assert.deepEqual(snap().periods[1].currencies.map(c=>c.totalMinor),[300,0]);
 assert.equal(snap().incoming.length,0,'a historical credit without a verified account is unavailable for matching');
 assert.throws(()=>promiseRoute(state,'POST',link,'match',{version:1,transactionId:'posted'},now),e=>e.status===409);
 state.tx[0].accountId='main';
 promiseRoute(state,'POST',link,'match',{version:1,transactionId:'posted'},now);
 assert.deepEqual(snap().periods[0].currencies.map(c=>c.totalMinor),[150,250]);
 assert.throws(()=>promiseRoute(state,'POST',add('сегодня','BYN',150),'match',{version:1,transactionId:'posted'},now));
 assert.equal(state.tx.length,1);
});

test('pending transfers use the bank session and only link chats in the signed archive',async t=>{
 const {start}=await import('../../scripts/loopback.mjs');
 const {fixtureModel}=await import('../../scripts/model-fixture.mjs');
 const demo=await start(0,{model:fixtureModel,seed:()=>42});t.after(demo.close);
 const a={},b={};
 async function chat(jar,body){
   const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{origin:demo.url,'Content-Type':'application/json',cookie:Object.values(jar).join('; ')},body:JSON.stringify(body)});
   for(const line of res.headers.getSetCookie()){
     const cookie=line.split(';')[0];jar[cookie.split('=')[0]]=cookie;
   }
   assert.equal(res.status,200);return res.json();
 }
 async function list(jar){
   const res=await fetch(demo.url+'/api/activity?view=pending',{headers:{cookie:Object.values(jar).join('; ')}});
   assert.match(res.headers.get('cache-control'),/no-store/);assert.equal(res.status,200);
   return (await res.json()).pending;
 }
 async function prepare(jar){
   const {chat:source}=await chat(jar,{action:'newChat'});
   const card=await chat(jar,{action:'chat',chatId:source.id,message:'Перевод 75 BYN с основного получателю p0',requestId:crypto.randomUUID()});
   return {...card,chatId:source.id};
 }
 const first=await prepare(a),second=await prepare(a),other=await prepare(b);
 const revised=await chat(a,{action:'replaceDraft',ticket:second.ticket,terms:{payeeId:'p1',accountId:'usd',currency:'USD',amountMinor:150}});
 await chat(a,{action:'chat',chatId:first.chatId,message:'Подтверди перевод из списка',requestId:crypto.randomUUID()});
 const owned=await list(a);
 assert.deepEqual(owned.map(r=>[r.id,r.chatId]),[[revised.draft.id,second.chatId],[first.draft.id,first.chatId]]);
 assert.deepEqual(Object.keys(owned[0]).sort(),['id','payeeName','amountMinor','currency','accountName','at','chatId'].sort());
 assert.deepEqual((await list(b)).map(r=>r.id),[other.draft.id]);
 assert.deepEqual(await list({varchive:a.varchive}),[]);
 assert.deepEqual((await list({varchive:b.varchive,vsession:a.vsession})),owned.map(({chatId,...row})=>row));
 await chat(a,{action:'cancel',ticket:revised.ticket});
 await chat(a,{action:'confirm',ticket:first.ticket});
 assert.deepEqual(await list(a),[]);
 assert.deepEqual((await list(b)).map(r=>r.id),[other.draft.id]);
});

test('the 101st dashboard chat and later pages keep the first archived conversation',async t=>{
 const redis=fixtureRedis();t.after(redis.expire);
 const {chatHistory}=await import('./chat-history.js');
 const store=chatHistory(redis.env,(_,o)=>redis.request(o),randomUUID());
 const oldest=await store.create();
 await store.append(oldest.id,randomUUID(),'Первый вопрос',{message:'Первый реальный ответ.'});
 for(let i=0;i<104;i++){
   const chat=await store.create();
   await store.append(chat.id,randomUUID(),'Вопрос '+i,{message:'Ответ'});
 }
 const first=await store.list(0,100),last=await store.list(first.nextCursor);
 assert.equal(first.chats.length,100);assert.equal(last.chats.length,5);
 assert.equal(last.chats.at(-1).id,oldest.id);
 const archive=await store.read(oldest.id,0,true);
 assert.equal(archive.nextCursor,100);assert.equal(archive.chat.id,oldest.id);
 assert.equal(archive.messages[1].text,'Первый реальный ответ.');
});

test('income forecast preserves actual and promised amounts for each account',async()=>{
 const {promiseRead}=await import('./promised-incoming.js');
 const accounts=[{accountId:'main',accountName:'Основной',currency:'BYN',actualMinor:1234,promisedMinor:500,totalMinor:1734},
   {accountId:'usd',accountName:'Валютный',currency:'USD',actualMinor:0,promisedMinor:0,totalMinor:0}];
 const forecast=promiseRead({today:'2026-07-20',zone:'Europe/Minsk',periods:[{kind:'week',accounts}]},'incomeForecast');
 assert.deepEqual(forecast.periods[0].accounts.map(row=>[row.accountId,row.received,row.promised,row.expectedTotal]),[
   ['main','12.34 BYN','5.00 BYN','17.34 BYN'],['usd','0.00 USD','0.00 USD','0.00 USD']
 ]);
});

test('payment fragments revalidate skipped archive turns, present real payees and preserve unrelated questions',async t=>{
 const redis=fixtureRedis(), serviceKey='s'.repeat(32), approvalKey='a'.repeat(32);
 const ledger=bank({filename:':memory:',serviceKey,approvalKey,seed:()=>42});
 const env={...redis.env,BANK_URL:await listen(ledger),BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,
   SESSION_DB:':memory:',SESSION_SECRET:'x'.repeat(40),OPENROUTER_API_KEY:'fixture'};
 t.after(()=>ledger.close());t.after(redis.expire);
 const call=(name,args)=>({tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
 let evidence, writes=0, offered, unrelated=false, corrected=false;
 const fetcher=async(url,o)=>{
   if(url===redis.url)return redis.request(o);
   if(new URL(url).origin===env.BANK_URL){
     if(new URL(url).pathname==='/v1/drafts'){writes++;assert.deepEqual(JSON.parse(o.body),{accountId:'main',currency:'BYN',payeeId:'p0',amountMinor:600000})}
     return fetch(url,o);
   }
   const req=JSON.parse(o.body), name=req.tool_choice?.function?.name;
   const user=req.messages.findLast(m=>m.role==='user').content;
   const last=req.messages.at(-1);
   let message;
   if(name==='collect')message=call('collect',{mode:'start'}); // Model forgets that this is a correction.
   else if(name==='payees')message=call('collect',{mode:'start'}); // Alternative spelling of the initial intent.
   else if(name==='propose'){
     evidence=proposalFromRequest(req);
     message=call('propose',evidence);
   }else if(req.tool_choice==='none'){
     assert.equal(req.tools,undefined);
     const facts=JSON.parse(req.messages.findLast(m=>m.role==='tool').content);
     if(facts.payees)offered=facts.payees;
     if(user==='мастерской'){
       assert.ok(facts.missingFields.includes('счёт списания'));
       const prompt=req.messages[0].content;
       assert.ok(prompt.includes('Основной (BYN)') && prompt.includes('Резервный (BYN)'));
       if(last.role==='system'){corrected=true;message={content:'С какого счёта — основной или резервный?'}}
       else message={content:'Укажите номер счёта (accountId) и валюту (currency).'};
     }else message={content:facts.status==='pending_human_review'?'Черновик готов. Проверьте сумму в карточке.':'Уточните '+facts.missingFields.join(', ')+'.'};
   }else{
     assert.equal(user,'Какие документы ждут подписи?');unrelated=true;
     message={content:'Уточните, какой документ вас интересует.'};
   }
   return Response.json({choices:[{message}]});
 };
 const server=app(makeHandler(env,fetcher));env.APP_ORIGIN=await listen(server);t.after(()=>server.close());
 const jar={};
 async function post(data){
   const res=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,
     'Content-Type':'application/json',Cookie:Object.values(jar).join('; ')},body:JSON.stringify(data)});
   for(const line of res.headers.getSetCookie()){const cookie=line.split(';')[0];jar[cookie.split('=')[0]]=cookie}
   const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;
 }
 const {chat}=await post({action:'newChat'});
 const ask=message=>post({action:'chat',chatId:chat.id,requestId:crypto.randomUUID(),message});
 const prompt=await ask('Оплати');assert.deepEqual(prompt.payeeDirectory.payees,offered);
 const selected=await ask('мастерской');assert(!selected.draft);assert.ok(corrected);assert.equal(selected.message,'С какого счёта — основной или резервный?');
 assert.deepEqual(selected.actionLog,['terms_incomplete']);
 // Existing archived user turns where an earlier model only read the directory or answered in prose.
 const {codec}=await import('./guards.js'); const {chatHistory}=await import('./chat-history.js');
 const owner=codec(env.SESSION_SECRET).open(jar.varchive.slice('varchive='.length),'archive').sid;
 const history=chatHistory(env,fetcher,owner);
 for(const [text,answer] of [['7к','Другая сумма 4444'],['нет, пусть будет 6к','Неверное предположение 3333']]){
   await history.append(chat.id,crypto.randomUUID(),text,{source:'model',message:answer});
 }
 const result=await ask('в бунах, с основы');
 assert.equal(result.draft.amountMinor,600000);assert.equal(result.source,'model');assert.equal(writes,1);
 await ask('типографии');assert(!(await ask('Какие документы ждут подписи?')).draft);assert(unrelated);assert.equal(writes,1);
});

test('model narrates card actions without requesting additional bank fields or promising execution',async t=>{
 const {actionFacts,unsupportedActionClaim}=await import('./action-narration.js');
 const facts=actionFacts({promiseReview:{ticket:'private',terms:{}},cards:[]});
 assert.deepEqual(facts.actions,['Записать план-поступление','Отменить']);
 assert.ok(!JSON.stringify(facts).includes('private'));
 assert.ok(unsupportedActionClaim('Для записи укажите номер договора.',facts));
 assert.ok(unsupportedActionClaim('Когда уточните сумму, я выполню операцию.',facts));
 assert.ok(unsupportedActionClaim('Ответьте «да», чтобы зарегистрировать поступление.',facts));
 assert.ok(unsupportedActionClaim('Обещание зарегистрировано.',facts));
 assert.ok(unsupportedActionClaim('Я сразу зарегистрирую обещание.',facts));
 assert.ok(!unsupportedActionClaim('Для этого не нужен договор. Кнопка «Записать план-поступление» находится в карточке.',facts));
 const {start}=await import('../../scripts/loopback.mjs');
 let directoryFinals=0,promiseFinals=0,proposed;
 const tool=(name,args)=>({tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
 const model=(_url,options)=>{
   const q=JSON.parse(options.body), last=q.messages.at(-1), prompt=q.messages[0].content;
   const user=q.messages.findLast(m=>m.role==='user').content;
   let message;
   if(user==='Оплати'){
     if(last.role==='user')message=tool('payees',{offerSelection:true});
     else {
       assert.equal(q.tools,undefined);assert.ok(prompt.includes('"kind":"directory"'));
       directoryFinals++;
       message={content:directoryFinals===1?'Для этого укажите назначение платежа.':'Выберите получателя из списка.'};
     }
   }else if(user.startsWith('Выбираю получателя')){
     assert.ok(prompt.includes('"kind":"recipientSelected"'));message={content:'Какую сумму подготовить?'};
   }else if(user==='12 BYN с основного'){
     if(q.tool_choice?.function?.name==='collect')message=tool('collect',{mode:'update'});
     else if(q.tool_choice?.function?.name==='propose'){
       proposed=proposalFromRequest(q);message=tool('propose',proposed);
     }else message={content:'Черновик готов. Решение принимается в карточке.'};
   }else{
     if(user.startsWith('Клиент')){
       if(last.role==='user')message=tool('registerPromise',{payer:'Колос',amountMinor:25000,currency:'BYN',date:'завтра'});
       else {
         assert.ok(prompt.includes('"kind":"promiseReview"'));assert.ok(!prompt.includes('ticket'));
         assert.ok(prompt.includes('"actions":["Записать план-поступление","Отменить"]'));assert.ok(!prompt.includes('Отклонить'));
         promiseFinals++;
         message={content:promiseFinals===1?'Чтобы подготовить карточку обещания, мне нужны реквизиты поручения: от какого счёта ООО «Колос» поступит платёж, номер и дата договора (если есть), а также назначение платежа. Уточните эти данные — и я сразу зарегистрирую обещание на 250,00 BYN к завтрашнему дню.':'Карточка готова. Чтобы записать план-поступление, нажмите «Записать план-поступление». Для отказа выберите «Отклонить».'};
       }
       return Response.json({choices:[{message}]});
     }
     assert.ok(['да','подтверди'].includes(user));assert.equal(q.tools,undefined);assert.equal(q.tool_choice,'none');
     assert.ok(prompt.includes('"kind":"paymentDecision"'));assert.ok(prompt.includes('"pendingInThisChat":1'));
     message={content:'Черновик ожидает решения. Используйте кнопку «Подтвердить» в карточке.'};
   }
   return Response.json({choices:[{message}]});
 };
 const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
 const jar={};async function post(body){
   const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,'Content-Type':'application/json',Cookie:Object.values(jar).join('; ')},body:JSON.stringify(body)});
   for(const line of res.headers.getSetCookie()){const cookie=line.split(';')[0];jar[cookie.split('=')[0]]=cookie}
   const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;
 }
 const chatId=(await post({action:'newChat'})).chat.id;
 const ask=(message,extra={})=>post({action:'chat',chatId,requestId:crypto.randomUUID(),message,...extra});
 const d=await ask('Оплати'),p=d.payeeDirectory.payees[0];assert.equal(directoryFinals,2);assert.equal(d.message,'Выберите получателя из списка.');
 await ask('Выбираю получателя: '+p.name+' ('+p.id+')',{selection:{listId:d.payeeDirectory.listId,id:p.id}});
 const before=await post({action:'getOverview'}), draft=await ask('12 BYN с основного');
 assert.equal(draft.draft.payeeId,p.id);assert.equal(proposed.amountMinor,1200);
 const notice=await ask('подтверди');assert.equal(notice.source,'model');assert.deepEqual(notice.actionLog,['status_read']);
 assert.deepEqual((await ask('да')).actionLog,['status_read']);
 assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
 const previous=(await post({action:'listPromises'})).records;
 const promise=await ask('Клиент Колос обещал заплатить 250 BYN завтра');
 assert.equal(promiseFinals,2);assert.ok(promise.promiseReview);
 assert.match(promise.message,/нажмите «Записать план-поступление». Для отказа выберите «Отменить»/u);
 assert.deepEqual((await post({action:'listPromises'})).records,previous);
});

test('dashboard reads the monthly cash flow with the session read token and tolerates a chart outage',async t=>{
 const serviceKey='s'.repeat(32);
 const ledger=bank({filename:':memory:',serviceKey,approvalKey:'a'.repeat(32),seed:()=>2});
 const env={BANK_URL:await listen(ledger),BANK_SERVICE_KEY:serviceKey,SESSION_SECRET:'x'.repeat(32),SESSION_DB:':memory:'};
 t.after(()=>ledger.close());
 const chart={month:'2026-12',start:'2026-12-01',endInclusive:'2026-12-31',today:'2026-12-01',zone:'Europe/Minsk',
   method:'test fixture',accounts:[{accountId:'main',accountName:'Основной',currency:'BYN',currentBalanceMinor:10000,days:[{
     date:'2026-12-01',actualIncomingMinor:0,actualOutgoingMinor:100,actualCloseMinor:10000,expectedIncomingMinor:200,
     estimatedOutgoingMinor:50,projectedCloseMinor:10150}]}]};
 let accountsToken,chartToken,chartReads=0,chartStatus=200;
 const transport=(url,options)=>{
   if(new URL(url).pathname==='/v1/accounts')accountsToken=options.headers.Authorization;
   if(new URL(url).pathname==='/v1/monthly-cashflow'){
     assert.equal(options.method,'GET');assert.equal(options.body,undefined);
     chartReads++;chartToken=options.headers.Authorization;
     return Promise.resolve(Response.json(chartStatus===200?chart:{error:'unavailable'},{status:chartStatus}));
   }
   return fetch(url,options);
 };
 const server=app(makeHandler(env,transport));env.APP_ORIGIN=await listen(server);t.after(()=>server.close());
 let cookie='';
 async function overview(){
   const res=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',Cookie:cookie},
     body:JSON.stringify({action:'getOverview'})});
   if(res.headers.has('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];
   assert.equal(res.status,200);return res.json();
 }
 const {monthlyCashflow,...cards}=await overview();assert.deepEqual(monthlyCashflow,chart);
 assert.ok(accountsToken && accountsToken!==('Bearer '+serviceKey));assert.equal(chartToken,accountsToken);
 assert.ok(cards.accounts.length && cards.transactions.length);
 for(const status of [404,503]){
   chartStatus=status;assert.deepEqual(await overview(),{...cards,monthlyCashflow:null});
 }
 assert.equal(chartReads,3);
});

test('chat reports complete model rounds and bounded numeric usage in Server-Timing',async t=>{
 const {start}=await import('../../scripts/loopback.mjs');
 let mode='tool',calls=0;
 const model=async()=>{
   ++calls;
   if(mode==='rate')return new Response(null,{status:429});
   if(mode==='network')throw Error('private-provider-error');
   if(mode==='invalid')return new Response('{');
   const message=calls===1
     ? {tool_calls:[{id:'timed',type:'function',function:{name:'accounts',arguments:'{}'}}]}
     : {content:'Остатки проверены.'};
   const usage=calls===1?{prompt_tokens:81,completion_tokens:10,prompt_tokens_details:{cached_tokens:0},
     completion_tokens_details:{reasoning_tokens:4},private_field:'private-usage'}:
     {prompt_tokens:'private-usage',completion_tokens:-1};
   const bytes=new TextEncoder().encode(JSON.stringify({choices:[{message}],usage}));
   return new Response(new ReadableStream({async pull(controller){
     await new Promise(resolve=>setTimeout(resolve,30));
     controller.enqueue(bytes);controller.close();
   }}));
 };
 const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
 const cookies=new Map();
 async function post(body){
   const response=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,
     'Content-Type':'application/json',Cookie:[...cookies.values()].join('; ')},body:JSON.stringify(body)});
   for(const cookie of response.headers.getSetCookie()){
     const pair=cookie.split(';')[0];cookies.set(pair.split('=')[0],pair);
   }
   const timing=response.headers.get('server-timing');
   const metrics=new Map((timing?.split(', ')||[]).map(metric=>{
     const match=/^([a-z0-9]+);dur=(\d+\.\d)(?:;desc="([\w =]+)")?$/.exec(metric);
     assert.ok(match);return [match[1],{ms:Number(match[2]),description:match[3]}];
   }));
   return {status:response.status,data:await response.json(),metrics};
 }
 const created=await post({action:'newChat'});assert.equal(created.metrics.size,0);
 const ask=()=>post({action:'chat',message:'баланс',chatId:created.data.chat.id,requestId:randomUUID()});
 const success=await ask();assert.equal(success.status,200);assert.equal(calls,2);
 const {metrics}=success;
 assert.deepEqual([...metrics.keys()],['chat','jev','model','bank','redis','model1','model2']);
 assert.equal(metrics.get('model').description,'2 calls');
 assert.equal(metrics.get('model1').description,'input=81 output=10 cached=0 reasoning=4');
 assert.equal(metrics.get('model2').description,undefined);
 for(const name of ['model1','model2'])assert.ok(metrics.get(name).ms>=25,'includes delayed response body');
 assert.ok(Math.abs(metrics.get('model').ms-metrics.get('model1').ms-metrics.get('model2').ms)<0.2);
 assert.ok(metrics.get('chat').ms>=metrics.get('model').ms);
 for(const name of ['bank','redis'])assert.match(metrics.get(name).description,/^[1-9]\d* calls summed$/);
 for(mode of ['rate','network','invalid']){
   const error=await ask();
   assert.equal(error.status,503);assert.match(error.data.code,/^model_/);
   assert.equal(error.metrics.get('model').description,'1 calls');assert.equal(error.metrics.get('model1').description,undefined);
 }
 const rejected=await post({action:'chat',message:''});
 assert.equal(rejected.status,400);assert.equal(rejected.metrics.get('model').description,'0 calls');
 assert.equal((await post({action:'getOverview'})).metrics.size,0);
});

test('empty reservations and legacy blank index rows stay out of every archive page',async t=>{
 const {chatHistory}=await import('./chat-history.js');
 const redis=fixtureRedis();t.after(redis.expire);
 const owner=randomUUID(),key='vadarod:history:v2:local:'+owner;
 const store=chatHistory(redis.env,(_,o)=>redis.request(o),owner);
 const stamp=new Date().toISOString();
 const ids=Array.from({length:7},()=>randomUUID());
 const index=ids.map((id,i)=>({id,title:'Старая тема '+i,updatedAt:stamp}));
 const hset=['HSET',key,'index',JSON.stringify(index)];
 for(const [i,id] of ids.entries())hset.push(id,i%2?JSON.stringify([{id:randomUUID(),user:'Вопрос '+i,assistant:'Ответ'}]):'[]');
 await redis.request({body:JSON.stringify(hset)});
 const blank=await store.create();
 assert.deepEqual((await store.read(blank.id,0)).messages,[]);
 assert.deepEqual((await store.read(ids[0],0)).messages,[]);
 assert.deepEqual((await store.list(0,2)).chats.map(row=>row.id),[ids[1],ids[3]]);
 assert.deepEqual((await store.list(2,2)).chats.map(row=>row.id),[ids[5]]);
 assert.equal((await store.list(2,2)).nextCursor,undefined);
 const requestId=randomUUID();
 assert.deepEqual(await Promise.all(Array.from({length:4},()=>store.accept(ids[0],requestId,'Первое сообщение'))),[1,1,1,1]);
 assert.equal(await store.accept(ids[0],requestId,'Другой запрос'),-2);
 const waiting=await store.read(ids[0],0,true);
 assert.equal(waiting.chat.title,'Первое сообщение');assert.equal(waiting.chats[0].id,ids[0]);
 assert.deepEqual(waiting.messages,[{role:'user',text:'Первое сообщение'}]);
 assert.deepEqual(await Promise.all(Array.from({length:4},()=>store.append(ids[0],requestId,'Первое сообщение',{message:'Ответ получен'}))),[true,true,true,true]);
 assert.equal((await store.read(ids[0],0)).messages.length,2);
});

test('first accepted message is visible during model work and an upstream error completes that same turn',async t=>{
 const {start}=await import('../../scripts/loopback.mjs');
 let arrived,release;
 const started=new Promise(resolve=>arrived=resolve),gate=new Promise(resolve=>release=resolve);
 const demo=await start(0,{model:async()=>{arrived();await gate;return new Response(null,{status:502})}});
 t.after(demo.close);
 const jar=new Map();
 async function post(body){
   const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{origin:demo.url,'content-type':'application/json',cookie:[...jar.values()].join('; ')},body:JSON.stringify(body)});
   for(const value of res.headers.getSetCookie()){const cookie=value.split(';')[0];jar.set(cookie.split('=')[0],cookie)}
   return [res.status,await res.json()];
 }
 const [, {chat}]=await post({action:'newChat'});
 assert.deepEqual(await post({action:'listChats'}),[200,{chats:[]}]);
 const body={action:'chat',chatId:chat.id,requestId:randomUUID(),message:'Мой первый вопрос'};
 const pending=post(body);
 try{
   await Promise.race([started,pending.then(([status])=>assert.fail('provider was not reached: '+status))]);
   const [,list]=await post({action:'listChats'});assert.deepEqual(list.chats.map(row=>[row.id,row.title]),[[chat.id,body.message]]);
   const [,archive]=await post({action:'getChat',chatId:chat.id});
   assert.deepEqual(archive.messages,[{role:'user',text:body.message}]);
 }finally{release()}
 const [status,failure]=await pending;assert.equal(status,503);assert.equal(failure.historySaved,true);
 const [,archive]=await post({action:'getChat',chatId:chat.id});assert.deepEqual(archive.messages,[{role:'user',text:body.message},{role:'notice',text:failure.error}]);
 await post(body);assert.deepEqual((await post({action:'getChat',chatId:chat.id}))[1].messages,archive.messages);
});

test('incomplete promise stays in its own chat after a malformed model clarification',async t=>{
 const {start}=await import('../../scripts/loopback.mjs');
 const startText='Добавь обещание, мне должны выплатить 100 бун 12 декабря';
 const payer='Ромашка',firstId=crypto.randomUUID();
 let rejectedTools=0;
 const model=(_url,options)=>{
   const {messages,tools,tool_choice}=JSON.parse(options.body),last=messages.at(-1);
   const phrase=messages.findLast(m=>m.role==='user').content;
   const call={id:'preview',type:'function',function:{name:'registerPromise',arguments:JSON.stringify({payer,amountMinor:10000,currency:'BYN',date:'12 декабря'})}};
   let message;
   if(phrase===startText){
     assert.equal(tool_choice,'none');assert.equal(tools,undefined);
     rejectedTools++;message={tool_calls:[call]};
   }else if(last.role==='tool')message={content:'Проверьте карточку, затем примите решение.'};
   else if(tool_choice?.function?.name==='registerPromise')message={tool_calls:[call]};
   else message={content:'Что нужно сделать?'};
   return Response.json({choices:[{message}]});
 };
 const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
 const jar=new Map();
 async function action(body){
   const response=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,'Content-Type':'application/json',Cookie:[...jar.values()].join('; ')},body:JSON.stringify(body)});
   for(const cookie of response.headers.getSetCookie()){const pair=cookie.split(';')[0];jar.set(pair.split('=')[0],pair)}
   const data=await response.json();assert.equal(response.status,200,JSON.stringify(data));return data;
 }
 const [a,b]=[(await action({action:'newChat'})).chat.id,(await action({action:'newChat'})).chat.id];
 const ask=(chatId,message,requestId=crypto.randomUUID())=>action({action:'chat',chatId,message,requestId});
 const initial=await action({action:'listPromises'});
 const clarification=await ask(a,startText,firstId);
 assert.equal(clarification.code,'promise_clarification');assert.match(clarification.error,/кто|плательщик/iu);
 assert.equal(rejectedTools,2);assert(!clarification.promiseReview);
 assert(!(await ask(b,payer)).promiseReview);
 await action({action:'getChat',chatId:a});
 const completed=await ask(a,payer);
 assert.equal(completed.promiseReview.terms.payer,payer);
 assert.equal(completed.promiseReview.terms.amountMinor,10000);
 assert(!(await ask(a,startText,firstId)).promiseReview);
 assert.deepEqual((await action({action:'listPromises'})).records,initial.records);
});

test('assistant rejects embedded private promise and counterparty context but delivers public Markdown and code',async t=>{
 const {containsModelInstructions}=await import('./action-narration.js');
 const {collectionPrompt}=await import('./promise-collection.js');
 const {counterpartyPrompt}=await import('./counterparty-intent.js');
 const {start}=await import('../../scripts/loopback.mjs');
 const chosen={payer:'Василёк',amountMinor:10000,currency:'BYN',date:'завтра'};
 const envelope=collectionPrompt({terms:chosen,missing:[],ambiguous:[],complete:true});
 const form=counterpartyPrompt({name:chosen.payer,mode:'promise'});
 const markdown='| Плательщик | Сумма |\n|---|---:|\n| Василёк | 100 BYN |\n\n'+
   '```json\n{"payer":"Василёк","amount":100,"currency":"BYN"}\n```';
 const visible=obj=>'Проверьте данные в карточке.\n\n```json\n'+JSON.stringify(obj,null,2)+'\n```\n\nВы можете продолжить.';
 for(const context of [envelope,envelope.promiseCollection,form,counterpartyPrompt(null),{counterpartyForm:form.counterpartyForm},
   {counterpartySavedByThisRequest:false},{promiseRegisteredByThisRequest:false},{payerInstruction:'Спроси имя'}]){
   assert.ok(containsModelInstructions(visible(context)),JSON.stringify(context));
 }
 assert.ok(containsModelInstructions('Нужно запросить только недостающие поля. Не показывай коды и технические названия.'));
 assert.ok(containsModelInstructions('Не упоминай технические коды. Сообщи пользователю, какие данные нужны.'));
 assert.ok(containsModelInstructions(JSON.stringify(JSON.stringify(envelope))));
 assert.ok(containsModelInstructions(visible(form).replaceAll('"','&quot;')));
 for(const answer of [markdown,'```js\nconst options = {instruction: "Введите имя", name: "Иван"};\n```',
   'Код буквенно-цифровой. Имя компании — «promiseCollection».']){
   assert.equal(containsModelInstructions(answer),false,answer);
 }
 let calls=0;
 const model=(_url,options)=>{
   const request=JSON.parse(options.body);
   if(++calls===2){
     assert.ok(!request.messages.some(m=>m.role==='assistant' && m.content?.includes('promiseCollection')));
     assert.equal(request.messages.at(-1).role,'system');
   }
   return Response.json({choices:[{message:{content:calls===1?visible(envelope):markdown}}]});
 };
 const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
 const response=await fetch(demo.url+'/api/chat',{headers:{Origin:demo.url,'Content-Type':'application/json'},method:'POST',
   body:JSON.stringify({action:'chat',message:'Покажи пример таблицы с плательщиком и суммой, затем пример в JSON.'})});
 const reply=await response.json();
 assert.equal(response.status,200,reply.error);assert.equal(calls,2);
 assert.equal(reply.source,'model');assert.equal(reply.message,markdown);
});

test('the last verified transfer field creates exactly one pending bank draft even if the model only claims it appeared',async t=>{
  const {start}=await import('../../scripts/loopback.mjs');
  const required=[],settled=[];let clickNarration;
  const message=(name,args)=>({role:'assistant',tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  const model=(_url,options)=>{
    const {messages,tool_choice}=JSON.parse(options.body),tool=tool_choice?.function?.name;
    const prompt=messages.findLast(m=>m.role==='user').content;
    const evidence=messages.map(m=>{try{return JSON.parse(m.content)}catch{return {}}});
    const result=evidence.find(m=>m?.verifiedBankResult)?.verifiedBankResult;
    let reply;
    if(result){
      settled.push(result.status || result.validation);
      reply={role:'assistant',content:result.status==='pending_human_review'?'Проверьте карточку перевода.':'Остатка на счёте недостаточно.'};
    }else if(prompt==='создай документ'){
      reply={role:'assistant',content:'Выберите тип документа из справочника и откройте форму.'};
    }else if(clickNarration && prompt.startsWith('Выбираю получателя')){
      reply={role:'assistant',content:clickNarration==='invalid'?null:'Кому перевести? Выберите получателя из списка.'};
    }else if(tool==='propose'){
      required.push(prompt);
      if(prompt==='7500 BYN')reply=message('propose',{accountId:'reserve',currency:'BYN',amountMinor:1,payeeId:'p0'});
      else if(prompt.startsWith('999999'))reply=message('confirm',{ticket:'unrelated'});
      else reply={role:'assistant',content:'Черновик для Кружка «Оттиск» уже появился.'};
    }else if(tool==='collect')reply=message('collect',{mode:'update'});
    else if(tool==='payees' || prompt==='Оплати' && !messages.some(m=>m.role==='tool'))reply=message('payees',{offerSelection:true});
    else reply={role:'assistant',content:'Уточните оставшиеся условия перевода.'};
    return Response.json({choices:[{message:reply}]});
  };
  const redis=fixtureRedis();
  const demo=await start(0,{model,redis,seed:()=>42});t.after(demo.close);
  const jar=new Map();
  const cookie=()=>[...jar.values()].join('; ');
  async function post(data,status=200){
    const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,'Content-Type':'application/json',Cookie:cookie()},body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const value=await res.json();assert.equal(res.status,status,JSON.stringify(value));return value;
  }
  async function activity(view){return (await (await fetch(demo.url+'/api/activity?view='+view,{headers:{Cookie:cookie()}})).json())[view]}
  const before=await post({action:'getOverview'}),ledger=await activity('transactions');
  for(const [steps,expected,expectedPayee='Кружок «Оттиск»'] of [
    [['7к','нет, пусть будет 7500 BYN','с основного','select'],750000],
    [['select','с основного','7500 BYN'],750000],
    [['select','переведи 38 руб. с основного счёта'],3800],
    [['select','expire','переведи 39 руб. с основного счёта'],3900],
    [['select','сумма: 12,75 руб.','счёт списания — Основной'],1275],
    [['select','поправка: получатель — Бумага «Крапинка»','с основного','22 BYN'],2200,'Бумага «Крапинка»'],
    [['с основного','select','999999 BYN'],null],
  ]){
    const chatId=(await post({action:'newChat'})).chat.id;
    const ask=(text,extra={})=>post({action:'chat',chatId,requestId:randomUUID(),message:text,...extra});
    let result=await ask('Оплати'),directory=result.payeeDirectory;
    const previous=(await activity('pending')).length;
    let click;
    for(const step of steps){
      if(step==='select'){
        const p=directory.payees.find(p=>p.id==='p21');assert(p);
        click={action:'chat',chatId,requestId:randomUUID(),message:'Выбираю получателя: '+p.name+' ('+p.id+')',selection:{id:p.id,listId:directory.listId}};
        clickNarration=expected===3800?'wrong':expected===3900?'invalid':undefined;
        result=await post(click);
        clickNarration=undefined;
      }else if(step==='expire')await redis.elapse();
      else result=await ask(step);
      directory=result.payeeDirectory || directory;
    }
    assert.equal(result.draft?.amountMinor??null,expected);
    assert(!result.message?.includes('уже появился'));
    if(expected){
      assert.deepEqual([result.draft.payeeId,result.draft.accountId,result.draft.currency,result.draft.status],[directory.payees.find(p=>p.name===expectedPayee).id,'main','BYN','pending']);
      assert(result.actionLog.includes('awaiting_confirmation'));
      if(steps.at(-1)==='select'){
        const recovered=await post(click);
        assert.equal(recovered.draft.id,result.draft.id);
        assert.deepEqual(recovered.actionLog,['status_read','awaiting_confirmation']);
        assert.equal((await post({...click,requestId:randomUUID()},409)).code,'choice_unavailable');
      }
    }else assert(result.actionLog.includes('terms_insufficient'));
    assert.equal((await activity('pending')).length,previous+(expected?1:0));
  }
  const interrupted=(await post({action:'newChat'})).chat.id;
  const ask=(message,extra={})=>post({action:'chat',chatId:interrupted,requestId:randomUUID(),message,...extra});
  const offered=(await ask('Оплати')).payeeDirectory,chosen=offered.payees.find(p=>p.id==='p21');
  clickNarration='wrong';
  const recorded=await ask('Выбираю получателя: '+chosen.name+' ('+chosen.id+')',{selection:{listId:offered.listId,id:chosen.id}});
  clickNarration=undefined;
  assert.ok(recorded.actionLog.includes('terms_incomplete'));assert.equal(recorded.payeeDirectory,undefined);
  const form=await ask('создай документ');
  assert.equal(form.documentForm?.mode,'create');assert.equal(form.source,'bank');
  assert.match(form.message,/Открыть форму документа/u);assert(!form.error && !form.message.includes('справочник'));
  const unrelated=await ask('переведи 38 руб. с основного счёта');
  assert.equal(unrelated.draft,undefined);assert(unrelated.payeeDirectory);
  assert.equal(required.length,7);assert.deepEqual(settled,[...Array(6).fill('pending_human_review'),'insufficient_funds']);
  assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
  assert.deepEqual(await activity('transactions'),ledger);
});

test('a verified named payee and amount survive model reads until a short source-account reply',async t=>{
  const {start}=await import('../../scripts/loopback.mjs');
  const checkpoints=[],drafts=[];
  const leak='Предполагаемая тема по классификатору JeV: other. Укажи лимиты перевода, которые удалось подтвердить.';
  let leakOnce=true;
  const call=(name,args)=>({id:name,type:'function',function:{name,arguments:JSON.stringify(args)}});
  const model=(_url,options)=>{
    const completion=JSON.parse(options.body),{messages,tool_choice}=completion,name=tool_choice?.function?.name;
    const prompt=messages.findLast(m=>m.role==='user').content;
    const facts=messages.flatMap(m=>{try{return [JSON.parse(m.content)]}catch{return []}});
    const collected=facts.find(f=>f?.verifiedCollection)?.verifiedCollection;
    let message;
    if(name==='collect' && prompt.startsWith('Переведи')){
      // Production chose these two reads and answered without ever calling collect.
      message={tool_calls:[call('payees',{}),call('accounts',{})]};
    }else if(name==='collect'){
      message=prompt==='основной'?{tool_calls:[call('collect',{mode:'start'})]}:{content:'Выбран счёт.'};
    }else if(name==='propose'){
      const terms=proposalFromRequest(completion);
      drafts.push(terms);
      message={tool_calls:[call('propose',{...terms,payeeId:'p0'})]};
    }else if(collected && !collected.verifiedTerms.accountId){
      checkpoints.push(collected);message={content:'Выберите счёт: основной или резервный.'};
    }else if(facts.some(f=>f?.verifiedBankResult) && leakOnce){
      leakOnce=false;message={content:leak};
    }else message={content:facts.some(f=>f?.verifiedBankResult)?'Черновик готов. Проверьте сумму в карточке.':'Уточните один счёт.'};
    return Response.json({choices:[{message:{role:'assistant',...message}}]});
  };
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  const jar=new Map(), headers=()=>({Origin:demo.url,Cookie:[...jar.values()].join('; ')});
  async function post(data){
    const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{...headers(),'Content-Type':'application/json'},body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;
  }
  async function activity(view){return (await (await fetch(demo.url+'/api/activity?view='+view,{headers:headers()})).json())[view]}
  const opening=await post({action:'getOverview'}),operations=await activity('transactions');
  const target=operations.find(r=>/^Типография «Демо-\d+»$/u.test(r.payeeName));assert(target);
  const pending=(await activity('pending')).length;
  const open=async()=>(await post({action:'newChat'})).chat.id;
  const ask=(chatId,message)=>post({action:'chat',chatId,requestId:randomUUID(),message});
  for(const [index,[unit,reply]] of [['белорусских рублей','основной'],['рублей в белорусских рублях','с основного'],['рублей','резервный']].entries()){
    const chat=await open(),res=await ask(chat,'Переведи 500 '+unit+' получателю '+target.payeeName);
    assert.deepEqual(res.actionLog,['terms_incomplete']);assert.equal(res.draft,undefined);
    assert.deepEqual(checkpoints.at(-1)?.verifiedTerms,{payeeId:target.payeeId,amountMinor:50000,currency:'BYN'});
    if(index===0){
      const elsewhere=await ask(await open(),'основной');assert.equal(elsewhere.draft,undefined);
      const ambiguous=await ask(chat,'основной или резервный?');assert(!ambiguous.draft);
    }
    const ready=await ask(chat,reply),source=reply==='резервный'?'reserve':'main';
    assert.deepEqual(drafts.at(-1),{accountId:source,payeeId:target.payeeId,amountMinor:50000,currency:'BYN'});
    assert.deepEqual([ready.draft?.payeeName,ready.draft?.accountId,ready.draft?.amountMinor,ready.draft?.status],[target.payeeName,source,50000,'pending']);
    assert(!JSON.stringify(ready).includes('классификатору'));assert(ready.actionLog.includes('awaiting_confirmation'));
    assert.equal((await activity('pending')).length,pending+index+1);
    assert.equal((await ask(chat,reply)).draft,undefined);
  }
  // A skipped collect call on a correction cannot leave 500/90 BYN available for a later source reply.
  const correction=await open();
  await ask(correction,'Переведи 90 BYN получателю '+target.payeeName);
  await ask(correction,'нет, пусть будет 37 BYN');
  const corrected=await ask(correction,'с основного');
  assert.equal(corrected.draft.amountMinor,3700);
  const conflicted=await open();
  await ask(conflicted,'Переведи 90 BYN получателю '+target.payeeName);
  await ask(conflicted,'поправка: 37 или 45 BYN');
  assert.equal((await ask(conflicted,'основной')).draft,undefined);
  assert.equal((await activity('pending')).length,pending+4);
  assert.equal(drafts.length,4);assert.equal(leakOnce,false);
  assert.deepEqual((await post({action:'getOverview'})).accounts,opening.accounts);
  assert.deepEqual(await activity('transactions'),operations);
});

test('opening the directory preserves a fully specified amount and source until the final recipient click',async t=>{
  const {start}=await import('../../scripts/loopback.mjs');
  const seen=[];let failFinal=false;
  const request=(name,args)=>({id:'step',type:'function',function:{name,arguments:JSON.stringify(args)}});
  const model=(_url,options)=>{
    const {messages,tool_choice}=JSON.parse(options.body),name=tool_choice?.function?.name;
    const prompt=messages.findLast(m=>m.role==='user').content;
    const system=messages.flatMap(m=>{try{return [JSON.parse(m.content)]}catch{return []}});
    const fresh=system.find(m=>m?.verifiedCollection)?.verifiedCollection;
    let message;
    if(failFinal && tool_choice==='none' && prompt.startsWith('Выбираю'))message={content:''};
    else if(name==='collect')message={tool_calls:[request('payees',{offerSelection:true})]};
    else if(name==='payees')message={tool_calls:[request('payees',{})]};
    else if(name==='propose'){
      const terms=system.find(m=>m?.verifiedTerms?.payeeId)?.verifiedTerms;
      seen.push(terms);message={tool_calls:[request('propose',terms)]};
    }else if(fresh){assert.deepEqual(fresh.missingFields,['получатель']);message={content:prompt.includes('75 BYN')?'Черновик готов.':'Выберите получателя из списка.'}}
    else message={content:prompt.startsWith('Выбираю')?'Черновик платежа не создан. Для продолжения требуется справочник, выберите получателя.':'Выберите получателя из списка.'};
    return Response.json({choices:[{message:{role:'assistant',...message}}]});
  };
  const redis=fixtureRedis();
  const demo=await start(0,{model,redis,seed:()=>42});t.after(demo.close);
  const jar=new Map(), headers=()=>({Origin:demo.url,Cookie:[...jar.values()].join('; ')});
  async function post(data){
    const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{...headers(),'Content-Type':'application/json'},body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;
  }
  async function activity(view){return (await (await fetch(demo.url+'/api/activity?view='+view,{headers:headers()})).json())[view]}
  const before=await post({action:'getOverview'}),ledger=await activity('transactions');
  const chatId=(await post({action:'newChat'})).chat.id;
  const ask=(message,extra={})=>post({action:'chat',chatId,requestId:randomUUID(),message,...extra});
  const first=await ask('Подготовь перевод 7500 BYN с основного счёта');
  assert.deepEqual(first.actionLog,['terms_incomplete','payees_read']);assert(first.payeeDirectory);assert(!first.draft);
  // A second directory read must not restart this transfer with an empty set of fields.
  const second=await ask('Оплати'),d=second.payeeDirectory,p=d.payees.find(p=>p.id==='p21');assert(p);
  assert.deepEqual(second.actionLog,['payees_read']);
  const result=await ask('Выбираю получателя: '+p.name+' ('+p.id+')',{selection:{listId:d.listId,id:p.id}});
  assert.deepEqual(seen,[{payeeId:p.id,accountId:'main',currency:'BYN',amountMinor:750000}]);
  assert.deepEqual([result.draft.payeeId,result.draft.currency,result.draft.accountId,result.draft.amountMinor,result.draft.status],[p.id,'BYN','main',750000,'pending']);
  assert.deepEqual((await activity('pending')).map(p=>p.id),[result.draft.id]);
  assert.equal(result.source,'bank');assert.match(result.message,/черновик.+готов/iu);
  assert.doesNotMatch(result.message,/не создан|выберите получателя/iu);
  const resultHistory=(await post({action:'getChat',chatId})).messages;
  assert.equal(resultHistory.at(-1).role,'assistant');assert.equal(resultHistory.at(-1).text,result.message);
  const another=(await post({action:'newChat'})).chat.id;
  const askAgain=(message,extra={})=>post({action:'chat',chatId:another,requestId:randomUUID(),message,...extra});
  const fallback=await askAgain('Подготовь перевод 75 BYN с основного счёта');
  assert.equal(fallback.source,'bank');assert.equal(fallback.error,undefined);
  assert.match(fallback.message,/укажите получателя/iu);
  assert.ok(fallback.actionLog.includes('terms_incomplete'));
  assert.equal(fallback.draft,undefined);
  const offered=fallback.payeeDirectory;
  assert.ok(offered.payees.some(row=>row.id===p.id));
  const refresh={action:'refreshPayeeDirectory',chatId:another,questionId:offered.questionId};
  const archived=await post({action:'openArchive',chatId:another,includeIndex:false});
  assert.equal(archived.messages.at(-1).payeeQuestionId,offered.questionId);
  assert.equal(archived.messages.at(-1).role,'assistant');assert.equal(archived.messages.at(-1).text,fallback.message);
  assert(!JSON.stringify(archived).includes(offered.listId));
  async function denied(body,cookie=headers().Cookie){
    const result=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert([404,409].includes(result.status));
  }
  await denied({...refresh,chatId});await denied(refresh,jar.get('varchive'));await denied(refresh,jar.get('vsession'));
  await redis.elapse();
  const expiredClick={action:'chat',chatId:another,requestId:randomUUID(),message:'Выбираю получателя: '+p.name+' ('+p.id+')',selection:{id:p.id,listId:offered.listId}};
  await denied(expiredClick);
  const renewed=(await post(refresh)).payeeDirectory;assert.notEqual(renewed.listId,offered.listId);
  assert.deepEqual((await post({action:'openArchive',chatId:another,includeIndex:false})).messages,archived.messages);
  failFinal=true;
  const final={requestId:randomUUID(),selection:{listId:renewed.listId,id:p.id}},message='Выбираю получателя: '+p.name+' ('+p.id+')';
  const card=await askAgain(message,final);
  assert.equal(card.source,'bank');assert.equal(card.error,undefined);assert.match(card.message,/Черновик на 75,00 BYN готов/);
  const archive=(await post({action:'openArchive',chatId:another,includeIndex:false})).messages;
  assert.equal(archive.at(-1).role,'assistant');assert.equal(archive.at(-1).text,card.message);
  const restored=await askAgain(message,final);
  assert.equal(restored.draft.id,card.draft.id);assert.equal(restored.source,'bank');assert.equal(restored.error,undefined);
  assert.deepEqual(restored.actionLog,['status_read','awaiting_confirmation']);
  assert.deepEqual((await post({action:'openArchive',chatId:another,includeIndex:false})).messages,archive);
  assert.equal((await activity('pending')).length,2);
  await denied(refresh);await denied({...expiredClick,requestId:randomUUID(),selection:{id:p.id,listId:renewed.listId}});
  assert.equal(card.draft.amountMinor,7500);
  assert.equal(card.draft.payeeId,p.id);
  assert(card.actionLog.includes('draft_created'));
  assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
  assert.deepEqual(await activity('transactions'),ledger);
});

test('the accepted archive snapshot survives a stale replica without losing isolation or duplicating the draft',async t=>{
 const {start}=await import('../../scripts/loopback.mjs');
 const redis=fixtureRedis(),originalRequest=redis.request;
 let staleReads=0;
 redis.request=options=>{
   const args=JSON.parse(options.body);
   if(args[0]==='HGET' && args[1].includes(':history:v2:')){staleReads++;return Response.json({result:null})}
   return originalRequest(options);
 };
 const demo=await start(0,{redis,seed:()=>42,model:async()=>Response.json({choices:[{message:{content:'Проверьте карточку перевода.'}}]})});t.after(demo.close);
 function client(){
   const jar=new Map();
   return async body=>{
     const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{origin:demo.url,'content-type':'application/json',cookie:[...jar.values()].join('; ')},body:JSON.stringify(body)});
     for(const cookie of res.headers.getSetCookie()){const pair=cookie.split(';')[0];jar.set(pair.split('=')[0],pair)}
     return [res.status,await res.json()];
   };
 }
 const owner=client(),other=client();
 await owner({action:'getOverview'});
 const [, {chat}]=await owner({action:'newChat'});
 const first={action:'chat',chatId:chat.id,requestId:randomUUID(),message:'Подготовь перевод 5 BYN с основного счёта получателю Бумага «Крапинка»'};
 const [status,created]=await owner(first);
 assert.equal(status,200);assert.equal(created.draft?.amountMinor,500);assert(created.ticket);
 const [,retried]=await owner(first);assert.equal(retried.draft?.id,created.draft.id);
 const [,history]=await owner({action:'getChat',chatId:chat.id});assert.deepEqual(history.messages.map(m=>m.role),['user','assistant']);
 await other({action:'newChat'});
 assert.equal((await other({...first,requestId:randomUUID()}))[0],404);
 assert.equal((await owner({...first,chatId:randomUUID()}))[0],404);
 assert.equal(staleReads,0);
});

test('payment corrections replace the source, retain a rejected source question, and accept a registered UNP',async t=>{
  const {start}=await import('../../scripts/loopback.mjs');
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const model=()=>Response.json({choices:[{message:{role:'assistant',content:'Проверьте реквизиты.'}}]});
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  const cookies=new Map();
  async function post(data){
    const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{origin:demo.url,'content-type':'application/json',
      cookie:[...cookies.values()].join('; ')},body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const pair=entry.split(';')[0];cookies.set(pair.split('=')[0],pair)}
    const reply=await res.json();assert.equal(res.status,200,JSON.stringify(reply));return reply;
  }
  const overview=async()=>(await post({action:'getOverview'})).accounts,before=await overview();
  const open=async()=>(await post({action:'newChat'})).chat.id;
  const ask=(chatId,message)=>post({action:'chat',chatId,requestId:randomUUID(),message});
  const payee='Кружок «Оттиск»';
  for(const correction of ['Нет, с резервного','Не с основного, а с резервного счёта','Не основной, а резервный']){
    const chat=await open();
    await ask(chat,'Подготовь перевод с основного счёта получателю '+payee);
    assert.ok(!(await ask(chat,correction)).draft);
    const final=await ask(chat,'17,77 BYN');
    assert.deepEqual([final.draft?.payeeId,final.draft?.accountId,final.draft?.amountMinor],['p21','reserve',1777]);
  }
  const fx=await open();
  await ask(fx,'Переведи 17,77 BYN получателю '+payee);
  const replaced=await ask(fx,'нет, в долларах с валютного счёта');
  assert.deepEqual([replaced.draft?.accountId,replaced.draft?.currency,replaced.draft?.amountMinor],['usd','USD',1777]);
  const ambiguous=await open();
  await ask(ambiguous,'Подготовь перевод с валютного счёта получателю '+payee);
  const unresolved=await ask(ambiguous,'Не с валютного, а с другого счёта');
  assert.ok(unresolved.actionLog.includes('terms_incomplete'));
  now+=125000;
  const monetary=await ask(ambiguous,'17,77 USD');
  assert.ok(!monetary.draft && !monetary.actionLog.includes('draft_created'));
  const corrected=await ask(ambiguous,'тогда с резервного счёта в BYN');
  assert.deepEqual([corrected.draft?.accountId,corrected.draft?.currency,corrected.draft?.amountMinor],['reserve','BYN',1777]);

  const byUnp=await open();
  const offer=await ask(byUnp,'Переведи 12 BYN с основного счёта');
  const unp='123456789';
  const {payee:created}=await post({action:'createCounterparty',purpose:'payee',listId:offer.payeeDirectory.listId,
    chatId:byUnp,requestId:randomUUID(),name:unp,confirmed:true});
  assert.equal(created.unp,unp);
  const identified=await ask(byUnp,unp);
  assert.deepEqual([identified.draft?.payeeId,identified.draft?.accountId,identified.draft?.amountMinor],[created.id,'main',1200]);
  assert.ok(!identified.payeeDirectory);assert.deepEqual(await overview(),before);
});

test('last payment details force the OpenRouter propose tool with the exact terms written to the bank',async t=>{
  const {start}=await import('../../scripts/loopback.mjs');
  const completions=[];
  const model=(url,options)=>{
    const request=JSON.parse(options.body),name=request.tool_choice?.function?.name;
    completions.push({url,request});
    let message={role:'assistant',content:'Проверьте реквизиты.'};
    if(name){
      const args=name==='propose'?proposalFromRequest(request):{mode:'update'};
      message={role:'assistant',tool_calls:[{id:'route-'+name,type:'function',function:{name,arguments:JSON.stringify(args)}}]};
    }
    return Response.json({choices:[{message}]});
  };
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  const cookies=new Map();
  async function request(path,data){
    const response=await fetch(demo.url+path,{method:data?'POST':'GET',headers:{origin:demo.url,'content-type':'application/json',
      cookie:[...cookies.values()].join('; ')},body:JSON.stringify(data)});
    for(const entry of response.headers.getSetCookie()){const pair=entry.split(';')[0];cookies.set(pair.split('=')[0],pair)}
    const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));return result;
  }
  const post=data=>request('/api/chat',data),activity=view=>request('/api/activity?view='+view);
  const accounts=(await post({action:'getOverview'})).accounts,before=await activity('transactions');
  const recipient='Кружок «Оттиск»',to=' получателю '+recipient,amount=2450;
  const scenarios=[
    {label:'complete in one turn',steps:['Переведи 24,50 BYN с основного счёта'+to],account:'main'},
    {label:'amount last',steps:['Подготовь перевод с основного счёта'+to,'24,50 BYN'],account:'main'},
    {label:'source last',steps:['Переведи 24,50 BYN'+to,'резервный'],account:'reserve'},
    {label:'currency last on unique account',steps:['Переведи 24,50'+to,'в USD'],account:'usd'},
    {label:'name last',steps:['Переведи 24,50 BYN с основного счёта',recipient],account:'main'},
    {label:'picker last',steps:['Переведи 24,50 BYN с основного счёта','picker'],account:'main'},
    {label:'corrected account and final amount',steps:['Подготовь перевод с основного счёта'+to,'Нет, с резервного','24,50 BYN'],account:'reserve'},
    {label:'selected amount after two choices',steps:['Переведи 11 BYN или 24,50 BYN с основного счёта'+to,'24,50 BYN'],account:'main'},
    {label:'no recipient',steps:['Переведи 24,50 BYN с основного счёта']},
    {label:'ambiguous source',steps:['Переведи 24,50 BYN'+to,'Основной или резервный?']},
  ];
  for(const {label,steps,account} of scenarios)await t.test(label,async()=>{
    const {chat}=await post({action:'newChat'}),initial=(await activity('pending')).pending.map(d=>d.id);
    let reply;
    for(const [index,step] of steps.entries()){
      completions.length=0;
      const turn={action:'chat',chatId:chat.id,requestId:randomUUID(),message:step};
      if(step==='picker'){
        const menu=reply.payeeDirectory,payee=menu.payees.find(p=>p.name===recipient);
        turn.message='Выбираю получателя: '+payee.name+' ('+payee.id+')';turn.selection={id:payee.id,listId:menu.listId};
      }
      reply=await post(turn);
      assert.ok(completions.length>0);
      const calls=completions.map(({request})=>request.tool_choice?.function?.name || request.tool_choice);
      if(index+1<steps.length || !account){
        assert(!calls.includes('propose'));assert(!reply.draft && !reply.drafts && !reply.actionLog?.includes('draft_created'));
        assert.deepEqual((await activity('pending')).pending.map(d=>d.id),initial);continue;
      }
      assert.deepEqual(calls,['propose','none']);
      assert.equal(reply.payeeDirectory,undefined);
      for(const {url,request:body} of completions){
        assert.equal(String(url),'https://openrouter.ai/api/v1/chat/completions');
        const forced=body.tool_choice?.function?.name;
        if(forced){
          assert.deepEqual(body.tool_choice,{type:'function',function:{name:forced}});
          assert.deepEqual(body.tools.map(tool=>tool.function.name),[forced]);
        }else assert.equal(body.tools,undefined);
      }
      const terms={payeeId:'p21',accountId:account,currency:account==='usd'?'USD':'BYN',amountMinor:amount};
      const {parameters}=completions.at(-2).request.tools[0].function;
      assert.deepEqual(new Set(parameters.required),new Set(Object.keys(terms)));
      for(const [field,value] of Object.entries(terms))assert.deepEqual(parameters.properties[field].enum,[value]);
      const outcome=completions.at(-1).request.messages.find(m=>m.role==='tool' && m.tool_call_id==='route-propose');
      assert.equal(JSON.parse(outcome.content).status,'pending_human_review');
      assert.equal(reply.actionLog.filter(code=>code==='draft_created').length,1);assert(!reply.actionLog.includes('payees_read'));
      const {draft}=await activity('draft&id='+reply.draft.id);
      assert.equal(draft.status,'pending');
      for(const [field,value] of Object.entries(terms))assert.equal(draft[field],value);
      assert.deepEqual(new Set((await activity('pending')).pending.map(d=>d.id)),new Set([...initial,draft.id]));
    }
  });
  assert.deepEqual((await post({action:'getOverview'})).accounts,accounts);
  assert.deepEqual(await activity('transactions'),before);
});
