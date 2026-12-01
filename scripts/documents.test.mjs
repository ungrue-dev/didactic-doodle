import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {start} from './loopback.mjs'
import {businessDocuments} from '../apps/fresh-synthetic-bank/documents.mjs'
import {bank,signature} from '../apps/fresh-synthetic-bank/bank.mjs'

function client(url){
  const jar=new Map()
  return async (data,options={})=>{
    const response=await fetch(url+'/api/chat',{method:'POST',headers:{Origin:url,'Content-Type':'application/json',Cookie:[...jar.values()].join('; '),...options},body:JSON.stringify(data)})
    for(const entry of response.headers.getSetCookie()){const pair=entry.split(';')[0];jar.set(pair.split('=')[0],pair)}
    return {status:response.status,data:await response.json()}
  }
}

test('document review needs a human action bound to the displayed version and session',async t=>{
  const demo=await start()
  t.after(demo.close)
  const user=client(demo.url),other=client(demo.url)
  const list=()=>user({action:'listDocuments'})
  const read=()=>user({action:'readDocument',id:'estimate'})
  assert.deepEqual((await list()).data.documents.map(row=>row.id),['estimate','delivery'])
  await other({action:'listDocuments'})
  assert.equal((await user({action:'readDocument',id:'act'})).status,404)
  const {data:review}=await read()
  assert.equal(review.document.status,'pending')
  assert.match(review.document.body,/390 BYN/)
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
  assert.equal((await list()).data.documents.find(d=>d.id==='estimate').status,'signed')
  assert.equal((await other({action:'readDocument',id:'estimate'})).data.document.status,'pending')
})

test('expired document review must be opened again; a competing review cannot replace its receipt',async t=>{
  let elapsed=0
  const realNow=Date.now.bind(Date)
  t.mock.method(Date,'now',()=>realNow()+elapsed)
  const demo=await start()
  t.after(demo.close)
  const user=client(demo.url)
  const list=()=>user({action:'listDocuments'})
  const read=()=>user({action:'readDocument',id:'estimate'})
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
  const reopened=(await read()).data
  assert.deepEqual(reopened.document,signed.data.document)
  assert.deepEqual(Object.keys(reopened.tickets).sort(),['cancelDocument','sendDocument','signAndSendDocument'])
  assert.equal((await list()).data.documents.filter(d=>d.status==='signed').length,1)
})

