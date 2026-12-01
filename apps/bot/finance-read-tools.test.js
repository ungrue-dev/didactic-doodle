import {test} from 'node:test';
import assert from 'node:assert/strict';
import {financeReadTools,readFinanceTool,validateFinanceTool} from './finance-read-tools.js';
import {monthlyCashflow} from '../fresh-synthetic-bank/monthly-cashflow.mjs';
import {createDemoTaxRegister,taxSnapshot} from '../fresh-synthetic-bank/taxes.mjs';
import {promiseSnapshot} from '../fresh-synthetic-bank/promises.mjs';
import {promiseRead} from './promised-incoming.js';
import {listFloors} from '../fresh-synthetic-bank/balance-floor.mjs';

// UTC is still July 21; Minsk has crossed midnight and the half-year tax is due.
const now = Date.parse('2026-07-21T21:15:00Z');
const accounts = [
  {id:'main',name:'Основной',currency:'BYN',status:'open',balanceMinor:1323},
  {id:'reserve',name:'Резервный',currency:'BYN',status:'open',balanceMinor:0},
  {id:'usd',name:'Валютный',currency:'USD',status:'open',balanceMinor:1802},
  {id:'archive',name:'Архив',currency:'BYN',status:'closed',balanceMinor:0},
];
function fixture(time=now) {
  const state = {taxRegister:createDemoTaxRegister(time),balanceFloors:{'main:BYN':0,'usd:USD':1501},tx:[],
    promises:{first:{status:'open',currency:'BYN',dueDate:'2026-07-22',amountMinor:127}}};
  const calls = [];
  async function bank(...args) {
    calls.push(args);
    assert.equal(args.length,1,'Finance tools may issue only GET requests, with no request body.');
    if (args[0]==='taxes') return taxSnapshot(state,time);
    if (args[0]==='balance-floors') return listFloors(state,accounts);
    if (args[0]==='monthly-cashflow') return monthlyCashflow(state,accounts,time);
    assert.fail('Unexpected GET ' + args[0]);
  }
  return {state,bank,calls};
}

test('finance arguments are whitelisted and rejected before a bank request',async () => {
  const names = financeReadTools.map(item => item.function.name);
  assert.deepEqual(names,['monthlyCashflow','taxEstimate','balanceFloors']);
  for (const name of names) validateFinanceTool(name,{});
  for (const [name,args] of [
    ['monthlyCashflow',{date:'2026-02-29'}],['monthlyCashflow',{date:'today',from:'2026-07-01'}],
    ['monthlyCashflow',{from:'2026-07-31',to:'2026-07-01'}],['monthlyCashflow',{currency:'EUR'}],
    ['monthlyCashflow',{date:null}],['monthlyCashflow',{from:'07.01.2026'}],['monthlyCashflow',[]],
    ['taxEstimate',{regime:'other'}],['balanceFloors',{floorMinor:42}],['balanceFloors',{accountId:'invalid'}],['setFloor',{}],
  ]) {
    const {calls,bank}=fixture();
    await assert.rejects(readFinanceTool(name,args,bank),/^Error: invalid$/);
    assert.deepEqual(calls,[]);
  }
});

test('per-date facts preserve bank actuals, negative closing forecast, the due tax and each currency',async () => {
  const {bank,calls,state}=fixture();
  const result=await readFinanceTool('monthlyCashflow',{date:'today',currency:'BYN'},bank);
  assert.equal(result.today,'2026-07-22');
  assert.deepEqual(result.accounts.map(a=>[a.accountId,a.accountName,a.currency,a.currentBalance]),
    [['main','Основной','BYN','13.23'],['reserve','Резервный','BYN','0.00']]);
  assert.equal(result.taxAccountId,'main');
  assert.deepEqual(result.unassigned,[{currency:'BYN',days:[{date:'2026-07-22',expectedIncoming:'1.27'}]}]);
  const row=Object.fromEntries(result.columns.map((key,i)=>[key,result.accounts[0].days[0][i]]));
  assert.deepEqual(row,{date:'2026-07-22',actualIncoming:'0.00',actualOutgoing:'0.00',actualClose:'13.23',
    expectedIncoming:'0.00',estimatedOutgoing:'0.00',taxDue:'1900.00',projectedClose:'-1886.77'});
  const before=structuredClone(state);
  state.taxRegister.inputs.regime='other';
  const unknown=await readFinanceTool('monthlyCashflow',{date:'today'},bank);
  assert.equal(unknown.accounts[0].taxKnown,false);
  assert.equal(unknown.accounts[0].days[0][result.columns.indexOf('taxDue')],null);
  assert.ok(unknown.accounts.slice(1).every(row=>row.taxKnown));
  assert.equal(unknown.accounts[2].currentBalance,'18.02');
  assert.deepEqual(calls,[['monthly-cashflow'],['monthly-cashflow']]);
  assert.deepEqual(state,{...before,taxRegister:{...before.taxRegister,inputs:{...before.taxRegister.inputs,regime:'other'}}});
});

