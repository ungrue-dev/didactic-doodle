import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {bank,fixtures,httpServer,signature} from './bank.mjs'
import {handler} from './core.mjs'
import {businessDocuments} from './documents.mjs'
import {sqliteStore} from './sqlite-store.mjs'
import {blobSqliteStore} from './blob-sqlite.mjs'
import {fakeBlob} from './test-fixtures/blob.mjs'

const sha256=value=>createHash('sha256').update(value).digest('hex')
const maximum=2*1024*1024
const data={title:'Акт приёмки',number:'№ 14',date:'2026-12-01',body:'Работы приняты.'}
// A one-page PDF. Padding the comment after the trailer keeps all xref offsets valid.
function pdfOfSize(size){
  let pdf='%PDF-1.7\n'
  const offsets=[0]
  for(const entry of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> >>']){
    offsets.push(pdf.length)
    pdf+=(offsets.length-1)+' 0 obj\n'+entry+'\nendobj\n'
  }
  const xref=pdf.length
  pdf+='xref\n0 4\n0000000000 65535 f \n'+offsets.slice(1).map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size 4 /Root 1 0 R >>\n%'
  const end='\nstartxref\n'+xref+'\n%%EOF\n'
  return Buffer.concat([Buffer.from(pdf),Buffer.alloc(size-pdf.length-end.length,0x20),Buffer.from(end)])
}
async function documentFixture(t,engine){
  const dir=await mkdtemp(join(tmpdir(),'business-docs-')),blobs=fakeBlob(),now=Date.now()
  const keys={serviceKey:randomUUID(),approvalKey:randomUUID(),clock:()=>now,seed:()=>42}
  const servers=[]
  t.after(async()=>{
    await Promise.all(servers.map(server=>new Promise(resolve=>server.close(resolve))))
    await rm(dir,{recursive:true,force:true})
  })
  async function start(){
    const server=engine==='sqlite'?bank({...keys,filename:join(dir,'bank.sqlite')}):
      httpServer(handler({...keys,store:blobSqliteStore(blobs)}))
    servers.push(server);server.listen(0,'127.0.0.1');await once(server,'listening')
    const base='http://127.0.0.1:'+server.address().port+'/v1/'
    return async(token,path,body,key)=>{
      const headers={authorization:'Bearer '+token,'content-type':'application/json'}
      if(key)headers['Idempotency-Key']=key
      const res=await fetch(base+path,{method:body===undefined?'GET':'POST',headers,body:JSON.stringify(body)})
      return [res.status,await res.json()]
    }
  }
  const a=await start(),b=await start()
  const [,owner]=await a(keys.serviceKey,'sessions',{}),[,foreign]=await b(keys.serviceKey,'sessions',{})
  const approval=(target,key,session=owner)=>{
    const expires=now+60000
    return {expires,signature:signature(keys.approvalKey,session.sessionId,target,key,expires)}
  }
  const create=(payload,key,session=owner,request=a)=>{
    const file=payload.attachment
    const hash=sha256(JSON.stringify([payload.title,payload.number,payload.date,payload.body,file?.name??null,
      file?sha256(Buffer.from(file.contentBase64,'base64')):null]))
    return request(session.proposalToken,'documents',{...payload,approval:approval('create-document:'+hash,key,session)},key)
  }
  return {a,b,start,owner,foreign,approval,create}
}
for(const engine of ['sqlite','hosted SQLite snapshot']){
  test(engine+' creates, isolates, signs and downloads documents across workers',async t=>{
    const {a,b,start,owner,foreign,approval,create}=await documentFixture(t,engine)
    const read=path=>a(owner.sessionToken,path)
    const [,original]=await read('documents')
    assert.deepEqual(original.documents.map(d=>d.id),['estimate','delivery'])
    const key=randomUUID()
    assert.equal((await a(owner.proposalToken,'documents',data,key))[0],403)
    assert.equal((await a(owner.sessionToken,'documents',data,key))[0],403)
    for(const patch of [{date:'2026-02-31'},{body:''},{title:' '},{number:''},{body:'a'.repeat(10001)}]){
      assert.equal((await create({...data,...patch},key))[0],400)
    }
    const [status,created]=await create(data,key)
    assert.equal(status,201);assert.match(created.id,/^doc-[a-f0-9-]{36}$/u)
    assert.equal(created.status,'pending');assert.equal(created.body,data.body)
    assert.deepEqual(await create(data,key),[200,created])
    assert.equal((await create({...data,number:'14а'},key))[0],409)
    assert.equal((await read('documents/'+created.id+'/attachment'))[0],404)
    const fileKey=randomUUID(),bytes=pdfOfSize(maximum)
    const attachment={name:'акт приёмки.pdf',contentBase64:bytes.toString('base64')}
    const withFile={...data,body:'',attachment}
    const tamper=await a(owner.proposalToken,'documents',{...withFile,approval:approval('create-document:'+sha256('wrong'),fileKey)},fileKey)
    assert.equal(tamper[0],403)
    for(const file of [{...attachment,name:'../акт.pdf'},{...attachment,name:'текст.html'},
      {name:'a.pdf',contentBase64:'xyz'},{name:'a.pdf',contentBase64:Buffer.from('%PDF-1.7\ntruncated').toString('base64')}]){
      assert.equal((await create({...withFile,attachment:file},fileKey))[0],400)
    }
    assert.equal((await create({...data,attachment:{name:'large.pdf',contentBase64:pdfOfSize(maximum+1).toString('base64')}},fileKey))[0],413)
    const race=await Promise.all([create(withFile,fileKey),create(withFile,fileKey,owner,b)])
    assert.deepEqual(race.map(r=>r[0]).sort(),[200,201]);assert.deepEqual(race[0][1],race[1][1])
    const doc=race[0][1],prefix='documents/'+doc.id
    assert.deepEqual(doc.attachment,{name:attachment.name,size:maximum,contentType:'application/pdf',sha256:sha256(bytes)})
    assert.equal(doc.body,'');assert.equal(doc.status,'pending')
    const cold=await start()
    assert.deepEqual(await cold(owner.sessionToken,prefix),[200,doc])
    const [,list]=await cold(owner.sessionToken,'documents')
    const summary=list.documents.find(d=>d.id===doc.id)
    assert.deepEqual(summary.attachment,doc.attachment);assert.ok(!('body' in summary))
    assert.ok(!JSON.stringify(list).includes('contentBase64'))
    assert.deepEqual(await cold(foreign.sessionToken,'documents'),[200,original])
    assert.equal((await cold(foreign.sessionToken,prefix))[0],404)
    assert.equal((await cold(foreign.sessionToken,prefix+'/attachment'))[0],404)
    const file=await cold(owner.sessionToken,prefix+'/attachment')
    assert.deepEqual(file,[200,{...doc.attachment,contentBase64:attachment.contentBase64}])
    const signKey=randomUUID(),signedBody={revision:doc.revision,approval:approval('sign-document:'+doc.id+':'+doc.revision,signKey)}
    assert.equal((await cold(owner.proposalToken,prefix+'/sign',{...signedBody,revision:created.revision},signKey))[0],409)
    const [signedStatus,signed]=await cold(owner.proposalToken,prefix+'/sign',signedBody,signKey)
    assert.equal(signedStatus,200);assert.equal(signed.status,'signed')
    assert.equal(signed.receipt.documentId,doc.id);assert.equal(signed.revision,doc.revision)
    assert.deepEqual(await create(withFile,fileKey),[200,signed])
    const sendKey=randomUUID(),sendBody={revision:doc.revision,expectedStatus:'signed',
      approval:approval('send-document:'+doc.id+':'+doc.revision+':signed',sendKey)}
    const [sentStatus,sent]=await cold(owner.proposalToken,prefix+'/send',sendBody,sendKey)
    assert.equal(sentStatus,200);assert.equal(sent.status,'sent')
    assert.deepEqual(sent.receipt,signed.receipt)
    assert.deepEqual(await read(prefix),[200,sent])
    const combinedKey=randomUUID(),combinedBody={revision:created.revision,expectedStatus:'pending',
      approval:approval('sign-and-send-document:'+created.id+':'+created.revision+':pending',combinedKey)}
    const [done,both]=await a(owner.proposalToken,'documents/'+created.id+'/sign-and-send',combinedBody,combinedKey)
    assert.equal(done,200);assert.equal(both.status,'sent')
    assert.equal(both.receipt.key,combinedKey);assert.equal(both.sendReceipt.key,combinedKey)
    assert.notEqual(both.receipt.id,both.sendReceipt.id)
    assert.deepEqual(await cold(owner.sessionToken,'documents/'+created.id),[200,both])
    assert.deepEqual(await read(prefix+'/attachment'),file)
    assert.equal((await create({...withFile,number:'Другой файл'},randomUUID()))[0],201)
    const quota=await create({...withFile,attachment:{name:'малый.pdf',contentBase64:pdfOfSize(600).toString('base64')}},randomUUID())
    assert.deepEqual(quota,[409,{error:'document_file_quota'}])
    assert.equal((await create({...data,title:'Без файла после заполнения квоты'},randomUUID()))[0],201)
  })

  test(engine+' authorizes, serializes and persists document actions across workers',async t=>{
    const {a,b,start,owner,foreign,approval,create}=await documentFixture(t,engine)
    const get=async(id,worker=a)=>(await worker(owner.sessionToken,'documents/'+id))[1]
    const [estimate,delivery]=await Promise.all(['estimate','delivery'].map(id=>get(id)))
    const [createdStatus,custom]=await create(data,randomUUID())
    assert.equal(createdStatus,201)
    function operation(doc,action,expectedStatus,key=randomUUID()){
      const target=action+'-document:'+doc.id+':'+doc.revision+(action==='sign'?'':':'+expectedStatus)
      return [owner.proposalToken,'documents/'+doc.id+'/'+action,
        {revision:doc.revision,...(action==='sign'?{}:{expectedStatus}),approval:approval(target,key)},key]
    }
    const send=operation(custom,'send','pending'),combined=operation(custom,'sign-and-send','pending')
    const [token,path,body,key]=send
    assert.equal((await a(owner.sessionToken,path,body,key))[0],403)
    assert.equal((await a(token,path,{...body,approval:undefined},key))[0],403)
    assert.equal((await a(token,path,{...body,expectedStatus:undefined},key))[0],400)
    assert.equal((await a(token,path,{...body,expectedStatus:'signed'},key))[0],403)
    assert.equal((await a(token,path,{...body,revision:delivery.revision},key))[0],409)
    assert.equal((await a(token,path,{...body,approval:approval('send-document:'+custom.id+':'+custom.revision+':pending',key,foreign)},key))[0],403)
    assert.equal((await a(token,combined[1],body,key))[0],403)
    assert.deepEqual(await get(custom.id),custom)

    assert.deepEqual(await a(...send),[409,{error:'document_signature_required'}])
    assert.equal((await a(...operation(custom,'send','signed')))[0],409)
    assert.deepEqual(await get(custom.id),custom)
    const [,signedCustom]=await a(...operation(custom,'sign'))
    const signedSend=operation(custom,'send','signed')
    const copies=await Promise.all([a(...signedSend),b(...signedSend)])
    assert.equal(copies[0][0],200);assert.deepEqual(...copies)
    const sent=copies[0][1]
    assert.equal(sent.status,'sent');assert.deepEqual(sent.receipt,signedCustom.receipt)
    assert.equal(sent.sendReceipt.action,'send');assert.equal(sent.sendReceipt.recipient,'Учебный банк')
    assert.equal(sent.sendReceipt.documentId,custom.id);assert.equal(sent.sendReceipt.revision,custom.revision)
    assert.equal((await a(...combined))[0],409)
    assert.equal((await b(...operation(custom,'sign')))[0],409)
    const withdraw=operation(custom,'cancel','sent')
    const [cancelStatus,cancelled]=await b(...withdraw)
    assert.equal(cancelStatus,200);assert.equal(cancelled.status,'cancelled')
    assert.deepEqual(cancelled.receipt,signedCustom.receipt);assert.deepEqual(cancelled.sendReceipt,sent.sendReceipt)
    assert.equal(cancelled.cancelReceipt.withdrawn,true);assert.equal(cancelled.cancelReceipt.previousStatus,'sent')
    assert.notEqual(cancelled.cancelReceipt.id,sent.sendReceipt.id)
    assert.deepEqual(await a(...signedSend),[200,cancelled])
    assert.deepEqual(await a(...withdraw),[200,cancelled])
    assert.equal((await a(...operation(custom,'cancel','sent')))[0],409)
    assert.equal((await b(...operation(custom,'sign')))[0],409)
    assert.equal((await a(...operation(custom,'send','pending')))[0],409)

    const sign=operation(estimate,'sign'),outdated=operation(estimate,'cancel','pending')
    const [signStatus,signed]=await a(...sign)
    assert.equal(signStatus,200)
    assert.equal((await b(...outdated))[0],409)
    const [dispatchStatus,dispatched]=await b(...operation(estimate,'sign-and-send','signed'))
    assert.equal(dispatchStatus,200);assert.equal(dispatched.status,'sent')
    assert.deepEqual(dispatched.receipt,signed.receipt)
    assert.equal(dispatched.sendReceipt.action,'sign-and-send')
    assert.deepEqual(await a(...sign),[200,dispatched])

    const together=operation(delivery,'sign-and-send','pending'),stop=operation(delivery,'cancel','pending')
    const results=await Promise.all([a(...together),b(...stop)])
    assert.deepEqual(results.map(r=>r[0]).sort(),[200,409])
    const winner=results.find(r=>r[0]===200)[1]
    if(winner.status==='sent'){
      assert.ok(winner.receipt && winner.sendReceipt && !winner.cancelReceipt)
      assert.notEqual(winner.receipt.id,winner.sendReceipt.id)
      assert.equal(winner.receipt.key,winner.sendReceipt.key)
    }else{
      assert.equal(winner.status,'cancelled');assert.equal(winner.cancelReceipt.withdrawn,false)
      assert.equal(winner.receipt,undefined);assert.equal(winner.sendReceipt,undefined)
    }
    const cold=await start()
    for(const doc of [cancelled,dispatched,winner])assert.deepEqual(await get(doc.id,cold),doc)
    const [,list]=await cold(owner.sessionToken,'documents')
    assert.equal(list.documents.find(doc=>doc.id===custom.id).withdrawn,true)
    const [,foreignList]=await cold(foreign.sessionToken,'documents')
    assert.ok(foreignList.documents.every(doc=>doc.status==='pending' && !doc.withdrawn))
  })
}

