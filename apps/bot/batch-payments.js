// The model nominates individual transfers. All monetary evidence comes from the
// user's original message; model quotations cannot introduce or reorder terms.
export function batchTool(proposal) {
  const properties = {...proposal,amountMinor:{...proposal.amountMinor,description:'Сумма в сотых долях валюты. Используй проверенное amountMinor из банковского контекста, если оно есть.'}, quote:{type:'string',minLength:1,maxLength:1200,
    description:'Дословный фрагмент сообщения для этого платежа, включая его получателя и все индивидуальные условия.'}};
  return {type:'function',function:{name:'proposeBatch',
    description:'Подготовить от двух до восьми отдельных черновиков по одному поручению. У каждого собственный получатель, сумма, счёт, валюта и ручное подтверждение.',
    parameters:{type:'object',additionalProperties:false,required:['items'],properties:{
      items:{type:'array',minItems:2,maxItems:8,items:{type:'object',properties,required:['quote'],additionalProperties:false}}
    }}
  }};
}

// Two independent imperatives separated by a statement boundary are a clear
// batch, even when the ordinary single-payment collection is already active.
export function explicitBatchRequest(text){
  const pay=/^(?:подготов(?:ь|ьте)|созда(?:й|йте)|переведи(?:те)?|отправ(?:ь|ьте)|оплати(?:те)?)\s+/iu;
  const rows=text.trim().split(/\s*[;\n]\s*/u);
  return rows.length>=2 && rows.every(row=>pay.test(row));
}

const accountForms = {main:/основн|\bmain\b/iu,reserve:/резервн|\breserve\b/iu,
  usd:/валютн|долларов[а-я]*\s+сч[её]т|(?:со? сч[её]та|из)\s+usd\b/iu,archive:/архивн|\barchive\b/iu};
const sharedAmount = /(?:^|\s)по\s+(\d+(?:[.,]\d{1,2})?\s*(?:USD|BYN|доллар(?:ов|а)?|рублей|рубля|рубль))(?=\s|[,;:.]|$)/iu;
const normalize = s => s.toLowerCase().replace(/ё/g,'е').trim();
const separators = /[\s\p{P}]+/gu;

export function batchRows(text,accounts,payees,groundedRecipient,explicitAmountMinor){
  // Exact original segments and verified candidates keep long directory names and
  // currency scale consistent when a model constructs the structured proposal.
  return text.trim().split(/\s*[;\n]\s*/u).map(quote=>{
    const payeeId=groundedRecipient(quote,payees);
    const payee=payees.find(p=>p.id===payeeId);
    const source=accounts.filter(a=>accountForms[a.id]?.test(quote));
    const account=source.length===1 && source[0].status==='open'?source[0]:undefined;
    const currency=account?.currency;
    const amountMinor=payee && currency?explicitAmountMinor(quote,currency,payee):undefined;
    return {quote,payeeId,accountId:account?.id,currency,amountMinor};
  });
}

export function completeRowQuotes(items,rows){
  return items.map(item=>{
    const quote=normalize(item.quote);
    const matches=rows.filter(row=>normalize(row.quote).includes(quote));
    return matches.length===1?{...item,quote:matches[0].quote}:item;
  });
}

