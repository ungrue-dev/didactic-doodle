import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
import {makeActivity} from './api/activity.js';
import {fixtures,handler} from '../fresh-synthetic-bank/core.mjs';
import {sqliteStore} from '../fresh-synthetic-bank/sqlite-store.mjs';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';
import {currentDraftReference,describesDraftState,readDraftState} from './current-draft-status.js';
import {chatHistory} from './chat-history.js';

test('protected model prepares the actual estimate and a named plan for review, including when the payer conflicts',async t=>{
  const fixture=fixtureRedis(),db=sqliteStore(':memory:');
  const env={VERCEL_ENV:'preview',CONTOUR_ENABLED:'true',CONTOUR_APP_ORIGIN:'https://chat.invalid',
    CONTOUR_BANK_URL:'https://bank.invalid',CONTOUR_BANK_SERVICE_KEY:'s'.repeat(40),CONTOUR_BANK_APPROVAL_KEY:'a'.repeat(40),
    CONTOUR_SESSION_SECRET:'c'.repeat(40),CONTOUR_REDIS_URL:fixture.url,CONTOUR_REDIS_TOKEN:'r',
    CONTOUR_MODEL_ORIGIN:'https://model.invalid',CONTOUR_MODEL_TOKEN:'m',CONTOUR_MODEL_ID:'fixture'};
  const ledger=handler({store:db,serviceKey:env.CONTOUR_BANK_SERVICE_KEY,approvalKey:env.CONTOUR_BANK_APPROVAL_KEY,seed:()=>42});
  const client=globalThis.fetch,sessions=new Map();
  t.after(()=>db.close());t.after(()=>fixture.expire());
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).origin,fixture.url);
    const [op,k,v]=JSON.parse(init.body);
    if(op==='GET')return Response.json({result:sessions.get(k)??null});
    if(op==='SET'){sessions.set(k,v);return Response.json({result:'OK'})}
    const [, , , key,previous,next]=JSON.parse(init.body);
    assert.equal(op,'EVAL');
    if((JSON.parse(sessions.get(key)).revision || '')!==previous)return Response.json({result:0});
    sessions.set(key,next);return Response.json({result:1});
  });
  let expected,replies=0,tools=0,statusId,collectionMode,statusReply='valid',statusReads=0,cancelReply='valid';
  let staleCollection,serveStale=false,loseDraftReply=false;
  const idempotencyKeys=[];
  const accountRounds=[],accountReads=[];
  const transport=async(target,init)=>{
    const url=new URL(target);
    if(url.origin===fixture.url){
      // Use the fixture's supported history namespace for the same isolated commands.
      const args=JSON.parse(init.body).map(item=>typeof item==='string'?item.replace(/^vadarod-contour-preview:/u,'vadarod:'):item);
      if(args[0]==='EVAL' && args[3].includes(':chat-memory:') && JSON.parse(args[5]).collection?.amountMinor===10100)staleCollection=args[5];
      if(serveStale && args[0]==='GET' && args[1].includes(':chat-memory:')){
        assert.ok(staleCollection);return Response.json({result:staleCollection});
      }
      return fixture.request({...init,body:JSON.stringify(args)});
    }
    if(url.origin===env.CONTOUR_BANK_URL){
      if(expected==='accounts')accountReads.push([init.method,url.pathname]);
      if(init.method!=='GET')assert.ok(init.method==='POST' && (url.pathname==='/v1/sessions' || expected==='propose' && url.pathname==='/v1/drafts'));
      if(expected==='status' && url.pathname.startsWith('/v1/drafts/')){
        assert.equal(url.pathname,'/v1/drafts/'+statusId);assert.equal(init.method,'GET');statusReads++;
      }
      const response=await ledger({url:url.href,method:init.method,headers:new Headers(init.headers),body:init.body?[Buffer.from(init.body)]:[]});
      if(url.pathname==='/v1/drafts' && init.method==='POST'){
        idempotencyKeys.push(new Headers(init.headers).get('Idempotency-Key'));
        if(loseDraftReply){await response.body?.cancel();return new Response(null,{status:503})}
      }
      return response;
    }
    assert.equal(url.origin,env.CONTOUR_MODEL_ORIGIN);
    const payload=JSON.parse(init.body);
    if(expected==='accounts')accountRounds.push({tools:(payload.tools??[]).map(t=>t.function.name),choice:payload.tool_choice?.function?.name??payload.tool_choice});
    let message;
    if(payload.tool_choice==='none'){
      replies++;
      const result=JSON.parse(payload.messages.findLast(m=>m.role==='tool')?.content || '{}');
      if(expected==='propose' && loseDraftReply)return new Response(null,{status:503});
      if(expected==='propose')message={role:'assistant',content:'Черновик готов к проверке.'};
      else if(expected==='accounts')message={role:'assistant',content:'Что хотите сделать с этим счётом?'};
      else if(expected==='collect'){
        if(collectionMode==='clear')assert.equal(result.bankChanged,false);
        message={role:'assistant',content:collectionMode==='clear'?'Сбор реквизитов завершён (mode=clear, результат cleared:true).':'С какого счёта списать средства?'};
      }
      else if(expected==='status'){
        assert.deepEqual(result,{status:'pending'});
        if(statusReply==='malformed')return Response.json({choices:[]});
        if(statusReply==='unavailable')return new Response(null,{status:503});
        message={role:'assistant',content:statusReply==='falseClaim'?'Платёж проведён, но ещё ожидает подтверждения.':'Платёж ожидает вашего подтверждения.'};
      }else if(expected==='clarify')message={role:'assistant',content:'Уточните, какой платёж вас интересует.'};
      else if(result.status==='review'){
        assert.equal(result.preview.kind,expected==='preparePromiseReview'?'reviewPromise':'document');
        assert.equal(result.presentation.cardButton.appliesChange,false);
        assert.equal(result.presentation.finalButton.requiresSeparateHumanClick,true);
        if(expected==='preparePromiseReview'){
          assert.match(payload.messages[0].content,/Клиент видит карточку выбранного план-поступления/u);
          assert.doesNotMatch(payload.messages[0].content,/демопоступлен|prepareBalanceFloor/u);
        }
        if(expected==='preparePromiseReview' && cancelReply==='offline')return new Response(null,{status:503});
        message={role:'assistant',content:expected!=='preparePromiseReview'?'Нажмите «'+result.presentation.cardButton.label+'», чтобы проверить выбранную запись.':
          cancelReply==='falseClaim'?'План-поступление уже отменено, но ничего дополнительно делать не нужно.':'Проверьте выбранное план-поступление в карточке.'};
      }else message={role:'assistant',content:'Уточните плательщика для выбранной записи.'};
    }else{
      tools++;
      assert.equal(payload.tool_choice.function.name,expected);
      if(expected==='status' && statusReply==='noTool')return new Response(null,{status:503});
      const schema=payload.tools[0].function.parameters;
      const fields=['propose','status'].includes(expected)
        ?Object.fromEntries(Object.entries(schema.properties).map(([k,v])=>[k,v.enum[0]]))
        :expected==='reviewDestination'?{kind:'document'}:expected==='collect'?{mode:collectionMode}:expected==='accounts'?{}:{mode:'cancel'};
      if(expected==='status'){
        assert.deepEqual(Object.keys(fields),['draftId']);
        assert.ok(!optionsInclude(payload,statusId));
      }
      assert.deepEqual(Object.keys(schema.properties),Object.keys(fields));
      assert.deepEqual(schema.required,Object.keys(fields));
      for(const [field,value] of Object.entries(fields)){
        if(expected==='collect' && collectionMode==='start')assert.ok(schema.properties[field].enum.includes(value));
        else assert.deepEqual(schema.properties[field].enum,[value]);
      }
      message={role:'assistant',content:null,tool_calls:[{id:'prepare',type:'function',function:{name:expected,arguments:JSON.stringify(fields)}}]};
    }
    return Response.json({choices:[{message}]});
  };
  const server=app(makeHandler(env,transport),makeActivity(env,transport));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(done=>server.close(done)));
  const cookies=new Map();
  const request=async (body,httpStatus=200)=>{
    const response=await client('http://127.0.0.1:'+server.address().port+'/api/chat',{method:'POST',headers:{
      origin:env.CONTOUR_APP_ORIGIN,'x-vercel-oidc-token':'fixture','content-type':'application/json',cookie:[...cookies.values()].join('; '),
    },body:JSON.stringify(body)});
    for(const header of response.headers.getSetCookie())cookies.set(header.split('=')[0],header.split(';')[0]);
    const data=await response.json();assert.equal(response.status,httpStatus,JSON.stringify(data));return data;
  };
  const say=async (message,chatId,requestId=randomUUID())=>request({action:'chat',message,chatId:chatId || (await request({action:'newChat'})).chat.id,requestId});
  const plans=(await request({action:'listPromises'})).records;
  const docs=(await request({action:'listDocuments'})).documents;
  expected='reviewDestination';
  const doc=await say('Дай смету на печать каталога на подпись.');
  assert.equal(doc.source,'model');assert.deepEqual(doc.actionLog,['workspace_review_ready']);
  assert.equal(doc.workspaceReview.preview.id,'estimate');
  expected='preparePromiseReview';
  const plan=plans.find(row=>row.status==='open');
  const cancel=await say('Отмени обещание '+plan.id+' от '+plan.payer+'.');
  assert.equal(cancel.source,'model');assert.deepEqual(cancel.actionLog,['workspace_review_ready']);
  assert.deepEqual([cancel.workspaceReview.preview.id,cancel.workspaceReview.preview.mode],[plan.id,'cancel']);
  assert.equal(cancel.message,'Проверьте выбранное план-поступление в карточке.');
  const mismatch=await say('Отмени обещание '+plan.id+' от ООО Несовпадение.');
  assert.equal(mismatch.workspaceReview,undefined);assert.deepEqual(mismatch.actionLog,['workspace_review_unavailable']);
  assert.deepEqual((await request({action:'listPromises'})).records,plans);
  assert.deepEqual((await request({action:'listDocuments'})).documents,docs);
  assert.deepEqual([tools,replies],[3,3]);
  for(const scenario of ['falseClaim','offline']){
    cancelReply=scenario;
    const callCount=tools;
    const response=await say('Отмени обещание '+plan.id+' от '+plan.payer+'.');
    assert.equal(tools,callCount+1);
    assert.deepEqual(response.actionLog,['workspace_review_ready']);
    assert.deepEqual([response.workspaceReview.preview.id,response.workspaceReview.preview.mode],[plan.id,'cancel']);
    assert.equal(response.source,'bank');
    assert.match(response.message,/«Проверить план-поступление».*«Подтвердить отмену»/u);
    assert.doesNotMatch(response.message,/уже отменено/u);
    assert.deepEqual((await request({action:'listPromises'})).records,plans);
  }
  const chat=(await request({action:'newChat'})).chat.id;
  expected='propose';
  const prepared=await say('Переведи 48 BYN получателю Кружок «Оттиск» с основного',chat);
  assert.equal(prepared.draft.amountMinor,4800);
  statusId=prepared.draft.id;
  expected='status';
  const status=await say('Какой статус у этого черновика?',chat);
  assert.equal(status.source,'model');assert.deepEqual(status.actionLog,['status_read']);
  assert.match(status.message,/ожидает/u);
  for(const scenario of ['falseClaim','malformed','unavailable']){
    statusReply=scenario;
    const before=statusReads;
    const response=await say('Какой статус у этого черновика?',chat);
    assert.equal(response.source,'bank');assert.deepEqual(response.actionLog,['status_read']);
    assert.equal(response.message,'Статус черновика — ожидает подтверждения.');
    assert.equal(statusReads,before+1);
  }
  statusReply='noTool';
  const beforeFailure=statusReads;
  const noEvidence=await request({action:'chat',chatId:chat,requestId:randomUUID(),message:'Какой статус у этого черновика?'},503);
  assert.equal(noEvidence.source,'system');assert.equal(statusReads,beforeFailure);
  expected='clarify';
  const foreign=await say('Какой статус у этого черновика?');
  assert.equal(foreign.source,'model');assert.equal(foreign.actionLog,undefined);
  assert.match(foreign.message,/Уточните/u);
  const collectionChat=(await request({action:'newChat'})).chat.id;
  const cancelId=randomUUID(),stop='Передумал, отмени подготовку этого перевода';
  expected='collect';collectionMode='start';
  const printer=fixtures(42,Date.now()).payees.find(row=>row.name.startsWith('Типография')).name;
  const partial=await say('Переведи 101 BYN получателю '+printer,collectionChat);
  assert.ok(partial.actionLog.includes('terms_incomplete'));
  collectionMode='clear';
  const stopped=await say(stop,collectionChat,cancelId);
  assert.equal(stopped.source,'model');assert.deepEqual(stopped.actionLog,['terms_cleared']);
  assert.equal(stopped.message,'Сбор реквизитов завершён.');
  expected='accounts';
  for(const stale of [true,false]){
    serveStale=stale;
    accountRounds.length=0;accountReads.length=0;
    const follow=await say('основной',collectionChat);
    assert.equal(follow.draft,undefined);assert.equal(follow.source,'model');
    assert.deepEqual(follow.actionLog,['accounts_read']);
    assert.deepEqual(accountRounds,[{tools:['accounts'],choice:'accounts'},{tools:[],choice:'none'}]);
    assert.deepEqual(accountReads,[['GET','/v1/accounts']]);
  }
  expected='collect';collectionMode='start';
  const next=await say('Переведи 79 BYN получателю Кружок «Оттиск»',collectionChat);
  assert.ok(next.actionLog.includes('terms_incomplete'));
  collectionMode='clear';
  const otherStop=await say(stop,chat); // The other chat already has a bank draft.
  assert.deepEqual(otherStop.actionLog,['terms_clear_checked']);
  const replay=await say(stop,collectionChat,cancelId);
  assert.equal(replay.draft,undefined);assert.deepEqual(replay.actionLog,['terms_clear_checked']);
  expected='propose';
  assert.equal((await say('основной',collectionChat)).draft.amountMinor,7900);
  await t.test('a bank-backed retry repairs its service notice and restores the original review button',async()=>{
    const chatId=(await request({action:'newChat'})).chat.id;
    const body={action:'chat',requestId:randomUUID(),chatId,message:'Переведи 93,50 BYN с резервного получателю '+printer};
    const archive=async()=>(await request({action:'openArchive',chatId,includeIndex:false})).messages;
    const activity=async view=>{
      const response=await client('http://127.0.0.1:'+server.address().port+'/api/activity?view='+view,{headers:{
        'x-vercel-oidc-token':'fixture',cookie:[...cookies.values()].join('; ')}});
      assert.equal(response.status,200);return response.json();
    };
    const ledgerBefore=(await activity('transactions')).transactions,accountsBefore=(await request({action:'getOverview'})).accounts;
    const start=idempotencyKeys.length;
    loseDraftReply=true;
    const lost=await request(body);
    assert.equal(lost.source,'system');assert.equal((await archive()).at(-1).role,'notice');
    const pendingForChat=async()=>(await activity('pending')).pending.filter(row=>row.chatId===chatId);
    const [created]=await pendingForChat();assert.ok(created);
    loseDraftReply=false;
    const original=cookies.get('vsession');cookies.delete('vsession');
    const outsideSession=await request(body,409);assert.equal(outsideSession.code,'request_changed');
    cookies.set('vsession',original);assert.equal(idempotencyKeys.length,start+1);
    const repaired=await request(body);
    assert.equal(repaired.draft.id,created.id);assert.ok(repaired.ticket);
    const rows=await archive();
    assert.equal(rows.length,2);assert.equal(rows[1].role,'assistant');assert.equal(rows[1].text,repaired.message);
    assert.ok(rows[1].actionLog.includes('draft_created'));
    assert.deepEqual((await pendingForChat()).map(row=>row.id),[created.id]);
    const detail=await activity('draft&id='+created.id);
    assert.equal(detail.draft.amountMinor,9350);assert.equal(detail.draft.accountId,'reserve');assert.ok(detail.ticket);
    const same=await request(body);assert.equal(same.draft.id,created.id);
    assert.deepEqual(same.actionLog,['status_read','awaiting_confirmation']);
    assert.deepEqual(await archive(),rows);
    assert.equal(idempotencyKeys.length,start+2);assert.equal(idempotencyKeys[start],idempotencyKeys[start+1]);
    assert.deepEqual((await activity('transactions')).transactions,ledgerBefore);
    assert.deepEqual((await request({action:'getOverview'})).accounts,accountsBefore);
  });
});

