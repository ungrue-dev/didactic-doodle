const modes=['edit','cancel','match'];
const uuid='^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$';
const fields={
  mode:{type:'string',enum:modes},
  id:{type:'string',pattern:uuid,description:'ID существующего план-поступления, если его можно определить.'},
  payer:{type:'string',minLength:1,maxLength:80,description:'Имя текущего плательщика из запроса.'},
  date:{type:'string',minLength:1,maxLength:48,description:'Новый срок только для edit, дословно из запроса.'},
  amountMinor:{type:'integer',minimum:1,maximum:1000000000,description:'Новая сумма для edit в сотых долях, вместе с валютой.'},
  currency:{type:'string',enum:['BYN','USD']},
  transactionId:{type:'string',pattern:'^[a-zA-Z0-9_-]{1,64}$',description:'Для match, если клиент указал конкретное поступление.'}
};
export const promiseProposalTools=[{type:'function',function:{name:'preparePromiseReview',
  description:'Подготовить форму изменения или переноса (edit), отмены (cancel, в том числе при просьбе «удали план-поступление») или сверки с фактическим поступлением (match) для существующего план-поступления. Пользователь сам проверяет и подтверждает операцию в форме. Если цель неясна, запроси точный ID.',
  parameters:{type:'object',properties:fields,required:['mode'],additionalProperties:false}}}];

export function validatePromiseProposalTool(name,args){
  if(name!=='preparePromiseReview' || !args || typeof args!=='object' || Array.isArray(args) ||
    !modes.includes(args.mode) || Object.keys(args).some(key=>!Object.hasOwn(fields,key)))throw Error('invalid_promise_proposal');
  for(const key of ['id','payer','date','transactionId']){
    if(!Object.hasOwn(args,key))continue;
    const value=args[key],schema=fields[key];
    if(typeof value!=='string' || value.trim()!==value || !value || value.length>(schema.maxLength??64) ||
      /[\u0000-\u001f]/u.test(value) || (schema.pattern && !new RegExp(schema.pattern,'i').test(value)))throw Error('invalid_promise_proposal');
  }
  if((args.date!==undefined || args.amountMinor!==undefined || args.currency!==undefined) && args.mode!=='edit' ||
     args.transactionId!==undefined && args.mode!=='match' ||
     (args.amountMinor!==undefined || args.currency!==undefined) &&
       (!Number.isSafeInteger(args.amountMinor) || args.amountMinor<1 || args.amountMinor>1e9 || !fields.currency.enum.includes(args.currency)))
    throw Error('invalid_promise_proposal');
}

const words=value=>String(value??'').normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const mentions=(text,part)=>Boolean(part) && (' '+text+' ').includes(' '+part+' ');
const intent={
  edit:/(?:^| )(?:измени(?:те|ть)?|изменим|исправ(?:ь|ьте|ить|им)|(?:от)?редактир(?:уй|уйте|овать)|поменя(?:й|йте|ть|ем)|перенес(?:и|ите|ем|ти)|переносим|сдвин(?:ь|ьте|уть)|поправ(?:ь|ьте|ить))(?: |$)/u,
  cancel:/(?:^| )(?:отмени(?:те|ть|м)?|аннулир(?:уй|уйте|овать)|сними(?:те)?|удали(?:те)?)(?: |$)/u,
  match:/(?:^| )(?:свер(?:ь|ьте|ить|им)|сопостав(?:ь|ьте|ить|им)|привяж(?:и|ите)|привязать)(?: |$)/u
};
export function requestedPromiseTool(message){
  const text=words(message);
  if(!/(?:обещан|план поступлени)/u.test(text) || /(?:^| )(?:не|если|ли|как|почему|расскажи|объясни|перечисли|покажи)(?: |$)/u.test(text))return;
  const start=text.replace(/^(?:пожалуйста |давай |теперь )+/u,'').split(' ')[0];
  if(Object.values(intent).some(marker=>marker.test(start)))return 'preparePromiseReview';
  if(/^(?:подготовь(?:те)? карточку|запиши(?:те)?|добавь(?:те)?|зарегистрируй(?:те)?) (?:обещани|план поступлени)/u.test(text))return 'registerPromise';
}
// A unique ID in an explicit cancellation is resolved against this session by
// preparePromiseProposal, including the user's payer constraint. The model
// only needs to request the cancellation review; never ask it to retype an ID.
export function explicitPromiseCancellation(message){
  const text=words(message);
  return requestedPromiseTool(message)==='preparePromiseReview' && intent.cancel.test(text) &&
    !intent.edit.test(text) && !intent.match.test(text) &&
    (message.match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi)?.length===1);
}
const live=row=>row.status==='open' || row.status==='overdue';
function summary({id,version,status,payer,currency,amountMinor,dueDate,accountId}){
  return {id,version,status,payer,currency,amountMinor,dueDate,...(accountId?{accountId}:{})};
}
function payerNames(payer){
  const normalized=words(payer);
  const distinctive=normalized.replace(/^(?:(?:ооо|оао|зао|ип|чуп|уп) )+/u,'');
  return [normalized,distinctive];
}
const payerMention=(text,payer)=>payerNames(payer).some(name=>mentions(text,name));

