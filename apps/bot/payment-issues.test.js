import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
import {makeActivity} from './api/activity.js';
import {emptyTransactions,matchesTransaction} from './public/transaction-search.js';
import {start} from '../../scripts/loopback.mjs';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';
import {draftIssue,issueSummary,localPaymentIssue,ungroundedPaymentError} from './payment-issues.js';

test('a repeated text span is evidence about the instruction, not a previous debit',()=>{
  const issue=localPaymentIssue({validation:'quote_not_unique',item:2});
  assert.equal(issue.draftRequestSent,false);assert.equal(issue.row,2);
  assert(!issueSummary(issue).includes('quote_not_unique'));
  for(const lie of ['Банк вернул quote_not_unique — перевод не уникален','Уже есть списание. Создать дубликат?',
    'В банке уже существует такой перевод.','Деньги уже списаны.','Второй перевод подтверждён.','Банк отклонил поручение.','Укажите назначение платежа.','Какое назначение для каждого платежа?','Назовите номер договора.'])
    assert.equal(ungroundedPaymentError(lie,issue),true,lie);
  assert.equal(ungroundedPaymentError('Не удалось выделить вторую строку. С какого счёта подготовить перевод?',issue),false);
  assert.equal(ungroundedPaymentError('Первая строка — недостаточно средств. Вторая готова.',
    draftIssue([{status:'pending'},{status:'insufficient_funds'}],2)),true);
  assert.equal(ungroundedPaymentError('Строка 1 — черновик готов. Строка 2 — недостаточно средств.',
    draftIssue([{status:'pending'},{status:'insufficient_funds'}],2)),false);
  const ready=draftIssue([{status:'pending'}],1);
  const knownRecipient=localPaymentIssue({missingFields:['сумма']});
  for(const lie of ['Черновик платежа не создан.', 'Запрос на создание черновика не отправлялся.',
    'Сумма 12,00 BYN отображается в черновике. Чтобы продолжить, уточните: какой именно черновик нужно подтвердить?',
    'Для продолжения требуется справочник — пожалуйста, выберите получателя из справочника.'])
    assert.equal(ungroundedPaymentError(lie,ready),true,lie);
  assert.equal(ungroundedPaymentError('Не удалось проверить условия поручения.',knownRecipient),true);
  assert.equal(ungroundedPaymentError('Укажите получателя.',knownRecipient),true);
  assert.equal(ungroundedPaymentError('Какую сумму перевести?',knownRecipient),false);
  const gap=draftIssue([{status:'pending'},{status:'unknown'}],3);
  assert.match(issueSummary(gap),/Строка 3\. Запрос на черновик не отправлялся/);
  assert.equal(ungroundedPaymentError('Все черновики готовы.',gap),true);
});

