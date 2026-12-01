import {createHash} from 'node:crypto'

const displayName=name=>name.normalize('NFKC').trim().replace(/\s+/gu,' ')
export const counterpartyKey=name=>displayName(name).toLowerCase().replace(/ё/gu,'е').replace(/[«»„“”]/gu,'"')

function target(name){
  return 'promise-payer:create:'+createHash('sha256').update(name).digest('hex')
}

export function createCounterparty(state,body,approved){
  const raw=body.name
  if(typeof raw!=='string' || Object.keys(body).some(k=>k!=='name' && k!=='approval') ||
     /[\p{Cc}\p{Cf}]/u.test(raw)){
    throw Object.assign(new Error('invalid_payer_name'),{status:400})
  }
  const name=displayName(raw)
  if(!/[\p{L}\p{N}]/u.test(name) || name.length>80){
    throw Object.assign(new Error('invalid_payer_name'),{status:400})
  }
  // Approval binds the exact input; equivalent spellings share one replay identity.
  const key=counterpartyKey(name)
  approved(target(raw),target(key))
  const records=state.counterparties??=[]
  let payer=records.find(row=>counterpartyKey(row.name)===key)
  if(!payer){payer={name};records.push(payer)}
  return {status:200,result:{payer}}
}