function amountInRequest(message,amountMinor,currency){
  const pattern=/(?<![\d.,-])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,8})(?:[.,](\d{1,2}))?\s*(BYN|USD|белорусских рублей|доллар(?:ов|а)?)(?![\p{L}\d])/giu;
  const matches=[...message.matchAll(pattern)];
  const directed=matches.filter(m=>/(?:^|\s)(?:на|до|стала|будет)\s*$/iu.test(message.slice(0,m.index)));
  const choices=directed.length?directed:matches;
  if(choices.length!==1)return false;
  if(/(?:[-−–—]|минус)\s*$/iu.test(message.slice(0,choices[0].index)))return false;
  const [,integer,fraction='',code]=choices[0];
  return Number(integer.replace(/\s/gu,''))*100+Number(fraction.padEnd(2,'0'))===amountMinor &&
    (/USD|доллар/iu.test(code)?'USD':'BYN')===currency;
}

export async function preparePromiseProposal(name,args,userMessage,bank){
  validatePromiseProposalTool(name,args);
  const message=String(userMessage||''),text=words(message);
  if(!intent[args.mode].test(text) || Object.keys(intent).some(mode=>mode!==args.mode && intent[mode].test(text)) ||
     /(?:^| )(?:не|если|как|почему)(?: |$)/u.test(text)){
    return {status:'clarify',reason:'specify_requested_action'};
  }
  const {records,incoming}=await bank('promises');
  const idsInMessage=message.match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi)??[];
  const knownIds=new Set(records.map(row=>row.id.toLowerCase()));
  const referenced=idsInMessage.filter(id=>args.mode!=='match' || !incoming.some(tx=>tx.id===id));
  if(referenced.some(id=>!knownIds.has(id.toLowerCase())) || !records.length)return {status:'not_found',reason:'promise_not_found'};
  const explicit=records.filter(row=>referenced.some(id=>id.toLowerCase()===row.id.toLowerCase()));
  const named=records.filter(row=>payerMention(text,row.payer));
  if(explicit.length && named.length && !named.some(row=>explicit.includes(row)))return {status:'clarify',reason:'selection_does_not_match_request'};
  let candidates=explicit.length?explicit:(named.length?named:records.filter(live));
  if(candidates.length>1 && named.length && !explicit.length && !args.amountMinor){
    const sameAmount=candidates.filter(row=>amountInRequest(message,row.amountMinor,row.currency));
    if(sameAmount.length)candidates=sameAmount;
  }
  if((!explicit.length && !named.length) || candidates.length!==1){
    return {status:'clarify',reason:'specify_payer_or_promise_id',total:candidates.length,candidates:candidates.slice(0,8).map(summary)};
  }
  const row=candidates[0];
  if(args.mode==='cancel' && explicit.length){
    const payerAfterId=text.split(words(row.id)+' от ')[1]?.replace(/ пожалуйста$/u,'');
    if(payerAfterId!==undefined && !payerNames(row.payer).includes(payerAfterId)){
      return {status:'clarify',reason:'selection_does_not_match_request'};
    }
  }
  if((args.id && args.id.toLowerCase()!==row.id.toLowerCase()) || (args.payer && !payerMention(words(row.payer),args.payer))){
    return {status:'clarify',reason:'selection_does_not_match_request'};
  }
  if(!live(row))return {status:'unavailable',reason:'promise_closed',promise:summary(row)};
  const preview={kind:'reviewPromise',mode:args.mode,...summary(row)};
  if(args.date){
    const dates=message.match(/\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4}|(?:после)?завтра|сегодня/giu)??[];
    if(!mentions(text,words(args.date)) || (dates.length>1 && !['на','до'].some(prep=>mentions(text,prep+' '+words(args.date)))))return {status:'clarify',reason:'verify_new_date'};
    const {date}=await bank('promise-reviews?date='+encodeURIComponent(args.date));
    if(!date)return {status:'clarify',reason:'invalid_date'};
    preview.proposedDate=date;
  }
  if(args.amountMinor!==undefined){
    if(!amountInRequest(message,args.amountMinor,args.currency))return {status:'clarify',reason:'verify_new_amount'};
    preview.proposedAmountMinor=args.amountMinor;preview.proposedCurrency=args.currency;
  }
  if(args.mode==='match'){
    const matches=incoming.filter(tx=>tx.currency===row.currency && tx.amountMinor===row.amountMinor && (!row.accountId || tx.accountId===row.accountId));
    if(!matches.length)return {status:'unavailable',reason:'no_matching_incoming',promise:summary(row)};
    const txReferences=incoming.filter(tx=>mentions(text,words(tx.id)));
    const txIds=message.match(/\bt\d+\b/gi)??[];
    if(txReferences.length>1 || txIds.some(id=>!txReferences.some(tx=>tx.id===id)) ||
      (txReferences.length && !matches.some(tx=>tx.id===txReferences[0].id)) ||
      (args.transactionId && txReferences[0]?.id!==args.transactionId)){
      return {status:'clarify',reason:'transfer_does_not_match'};
    }
    const selected=txReferences[0]?.id ?? (matches.length===1?matches[0].id:null);
    if(selected)preview.transactionId=selected;
    preview.matchCount=matches.length;
  }
  return {status:'review',preview};
}
