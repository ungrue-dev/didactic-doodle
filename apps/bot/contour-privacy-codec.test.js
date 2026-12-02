import test from 'node:test';
import assert from 'node:assert/strict';
import {createContourPrivacy} from './contour-privacy.js';
import {systemPrompt} from './contour-prompt-parts.js';

const response=message=>({choices:[{message}]});
function decodeCall(codec,name,args){
  const tool_calls=[{id:'test',type:'function',function:{name,arguments:JSON.stringify(args)}}];
  return JSON.parse(codec.decodeCompletion(response({tool_calls}),[name]).choices[0].message.tool_calls[0].function.arguments);
}

test('known bank names take precedence over otherwise ordinary banking words, even in earlier history',()=>{
  const codec=createContourPrivacy();
  const messages=codec.encodeMessages([
    {role:'user',content:'Оплати Первый Платеж'},
    {role:'assistant',content:'Выбираю первый платеж'},
    systemPrompt('Список.',{data:{recipientDirectory:[{id:'private-id',name:'Первый Платеж'}]}}),
  ]);
  const row=JSON.parse(messages[2].content.slice('Список. '.length)).recipientDirectory[0];
  assert.equal(messages[0].content,'оплати '+row.name);
  assert.equal(messages[1].content,'выбираю '+row.name);
  assert.equal(codec.decodeCompletion(response({content:row.name})).choices[0].message.content,'Первый Платеж');
  assert.ok(!JSON.stringify(messages).includes('private-id'));
});

test('unknown subtrees never expose keys or nested numeric fields, and known opaque fields reject embedded objects',()=>{
  const codec=createContourPrivacy();
  const projected=codec.encodeField('',{selectedPayee:{id:'private',name:'Платёж',unexpected:{name:'Клиент',amountMinor:987654321}},
    privateMetadata:{currency:'BYN',amountMinor:987654321},registered:false,account:undefined});
  const payload=JSON.stringify(projected);
  for(const word of ['private','Платёж','unexpected','Клиент','987654321','privateMetadata','account'])assert.ok(!payload.includes(word));
  assert.equal(projected.registered,false);
  for(const field of ['name','date','unp','body','currency'])assert.throws(()=>codec.encodeField(field,{amountMinor:987654321}));
  assert.notEqual(codec.encodeField('date','2026-02-30'),'2026-02-30');
});

test('a promise and multiple draft rows can return using their own evidence and a valid typed amount or date',()=>{
  const codec=createContourPrivacy();
  const promise={accountId:'reserve',payer:'Лён',amountMinor:34599,currency:'BYN',date:'2026-12-20'};
  const source={promiseCollection:{terms:promise,complete:true,registered:false,payerCandidates:['Лён'],missing:[],ambiguous:[]},
    requestedTool:'proposeBatch',requestedRows:[{quote:'Оплати мастерской',amountMinor:12345},{quote:'Оплати издательству',amountMinor:23456}]};
  const row=codec.encodeField('',source);
  const collection=row.promiseCollection;
  assert.equal(collection.terms.payer,collection.payerCandidates[0]);
  assert.equal(collection.terms.amountMinor,34599);
  assert.equal(collection.terms.date,'2026-12-20');
  assert.deepEqual(decodeCall(codec,'registerPromise',collection.terms),promise);
  assert.equal(row.requestedTool,'proposeBatch');
  assert.deepEqual(decodeCall(codec,'proposeBatch',{items:row.requestedRows}),{items:source.requestedRows});
  const chosen=codec.encodeField('id','low-balance');
  assert.deepEqual(decodeCall(codec,'reviewDestination',{kind:'cashflow',accountId:chosen,date:'tomorrow'}),
    {kind:'cashflow',accountId:'low-balance',date:'tomorrow'});
});

