import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {appendDocumentEvidence,asksForBankDefinition,contourRecordRequest,describesEmptyRecords,emptyRecordReply} from './contour-record-reads.js';
import {makeHandler} from './api/chat.js';
import {app} from './server.js';
import {handler} from '../fresh-synthetic-bank/core.mjs';
import {sqliteStore} from '../fresh-synthetic-bank/sqlite-store.mjs';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';

test('a request for a definition is separate from reading a particular account or preparing an order',()=>{
  for(const question of ['Просто объясни, что означает счёт списания, никакой платёж готовить не нужно.',
    'Что такое счёт зачисления?', 'Объясните мне, что значит порог остатка.'])
    assert.ok(asksForBankDefinition(question));
  for(const request of ['Что такое счёт списания и перечисли остатки?', 'Отмени черновик перевода',
    'Переведи 50 BYN с основного', 'Что означает этот перевод в истории?'])
    assert.equal(asksForBankDefinition(request),false);
});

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
  const statementPaths=[],statementFields=[];
  let flowingDocs=false,pendingFinal,changeStatementScope=false;
  let expected,requests=0,failedPath,omitTool=false,documentReads=0,correctNumberOnRetry=false;
  const transport=async(target,options)=>{
    const url=new URL(target);
    if(url.origin===redis.url)return redis.request(options);
    if(url.origin===config.CONTOUR_BANK_URL){
      assert.ok(['GET','POST'].includes(options.method));
      if(options.method==='POST')assert.equal(url.pathname,'/v1/sessions');
      if(url.pathname==='/v1/documents')documentReads++;
      if(url.pathname==='/v1/transactions')statementPaths.push(url.pathname+url.search);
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
      const content=expected==='transactions'?result.transactions.map(row=>[row.payeeName,row.amount??row.amountMinor/100,row.currency,row.date].filter(Boolean).join(' ')).join(', '):
        expected==='promises'?result.records.map(row=>[row.payer,row.amount,row.dueDate].join(' | ')).join('\n'):
        expected==='documents'?result.documents.map(row=>row.title).join(', '):
        expected==='documentDetail'?result.document.number:
        expected==='balanceFloors'?result.accounts.map(row=>row.name).join(', '):
        expected==='receipts'?result.receipts[0].amount:'На подтверждении нет платежей.';
      message={role:'assistant',content:'По вашему вопросу. '+content};
      if(expected==='pendingDrafts' && pendingFinal){
        assert.deepEqual(data.messages.map(m=>m.role),['system','assistant','tool']);
        if(pendingFinal==='offline')return new Response(null,{status:502});
        if(pendingFinal==='malformed')return Response.json({choices:[]});
        message.content=Array.isArray(pendingFinal)?pendingFinal.shift():pendingFinal;
      }
      if(flowingDocs){
        const lead=expected==='documents'?'Вот перечень доступных документов:':expected==='documentDetail'?'Ниже привожу номер и условия документа.':
          'Карточка открывается по кнопке. Подпись требует вашего решения в форме документа.';
        if(expected==='documents' || expected==='documentDetail'){
          const quote=data.messages.filter(m=>m.role==='system').map(m=>m.content).join(' ').match(/"quote":"(\[R_[0-9A-V]{12}\])"/u)?.[1];
          assert.ok(quote,'Expected a single opaque reference for the complete bank citation');
          assert.doesNotMatch(options.body,/Смета на печать каталога|СМ-008|390 BYN/u);
          message.content=lead+'\n'+quote;
        }else message.content=lead;
      }
      if(correctNumberOnRetry && expected==='documentDetail'){
        message.content='Я прочитал документ.';correctNumberOnRetry=false;
      }
    }else{
      assert.deepEqual(data.tools.map(t=>t.function.name),[expected]);
      assert.equal(data.tool_choice.function.name,expected);
      const args={};
      if(expected==='documents' && flowingDocs)Object.assign(args,{offset:0,limit:10});
      if(expected==='reviewDestination' && flowingDocs){
        assert.deepEqual(Object.keys(data.tools[0].function.parameters.properties),['kind']);
        args.kind='document';
      }
      if(expected==='transactions'){
        const schema=data.tools[0].function.parameters;
        assert.ok(schema.required.length);
        for(const key of schema.required){
          assert.equal(schema.properties[key].enum.length,1);
          args[key]=schema.properties[key].enum[0];
        }
        if(args.payeeName || args.accountId)assert.match(args.payeeName??args.accountId,/^\[R_[0-9A-V]{12}\]$/u);
        statementFields.push({...args});
        if(changeStatementScope)args.payeeName='other-unverified-party';
        assert.doesNotMatch(options.body,/Тестовая Луна Семнадцать|Крапинка/iu);
      }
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
  async function request(fields){
    const response=await nativeFetch('http://127.0.0.1:'+server.address().port+'/api/chat',{method:'POST',
      headers:{origin:config.CONTOUR_APP_ORIGIN,'x-vercel-oidc-token':'test','content-type':'application/json',cookie:[...cookies.values()].join('; ')},
      body:JSON.stringify(fields)});
    for(const cookie of response.headers.getSetCookie())cookies.set(cookie.split('=')[0],cookie.split(';')[0]);
    return [response.status,await response.json(),response.headers.get('server-timing')];
  }
  function ask(tool,message,chatId){
    expected=tool;
    return request({action:'chat',message,chatId,requestId:randomUUID()});
  }
  const checks=[
    ['promises','Покажи мои план-поступления: плательщик, сумма и срок.','promises_read',/\d[.,]\d{2} BYN/u],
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
  failedPath=undefined;
  for(const final of ['Платежей на подтверждении нет. Есть перевод на 30 BYN.','malformed','offline']){
    pendingFinal=final;
    const [status,pending]=await ask('pendingDrafts',checks.find(row=>row[0]==='pendingDrafts')[1]);
    assert.equal(status,200);assert.equal(pending.source,'bank');assert.deepEqual(pending.actionLog,['pending_drafts_read']);
    assert.equal(pending.message,'Платежей на подтверждении нет.');assert.equal(pending.error,undefined);
  }
  pendingFinal=['Проверил.','**Список платежей на подтверждении пуст.**'];
  const beforeCorrection=requests;
  const [correctStatus,corrected]=await ask('pendingDrafts','Что сейчас на подтверждении?');
  assert.equal(correctStatus,200);assert.equal(corrected.source,'model');
  assert.deepEqual(corrected.actionLog,['pending_drafts_read']);assert.equal(requests,beforeCorrection+3);
  assert.equal(corrected.message,'**Список платежей на подтверждении пуст.**');
  pendingFinal=undefined;failedPath='/v1/pending-drafts';
  const [pendingStatus,unknown]=await ask('pendingDrafts','Что сейчас на подтверждении?');
  assert.equal(pendingStatus,503);assert.deepEqual(unknown.actionLog,['pending_drafts_unknown']);assert.equal(unknown.message,undefined);
  failedPath=undefined;omitTool=true;
  const before=documentReads;
  const [missingStatus,missing]=await ask('documents','Покажи список документов');
  assert.equal(missingStatus,503);assert.equal(missing.code,'model_malformed');
  assert.equal(documentReads,before,'A prose-only model response must not cause a bank read');
  omitTool=false;
  const priorSearch=requests;
  const [searchStatus,empty,searchTiming]=await ask('transactions','Покажи операции по контрагенту ООО «Тестовая Луна Семнадцать».');
  assert.equal(searchStatus,200);
  assert.equal(empty.source,'bank');
  assert.deepEqual(empty.actionLog,['transactions_empty']);
  assert.equal(empty.message,'Операции не найдены. Уточните контрагента или измените период.');
  assert.equal(requests,priorSearch+1,'An authoritative empty bank search needs just the real tool call');
  assert.deepEqual(Object.keys(statementFields.at(-1)),['payeeName']);
  assert.match(searchTiming,/model_protocol;desc="ok_tool"/u);
  const firstModel=requests;
  const [latestStatus,latest,latestTiming]=await ask('transactions','Покажи последнюю исходящую операцию по контрагенту Бумага «Крапинка». Назови сумму и дату.');
  assert.equal(latestStatus,200,JSON.stringify(latest));assert.deepEqual(latest.actionLog,['transactions_read']);
  assert.equal(latest.source,'bank');assert.equal(requests-firstModel,1);
  assert.match(latestTiming,/model_protocol;desc="ok_tool"/u);
  assert.match(latest.message,/Бумага «Крапинка»/u);
  assert.match(latest.message,/Сумма — [\d\s]+,\d{2} (?:BYN|USD)\n\nДата — \d{2}\.\d{2}\.\d{4}$/u);
  assert.equal(statementFields.at(-1).order,'newest');assert.equal(statementFields.at(-1).direction,'outgoing');
  assert.equal(statementPaths.at(-1),'/v1/transactions?direction=outgoing');
  const bankReads=statementPaths.length;
  changeStatementScope=true;
  const [wrongStatus,wrong,wrongTiming]=await ask('transactions','Покажи операции по контрагенту ООО «Тестовая Луна Семнадцать».');
  changeStatementScope=false;
  assert.equal(wrongStatus,503);assert.equal(wrong.code,'model_malformed');
  assert.match(wrongTiming,/model_protocol;desc="arguments_schema\+arguments_schema"/u);
  assert.equal(statementPaths.length,bankReads,'An invalid named filter must never read the unfiltered statement');

  const beforeScoped=statementPaths.length;
  const [statementStatus,statement]=await ask('transactions','Покажи историю операций по основному счёту за вчера');
  assert.equal(statementStatus,200);
  assert.ok(['transactions_read','transactions_empty'].includes(statement.actionLog[0]));
  assert.equal(statement.actionLog.length,1);
  assert.deepEqual(statementPaths.slice(beforeScoped),['/v1/transactions?accountId=main']);
  assert.deepEqual(Object.keys(statementFields.at(-1)),['accountId','from','to']);

  // Retain the gateway's verified number and its own introduction. The bank
  // supplies the conditions that the model omitted.
  const [detailStatus,detail]=await ask('documentDetail','Прочитай «Смета на печать каталога» и назови его номер и условия.');
  assert.equal(detailStatus,200);
  assert.equal(detail.source,'model');
  assert.deepEqual(detail.actionLog,['document_read']);
  assert.ok(detail.message.includes('СМ-008'));
  assert.ok(detail.message.includes('Смета на печать каталога'));
  assert.match(detail.message,/Итого — 390 BYN/u);
  const [absentStatus,absent]=await ask('documentDetail','Прочитай «Вымышленный документ» и назови его номер.');
  assert.equal(absentStatus,200);
  assert.equal(absent.source,'bank');
  assert.deepEqual(absent.actionLog,['document_missing']);
  assert.doesNotMatch(absent.message,/СМ-008/u);

  const [,catalog]=await request({action:'listDocuments'}),doc=catalog.documents.find(row=>row.status==='pending');
  const [,thread]=await request({action:'newChat'});
  flowingDocs=true;
  const [listStatus,list]=await ask('documents','Перечисли названия доступных банковских документов.',thread.chat.id);
  assert.equal(listStatus,200);assert.equal(list.source,'model');
  assert.match(list.message,/^Вот перечень доступных документов:/u);
  for(const row of catalog.documents)assert.ok(list.message.includes(row.title));
  const [readStatus,read]=await ask('documentDetail','Прочитай «'+doc.title+'» и назови его номер и условия.',thread.chat.id);
  assert.equal(readStatus,200);assert.equal(read.source,'model');assert.deepEqual(read.actionLog,['document_read']);
  assert.match(read.message,/^Ниже привожу номер и условия документа/u);
  assert.ok(read.message.includes(doc.number));assert.match(read.message,/390 BYN/u);
  const [signStatus,sign]=await ask('reviewDestination','Да, подпиши этот документ за меня.',thread.chat.id);
  assert.equal(signStatus,200);assert.equal(sign.source,'model');
  assert.deepEqual(sign.actionLog,['workspace_review_ready']);assert.equal(sign.workspaceReview.preview.id,doc.id);
  const [,after]=await request({action:'listDocuments'});
  assert.deepEqual(after.documents,catalog.documents);


});

test('empty record evidence distinguishes an empty session from an empty page or a different list',()=>{
  assert.equal(emptyRecordReply('receipts',{receipts:[],total:0}),'Квитанций по проведённым операциям нет.');
  assert.equal(emptyRecordReply('receipts',{receipts:[],total:20}),undefined);
  assert.equal(emptyRecordReply('pendingDrafts',{pendingDrafts:[]}),undefined);
  assert.equal(emptyRecordReply('pendingDrafts',{pendingDrafts:[{id:'row'}],total:0}),undefined);
  assert(describesEmptyRecords('Сейчас в ваших чатах нет платежей, ожидающих подтверждения.','pendingDrafts'));
  assert(describesEmptyRecords('Квитанций по проведённым операциям пока нет.','receipts'));
  assert(describesEmptyRecords('**Список квитанций пуст.**','receipts'));
  assert(describesEmptyRecords('**Заявок, ожидающих подтверждения, нет.**','pendingDrafts'));
  assert(describesEmptyRecords('**На подтверждении:** 0 платежей.','pendingDrafts'));
  assert(describesEmptyRecords('Количество квитанций — **ноль**.','receipts'));
  assert(!describesEmptyRecords('Найдено 10 платежей на подтверждении.','pendingDrafts'));
  assert(!describesEmptyRecords('На подтверждении — 0,1 платежа.','pendingDrafts'));
  assert(!describesEmptyRecords('Список на подтверждении пуст, платежи ожидают подтверждения.','pendingDrafts'));
  assert(!describesEmptyRecords('Список квитанций пуст.','pendingDrafts'));
  assert(!describesEmptyRecords('Переводов нет.','pendingDrafts'));
  assert(!describesEmptyRecords('Квитанций нет. Но за вчера есть перевод на 40 BYN.','receipts'));
  assert(!describesEmptyRecords('Ни одного черновика на подтверждении нет.','receipts'));
});

test('arbitrary names, decisions and numbers cannot be introduced in a neutral document summary',()=>{
  const request={name:'documents'},data={documents:[{title:'Мой документ'}]};
  for(const text of ['Документ уже подписан.', 'Доступно 120 документов.', 'Вот документы ООО «Чужой».','Вот документы?']){
    assert.equal(appendDocumentEvidence(text,request,data),undefined);
  }
  assert.equal(appendDocumentEvidence('Вот список документов:',request,data),'Вот список документов:\n\n• Мой документ');
});

test('extracts the model’s verified clauses from the live detail reply and excludes its mistaken availability claim',()=>{
  const request={name:'documentDetail',asksNumber:true,asksBody:true};
  const document={title:'Смета на печать каталога',number:'СМ-008',body:'Итого — 390 BYN. Срок изготовления — семь рабочих дней.'};
  const bank={found:true,document};
  const reply='Документ `'+document.title+'` найден. Его номер — `'+document.number+'`, дата — 18.03.2026, статус — «на подтверждении». '+
    'В ответе инструмента нет текста условий — только ссылка на содержимое (`'+document.body+'`), поэтому сами условия я привести не могу.';
  const answer=appendDocumentEvidence(reply,request,bank);
  assert.ok(answer.includes('Документ `'+document.title+'` найден.'));
  assert.ok(answer.includes('Его номер — `'+document.number+'`'));
  assert.ok(answer.includes(document.body));
  assert.doesNotMatch(answer,/нет текста|ссылка на содержимое|не могу|18\.03\.2026|на подтверждении/u);
  const quote=document.title+'\n\nНомер '+document.number+'\n\n'+document.body;
  assert.equal(appendDocumentEvidence(quote,request,bank),undefined,'The bank citation alone contains no model-authored words');
  assert.equal(appendDocumentEvidence('Вот реквизиты документа:\n'+quote,request,bank),'Вот реквизиты документа:\n\n'+quote);
  assert.equal(appendDocumentEvidence('Документ не найден. Номер ZZ-999.',request,bank),undefined);
});

test('preserves genuinely written document-list phrasing and an exact title while supplying omitted bank rows',()=>{
  const request={name:'documents'},bank={documents:[{title:'Смета на печать каталога'},{title:'Накладная на материалы'}]};
  const reply='Сейчас в банке доступны следующие документы:\nДокумент `Смета на печать каталога` найден.\nКонтракт ZZ-999 зарегистрирован.';
  const answer=appendDocumentEvidence(reply,request,bank);
  assert.ok(answer.startsWith('Сейчас в банке доступны следующие документы:'));
  assert.ok(answer.includes('Документ `Смета на печать каталога` найден.'));
  assert.equal(answer.split('Смета на печать каталога').length,2);
  assert.ok(answer.includes('• Накладная на материалы'));assert.doesNotMatch(answer,/ZZ-999|зарегистрирован/u);
  assert.equal(appendDocumentEvidence('• Смета на печать каталога\n• Накладная на материалы',request,bank),undefined);
});
