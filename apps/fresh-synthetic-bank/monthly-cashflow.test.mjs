import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {bank,signature} from './bank.mjs'
import {monthlyCashflow} from './monthly-cashflow.mjs'

const july14=Date.parse('2026-07-14T12:00:00Z')
const account=(id,currency,balanceMinor)=>({id,status:'open',currency,balanceMinor})
function tx(id,at,accountId,direction,amountMinor,payeeId='supplier',purpose='Аренда'){
  return {id,at:at.length===10?at+'T12:00:00Z':at,accountId,currency:accountId==='usd'?'USD':'BYN',
    direction,amountMinor,payeeId,purpose}
}
function promise(id,dueDate,currency,amountMinor,status='open'){
  return {id,payer:id,dueDate,currency,amountMinor,status,version:1}
}
const taxInputs={regime:'income-tax',year:2026,quarter:2,incomeMinor:100000,thresholdIncomeMinor:100000,
  expensesMinor:0,deductionsMinor:0,paidMinor:1000,priorAccruedMinor:0}
function dataset(){
  const promises=[promise('today','2026-07-14','BYN',70),promise('next','2026-07-15','BYN',3000),
    promise('dollars','2026-07-20','USD',1100),promise('late','2026-07-13','BYN',700),
    promise('old','2026-07-22','BYN',800,'cancelled'),promise('settled','2026-07-24','BYN',1500,'matched'),
    promise('next-month','2026-08-01','USD',900)]
  const state={tx:[
    tx('previous','2026-06-23','main','outgoing',800),tx('previous2','2026-06-30','main','outgoing',1000),
    tx('july1','2026-07-01','reserve','incoming',1500),tx('dollars','2026-07-02','usd','incoming',1600),
    tx('first','2026-07-07','main','outgoing',200),tx('second','2026-07-07','main','outgoing',1000),
    tx('midnight','2026-07-10T21:15:00Z','reserve','incoming',400),
    tx('usd-expense','2026-07-13','usd','outgoing',300),tx('weekly','2026-07-14','main','outgoing',1000)],
    taxRegister:{version:1,source:'user',inputs:{...taxInputs}},
    promises:Object.fromEntries(promises.map(row=>[row.id,row])),
    drafts:{unconfirmed:{id:'unconfirmed',status:'pending',accountId:'main',currency:'BYN',amountMinor:7777}}}
  return {state,accounts:[account('main','BYN',1000),account('reserve','BYN',5000),account('usd','USD',7500)]}
}

test('31 daily closes reconcile to posted movements, accepted promises, scheduled tax and weekly expenses in each currency',()=>{
  const {state,accounts}=dataset()
  const original=structuredClone({state,accounts})
  const result=monthlyCashflow(state,accounts,july14)
  assert.deepEqual({state,accounts},original)
  assert.deepEqual([result.start,result.today,result.endInclusive,result.zone],['2026-07-01','2026-07-14','2026-07-31','Europe/Minsk'])
  const expected={
    BYN:{opening:6300,current:6000,incoming:{1:1500,11:400},outgoing:{7:1200,14:1000},
      promises:{14:70,15:3000},recurring:{21:1000,28:1000},tax:{22:19000},end:-11930},
    USD:{opening:6200,current:7500,incoming:{2:1600},outgoing:{13:300},
      promises:{20:1100},recurring:{},tax:{},end:8600},
  }
  assert.deepEqual(result.currencies.map(c=>c.currency).sort(),['BYN','USD'])
  for(const series of result.currencies){
    const fixture=expected[series.currency]
    assert.equal(series.currentBalanceMinor,fixture.current)
    assert.equal(series.days.length,31)
    let posted=fixture.opening, projected=fixture.current
    for(const [index,row] of series.days.entries()){
      const n=index+1,date='2026-07-'+String(n).padStart(2,'0')
      assert.equal(row.date,date)
      if(n<=14){
        const incoming=fixture.incoming[n]||0,outgoing=fixture.outgoing[n]||0
        posted+=incoming-outgoing
        assert.deepEqual([row.actualIncomingMinor,row.actualOutgoingMinor,row.actualCloseMinor],[incoming,outgoing,posted],series.currency+' '+date)
      }else assert.deepEqual([row.actualIncomingMinor,row.actualOutgoingMinor,row.actualCloseMinor],[null,null,null])
      if(n>=14){
        const income=fixture.promises[n]||0,estimated=fixture.recurring[n]||0,tax=fixture.tax[n]||0
        projected+=income-estimated-tax
        assert.deepEqual([row.expectedIncomingMinor,row.estimatedOutgoingMinor,row.taxDueMinor,row.projectedCloseMinor],
          [income,estimated,tax,projected],series.currency+' '+date)
      }else assert.equal(row.projectedCloseMinor,null)
    }
    assert.equal(projected,fixture.end)
  }
})

