import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {BlobPreconditionFailedError} from '@vercel/blob'
import {blobSqliteStore} from './blob-sqlite.mjs'
import {fixtures,handler,signature} from './core.mjs'
import {sqliteStore} from './sqlite-store.mjs'
import {fakeBlob} from './test-fixtures/blob.mjs'

const serviceKey = 's'.repeat(32), approvalKey = 'h'.repeat(32)
const now = Date.parse('2026-07-14T11:00:00Z')
function worker(blobs) {
  const handle = handler({store:blobSqliteStore(blobs),serviceKey,approvalKey,clock:()=>now,seed:()=>42})
  return async (token, path, body, key) => {
    const headers = {authorization:'Bearer '+token}
    if (key) headers['Idempotency-Key'] = key
    const response = await handle(new Request('https://bank.test/v1/'+path,{
      headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),
    }))
    return [response.status,await response.json()]
  }
}

test('hosted SQLite balances, visible fees, threshold, receipts, pending activity and credential isolation', async()=>{
  const blobs=fakeBlob(), a=worker(blobs), b=worker(blobs)
  const [,first]=await a(serviceKey,'sessions',{})
  const [,other]=await b(serviceKey,'sessions',{})
  const {sessionToken:read,proposalToken:write,sessionId:id}=first
  const original=(await a(read,'accounts'))[1].accounts[0]
  const terms={accountId:original.id,currency:original.currency,payeeId:'p1',amountMinor:875}
  const floor={accountId:terms.accountId,currency:terms.currency,floorMinor:original.balanceMinor-terms.amountMinor}
  assert.equal((await a(write,'balance-floors',floor))[0],200)
  const [status,draft]=await b(write,'drafts',terms,'floor-draft')
  assert.equal(status,201)
  assert.equal(draft.feeMinor,0)
  assert.equal(draft.totalMinor,terms.amountMinor+draft.feeMinor)
  assert.equal(draft.balanceWarning,undefined) // Equality is allowed.
  await a(write,'balance-floors',{...floor,floorMinor:floor.floorMinor+1})
  const [,review]=await b(read,'drafts/'+draft.id)
  assert.deepEqual(review.balanceWarning,{currency:terms.currency,feeMinor:0,projectedMinor:floor.floorMinor,floorMinor:floor.floorMinor+1})
  assert.equal((await b(other.sessionToken,'pending-drafts'))[1].pending.length,0)
  assert.equal((await b(other.sessionToken,'drafts/'+draft.id))[0],404)
  const invalidLocator=other.sessionId+'.'+write.split('.')[1]
  assert.equal((await b(invalidLocator,'drafts/'+draft.id))[0],401)
  const expires=now+60000, key='payment-retry', path='drafts/'+draft.id+'/confirm'
  const approval={approval:{expires,signature:signature(approvalKey,id,'confirm:'+draft.id,key,expires)}}
  const firstCall=a(write,path,approval,key), secondCall=b(write,path,approval,key)
  const [left,right]=await Promise.all([firstCall,secondCall])
  assert.equal(left[0],200)
  assert.deepEqual(right,left)
  assert.equal(left[1].balanceAfterMinor,original.balanceMinor-draft.totalMinor)
  assert.equal(left[1].feeMinor,draft.feeMinor)
  assert.equal(left[1].totalMinor,draft.totalMinor)
  assert.equal((await b(read,'receipts'))[1].receipts.length,1)
  assert.equal((await b(read,'pending-drafts'))[1].pending.length,0)
  assert.ok(blobs.conflicts>0)
})

