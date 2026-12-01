import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {bank} from './bank.mjs'

test('SQLite HTTP promise reconciliation and exact incoming totals',async t=>{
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
        totalMinor:original.totalMinor+tx.amountMinor}
      assert.deepEqual(line(pending,period,'BYN'),expected)
    }
    assert.deepEqual(final.periods,opening.periods)
    assert.deepEqual(await api('transactions'),ledger)
    assert.deepEqual(await api('accounts'),openingAccounts)
  })
})
