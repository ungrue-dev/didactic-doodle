import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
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
          if(mode==='funds')return Response.json({error:'insufficient_funds'},{status:409});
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
  assert.equal(bad.source,'system');assert.doesNotMatch(bad.error,/банк вернул|списание|дубликат|quote_not_unique|назначение/iu);
  assert.match(bad.error,/строк|сопоставить/iu);assert.equal((await pending()).length,0);
  const funds=await ask('funds');
  assert.equal(funds.source,'model');assert.match(funds.message,/недостаточно средств/iu);assert.equal(funds.draft.status,'pending');
  assert.deepEqual(seen.rows.map(r=>r.state),['pending','insufficient_funds']);
  assert.ok(funds.actionLog.includes('draft_rejected'));assert.equal((await pending()).length,1);
  const lost=await ask('lost');
  assert.equal(lost.source,'system');assert.equal(lost.code,'model_upstream');assert.ok(lost.draft);
  assert.match(lost.error,/Строка 1.+ожидает/);assert.match(lost.error,/Строка 2.+не удалось проверить/iu);
  assert.deepEqual(seen.rows.map(r=>r.state),['pending','unknown']);
  assert.deepEqual(modelWrites,['/v1/drafts','/v1/drafts']);assert.equal((await pending()).length,2);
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
  assert.equal(clarify.source,'system');assert.equal(clarify.code,'payment_clarification');
  assert.equal(clarify.error,'Укажите сумму перевода.');assert.deepEqual(clarify.actionLog,['terms_incomplete']);assert.ok(!clarify.draft);
  failure='network';
  const unavailable=await ask(terms);
  assert.equal(unavailable.code,'model_network');assert.match(unavailable.error,/Не удалось соединиться с OpenRouter/u);
  assert.equal(narrations,2);
});