test('SQLite promise reconciliation is session-bound and reserves the actual transaction once across workers',async()=>{
  const blobs=fakeBlob(), a=worker(blobs), b=worker(blobs)
  const [,session]=await a(serviceKey,'sessions',{}), [,other]=await b(serviceKey,'sessions',{})
  const {sessionToken:read,proposalToken:write}=session
  const [,snapshot]=await a(read,'promises')
  const [tx]=snapshot.incoming
  const kind=snapshot.periods.find(p=>p.kind==='month')
  const currencyTotals=period=>period.currencies.find(line=>line.currency===tx.currency)
  const {actualMinor:actualBefore,promisedMinor:promisedBefore}=currencyTotals(kind)
  const terms={payer:'Плательщик',amountMinor:tx.amountMinor,currency:tx.currency,date:snapshot.today}
  const firstRequest={...terms,requestId:randomUUID()}
  const [created,p1]=await a(write,'promises',firstRequest)
  assert.equal(created,201)
  assert.deepEqual(await b(write,'promises',firstRequest),[200,p1])
  const [,p2]=await a(write,'promises',{...terms,requestId:randomUUID()})
  assert.equal((await b(other.proposalToken,'promises/'+p1.id+'/match',{version:1,transactionId:tx.id}))[0],404)
  const [,before]=await b(read,'promises')
  assert.equal(currencyTotals(before.periods.find(p=>p.kind==='month')).promisedMinor,promisedBefore+2*tx.amountMinor)
  const results=await Promise.all([a(write,'promises/'+p1.id+'/match',{version:1,transactionId:tx.id}),
                                  b(write,'promises/'+p2.id+'/match',{version:1,transactionId:tx.id})])
  assert.deepEqual(results.map(r=>r[0]).sort(),[200,409])
  const [,after]=await b(read,'promises')
  const totals=currencyTotals(after.periods.find(p=>p.kind==='month'))
  assert.equal(totals.actualMinor,actualBefore)
  assert.equal(totals.promisedMinor,promisedBefore+tx.amountMinor)
  assert.equal(after.incoming.some(t=>t.id===tx.id),false)
  assert.equal(after.records.filter(r=>r.transactionId===tx.id && r.status==='matched').length,1)
})

test('storage failure and exhaustion of conditional writes leave the original SQLite snapshot intact',async()=>{
  const blobs=fakeBlob(), request=worker(blobs)
  const [,s]=await request(serviceKey,'sessions',{})
  const write=blobs.put
  blobs.put=async()=>{throw new BlobPreconditionFailedError()}
  const pay={accountId:'main',currency:'BYN',payeeId:'p0',amountMinor:50}
  assert.deepEqual(await request(s.proposalToken,'drafts',pay),[409,{error:'session_conflict'}])
  assert.equal((await request(s.sessionToken,'pending-drafts'))[1].pending.length,0)
  blobs.put=async()=>{throw Error('Provider metadata')}
  assert.deepEqual(await request(s.proposalToken,'drafts',pay),[503,{error:'bank_storage_unavailable'}])
  blobs.put=write
  const [record]=blobs.objects.values()
  record.bytes=Buffer.from('corrupt')
  assert.deepEqual(await request(s.sessionToken,'accounts'),[503,{error:'bank_storage_unavailable'}])
})

test('list retains a pre-expiry-schema pending draft without inventing its creation date',async()=>{
  const sqlite=sqliteStore(':memory:')
  try {
    const hash=secret=>createHash('sha256').update(secret).digest('hex')
    const state=fixtures(1,now), id=randomUUID()
    state.drafts[id]={id,status:'pending',accountId:'main',currency:'BYN',payeeId:'p0',amountMinor:5}
    sqlite.create(randomUUID(),hash('read'),hash('write'),now,state)
    const handle=handler({store:sqlite,serviceKey,approvalKey,clock:()=>now+1000})
    const response=await handle(new Request('https://bank.test/v1/pending-drafts',{headers:{authorization:'Bearer read'}}))
    assert.equal(response.status,200)
    const {pending,refreshAfterMs}=await response.json()
    assert.equal(pending.length,1)
    assert.equal(pending[0].id,id)
    assert.equal(pending[0].at,null)
    assert.equal(refreshAfterMs,86400000-1000)
  } finally { sqlite.close() }
})

