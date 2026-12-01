import test from 'node:test';
import assert from 'node:assert/strict';
import {preparePromiseProposal,requestedPromiseTool,validatePromiseProposalTool} from './promise-review-handoff.js';

const name='preparePromiseReview';
const one={id:'00000000-0000-4000-8000-000000000001',version:2,status:'open',payer:'ООО «Колос»',dueDate:'2026-07-26',currency:'BYN',amountMinor:40000};
const two={...one,id:'00000000-0000-4000-8000-000000000002',payer:'Клиент Мост',amountMinor:10000};
const receipt={id:'t5',at:'2026-07-21T12:00:00Z',currency:'BYN',amountMinor:40000};
function setup(records=[one,two],incoming=[receipt]){
  const calls=[];
  const data={records:structuredClone(records),incoming:structuredClone(incoming)};
  const original=structuredClone(data);
  const generate=(args,text)=>preparePromiseProposal(name,args,text,async(...params)=>{
    assert.equal(params.length,1,'must only use authenticated reads');
    const [path]=params;calls.push(path);
    if(path==='promises')return data;
    assert.ok(path.startsWith('promise-reviews?date='));
    const requested=new URLSearchParams(path.split('?')[1]).get('date');
    return {date:requested==='завтра'?'2026-07-23':null};
  });
  return {generate,calls,unchanged:()=>assert.deepEqual(data,original)};
}

test('existing promise edit, reschedule and cancel produce only a versioned human review',async()=>{
  const {generate,calls,unchanged}=setup();
  const edit=await generate({mode:'edit',payer:'Колос',date:'завтра',amountMinor:15050,currency:'USD'},
    'Перенеси обещание ООО «Колос» на завтра, сумма будет 150,50 USD');
  assert.deepEqual(edit,{status:'review',preview:{kind:'reviewPromise',mode:'edit',...one,
    proposedDate:'2026-07-23',proposedAmountMinor:15050,proposedCurrency:'USD'}});
  const cancel=await generate({mode:'cancel',id:two.id},'Отмени обещание '+two.id);
  assert.deepEqual(cancel.preview,{kind:'reviewPromise',mode:'cancel',...two});
  const named=await generate({mode:'edit',payer:'Клиент Мост'},'Исправь обещание от Клиент Мост');
  assert.equal(named.preview.id,two.id);
  assert.deepEqual(calls,['promises','promise-reviews?date='+encodeURIComponent('завтра'),'promises','promises']);
  unchanged();
});

test('wrong, missing, ambiguous or closed promises cannot open an unrelated form',async()=>{
  const second={...two,payer:one.payer,status:'overdue'};
  const closed={...one,id:'00000000-0000-4000-8000-000000000003',payer:'Архив',status:'cancelled'};
  const {generate,unchanged}=setup([one,second,closed]);
  const ambiguous=await generate({mode:'cancel',id:one.id},'Отмени обещание Колос');
  assert.equal(ambiguous.status,'clarify');assert.equal(ambiguous.candidates.length,2);
  assert.equal((await generate({mode:'cancel'},'Отмени обещание Колос на 100 BYN')).preview.id,second.id);
  for(const [args,text,reason] of [
    [{mode:'cancel',id:second.id},'Отмени обещание '+one.id,'selection_does_not_match_request'],
    [{mode:'cancel',id:one.id},'Отмени обещание','specify_payer_or_promise_id'],
    [{mode:'cancel'},'Отмени обещание 11111111-2222-4333-8444-555555555555','promise_not_found'],
    [{mode:'cancel'},'Отмени обещание Архив','promise_closed'],
    [{mode:'edit',date:'завтра'},'Перенеси '+one.id+' на сегодня','verify_new_date'],
    [{mode:'edit',date:'2026-02-31'},'Перенеси '+one.id+' на 2026-02-31','invalid_date'],
    [{mode:'edit',amountMinor:10,currency:'USD'},'Измени '+one.id+' на 10 BYN','verify_new_amount'],
    [{mode:'edit',amountMinor:15000,currency:'BYN'},'Исправь сумму '+one.id+' на −150 BYN','verify_new_amount'],
    [{mode:'edit',amountMinor:15000,currency:'BYN'},'Исправь сумму '+one.id+' на минус 150 BYN','verify_new_amount'],
    [{mode:'cancel'},'Не отменяй обещание '+one.id,'specify_requested_action'],
    [{mode:'cancel'},'Как отменить обещание '+one.id+'?','specify_requested_action'],
    [{mode:'cancel'},'Перенеси обещание '+one.id,'specify_requested_action'],
  ]){
    const result=await generate(args,text);assert.equal(result.reason,reason);assert.equal(result.preview,undefined);
  }
  unchanged();
});

