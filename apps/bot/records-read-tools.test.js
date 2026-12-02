import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {recordsReadTools,validateRecordsTool,readRecordsTool} from './records-read-tools.js';
import {handler,signature} from '../fresh-synthetic-bank/core.mjs';
import {sqliteStore} from '../fresh-synthetic-bank/sqlite-store.mjs';

test('record tools validate their full argument contract before making a bank request',async()=>{
  assert.deepEqual(recordsReadTools.map(t=>t.function.name),['documents','documentDetail','receipts','receiptDetail','pendingDrafts']);
  for(const [name,args] of [
    ['documents',null],['documents',{id:'estimate'}],['receipts',{offset:-1}],['receipts',{limit:16}],
    ['pendingDrafts',{limit:1.5}],['documentDetail',{id:'../documents/estimate/sign'}],['documentDetail',{id:'estimate',approve:true}],
    ['receiptDetail',{id:'receipts?token=bogus'}],['receiptDetail',{}],['confirm',{}],['constructor',{}],
  ]){
    let requests=0;
    await assert.rejects(readRecordsTool(name,args,()=>{requests++}),/invalid_record_/);
    assert.equal(requests,0);
  }
  validateRecordsTool('pendingDrafts',{offset:0,limit:15});
});

test('record projections bound text and lists, strip internal keys and propagate bank failures',async()=>{
  const id=randomUUID(),rawBody='Фрагмент '.repeat(1250);
  const doc={id:'doc-'+randomUUID(),title:'Акт',body:rawBody,status:'signed',ticket:'private',receipt:{id,signedAt:'2026-03-16',signer:'ИП',key:'private'},
    attachment:{name:'акт.pdf',size:1200,contentBase64:'private'}};
  const get=async(...args)=>{
    assert.deepEqual(args,['documents/'+doc.id]);
    return doc;
  };
  const signed=await readRecordsTool('documentDetail',{id:doc.id},get);
  assert.equal(signed.document.body.length,6000);
  assert.equal(signed.document.bodyTruncated,true);
  assert.deepEqual(signed.document.attachment,{name:'акт.pdf',size:1200});
  const uploaded={...doc,id:'doc-'+id,title:'invoice',number:'AC-72'};
  const find=async path=>{
    if(path==='documents/'+uploaded.id)return uploaded;
    if(path==='documents')return {documents:[uploaded]};
    throw Object.assign(new Error('missing'),{bankStatus:404});
  };
  for(const selector of ['invoice','AC-72']){
    const result=await readRecordsTool('documentDetail',{id:selector},find);
    assert.equal(result.document.id,uploaded.id);
  }
  assert.deepEqual(signed.document.signature,{id,signedAt:'2026-03-16',signer:'ИП'});
  assert.ok(!JSON.stringify(signed).includes('private'));
  const pend={id:'demo',at:null,currency:'USD',amountMinor:1510,payeeName:'Типография',accountName:'Валютный',chatId:'other-chat',ticket:'private'};
  const page=await readRecordsTool('pendingDrafts',{limit:2,offset:1},async(...args)=>{
    assert.deepEqual(args,['pending-drafts']);
    return {pending:Array.from({length:5},(_,i)=>({...pend,id:String(i)}))};
  });
  assert.equal(page.total,5);assert.equal(page.nextOffset,3);
  assert.deepEqual(page.pendingDrafts.map(p=>p.id),['1','2']);
  assert.ok(page.pendingDrafts.every(p=>p.amount==='15.10 USD' && p.status==='pending' && !('chatId' in p) && !('ticket' in p)));
  const unavailable=Object.assign(new Error('unavailable'),{bankStatus:503});
  for(const [name,args] of [['documents',{}],['documentDetail',{id:'estimate'}],['receipts',{}],['receiptDetail',{id}],['pendingDrafts',{}]]){
    await assert.rejects(readRecordsTool(name,args,async()=>{throw unavailable}),error=>error===unavailable);
  }
});