test('restores only references minted for this request and discards unusable calls',()=>{
  const codec=createContourPrivacy(),other=createContourPrivacy();
  const id=codec.encodeField('id','draft-local');
  const foreign=other.encodeField('id','draft-local');
  assert.notEqual(id,foreign);
  assert.match(id,/^\[R_[0-9A-V]{12}\]$/u);
  for(const bad of [foreign,'draft-local','[REF_000000000000000000000000_1]',false])assert.throws(()=>decodeCall(codec,'status',{draftId:bad}));
  assert.deepEqual(decodeCall(codec,'status',{draftId:id}),{draftId:'draft-local'});
  assert.throws(()=>decodeCall(codec,'status',{}));
  assert.throws(()=>decodeCall(codec,'transactions',{surprise:'x'}));
  assert.throws(()=>decodeCall(codec,'confirm',{}));
  assert.throws(()=>codec.decodeCompletion(response({content:'[REF_bad]'})));
  for(const broken of ['[REF…_5]','[REF..._5]','REF…_5',id.replace('_','…'),id.slice(0,-3),id.slice(1)]){
    assert.throws(()=>codec.decodeCompletion(response({content:'Перевод для '+broken})),{code:'contour_model_reply_invalid'});
    assert.throws(()=>decodeCall(codec,'status',{draftId:broken}));
  }
  const literal='[REF_000000000000000000000000_1]';
  const encoded=codec.encodeField('name',literal);
  assert.equal(codec.decodeCompletion(response({content:encoded})).choices[0].message.content,literal);
});

test('forecast rows keep typed dates and money while private documents and identity fields stay opaque',()=>{
  const codec=createContourPrivacy(),days=[['2026-12-02',null,'45.00',null,'300.00','100.00','1255.00']];
  const data=codec.encodeField('',{accounts:[{accountId:'reserve',currentBalance:'1055.00',days}],document:{body:'Тайный текст',signature:{signer:'Вася'}}});
  assert.deepEqual(data.accounts[0].days,days);
  assert.equal(data.accounts[0].currentBalance,'1055.00');
  assert.ok(!JSON.stringify(data).includes('Тайный'));
  assert.ok(!JSON.stringify(data).includes('Вася'));
});

test('the currency in a denominated sum is still available when an account ID uses its lowercase code',()=>{
  const codec=createContourPrivacy();
  const account=codec.encodeField('accountId','usd');
  const messages=codec.encodeMessages([{role:'user',content:'Переведи 500 USD'},{role:'user',content:'Выбираю usd'}]);
  assert.equal(messages[0].content,'переведи 500 USD');
  assert.equal(messages[1].content,'выбираю '+account);
  assert.deepEqual(codec.encodeField('receivedToday',{USD:12345,BYN:67890,unknown:987654321}),{USD:12345,BYN:67890});
});

test('a verified Russian promise date is identical in the user message, bank terms and decoded registerPromise arguments',()=>{
  const codec=createContourPrivacy();
  const props={payer:'ООО „Лён“',date:'12 декабря',amountMinor:10000,currency:'BYN'};
  const [user,bank]=codec.encodeMessages([{role:'user',content:'Мне должны выплатить 100 бун 12 декабря'},
    {role:'system',content:JSON.stringify({promiseCollection:{terms:props}})}]);
  const prepared=JSON.parse(bank.content).promiseCollection.terms;
  assert.ok(user.content.includes(props.date));
  assert.equal(prepared.date,props.date);
  assert.deepEqual(decodeCall(codec,'registerPromise',prepared),props);
  for(const value of ['завтра','через две недели','29 февраля','01.12.2026','12 декабря 2026 года'])assert.equal(codec.encodeField('date',value),value);
  for(const value of ['31 ноября','29 февраля 2025 года','3 декабря 99999999','１２ декабря','12 декабря клиента','12 декабря​',' 12 декабря']){
    assert.notEqual(codec.encodeField('date',value),value);
  }
});

test('indexing a name preserves the intent and amount on either side of its reference',()=>{
  const codec=createContourPrivacy();
  const recipient=codec.encodeField('name','Первый Платёж');
  const messages=codec.encodeMessages([
    {role:'user',content:'Переведи контрагенту Первый Платёж 17 BYN с Основного счёта'},
    {role:'user',content:'Оплати 17 BYN получателю первый платёж с Резервного счёта'},
  ]);
  assert.deepEqual(messages.map(row=>row.content),[
    'переведи контрагенту '+recipient+' 17 BYN с основного счета',
    'оплати 17 BYN получателю '+recipient+' с резервного счета',
  ]);
});

test('one known document title inside quotes yields exactly one selectable reference',()=>{
  for(const [opening,closing] of [['«','»'],['„','“'],['"','"']]){
    const codec=createContourPrivacy();
    const title='Смета на печать каталога',id=codec.encodeField('id',title);
    const [user]=codec.encodeMessages([{role:'user',content:'Прочитай документ '+opening+title+closing+' и назови его номер.'}]);
    assert.equal(user.content,'прочитай документ '+id+' и назови его номер .');
  }
});