test('changing displayed business terms invalidates the previous document revision',()=>{
  const row={id:'fixture',state:{customer:'Заказчик',payees:[{id:'p0',name:'Исполнитель А'},{id:'p1',name:'Исполнитель Б'},{id:'p2',name:'Исполнитель В'}]}}
  const read=()=>businessDocuments(row,'GET','estimate').result
  const previous=read()
  row.state.payees.find(c=>c.id==='p1').name='Исполнитель Г'
  const updated=read()
  assert.notEqual(updated.body,previous.body)
  assert.notEqual(updated.revision,previous.revision)
  assert.throws(()=>businessDocuments(row,'POST','estimate','sign',{revision:previous.revision},()=>assert.fail('stale revision reached approval')), {status:409})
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
  const base='documents/estimate'
  const {data:original}=await call(base,session.sessionToken)
  const expires=Date.now()+60000
  const approval=target=>({expires,signature:signature(approvalKey,session.sessionId,target,'document-approval',expires)})
  const approved={revision:original.revision,approval:approval('sign-document:estimate:'+original.revision)}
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


test('document decisions use the reviewed session, operation, status and a single idempotent approval',async t=>{
  const demo=await start();t.after(demo.close)
  const user=client(demo.url),foreign=client(demo.url)
  for(const person of [user,foreign])await person({action:'listDocuments'})
  const read=async(id)=>(await user({action:'readDocument',id})).data
  const doAction=(action,ticket,person=user,confirmed=true)=>person({action,ticket,confirmed})
  const pending=await read('estimate'),tickets=pending.tickets
  assert.equal(tickets.signDocument,pending.ticket);assert.equal(new Set(Object.values(tickets)).size,3)
  assert.equal(tickets.sendDocument,undefined)
  for(const [name,ticket] of Object.entries(tickets)){
    assert.equal((await doAction(name,ticket,foreign)).status,409)
    assert.equal((await doAction(name,ticket,user,false)).status,400)
    for(const other of Object.keys(tickets).filter(n=>n!==name))assert.equal((await doAction(other,ticket)).status,409)
  }
  assert.equal((await read('estimate')).document.status,'pending')
  assert.equal((await doAction('sendDocument',tickets.signAndSendDocument)).status,409)
  const signed=await doAction('signDocument',tickets.signDocument)
  assert.equal(signed.data.document.status,'signed')
  const deliveryApproval=(await read('estimate')).tickets.sendDocument
  const [a,b]=await Promise.all([doAction('sendDocument',deliveryApproval),doAction('sendDocument',deliveryApproval)])
  assert.equal(a.status,200);assert.deepEqual(a.data,b.data)
  assert.equal(a.data.document.status,'sent');assert.ok(a.data.document.sendReceipt.sentAt)
  assert.deepEqual(a.data.document.receipt,signed.data.document.receipt);assert(!('key' in a.data.document.sendReceipt))
  assert.equal((await doAction('cancelDocument',tickets.cancelDocument)).status,409)
  const sent=await read('estimate')
  assert.deepEqual(Object.keys(sent.tickets),['cancelDocument'])
  const cancelled=await doAction('cancelDocument',sent.tickets.cancelDocument)
  assert.equal(cancelled.data.document.cancelReceipt.withdrawn,true);assert.equal(cancelled.data.document.status,'cancelled')
  assert.deepEqual((await read('estimate')).tickets,{})
  const {data:{document:created}}=await user({action:'createDocument',requestId:randomUUID(),confirmed:true,title:'Акт сверки заказов',date:'2026-04-04',body:'Заказы сверены.'})
  const approve=(await read(created.id)).tickets.signAndSendDocument
  const signedSent=(await doAction('signAndSendDocument',approve)).data.document
  assert.equal(signedSent.status,'sent');assert.ok(signedSent.receipt.signedAt)
  assert.equal(signedSent.sendReceipt.action,'sign-and-send');assert(!('key' in signedSent.receipt))
  assert.deepEqual((await doAction('signAndSendDocument',approve)).data.document,signedSent)
  const last=await read('delivery')
  const signature=(await doAction('signDocument',last.ticket)).data.document.receipt
  assert.equal((await doAction('signAndSendDocument',last.tickets.signAndSendDocument)).status,409)
  const reopened=await read('delivery')
  const second=await doAction('signAndSendDocument',reopened.tickets.signAndSendDocument)
  assert.deepEqual(second.data.document.receipt,signature)
  assert.equal((await foreign({action:'readDocument',id:'estimate'})).data.document.status,'pending')
})

test('in-chat document send and withdrawal requests open a scoped read-only review and retain true signature history',async t=>{
  const captured=[]
  const model=(_url,options)=>{
    const {messages,tools,tool_choice}=JSON.parse(options.body),name=tool_choice?.function?.name
    const text=messages.findLast(m=>m.role==='user').content
    assert(!tools?.some(t=>['sendDocument','signDocument','cancelDocument','signAndSendDocument'].includes(t.function.name)))
    let m
    if(name==='reviewDestination'){
      m={role:'assistant',tool_calls:[{id:'review',type:'function',function:{name,arguments:JSON.stringify({kind:'document'})}}]}
    }else if(tools && messages.at(-1)?.role!=='tool' && text==='Прочитай смету и напомни историю отправки.'){
      m={role:'assistant',tool_calls:[{id:'doc',type:'function',function:{name:'documentDetail',arguments:JSON.stringify({id:'estimate'})}}]}
    }else{
      const latest=messages.findLast(x=>x.role==='tool')
      if(latest)captured.push(JSON.parse(latest.content))
      m={role:'assistant',content:'Проверьте документ в интерфейсе.'}
    }
    return Response.json({choices:[{message:m}]})
  }
  const demo=await start(0,{model});t.after(demo.close)
  const http=client(demo.url),{data:{chat}}=await http({action:'newChat'})
  const read=async()=>(await http({action:'readDocument',id:'estimate'})).data
  const ask=async message=>{const res=await http({action:'chat',chatId:chat.id,requestId:randomUUID(),message});assert.equal(res.status,200,JSON.stringify(res.data));return res.data}
  await http({action:'listDocuments'})
  for(const [phrase,mode,label] of [['Отправь смету № СМ-008.','send','Подписать'],
    ['Подпиши и отправь его.','signAndSend','Подтвердить подпись и отправку'],['Отмени документ СМ-008.','cancel','Подтвердить отмену']]){
    const reply=await ask(phrase)
    assert.equal(reply.workspaceReview?.preview.id,'estimate',phrase);assert.equal(reply.workspaceReview.preview.mode,mode,phrase)
    assert.equal(captured.at(-1).presentation.finalButton.label,label)
    assert.deepEqual(reply.actionLog,['workspace_review_ready'])
    const opened=await http({action:'openWorkspaceReview',chatId:chat.id,reviewId:reply.workspaceReview.id})
    assert.equal(opened.data.preview.status,'pending');assert.equal((await read()).document.status,'pending')
  }
  const question=await ask('Отправь документ.')
  assert.equal(question.workspaceReview,undefined)
  const pick=await ask('второй')
  assert.equal(pick.workspaceReview.preview.id,'delivery')
  assert.equal(pick.workspaceReview.preview.mode,'send')
  assert.equal(captured.at(-1).presentation.finalButton.label,'Подписать')
  const approve=async action=>http({action,ticket:(await read()).tickets[action],confirmed:true})
  await approve('signAndSendDocument');await approve('cancelDocument')
  await ask('Прочитай смету и напомни историю отправки.')
  const projected=captured.at(-1).document
  assert.equal(projected.status,'cancelled');assert.ok(projected.signature.signedAt)
  assert.ok(projected.delivery.sentAt);assert.equal(projected.cancellation.withdrawn,true)
  assert(!/(?:"key"|"revision"|ticket|signatureKey)/u.test(JSON.stringify(projected)))
})
