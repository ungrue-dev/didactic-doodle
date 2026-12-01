import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {handler,signature} from './core.mjs'
import {blobSqliteStore} from './blob-sqlite.mjs'
import {fakeBlob} from './test-fixtures/blob.mjs'

test('multiple payment drafts have individual creation keys, approvals, balances and deadlines',async()=>{
  const serviceKey=randomBytes(32).toString('hex'), approvalKey=randomBytes(32).toString('hex')
  let now=Date.now()
  const blobs=fakeBlob()
  const servers=[1,2].map(()=>handler({store:blobSqliteStore(blobs),serviceKey,approvalKey,clock:()=>now}))
  let turn=0
  async function call(token,path,body,key,extraHeaders={}){
    const headers={authorization:'Bearer '+token,...extraHeaders}
    if(key) headers['Idempotency-Key']=key
    const response=await servers[turn++%2](new Request('https://bank.test/v1/'+path,{
      headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),
    }))
    return [response.status,await response.json()]
  }
  const [,session]=await call(serviceKey,'sessions',{})
  const {sessionToken:read,proposalToken:write,sessionId}=session
  const get=async path=>(await call(read,path))[1]
  const main=async()=>(await get('accounts')).accounts.find(a=>a.id==='main')
  const before=await main(), payees=(await get('payees')).payees
  const terms={accountId:before.id,currency:before.currency,amountMinor:Math.ceil(before.balanceMinor*0.6)}
  const items=payees.slice(0,2).map(p=>({...terms,payeeId:p.id}))
  const submit=(item,key)=>call(write,'drafts',item,key,{'X-Check-Draft-Funds':'1'})
  const fundsPath='payment-funds?accountId=main&currency=BYN&amountMinor='
  for(const invalid of ['','0','-1','1.5','2e2','1000000001']){
    assert.deepEqual(await call(read,fundsPath+invalid),[400,{error:'invalid_payment'}])
  }
  assert.deepEqual(await call(read,fundsPath.replace('BYN','USD')+'1'),[400,{error:'currency_mismatch'}])
  assert.deepEqual(await call(read,fundsPath.replace('main','archive')+'1'),[409,{error:'account_closed'}])
  const [,exact]=await call(read,fundsPath+before.balanceMinor)
  assert.deepEqual(exact.funds,{accountId:before.id,accountName:before.name,currency:before.currency,balanceMinor:before.balanceMinor,
    amountMinor:before.balanceMinor,feeMinor:0,totalMinor:before.balanceMinor,shortfallMinor:0})
  const tinyOverdraft={...items[0],amountMinor:before.balanceMinor+1}
  const [,over]=await call(read,fundsPath+tinyOverdraft.amountMinor)
  assert.equal(over.funds.shortfallMinor,1)
  assert.deepEqual(await submit(tinyOverdraft,'one-cent-over'),[409,{error:'insufficient_funds',...over}])
  const [[s1,a],[s2,b]]=await Promise.all(items.map((item,i)=>submit(item,'basket-item-'+i)))
  assert.deepEqual([s1,s2],[201,201])
  assert.notEqual(a.id,b.id)
  assert.deepEqual(await call(write,'drafts',items[1],'basket-item-1'),[200,b])
  assert.deepEqual(await call(write,'drafts',items[0],'basket-item-1'),[409,{error:'key_conflict'}])
  assert.equal((await main()).balanceMinor,before.balanceMinor)
  const pending=async()=>(await get('pending-drafts')).pending.map(d=>d.id).sort()
  assert.deepEqual(await pending(),[a.id,b.id].sort())

  const confirm=(draft,signedDraft=draft)=>{
    const key='human-'+signedDraft.id,expires=now+60000
    const approval={expires,signature:signature(approvalKey,sessionId,'confirm:'+signedDraft.id,key,expires)}
    return call(write,'drafts/'+draft.id+'/confirm',{approval},key)
  }
  assert.deepEqual(await confirm(b,a),[403,{error:'human_approval_required'}])
  const receipt=await confirm(a)
  assert.equal(receipt[0],200)
  assert.deepEqual(await confirm(a),receipt)
  assert.deepEqual(await pending(),[b.id])
  // A retry retrieves the original proposal even though a fresh proposal with those terms cannot be funded now.
  assert.deepEqual(await submit(items[1],'basket-item-1'),[200,b])
  const available=before.balanceMinor-a.totalMinor
  const shortfall={accountId:before.id,accountName:before.name,currency:before.currency,balanceMinor:available,
    amountMinor:b.amountMinor,feeMinor:b.feeMinor,totalMinor:b.totalMinor,shortfallMinor:b.totalMinor-available}
  assert.deepEqual(await call(read,fundsPath+b.amountMinor),[200,{funds:shortfall}])
  const refusal=[409,{error:'insufficient_funds',funds:shortfall}]
  assert.deepEqual(await submit(items[1],'basket-item-2'),refusal)
  assert.deepEqual(await call(write,'drafts/'+b.id+'/replace',{...items[1],payeeId:items[0].payeeId},undefined,{'X-Check-Draft-Funds':'1'}),refusal)
  assert.deepEqual(await confirm(b),refusal)
  assert.equal((await main()).balanceMinor,before.balanceMinor-a.totalMinor)
  assert.equal((await get('receipts')).receipts.length,1)
  assert.deepEqual(await pending(),[b.id])

  now+=60000
  const [,fresh]=await submit({...items[1],amountMinor:1},'basket-item-2')
  now=b.expiresAt
  assert.deepEqual(await call(write,'drafts',items[1],'basket-item-1'),[409,{error:'draft_expired'}])
  assert.deepEqual(await confirm(b),[409,{error:'draft_expired'}])
  assert.deepEqual(await pending(),[fresh.id])
  assert.equal((await get('receipts')).receipts.length,1)
})