test('chat reports unreconciled rows, explicit rejection, lost write responses and model failure without inventing debits',async t=>{
  const serviceKey='s'.repeat(32),approvalKey='a'.repeat(32),redis=fixtureRedis();
  async function listen(server){
    server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());return 'http://127.0.0.1:'+server.address().port;
  }
  const bankUrl=await listen(bank({filename:':memory:',serviceKey,approvalKey,seed:()=>42}));
  const env={...redis.env,BANK_URL:bankUrl,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,
    OPENROUTER_API_KEY:'local-test',SESSION_SECRET:'k'.repeat(32),SESSION_DB:':memory:'};
  const sourceRows=['200 BYN с основного счёта получателю p0','400 BYN с резервного счёта получателю p0'];
  const terms=sourceRows.map((quote,i)=>({quote,currency:'BYN',accountId:i?'reserve':'main',payeeId:'p0',amountMinor:i?40000:20000}));
  const result=message=>Response.json({choices:[{message}]});
  let mode,posts,modelWrites,finalCalls,readToken,seen;
  const transport=async(url,o)=>{
    if(url===redis.url)return redis.request(o);
    const {origin,pathname}=new URL(url);
    if(origin===bankUrl){
      if(pathname==='/v1/sessions'){
        const r=await fetch(url,o);readToken=(await r.clone().json()).sessionToken;return r;
      }
      if(o.method==='POST'){
        modelWrites.push(pathname);
        if(pathname==='/v1/drafts' && ++posts===2){
          if(mode==='reject')return Response.json({error:'undocumented_private_failure'},{status:409});
          if(mode==='funds' || mode==='funds_malformed')return Response.json({error:'insufficient_funds'},{status:409});
          if(mode==='lost'){
            const committed=await fetch(url,o);assert(committed.ok);await committed.body.cancel();
            throw new TypeError('response lost after commit');
          }
        }
      }
      return fetch(url,o);
    }
    const p=JSON.parse(o.body);
    if(p.tool_choice!=='none'){
      const items=mode==='invalid'?terms.map(item=>({...item,quote:'получателю p0'})):terms;
      return result({tool_calls:[{id:'p',type:'function',function:{name:'proposeBatch',arguments:JSON.stringify({items})}}]});
    }
    finalCalls++;const tool=p.messages.findLast(m=>m.role==='tool');seen=JSON.parse(tool.content).paymentIssue;
    if(mode==='invalid' && finalCalls===2)return result({content:'Какое назначение для каждого перевода?'});
    if(mode==='invalid')return result({content:'Банк вернул quote_not_unique. Уже есть списание. Создать дубликат?'});
    if(mode==='funds')return result({content:'Строка 1 — черновик готов. Строка 2 — недостаточно средств.'});
    if(mode==='funds_malformed')return result({content:''});
    return new Response(null,{status:503});
  };
  env.APP_ORIGIN=await listen(app(makeHandler(env,transport)));
  async function ask(kind) {
    mode=kind;posts=0;modelWrites=[];finalCalls=0;seen=null;
    const rows=kind==='invalid'?['200 BYN получателю p0','400 BYN получателю p0']:sourceRows;
    const message='Подготовь два перевода: '+rows.join('; ')+'.';
    const response=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json'},
      body:JSON.stringify({action:'chat',requestId:randomUUID(),message})});
    assert.equal(response.status,200);return response.json();
  }
  async function pending(){return (await (await fetch(bankUrl+'/v1/pending-drafts',{headers:{Authorization:'Bearer '+readToken}})).json()).pending}
  const bad=await ask('invalid');
  assert.equal(seen.draftRequestSent,false);assert.equal(posts,0);assert.equal(finalCalls,2);
  assert.equal(bad.source,'bank');assert.doesNotMatch(bad.message,/банк вернул|списание|дубликат|quote_not_unique|назначение/iu);
  assert.match(bad.message,/строк|сопоставить/iu);assert.equal((await pending()).length,0);
  const funds=await ask('funds');
  assert.equal(funds.source,'model');assert.match(funds.message,/недостаточно средств/iu);assert.equal(funds.draft.status,'pending');
  assert.deepEqual(seen.rows.map(r=>r.state),['pending','insufficient_funds']);
  assert.ok(funds.actionLog.includes('draft_rejected'));assert.equal((await pending()).length,1);
  const partial=await ask('funds_malformed');
  assert.equal(partial.source,'bank');assert.equal(partial.error,undefined);
  assert.match(partial.message,/Строка 1.+ожидает/iu);assert.match(partial.message,/Строка 2.+недостаточ/iu);
  assert.equal(partial.draft.status,'pending');assert.equal((await pending()).length,1);
  const lost=await ask('lost');
  assert.equal(lost.source,'system');assert.equal(lost.code,'model_upstream');assert.ok(lost.draft);
  assert.match(lost.error,/Строка 1.+ожидает/);assert.match(lost.error,/Строка 2.+не удалось проверить/iu);
  assert.deepEqual(seen.rows.map(r=>r.state),['pending','unknown']);
  assert.deepEqual(modelWrites,['/v1/drafts','/v1/drafts']);assert.equal((await pending()).length,2);
  const ready=await ask('narration_unavailable');
  assert.equal(ready.source,'bank');assert.equal(ready.error,undefined);assert.match(ready.message,/подтвердите каждый перевод отдельно/iu);
  assert.equal(ready.drafts.length,2);assert.equal((await pending()).length,2);
  const rejected=await ask('reject');
  assert.equal(rejected.draft.status,'pending');assert.match(rejected.error,/отклонил запрос/);
  assert.doesNotMatch(rejected.error,/undocumented|дубликат|недостаточно средств|платёж проведён/iu);assert.equal((await pending()).length,1);
});