test('opening a pre-attachment SQLite session preserves its bank data and enables file storage',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'business-docs-migration-')),filename=join(directory,'old.sqlite')
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const old=new DatabaseSync(filename),now=Date.now(),id=randomUUID(),state=fixtures(42,now),token=sha256(randomUUID())
  const original=businessDocuments({id,state},'GET','estimate').result
  const receipt={id:randomUUID(),key:randomUUID(),documentId:'estimate',revision:original.revision,signedAt:new Date(now-86400000).toISOString(),signer:state.customer}
  state.signedDocuments={estimate:{...original,status:'signed',receipt}}
  state.keys['k:'+receipt.key]='sign-document:estimate:'+original.revision
  old.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, token TEXT UNIQUE, proposal TEXT UNIQUE, expires INTEGER, state TEXT)')
  old.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(id,token,sha256(randomUUID()),now+60000,JSON.stringify(state))
  old.close()
  const migrated=sqliteStore(filename)
  try{
    migrated.access(token,now,false,row=>{assert.equal(row.id,id);assert.deepEqual(row.state,state)})
    for(const [docId,expectedStatus] of [['estimate','signed'],['delivery','pending']]){
      const cancelled=migrated.access(token,now,true,row=>{
        const doc=businessDocuments(row,'GET',docId).result
        return businessDocuments(row,'POST',docId,'cancel',{revision:doc.revision,expectedStatus},target=>{
          assert.equal(target,'cancel-document:'+docId+':'+doc.revision+':'+expectedStatus)
        },randomUUID(),now).result
      })
      assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.cancelReceipt.previousStatus,expectedStatus)
      assert.equal(cancelled.cancelReceipt.withdrawn,false);assert.equal(cancelled.sendReceipt,undefined)
      assert.deepEqual(cancelled.receipt,expectedStatus==='signed'?receipt:undefined)
    }
    migrated.access(token,now,true,row=>row.putDocumentFile('test-file',Buffer.from('data')))
    assert.equal(migrated.access(token,now,false,row=>Buffer.from(row.getDocumentFile('test-file')).toString()),'data')
  }finally{migrated.close()}
})

