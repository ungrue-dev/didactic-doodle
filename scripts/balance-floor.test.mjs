import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {start} from './loopback.mjs'
import {fixtureModel} from './model-fixture.mjs'

test('server-bound balance floors on chat proposals and edits',async t=>{
 const demo=await start(0,{seed:()=>42,model:fixtureModel})
 t.after(demo.close)
 function client(){
   const cookies=new Map()
   return async(body,status=200)=>{
     const r=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,'Content-Type':'application/json',Cookie:[...cookies].map(([k,v])=>k+'='+v).join('; ')},body:JSON.stringify(body)})
     for(const header of r.headers.getSetCookie()){const [k,v]=header.split(';')[0].split('=');cookies.set(k,v)}
     const value=await r.json();assert.equal(r.status,status,JSON.stringify(value));return value
   }
 }
 const post=client(),other=client()
 const list=()=>post({action:'getFloors'})
 assert.ok((await list()).accounts.every(a=>a.floorMinor===null))
 const set=(floorMinor,accountId='main',currency='BYN')=>post({action:'setFloor',accountId,currency,floorMinor})
 const ask=message=>post({action:'chat',message,requestId:randomUUID()})
 const startBalance=(await ask('баланс')).accounts[0].balanceMinor
 const propose=()=>ask('Перевод 75 BYN с основного получателю p0')
 await set(startBalance-7500)
 const equal=await propose()
 assert.equal(equal.draft.balanceWarning,undefined)
 await set(startBalance-7499)
 const below=await propose()
 assert.deepEqual(below.draft.balanceWarning,{currency:'BYN',feeMinor:0,projectedMinor:startBalance-7500,floorMinor:startBalance-7499})
 assert.ok((await other({action:'getFloors'})).accounts.every(a=>a.floorMinor===null))
 const edit=(ticket,accountId,currency,amountMinor,status=200)=>post({action:'replaceDraft',ticket,terms:{accountId,currency,amountMinor,payeeId:'p0'}},status)
 const usd=await edit(below.ticket,'usd','USD',100)
 assert.equal(usd.draft.balanceWarning,undefined)
 await set(1000000,'usd','USD')
 const edited=await edit(usd.ticket,'usd','USD',101)
 assert.equal(edited.draft.balanceWarning.currency,'USD')
 assert.equal(edited.draft.balanceWarning.floorMinor,1000000)
 assert.equal((await post({action:'confirm',ticket:edited.ticket})).receipt.transaction.amountMinor,101)
 const big=await edit(equal.ticket,'main','BYN',startBalance+1,409)
 assert.equal(big.code,'insufficient_funds')
 assert.equal(big.funds.shortfallMinor,1)
 assert.equal(big.draft,undefined)
 const exact=await edit(equal.ticket,'main','BYN',startBalance)
 assert.equal(exact.draft.balanceWarning.projectedMinor,0)
 await set(null)
 assert.equal((await list()).accounts.find(a=>a.id==='main').floorMinor,null)
})
