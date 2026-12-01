import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {once} from 'node:events'
import {bank,signature,fixtures} from './bank.mjs'
import http from 'node:http'
import {randomBytes} from 'node:crypto'
for(const engine of ['sqlite','postgres']) test(engine+' isolated HTTP payment, replay, approval, incoming and cancellation',{skip:engine==='postgres' && !process.env.BANK_TEST_LOOPBACK_URL},async t=>{
  const svc=randomBytes(32).toString('hex'), human=randomBytes(32).toString('hex')
  const dir=mkdtempSync(join(tmpdir(),'synthetic-bank-'))
  let now=Date.now()
  const options={clock:()=>now,filename:join(dir,'ledger.sqlite'),serviceKey:svc,approvalKey:human,seed:()=>55}
  async function makeServer(instance){
    if(engine==='sqlite') return bank(options)
    const url=new URL(process.env.BANK_TEST_LOOPBACK_URL)
    assert.equal(url.hostname,'127.0.0.1')
    process.env.BANK_DATABASE_URL=url.href
    process.env.BANK_SERVICE_KEY=svc
    process.env.BANK_APPROVAL_KEY=human
    const {default:entry}=await import('./api/bank.mjs?instance='+instance)
    return http.createServer(async(req,res)=>{
      const request=new Request(new URL(req.url,'http://demo.invalid'),{method:req.method,headers:req.headers,
        ...(req.method==='POST'?{body:req,duplex:'half'}:{})})
      const response=await entry.fetch(request)
      res.writeHead(response.status,Object.fromEntries(response.headers))
      res.end(Buffer.from(await response.arrayBuffer()))
    })
  }
  const server=await makeServer(1), replica=await makeServer(2)
  replica.listen(0,'127.0.0.1'); await once(replica,'listening')
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  t.after(async()=>{await Promise.all([server,replica].map(s=>new Promise(r=>s.close(r))));rmSync(dir,{recursive:true})})
  const call=async(path,token,body,key,host=server)=>{
    const res=await fetch('http://127.0.0.1:'+host.address().port+'/v1/'+path,{
      method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined})
    return [res.status,await res.json()]
  }
  assert.deepEqual(fixtures(55,2),fixtures(55,2))
  const [,a]=await call('sessions',svc,{}), [,other]=await call('sessions',svc,{})
  const req=(p,b,k)=>call(p,b?a.proposalToken:a.sessionToken,b,k)
  const balance=async()=>(await req('accounts'))[1].accounts[0].balanceMinor
  const start=await balance()
  const pay={amountMinor:3300,currency:'BYN',accountId:'main',payeeId:'p1'}
  assert.equal((await req('drafts',{...pay,amountMinor:0.5}))[0],400)
  assert.equal((await call('drafts',a.sessionToken,pay))[0],403)
  const [,draft]=await req('drafts',pay), path='drafts/'+draft.id
  assert.equal((await call(path,other.sessionToken))[0],404)
  const list=async()=>{const [status,data]=await req('pending-drafts');assert.equal(status,200);return data.pending}
  assert.deepEqual((await call('pending-drafts',other.sessionToken))[1],{pending:[],refreshAfterMs:null})
  const [listed]=await list()
  assert.deepEqual(listed,{id:draft.id,accountName:'Основной',payeeName:(await req('payees'))[1].payees.find(p=>p.id===pay.payeeId).name,
    amountMinor:3300,currency:'BYN',at:new Date(draft.expiresAt-300000).toISOString()})
  const key='confirm-demo'
  const envelope=(action,key)=>{const expires=Date.now()+60000;return {approval:{expires,signature:signature(human,a.sessionId,action,key,expires)}}}
  assert.equal((await req(path+'/confirm',{},key))[0],403)
  const approve=envelope('confirm:'+draft.id,key)
  const [one,two]=await Promise.all([req(path+'/confirm',approve,key),call(path+'/confirm',a.proposalToken,approve,key,replica)])
  assert.equal(one[0],200);assert.deepEqual(one,two);assert.equal(await balance(),start-3300)
  assert.deepEqual((await req('receipts/'+one[1].id))[1],one[1])
  assert.equal((await req(path+'/cancel',{}))[0],409)
  const [,cancel]=await req('drafts',pay)
  assert.equal((await req('drafts/'+cancel.id+'/cancel',{}))[1].status,'cancelled')
  assert.equal((await req('drafts/'+cancel.id+'/confirm',envelope('confirm:'+cancel.id,'cancelled-key'),'cancelled-key'))[0],409)
  assert.deepEqual(await list(),[]) // confirmed and cancelled are terminal
  const [,overdrawn]=await req('drafts',{...pay,amountMinor:1000000000})
  const retryKey='rolled-back'
  assert.equal((await req('drafts/'+overdrawn.id+'/confirm',envelope('confirm:'+overdrawn.id,retryKey),retryKey))[0],409)
  assert.equal((await req('drafts/'+overdrawn.id))[1].status,'pending')
  assert.equal(await balance(),start-3300)
  // A different action can use the key because the failed transaction rolled back.
  const [,tiny]=await req('drafts',{...pay,amountMinor:1})
  assert.equal((await req('drafts/'+tiny.id+'/confirm',envelope('confirm:'+tiny.id,retryKey),retryKey))[0],200)
  const k='event-demo', event=envelope('incoming',k)
  assert.equal((await req('demo/incoming',{},k))[0],403)
  const [status,inc]=await req('demo/incoming',event,k);assert.equal(status,200)
  assert.deepEqual((await req('demo/incoming',event,k))[1],inc)
  assert.equal(await balance(),start-3301+inc.amountMinor)
  assert.ok((await req('transactions?direction=incoming'))[1].transactions.every(x=>x.direction==='incoming'))
  const balances=async()=>Object.fromEntries((await req('accounts'))[1].accounts.map(a=>[a.id,a.balanceMinor]))
  const accounts=(await req('accounts'))[1].accounts
  assert.deepEqual(accounts.map(a=>[a.id,a.currency,a.status]),[
    ['main','BYN','open'],['reserve','BYN','open'],['usd','USD','open'],['archive','BYN','closed']])
  const before=await balances()
  for(const [patch,code] of [[{accountId:'archive'},'account_closed'],[{accountId:'missing'},'invalid_account'],
    [{accountId:'usd'},'currency_mismatch'],[{amountMinor:-1},'invalid_payment']]){
    assert.equal((await req('drafts',{...pay,...patch}))[1].error,code)
  }
  const [created,repeated]=await Promise.all([req('drafts',pay,'proposal-retry'),call('drafts',a.proposalToken,pay,'proposal-retry',replica)])
  assert.deepEqual([created[0],repeated[0]].sort(),[200,201])
  assert.equal(created[1].id,repeated[1].id)
  assert.equal((await req('drafts',{...pay,amountMinor:11},'proposal-retry'))[1].error,'key_conflict')
  const reservePay={...pay,accountId:'reserve',amountMinor:before.reserve}
  const [,first]=await req('drafts',reservePay), [,second]=await req('drafts',reservePay)
  const confirm=(d,key,host)=>call('drafts/'+d.id+'/confirm',a.proposalToken,envelope('confirm:'+d.id,key),key,host)
  const [,fx]=await req('drafts',{...pay,accountId:'usd',currency:'USD',amountMinor:99})
  const [r1,r2,fxResult]=await Promise.all([confirm(first,'reserve-1',server),confirm(second,'reserve-2',replica),confirm(fx,'dollar-1',replica)])
  assert.deepEqual([r1[0],r2[0]].sort(),[200,409])
  const [success,failed]=r1[0]===200?[r1,r2]:[r2,r1]
  assert.equal(failed[1].error,'insufficient_funds')
  assert.equal(success[1].balanceAfterMinor,0)
  assert.equal(fxResult[1].transaction.currency,'USD')
  assert.equal(fxResult[1].transaction.accountId,'usd')
  assert.deepEqual(await confirm(fx,'dollar-1',server),fxResult)
  assert.deepEqual(await balances(),{...before,reserve:0,usd:before.usd-99})
  const onlyUsd=(await req('transactions?accountId=usd&direction=outgoing'))[1].transactions
  assert.deepEqual(onlyUsd,[fxResult[1].transaction])
  assert.equal((await call('receipts/'+fxResult[1].id,other.sessionToken))[0],404)
  const fresh=async()=>(await req('drafts',pay))[1]
  const replace=(d,terms,host=server)=>call('drafts/'+d.id+'/replace',a.proposalToken,terms,undefined,host)
  const revised={accountId:'usd',payeeId:'p2',currency:'USD',amountMinor:27}
  const original=await fresh(), unrelated=await fresh(), snapshot=await balances()
  const editPath='drafts/'+original.id+'/replace'
  assert.equal((await call(editPath,a.sessionToken,revised))[0],403)
  assert.equal((await call(editPath,other.proposalToken,revised))[0],404)
  for(const invalid of [{...revised,extra:true},{...revised,amountMinor:0},{...revised,currency:'BYN'}]){
    assert.equal((await replace(original,invalid))[0],400)
    assert.deepEqual((await req('drafts/'+original.id))[1],original)
  }
  const edits=await Promise.all([replace(original,revised),replace(original,revised,replica)])
  assert.deepEqual(edits.map(r=>r[0]).sort(),[200,201])
  const edited=edits[0][1]
  assert.deepEqual(edits[1][1],edited)
  assert.notEqual(edited.id,original.id)
  const ids=(await list()).map(row=>row.id)
  assert(ids.includes(edited.id) && ids.includes(unrelated.id) && !ids.includes(original.id))
  assert.deepEqual((await req('drafts/'+original.id))[1],{...original,status:'cancelled',replacedBy:edited.id})
  assert.equal((await replace(original,pay))[1].error,'replacement_conflict')
  assert.equal((await confirm(original,'obsolete-card',server))[1].error,'draft_cancelled')
  assert.deepEqual((await req('drafts/'+unrelated.id))[1],unrelated)
  assert.deepEqual(await balances(),snapshot)
  assert.equal((await confirm(edited,'edited-card',server))[0],200)
  assert.equal((await replace(original,revised))[1].error,'replacement_unavailable')
  assert.equal((await replace(edited,revised))[1].error,'already_confirmed')
  assert.deepEqual(await balances(),{...snapshot,usd:snapshot.usd-27})
  const rejected=await fresh()
  await req('drafts/'+rejected.id+'/cancel',{})
  assert.equal((await replace(rejected,revised))[1].error,'draft_cancelled')
  for(const decision of ['cancel','confirm']){
    const candidate=await fresh()
    const [decisionResult,editResult]=await Promise.all([
      decision==='confirm'?confirm(candidate,'decide-race',replica):call('drafts/'+candidate.id+'/cancel',a.proposalToken,{},undefined,replica),
      replace(candidate,revised)])
    const old=(await req('drafts/'+candidate.id))[1]
    if(editResult[0]===201){
      assert.equal(old.replacedBy,editResult[1].id)
      assert.equal(old.status,'cancelled')
      assert.equal(decisionResult[0],decision==='confirm'?409:200)
    }else{
      assert.equal(decisionResult[0],200)
      assert.equal(editResult[0],409)
      assert.equal(old.status,decision==='confirm'?'confirmed':'cancelled')
      assert.equal(old.replacedBy,undefined)
    }
  }
  const afterRace=await balances()
  if(engine==='sqlite'){
    const [,stale]=await req('drafts',pay)
    assert((await list()).some(row=>row.id===stale.id))
    now=stale.expiresAt
    assert.deepEqual(await list(),[])
    assert.equal((await replace(stale,revised))[1].error,'draft_expired')
    const exp=now+1000, retry='expiry-test'
    const approval={expires:exp,signature:signature(human,a.sessionId,'confirm:'+stale.id,retry,exp)}
    assert.equal((await req('drafts/'+stale.id+'/confirm',{approval},retry))[1].error,'draft_expired')
    assert.deepEqual(await balances(),afterRace)
  }
  const last=await fresh()
  let limit
  for(let i=0;i<=100;i++){
    const response=await req('drafts',pay)
    if(response[0]!==201){limit=response;break}
  }
  assert.deepEqual(limit,[409,{error:'session_draft_limit'}])
  assert.deepEqual(await replace(last,revised),limit)
  assert.deepEqual((await req('drafts/'+last.id))[1],last)
})
