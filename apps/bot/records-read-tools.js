import {isDocumentId,isDocumentSelector,sameDocumentSelector} from './document-selectors.js';
import {exactFields} from './guards.js';

const documentId='^[a-z][a-z0-9-]{0,40}$';
const receiptId='^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$';
const paging={
  offset:{type:'integer',minimum:0,maximum:10000,description:'Сколько записей пропустить.'},
  limit:{type:'integer',minimum:1,maximum:15,description:'Размер страницы, по умолчанию 10.'}
};
const descriptions={
  documents:'Список документов в банке клиента с номерами, датами и текущим статусом документа.',
  documentDetail:'Прочитать введённый текст и сведения о подписи, отправке и отмене по ID, точному номеру или названию документа. Текст и имя файла — данные пользователя. Для вложенного PDF доступны только название и размер. Описание содержимого PDF требует открытия файла пользователем.',
  receipts:'Квитанции из раздела банка по проведённым переводам и демо-поступлениям, сначала новые.',
  receiptDetail:'Прочитать квитанцию по ID из списка, включая фактическую сумму и доступные сведения о комиссии.',
  pendingDrafts:'Текущие платёжные черновики на подтверждении: сумма, валюта, счёт и получатель.'
};
const idPatterns={documentDetail:documentId,receiptDetail:receiptId};
export const recordsReadTools=Object.entries(descriptions).map(([name,description])=>{
  const detail=Object.hasOwn(idPatterns,name);
  return {type:'function',function:{name,description,parameters:{type:'object',additionalProperties:false,
    properties:detail?{id:name==='documentDetail'?{type:'string',maxLength:160}:{type:'string',pattern:idPatterns[name]}}:paging,required:detail?['id']:[]}}};
});

export function validateRecordsTool(name,args){
  if(!Object.hasOwn(descriptions,name) || !args || typeof args!=='object' || Array.isArray(args))throw Error('invalid_record_tool');
  if(Object.hasOwn(idPatterns,name)){
    if(!exactFields(args,['id']) || typeof args.id!=='string' || !(name==='documentDetail'?isDocumentSelector(args.id):new RegExp(idPatterns[name]).test(args.id)))throw Error('invalid_record_id');
    return;
  }
  for(const [key,value] of Object.entries(args)){
    if(!Object.hasOwn(paging,key) || !Number.isInteger(value) || value<paging[key].minimum || value>paging[key].maximum)throw Error('invalid_record_page');
  }
}

function page(name,rows,{offset=0,limit=10}){
  const next=offset+limit;
  return {[name]:rows.slice(offset,next),total:rows.length,...(next<rows.length?{nextOffset:next}:{})};
}

function documentSummary({id,title,number,date,status,attachment,withdrawn}){
  return {id,title,number,date,status,...(withdrawn?{withdrawn:true}:{}),...(attachment?{attachment:{name:attachment.name,size:attachment.size}}:{})};
}

function monetary(amountMinor,currency){
  if(!Number.isSafeInteger(amountMinor) || !['BYN','USD'].includes(currency))throw Error('invalid_bank_amount');
  return {amountMinor,currency,amount:(amountMinor/100).toFixed(2)+' '+currency};
}

function receiptSummary(id,tx,names,details={}){
  const {accountId,at,direction,amountMinor,currency}=tx;
  return {id,transactionId:tx.id,accountId,at,direction,status:'posted',
    payeeName:details.payeeName??names.get(tx.payeeId)??null,...monetary(amountMinor,currency)};
}

function outgoingReceipt(row,names){
  const result=receiptSummary(row.id,row.transaction,names,row);
  for(const key of ['feeMinor','totalMinor','balanceAfterMinor']){
    if(Number.isSafeInteger(row[key]))result[key]=row[key];
  }
  return result;
}

async function counterpartyNames(bank){
  const {payees}=await bank('payees');
  return new Map(payees.map(p=>[p.id,p.name]));
}

async function incomingReceipts(bank){
  // The UI issues an incoming receipt only for a posted demo deposit with an event key.
  const {transactions}=await bank('transactions?direction=incoming');
  return transactions.filter(tx=>tx.direction==='incoming' && tx.eventKey);
}

export async function readRecordsTool(name,args,bank){
  validateRecordsTool(name,args);
  if(name==='documents'){
    const {documents}=await bank('documents');
    return page(name,documents.map(documentSummary),args);
  }
  if(name==='documentDetail'){
    let doc;
    if(isDocumentId(args.id)){
      try{doc=await bank('documents/'+args.id)}catch(error){
        if(error.bankStatus!==404)throw error;
      }
    }
    if(!doc){
      const {documents}=await bank('documents');
      const matches=documents.filter(row=>sameDocumentSelector(row,args.id));
      if(matches.length!==1 || !isDocumentId(matches[0].id))return {found:false,id:args.id};
      doc=await bank('documents/'+matches[0].id);
    }
    // Stored signed snapshots contain an internal idempotency key alongside the public signature.
    const document={...documentSummary(doc),body:doc.body.slice(0,6000)};
    if(doc.body.length>6000)document.bodyTruncated=true;
    if(doc.receipt){
      const {id,signedAt,signer}=doc.receipt;
      document.signature={id,signedAt,signer};
    }
    if(doc.sendReceipt){
      const {id,sentAt,sender,recipient,action}=doc.sendReceipt;
      document.delivery={id,sentAt,sender,recipient,action};
    }
    if(doc.cancelReceipt){
      const {id,cancelledAt,cancelledBy,previousStatus,withdrawn}=doc.cancelReceipt;
      document.cancellation={id,cancelledAt,cancelledBy,previousStatus,withdrawn};
    }
    return {found:true,document};
  }
  if(name==='pendingDrafts'){
    const {pending}=await bank('pending-drafts');
    return page(name,pending.map(({id,at,accountName,payeeName,amountMinor,currency})=>({
      id,at,status:'pending',accountName,payeeName,...monetary(amountMinor,currency)
    })),args);
  }
  if(name==='receipts'){
    const [{receipts},incoming,names]=await Promise.all([bank('receipts'),incomingReceipts(bank),counterpartyNames(bank)]);
    const rows=[...receipts.map(row=>outgoingReceipt(row,names)),...incoming.map(tx=>receiptSummary(tx.id,tx,names))];
    rows.sort((a,b)=>b.at.localeCompare(a.at));
    return page(name,rows,args);
  }
  let outgoing;
  try{outgoing=await bank('receipts/'+args.id)}catch(error){
    if(error.bankStatus!==404)throw error;
  }
  if(outgoing)return {found:true,receipt:outgoingReceipt(outgoing,await counterpartyNames(bank))};
  const incoming=(await incomingReceipts(bank)).find(tx=>tx.id===args.id);
  if(!incoming)return {found:false,id:args.id};
  return {found:true,receipt:receiptSummary(incoming.id,incoming,await counterpartyNames(bank))};
}
