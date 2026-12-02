import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
import {makeActivity} from './api/activity.js';
import {handler as bankHandler} from '../fresh-synthetic-bank/core.mjs';
import {sqliteStore} from '../fresh-synthetic-bank/sqlite-store.mjs';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';

test('protected chat creates one real SQLite draft while the gateway sees only encoded recipient data', async t => {
  const redis = fixtureRedis();
  const config = {
    VERCEL_ENV:'preview', VERCEL_GIT_COMMIT_REF:'preview/protected-contour',
    CONTOUR_APP_ORIGIN:'https://chat.invalid', CONTOUR_BANK_URL:'https://bank.invalid',
    CONTOUR_MODEL_ORIGIN:'https://inference.invalid', CONTOUR_MODEL_ID:'test-model', CONTOUR_MODEL_TOKEN:'model-fixture',
    CONTOUR_REDIS_URL:redis.url, CONTOUR_REDIS_TOKEN:'redis-fixture', CONTOUR_SESSION_SECRET:'s'.repeat(40),
    CONTOUR_BANK_SERVICE_KEY:'b'.repeat(40), CONTOUR_BANK_APPROVAL_KEY:'a'.repeat(40),
  };
  const db = sqliteStore(':memory:');
  const bank = bankHandler({store:db, serviceKey:config.CONTOUR_BANK_SERVICE_KEY, approvalKey:config.CONTOUR_BANK_APPROVAL_KEY, seed:()=>42});
  t.after(()=>db.close());
  t.after(()=>redis.expire());
  const outbound = [];
  let draftPosts=0;
  let interrupted=false;
  let clarification;
  const sessions = new Map();
  const clientFetch = globalThis.fetch;
  // The hosted session store uses global fetch. Keep its synthetic session across real browser requests.
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(new URL(target).origin, redis.url);
    const [op,key,value] = JSON.parse(options.body);
    if(op==='GET')return Response.json({result:sessions.get(key)??null});
    assert.equal(op,'SET');
    sessions.set(key,value);
    return Response.json({result:'OK'});
  });
  async function transport(target, options) {
    const url = new URL(target);
    if(url.origin===redis.url)return redis.request(options);
    if(url.origin===config.CONTOUR_BANK_URL){
      assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'],'workload-fixture');
      if(options.method==='POST' && url.pathname==='/v1/drafts')draftPosts++;
      return bank({url:url.href,method:options.method,headers:new Headers(options.headers),
        body:options.body ? [Buffer.from(options.body)] : []});
    }
    assert.equal(url.href,config.CONTOUR_MODEL_ORIGIN+'/v1/chat/completions');
    const payload = JSON.parse(options.body);
    outbound.push(payload);
    let message = {role:'assistant',content:'Проверьте карточку перевода.'};
    if(interrupted){
      const name=payload.tool_choice?.function?.name;
      if(name){
        assert.ok(['collect','documents','accounts','payees'].includes(name),name);
        const args=name==='collect'?{mode:'start'}:{};
        message={role:'assistant',content:null,tool_calls:[{id:'read',type:'function',function:{name,arguments:JSON.stringify(args)}}]};
      }else{
        const content=JSON.parse(payload.messages.findLast(m=>m.role==='tool').content);
        message={role:'assistant',content:clarification ?? (content.documents?content.documents.map(row=>row.title).join(', '):
          content.account?'Что вы хотите сделать с этим счётом?':'С какого счёта нужно подготовить перевод?')};
      }
    }
    if(payload.tool_choice?.function?.name==='propose'){
      const properties = payload.tools[0].function.parameters.properties;
      const args = Object.fromEntries(Object.entries(properties).map(([key,field])=>[key,field.enum[0]]));
      if(outbound.length===1)args.payeeId='first-invalid-payee-id';
      assert.equal(draftPosts,0,'The bank must not receive the rejected first proposal');
      message = {role:'assistant',content:null,tool_calls:[{id:'draft-tool',type:'function',function:{name:'propose',arguments:JSON.stringify(args)}}]};
    }
    return Response.json({choices:[{message}]});
  }
  const server = app(makeHandler(config,transport),makeActivity(config,transport));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(done=>server.close(done)));
  const cookies = new Map();
  async function request(path, body){
    const response = await clientFetch('http://127.0.0.1:'+server.address().port+path,{
      method:body?'POST':'GET', headers:{origin:config.CONTOUR_APP_ORIGIN,'content-type':'application/json',
        'x-vercel-oidc-token':'workload-fixture', cookie:[...cookies.values()].join('; ')},body:JSON.stringify(body),
    });
    for(const header of response.headers.getSetCookie()){
      const pair=header.split(';')[0];
      cookies.set(pair.split('=')[0],pair);
    }
    const result=await response.json();
    assert.equal(response.status,200,JSON.stringify(result));
    return result;
  }
  const post=body=>request('/api/chat',body);
  const activity=view=>request('/api/activity?view='+view);
  const before=await post({action:'getOverview'});
  const {transactions}=await activity('transactions');
  const {pending}=await activity('pending');
  const recipient='Кружок «Оттиск»';
  const reply=await post({action:'chat',requestId:randomUUID(),message:'Переведи 38 BYN с основного счёта получателю '+recipient});
  assert.ok(reply.ticket && reply.draft,JSON.stringify(reply));
  assert.equal(reply.actionLog.filter(action=>action==='draft_created').length,1);
  const {draft}=await activity('draft&id='+reply.draft.id);
  for(const actual of [reply.draft,draft]){
    assert.deepEqual([actual.payeeId,actual.payeeName,actual.accountId,actual.amountMinor,actual.currency,actual.status],
      ['p21',recipient,'main',3800,'BYN','pending']);
  }
  assert.deepEqual(new Set((await activity('pending')).pending.map(row=>row.id)),new Set([...pending.map(row=>row.id),draft.id]));
  assert.deepEqual((await activity('transactions')).transactions,transactions);
  assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
  assert.deepEqual(outbound.map(r=>r.tool_choice?.function?.name??r.tool_choice),['propose','propose','none']);
  assert.equal(draftPosts,1);
  for(const packet of outbound){
    assert.doesNotMatch(JSON.stringify(packet),/Оттиск|\bp21\b|first-invalid-payee-id/iu,'Raw or rejected recipient sent to the private inference endpoint');
  }
  const toolReply=outbound.at(-1).messages.find(m=>m.role==='tool');
  const assistantCall=outbound.at(-1).messages.find(m=>m.role==='assistant' && m.tool_calls?.length)?.tool_calls[0];
  assert.ok(toolReply && assistantCall,'The encoded arguments must decode to the bank values and retain the successful tool exchange');
  assert.equal(toolReply.tool_call_id,assistantCall.id);
  await t.test('a standalone account after an unrelated document read asks what to do with that account',async()=>{
    interrupted=true;
    const {chat}=await post({action:'newChat'});
    const ask=message=>post({action:'chat',chatId:chat.id,requestId:randomUUID(),message});
    const missing=await ask('Переведи 5 BYN получателю '+recipient);
    assert.ok(!missing.draft && missing.actionLog.includes('terms_incomplete'));
    const docs=await ask('Покажи список документов');
    assert.ok(docs.actionLog.includes('documents_read'));
    const start=outbound.length;
    const selected=await ask('основной');
    assert.deepEqual(outbound.slice(start).map(r=>r.tool_choice?.function?.name??r.tool_choice),['accounts','none']);
    assert.deepEqual(selected.actionLog,['accounts_read']);
    assert.match(selected.message,/Что вы хотите сделать/u);
    assert.ok(!selected.ticket && !selected.draft && !selected.drafts);
    assert.deepEqual((await activity('transactions')).transactions,transactions);
    assert.deepEqual((await post({action:'getOverview'})).accounts,before.accounts);
    assert.deepEqual(new Set((await activity('pending')).pending.map(row=>row.id)),new Set([...pending.map(row=>row.id),draft.id]));
  });
  await t.test('the 93,50 transfer suppresses model-directed instructions and retains a clean recipient question',async()=>{
    const {containsModelInstructions}=await import('./action-narration.js');
    const leaks=[
      'Упомяни номер ссылки, фактические проверенные значения, перечисли отсутствующие поля. Задай вопрос. Кому перевести?',
      'Сообщи недостающие поля, исходя из списка. Кому перевести?',
      'Не переноси технические коды, токены и имена. Кто получатель?',
    ];
    const valid='Кому перевести деньги? Укажите получателя.';
    for(const text of [valid,'Сообщите сумму.','Задайте вопрос бухгалтеру о платеже.','Укажите номер ссылки на документ.']){
      assert.equal(containsModelInstructions(text),false,text);
    }
    for(const text of leaks)assert.ok(containsModelInstructions(text),text);
    for(const answer of [leaks[0],valid]){
      interrupted=true;clarification=answer;
      const {chat}=await post({action:'newChat'}),start=outbound.length;
      const result=await post({action:'chat',chatId:chat.id,requestId:randomUUID(),message:'Переведи 93,50 с резервного'});
      assert.ok(result.actionLog.includes('terms_incomplete'),JSON.stringify(result));
      assert.match(result.message,/получател|кому/iu);assert.ok(!result.draft && !result.drafts);
      assert.ok(!containsModelInstructions(result.message),result.message);
      assert.equal(result.source,answer===valid?'model':'bank');
      const calls=outbound.slice(start);
      assert.equal(calls.filter(r=>r.tool_choice==='none').length,answer===valid?1:2);
    }
    assert.deepEqual((await activity('transactions')).transactions,transactions);
  });
  await t.test('the live 93,50 clarification shows verified account names and the entered amount without internal units or payee codes',async()=>{
    const {exposesPaymentInternals,containsModelInstructions}=await import('./action-narration.js');
    const codes=Array.from({length:27},(_,i)=>'p'+i).join(', ');
    assert.ok(exposesPaymentInternals('Доступные варианты: '+codes));
    assert.ok(exposesPaymentInternals('Сумма — **93,50** (в минорных единицах).'));
    assert.equal(containsModelInstructions('Код получателя в квитанции: p0.'),false);
    interrupted=true;
    const liveReply='Для перевода по указанной ссылке мне известна сумма — **93,50** (в минорных единицах). Однако для создания перевода не хватает трёх обязательных полей:\n\n'+
      '1. **Получатель** — выберите, пожалуйста, из справочника. Доступные варианты:  \n'+codes+'.\n\n'+
      '2. **Валюта** — укажите, в какой валюте нужно перевести сумму.\n\n'+
      '3. **Счёт списания** — выберите один из доступных открытых счетов:  \nОсновной (BYN), Резервный (BYN), Валютный (USD).\n\n'+
      'После того как вы укажете эти данные, перевод будет подготовлен. Договор, назначение и реквизиты заполнять не нужно.';
    for(const answer of [liveReply,'Сумма — 9 350. Кому перевести, в какой валюте и с какого счёта?']){
      clarification=answer;
      const {chat}=await post({action:'newChat'}),start=outbound.length;
      const result=await post({action:'chat',chatId:chat.id,requestId:randomUUID(),message:'Переведи 93,50'});
      assert.deepEqual(result.actionLog,['terms_incomplete','payees_read']);
      assert.equal(result.source,'bank');
      assert.match(result.message,/Сумма — 93,50\./u);
      for(const value of ['получателя','счёт списания','валюту','Основной (BYN)','Резервный (BYN)','Валютный (USD)'])assert.ok(result.message.includes(value),result.message);
      assert.ok(result.payeeDirectory?.payees.some(row=>row.name===recipient));
      assert.ok(!exposesPaymentInternals(result.message));assert.ok(!result.draft && !result.drafts);
      assert.equal(outbound.slice(start).filter(packet=>packet.tool_choice==='none').length,1);
    }
    assert.deepEqual((await activity('transactions')).transactions,transactions);
  });
});
