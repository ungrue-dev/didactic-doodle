import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepareSettingsProposal as prepare,validateSettingsTool} from './settings-proposals.js';
import {handler} from '../fresh-synthetic-bank/core.mjs';
import {sqliteStore} from '../fresh-synthetic-bank/sqlite-store.mjs';

const mainFloor={accountId:'main',currency:'BYN',floorMinor:50000};
const original={regime:'income-tax',year:2026,quarter:3,incomeMinor:200000,thresholdIncomeMinor:300000,expensesMinor:100000,paidMinor:5000,priorAccruedMinor:0,deductionsMinor:0};
function fixture(){
  const calls=[];
  const profile={version:7,currency:'BYN',inputs:{...original}};
  return {calls,profile,async read(...args){
    calls.push(args);assert.equal(args.length,1);
    if(args[0]==='taxes')return profile;
    assert.equal(args[0],'balance-floors');
    return {accounts:[{id:'main',name:'Основной',floorMinor:0,currency:'BYN'},{id:'usd',name:'Валютный',floorMinor:11000,currency:'USD'}]};
  }};
}

test('amount, account, currency and absolute setting agree across Russian word orders',async()=>{
  const {read,calls}=fixture();
  for(const message of ['Поставь, пожалуйста, порог для основного счёта в 500 BYN','На основном счёте хочу держать минимум 500 рублей','Установи порог остатка: 500 на основном счёте.']){
    const result=await prepare('prepareBalanceFloor',mainFloor,message,read);
    assert.deepEqual(result,{status:'review',preview:{kind:'balanceFloor',accountId:'main',accountName:'Основной',currency:'BYN',previousMinor:0,floorMinor:50000}});
  }
  assert.deepEqual(calls,Array(3).fill(['balance-floors']));
  const explicit=await prepare('prepareBalanceFloor',{...mainFloor,floorMinor:null},'Отключи порог основного счёта',read);
  assert.equal(explicit.preview.floorMinor,null);
  const zero=await prepare('prepareBalanceFloor',{...mainFloor,floorMinor:0},'Укажи порог для основного счёта 0 BYN',read);
  assert.equal(zero.status,'unchanged');
});

test('questions and quoted, relative, delegated, mixed or mismatched changes do not produce a floor preview',async()=>{
  const {calls,read}=fixture();
  for(const message of ['Что будет, если я хочу держать на основном счёте минимум 500 рублей?','Не ставь порог основного счёта 500 BYN',
    'Поставь порог резервного счёта 500 BYN','Поставь порог основного счёта 500 USD','Поставь порог основного счёта 500 EUR',
    'Поставь порог основного счёта 500 BYN и сделай перевод','Поставь порог основного счёта на 500 BYN больше',
    'Он сказал: «поставь порог основного счёта 500 BYN»','Поставь порог основного счёта 5 000 BYN','Поставь порог основного счёта 500 или 550 BYN',
    'Если упадёт остаток, поставь порог основного счёта 500 BYN','Пусть коллега поставит порог основного счёта 500 BYN']){
    assert.equal((await prepare('prepareBalanceFloor',mainFloor,message,read)).status,'clarify',message);
  }
  assert.equal(calls.length,0);
  assert.equal((await prepare('prepareBalanceFloor',{...mainFloor,currency:'USD'},'Установи порог основного счёта 500 USD',read)).status,'clarify');
});

test('explicit tax edits copy the bank version and all other register fields, without writing',async()=>{
  const {calls,read,profile}=fixture();
  const changes={expensesMinor:50000,paidMinor:12345};
  const {preview}=await prepare('prepareTaxUpdate',{changes},'Обнови в налоговом профиле расходы на 500 BYN и уже уплаченный налог на 123,45 BYN',read);
  assert.deepEqual(preview,{kind:'taxUpdate',currency:'BYN',version:7,inputs:{...original,...changes},changes:[
    {field:'expensesMinor',before:100000,after:50000},{field:'paidMinor',before:5000,after:12345}]});
  const year=await prepare('prepareTaxUpdate',{changes:{year:2027,quarter:2,regime:'single-tax'}},'Измени в налоговом профиле год на 2027, квартал на 2 и режим на единый налог',read);
  assert.deepEqual(year.preview.inputs,{...original,year:2027,quarter:2,regime:'single-tax'});
  assert.deepEqual(profile.inputs,original);assert.equal(profile.version,7);assert.deepEqual(calls,[['taxes'],['taxes']]);
});