test('returns complete, partial and outside-month ranges without inventing closing balances',async () => {
  const {bank}=fixture();
  const get=args=>readFinanceTool('monthlyCashflow',args,bank);
  const full=await get({});
  assert.deepEqual(full.accounts.map(c=>[c.accountId,c.days.length]),[['main',31],['reserve',31],['usd',31]]);
  assert.ok(JSON.stringify(full).length<9500,'Month has compact rows and one column header.');
  assert.equal((await get({date:'monthEnd'})).accounts[0].days[0][0],'2026-07-31');
  assert.equal((await get({date:'tomorrow'})).accounts[0].days[0][0],'2026-07-23');
  const partial=await get({from:'2026-06-29',to:'2026-07-02'});
  assert.equal(partial.status,'partial_range');
  assert.deepEqual(partial.accounts[0].days.map(day=>day[0]),['2026-07-01','2026-07-02']);
  const outside=await get({date:'2026-08-03'});
  assert.equal(outside.status,'outside_month');assert.deepEqual(outside.accounts,[]);
  const lastDay=fixture(Date.parse('2026-07-31T12:00Z'));
  assert.equal((await readFinanceTool('monthlyCashflow',{date:'tomorrow'},lastDay.bank)).status,'outside_month');
});

test('full tax estimate preserves the selected register, sources, deadlines, unpaid amounts and unknown regimes',async () => {
  const {bank,state}=fixture();
  const full=await readFinanceTool('taxEstimate',{},bank);
  assert.equal(full.status,'supported');assert.equal(full.inputs.income,'36750.00');
  assert.equal(full.inputs.thresholdIncome,'36750.00');assert.equal(full.inputs.priorAccrued,'1450.00');
  assert.equal(full.inputs.paid,'1450.00');assert.equal(full.reserve,'1900.00');
  assert.equal(full.accrued,'3350.00');assert.equal(full.due,'1900.00');assert.equal(full.priorOutstanding,'0.00');
  assert.equal(full.ratePercent,20);assert.equal(full.filingDate,'2026-07-20');assert.equal(full.dueDate,'2026-07-22');
  assert.ok(full.sources.some(s=>s.url.startsWith('https://nalog.gov.by/')));assert.ok(full.assumptions.length);
  state.taxRegister.inputs.regime='single-tax';
  const unsupported=await readFinanceTool('taxEstimate',{},bank);
  assert.equal(unsupported.status,'unsupported');assert.equal(unsupported.inputs.regime,'single-tax');
  assert.equal(unsupported.due,null);assert.equal(unsupported.ratePercent,null);assert.ok(unsupported.reason);
});

test('balance floors distinguish configured zero, disabled, closed and another currency',async () => {
  const {bank}=fixture();
  const selected=async accountId=>(await readFinanceTool('balanceFloors',{accountId},bank));
  assert.deepEqual((await selected('main')).accounts,[{id:'main',name:'Основной',currency:'BYN',floor:'0.00',enabled:true}]);
  assert.equal((await selected('reserve')).accounts[0].enabled,false);
  assert.equal((await selected('reserve')).accounts[0].floor,null);
  assert.equal((await selected('usd')).accounts[0].floor,'15.01');
  assert.equal((await selected('archive')).status,'account_unavailable');
  assert.equal((await readFinanceTool('balanceFloors',{},bank)).accounts.length,3);
});

test('failed reads and invalid bank amounts never become zero-valued results',async () => {
  for(const entry of financeReadTools){
    await assert.rejects(readFinanceTool(entry.function.name,{},async()=>{throw Error('offline')}),/offline/);
  }
  await assert.rejects(readFinanceTool('balanceFloors',{},async()=>({accounts:[{floorMinor:NaN}]})),/invalid_bank_finance_data/);
  await assert.rejects(readFinanceTool('taxEstimate',{},async()=>({supported:true})),/invalid_bank_finance_data/);
  await assert.rejects(readFinanceTool('monthlyCashflow',{},async()=>({})),/invalid_bank_finance_data/);
});

test('a specific account scopes the monthly tool, the unassigned bucket and weekly income forecasts',async()=>{
  const {bank,state}=fixture();
  state.promises.second={status:'open',currency:'BYN',accountId:'reserve',dueDate:'2026-07-22',amountMinor:250};
  const get=args=>readFinanceTool('monthlyCashflow',{date:'today',...args},bank);
  const reserve=await get({accountId:'reserve',currency:'BYN'});
  assert.equal(reserve.accounts.length,1);
  assert.equal(reserve.accounts[0].accountName,'Резервный');
  assert.deepEqual(reserve.unassigned,[]);
  assert.equal(reserve.accounts[0].days[0][reserve.columns.indexOf('projectedClose')],'2.50');
  assert.equal((await get({currency:'USD'})).accounts[0].accountId,'usd');
  assert.equal((await get({accountId:'archive'})).status,'account_unavailable');
  assert.equal((await get({accountId:'reserve',currency:'USD'})).status,'currency_unavailable');
  const legacy=await readFinanceTool('monthlyCashflow',{},async()=>({today:'2026-07-22',start:'2026-07-01',
    endInclusive:'2026-07-31',currencies:[]}));
  assert.equal(legacy.status,'account_forecast_unavailable');
  const periods=promiseRead(promiseSnapshot(state,now,accounts),'incomeForecast',taxSnapshot(state,now)).periods;
  for(const period of periods){
    assert.equal(period.accounts.find(a=>a.accountId==='reserve').promised,'2.50 BYN');
    assert.equal(period.accounts.find(a=>a.accountId==='main').promised,'0.00 BYN');
    assert.deepEqual(period.unassigned,[{currency:'BYN',promised:'1.27 BYN'}]);
    assert.equal('currencies' in period,false);
  }
});