test('malformed narration clarifies only the verified missing payment fields while a network failure remains visible',async t=>{
  let failure='malformed',narrations=0;
  const demo=await start(0,{seed:()=>42,model:(_url,options)=>{
    const call=JSON.parse(options.body);
    if(call.tool_choice?.function?.name==='collect')return Response.json({choices:[{message:{tool_calls:[{
      id:'fields',type:'function',function:{name:'collect',arguments:'{"mode":"update"}'}
    }]}}]});
    assert.equal(call.tool_choice,'none');
    const checked=JSON.parse(call.messages.findLast(m=>m.role==='tool').content);
    if(checked.missingFields.length>1)return Response.json({choices:[{message:{content:'Укажите счёт, сумму и валюту.'}}]});
    assert.deepEqual(checked.missingFields,['сумма']);
    assert.deepEqual(checked.verifiedTerms,{accountId:'main',payeeId:'p3',currency:'BYN'});
    narrations++;
    if(failure==='network')throw new TypeError('connection reset');
    return Response.json({choices:[{message:{content:''}}]});
  }});
  t.after(demo.close);
  const jar=new Map();
  async function ask(message){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const reply=await fetch(demo.url+'/api/chat',{headers,method:'POST',body:JSON.stringify({action:'chat',message,requestId:randomUUID()})});
    for(const entry of reply.headers.getSetCookie()){const cookie=entry.split(';')[0];jar.set(cookie.split('=')[0],cookie)}
    assert.equal(reply.status,200);return reply.json();
  }
  await ask('Оплати, пожалуйста, получателю Бумага «Крапинка»');
  const terms='С основного в BYN. Сумму пока не указал.';
  const clarify=await ask(terms);
  assert.equal(clarify.source,'bank');assert.equal(clarify.error,undefined);
  assert.equal(clarify.message,'Укажите сумму перевода.');assert.deepEqual(clarify.actionLog,['terms_incomplete']);assert.ok(!clarify.draft);
  failure='network';
  const unavailable=await ask(terms);
  assert.equal(unavailable.code,'model_network');assert.match(unavailable.error,/Не удалось соединиться с OpenRouter/u);
  assert.equal(narrations,2);
});

