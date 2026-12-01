import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {createRequire} from 'node:module'
import {Worker,MessageChannel} from 'node:worker_threads'
import {randomUUID,randomBytes} from 'node:crypto'
import {get,put} from '@vercel/blob'
import {handler,signature} from './core.mjs'
import {blobSqliteStore} from './blob-sqlite.mjs'
import {fakeBlob} from './test-fixtures/blob.mjs'

async function harness(t,engine,seed) {
  const keys={serviceKey:randomBytes(32).toString('hex'),approvalKey:randomBytes(32).toString('hex')}
  const dir=await mkdtemp(join(tmpdir(),'bank-matrix-')), blobs=fakeBlob()
  let now=Date.parse('2026-12-31T20:59:59Z'), workers=[],turn=0
  async function stop(){await Promise.all(workers.map(w=>w.terminate()));workers=[]}
  t.after(async()=>{await stop();await rm(dir,{recursive:true,force:true})})
  async function restart(){
    await stop()
    if(engine==='local-volume'){
      // Four independent threads genuinely contend for the same SQLite WAL database.
      for(let n=0;n<4;n++){
        const worker=new Worker(new URL('./test-fixtures/ledger-worker.mjs',import.meta.url),
          {workerData:{...keys,filename:join(dir,'ledger.sqlite'),seedValue:seed}})
        workers.push(worker)
        assert.deepEqual(await once(worker,'message'),['ready'])
      }
    }
  }
  async function call(token,path,body,headers={}){
    const init={headers:{authorization:'Bearer '+token,...headers}}
    if(body!==undefined) Object.assign(init,{method:'POST',body:JSON.stringify(body)})
    const url='https://bank.test/v1/'+path
    if(engine==='private-blob'){
      // Each request, including every retry, runs against a fresh store and SQLite connection.
      const handle=handler({...keys,store:blobSqliteStore(blobs),clock:()=>now,seed:()=>seed})
      const response=await handle(new Request(url,init))
      return [response.status,await response.json()]
    }
    const {port1,port2}=new MessageChannel()
    try {
      const result=once(port1,'message')
      workers[turn++%workers.length].postMessage({url,init,now,port:port2},[port2])
      return (await result)[0]
    } finally {port1.close()}
  }
  await restart()
  async function open(){
    const [status,session]=await call(keys.serviceKey,'sessions',{})
    assert.equal(status,201)
    return {
      async get(path){
        const [code,data]=await call(session.sessionToken,path)
        assert.equal(code,200)
        return data
      },
      post:(path,body,headers)=>call(session.proposalToken,path,body,headers),
      confirm(draft){
        const key='human-'+draft.id, expires=now+60000
        return call(session.proposalToken,'drafts/'+draft.id+'/confirm',{
          approval:{expires,signature:signature(keys.approvalKey,session.sessionId,'confirm:'+draft.id,key,expires)},
        },{'Idempotency-Key':key})
      }
    }
  }
  return {open,restart,blobs, advance:ms=>{now+=ms}}
}