test('retired template is inaccessible even in a signed session; existing revisions and user documents survive',()=>{
  const customer='Заказчик',payees=[{id:'p0',name:'Первый'},{id:'p1',name:'Второй'},{id:'p2',name:'Третий'}]
  const custom={id:'doc-'+randomUUID(),title:'Акт оказанных услуг',number:'№ 11',date:'2026-03-16',status:'pending',body:'Документ пользователя',revision:'custom-revision'}
  const retired={id:'act',revision:'7777b9fc8929574e682b00df703b74ea8657361a57ea7ad3dd7b2d3c073102b9',status:'signed',receipt:{id:randomUUID()}}
  const state={customer,payees:payees.reverse(),signedDocuments:{act:retired},createdDocuments:{[randomUUID()]:custom}}
  const row={id:'legacy-document-revisions',state}
  const revisions={
    estimate:'67da08ccb2b23923c02e56898ee5293d6e2f5c94d7722da1d1f0dcb981fd877e',
    delivery:'d9f1786dbffe99eca656abe31e18ad253516a724940e93d78bee6ba3822e8f1c'
  }
  assert.deepEqual(businessDocuments(row,'GET').result.documents.map(d=>d.id),['estimate','delivery',custom.id])
  assert.deepEqual(businessDocuments(row,'GET',custom.id).result,custom)
  for(const [id,revision] of Object.entries(revisions))assert.equal(businessDocuments(row,'GET',id).result.revision,revision)
  for(const [method,action] of [['GET'],['GET','attachment'],['POST','sign'],['POST','send'],['POST','sign-and-send'],['POST','cancel']]){
    assert.throws(()=>businessDocuments(row,method,'act',action,{revision:retired.revision},()=>assert.fail('retired document reached approval')),{status:404,message:'document_missing'})
  }
})
