import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {fixtureRedis} from '../../scripts/fixture-redis.mjs';
import {fixtureModel} from '../../scripts/model-fixture.mjs';

test('/повтор via chat HTTP, structured fixture model and a scoped bank ledger',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vadarod-repeat-'));
  const serviceKey='s'.repeat(32), approvalKey='a'.repeat(32), redis=fixtureRedis();
  const filename=join(dir,'bank.sqlite');
  const ledger=bank({filename,serviceKey,approvalKey,seed:()=>42});
  const db=new DatabaseSync(filename);
  const env={...redis.env,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,OPENROUTER_API_KEY:'fixture',SESSION_SECRET:'x'.repeat(32),SESSION_DB:':memory:'};
  let bankId, onModel, draftPosts=0;
  const stages=[];
  async function transport(url,options){
    if(url===redis.url)return redis.request(options);
    const {origin,pathname}=new URL(url);
    if(origin===env.BANK_URL){
      if(pathname==='/v1/drafts' && options.method==='POST')draftPosts++;
      const response=await fetch(url,options);
      if(pathname==='/v1/sessions')bankId=(await response.clone().json()).sessionId;
      return response;
    }
    assert.equal(origin,'https://openrouter.ai');
    const payload=JSON.parse(options.body);
    const stage=payload.tool_choice?.function?.name || payload.tool_choice;
    stages.push(stage);
    return onModel?.(stage) || fixtureModel(url,options);
  }
  const chat=app(makeHandler(env,transport));
  async function listen(server){
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    return 'http://127.0.0.1:'+server.address().port;
  }
  env.BANK_URL=await listen(ledger);
  env.APP_ORIGIN=await listen(chat);
  t.after(async()=>{
    await Promise.all([chat,ledger].map(server=>new Promise(resolve=>server.close(resolve))));
    db.close();await redis.expire();await rm(dir,{recursive:true,force:true});
  });
  function state(id){return JSON.parse(db.prepare('SELECT state FROM sessions WHERE id=?').get(id).state)}
  function update(id,change){
    const row=state(id);change(row);
    db.prepare('UPDATE sessions SET state=? WHERE id=?').run(JSON.stringify(row),id);
  }
  async function browser(){
    const cookies=new Map();
    const post=async body=>{
      const response=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',Cookie:[...cookies].map(([k,v])=>k+'='+v).join('; ')},body:JSON.stringify(body)});
      for(const c of response.headers.getSetCookie()){
        const [name,value]=c.split(';')[0].split('=');cookies.set(name,value);
      }
      const data=await response.json();
      assert.equal(response.status,200,JSON.stringify(data));return data;
    };
    const newChat=async()=>(await post({action:'newChat'})).chat.id;
    const chatId=await newChat();
    await post({action:'prepareIncoming'});
    return {id:bankId,newChat,post,send:(message,requestId=randomUUID(),thread=chatId)=>post({action:'chat',chatId:thread,message,requestId})};
  }
  const a=await browser(), b=await browser();
  const old={id:'older',accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:1234,direction:'outgoing',at:'2025-04-01T08:00:00Z'};
  const newest={...old,id:'latest',at:'2025-04-04T07:00:00Z',accountId:'usd',payeeId:'p2',amountMinor:455,currency:'USD',status:'posted'};
  const rejected=['declined','cancelled','pending','promised','unknown'].map(status=>({...old,id:status,status,at:'2025-08-01T00:00:00Z'}));
  const ineligible=[...rejected,{...old,id:'incoming',direction:'incoming',at:'2025-06-01T00:00:00Z'},{...old,id:'invalid-date',at:'invalid'}];
  const rows=[old,...ineligible,...Array.from({length:70},(_,i)=>({...old,id:'legacy-'+i})),newest];
  const setRows=rows=>update(a.id,row=>{row.tx=rows});
  update(a.id,s=>{s.otherBalances={reserve:20000,usd:30000,archive:0}});
  setRows(rows);
  const initial=state(a.id);
  const checkTerms=(draft,source)=>{
    assert.equal(draft.status,'pending');
    for(const key of ['accountId','payeeId','currency','amountMinor'])assert.equal(draft[key],source[key],key);
  };
  const key=randomUUID();
  const incomplete=await a.send('Клиент обещал оплатить');
  assert.match(incomplete.message,/Для план-поступления/);
  assert.deepEqual(stages.splice(0),['none']);
  const first=await a.send('/повтор',key);
  assert.equal(first.source,'model');
  assert.deepEqual(first.actionLog,['transactions_read','payees_read','reference_found','terms_ready','draft_created','awaiting_confirmation']);
  assert.deepEqual(stages.splice(0),['transactions','transactionReference','propose','none']);
  checkTerms(first.draft,newest);
  const duplicates=await Promise.all([a.send('/повтор',key),a.send('/повтор',key)]);
  assert(duplicates.every(r=>r.draft.id===first.draft.id));
  const pending=state(a.id);
  assert.equal(Object.keys(pending.drafts).length,1);
  assert.deepEqual(pending.tx,initial.tx);assert.deepEqual(pending.otherBalances,initial.otherBalances);
  assert.deepEqual(pending.receipts,{});

  const alternate=await a.send('/повтор платеж older на 12,34 BYN');
  checkTerms(alternate.draft,old);
  const originalName=initial.payees.find(p=>p.id===newest.payeeId).name;
  checkTerms((await a.send('/повтор '+originalName+' на 4,55 USD')).draft,newest);
  for(const selector of ['older на 9 BYN','отклонённый','no-such-id',...ineligible.map(tx=>tx.id)]){
    assert.equal((await a.send('/повтор '+selector)).draft,undefined,selector);
  }
  checkTerms((await b.send('/повтор')).draft,state(b.id).tx.find(tx=>tx.direction==='outgoing'));
  assert.equal((await b.send('/повтор latest')).draft,undefined);

  const tied={...old,id:'tie',at:'2025-04-04T10:00:00+03:00'};
  setRows([newest,tied,old]);
  const ambiguous=await a.send('/повтор');
  assert(!ambiguous.draft);assert.match(ambiguous.message,/1\. .*4,55 USD.*№ latest/u);assert.match(ambiguous.message,/2\. .*12,34 BYN.*№ tie/u);
  const otherThread=await a.newChat();
  assert.equal((await a.send('tie',randomUUID(),otherThread)).draft,undefined);
  setRows([tied,old,newest]);
  const replyKey=randomUUID(), resolved=await a.send('tie',replyKey);
  checkTerms(resolved.draft,tied);
  assert.equal((await a.send('tie',replyKey)).draft.id,resolved.draft.id);
  await a.send('/повтор');
  onModel=stage=>stage==='transactions'?Response.json({choices:[{message:{tool_calls:[{id:'filter',type:'function',function:{name:'transactions',arguments:JSON.stringify({accountId:'usd'})}}]}}]}):undefined;
  checkTerms((await a.send('второй')).draft,tied);
  onModel=undefined;
  checkTerms((await a.send('/повтор в студию от 4 апреля')).draft,newest);
  const ambiguousPayee=await a.send('/повтор p0');
  assert.match(ambiguousPayee.message,/\?/);
  const unresolved=await a.send('p0');
  assert(!unresolved.draft);assert.equal(unresolved.message,'unresolved');
  assert.equal((await a.send('tie')).draft,undefined);
  await a.send('/повтор');
  setRows([newest,old]);assert.equal((await a.send('tie')).message,'history_changed');
  setRows(ineligible);assert.equal((await a.send('/повтор')).message,'no_matching_payment');

  const writes=draftPosts;
  for(const invalid of [{accountId:'archive'},{payeeId:'removed'},{currency:'USD',accountId:'main'},{amountMinor:1000000000},{amountMinor:-1}]){
    setRows([old,{...newest,...invalid}]);
    assert(!(await a.send('/повтор')).draft);
  }
  setRows([newest]);
  onModel=stage=>{if(stage==='transactionReference')setRows([old]);};
  assert(!(await a.send('/повтор')).draft);
  setRows([newest]);
  onModel=stage=>{if(stage==='propose')update(a.id,s=>{s.otherBalances.usd=0});};
  assert(!(await a.send('/повтор')).draft);
  assert.equal(draftPosts,writes);
  const wrongCall=(name,args)=>Response.json({choices:[{message:{tool_calls:[{id:'model-choice',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
  for(const [step,call] of [
    ['transactions',wrongCall('propose',{accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:1234})],
    ['transactionReference',wrongCall('transactionReference',{mode:'repeat',accountId:'main',transactionId:'older'})],
    ['propose',wrongCall('propose',{accountId:'usd',payeeId:'p2',currency:'USD',amountMinor:newest.amountMinor+1})]
  ]){
    update(a.id,s=>{s.otherBalances.usd=initial.otherBalances.usd});
    let attempted=false;
    onModel=stage=>{
      if(stage===step && !attempted){attempted=true;return call}
      // The fake transport deliberately stops after its invalid tool call.
      if(attempted)return Response.json({choices:[{message:{content:'Готово.'}}]});
    };
    const before=draftPosts;
    await assert.rejects(a.send('/повтор'),/model_malformed/);
    assert(attempted);assert.equal(draftPosts,before);
  }
  onModel=undefined;
  update(a.id,s=>{s.otherBalances.usd=initial.otherBalances.usd});
  const confirmed=await a.post({action:'confirm',ticket:first.ticket});
  const again=await a.post({action:'confirm',ticket:first.ticket});
  assert.equal(again.receipt.id,confirmed.receipt.id);
  assert.equal(state(a.id).otherBalances.usd,initial.otherBalances.usd-newest.amountMinor);
  assert.equal(Object.keys(state(a.id).receipts).length,1);
});