test('tax proposals require field-specific evidence and a consistent register',async()=>{
  const {read,calls}=fixture();
  for(const [changes,message] of [
    [{expensesMinor:10000},'Если изменить расходы в налоговом профиле на 100 BYN, какой будет налог?'],
    [{expensesMinor:10000},'Обнови в налоговом профиле доходы на 100 BYN'],
    [{expensesMinor:10000},'Обнови расходы в налоговом профиле на 100 USD'],
    [{expensesMinor:10000,paidMinor:10000},'Обнови расходы в налоговом профиле на 100 BYN'],
    [{expensesMinor:9000,paidMinor:10000},'Обнови в налоговом профиле расходы на 100 BYN и уплаченный налог на 90 BYN'],
    [{expensesMinor:10000},'Измени в налоговом профиле расходы на 100 BYN и уплаченный налог на 20 BYN'],
    [{expensesMinor:10000},'Обнови в налоговом профиле расходы на 100 BYN больше'],
  ]) assert.equal((await prepare('prepareTaxUpdate',{changes},message,read)).status,'clarify',message);
  assert.equal(calls.length,0);
  assert.equal((await prepare('prepareTaxUpdate',{changes:{incomeMinor:800000}},'Измени налогооблагаемый доход на 8000 BYN',read)).status,'clarify');
  assert.equal((await prepare('prepareTaxUpdate',{changes:{expensesMinor:100000}},'Обнови в налоговом профиле расходы на 1000 BYN',read)).status,'unchanged');
});

test('settings schemas reject extra permissions, unsupported tax fields and malformed amounts',()=>{
  for(const [name,args] of [['setFloor',mainFloor],['prepareBalanceFloor',{...mainFloor,ticket:'x'}],['prepareBalanceFloor',{...mainFloor,floorMinor:-1}],
    ['prepareTaxUpdate',{changes:{taxDueMinor:5}}],['prepareTaxUpdate',{changes:{quarter:0}}],['prepareTaxUpdate',{changes:{regime:'unsupported'}}],['prepareTaxUpdate',{changes:{}}]]){
    assert.throws(()=>validateSettingsTool(name,args),/^Error: invalid$/);
  }
});

test('SQLite compares a reviewed floor atomically, supports replay and preserves legacy writes',async t=>{
  const store=sqliteStore(':memory:');t.after(()=>store.close());
  const serviceKey='s'.repeat(32), api=handler({store,serviceKey,approvalKey:'a'.repeat(32)});
  async function post(path,token,body){return api({url:'/v1/'+path,method:'POST',headers:new Headers({authorization:'Bearer '+token}),body:[Buffer.from(JSON.stringify(body))]})}
  const {proposalToken}=await (await post('sessions',serviceKey,{})).json();
  const save=(value,expected={})=>post('balance-floors',proposalToken,{accountId:'main',currency:'BYN',floorMinor:value,...expected});
  const outcomes=await Promise.all([save(100,{expectedFloorMinor:null}),save(200,{expectedFloorMinor:null})]);
  assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409]);
  const winner=(await outcomes.find(r=>r.ok).json()).accounts.find(a=>a.id==='main').floorMinor;
  assert.equal((await save(winner,{expectedFloorMinor:null})).status,200);
  assert.equal((await save(null,{expectedFloorMinor:300})).status,409);
  assert.equal((await save(null,{expectedFloorMinor:winner})).status,200);
  assert.equal((await save(50)).status,200);
});
