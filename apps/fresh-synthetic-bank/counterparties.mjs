import {createHash} from 'node:crypto'

const displayName=name=>name.normalize('NFKC').trim().replace(/\s+/gu,' ')
export const counterpartyKey=name=>displayName(name).toLowerCase().replace(/ё/gu,'е').replace(/[«»„“”]/gu,'"')

// Only explicit identifiers supplied to this session can be associated with a name.
export function payerIdentity(raw){
  if(typeof raw!=='string' || /[\p{Cc}\p{Cf}]/u.test(raw))return null
  const name=displayName(raw.replace(/^(\s*унп\s*)№/iu,'$1'))
  if(name.length>80 || !/[\p{L}\p{N}]/u.test(name))return null
  const match=/^(?:унп[\s:#№-]*)?(\d{9}|[A-Z]{2}\d{7})$/iu.exec(name)
  if(match){
    const unp=match[1].toUpperCase()
    return {name:'УНП '+unp,unp}
  }
  if(/^унп(?:$|[\s:#№-])/iu.test(name) || /^[\d\s-]+$/u.test(name))return null
  return {name}
}

function findIdentity(records,identity){
  const key=counterpartyKey(identity.name)
  return records.find(row=>
    counterpartyKey(row.name)===key || (identity.unp && (row.unp||payerIdentity(row.name)?.unp)===identity.unp))
}

function publicIdentity(row){
  const result=payerIdentity(row.name)??{name:row.name}
  if(row.unp)result.unp=row.unp
  return result
}

export function resolvePayer(state,identity){
  const saved=findIdentity(state.counterparties||[],identity)
  return saved?publicIdentity(saved):identity
}

function target(value,asPayee){
  const prefix=asPayee?'payment-payee:create:':'promise-payer:create:'
  return prefix+createHash('sha256').update(value).digest('hex')
}

export function createCounterparty(state,body,approved){
  const raw=body.name
  const identity=payerIdentity(raw),asPayee=body.purpose==='payee'
  if(!identity || (Object.hasOwn(body,'purpose') && !asPayee) ||
    Object.keys(body).some(k=>!['name','purpose','approval'].includes(k)))throw Object.assign(new Error('invalid_payer_name'),{status:400})

  const saved=findIdentity(state.counterparties||[],identity)
  const knownPayer=saved?publicIdentity(saved):identity
  let payee=asPayee?findIdentity(state.payees,knownPayer):undefined
  const payer=!saved && payee?publicIdentity(payee):knownPayer
  const replayIdentity=asPayee?payer:identity
  approved(target(raw,asPayee),target(replayIdentity.unp||counterpartyKey(replayIdentity.name),asPayee))

  if(!saved){
    const records=state.counterparties??=[]
    records.push(payer)
  }
  if(!asPayee)return {status:200,result:{payer}}
  if(!payee){
    const ids=new Set(state.payees.map(row=>row.id))
    let index=state.payees.length
    while(ids.has('p'+index))index++
    payee={id:'p'+index,...payer}
    state.payees.push(payee)
  }
  return {status:200,result:{payer,payee}}
}
