import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {bank} from './bank.mjs'
import {handler} from './core.mjs'
import {sqliteStore} from './sqlite-store.mjs'
import {taxRoute,taxSnapshot} from './taxes.mjs'
import {promiseSnapshot} from './promises.mjs'

const july = Date.parse('2026-07-14T12:00:00Z')
const base = {
  regime:'income-tax',year:2026,quarter:2,incomeMinor:1000000,thresholdIncomeMinor:1000000,
  expensesMinor:300000,deductionsMinor:100000,paidMinor:50000,priorAccruedMinor:70000,
}
function run(inputs={},now=july) {
  const state={tx:[],balance:12345678}
  const tax=taxRoute(state,'POST',{version:0,inputs:{...base,...inputs}},now).result
  return {state,tax}
}

test('Belarus 2026 tax uses YTD classified income, admitted expenses and applicable deductions; separates accrued, paid and old liabilities',()=>{
  const {tax,state}=run()
  assert.equal(tax.taxBaseMinor,600000)
  assert.equal(tax.ratePercent,20)
  assert.equal(tax.accruedMinor,120000)
  assert.equal(tax.periodAdjustmentMinor,50000)
  assert.equal(tax.priorOutstandingMinor,20000)
  assert.equal(tax.dueMinor,50000)
  assert.equal(tax.remainingMinor,70000)
  assert.equal(tax.reserveMinor,70000)
  assert.equal(tax.dueDate,'2026-07-22')
  state.tx.push({direction:'incoming',currency:'BYN',amountMinor:980000000,at:new Date(july).toISOString()})
  assert.deepEqual(taxSnapshot(state,july),tax)
  assert.equal(state.balance,12345678)
  assert.equal(run({paidMinor:80000}).tax.dueMinor,40000)
  const overpaid=run({paidMinor:200000,priorAccruedMinor:150000}).tax
  assert.equal(overpaid.periodAdjustmentMinor,-30000)
  assert.equal(overpaid.dueMinor,0)
  assert.equal(overpaid.creditMinor,80000)
  assert.equal(run({expensesMinor:1100000}).tax.accruedMinor,0)
})

test('higher threshold is based on gross YTD business income and reprices the whole base after exceeding it by one kopeck',()=>{
  const exact=run({thresholdIncomeMinor:50000000}).tax
  const over=run({thresholdIncomeMinor:50000001}).tax
  assert.equal(exact.accruedMinor,120000)
  assert.equal(over.ratePercent,30)
  assert.equal(over.accruedMinor,180000)
  assert.equal(over.dueMinor,110000)
  const rounded=run({incomeMinor:5,thresholdIncomeMinor:50000001,expensesMinor:0,deductionsMinor:0,paidMinor:0,priorAccruedMinor:0}).tax
  assert.equal(rounded.accruedMinor,2)
})

test('weekly and monthly forecasts deduct only outstanding tax due within the remaining interval, once and only in BYN',()=>{
  const {state,tax}=run()
  const extract=now=>promiseSnapshot(state,now).periods.map(p=>p.currencies.find(c=>c.currency==='BYN'))
  assert.deepEqual(extract(july).map(c=>c.taxDueMinor),[0,tax.dueMinor])
  const onDue=Date.parse('2026-07-22T20:59:59Z')
  const afterDue=onDue+1000
  for (const c of extract(onDue)) assert.equal(c.netMinor,c.totalMinor-tax.dueMinor)
  assert.deepEqual(extract(afterDue).map(c=>c.taxDueMinor),[0,0])
  assert.equal(taxSnapshot(state,afterDue).overdueMinor,tax.remainingMinor)
  assert.ok(promiseSnapshot(state,onDue).periods.every(p=>p.currencies.find(c=>c.currency==='USD').taxDueMinor===0))
  assert.equal(state.balance,12345678)
})