for(const engine of ['local-volume','private-blob']){
  for (const replayCount of [12,16,20]) test(engine+' — '+replayCount+' concurrent retries, independent payments, overdraft and cold readback',async t=>{
    const h=await harness(t,engine,700+replayCount)
    const s=await h.open(), other=await h.open()
    const {accounts}=await s.get('accounts'), {payees}=await s.get('payees')
    const open=accounts.filter(a=>a.status==='open')
    const draft=async(account,amount,p=0)=>{
      const [code,data]=await s.post('drafts',{
        accountId:account.id,currency:account.currency,payeeId:payees[p].id,amountMinor:amount,
      },{'X-Check-Draft-Funds':'1','Idempotency-Key':randomUUID()})
      assert.equal(code,201)
      return data
    }
    const initialTx=(await s.get('transactions')).transactions.length
    const independent=await Promise.all(open.map((a,i)=>draft(a,57+i)))
    const repeat=await Promise.all(Array.from({length:replayCount},()=>s.confirm(independent[0])))
    assert.deepEqual(repeat.map(r=>r[0]),Array(replayCount).fill(200))
    assert.equal(new Set(repeat.map(r=>r[1].id)).size,1)
    const separate=await Promise.all(independent.slice(1).map(d=>s.confirm(d)))
    assert.ok(separate.every(r=>r[0]===200))
    const [account]=open
    const available=account.balanceMinor-independent[0].totalMinor
    const competing=await Promise.all([draft(account,Math.ceil(available*0.6)),draft(account,Math.ceil(available*0.6),1)])
    const race=await Promise.all(competing.map(d=>s.confirm(d)))
    assert.deepEqual(race.map(r=>r[0]).sort(),[200,409])
    assert.equal(race.find(r=>r[0]===409)[1].error,'insufficient_funds')
    const winner=race.find(r=>r[0]===200)[1]
    await h.restart()
    const receipts=(await s.get('receipts')).receipts
    assert.equal(receipts.length,open.length+1)
    assert.equal((await s.get('transactions')).transactions.length,initialTx+receipts.length)
    const after=(await s.get('accounts')).accounts
    for(const entry of open){
      const debits=receipts.filter(r=>r.transaction.accountId===entry.id).reduce((sum,r)=>sum+r.totalMinor,0)
      assert.equal(after.find(a=>a.id===entry.id).balanceMinor,entry.balanceMinor-debits)
    }
    const remaining=(await s.get('pending-drafts')).pending
    assert.deepEqual(remaining.map(d=>d.id),competing.filter(d=>d.id!==winner.draftId).map(d=>d.id))
    assert.deepEqual((await other.get('accounts')).accounts,accounts)
    assert.deepEqual((await other.get('receipts')).receipts,[])
  })

  test(engine+' — cross-chat thresholds, atomic replacement, cancellation and staggered expiry',async t=>{
    const h=await harness(t,engine,814)
    const s=await h.open(), other=await h.open()
    const account=(await s.get('accounts')).accounts.find(a=>a.currency==='USD' && a.status==='open')
    const payee=(await s.get('payees')).payees[0]
    const [chatA,chatB]=[randomUUID(),randomUUID()]
    const floor=account.balanceMinor-99
    const terms={accountId:account.id,payeeId:payee.id,currency:account.currency,amountMinor:99}
    assert.equal((await s.post('balance-floors',{accountId:account.id,currency:account.currency,floorMinor:floor}))[0],200)
    const [,old]=await s.post('drafts',terms,{'X-Source-Chat':chatA})
    assert.equal(old.feeMinor,0)
    assert.equal(old.balanceWarning,undefined)
    const [,cancel]=await s.post('drafts',terms,{'X-Source-Chat':chatB})
    h.advance(1000)
    const [,replacement]=await s.post('drafts/'+old.id+'/replace',{...terms,amountMinor:100})
    assert.equal(replacement.balanceWarning.feeMinor,replacement.feeMinor)
    assert.equal(replacement.balanceWarning.projectedMinor,floor-1)
    const [,expires]=await s.post('drafts',terms,{'X-Source-Chat':chatB})
    h.advance(1000)
    const [,last]=await s.post('drafts',terms,{'X-Source-Chat':chatA})
    assert.equal((await s.post('drafts/'+cancel.id+'/cancel',{}))[0],200)
    const before=(await s.get('pending-drafts')).pending
    assert.deepEqual(new Map(before.map(d=>[d.id,d.chatId])),new Map([[replacement.id,chatA],[expires.id,chatB],[last.id,chatA]]))
    assert.deepEqual((await other.get('pending-drafts')).pending,[])
    h.advance(299000)
    assert.deepEqual(await s.confirm(replacement),[409,{error:'draft_expired'}])
    assert.deepEqual(await s.confirm(cancel),[409,{error:'draft_cancelled'}])
    const pending=await s.get('pending-drafts')
    assert.deepEqual(pending.pending.map(d=>d.id),[last.id])
    assert.equal(pending.refreshAfterMs,1000)
    const [,receipt]=await s.confirm(last)
    assert.equal(receipt.totalMinor,last.totalMinor)
    await h.restart()
    assert.deepEqual(await s.get('pending-drafts'),{pending:[],refreshAfterMs:null})
    assert.equal((await s.get('receipts')).receipts.length,1)
  })
}