test('session-scoped reads match the SQLite ledger for posted receipts, signatures and pending drafts',async t=>{
  const store=sqliteStore(':memory:');t.after(()=>store.close());
  const serviceKey=randomUUID(),approvalKey=randomUUID(),now=Date.parse('2026-07-14T12:00:00Z');
  const handle=handler({store,serviceKey,approvalKey,clock:()=>now,seed:()=>42});
  async function bank(token,path,body,key){
    const headers={authorization:'Bearer '+token,...(key?{'Idempotency-Key':key}:{})};
    const res=await handle(new Request('https://bank.test/v1/'+path,{headers,
      ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})}));
    const data=await res.json();
    if(!res.ok)throw Object.assign(Error(data.error),{bankStatus:res.status});
    return data;
  }
  const session=await bank(serviceKey,'sessions',{}),other=await bank(serviceKey,'sessions',{});
  const read=(name,args={},which=session)=>readRecordsTool(name,args,(...paths)=>{
    assert.equal(paths.length,1,'model reads cannot set a payload or write headers');
    return bank(which.sessionToken,paths[0]);
  });
  function human(path,action,terms={}){
    const key=randomUUID(),expires=now+60000;
    const approval={expires,signature:signature(approvalKey,session.sessionId,action,key,expires)};
    return bank(session.proposalToken,path,{...terms,approval},key);
  }
  assert.deepEqual((await read('documents')).documents.map(doc=>doc.id).sort(),['delivery','estimate']);
  const {document}=await read('documentDetail',{id:'estimate'});
  for(const id of ['СМ-008','Смета на печать каталога']){
    assert.deepEqual((await read('documentDetail',{id})).document,document);
  }
  assert.equal((await read('documentDetail',{id:'СМ-999'})).found,false);
  assert.equal(document.status,'pending');assert.match(document.body,/390 BYN/);
  const raw=await bank(session.sessionToken,'documents/estimate');
  await human('documents/estimate/sign','sign-document:estimate:'+raw.revision,{revision:raw.revision});
  const signed=await read('documentDetail',{id:'estimate'});
  assert.equal(signed.found,true);assert.equal(signed.document.signature.signer,session.customer);
  assert.equal((await read('documentDetail',{id:'estimate'},other)).document.status,'pending');
  assert.deepEqual(await read('documentDetail',{id:'unknown'}),{found:false,id:'unknown'});

  const historic=(await bank(session.sessionToken,'transactions')).transactions;
  assert.equal((await read('receipts')).total,historic.length);
  const old=historic[0];
  const oldDetail=await read('receiptDetail',{id:old.id});
  assert.equal(oldDetail.receipt.amountMinor,old.amountMinor);
  assert.equal(oldDetail.receipt.transactionId,old.id);
  const draft=await bank(session.proposalToken,'drafts',{accountId:'main',payeeId:'p1',amountMinor:1050,currency:'BYN'},randomUUID());
  const pending=await read('pendingDrafts');
  assert.equal(pending.pendingDrafts[0].id,draft.id);
  assert.equal(pending.pendingDrafts[0].amount,'10.50 BYN');
  const posted=await human('drafts/'+draft.id+'/confirm','confirm:'+draft.id);
  const incoming=await human('demo/incoming','incoming');
  assert.equal((await read('pendingDrafts')).total,0);
  const actual=await read('receipts');
  assert.equal(actual.total,historic.length+2);
  assert.ok(actual.receipts.every(row=>row.payeeName && row.status==='posted' && !('eventKey' in row)));
  for(const [id,direction,value] of [[posted.id,'outgoing',1050],[incoming.id,'incoming',incoming.amountMinor]]){
    const detail=await read('receiptDetail',{id});
    assert.equal(detail.found,true);
    assert.equal(detail.receipt.amountMinor,value);
    assert.equal(detail.receipt.direction,direction);
    assert.deepEqual(detail.receipt,actual.receipts.find(row=>row.id===id));
    assert.deepEqual(await read('receiptDetail',{id},other),{found:false,id});
  }
  const credit=actual.receipts.find(r=>r.direction==='incoming');
  assert.equal('feeMinor' in credit,false);
  assert.equal(actual.receipts.find(r=>r.id===posted.id).totalMinor,posted.totalMinor);
  assert.deepEqual((await read('receiptDetail',{id:posted.transaction.id})).receipt,(await read('receiptDetail',{id:posted.id})).receipt);
  assert.equal((await read('receipts',{},other)).total,(await bank(other.sessionToken,'transactions')).transactions.length);
});
