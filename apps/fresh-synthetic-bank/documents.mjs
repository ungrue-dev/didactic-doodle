import {createHash, randomUUID} from 'node:crypto'

const templates = [
  {id:'act', number:'АКТ-017', date:'2026-03-16', title:'Акт оказанных услуг',
    body:(customer, partner)=>`Исполнитель — ${customer}. Заказчик — ${partner}.\n\nИсполнитель подготовил шесть макетов страниц каталога мебели. Стоимость услуг — 480 BYN. Заказчик получил макеты в формате PDF. Объём и состав материалов соответствуют заданию.`},
  {id:'estimate', number:'СМ-008', date:'2026-03-18', title:'Смета на печать каталога',
    body:(customer, partner)=>`Заказчик — ${customer}. Исполнитель — ${partner}.\n\nПодготовка печатных форм — 50 BYN. Тираж из 200 экземпляров — 320 BYN. Доставка — 20 BYN. Итого — 390 BYN. Срок изготовления — семь рабочих дней после согласования цветопробы.`},
  {id:'delivery', number:'НК-012', date:'2026-03-20', title:'Накладная на материалы',
    body:(customer, partner)=>`Поставщик — ${partner}. Получатель — ${customer}.\n\nБумага А3 — десять пачек по 18 BYN. Папки для образцов — двадцать штук по 1,50 BYN. Стоимость поставки — 210 BYN. Место приёмки — склад получателя.`}
]

function fail(status, message) { throw Object.assign(new Error(message), {status}) }

const maxFileBytes=2*1024*1024
const sha256=value=>createHash('sha256').update(value).digest('hex')
const singleLine=(value,max)=>typeof value==='string' && value.trim() && value.length<=max && !/[\p{Cc}]/u.test(value)

function fileInput(file){
  if(!file || typeof file!=='object' || Array.isArray(file) || Object.keys(file).some(k=>k!=='name' && k!=='contentBase64'))fail(400,'invalid_pdf')
  if(!singleLine(file.name,120) || file.name!==file.name.trim() || /[/\\\p{Cf}]/u.test(file.name) || !/^.+\.pdf$/iu.test(file.name))fail(400,'invalid_filename')
  if(typeof file.contentBase64!=='string' || !file.contentBase64)fail(400,'invalid_pdf')
  if(file.contentBase64.length>4*Math.ceil(maxFileBytes/3))fail(413,'file_too_large')
  const bytes=Buffer.from(file.contentBase64,'base64')
  if(bytes.length>maxFileBytes)fail(413,'file_too_large')
  if(bytes.toString('base64')!==file.contentBase64 ||
    !/^%PDF-(?:1\.[0-7]|2\.0)(?:\r|\n)/u.test(bytes.subarray(0,10).toString('latin1')) ||
    !/%%EOF[\x00\t\n\f\r ]*$/u.test(bytes.subarray(-1024).toString('latin1')))fail(400,'invalid_pdf')
  return {bytes,metadata:{name:file.name,size:bytes.length,contentType:'application/pdf',sha256:sha256(bytes)}}
}

function createDocument(row,body,approved,key){
  const {title,number,date,body:text}=body
  if(Object.keys(body).some(k=>!['title','number','date','body','attachment','approval'].includes(k)) ||
     !singleLine(title,160) || !singleLine(number,80) || typeof text!=='string' || text.length>10000 ||
     /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text) || (!text.trim() && !body.attachment))fail(400,'invalid_document')
  const stamp=typeof date==='string' && /^\d{4}-\d{2}-\d{2}$/u.test(date)?Date.parse(date+'T00:00:00Z'):NaN
  if(!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0,10)!==date)fail(400,'invalid_document')
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(key))fail(400,'idempotency_key_required')
  const file=Object.hasOwn(body,'attachment')?fileInput(body.attachment):null
  const hash=sha256(JSON.stringify([title,number,date,text,file?.metadata.name??null,file?.metadata.sha256??null]))
  approved('create-document:'+hash)
  const records=row.state.createdDocuments??={}
  if(records[key])return {status:200,result:records[key]}
  const id='doc-'+randomUUID()
  const all=Object.values(records)
  if(all.length>=50)fail(409,'document_limit')
  if(file && all.reduce((n,doc)=>n+(doc.attachment?.size??0),0)+file.bytes.length>2*maxFileBytes)fail(409,'document_file_quota')
  const doc={id,title,number,date,body:text,status:'pending',revision:sha256(JSON.stringify([row.id,id,hash]))}
  if(file){
    row.putDocumentFile(id,file.bytes)
    doc.attachment=file.metadata
  }
  records[key]=doc
  return {status:201,result:doc}
}

export function businessDocuments(row, method, id, action, body, approved, key, now) {
  const state = row.state
  if(method==='POST' && !id && !action)return createDocument(row,body,approved,key)
  // The snapshot saved with a signature remains authoritative when templates change.
  const documents = templates.map(({body:render,...template}, i) => {
    const saved = state.signedDocuments?.[template.id]
    if (saved) return saved
    const body = render(state.customer, state.payees[i].name)
    const revision = sha256(JSON.stringify([row.id,template.id,template.title,template.date,template.number,body]))
    return {...template,body,revision,status:'pending'}
  })
  documents.push(...Object.values(state.createdDocuments??{}))
  if (method === 'GET' && !id && !action) {
    return {status:200,result:{documents:documents.map(({id,title,number,date,status,attachment})=>({id,title,number,date,status,...(attachment?{attachment}:{})}))}}
  }
  const doc = documents.find(d=>d.id === id)
  if (!doc) fail(404,'document_missing')
  if(method==='GET' && action==='attachment'){
    if(!doc.attachment)fail(404,'document_file_missing')
    const bytes=row.getDocumentFile(id)
    if(!bytes || bytes.length!==doc.attachment.size || sha256(bytes)!==doc.attachment.sha256)fail(500,'document_file_unavailable')
    return {status:200,result:{...doc.attachment,contentBase64:Buffer.from(bytes).toString('base64')}}
  }
  if (method === 'GET' && !action) return {status:200,result:doc}
  if (method !== 'POST' || action !== 'sign') fail(404,'route_missing')
  if (body.revision !== doc.revision) fail(409,'document_revision_changed')
  approved('sign-document:'+doc.id+':'+doc.revision)
  if (doc.status === 'signed') {
    if (doc.receipt.key !== key) fail(409,'document_already_signed')
    return {status:200,result:doc}
  }
  const receipt = {id:randomUUID(),key,documentId:doc.id,revision:doc.revision,signedAt:new Date(now).toISOString(),signer:state.customer}
  const signed = {...doc,status:'signed',receipt}
  if(id.startsWith('doc-'))Object.assign(doc,signed)
  else{
    state.signedDocuments ??= {}
    state.signedDocuments[id] = signed
  }
  return {status:200,result:signed}
}