test('published snapshot survives a lost acknowledgement and idempotent retry from a cold worker',async t=>{
  const h=await harness(t,'private-blob',739), s=await h.open()
  const account=(await s.get('accounts')).accounts.find(a=>a.status==='open'),[p]=(await s.get('payees')).payees
  const [,draft]=await s.post('drafts',{accountId:account.id,currency:account.currency,payeeId:p.id,amountMinor:37})
  const put=h.blobs.put
  h.blobs.put=async function(...args){
    await put.apply(this,args)
    this.put=put
    throw Error('Synthetic loss of acknowledgement after snapshot publication')
  }
  assert.deepEqual(await s.confirm(draft),[503,{error:'bank_storage_unavailable'}])
  const [status,receipt]=await s.confirm(draft)
  assert.equal(status,200)
  assert.equal(receipt.balanceAfterMinor,account.balanceMinor-37)
  assert.equal((await s.get('receipts')).receipts.length,1)
})

test('official Blob SDK sends private, uncached SQLite reads and conditional writes and recognizes a 412',async t=>{
  const id=randomUUID(), path='synthetic-bank/v1/'+id+'.sqlite', token='vercel_blob_rw_unitstore_localfixture'
  let bytes,etag,conflict=true
  const requests=[]
  // Route the official SDK through its own fully disconnected HTTP dispatcher.
  const {MockAgent,setGlobalDispatcher,getGlobalDispatcher}=createRequire(import.meta.resolve('@vercel/blob'))('undici')
  const mock=new MockAgent(), previous=getGlobalDispatcher()
  const originalUrl=process.env.VERCEL_BLOB_API_URL
  process.env.VERCEL_BLOB_API_URL='http://blob-fixture.invalid'
  mock.disableNetConnect()
  setGlobalDispatcher(mock)
  t.after(async()=>{
    if(originalUrl===undefined) delete process.env.VERCEL_BLOB_API_URL
    else process.env.VERCEL_BLOB_API_URL=originalUrl
    setGlobalDispatcher(previous)
    await mock.close()
  })
  mock.get('https://unitstore.private.blob.vercel-storage.com')
    .intercept({method:'GET',path:'/'+path+'?cache=0',headers:{authorization:'Bearer '+token}})
    .reply(()=>{
      requests.push('GET')
      return {statusCode:200,data:bytes,responseOptions:{headers:{etag,'content-length':String(bytes.length)}}}
    }).persist()
  const writes=[]
  mock.get('http://blob-fixture.invalid').intercept({method:'PUT',path:/./}).reply(opts=>{
    requests.push('PUT')
    writes.push({path:new URL(opts.path,'http://blob-fixture.invalid').searchParams.get('pathname'),
      headers:new Headers(opts.headers),body:Buffer.from(opts.body),prior:etag})
    if(bytes && conflict){
      conflict=false
      etag='"intervening-version"'
      return {statusCode:412,data:{error:{code:'precondition_failed'}}}
    }
    bytes=Buffer.from(opts.body)
    etag='"v'+requests.length+'"'
    return {statusCode:200,data:{pathname:path,etag}}
  }).persist()
  const store=blobSqliteStore({
    get:(path,opts)=>get(path,{...opts,token}),
    put:(path,body,opts)=>put(path,body,{...opts,token}),
  })
  const now=Date.now()
  await store.create(id,'read-hash','write-hash',now,{value:0})
  assert.equal(await store.access('write-hash',now,true,row=>++row.state.value,id),1)
  assert.equal(await store.access('read-hash',now,false,row=>row.state.value,id),1)
  assert.deepEqual(requests,['PUT','GET','PUT','GET','PUT','GET'])
  for(const write of writes){
    assert.equal(write.path,path)
    assert.equal(write.headers.get('authorization'),'Bearer '+token)
    assert.equal(write.headers.get('x-vercel-blob-access'),'private')
    assert.equal(write.headers.get('x-add-random-suffix'),'0')
    assert.equal(write.headers.get('x-if-match'),write.prior??null)
    assert.equal(write.headers.get('x-allow-overwrite'),write.prior?'1':'0')
    assert.equal(write.body.subarray(0,16).toString(),'SQLite format 3\0')
  }
})
