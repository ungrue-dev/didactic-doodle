import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {promiseRoute} from '../fresh-synthetic-bank/promises.mjs';
import {fixtures} from '../fresh-synthetic-bank/core.mjs';
import {verifiedPromise} from './promised-incoming.js';
import {start} from '../../scripts/loopback.mjs';

const now=Date.UTC(2026,11,16,12);
const accounts=[{id:'main',currency:'BYN',status:'open'},{id:'reserve',currency:'BYN',status:'open'},
  {id:'usd',currency:'USD',status:'open'},{id:'archive',currency:'BYN',status:'closed'}];
const terms={payer:'Картон',amountMinor:2500,currency:'BYN',date:'2026-12-17'};

test('stored promises maintain explicit, cleared, and legacy account assignments',()=>{
  const state=fixtures(42,now),seed=Object.values(state.promises);
  assert.deepEqual(new Set(seed.filter(r=>r.status==='open').map(r=>r.accountId)),new Set(['main','reserve','usd']));
  const route=(id,action,body)=>promiseRoute(state,'POST',id,action,body,now,accounts);
  const requestId=randomUUID();
  const {result:{id}}=route(null,null,{...terms,accountId:'reserve',requestId});
  assert.equal(route(null,null,{...terms,accountId:'reserve',requestId}).result.id,id);
  assert.throws(()=>route(null,null,{...terms,accountId:'main',requestId}),e=>e.status===409);
  const record=state.promises[id];
  route(id,'edit',{...terms,date:'2026-12-18',version:record.version});
  assert.equal(record.accountId,'reserve');
  for(const [currency,accountId] of [['USD','reserve'],['USD','main'],['BYN','archive'],['BYN','other']]){
    assert.throws(()=>route(id,'edit',{...terms,currency,accountId,version:record.version}),e=>e.status===400);
    assert.equal(record.accountId,'reserve');
  }
  assert.throws(()=>route(id,'edit',{...terms,currency:'USD',version:record.version}),e=>e.status===400);
  route(id,'edit',{...terms,currency:'USD',accountId:null,version:record.version});assert.equal(record.accountId,null);
  delete record.accountId; // Stored by a previous release.
  route(id,'edit',{...terms,currency:'USD',version:record.version});
  assert(!Object.hasOwn(record,'accountId'));
  route(id,'edit',{...terms,currency:'USD',accountId:'usd',version:record.version});
  assert.equal(record.accountId,'usd');
  const unassigned=route(null,null,{...terms,requestId:randomUUID()}).result.id;
  assert.equal(state.promises[unassigned].accountId,null);
});

test('model receipt account follows the user’s actual destination and subsequent corrections',()=>{
  const args={...terms,date:'завтра'};
  const msg='Картон обещал завтра 25 BYN';
  for(const [text,expected] of [['на резервный счёт','reserve'],['на счёт main','main'],['на основной','main']])
    assert.equal(verifiedPromise(args,[msg+' '+text]).accountId,expected);
  assert.equal(verifiedPromise(args,[msg+' на основной счёт','Поправка: на резервный']).accountId,'reserve');
  assert.equal(verifiedPromise(args,[msg+' на основной счёт','Счёт не указан']).accountId,null);
  assert(!Object.hasOwn(verifiedPromise(args,[msg]),'accountId'));
  for(const text of ['на основной или резервный счёт','на основной или резервный','на неизвестный счёт','на архивный счёт'])
    assert.equal(verifiedPromise(args,[msg+' '+text]),null,text);
  assert.equal(verifiedPromise({...args,accountId:'reserve'},[msg]),null);
  assert.equal(verifiedPromise({...args,accountId:'main'},[msg+' на резервный счёт']),null);
});

test('chat signs the account into the human preview and bank matches the actual credit account',async t=>{
  let args,payload;
  const demo=await start(0,{seed:()=>42,model:(_url,options)=>{
    const {messages,tools}=JSON.parse(options.body),last=messages.at(-1);
    if(last.role==='tool'){
      payload=JSON.parse(last.content);
      return Response.json({choices:[{message:{role:'assistant',content:'Проверьте реквизиты предложенного обещания.'}}]});
    }
    const spec=tools.find(t=>t.function.name==='registerPromise').function.parameters;
    assert(spec.properties.accountId && !spec.required.includes('accountId'));
    return Response.json({choices:[{message:{role:'assistant',tool_calls:[{id:'p',type:'function',function:{name:'registerPromise',arguments:JSON.stringify(args)}}]}}]});
  }});t.after(demo.close);
  const jar=new Map();
  async function http(path,body,status=200){
    const headers={Cookie:[...jar.values()].join('; '),Origin:demo.url,'Content-Type':'application/json'};
    const response=await fetch(demo.url+path,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
    for(const entry of response.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    const data=await response.json();assert.equal(response.status,status,data.code||data.error);return data;
  }
  const action=(body,status)=>http('/api/chat',body,status),chatId=(await action({action:'newChat'})).chat.id;
  await action({action:'getOverview'});
  const ledger=(await http('/api/activity?view=transactions')).transactions;
  const opening=await action({action:'listPromises'});
  const tx=ledger.find(tx=>tx.accountId==='main' && opening.incoming.some(r=>r.id===tx.id));
  assert(tx);
  const amount=(tx.amountMinor/100).toFixed(2);
  args={payer:'Картон',amountMinor:tx.amountMinor,currency:'BYN',date:'завтра',accountId:'reserve'};
  const ask=message=>action({action:'chat',chatId,requestId:randomUUID(),message});
  const prepared=await ask('Картон обещал завтра '+amount+' BYN на резервный счёт.');
  const card=prepared.promiseReview;
  assert.equal(card.terms.accountId,'reserve');assert.equal(card.accountName,'Резервный');assert.equal(payload.accountName,'Резервный');
  assert.deepEqual((await action({action:'listPromises'})).records,opening.records);
  await action({action:'acceptPromise',ticket:card.ticket,accountId:'main'},400);
  const [claims,signature]=card.ticket.split('.');
  const decoded=JSON.parse(Buffer.from(claims,'base64url'));decoded.terms.accountId='main';
  await action({action:'acceptPromise',ticket:Buffer.from(JSON.stringify(decoded)).toString('base64url')+'.'+signature},400);
  const accepted=await action({action:'acceptPromise',ticket:card.ticket});
  assert.equal(accepted.decision,'accepted');assert.deepEqual(await action({action:'acceptPromise',ticket:card.ticket}),accepted);
  const {id}=accepted;
  await action({action:'matchPromise',id,version:1,transactionId:tx.id},409);
  const edit={payer:card.terms.payer,amountMinor:card.terms.amountMinor,currency:'BYN',date:card.terms.date};
  await action({action:'editPromise',id,version:1,terms:edit});
  await action({action:'matchPromise',id,version:2,transactionId:tx.id},409);
  await action({action:'editPromise',id,version:2,terms:{...edit,accountId:'main'}});
  await action({action:'matchPromise',id,version:3,transactionId:tx.id,accountId:'reserve'},409);
  await action({action:'matchPromise',id,version:3,transactionId:tx.id,accountId:'main'});
  const matched=(await action({action:'listPromises'})).records.find(r=>r.id===id);
  assert.equal(matched.transactionId,tx.id);assert.equal(matched.status,'matched');
  assert.deepEqual((await http('/api/activity?view=transactions')).transactions,ledger);
  args={...args,accountId:'usd'};
  assert(!(await ask('Картон обещал завтра '+amount+' BYN на валютный счёт.')).promiseReview);
  assert.equal(payload.validation,'promise_account_unavailable');
});
