import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {bank} from './bank.mjs'
import {knownPromisePayers} from './promises.mjs'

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
    const booked=ledger.transactions.filter(row=>row.accountId===tx.accountId && row.direction==='incoming' &&
      new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk'}).format(new Date(row.at))===opening.today);
    assert.equal(opening.receivedToday[tx.accountId],booked.reduce((n,row)=>n+row.amountMinor,0));
    const terms={payer:'Плательщик',date:'сегодня',currency:tx.currency,amountMinor:tx.amountMinor,accountId:tx.accountId}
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
    assert.deepEqual(final.receivedToday,opening.receivedToday)
    assert.deepEqual(final.periods,opening.periods)
    assert.deepEqual(await api('transactions'),ledger)
    assert.deepEqual(await api('accounts'),openingAccounts)
  })
})

test('Russian dates use the Minsk calendar year and reject impossible dates',async()=>{
  const {dueDate}=await import('./promises.mjs')
  const date=(text,utc='2026-12-01T10:00:00Z')=>dueDate(text,Date.parse(utc))
  for(const [text,expected] of [
    ['12 декабря','2026-12-12'],['1 ДЕКАБРЯ','2026-12-01'],['30 ноября','2027-11-30'],
    ['30 ноября 2026 года','2026-11-30'],['31 января 2027 г.','2027-01-31'],
    ['29 февраля 2028','2028-02-29'],['29 февраля',null],['29 февраля 2026',null],
    ['31 апреля',null],['0 ноября',null],['32 января',null],['12 декарбя',null],['12 декабря 26',null],
  ])assert.equal(date(text),expected,text)
  assert.equal(date('31 декабря','2026-12-31T20:59:59Z'),'2026-12-31')
  assert.equal(date('31 декабря','2026-12-31T21:00:00Z'),'2027-12-31')
  assert.equal(date('1 января','2026-12-31T21:00:00Z'),'2027-01-01')
  assert.equal(date('29 февраля','2027-12-31T21:00:00Z'),'2028-02-29')
})

test('payer suggestions use saved names, posted income and recorded promises, with no ledger details',()=>{
  const now=Date.parse('2026-12-01T10:00:00Z')
  const names=['ЛЁН','Только расходы','Поступит завтра','Возвращено','Мост']
  const rows=names.map((name,i)=>({name,id:'p'+i}))
  const tx=(i,direction,status,at=now)=>({payeeId:rows[i].id,direction,status,at:new Date(at).toISOString()})
  const state={counterparties:[{name:'Лён'}],promises:{a:{payer:'Клиент'},b:{payer:'лён'}},payees:rows,
    tx:[tx(0,'incoming','posted'),tx(1,'outgoing','posted'),tx(2,'incoming','posted',now+1),tx(3,'incoming','reversed'),tx(4,'incoming')]}
  assert.deepEqual(knownPromisePayers(state,now),{payers:[{name:'Клиент'},{name:'Лён'},{name:'Мост'}]})
  assert.deepEqual(knownPromisePayers({payees:[],tx:[]},now),{payers:[]})
})

test('known identifiers resolve to the saved party and promises preserve its display name',async()=>{
  const {createCounterparty}=await import('./counterparties.mjs');
  const {promiseRoute}=await import('./promises.mjs');
  const state={counterparties:[{name:'ИП Озёрный',unp:'001234567'}],payees:[],tx:[]};
  const now=Date.parse('2026-12-01T10:00:00Z');
  for(const name of ['001234567','УНП 001234567','ИП озерный']){
    assert.deepEqual(createCounterparty(state,{name},()=>{}).result.payer,state.counterparties[0]);
  }
  assert.equal(state.counterparties.length,1);
  const payer='унп №001234567';
  const terms={payer,date:'завтра',currency:'BYN',amountMinor:100,requestId:'00000000-0000-4000-8000-000000000001'};
  const created=promiseRoute(state,'POST',null,null,terms,now);
  assert.equal(state.promises[created.result.id].payer,'ИП Озёрный');
  assert.equal(promiseRoute(state,'POST',null,null,terms,now).result.id,created.result.id);
  assert.deepEqual(knownPromisePayers(state,now),{payers:[{name:'ИП Озёрный',unp:'001234567'}]});
});
