import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {contourRecordRequest} from './contour-record-reads.js';
import {makeHandler} from './api/chat.js';
import {app} from './server.js';
import {handler} from '../fresh-synthetic-bank/core.mjs';
import {sqliteStore} from '../fresh-synthetic-bank/sqlite-store.mjs';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';

test('keeps filters, ambiguous references and mutation requests in conversational routing',()=>{
  for(const message of ['Покажи первый документ','Прочитай этот документ','Покажи список документов и создай платёж',
    'Не показывай список документов','Какие квитанции за вчера?','Покажи чеки «Лён»','Поставь порог 500 BYN',
    'Какие счета открыты?','Прочитай «Смета» и подпиши её','Как подписать документы?',
    'Переведи 50 BYN','Подпиши «Смета»','Покажи черновики в долларах']){
    assert.equal(contourRecordRequest(message),undefined,message);
  }
});

test('protected chat returns real scoped document, floor, pending and receipt data from the final model response after its structured tool call',async t=>{
  const redis=fixtureRedis(),store=sqliteStore(':memory:'),sessions=new Map();
  const config={VERCEL_ENV:'preview',CONTOUR_ENABLED:'true',CONTOUR_APP_ORIGIN:'https://chat.invalid',
    CONTOUR_BANK_URL:'https://bank.invalid',CONTOUR_BANK_SERVICE_KEY:'s'.repeat(40),CONTOUR_BANK_APPROVAL_KEY:'a'.repeat(40),
    CONTOUR_SESSION_SECRET:'c'.repeat(40),CONTOUR_REDIS_URL:redis.url,CONTOUR_REDIS_TOKEN:'redis',
    CONTOUR_MODEL_ORIGIN:'https://model.invalid',CONTOUR_MODEL_TOKEN:'fixture',CONTOUR_MODEL_ID:'fixture'};
  const ledger=handler({store,serviceKey:config.CONTOUR_BANK_SERVICE_KEY,approvalKey:config.CONTOUR_BANK_APPROVAL_KEY,seed:()=>42});
  t.after(()=>store.close());
  t.after(()=>redis.expire());
  const nativeFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(new URL(url).origin,redis.url);
    const [op,k,v]=JSON.parse(options.body);
    if(op==='GET')return Response.json({result:sessions.get(k)??null});
    assert.equal(op,'SET');sessions.set(k,v);return Response.json({result:'OK'});
  });
  let expected,requests=0,failedPath,omitTool=false,documentReads=0,correctNumberOnRetry=false;
  const transport=async(target,options)=>{
    const url=new URL(target);
    if(url.origin===redis.url)return redis.request(options);
    if(url.origin===config.CONTOUR_BANK_URL){
      assert.ok(['GET','POST'].includes(options.method));
      if(options.method==='POST')assert.equal(url.pathname,'/v1/sessions');
      if(url.pathname==='/v1/documents')documentReads++;
      if(url.pathname===failedPath)return Response.json({error:'bank_down'},{status:500});
      return ledger({url:url.href,method:options.method,headers:new Headers(options.headers),body:options.body?[Buffer.from(options.body)]:[]});
    }
    assert.equal(url.origin,config.CONTOUR_MODEL_ORIGIN);
    const data=JSON.parse(options.body);
    requests++;
    let message;
    if(data.tool_choice==='none'){
      const result=JSON.parse(data.messages.findLast(row=>row.role==='tool').content);
      const previous=data.messages.findLast(row=>row.role==='assistant' && row.tool_calls?.length);
      assert.equal(previous.tool_calls[0].function.name,expected);
      const content=expected==='documents'?result.documents.map(row=>row.title).join(', '):
        expected==='documentDetail'?result.document.number:
        expected==='balanceFloors'?result.accounts.map(row=>row.name).join(', '):
        expected==='receipts'?result.receipts[0].amount:'На подтверждении нет платежей.';
      message={role:'assistant',content:'По вашему вопросу. '+content};
      if(correctNumberOnRetry && expected==='documentDetail'){
        message.content='Я прочитал документ.';correctNumberOnRetry=false;
      }
    }else{
      assert.deepEqual(data.tools.map(t=>t.function.name),[expected]);
      assert.equal(data.tool_choice.function.name,expected);
      const args={};
      if(expected==='documentDetail'){
        args.id=data.tools[0].function.parameters.properties.id.enum[0];
        assert.doesNotMatch(options.body,/Смета на печать каталога/iu);
      }
      message=omitTool?{role:'assistant',content:'Пока нет данных.'}:
        {role:'assistant',content:null,tool_calls:[{id:'read',type:'function',function:{name:expected,arguments:JSON.stringify(args)}}]};
    }
    return Response.json({choices:[{message}]});
  };
  const server=app(makeHandler(config,transport));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(done=>server.close(done)));
  const cookies=new Map();
  async function ask(tool,message){
    expected=tool;
    const response=await nativeFetch('http://127.0.0.1:'+server.address().port+'/api/chat',{method:'POST',
      headers:{origin:config.CONTOUR_APP_ORIGIN,'x-vercel-oidc-token':'test','content-type':'application/json',cookie:[...cookies.values()].join('; ')},
      body:JSON.stringify({action:'chat',message,requestId:randomUUID()})});
    for(const cookie of response.headers.getSetCookie())cookies.set(cookie.split('=')[0],cookie.split(';')[0]);
    return [response.status,await response.json()];
  }
  const checks=[
    ['documents','Покажи список документов','documents_read',/Смета на печать каталога/u],
    ['documentDetail','Прочитай документ «Смета на печать каталога» и назови его номер.','document_read',/СМ-008/u],
    ['balanceFloors','Покажи сохранённые пороги остатков по счетам, включая выключенные.','balance_floors_read',/Резервный/u],
    ['pendingDrafts','Какие платежи из всех моих чатов сейчас на подтверждении?','pending_drafts_read',/подтверждении нет/u],
    ['receipts','Какие квитанции по проведённым переводам доступны в моём банке?','receipts_read',/\d+[.,]\d{2} (?:BYN|USD)/u],
  ];
  for(const [name,text,event,answer] of checks){
    correctNumberOnRetry=name==='documentDetail';
    const [status,body]=await ask(name,text);
    assert.equal(status,200);assert.equal(body.source,'model');assert.match(body.message,/^По вашему вопросу/u);
    assert.deepEqual(body.actionLog,[event]);assert.match(body.message,answer);
  }
  failedPath='/v1/documents';
  const [status,problem]=await ask('documents','Перечисли названия доступных банковских документов.');
  assert.equal(status,503);assert.equal(problem.code,'bank_read_unavailable');
  assert.deepEqual(problem.actionLog,['documents_unknown']);
  assert.equal(requests,checks.length*2+2); // one narration retry, one failed bank read
  failedPath=undefined;omitTool=true;
  const before=documentReads;
  const [missingStatus,missing]=await ask('documents','Покажи список документов');
  assert.equal(missingStatus,503);assert.equal(missing.code,'model_malformed');
  assert.equal(documentReads,before,'A prose-only model response must not cause a bank read');
});