test('cold SQLite sessions resolve and persist historical plan accounts without changing balances or duplicating income',async()=>{
  const blobs=fakeBlob(), first=worker(blobs);
  const [,session]=await first(serviceKey,'sessions',{});
  const hash=createHash('sha256').update(session.proposalToken).digest('hex');
  const raw=blobSqliteStore(blobs);
  await raw.access(hash,now,true,({state})=>{
    const row=Object.values(state.promises).find(p=>p.status==='open' && p.currency==='BYN');
    row.accountId=null;
    const matched=Object.values(state.promises).find(p=>p.status==='matched');
    delete matched.accountId;
  },session.sessionId);
  const cold=worker(blobs);
  const before=await cold(session.sessionToken,'accounts');
  const [,snapshot]=await cold(session.sessionToken,'promises');
  const [,forecast]=await cold(session.sessionToken,'monthly-cashflow');
  assert(snapshot.records.every(p=>p.accountId));
  assert.deepEqual(forecast.unassigned,[]);
  const plan=snapshot.records.find(p=>p.status==='open' && p.currency==='BYN' && p.accountId==='main');
  assert(plan);
  await raw.access(hash,now,false,({state})=>assert.equal(state.promises[plan.id].accountId,null),session.sessionId);
  assert.equal((await cold(session.proposalToken,'balance-floors',{accountId:'main',currency:'BYN',floorMinor:50}))[0],200);
  await raw.access(hash,now,false,({state})=>{
    for(const row of snapshot.records)assert.equal(state.promises[row.id].accountId,row.accountId);
  },session.sessionId);
  assert.deepEqual(await cold(session.sessionToken,'monthly-cashflow'),[200,forecast]);
  assert.deepEqual(await cold(session.sessionToken,'accounts'),before);
});

test('cold workers open legacy SQLite sessions without exposing the retired resource or reducing forecasts',async()=>{
  const {default:contract}=await import('./openapi.json',{with:{type:'json'}});
  assert.equal(Object.hasOwn(contract.paths,'/v1/taxes'),false);
  const blobs=fakeBlob(), first=worker(blobs);
  const [,session]=await first(serviceKey,'sessions',{});
  const hash=createHash('sha256').update(session.proposalToken).digest('hex');
  const before=await first(session.sessionToken,'transactions');
  await blobSqliteStore(blobs).access(hash,now,true,row=>{
    assert.equal(Object.hasOwn(row.state,'taxRegister'),false);
    // Historical July snapshot with an unpaid liability on the 22nd of this month.
    row.state.taxRegister={version:2,source:'user',inputs:{regime:'income-tax',year:2026,quarter:2,
      incomeMinor:200000,thresholdIncomeMinor:200000,expensesMinor:0,deductionsMinor:0,priorAccruedMinor:0,paidMinor:0}};
  },session.sessionId);
  const [stored]=blobs.objects.values();
  const cold=worker(blobs);
  assert.deepEqual(await cold(session.sessionToken,'transactions'),before);
  assert.deepEqual(await cold(session.sessionToken,'taxes'),[404,{error:'route_missing'}]);
  assert.deepEqual(await cold(session.proposalToken,'taxes',{version:2,inputs:{}}),[404,{error:'route_missing'}]);
  const [chartStatus,chart]=await cold(session.sessionToken,'monthly-cashflow');
  const [periodStatus,snapshot]=await cold(session.sessionToken,'promises');
  assert.deepEqual([chartStatus,periodStatus],[200,200]);
  assert.doesNotMatch(JSON.stringify([chart,snapshot]),/"(?:taxAccountId|taxDueMinor|taxKnown|taxRegister|netMinor)"/);
  for(const series of [...chart.accounts,...chart.currencies]){
    let close=series.currentBalanceMinor;
    for(const day of series.days.filter(row=>row.date>=chart.today)){
      close+=day.expectedIncomingMinor-day.estimatedOutgoingMinor;
      assert.equal(day.projectedCloseMinor,close,day.date);
    }
  }
  for(const period of snapshot.periods){
    for(const line of [...period.accounts,...period.currencies]) assert.equal(line.totalMinor,line.actualMinor+line.promisedMinor);
  }
  assert.equal([...blobs.objects.values()][0].etag,stored.etag);
});