test('a fee can exhaust the balance at write time; the same chat can lower the amount and retry',async t=>{
  const serviceKey='s'.repeat(32),approvalKey='a'.repeat(32),redis=fixtureRedis();
  async function listen(server){
    server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());return 'http://127.0.0.1:'+server.address().port;
  }
  const bankUrl=await listen(bank({filename:':memory:',serviceKey,approvalKey,seed:()=>42}));
  let terms,failAt,checkedPosts=0;
  const funds={accountId:'reserve',accountName:'Резервный',amountMinor:4300,currency:'BYN',balanceMinor:4300,feeMinor:15,totalMinor:4315,shortfallMinor:15};
  const transport=async(url,options)=>{
    if(url===redis.url)return redis.request(options);
    if(new URL(url).origin===bankUrl){
      const path=new URL(url).pathname;
      if(options.method==='POST' && path==='/v1/drafts'){
        assert.equal(options.headers['X-Check-Draft-Funds'],'1');checkedPosts++;
        terms=JSON.parse(options.body);
      }
      if(options.method==='POST' && path.endsWith(failAt)){
        if(failAt==='/replace')assert.equal(options.headers['X-Check-Draft-Funds'],'1');
        const quoted=failAt==='/confirm'?{...funds,amountMinor:4200,balanceMinor:4200,totalMinor:4215}:funds;
        return Response.json({error:'insufficient_funds',funds:quoted},{status:409});
      }
      return fetch(url,options);
    }
    const request=JSON.parse(options.body);
    const proposed=request.tool_choice?.function?.name;
    const message=proposed==='collect'?{tool_calls:[{id:'p',type:'function',function:{name:'collect',arguments:'{"mode":"update"}'}}]}:
      request.tool_choice==='none' && failAt==='/v1/drafts'?{content:'Не хватает 300 BYN.'}:
      {content:'Проверьте карточку перевода.'};
    return Response.json({choices:[{message}]});
  };
  const env={...redis.env,BANK_URL:bankUrl,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,
    OPENROUTER_API_KEY:'local-test',SESSION_SECRET:'k'.repeat(32),SESSION_DB:':memory:'};
  env.APP_ORIGIN=await listen(app(makeHandler(env,transport)));
  const jar=new Map();
  async function post(data,status=200){
    const res=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',Cookie:[...jar.values()].join('; ')},body:JSON.stringify(data)});
    for(const entry of res.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const reply=await res.json();assert.equal(res.status,status,JSON.stringify(reply));return reply;
  }
  const chatId=(await post({action:'newChat'})).chat.id;
  const ask=message=>post({action:'chat',chatId,requestId:randomUUID(),message});
  const before=await post({action:'getOverview'});
  failAt='/v1/drafts';
  const refused=await ask('Переведи 43 BYN с резервного счёта получателю Бумага «Крапинка»');
  assert.equal(checkedPosts,1);assert.equal(refused.draft,undefined);assert.deepEqual(refused.funds,funds);
  assert.equal(refused.source,'bank');assert.match(refused.message,/0,15 BYN/);assert.doesNotMatch(refused.message,/300|модел/u);
  failAt=undefined;
  const corrected=await ask('42 BYN');
  assert.equal(checkedPosts,2);
  assert.deepEqual(terms,{accountId:'reserve',payeeId:'p3',currency:'BYN',amountMinor:4200});
  assert.equal(corrected.draft.amountMinor,4200);
  assert.equal(corrected.draft.payeeId,'p3');assert.equal(corrected.draft.status,'pending');
  failAt='/replace';
  const replacement=await post({action:'replaceDraft',ticket:corrected.ticket,terms:{...terms,amountMinor:4300}},409);
  assert.deepEqual(replacement.funds,funds);
  failAt='/confirm';
  const confirmation=await post({action:'confirm',ticket:corrected.ticket},409);
  assert.deepEqual(confirmation.funds,{...funds,amountMinor:4200,balanceMinor:4200,totalMinor:4215});
  assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
});

