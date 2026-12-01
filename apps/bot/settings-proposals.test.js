import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepareSettingsProposal as prepare,validateSettingsTool,invalidFloorAmount,requestedSettingTool} from './settings-proposals.js';
import {handler} from '../fresh-synthetic-bank/core.mjs';
import {sqliteStore} from '../fresh-synthetic-bank/sqlite-store.mjs';

const mainFloor={accountId:'main',currency:'BYN',floorMinor:50000};
function fixture(){
  const calls=[];
  return {calls,async read(...args){
    calls.push(args);assert.equal(args.length,1);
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

test('settings schemas reject extra permissions and malformed amounts',()=>{
  for(const [name,args] of [['setFloor',mainFloor],['prepareBalanceFloor',{...mainFloor,ticket:'x'}],['prepareBalanceFloor',{...mainFloor,floorMinor:-1}]]){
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

test('prepare-only wording preserves a human-reviewed floor, and negative floors are caught before tool selection',async()=>{
  const {read}=fixture();
  const message='Подготовь изменение порога остатка основного счёта на 513,27 BYN. Не сохраняй без моего нажатия.';
  assert.equal(requestedSettingTool(message),'prepareBalanceFloor');
  assert.equal((await prepare('prepareBalanceFloor',{...mainFloor,floorMinor:51327},message,read)).preview.floorMinor,51327);
  for(const amount of ['минус 50','−50','-50']){
    const request='Поставь порог остатка '+amount+' BYN на основном счёте.';
    assert.equal(requestedSettingTool(request),'prepareBalanceFloor');
    assert.equal(invalidFloorAmount(request),true);
  }
  assert.equal(invalidFloorAmount(message),false);
});