test('protected bank binds every SQLite read and write to the dedicated Blob store',async()=>{
  const {bankRuntime}=await import('./bank-runtime.mjs')
  const config={VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'preview/protected-contour',
    BANK_SERVICE_KEY:'shared-service-'.repeat(3),BANK_APPROVAL_KEY:'shared-approval-'.repeat(3),
    BLOB_READ_WRITE_TOKEN:'vercel_blob_rw_shared_ordinary-token',
    CONTOUR_BANK_SERVICE_KEY:serviceKey,CONTOUR_BANK_APPROVAL_KEY:approvalKey,
    CONTOUR_BLOB_READ_WRITE_TOKEN:'vercel_blob_rw_contour_isolated-token'}
  const memory=fakeBlob(), operations=[]
  const blobs={
    get(path,opts){operations.push(['get',opts.token]);return memory.get(path,opts)},
    put(path,bytes,opts){operations.push(['put',opts.token]);return memory.put(path,bytes,opts)},
  }
  for(const change of [{VERCEL_ENV:'production'}, {CONTOUR_BLOB_READ_WRITE_TOKEN:undefined,BLOB_READ_WRITE_TOKEN:undefined},
    {CONTOUR_BANK_SERVICE_KEY:undefined}, {CONTOUR_BANK_APPROVAL_KEY:undefined},
    {CONTOUR_BANK_SERVICE_KEY:config.BANK_APPROVAL_KEY}, {BLOB_STORE_ID:'store_contour'},
    {CONTOUR_BLOB_READ_WRITE_TOKEN:'vercel_blob_rw_shared_second-token'},
    {VERCEL_BLOB_API_URL:'https://ordinary-storage.invalid'}]){
    assert.throws(()=>bankRuntime({...config,...change},blobs))
  }
  const bank=bankRuntime(config,blobs)
  const call=(path,token,method)=>bank(new Request('https://bank.invalid/v1/'+path,{method,headers:{authorization:'Bearer '+token}}))
  assert.equal((await call('sessions',config.BANK_SERVICE_KEY,'POST')).status,401)
  assert.deepEqual(operations,[])
  const response=await call('sessions',serviceKey,'POST')
  assert.equal(response.status,201)
  const {sessionToken}=await response.json()
  const accounts=await call('accounts',sessionToken,'GET')
  assert.equal(accounts.status,200)
  assert.ok((await accounts.json()).accounts.length)
  assert.deepEqual(operations,[['put',config.CONTOUR_BLOB_READ_WRITE_TOKEN],['get',config.CONTOUR_BLOB_READ_WRITE_TOKEN]])
})

test('a shared Blob token isolates Preview SQLite snapshots and their conditional writes from ordinary sessions',async()=>{
  const {bankRuntime}=await import('./bank-runtime.mjs')
  const token='vercel_blob_rw_shared_fixture'
  const config={VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'preview/protected-contour',
    BLOB_READ_WRITE_TOKEN:token,CONTOUR_BANK_SERVICE_KEY:serviceKey,CONTOUR_BANK_APPROVAL_KEY:approvalKey}
  const memory=fakeBlob(), ordinary=worker(memory)
  const [,old]=await ordinary(serviceKey,'sessions',{})
  const ordinaryKey='synthetic-bank/v1/'+old.sessionId+'.sqlite'
  const initial=memory.objects.get(ordinaryKey)
  const calls=[]
  const blobs={
    get(path,options){calls.push({path,token:options.token});return memory.get(path,options)},
    put(path,bytes,options){calls.push({path,token:options.token,ifMatch:options.ifMatch});return memory.put(path,bytes,options)},
  }
  const request=(route,credential,body,id)=>{
    const headers={authorization:'Bearer '+credential}
    if(id)headers['Idempotency-Key']=id
    const bank=bankRuntime(config,blobs)
    return bank(new Request('https://preview-bank.invalid/v1/'+route,{
      headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),
    }))
  }
  const start=await request('sessions',serviceKey,{})
  assert.equal(start.status,201)
  const session=await start.json()
  const key='protected-preview/v1/synthetic-bank/v1/'+session.sessionId+'.sqlite'
  assert.ok(memory.objects.has(key))
  assert.equal((await request('accounts',old.sessionToken)).status,401)
  assert.equal((await ordinary(session.sessionToken,'accounts'))[0],401)
  const quote={accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:3800}
  const draft=await request('drafts',session.proposalToken,quote,'preview-draft')
  assert.equal(draft.status,201)
  const result=await request('pending-drafts',session.sessionToken)
  assert.equal(result.status,200)
  assert.deepEqual((await result.json()).pending.map(row=>row.id),[(await draft.json()).id])
  assert.ok(calls.some(call=>call.path===key && call.ifMatch))
  assert.ok(calls.every(call=>call.token===token && call.path.startsWith('protected-preview/v1/synthetic-bank/v1/')))
  assert.deepEqual([...memory.objects.keys()].sort(),[ordinaryKey,key].sort())
  assert.equal(memory.objects.get(ordinaryKey),initial)
})
