import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {start} from '../../scripts/loopback.mjs';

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
      return Response.json({choices:[{message:{content:last.role==='user'?'Я установил порог.':'Откройте карточку, чтобы проверить предложение и подтвердить его кнопкой.'}}]});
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
    return Response.json({choices:[{message:{content:'Проверьте предложение в карточке.'}}]});
  };
}

test('a session-bound proposal persists a pointer, checks bank facts again and consumes at most one human confirmation',async t=>{
  const demo=await start(0,{model:model(),seed:()=>42});t.after(demo.close);
  const a=client(demo.url), b=client(demo.url),chatId=(await a.ok({action:'newChat'})).chat.id;
  const ask=(message,id=randomUUID())=>a.ok({action:'chat',chatId,requestId:id,message});
  const first=await ask(floorMessage);
  const review=first.workspaceReview, args={chatId,reviewId:review.id};
  assert.equal(first.source,'model');assert.equal(review.preview.previousMinor,null);assert.equal(review.preview.floorMinor,50000);
  assert.deepEqual(first.actionLog,['workspace_review_ready']);
  const pointer=(await a.ok({action:'openArchive',chatId,includeIndex:false})).messages.at(-1).workspaceReview;
  assert.deepEqual(pointer,{id:review.id,chatId,preview:{kind:'balanceFloor'}});
  const open={action:'openWorkspaceReview',...args},apply={action:'applyWorkspaceReview',...args,confirmed:true};
  assert((await a.ok({action:'getFloors'})).accounts.every(r=>r.floorMinor===null));
  assert.deepEqual((await a.ok(open)).preview,review.preview);
  const reminder=await ask('да, подтверждаю');
  assert.match(reminder.message,/кнопкой/u);assert(!reminder.workspaceReview);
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
  assert.equal(conflict.status,503);assert.equal(conflict.data.code,'review_archive_unavailable');assert(!conflict.data.workspaceReview);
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
