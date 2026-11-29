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
  const options={filename:join(dir,'ledger.sqlite'),serviceKey:svc,approvalKey:human,seed:()=>55}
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
})