const optionsInclude=(payload,string)=>JSON.stringify(payload).includes(string);

test('a recorded cancellation closes earlier checkpoints even in an archive without a null checkpoint',async()=>{
  const history=chatHistory({},()=>assert.fail('Use the atomic snapshot'),'owner');
  const old={id:randomUUID(),user:'Переведи 101 BYN',actionLog:['terms_incomplete'],transferContext:{binding:'session',operation:randomUUID(),terms:{amountMinor:10100}}};
  const cancel={id:randomUUID(),user:'Отмени подготовку перевода',actionLog:['terms_cleared']};
  const current={id:randomUUID(),user:'основной',pending:true};
  for(const change of [{},{transferContext:old.transferContext},{transferContext:null}]){
    const view=await history.conversation('chat',current.id,current.user,JSON.stringify([old,{...cancel,...change},current]));
    assert.equal(view.collectionStopped,true);assert.equal(view.transferContext,null);
    assert.deepEqual(view.paymentTrail,[]);assert.equal(view.awaitingTransfer,false);
  }
  const fresh={...old,id:randomUUID(),transferContext:{...old.transferContext,operation:randomUUID(),terms:{amountMinor:7900}}};
  const view=await history.conversation('chat',current.id,current.user,JSON.stringify([old,cancel,fresh,current]));
  assert.equal(view.collectionStopped,false);assert.deepEqual(view.transferContext,fresh.transferContext);
});