test('matching a promised receipt moves it to the posted day without increasing the month-end balance twice',()=>{
  const {state,accounts}=dataset()
  const before=monthlyCashflow(state,accounts,july14).currencies.find(row=>row.currency==='BYN')
  const record=state.promises.next
  state.tx.push(tx('received','2026-07-14','main','incoming',record.amountMinor))
  accounts[0].balanceMinor+=record.amountMinor
  record.transactionId='received'
  record.status='matched'
  const after=monthlyCashflow(state,accounts,july14).currencies.find(row=>row.currency==='BYN')
  assert.equal(after.days[13].actualIncomingMinor,before.days[13].actualIncomingMinor+3000)
  assert.equal(after.days[14].expectedIncomingMinor,0)
  assert.deepEqual(after.days.slice(14).map(row=>row.projectedCloseMinor),before.days.slice(14).map(row=>row.projectedCloseMinor))
})

test('short, mixed or discontinued payment series leave later payment estimates at zero',()=>{
  const {state,accounts}=dataset()
  for(const [label,entries] of [
    ['two dates',['2026-07-01','2026-07-08']],
    ['three but irregular',['2026-06-17','2026-06-20','2026-07-10']],
    ['regular but missed several dates',['2026-06-01','2026-06-08','2026-06-15']],
    ['different accounts',['2026-06-24','2026-07-01','2026-07-08']],
    ['different purposes',['2026-06-24','2026-07-01','2026-07-08']],
  ]){
    state.tx=entries.map((at,i)=>tx(String(i),at,label==='different accounts'&&i===2?'reserve':'main','outgoing',1000,'supplier',
      label==='different purposes'&&i===2?'Отдельная работа':'Аренда'))
    const series=monthlyCashflow(state,accounts,july14).currencies.find(row=>row.currency==='BYN')
    assert.ok(series.days.filter(row=>row.date>='2026-07-14').every(row=>row.estimatedOutgoingMinor===0),label)
  }
})

test('empty statement follows the Minsk calendar across month and year boundaries, including leap day',()=>{
  const accounts=[account('usd','USD',5000),account('main','BYN',1200)]
  const state={tx:[],promises:{},taxRegister:{inputs:{...taxInputs,year:2027}}}
  for(const [at,start,today,end,length] of [
    ['2027-02-28T20:59:59Z','2027-02-01','2027-02-28','2027-02-28',28],
    ['2027-02-28T21:00:00Z','2027-03-01','2027-03-01','2027-03-31',31],
    ['2028-02-28T21:00:00Z','2028-02-01','2028-02-29','2028-02-29',29],
    ['2028-02-29T21:00:00Z','2028-03-01','2028-03-01','2028-03-31',31],
    ['2026-12-31T21:00:00Z','2027-01-01','2027-01-01','2027-01-31',31],
  ]){
    const result=monthlyCashflow(state,accounts,Date.parse(at))
    assert.deepEqual([result.start,result.today,result.endInclusive],[start,today,end])
    for(const series of result.currencies){
      const amount=series.currency==='USD'?5000:1200
      assert.equal(series.taxKnown,series.currency==='USD')
      assert.equal(series.days.length,length)
      for(const row of series.days){
        assert.equal(row.actualCloseMinor,row.date<=today?amount:null)
        assert.equal(row.projectedCloseMinor,row.date>=today?amount:null)
        if(row.date>=today)assert.equal(row.taxDueMinor,series.taxKnown?0:null)
      }
    }
  }
})

