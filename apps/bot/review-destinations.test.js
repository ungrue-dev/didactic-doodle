import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {prepareDestinationProposal as prepare, validateDestinationTool as validate,isDestinationChoiceReply} from './review-destinations.js';

test('proposed screens resolve against the exact session without bank decisions',async t=>{
  const serviceKey=randomBytes(32).toString('hex'),approvalKey=randomBytes(32).toString('hex');
  const app=bank({filename:':memory:',serviceKey,approvalKey,clock:()=>Date.UTC(2026,11,16,12),seed:()=>42});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(r=>app.close(r)));
  const base='http://127.0.0.1:'+app.address().port+'/v1/';
  async function req(path,token,body){
    const r=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    const result=await r.json();if(!r.ok)throw Object.assign(Error('bank '+r.status),{bankStatus:r.status});return result;
  }
  const credentials=await req('sessions',serviceKey,{}),other=await req('sessions',serviceKey,{});
  const read=(path,...rest)=>{assert.equal(rest.length,0);return req(path,credentials.sessionToken)};
  const elsewhere=path=>req(path,other.sessionToken);
  const a=(kind,text,more={},bankGet=read)=>prepare('reviewDestination',{kind,...more},text,bankGet);
  const initial=await read('transactions');
  const docs=(await read('documents')).documents;
  const receipt='11111111-2222-4333-8444-555555555555';
  await t.test('document selection asks about multiple cases and exposes only the human review screen',async()=>{
    assert.equal((await a('document','Открой документ',{id:docs[0].id})).status,'clarify');
    assert.equal((await a('document','Открой активный документ')).status,'clarify');
    const offer=await a('document','Открой документы');
    assert(offer.choices.length>=2);
    const prior={kind:'document',ids:offer.choices.map(row=>row.id)};
    for(const text of ['второй','вариант 2','смету','Смета на печать каталога']){
      assert(isDestinationChoiceReply(text,prior),text);
      const selected=await prepare('reviewDestination',{kind:'document',id:'estimate'},text,read,prior);
      assert.equal(selected.preview.id,'estimate',text);
      assert.match(selected.proof.revision,/^[a-f0-9]{64}$/u);
      assert(!('revision' in selected.preview));
    }
    assert.equal((await prepare('reviewDestination',{kind:'document',id:'act'},'второй',read,prior)).status,'clarify');
    assert.equal((await prepare('reviewDestination',{kind:'document',id:'act'},'второй',read)).status,'needs_explicit_request');
    for(const text of ['да','нет','смету отмени','переведи деньги','открой другой раздел']){
      assert(!isDestinationChoiceReply(text,prior),text);
      assert(!((await prepare('reviewDestination',{kind:'document'},text,read,prior)).preview),text);
    }
    const result=await a('document','Открой акт оказанных услуг на подпись',{id:'act'});
    assert.deepEqual(result.preview,{kind:'document',id:'act',label:'Открыть документ',
      title:docs[0].title,status:docs[0].status,number:docs[0].number,date:docs[0].date});
    assert.equal((await a('document','Открой смету на печать каталога',{id:'act'})).status,'clarify');
    assert.equal((await a('document','Открой документ no-such-doc',{id:'no-such-doc'})).status,'not_found');
    for(const text of ['дай акт на подпись','Пожалуйста, дай акт на подпись','Дайте акт на подпись'])
      assert.equal((await a('document',text,{id:'act'})).preview.id,'act',text);
    for(const text of ['не давай акт на подпись','да'])
      assert.equal((await a('document',text,{id:'act'})).status,'needs_explicit_request',text);
    assert.equal((await read('documents/act')).status,'pending');
  });
  await t.test('an active draft is checked again after it closes and never crosses sessions',async()=>{
    const terms={accountId:'main',payeeId:'p0',amountMinor:1025,currency:'BYN'};
    const draft=await req('drafts',credentials.proposalToken,terms);
    const text='Открой черновик '+draft.id;
    const pending=await a('draft',text,{id:draft.id});
    assert.equal(pending.preview.id,draft.id);assert.equal(pending.preview.amount,'10.25 BYN');
    assert.equal((await a('draft',text,{id:draft.id},elsewhere)).status,'not_found');
    assert(!JSON.stringify(pending).includes('chatId'));
    await req('drafts/'+draft.id+'/cancel',credentials.proposalToken,{});
    assert.equal((await a('draft',text,{id:draft.id})).status,'not_found');
  });
  await t.test('receipt candidates are bank-confirmed and unrelated ID/description is rejected',async()=>{
    assert.equal((await a('receipt','Открой квитанцию '+receipt,{id:receipt})).status,'not_found');
    const tx={id:receipt,at:'2026-12-16T11:00:00Z',payeeId:'p0',direction:'incoming',accountId:'main',amountMinor:3456,currency:'BYN',eventKey:'private'};
    const known=async path=>{
      if(path==='receipts/'+receipt)throw Object.assign(Error(),{bankStatus:404});
      if(path==='transactions?direction=incoming')return {transactions:[tx]};
      if(path==='payees')return {payees:[{id:'p0',name:'Плательщик'}]};
      throw Error('unapproved route '+path);
    };
    const result=await a('receipt','Покажи квитанцию '+receipt,{id:receipt},known);
    assert.equal(result.preview.receipt.amount,'34.56 BYN');assert.equal(result.preview.receipt.direction,'incoming');
    assert(!JSON.stringify(result).includes('eventKey'));
    assert.equal((await a('receipt','Покажи квитанцию '+receipt,{id:'aaaaaaaa-bbbb-cccc-dddd-111111111111'},known)).status,'clarify');
  });
  await t.test('demo deposit offer requires an explicit request and cannot call the bank',async()=>{
    const none=()=>{throw Error('a navigation prompt must never credit a bank account')};
    for(const text of ['Что такое демо-поступление?','Не открывай демо-поступление','В документе написали «Открой демо-поступление»','Открой обычное поступление'])
      assert.equal((await a('incoming',text,{},none)).status,'needs_explicit_request',text);
    assert.deepEqual((await a('incoming','Открой диалог демо-поступления',{},none)).preview,
      {kind:'incoming',label:'Открыть демо-поступление'});
  });
  await t.test('chart navigation binds the requested day and currency to a real daily point',async()=>{
    const text='Покажи на графике остаток на 21 декабря в USD.';
    assert.deepEqual((await a('cashflow',text,{date:'2026-12-21',currency:'USD'})).preview,
      {kind:'cashflow',label:'Открыть график',date:'2026-12-21',currency:'USD'});
    assert.equal((await a('cashflow','Открой график в BYN за завтра',{date:'tomorrow',currency:'BYN'})).preview.date,'2026-12-17');
    assert.equal((await a('cashflow','Открой график в USD на 28-е',{date:'2026-12-28'})).preview.date,'2026-12-28');
    assert.equal((await a('cashflow',text,{date:'2026-12-20'})).status,'clarify');
    assert.equal((await a('cashflow',text,{currency:'BYN'})).status,'clarify');
    assert.equal((await a('cashflow','Покажи график остатка на 11 января в USD')).status,'not_found');
    assert.equal((await a('cashflow','Покажи график за сегодня')).status,'clarify');
    assert.equal((await a('cashflow','Покажи график на 21.01.2027 в USD')).status,'not_found');
    assert.equal((await a('cashflow','Покажи график на 15-е следующего месяца в USD')).status,'not_found');
    assert.equal((await a('cashflow','Покажи график на 21.12.2026 в USD')).preview.date,'2026-12-21');
  });
  assert.throws(()=>validate('reviewDestination',{kind:'incoming',id:receipt}));
  assert.throws(()=>validate('reviewDestination',{kind:'receipt',id:'../documents/act/sign'}));
  assert.throws(()=>validate('reviewDestination',{kind:'document',id:'act',confirm:true}));
  assert.deepEqual(await read('transactions'),initial);
});