test('one transfer group cannot silently exceed the shared account balance',async t=>{
  let rows;
  const demo=await start(0,{seed:()=>42,model:(_url,options)=>{
    const call=JSON.parse(options.body);
    const msg=call.tool_choice==='none'?{content:'Строка 1 — черновик готов. Строка 2 — недостаточно средств.'}:
      {tool_calls:[{id:'batch',type:'function',function:{name:'proposeBatch',arguments:JSON.stringify({items:rows})}}]};
    return Response.json({choices:[{message:msg}]});
  }});t.after(demo.close);
  const jar=new Map();
  const post=async data=>{
    const reply=await fetch(demo.url+'/api/chat',{headers:{Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'},method:'POST',body:JSON.stringify(data)});
    for(const entry of reply.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    assert.equal(reply.status,200);return reply.json();
  };
  const before=await post({action:'getOverview'});
  const account=before.accounts.find(a=>a.id==='reserve');
  const half=Math.floor(account.balanceMinor/2)+1;
  rows=['p0','p1'].map(payeeId=>({accountId:'reserve',currency:'BYN',amountMinor:half,payeeId,
    quote:(half/100).toFixed(2)+' BYN с резервного счёта получателю '+payeeId}));
  const chatId=(await post({action:'newChat'})).chat.id;
  const result=await post({action:'chat',chatId,requestId:randomUUID(),message:'Подготовь два перевода: '+rows.map(row=>row.quote).join('; ')+'.'});
  assert.equal(result.draft.payeeId,'p0');assert.equal(result.draft.amountMinor,half);assert.equal(result.drafts,undefined);
  assert.deepEqual(result.fundsRows,[{row:2,funds:{accountId:'reserve',accountName:account.name,currency:'BYN',
    balanceMinor:account.balanceMinor,amountMinor:2*half,feeMinor:0,totalMinor:2*half,shortfallMinor:2*half-account.balanceMinor,paymentCount:2}}]);
  assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
});

test('correcting zero, negative and ambiguous amounts preserves the verified source and payee across turns',async t=>{
  const checked=[];
  const demo=await start(0,{seed:()=>42,model:(_url,options)=>{
    const call=JSON.parse(options.body),name=call.tool_choice?.function?.name;
    const evidence=call.messages.findLast(m=>m.role==='tool');
    const result=evidence?JSON.parse(evidence.content):{};
    let message;
    if(name==='collect')message={tool_calls:[{id:'p',type:'function',function:{name:'collect',arguments:'{"mode":"update"}'}}]};
    else if(result.missingFields){checked.push(result);message={content:'Какую сумму перевести?'}}
    else message={content:'Проверьте карточку перевода.'};
    return Response.json({choices:[{message}]});
  }});t.after(demo.close);
  const jar=new Map();
  async function post(data){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const reply=await fetch(demo.url+'/api/chat',{headers,method:'POST',body:JSON.stringify(data)});
    for(const entry of reply.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const value=await reply.json();assert.equal(reply.status,200,JSON.stringify(value));return value;
  }
  const before=await post({action:'getOverview'});
  for(const amount of ['0','-42','40 или 80','40 BYN либо 80']){
    const chatId=(await post({action:'newChat'})).chat.id;
    const ask=message=>post({action:'chat',chatId,requestId:randomUUID(),message});
    const invalid=await ask('Переведи '+amount+' BYN с резервного счёта получателю Бумага «Крапинка»');
    assert.equal(invalid.draft,undefined);assert.equal(invalid.payeeDirectory,undefined);
    assert.deepEqual(checked.at(-1)?.missingFields,['сумма']);
    assert.deepEqual(checked.at(-1)?.verifiedTerms,{accountId:'reserve',payeeId:'p3',currency:'BYN'});
    const corrected=await ask('поменяй на 42 BYN');
    assert.deepEqual([corrected.draft?.payeeId,corrected.draft?.accountId,corrected.draft?.amountMinor,corrected.draft?.currency,corrected.draft?.status],['p3','reserve',4200,'BYN','pending']);
  }
  assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
});

test('a currency clarification survives a transient bank directory failure without losing the source or amount',async t=>{
  const serviceKey='s'.repeat(32),redis=fixtureRedis();t.after(redis.expire);
  async function listen(server){
    server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());return 'http://127.0.0.1:'+server.address().port;
  }
  const env={...redis.env,BANK_URL:await listen(bank({filename:':memory:',serviceKey,approvalKey:'a'.repeat(32),seed:()=>42})),
    BANK_SERVICE_KEY:serviceKey,OPENROUTER_API_KEY:'local-test',SESSION_SECRET:'k'.repeat(32),SESSION_DB:':memory:'};
  const writes=[];let failures=0,lookups=0,failFromRead=1,failedResource='payees';
  const handler=makeHandler(env,async(url,o)=>{
    if(url===redis.url)return redis.request(o);
    const {origin,pathname}=new URL(url);
    if(origin===env.BANK_URL){
      if(pathname==='/v1/'+failedResource && o.method==='GET'){
        lookups++;
        if(failures>0 && lookups>=failFromRead){failures--;return Response.json({error:'bank_storage_unavailable'},{status:503})}
      }
      if(o.method==='POST' && pathname!=='/v1/sessions')writes.push(pathname);
      return fetch(url,o);
    }
    const {messages,tool_choice}=JSON.parse(o.body),tool=tool_choice?.function?.name;
    if(tool){
      const args=tool==='collect'?{mode:'update'}:{amountMinor:7500,currency:'BYN',accountId:'main',payeeId:'p1'};
      return Response.json({choices:[{message:{tool_calls:[{id:'step',type:'function',function:{name:tool,arguments:JSON.stringify(args)}}]}}]});
    }
    const ready=messages.some(m=>m.content?.includes('pending_human_review'));
    return Response.json({choices:[{message:{content:ready?'Черновик готов.':'Выберите получателя из списка.'}}]});
  });
  env.APP_ORIGIN=await listen(app(handler));
  const cookies=new Map();
  async function post(data){
    const response=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',Cookie:[...cookies.values()].join('; ')},body:JSON.stringify(data)});
    for(const header of response.headers.getSetCookie()){const pair=header.split(';')[0];cookies.set(pair.split('=')[0],pair)}
    return [response.status,await response.json()];
  }
  const chatId=(await post({action:'newChat'}))[1].chat.id;
  const ask=(message)=>post({action:'chat',chatId,requestId:randomUUID(),message});
  assert.equal((await ask('Подготовь перевод с основного счёта'))[0],200);
  assert.equal((await ask('75'))[0],200);
  failures=1;lookups=0;
  const [recovered,question]=await ask('в BYN');assert.equal(recovered,200);assert.equal(lookups,2);
  assert.ok(question.payeeDirectory);assert.deepEqual(question.actionLog,['terms_incomplete','payees_read']);assert.deepEqual(writes,[]);
  failures=2;lookups=0;
  const [unavailable,notice]=await ask('в BYN');assert.equal(unavailable,503);assert.equal(notice.code,'bank_read_unavailable');assert.equal(lookups,2);assert.deepEqual(writes,[]);
  failures=0;
  const payee=question.payeeDirectory.payees.find(person=>person.id==='p1');
  const [ok,review]=await ask('получателю '+payee.name);assert.equal(ok,200);
  assert.deepEqual([review.draft?.payeeId,review.draft?.accountId,review.draft?.amountMinor],['p1','main',7500]);assert.deepEqual(writes,['/v1/drafts']);
  // The full order reads the directory for parsing, then reads it again immediately before proposing.
  const complete=async()=>({action:'chat',chatId:(await post({action:'newChat'}))[1].chat.id,requestId:randomUUID(),message:'Подготовь перевод получателю '+payee.name+' 75 с основного счёта'});
  for(const resource of ['accounts','payees']){
    const request=await complete();failFromRead=2;failedResource=resource;failures=1;lookups=0;writes.length=0;
    const [status,created]=await post(request);assert.equal(status,200,resource);assert.equal(lookups,3);
    assert.deepEqual([created.draft?.payeeId,created.draft?.accountId,created.draft?.amountMinor],['p1','main',7500]);
    const [repeatStatus,same]=await post(request);assert.equal(repeatStatus,200);assert.equal(same.draft?.id,created.draft.id);
    assert.deepEqual(same.actionLog,['status_read','awaiting_confirmation']);assert.deepEqual(writes,['/v1/drafts']);
    const blocked=await complete();lookups=0;failures=2;writes.length=0;
    const [down,reason]=await post(blocked);assert.equal(down,503);assert.equal(reason.code,'bank_read_unavailable');
    assert(!reason.draft);assert.equal(lookups,3);assert.deepEqual(writes,[]);
  }
});

test('empty statement searches, temporary failures and incomplete payments give safe next steps',async t=>{
  const serviceKey='s'.repeat(32),redis=fixtureRedis();t.after(redis.expire);
  async function listen(server){
    server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());return 'http://127.0.0.1:'+server.address().port;
  }
  const bankUrl=await listen(bank({filename:':memory:',serviceKey,approvalKey:'a'.repeat(32),seed:()=>42}));
  const env={...redis.env,BANK_URL:bankUrl,BANK_SERVICE_KEY:serviceKey,OPENROUTER_API_KEY:'local-test',SESSION_SECRET:'k'.repeat(32),SESSION_DB:':memory:'};
  let bankFailure=false,modelFailure=false;
  const bankWrites=[];
  async function request(url,options){
    if(url===redis.url)return redis.request(options);
    if(new URL(url).origin===bankUrl){
      const path=new URL(url).pathname;
      if(options.method==='POST' && path!=='/v1/sessions')bankWrites.push(path);
      if(bankFailure && path==='/v1/transactions')return new Response('private mock diagnostic',{status:500});
      return fetch(url,options);
    }
    if(modelFailure)return new Response('private mock diagnostic',{status:500});
    const body=JSON.parse(options.body),last=body.messages.at(-1),user=body.messages.findLast(m=>m.role==='user').content;
    let message;
    if(last.role==='tool' && user.includes('сравни') && body.messages.filter(m=>m.role==='tool').length===1){
      message={tool_calls:[{id:'recent',type:'function',function:{name:'transactions',arguments:'{}'}}]};
    }else if(last.role==='tool')message={content:user.includes('сравни')?'В одном периоде есть операции.':'Укажите сумму.'};
    else{
      const ledger=user.includes('операции');
      const name=ledger?'transactions':'collect';
      const args=ledger?{payeeName:'Отсутствующий',from:'2026-01-01',to:'2026-12-31'}:{mode:'start'};
      message={tool_calls:[{id:'checked',type:'function',function:{name,arguments:JSON.stringify(args)}}]};
    }
    return Response.json({choices:[{message}]});
  }
  env.APP_ORIGIN=await listen(app(makeHandler(env,request),makeActivity(env,request)));
  const jar=new Map(),cookies=()=>[...jar.values()].join('; ');
  async function post(data){
    const headers={Cookie:cookies(),Origin:env.APP_ORIGIN,'Content-Type':'application/json'};
    const reply=await fetch(env.APP_ORIGIN+'/api/chat',{headers,method:'POST',body:JSON.stringify(data)});
    for(const entry of reply.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    return {status:reply.status,body:await reply.json()};
  }
  async function activity(view){return fetch(env.APP_ORIGIN+'/api/activity?view='+view,{headers:{Cookie:cookies()}})}
  const ask=async message=>{
    const chatId=(await post({action:'newChat'})).body.chat.id;
    return post({action:'chat',chatId,requestId:randomUUID(),message});
  };
  const before=await post({action:'getOverview'}),initial=await (await activity('transactions')).json();
  assert.ok(initial.transactions.length);
  const empty=await ask('Найди операции контрагента Отсутствующий за 2026 год');
  assert.equal(empty.status,200);assert.equal(empty.body.message,emptyTransactions);
  assert.deepEqual(empty.body.actionLog,['transactions_empty']);
  const spoken=await ask('Проверь, были ли операции с 2000-01-01 по 2000-01-02?');
  assert.equal(spoken.body.message,emptyTransactions);
  assert.deepEqual(spoken.body.actionLog,['transactions_empty']);
  const mixed=await ask('А теперь сравни операции за два периода.');
  assert.deepEqual(mixed.body.actionLog,['transactions_empty','transactions_read']);
  assert.equal(mixed.body.message,'В одном периоде есть операции.');
  const reversed=await ask('Найди операции с 2026-12-10 по 2026-12-01');
  assert.match(reversed.body.error,/даты поиска/iu);
  assert.notEqual(reversed.body.error,emptyTransactions);
  assert.ok(!reversed.body.actionLog?.includes('transactions_empty'));
  bankFailure=true;
  const down=await ask('Найди операции контрагента Отсутствующий за 2026 год');
  assert.equal(down.status,503);assert.equal(down.body.code,'bank_read_unavailable');
  assert.match(down.body.error,/Истори[ияю] операций/u);assert.notEqual(down.body.error,emptyTransactions);
  assert.deepEqual(down.body.actionLog,['transactions_unknown']);assert.doesNotMatch(down.body.error,/private/u);
  const failedList=await activity('transactions');
  assert.equal(failedList.status,503);assert.match((await failedList.json()).error,/Обзор/);
  bankFailure=false;modelFailure=true;
  const modelDown=await ask('Найди операции контрагента Отсутствующий');
  assert.equal(modelDown.status,503);assert.equal(modelDown.body.code,'model_upstream');assert.match(modelDown.body.error,/Истори[ияю] операций/u);
  modelFailure=false;
  const missing=await ask('Переведи денег');
  assert.equal(missing.status,200);assert.ok(missing.body.payeeDirectory?.payees.length);
  assert.match(missing.body.message,/кому|получател/iu);assert.match(missing.body.message,/сумм/iu);
  assert.ok(!missing.body.draft);assert.ok(missing.body.actionLog.includes('terms_incomplete'));
  assert.deepEqual(bankWrites,[]);assert.deepEqual((await (await activity('pending')).json()).pending,[]);
  assert.deepEqual((await post({action:'getOverview'})).body.accounts,before.body.accounts);
  assert.deepEqual(await (await activity('transactions')).json(),initial);
});

test('statement filters match payer names and inclusive dates in the Minsk banking calendar',()=>{
  const tx={payeeName:'Мастерская «Лён»',at:'2026-12-01T21:15:00Z'};
  assert.equal(matchesTransaction(tx,{payeeName:'ЛЕН',from:'2026-12-02',to:'2026-12-02'}),true);
  assert.equal(matchesTransaction(tx,{payeeName:'Другой'}),false);
  assert.equal(matchesTransaction(tx,{to:'2026-12-01'}),false);
});

test('only the verified payment is proposed when the provider substitutes the directory or changes the terms',async t=>{
  const proposals=[];
  const wrongTerms={accountId:'reserve',payeeId:'p0',amountMinor:100,currency:'USD'};
  const call=(name,args)=>({id:'step',type:'function',function:{name,arguments:args}});
  const model=(_url,options)=>{
    const {tool_choice,tools,messages}=JSON.parse(options.body),tool=tool_choice?.function?.name;
    let message;
    if(tool==='propose'){
      const [spec]=tools;
      assert.deepEqual(tools.map(t=>t.function.name),['propose']);
      proposals.push(Object.fromEntries(Object.entries(spec.function.parameters.properties).map(([field,rule])=>[field,rule.enum[0]])));
      const responses=[call('payees','{}'),call('propose',JSON.stringify(wrongTerms)),call('propose',wrongTerms)];
      message={tool_calls:[responses[(proposals.length-1)%responses.length]]};
    }else if(tool==='collect'){
      assert.deepEqual(tools.map(t=>t.function.name),['collect']);
      message={tool_calls:[call('payees','{}')]};
    }else if(messages.at(-1)?.role==='user' && messages.at(-1).content.includes('Поправка:'))message={tool_calls:[call('collect','{"mode":"start"}')]};
    else if(messages.some(m=>m.content?.includes('pending_human_review')))message={content:'Проверьте карточку перевода.'};
    else message={content:'Уточните реквизиты.'};
    return Response.json({choices:[{message:{role:'assistant',...message}}]});
  };
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  const jar=new Map();
  async function post(data){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const reply=await fetch(demo.url+'/api/chat',{headers,method:'POST',body:JSON.stringify(data)});
    for(const entry of reply.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const value=await reply.json();assert.equal(reply.status,200,JSON.stringify(value));return value;
  }
  const before=await post({action:'getOverview'}),open=async()=>(await post({action:'newChat'})).chat.id;
  const ask=(chatId,message,extra={})=>post({action:'chat',chatId,requestId:randomUUID(),message,...extra});
  const expected={accountId:'main',payeeId:'p3',amountMinor:4200,currency:'BYN'};
  const direct=await ask(await open(),'Переведи 42 BYN с основного счёта получателю Бумага «Крапинка»');
  const accountLast=await open();
  assert.ok(!(await ask(accountLast,'Переведи 42 BYN получателю Бумага «Крапинка»')).draft);
  const typed=await ask(accountLast,'основной');
  const recipientLast=await open();
  const offer=await ask(recipientLast,'Подготовь перевод 42 BYN с основного счёта');
  const payee=offer.payeeDirectory.payees.find(p=>p.id===expected.payeeId);
  const click={action:'chat',chatId:recipientLast,requestId:randomUUID(),
    message:'Выбираю получателя: '+payee.name+' ('+payee.id+')',selection:{id:payee.id,listId:offer.payeeDirectory.listId}};
  const clicked=await post(click);
  for(const reply of [direct,typed,clicked]){
    assert.equal(reply.draft?.status,'pending',JSON.stringify(reply));
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(k=>[k,reply.draft[k]])),expected);
    assert.deepEqual(reply.actionLog.filter(event=>event==='draft_created'),['draft_created']);
    assert.equal(reply.payeeDirectory,undefined);
  }
  const choiceChat=await open();
  const options=await ask(choiceChat,'Переведи получателю Бумага «Крапинка» с основного 10 BYN. Поправка: 42 BYN.');
  assert.ok(!options.draft);
  assert.ok(!(await ask(choiceChat,'41')).draft);
  const choice=await ask(choiceChat,'42');
  assert.equal(choice.draft?.status,'pending',JSON.stringify(choice));
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(k=>[k,choice.draft[k]])),expected);
  assert.ok(!(await ask(choiceChat,'42')).draft);
  assert.deepEqual(proposals,[expected,expected,expected,expected]);
  assert.equal((await post(click)).draft?.id,clicked.draft.id);
  assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
});