test('delete by promise ID and payer opens only the cancellation review',async()=>{
  const {generate,calls,unchanged}=setup();
  const message='Удали обещание '+one.id+' от '+one.payer;
  assert.equal(requestedPromiseTool(message),name);
  assert.deepEqual(await generate({mode:'cancel',id:one.id},message),{
    status:'review',preview:{kind:'reviewPromise',mode:'cancel',...one}
  });
  for(const payer of [two.payer,'Незнакомый плательщик']){
    const result=await generate({mode:'cancel',id:one.id},'Удалите обещание '+one.id+' от '+payer);
    assert.equal(result.reason,'selection_does_not_match_request');
    assert.equal(result.preview,undefined);
  }
  const negated='Не удали обещание '+one.id;
  assert.equal(requestedPromiseTool(negated),undefined);
  assert.equal((await generate({mode:'cancel',id:one.id},negated)).reason,'specify_requested_action');
  assert.deepEqual(calls,['promises','promises','promises']);
  unchanged();
});

test('matching uses only available posted operations of the same currency and amount',async()=>{
  const other={...receipt,id:'t6'},dollars={...receipt,id:'t7',currency:'USD'};
  const unique=await setup([one],[receipt,dollars]).generate({mode:'match'},'Сверь обещание Колос');
  assert.equal(unique.preview.transactionId,'t5');assert.equal(unique.preview.matchCount,1);
  const {generate,unchanged}=setup([one],[receipt,other,dollars]);
  const choice=await generate({mode:'match'},'Сверь обещание Колос с поступлением');
  assert.equal(choice.preview.matchCount,2);assert.equal(choice.preview.transactionId,undefined);
  assert.equal((await generate({mode:'match',transactionId:'t6'},'Сверь обещание Колос с поступлением t6')).preview.transactionId,'t6');
  for(const [args,text] of [[{mode:'match',transactionId:'t5'},'Сверь обещание Колос'],
    [{mode:'match'},'Сверь обещание Колос с поступлением t7'],[{mode:'match'},'Сверь обещание Колос с поступлением t999']]){
    assert.equal((await generate(args,text)).reason,'transfer_does_not_match');
  }
  assert.equal((await setup([one],[dollars]).generate({mode:'match'},'Сверь обещание Колос')).reason,'no_matching_incoming');
  unchanged();
});

test('invalid arguments cannot access or mutate the bank',async()=>{
  for(const args of [null,{},[],{mode:'accept'},{mode:'cancel',id:'../promises'},
    {mode:'cancel',date:'завтра'},{mode:'match',amountMinor:1,currency:'USD'},
    {mode:'edit',amountMinor:1},{mode:'edit',currency:'RUB',amountMinor:500},
    {mode:'edit',amountMinor:1.5,currency:'BYN'},{mode:'edit',send:true}]){
    assert.throws(()=>validatePromiseProposalTool(name,args),/invalid_promise_proposal/);
    const {generate,calls}=setup();
    await assert.rejects(generate(args,'Отмени обещание'),/invalid_promise_proposal/);
    assert.deepEqual(calls,[]);
  }
});

test('a promise assigned to one BYN account cannot match another account’s receipts',async()=>{
  const assigned={...one,accountId:'reserve'};
  const main={...receipt,accountId:'main'},reserve={...receipt,id:'t6',accountId:'reserve'};
  const prepare=(incoming,args={mode:'match'},message='Сверь обещание Колос')=>setup([assigned],incoming).generate(args,message);
  assert.equal((await prepare([main])).reason,'no_matching_incoming');
  const valid=await prepare([main,reserve]);assert.equal(valid.preview.transactionId,'t6');assert.equal(valid.preview.matchCount,1);
  assert.equal(valid.preview.accountId,'reserve');
  assert.equal((await prepare([main,reserve],{mode:'match',transactionId:'t5'},'Сверь обещание Колос с t5')).reason,'transfer_does_not_match');
});
