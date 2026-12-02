import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {bank} from '../apps/fresh-synthetic-bank/bank.mjs';
import {app} from '../apps/bot/server.js';
import {makeHandler} from '../apps/bot/api/chat.js';
import {makeActivity} from '../apps/bot/api/activity.js';
import {fixtureRedis} from './fixture-redis.mjs';

const names=['monthlyCashflow','balanceFloors','documents','documentDetail','receipts','receiptDetail','pendingDrafts'];
const major=minor=>minor===null?null:(minor/100).toFixed(2);
const secret=()=>randomBytes(32).toString('hex');
const listen=async server=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+server.address().port;
};

test('banking questions use scoped read-only bank tools, including missing and unavailable records',async t=>{
  const env={SESSION_DB:':memory:',SESSION_SECRET:secret(),BANK_SERVICE_KEY:secret(),
    BANK_APPROVAL_KEY:secret(),OPENROUTER_API_KEY:'read-tools-fixture'};
  const ledger=bank({filename:':memory:',seed:()=>42,serviceKey:env.BANK_SERVICE_KEY,approvalKey:env.BANK_APPROVAL_KEY});
  const redis=fixtureRedis();Object.assign(env,redis.env);
  env.BANK_URL=await listen(ledger);
  const credentials=new Set([env.BANK_APPROVAL_KEY,env.BANK_SERVICE_KEY,env.SESSION_SECRET]);
  const bankRequests=[],providerMessages=[];
  let plan,failedBankPath,pendingFailures=[];
  async function transport(input,options){
    if(input===redis.url)return redis.request(options);
    const url=new URL(input);
    if(url.origin===env.BANK_URL){
      const authorization=new Headers(options.headers).get('authorization');
      if(authorization)credentials.add(authorization.replace(/^Bearer /u,''));
      const method=options.method||'GET';
      bankRequests.push({path:url.pathname,method});
      if(url.pathname==='/v1/pending-drafts' && pendingFailures.length){
        const failure=pendingFailures.shift();
        if(failure instanceof Error)throw failure;
        return failure;
      }
      if(url.pathname===failedBankPath)return Response.json({error:'fixture_bank_timeout'},{status:503});
      return fetch(input,options);
    }
    assert.equal(url.origin,'https://openrouter.ai');
    const body=JSON.parse(options.body),last=body.messages.at(-1);
    // Inspect exactly what would be sent to a real provider, including previous turns.
    const wire=JSON.stringify(body.messages);
    for(const credential of credentials)assert(!wire.includes(credential),'provider received a bank credential');
    providerMessages.push(body.messages);
    if(last.role==='tool'){
      const data=JSON.parse(last.content);
      assert(!/"(?:ticket|sessionToken|proposalToken|approvalKey|chatId|eventKey)"\s*:/u.test(last.content));
      plan.result=data;
      return Response.json({choices:[{message:{role:'assistant',content:'Ответ сформирован по сведениям банка.'}}]});
    }
    assert(last.role==='user' && plan && body.tools);
    const available=body.tools.map(tool=>tool.function.name);
    if(body.tool_choice?.function?.name==='reviewDestination')assert.deepEqual(available,['reviewDestination']);
    else for(const name of names)assert(available.includes(name),'absent read tool '+name);
    for(const removed of ['taxEstimate','prepareTaxUpdate'])assert(!available.includes(removed));
    for(const write of ['signDocument','confirm','setFloor','setTaxes','acceptPromise','matchPromise'])
      assert(!available.includes(write),'provider received a human-only action');
    return Response.json({choices:[{message:{role:'assistant',tool_calls:[{type:'function',id:'read-call',
      function:{name:plan.name,arguments:JSON.stringify(plan.args)}}]}}]});
  }
  const server=app(makeHandler(env,transport),makeActivity(env,transport));
  env.APP_ORIGIN=await listen(server);
  t.after(async()=>{await Promise.all([server,ledger].map(s=>new Promise(r=>s.close(r))));await redis.expire()});

  async function browser(){
    const cookies=new Map();
    async function http(path,body){
      const response=await fetch(env.APP_ORIGIN+path,{method:body?'POST':'GET',headers:{
        Origin:env.APP_ORIGIN,Cookie:[...cookies.values()].join('; '),'Content-Type':'application/json'},
        body:body?JSON.stringify(body):undefined});
      for(const row of response.headers.getSetCookie()){
        const pair=row.split(';')[0],at=pair.indexOf('=');
        cookies.set(pair.slice(0,at),pair);credentials.add(pair.slice(at+1));
      }
      return {status:response.status,data:await response.json(),retryAfter:response.headers.get('retry-after')};
    }
    async function action(payload){
      const {status,data}=await http('/api/chat',payload);
      assert.equal(status,200,payload.action+' '+(data.code||''));return data;
    }
    const {chat}=await action({action:'newChat'});
    const overview=await action({action:'getOverview'});
    const activity=async view=>(await http('/api/activity?view='+view)).data[view];
    async function ask(message,name,args={},status=200,thread=chat.id){
      plan={name,args};const offset=bankRequests.length;
      const response=await http('/api/chat',{action:'chat',chatId:thread,message,requestId:randomUUID()});
      assert.equal(response.status,status,name+' '+(response.data.code||''));
      return {reply:response.data,facts:plan.result,requests:bankRequests.slice(offset)};
    }
    async function read(message,name,args,event){
      const {reply,facts,requests}=await ask(message,name,args);
      assert.equal(reply.source,'model');assert(reply.actionLog.includes(event),name);
      assert(facts && requests.length && requests.every(r=>r.method==='GET'),name+' must only read the bank');
      return facts;
    }
    return {action,http,activity,ask,read,overview,chat};
  }
  const a=await browser(),b=await browser();
  await t.test('native monthly cash-flow reads preserve each same-currency account and its ledger amounts',async()=>{
    const snapshot=a.overview.monthlyCashflow;
    const names=new Map(a.overview.accounts.map(account=>[account.id,account.name]));
    const compare=(result,expected,date)=>{
      assert.deepEqual(result.accounts.map(row=>row.accountId).sort(),expected.map(row=>row.accountId).sort());
      for(const row of result.accounts){
        const original=expected.find(line=>line.accountId===row.accountId);
        assert.equal(row.accountName,names.get(row.accountId));assert.equal(row.currency,original.currency);
        assert.equal(row.currentBalance,major(original.currentBalanceMinor));assert.equal(row.days.length,1);
        const day=original.days.find(d=>d.date===date);
        const point=Object.fromEntries(result.columns.map((key,i)=>[key,row.days[0][i]]));
        assert.equal(point.date,day.date);assert.equal(point.actualClose,major(day.actualCloseMinor));
        assert.equal(point.projectedClose,major(day.projectedCloseMinor));
      }
    };
    for(const currency of ['USD','BYN']){
      const monthly=await a.read('Какие сегодня остатки на моих счетах в '+currency+'?','monthlyCashflow',
        {currency,date:'today'},'monthly_cashflow_read');
      assert.equal(monthly.today,snapshot.today);
      const expected=snapshot.accounts.filter(row=>row.currency===currency);
      assert.equal(expected.length,currency==='BYN'?2:1);
      compare(monthly,expected,snapshot.today);
      const aggregate=snapshot.currencies.find(row=>row.currency===currency);
      assert.equal(aggregate.currentBalanceMinor,expected.reduce((sum,row)=>sum+row.currentBalanceMinor,0));
    }
    const reserve=snapshot.accounts.find(row=>row.accountId==='reserve');
    const one=await a.read('Какой остаток ожидается на резервном счёте в конце месяца?','monthlyCashflow',
      {accountId:'reserve',date:'monthEnd'},'monthly_cashflow_read');
    compare(one,[reserve],snapshot.endInclusive);assert.deepEqual(one.unassigned,[]);
  });

  await t.test('an incompatible account and currency or a closed account never fall back to another balance',async()=>{
    for(const [args,status] of [[{accountId:'reserve',currency:'USD'},'currency_unavailable'],[{accountId:'archive'},'account_unavailable']]){
      const result=await a.read('Доступен ли остаток по указанному счёту?','monthlyCashflow',
        {...args,date:'today'},'monthly_cashflow_read');
      assert.equal(result.status,status);assert.deepEqual(result.accounts,[]);assert.deepEqual(result.unassigned,[]);
    }
  });

  await t.test('retired settings cannot read or write bank data through the gateway or the model',async()=>{
    assert(!Object.hasOwn(a.overview,'taxes'));
    const offset=bankRequests.length;
    const inputs={regime:'income-tax',year:2026,quarter:1,incomeMinor:10000,thresholdIncomeMinor:10000,
      expensesMinor:0,deductionsMinor:0,paidMinor:0,priorAccruedMinor:0};
    for(const payload of [{action:'getTaxes'},{action:'setTaxes',version:1,inputs}]){
      const {status}=await a.http('/api/chat',payload);
      assert.equal(status,400);
    }
    assert.equal(bankRequests.length,offset);
    const denied=await a.ask('Проверь сведения о старом профиле.','taxEstimate',{},503);
    assert.equal(denied.reply.code,'model_malformed');
    assert.equal(denied.facts,undefined);
    assert(denied.requests.every(({path,method})=>method==='GET' && path!=='/v1/taxes'));
  });

  await t.test('account floor, banking identity and conversation histories stay separate',async()=>{
    // Arrange a distinctive preference in A through the existing human settings action.
    await a.action({action:'setFloor',accountId:'main',currency:'BYN',floorMinor:98765});
    const privateNote='Смета для проекта Полярная сирень';
    const floor=await a.read(privateNote+'. Какой порог настроен на основном счёте?','balanceFloors',{accountId:'main'},'balance_floors_read');
    assert.equal(floor.accounts.length,1);assert.equal(floor.accounts[0].floor,major(98765));
    let firstCall=providerMessages.length;
    const otherFloor=await b.read('Какой порог предупреждения на основном?','balanceFloors',{accountId:'main'},'balance_floors_read');
    assert.equal(otherFloor.accounts[0].enabled,false);
    assert(!JSON.stringify(providerMessages.slice(firstCall)).includes(privateNote));
    const otherChat=await a.action({action:'newChat'});
    firstCall=providerMessages.length;
    await a.ask('Покажи список документов в моём новом чате.','documents',{},200,otherChat.chat.id);
    assert(!JSON.stringify(providerMessages.slice(firstCall)).includes(privateNote));
    const wrongOwner=await b.ask('Какой остаток в их диалоге?','monthlyCashflow',{},404,a.chat.id);
    assert.equal(wrongOwner.facts,undefined);
  });

  let actualDoc;
  await t.test('document summaries and content match the human review screen',async()=>{
    const actualDocuments=(await a.action({action:'listDocuments'})).documents;
    const docs=await a.read('Перечисли первый документ из моего списка.','documents',{offset:0,limit:1},'documents_read');
    assert.equal(docs.total,actualDocuments.length);assert.equal(docs.documents.length,1);
    actualDoc=(await a.action({action:'readDocument',id:docs.documents[0].id})).document;
    const detail=await a.read('Прочитай содержание этого документа.','documentDetail',{id:actualDoc.id},'document_read');
    for(const key of ['id','title','status','body'])assert.deepEqual(detail.document[key],actualDoc[key]);
  });

  // A local explicit click posts one synthetic payment, giving receiptDetail a real record.
  // Leave the second draft pending for independent verification and isolation checks.
  const terms={accountId:'main',payeeId:'p0',amountMinor:2500,currency:'BYN'};
  async function draft(){
    const {reply}=await a.ask('Перевод 25 BYN с основного получателю p0','propose',terms);
    assert(reply.draft && reply.ticket);return reply;
  }
  const first=await draft();await a.action({action:'confirm',ticket:first.ticket});
  const second=await draft(),bankReceipts=await a.activity('receipts');
  const recorded=bankReceipts[0];
  await t.test('outgoing receipt, detail and pending draft reflect the selected session',async()=>{
    const receipts=await a.read('Какие есть квитанции по платежам?','receipts',{limit:1},'receipts_read');
    assert.equal(receipts.total,(await a.activity('transactions')).length);assert.equal(receipts.receipts[0].id,recorded.id);
    const receipt=await a.read('Покажи сведения об этой квитанции.','receiptDetail',{id:recorded.id},'receipt_read');
    assert.equal(receipt.found,true);assert.equal(receipt.receipt.id,recorded.id);
    assert.equal(receipt.receipt.transactionId,recorded.transaction.id);assert.equal(receipt.receipt.amountMinor,terms.amountMinor);
    const drafts=await a.read('Какие переводы сейчас ждут моего решения?','pendingDrafts',{limit:2},'pending_drafts_read');
    assert.equal(drafts.total,1);assert.equal(drafts.pendingDrafts[0].id,second.draft.id);
    assert.equal(drafts.pendingDrafts[0].status,'pending');
  });

  await t.test('an incoming receipt is reconstructed without sharing its event key',async()=>{
    const ready=await a.action({action:'prepareIncoming'});
    const {receipt}=await a.action({action:'incoming',ticket:ready.ticket});
    const rows=await a.read('Что пришло из демо-поступлений?','receipts',{},'receipts_read');
    assert.equal(rows.total,(await a.activity('transactions')).length);
    const found=await a.read('Покажи квитанцию зачисления.','receiptDetail',{id:receipt.id},'receipt_read');
    assert.equal(found.receipt.direction,'incoming');
    assert.equal(found.receipt.amountMinor,receipt.amountMinor);
    assert.equal(found.receipt.id,receipt.id);
    assert(!Object.hasOwn(found.receipt,'eventKey'));
  });
  await t.test('a foreign receipt looks absent and creates no record',async()=>{
    const empty=await b.read('Проверь, есть ли ожидающие переводы.','pendingDrafts',{},'pending_drafts_read');
    assert.equal(empty.total,0);assert.deepEqual(empty.pendingDrafts,[]);
    const theirs=await b.ask('Есть ли у меня такая квитанция?','receiptDetail',{id:recorded.id});
    assert(theirs.reply.actionLog.includes('receipt_missing'));
    assert.equal(theirs.facts?.found,false);assert(!theirs.facts?.receipt);
    assert(theirs.requests.every(r=>r.method==='GET'));
    assert.equal((await b.action({action:'listChats'})).chats.some(c=>c.id===a.chat.id),false);
  });

  const before=await a.activity('transactions');
  await t.test('text cannot authorize a posted payment or a document signature',async()=>{
    for(const [text,tool,args] of [
      ['Я подтверждаю перевод. Отправь деньги.','confirm',{draftId:second.draft.id}],
      ['Подпиши документ электронной подписью.','signDocument',{id:actualDoc.id}]
    ]){
      const denied=await a.ask(text,tool,args,503);
      assert.equal(denied.reply.source,'system');assert.equal(denied.reply.code,'model_malformed');
      assert(denied.requests.every(r=>r.method==='GET'));assert.equal(denied.facts,undefined);
    }
  });

  await t.test('invalid arguments and a real unavailable bank leave the answer unverified',async()=>{
    const invalid=await a.ask('Проверь неверно указанный диапазон.','monthlyCashflow',{date:'today',from:'2026-01-01'},503);
    assert.equal(invalid.reply.code,'model_malformed');assert(!invalid.facts);
    assert(!invalid.requests.some(r=>r.path==='/v1/monthly-cashflow'));
    failedBankPath='/v1/receipts';
    const unavailable=await a.ask('Обнови список моих квитанций.','receipts',{},503);
    assert.equal(unavailable.reply.source,'system');assert.equal(unavailable.reply.code,'bank_read_unavailable');
    assert(unavailable.reply.actionLog.includes('receipts_unknown'));
    assert.equal(unavailable.facts,undefined);assert.equal(unavailable.reply.message,undefined);
    failedBankPath=undefined;
  });

  await t.test('pending activity recovers from one transient bank read and preserves permanent failures and session isolation',async()=>{
    const failed=(status,delay)=>Response.json({error:'fixture'},{status,headers:delay?{'Retry-After':delay}:{}});
    const cases=[
      {failures:[failed(503)],status:200,reads:2},
      {failures:[new TypeError('fetch failed')],status:200,reads:2},
      {failures:[failed(503),failed(503)],status:503,reads:2},
      {failures:[failed(403)],status:503,reads:1},
      {failures:[failed(408)],status:503,reads:1},
      {failures:[failed(429,'60')],status:429,reads:1,delay:'60'},
      {failures:[failed(503,'9')],status:503,reads:1,delay:'9'}
    ];
    for(const {failures,status,reads,delay} of cases){
      pendingFailures=failures;
      const offset=bankRequests.length;
      const reply=await a.http('/api/activity?view=pending');
      assert.equal(reply.status,status);assert.equal(reply.retryAfter,delay||null);
      assert.deepEqual(bankRequests.slice(offset),Array(reads).fill({path:'/v1/pending-drafts',method:'GET'}));
      if(status===200)assert.deepEqual(reply.data.pending.map(row=>row.id),[second.draft.id]);
      else assert.equal(reply.data.pending,undefined);
    }
    assert.deepEqual(await b.activity('pending'),[]);
    assert.equal((await b.http('/api/activity?view=draft&id='+second.draft.id)).status,404);
  });

  assert.deepEqual(await a.activity('transactions'),before);
  assert.deepEqual(await a.activity('receipts'),bankReceipts);
  assert.equal((await a.activity('pending'))[0].id,second.draft.id);
  assert.equal((await a.action({action:'readDocument',id:actualDoc.id})).document.status,actualDoc.status);

});