export function verifyBatch(message, items, accounts, payees, groundedRecipient, explicitAmountMinor) {
  const invalid = (validation, item) => ({validation,...(item===undefined?{}:{item:item+1}),draftCreated:false});
  // Locate the exact non-overlapping text for each row, independently of tool order.
  const positions = items.map(({quote,...terms})=>({quote,terms,start:message.indexOf(quote)}));
  if(positions.some(p=>p.start<0 || message.indexOf(p.quote,p.start+1)!==-1))return invalid('quote_not_unique');
  positions.sort((a,b)=>a.start-b.start);
  const external=[];
  let end=0;
  for(const p of positions){
    if(p.start<end)return invalid('overlapping_quotes');
    external.push(message.slice(end,p.start));end=p.start+p.quote.length;
  }
  external.push(message.slice(end));
  // Only header/footer text can supply conditions to every item. The gaps
  // between quoted rows must be delimiters; hidden rows must not be dropped.
  if(external.slice(1,-1).some(gap=>! /^(?:[\s;,.:\-—–]+|(?:и|а|также|затем)\s+)*$/iu.test(gap)))return invalid('unaccounted_batch_text');
  const shared=[external[0],external.at(-1)].join(' ');
  const globalAmount=sharedAmount.exec(shared)?.[1];
  const commonRecipient=/(?:^|\s)(?:получателю|для)\s+([^:;]+?)\s*:\s*$/iu.exec(external[0]);
  const sharedPayee=commonRecipient && groundedRecipient('получателю '+commonRecipient[1],payees);
  if(commonRecipient && !sharedPayee)return invalid('shared_recipient_needs_clarification');
  const sharedAccounts=accounts.filter(a=>accountForms[a.id]?.test(shared));
  let header=normalize((sharedPayee?shared.replace(commonRecipient[0],' '):shared).replace(sharedAmount,' '));
  const count=/(?:^|\s)([2-8]|два|две|три|четыре|пять|шесть|семь|восемь)\s+(?:(?:отдельных|учебных)\s+)*(?:платеж|перевод|черновик)/iu.exec(normalize(message));
  const ordinals={два:2,две:2,три:3,четыре:4,пять:5,шесть:6,семь:7,восемь:8};
  if(count && (ordinals[count[1]]||Number(count[1]))!==items.length)return invalid('batch_count_mismatch');
  // The unquoted header can describe the request and a common source, but may
  // not contain another amount, recipient, exception or instruction.
  header=header.replace(separators,' ').trim();
  const headerWord=/^(?:[2-8]|два|две|три|четыре|пять|шесть|семь|восемь|подготов[а-я]*|созда[а-я]*|сдела[а-я]*|оплат[а-я]*|переведи[а-я]*|отправ[а-я]*|нуж[а-я]*|пожалуйста|по|учебн[а-я]*|отдельн[а-я]*|платеж[а-я]*|перевод[а-я]*|черновик[а-я]*|кажд[а-я]*|обоим|двум|получател[а-я]*|с|со|из|на|для|счет[а-я]*|основн[а-я]*|резервн[а-я]*|валютн[а-я]*|main|reserve|usd|и|без|отправки)$/u;
  if(header && !header.split(' ').every(word=>headerWord.test(word)))return invalid('unaccounted_batch_text');
  const rows=[];
  for(const [i,{quote,terms}] of positions.entries()){
    const cleaned=quote.replace(/\s+[—–]\s+/gu,' ').trim();
    const payee=payees.find(p=>p.id===terms.payeeId);
    const grounded=[groundedRecipient(cleaned,payees),groundedRecipient('получателю '+cleaned,payees)];
    // Inherit one common recipient only for a row made entirely of money and a source.
    const amountAndSource=/^(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:USD|BYN|доллар(?:ов|а)?|рублей|рубля|рубль)(?:\s+(?:с|со)\s+(?:сч[её]та\s+)?(?:основного|резервного|валютного|main|reserve|usd)(?:\s+сч[её]та)?)?[.!]?$/iu;
    if(sharedPayee && amountAndSource.test(cleaned))grounded.push(sharedPayee);
    if(!payee || (sharedPayee && sharedPayee!==payee.id) || !grounded.includes(payee.id))
      return invalid('recipient_needs_clarification',i);
    const evidenceText=globalAmount?cleaned+' '+globalAmount:cleaned;
    const minor=explicitAmountMinor(evidenceText,terms.currency,payee);
    if(!Number.isSafeInteger(minor) || minor!==terms.amountMinor)return invalid('amount_or_currency_needs_clarification',i);
    const specified=accounts.filter(a=>accountForms[a.id]?.test(quote)||sharedAccounts.includes(a));
    const eligible=specified.length?specified:accounts.filter(a=>a.status==='open'&&a.currency===terms.currency);
    if(eligible.length!==1 || eligible[0].id!==terms.accountId || eligible[0].currency!==terms.currency || eligible[0].status!=='open')
      return invalid('source_account_needs_clarification',i);
    const account=eligible[0];
    rows.push({args:terms,account,payee});
  }
  return {rows};
}

// Preserve only source text and offsets. The client and the model cannot replace
// other rows while supplying a missing field in a subsequent turn.
export function clarificationEvidence(text,items,failure){
  if(!failure.item || !failure.validation.endsWith('_needs_clarification') || text.length>1200)return;
  const spans=items.map(({quote})=>[text.indexOf(quote),quote.length]).sort((a,b)=>a[0]-b[0]);
  return {text,spans,item:failure.item};
}

export function completeBatchEvidence(current,items,saved,isSlotReply){
  if(items.every(({quote})=>current.includes(quote)))return {text:current,items};
  if(!saved || !isSlotReply || !current.trim())return {text:current,items};
  const originals=saved.spans.map(([start,length])=>saved.text.slice(start,start+length));
  const index=saved.item-1;
  const old=originals[index], answer=current.trim();
  const joined=old+' '+answer;
  const quotes=items.map(({quote})=>quote);
  if(quotes.length!==originals.length || !originals.every((quote,i)=>i===index ?
      [old,answer,joined].some(value=>quotes.includes(value)):quotes.includes(quote)))return {text:current,items};
  const [start,length]=saved.spans[index];
  const text=saved.text.slice(0,start)+joined+saved.text.slice(start+length);
  return {text,items:items.map(item=>[old,answer,joined].includes(item.quote)?{...item,quote:joined}:item),continued:true};
}
