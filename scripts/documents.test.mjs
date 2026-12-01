import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {start} from './loopback.mjs'
import {businessDocuments} from '../apps/fresh-synthetic-bank/documents.mjs'
import {bank,signature} from '../apps/fresh-synthetic-bank/bank.mjs'

function client(url){
  let cookie=''
  return async (data,options={})=>{
    const response=await fetch(url+'/api/chat',{method:'POST',headers:{Origin:url,'Content-Type':'application/json',Cookie:cookie,...options},body:JSON.stringify(data)})
    if(response.headers.has('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0]
    return {status:response.status,data:await response.json()}
  }
}

test('document review needs a human action bound to the displayed version and session',async t=>{
  const demo=await start()
  t.after(demo.close)
  const user=client(demo.url),other=client(demo.url)
  const list=()=>user({action:'listDocuments'})
  const read=()=>user({action:'readDocument',id:'act'})
  assert.equal((await list()).data.documents.length,3)
  await other({action:'listDocuments'})
  const {data:review}=await read()
  assert.equal(review.document.status,'pending')
  assert.match(review.document.body,/480 BYN/)
  assert.equal((await read()).data.document.status,'pending')
  const confirm={action:'signDocument',ticket:review.ticket,confirmed:true}
  assert.notEqual((await user({...confirm,confirmed:false})).status,200)
  assert.notEqual((await user(confirm,{Origin:'https://invalid.test'})).status,200)
  assert.notEqual((await other(confirm)).status,200)
  assert.notEqual((await user({action:'confirm',ticket:review.ticket})).status,200)
  assert.equal((await read()).data.document.status,'pending')
  const [a,b]=await Promise.all([user(confirm),user(confirm)])
  assert.equal(a.status,200);assert.deepEqual(a.data,b.data)
  assert.equal(a.data.document.receipt.revision,review.document.revision)
  assert.equal((await read()).data.ticket,undefined)
  assert.equal((await list()).data.documents.find(d=>d.id==='act').status,'signed')
  assert.equal((await other({action:'readDocument',id:'act'})).data.document.status,'pending')
})

test('expired document review must be opened again; a competing review cannot replace its receipt',async t=>{
  let elapsed=0
  const realNow=Date.now.bind(Date)
  t.mock.method(Date,'now',()=>realNow()+elapsed)
  const demo=await start()
  t.after(demo.close)
  const user=client(demo.url)
  const list=()=>user({action:'listDocuments'})
  const read=()=>user({action:'readDocument',id:'act'})
  const sign=ticket=>user({action:'signDocument',ticket,confirmed:true})
  await list()
  const expired=(await read()).data
  // Advance only the server clock in this process. The session outlives the displayed card.
  elapsed=300001
  assert.equal((await sign(expired.ticket)).status,409)
  const first=(await read()).data,otherTab=(await read()).data
  assert.equal(first.document.status,'pending')
  assert.equal(first.document.revision,expired.document.revision)
  assert.notEqual(first.ticket,otherTab.ticket)
  const signed=await sign(first.ticket)
  assert.equal(signed.status,200)
  assert.equal((await sign(otherTab.ticket)).status,409)
  assert.deepEqual((await sign(first.ticket)).data,signed.data)
  assert.deepEqual((await read()).data,{document:signed.data.document})
  assert.equal((await list()).data.documents.filter(d=>d.status==='signed').length,1)
})

test('changing displayed business terms invalidates the previous document revision',()=>{
  const row={id:'fixture',state:{customer:'Заказчик',payees:[{name:'Исполнитель А'},{name:'Исполнитель Б'},{name:'Исполнитель В'}]}}
  const read=()=>businessDocuments(row,'GET','act').result
  const previous=read()
  row.state.payees[0].name='Исполнитель Г'
  const updated=read()
  assert.notEqual(updated.body,previous.body)
  assert.notEqual(updated.revision,previous.revision)
  assert.throws(()=>businessDocuments(row,'POST','act','sign',{revision:previous.revision},()=>assert.fail('stale revision reached approval')), {status:409})
  assert.equal(read().status,'pending')
  assert.equal(read().receipt,undefined)
})

test('SQLite bank persists signed evidence across restart and requires approval for the exact revision',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'business-documents-'))
  const serviceKey=randomBytes(32).toString('hex'),approvalKey=randomBytes(32).toString('hex')
  const options={filename:join(dir,'bank.sqlite'),serviceKey,approvalKey}
  let server
  async function listen(){
    server=bank(options);server.listen(0,'127.0.0.1');await once(server,'listening')
  }
  const close=()=>new Promise(resolve=>server.close(resolve))
  await listen()
  t.after(async()=>{if(server.listening)await close();await rm(dir,{recursive:true})})
  async function call(path,token,body){
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/v1/'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Idempotency-Key':'document-approval'},body:body && JSON.stringify(body)})
    return {status:res.status,data:await res.json()}
  }
  const {data:session}=await call('sessions',serviceKey,{})
  const base='documents/act'
  const {data:original}=await call(base,session.sessionToken)
  const expires=Date.now()+60000
  const approval=target=>({expires,signature:signature(approvalKey,session.sessionId,target,'document-approval',expires)})
  const approved={revision:original.revision,approval:approval('sign-document:act:'+original.revision)}
  assert.equal((await call(base+'/sign',session.sessionToken,approved)).status,403)
  assert.equal((await call(base+'/sign',session.proposalToken,{...approved,revision:'incorrect'})).status,409)
  assert.equal((await call(base+'/sign',session.proposalToken,{...approved,approval:approval('incoming')})).status,403)
  assert.equal((await call(base,session.sessionToken)).data.status,'pending')
  const {data:signed}=await call(base+'/sign',session.proposalToken,approved)
  assert.equal(signed.status,'signed')
  const accounts=(await call('accounts',session.sessionToken)).data.accounts
  await close();await listen()
  assert.deepEqual((await call(base,session.sessionToken)).data,signed)
  assert.deepEqual((await call(base+'/sign',session.proposalToken,approved)).data,signed)
  assert.deepEqual((await call('accounts',session.sessionToken)).data.accounts,accounts)
  assert.equal((await call('receipts',session.sessionToken)).data.receipts.length,0)
})
