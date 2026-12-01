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

export function businessDocuments(row, method, id, action, body, approved, key, now) {
  const state = row.state
  // The snapshot saved with a signature remains authoritative when templates change.
  const documents = templates.map(({body:render,...template}, i) => {
    const saved = state.signedDocuments?.[template.id]
    if (saved) return saved
    const body = render(state.customer, state.payees[i].name)
    const revision = createHash('sha256').update(JSON.stringify([row.id,template.id,template.title,template.date,template.number,body])).digest('hex')
    return {...template,body,revision,status:'pending'}
  })
  if (method === 'GET' && !id && !action) {
    return {status:200,result:{documents:documents.map(({id,title,number,date,status})=>({id,title,number,date,status}))}}
  }
  const doc = documents.find(d=>d.id === id)
  if (!doc) fail(404,'document_missing')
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
  state.signedDocuments ??= {}
  state.signedDocuments[id] = signed
  return {status:200,result:signed}
}