test('2026 calendar, unsupported periods and tax regimes remain explicit',()=>{
  for (const [q,filing,due] of [
    [1,'2026-04-22','2026-04-22'],[2,'2026-07-20','2026-07-22'],
    [3,'2026-10-20','2026-10-22'],[4,'2027-01-20','2027-01-22'],
  ]) {
    const {tax}=run({quarter:q,priorAccruedMinor:0})
    assert.equal(tax.filingDate,filing)
    assert.equal(tax.dueDate,due)
  }
  for(const unsupported of [{regime:'single-tax'},{regime:'other'},{year:2027}]){
    const {tax,state}=run(unsupported)
    assert.equal(tax.supported,false)
    assert.equal(tax.reserveMinor,null)
    assert.equal(promiseSnapshot(state,july).periods[0].currencies.find(c=>c.currency==='BYN').netMinor,null)
  }
  assert.ok(!taxSnapshot({},Date.parse('2025-11-01')).supported)
  assert.equal(taxSnapshot({},Date.parse('2027-01-21')).inputs.quarter,4)
  assert.ok(!taxSnapshot({},Date.parse('2027-01-23')).supported)
})

test('tax register is isolated, versioned and write-validated through the bank API',async()=>{
  const store=sqliteStore(':memory:')
  try {
    const serviceKey=randomBytes(32).toString('hex')
    const handle=handler({serviceKey,approvalKey:randomBytes(32).toString('hex'),store,clock:()=>july})
    async function call(token,route,body){
      const response=await handle(new Request('https://bank.test/v1/'+route,{
        headers:{authorization:'Bearer '+token},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),
      }))
      return [response.status,await response.json()]
    }
    const [,a]=await call(serviceKey,'sessions',{}),[,b]=await call(serviceKey,'sessions',{})
    const [,original]=await call(a.sessionToken,'taxes')
    assert.equal(original.source,'demo')
    assert.equal((await call(a.sessionToken,'taxes',{version:0,inputs:base}))[0],403)
    assert.equal((await call(a.proposalToken,'taxes',{version:0,inputs:{...base,expensesMinor:3.14}}))[0],400)
    const result=await call(a.proposalToken,'taxes',{version:0,inputs:base})
    assert.equal(result[1].source,'user')
    assert.deepEqual(await call(a.proposalToken,'taxes',{version:0,inputs:base}),result)
    assert.equal((await call(a.proposalToken,'taxes',{version:0,inputs:{...base,paidMinor:50100}}))[0],409)
    assert.deepEqual(await call(b.sessionToken,'taxes'),[200,original])
    assert.equal((await call(a.sessionToken,'promises'))[1].periods[1].currencies[0].taxDueMinor,result[1].dueMinor)
  } finally {store.close()}
})


test('a half-year estimate still includes unpaid first-quarter tax if its payment date is ahead',()=>{
  const april=Date.parse('2026-04-20T12:00:00Z')
  const {state,tax}=run({},april)
  assert.equal(tax.priorDueDate,'2026-04-22')
  assert.equal(tax.overdueMinor,0)
  const periods=promiseSnapshot(state,april).periods
  assert.ok(periods.every(p=>p.currencies.find(c=>c.currency==='BYN').taxDueMinor===tax.priorOutstandingMinor))
  const later=taxSnapshot(state,Date.parse('2026-04-23T12:00:00Z'))
  assert.equal(later.overdueMinor,tax.priorOutstandingMinor)
})