test('multiple recent drafts, old bank proofs and expired session bindings remain distinct',async()=>{
  const id=randomUUID(),ids=[id,randomUUID()],chat=randomUUID(),keys=['a'.repeat(64)];
  const noRead=()=>assert.fail('unexpected bank read');
  assert.deepEqual(await currentDraftReference({binding:'x',ids},'x',chat,noRead),{count:2});
  assert.deepEqual(await currentDraftReference({binding:'previous-session',ids},'x',chat,noRead),{count:0});
  assert.deepEqual(await currentDraftReference({binding:'x',keys},'x',chat,async path=>{
    assert.ok(path.includes('chatId='+chat));return {matched:1,drafts:[{id}]};
  }),{id});
});

test('only a matching bank record can establish a draft state',()=>{
  const id=randomUUID(),other=randomUUID();
  assert.equal(readDraftState({id:other,status:'confirmed'},id),undefined);
  assert.equal(readDraftState({id,status:'unknown'},id),undefined);
  assert.equal(readDraftState({id,status:'pending',expiresAt:10},id,10),'expired');
  assert.equal(readDraftState({id,status:'cancelled',replacedBy:other},id),'replaced');
  assert.equal(describesDraftState('Платёж уже проведён.','pending'),false);
  assert.equal(describesDraftState('Платёж еще не отменён.','cancelled'),false);
  assert.equal(describesDraftState('Платёж подтверждён.','confirmed'),true);
});