test('calendar-month payments at month end follow February, then March',()=>{
  const {state,accounts}=dataset()
  const dates=['2026-10-31','2026-11-30','2026-12-31','2027-01-31']
  state.tx=dates.map((at,i)=>tx(String(i),at,'main','outgoing',4800))
  function estimated(at){
    const series=monthlyCashflow(state,accounts,Date.parse(at)).currencies.find(row=>row.currency==='BYN')
    return series.days.filter(row=>row.estimatedOutgoingMinor).map(row=>[row.date,row.estimatedOutgoingMinor])
  }
  assert.deepEqual(estimated('2027-02-13T10:00:00Z'),[['2027-02-28',4800]])
  state.tx.push(tx('feb','2027-02-28','main','outgoing',4800))
  assert.deepEqual(estimated('2027-03-10T10:00:00Z'),[['2027-03-31',4800]])
})

test('SQLite HTTP shows a debit on approval once; pending orders and replays leave the rest of the graph unchanged',async t=>{
  const serviceKey=randomBytes(32).toString('hex'),approvalKey=randomBytes(32).toString('hex')
  const server=bank({filename:':memory:',serviceKey,approvalKey,clock:()=>july14,seed:()=>42})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const root='http://127.0.0.1:'+server.address().port+'/v1/'
  async function api(token,resource,body,key){
    const response=await fetch(root+resource,{headers:{authorization:'Bearer '+token,'content-type':'application/json',
      ...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})})
    const data=await response.json()
    assert.ok(response.ok,resource+': '+JSON.stringify(data))
    return data
  }
  const session=await api(serviceKey,'sessions',{})
  const graph=()=>api(session.sessionToken,'monthly-cashflow')
  const initial=await graph()
  const draft=await api(session.proposalToken,'drafts',{accountId:'main',payeeId:'p1',amountMinor:4321,currency:'BYN'},'monthly-pending')
  assert.deepEqual(await graph(),initial)
  const expires=july14+60000,key='human-'+draft.id
  const approval={expires,signature:signature(approvalKey,session.sessionId,'confirm:'+draft.id,key,expires)}
  const confirm=()=>api(session.proposalToken,'drafts/'+draft.id+'/confirm',{approval},key)
  const receipt=await confirm()
  const paid=await graph()
  assert.deepEqual(paid.currencies.find(row=>row.currency==='USD'),initial.currencies.find(row=>row.currency==='USD'))
  const before=initial.currencies.find(row=>row.currency==='BYN'),after=paid.currencies.find(row=>row.currency==='BYN')
  assert.equal(after.currentBalanceMinor,before.currentBalanceMinor-receipt.totalMinor)
  for(const [index,row] of after.days.entries()){
    if(row.date<paid.today)assert.deepEqual(row,before.days[index])
    if(row.date===paid.today){
      assert.equal(row.actualOutgoingMinor,before.days[index].actualOutgoingMinor+receipt.totalMinor)
      assert.equal(row.actualCloseMinor,before.days[index].actualCloseMinor-receipt.totalMinor)
    }
  }
  assert.deepEqual(await confirm(),receipt)
  assert.deepEqual(await graph(),paid)
})

test('actual outflows use the posted total and cover only this currency, open accounts and elapsed time',()=>{
  const {state,accounts}=dataset()
  accounts.push({...account('closed','BYN',99999),status:'closed'})
  const posted=tx('fee-total','2026-07-14','reserve','outgoing',1000)
  const legacy={...tx('legacy-fee','2026-07-14','main','outgoing',400),feeMinor:20}
  state.tx=[posted,legacy,tx('closed','2026-07-14','closed','outgoing',30000),
    tx('later','2026-07-14T20:00:00Z','main','outgoing',30000),
    {...tx('mismatch','2026-07-14','main','outgoing',30000),currency:'USD'}]
  state.receipts={receipt:{transaction:posted,totalMinor:1050,feeMinor:50}}
  const result=monthlyCashflow(state,accounts,july14)
  const byn=result.currencies.find(row=>row.currency==='BYN')
  assert.equal(byn.currentBalanceMinor,6000)
  assert.equal(byn.days[13].actualOutgoingMinor,1470)
  assert.equal(byn.days[12].actualCloseMinor,7470)
  assert.equal(result.currencies.find(row=>row.currency==='USD').days[13].actualOutgoingMinor,0)
})