test('SQLite HTTP matrix for the tax register, calendar forecast and promise reconciliation',async t=>{
  const serviceKey=randomBytes(32).toString('hex')
  const server=bank({filename:':memory:',serviceKey,approvalKey:randomBytes(32).toString('hex'),
    clock:()=>Date.parse('2026-07-22T09:00:00Z'),seed:()=>42})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const root='http://127.0.0.1:'+server.address().port+'/v1/'
  let token=serviceKey
  async function api(route,body,status=200){
    const res=await fetch(root+route,{headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})})
    const data=await res.json()
    assert.equal(res.status,status,route+' — '+JSON.stringify(data))
    return data
  }
  token=(await api('sessions',{},201)).proposalToken
  const ledger=await api('transactions'),openingAccounts=await api('accounts')
  const line=(snapshot,period,currency)=>snapshot.periods.find(p=>p.kind===period).currencies.find(row=>row.currency===currency)
  let version=0
  async function save(patch){
    const tax=await api('taxes',{version,inputs:{...base,...patch}})
    assert.equal(tax.version,++version)
    return tax
  }
  await t.test('gross income one kopeck below, at and above the threshold; previous tax debt and credit',async()=>{
    for(const [thresholdIncomeMinor,rate,total] of [[49999999,20,120000],[50000000,20,120000],[50000001,30,180000]]){
      const tax=await save({thresholdIncomeMinor})
      assert.equal(tax.ratePercent,rate)
      assert.equal(tax.accruedMinor,total)
      assert.equal(tax.overdueMinor,20000)
      assert.equal(tax.dueMinor+tax.priorOutstandingMinor,tax.remainingMinor)
      const forecast=await api('promises')
      for(const period of ['week','month']){
        assert.equal(line(forecast,period,'BYN').taxDueMinor,tax.dueMinor)
        assert.equal(line(forecast,period,'USD').taxDueMinor,0)
      }
    }
    const credit=await save({paidMinor:200000})
    assert.equal(credit.creditMinor,80000)
    assert.equal(credit.reserveMinor,0)
    assert.equal(line(await api('promises'),'month','BYN').taxDueMinor,0)
  })
  await t.test('four reporting deadlines and unsupported tax regimes or years',async()=>{
    for(const [quarter,filing,due] of [[1,'2026-04-22','2026-04-22'],[2,'2026-07-20','2026-07-22'],
      [3,'2026-10-20','2026-10-22'],[4,'2027-01-20','2027-01-22']]){
      const tax=await save({quarter,priorAccruedMinor:0})
      assert.deepEqual([tax.filingDate,tax.dueDate],[filing,due])
    }
    for(const patch of [{regime:'single-tax'},{year:2027}]){
      assert.equal((await save(patch)).supported,false)
      const forecast=await api('promises')
      assert.equal(line(forecast,'month','BYN').netMinor,null)
      assert.equal(line(forecast,'month','USD').taxDueMinor,0)
    }
  })
  await t.test('invalid inputs and a conflicting save preserve the previously accepted register',async()=>{
    const original=await save({})
    for(const patch of [{incomeMinor:-1},{expensesMinor:0.1},{thresholdIncomeMinor:base.incomeMinor-1},
      {quarter:1,priorAccruedMinor:1},{quarter:5}]){
      await api('taxes',{version,inputs:{...base,...patch}},400)
    }
    assert.deepEqual(await api('taxes',{version:version-1,inputs:base}),original)
    await api('taxes',{version:version-1,inputs:{...base,paidMinor:0}},409)
    assert.deepEqual(await api('taxes'),original)
  })
  await t.test('one incoming transaction matches once; pending and actual sums stay separate in both forecasts',async()=>{
    const opening=await api('promises')
    const tx=opening.incoming.find(tx=>tx.currency==='BYN'&&tx.at.slice(0,10)===opening.today)
    assert.ok(tx,'seeded incoming transaction today')
    const terms={payer:'Плательщик',date:'сегодня',currency:tx.currency,amountMinor:tx.amountMinor}
    const request={requestId:randomUUID(),...terms}
    for(const patch of [{date:'2026-02-30'},{currency:'EUR'},{amountMinor:-1}]){
      await api('promises',{...request,...patch},400)
    }
    const {id}=await api('promises',request,201)
    assert.equal((await api('promises',request)).id,id)
    await api('promises',{...request,date:'завтра'},409)
    const pending=await api('promises')
    await api('promises/'+id+'/match',{version:0,transactionId:tx.id},409)
    await api('promises/'+id+'/match',{version:1,transactionId:'missing'},409)
    await api('promises/'+id+'/match',{version:1,transactionId:tx.id})
    await api('promises/'+id+'/match',{version:2,transactionId:tx.id},409)
    const second=await api('promises',{requestId:randomUUID(),...terms},201)
    await api('promises/'+second.id+'/match',{version:1,transactionId:tx.id},409)
    await api('promises/'+second.id+'/cancel',{version:1})
    await api('promises/'+second.id+'/edit',{version:2,...terms},409)
    const final=await api('promises')
    assert.equal(final.records.find(row=>row.id===id).transactionId,tx.id)
    assert.equal(final.records.find(row=>row.id===second.id).status,'cancelled')
    for(const period of ['week','month']){
      const original=line(opening,period,'BYN')
      const expected={...original,promisedMinor:original.promisedMinor+tx.amountMinor,
        totalMinor:original.totalMinor+tx.amountMinor,netMinor:original.netMinor+tx.amountMinor}
      assert.deepEqual(line(pending,period,'BYN'),expected)
    }
    assert.deepEqual(final.periods,opening.periods)
    assert.deepEqual(await api('transactions'),ledger)
    assert.deepEqual(await api('accounts'),openingAccounts)
  })
})
