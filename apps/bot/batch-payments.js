// The model nominates individual transfers. All monetary evidence comes from the
// user's original message; model quotations cannot introduce or reorder terms.
export function batchTool(proposal) {
  const properties = {...proposal,amountMinor:{...proposal.amountMinor,description:'Сумма в сотых долях валюты. Используй проверенное amountMinor из банковского контекста, если оно есть.'}, quote:{type:'string',minLength:1,maxLength:1200,
    description:'Дословная цитата строки или суммы этого платежа. Копируй quote из requestedRows, если она есть. Общий получатель и счёт могут быть указаны один раз.'}};
  return {type:'function',function:{name:'proposeBatch',
    description:'Подготовить от двух до восьми отдельных черновиков по одному поручению. У каждого собственный получатель, сумма, счёт, валюта и ручное подтверждение.',
    parameters:{type:'object',additionalProperties:false,required:['items'],properties:{
      items:{type:'array',minItems:2,maxItems:8,items:{type:'object',properties,required:['quote'],additionalProperties:false}}
    }}
  }};
}

const directive=/^(?:(?:пожалуйста|давай)\s+)*(?:подготов(?:ь|ьте)|созда(?:й|йте)|сдела(?:й|йте)|переведи(?:те)?|отправ(?:ь|ьте)|оплати(?:те)?)\s+/iu;
const quantities={два:2,две:2,три:3,четыре:4,пять:5,шесть:6,семь:7,восемь:8,девять:9,десять:10};
const countPattern=/(?<![\p{L}\d])(\d{1,2}|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять)\s+(?:(?:отдельных|учебных|одинаковых)\s+)*(?:плат[её]ж[а-я]*|перевод[а-я]*|черновик[а-я]*)(?!\p{L})/iu;
export function batchCount(text){
  const count=countPattern.exec(text);
  return count?(quantities[count[1].toLowerCase()]??Number(count[1])):text.trim().split(/\s*[;\n]\s*/u).length;
}

function countDirective(text){
  const input=text.trim(), count=countPattern.exec(input);
  return count && (directive.test(input) || count.index===0 && !input.includes('?'));
}

export function explicitBatchRequest(text){
  // A pre-existing mixed-currency form names each source separately. It
  // already has a verified multi-proposal route and no shared currency or source.
  if(/^[^:\n]+\sполучателю\s+[^:\n]+:/iu.test(text) && /\bBYN\b/iu.test(text) && /\bUSD\b/iu.test(text))return false;
  const rows=text.trim().split(/\s*[;\n]\s*/u);
  return rows.length>=2 && rows.every(row=>directive.test(row)) ||
    Boolean(countDirective(text)) && batchCount(text)>=2;
}

const accountForms = {main:/основн|\bmain\b/iu,reserve:/резервн|\breserve\b/iu,
  usd:/валютн|долларов[а-я]*\s+сч[её]т|(?:со? сч[её]та|из)\s+usd\b/iu,archive:/архивн|\barchive\b/iu};
const sharedAmount = /(?:^|\s)по\s+(\d+(?:[.,]\d{1,2})?\s*(?:USD|BYN|доллар(?:ов|а)?|рублей|рубля|рубль))(?=\s|[,;:.]|$)/iu;
const normalize = s => s.toLowerCase().replace(/ё/g,'е').trim();
const separators = /[\s\p{P}]+/gu;

// A single recipient can govern a numbered list of amounts. Parse only a closed
// vocabulary: unconsumed words, numbers, conflicting sources or negations never
// become shared authority. Offsets always refer to the unchanged user message.
function commonOrder(text,accounts,payees,groundedRecipient,explicitAmountMinor){
  const count=countPattern.exec(text);
  if(!count || !countDirective(text) || /(?:^|\s)(?:не|или|либо|вместо|кроме|минус|около|примерно)(?=\s|$)/iu.test(text))return;
  const n=quantities[count[1].toLowerCase()]??Number(count[1]);
  if(n<2 || n>8)return;
  let remainder=text;
  function mask(start,length){remainder=remainder.slice(0,start)+' '.repeat(length)+remainder.slice(start+length)}
  mask(count.index,count[0].length);
  // Match a directory name before reading numbers: «Демо-217» contains no monetary evidence.
  const escaped=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const recipientSpans=[];
  const names=payees.flatMap(payee=>{
    const inflected=payee.name.replace(/^Мастерская /u,'Мастерской ').replace(/^Типография /u,'Типографии ').replace(/^Студия /u,'Студии ');
    const brand=/«([^»]+)»/u.exec(payee.name)?.[1];
    return [...new Set([payee.name,inflected,payee.id,brand].filter(Boolean))].map(alias=>({alias,payee}));
  }).sort((a,b)=>b.alias.length-a.alias.length);
  for(const {alias,payee} of names){
    const pattern=new RegExp('(?<![\\p{L}\\d-])'+escaped(alias)+'(?![\\p{L}\\d-])','giu');
    for(const found of [...remainder.matchAll(pattern)]){
      if(groundedRecipient('получателю '+found[0],payees)!==payee.id)return;
      recipientSpans.push({id:payee.id,start:found.index,end:found.index+found[0].length});mask(found.index,found[0].length);
    }
  }
  if(new Set(recipientSpans.map(p=>p.id)).size>1)return;
  const payee=payees.find(p=>p.id===recipientSpans[0]?.id);
  const sourcePattern=/(?<!\p{L})(?:с|со|из)\s+(?:сч[её]та\s+)?(?:основного|основы|резервного|валютного|архивного|main|reserve|usd)(?:\s+сч[её]та)?(?!\p{L})/giu;
  const sources=[...remainder.matchAll(sourcePattern)];
  const bareSource=/\n\s*(основного|резервного|валютного|main|reserve)(?:\s+сч[её]та)?[.!]?\s*$/iu.exec(remainder);
  if(bareSource)sources.push(bareSource);
  const specified=accounts.filter(a=>sources.some(m=>accountForms[a.id]?.test(m[0]) || (a.id==='main' && /основы/iu.test(m[0])) || (a.id==='usd' && /\busd\b/iu.test(m[0]))));
  if(specified.length>1)return;
  for(const source of sources)mask(source.index,source[0].length);
  // A dash immediately after an ordinal introduces its amount; a signed amount is never accepted.
  const ordinalMarks=[...remainder.matchAll(/(?<!\p{L})(первый|второй|третий|четв[её]ртый|пятый|шестой|седьмой|восьмой)(?:\s+(?:плат[её]ж|перевод))?\s*(?:[—–]\s+|:\s*)?/giu)];
  if(ordinalMarks.length && (ordinalMarks.length!==n || ordinalMarks.some((m,i)=>normalize(m[1])!==ordinalNames[i])))return;
  for(const m of ordinalMarks)mask(m.index,m[0].length);
  // An amount may inherit a trailing unit in “200 и 400 BYN”. Without an
  // explicit currency in the request, use only an explicitly named open account.
  const currencyReply=/\n\s*(?:в\s+)?(USD|BYN|рублях|долларах)[.!]?\s*$/iu.exec(remainder);
  if(currencyReply)mask(currencyReply.index,currencyReply[0].length);
  const numbers=[...remainder.matchAll(/(?<![\p{L}\d.,+−-])(\d{1,3}(?:[   ]\d{3})+|\d+)(?:[.,](\d{1,2}))?(?:\s*(BYN|USD|рублей|рубля|рубль|доллар(?:ов|а)?))?(?![\p{L}\d]|[.,]\d)/giu)];
  const repeated=numbers.length===1 && /(?:^|\s)по\s*$/iu.test(remainder.slice(0,numbers[0].index));
  if(!numbers.length && !payee || numbers.length && !repeated && numbers.length!==n)return;
  if(numbers.length>1){
    const first=numbers[0].index,last=numbers.at(-1).index;
    const between=at=>at>first && at<last;
    if(recipientSpans.length===1 && between(recipientSpans[0].start) || sources.length===1 && between(sources[0].index))return;
  }
  for(const m of numbers)mask(m.index,m[0].length);
  // With explicit ordinal clauses, a name appearing only in one individual
  // clause is local. A shared recipient must precede the list or be explicit for all.
  if(ordinalMarks.length && recipientSpans.length===1 && recipientSpans[0].start>ordinalMarks[0].index &&
    !/(?:оба|обоих|каждый|все|всех)\s+(?:плат[её]жа?\s+)?(?:получателю|для)/iu.test(text))return;
  const glue=remainder.toLowerCase().replace(/ё/gu,'е').replace(/(?:^|\s)без\s+отправки(?=\s|[.!]|$)/gu,' ').replace(/[«»,;:.!?()]/gu,' ').trim();
  const allowed=/^(?:подготовь(?:те)?|создай(?:те)?|сделай(?:те)?|переведи(?:те)?|отправь(?:те)?|оплати(?:те)?|пожалуйста|давай|и|а|затем|также|отдельно|на|по|сумму|суммы|суммой|суммами|каждый|каждая|каждому|оба|обе|обоих|все|всех|для|в|одному|одного|тому|же|получателю|получателя|получатель|платеж[аи]?|перевод[аы]?|черновик[аи]?)$/u;
  if(glue && !glue.split(/\s+/u).every(word=>allowed.test(word)))return;
  const units=new Set(numbers.map(m=>m[3]).filter(Boolean).map(unit=>/^(?:usd|доллар)/iu.test(unit)?'USD':'BYN'));
  if(currencyReply)units.add(/^(?:usd|доллар)/iu.test(currencyReply[1])?'USD':'BYN');
  if(units.size>1)return;
  const currency=[...units][0]??specified[0]?.currency;
  const eligible=specified.length?specified:accounts.filter(a=>a.status==='open' && a.currency===currency);
  const account=eligible.length===1 && eligible[0].currency===currency && eligible[0].status==='open'?eligible[0]:undefined;
  if(!numbers.length){
    // The verified recipient is the only row evidence until the user supplies
    // amounts. Each placeholder is read-only and carries the original span.
    const {start,end}=recipientSpans[0];
    const row={quote:text.slice(start,end),start,payeeId:payee.id,accountId:account?.id,currency};
    return {rows:Array.from({length:n},()=>({...row})),recipientSpans,missingAmounts:true};
  }
  const amounts=repeated?Array(n).fill(numbers[0]):numbers;
  const rows=amounts.map(m=>({quote:text.slice(m.index,m.index+m[0].length),start:m.index,payeeId:payee?.id,accountId:account?.id,currency,
    amountMinor:currency?explicitAmountMinor(m[1]+(m[2]?'.'+m[2]:'')+' '+currency,currency,payee||{name:''}):undefined}));
  return {rows,recipientSpans,repeated};
}

const ordinalNames=['первый','второй','третий','четвертый','пятый','шестой','седьмой','восьмой'];
const ordinalWord=ordinalNames.join('|').replace('четвертый','четв[её]ртый');
const numberedMarker=new RegExp('(?<![\\p{L}\\d])('+ordinalWord+')(?:\\s+(?:плат[её]ж|перевод))?\\s*[:—–]\\s*','giu');
const ordinalAnswer=new RegExp('^('+ordinalWord+')(?:\\s+(?:плат[её]ж|перевод))?\\s*(?:[:—–]\\s*|\\s+)(.+)$','iu');
const ordinalGenitives=['первого','второго','третьего','четвертого','пятого','шестого','седьмого','восьмого'];

export function numberedAmountReply(saved,message){
  if(!saved?.numbered)return;
  const text=message.trim(),specified=ordinalAnswer.exec(text);
  if(specified)return {index:ordinalNames.indexOf(normalize(specified[1])),text:specified[2].trim().replace(/\s+/gu,' ')};
  if(/^[+−-]?\d/u.test(text))return {index:saved.item-1,text:text.replace(/\s+/gu,' ')};
}

// An ordinal is a row address only inside an explicit, ordered batch. Re-read all
// directory entries on each turn. The checkpoint stores the user's words, never model arguments.
export function numberedPaymentPlan(text,accounts,payees,readFields,saved,answer){
  const marks=[...text.matchAll(numberedMarker)],count=batchCount(text);
  if(marks.length<2 || marks.length>8 || marks.length!==count)return;
  const heading=text.slice(0,marks[0].index).trim().replace(directive,'').replace(/[.:\s]+$/u,'');
  if(!countDirective(text) || countPattern.exec(heading)?.[0]!==heading)return;
  const replies={...saved?.replies},spans=[],rows=[];
  for(const [index,mark] of marks.entries()){
    if(normalize(mark[1])!==ordinalNames[index])return;
    const start=mark.index+mark[0].length;
    const quote=text.slice(start,marks[index+1]?.index??text.length).trimEnd().replace(/[.;]+$/u,'').trimEnd();
    const deferred=/[;,]\s*сумму(?:\s+(\p{L}+))?\s+(?:уточню|укажу|сообщу)(?:\s+позже)?$/iu.exec(quote);
    if(deferred?.[1] && normalize(deferred[1])!==ordinalGenitives[index])return;
    const terms=readFields(deferred?quote.slice(0,deferred.index):quote,accounts,payees);
    if(!terms?.payeeId || !terms.accountId || !terms.currency || terms.amountUnspecified ||
       !accounts.some(a=>a.id===terms.accountId && a.currency===terms.currency && a.status==='open') ||
       deferred && terms.amountMinor!==undefined)return;
    const selected=terms.amountMinor===undefined && !replies[index] && answer?.index===index;
    const correction=selected?answer.text:replies[index];
    if(correction){
      const amount=readFields(correction,accounts,[]);
      if(amount?.amountMinor && Object.keys(amount).every(k=>k==='amountMinor'||k==='currency') &&
         (!amount.currency || amount.currency===terms.currency)){
        terms.amountMinor=amount.amountMinor;replies[index]=correction;
      }
    }
    spans.push([start,quote.length]);rows.push({quote,...terms});
  }
  const missing=rows.findIndex(row=>row.amountMinor===undefined);
  return {rows,...(missing<0?{}:{checkpoint:{numbered:true,text,spans,item:missing+1,replies}})};
}

export function batchRows(text,accounts,payees,groundedRecipient,explicitAmountMinor){
  // Exact original segments and verified candidates keep long directory names and
  // currency scale consistent when a model constructs the structured proposal.
  const common=commonOrder(text,accounts,payees,groundedRecipient,explicitAmountMinor);
  if(common)return common.rows.map(({start,...row})=>row);
  let header='',segments=text.trim().split(/\s*[;\n]\s*/u);
  const addressed=/^([^:\n]+):\s*((?:получателю|для)\s+[\s\S]+)$/iu.exec(text.trim());
  if(addressed && countPattern.test(addressed[1])){
    // Split only at the start of another addressed clause; names can contain «и».
    const clauses=addressed[2].split(/(?:[;\n]\s*|,?\s+и\s+)(?=(?:получателю|для)\s)/iu);
    if(clauses.length===batchCount(addressed[1])){
      header=addressed[1];
      segments=clauses;
    }
  }
  return segments.map(quote=>{
    const payeeId=groundedRecipient(quote,payees);
    const payee=payees.find(p=>p.id===payeeId);
    const source=accounts.filter(a=>accountForms[a.id]?.test(quote)||accountForms[a.id]?.test(header));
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
    if(matches.length===1)return directive.test(matches[0].quote) && !countPattern.test(matches[0].quote)?{...item,quote:matches[0].quote}:item;
    const compatible=matches.filter(row=>['payeeId','amountMinor','currency','accountId'].every(k=>row[k]!==undefined && row[k]===item[k]));
    const full=new Set(compatible.map(row=>row.quote));
    return full.size===1?{...item,quote:compatible[0].quote}:item;
  });
}

function positionsOf(text,quote){
  if(!quote)return [];
  const starts=[];
  for(let at=text.indexOf(quote);at>=0;at=text.indexOf(quote,at+quote.length))starts.push(at);
  return starts;
}
function verifyCommon(message,items,plan,accounts,payees){
  const {rows,recipientSpans}=plan;
  const fail=(validation,i=0)=>({validation,item:i+1,draftCreated:false});
  if(items.length!==rows.length)return fail('batch_count_mismatch');
  const spans=rows.map(r=>[r.start,r.quote.length]);
  if(plan.missingAmounts)return {...fail('amount_or_currency_needs_clarification'),commonEvidence:{text:message,spans,item:1,field:'amountMinor'}};
  // A missing shared term can be supplied by a short reply applicable to the entire order.
  for(const [field,validation] of [['payeeId','recipient_needs_clarification'],['currency','amount_or_currency_needs_clarification'],
    ['accountId','source_account_needs_clarification'],['amountMinor','amount_or_currency_needs_clarification']]){
    if(rows.some(row=>row[field]===undefined))return {...fail(validation),commonEvidence:{text:message,spans,item:1,field}};
  }
  const remaining=items.map(({quote,...terms})=>({terms,quote,starts:positionsOf(message,quote)}));
  const result=[];
  for(const [i,row] of rows.entries()){
    const grounded=remaining.filter(item=>item.starts.some(start=>{
      const end=start+item.quote.length;
      return start<=row.start && end>=row.start+row.quote.length ||
        (start===row.start && item.quote===row.quote.match(/^[\d.,   ]+/u)?.[0].trim()) ||
        recipientSpans.some(p=>start===p.start && end===p.end);
    }));
    if(!grounded.length)return fail('quote_not_unique',i);
    const chosen=grounded.find(item=>Object.entries(item.terms).every(([key,value])=>row[key]===value));
    if(!chosen){
      const target=grounded.filter(item=>item.terms.payeeId===row.payeeId);
      if(!target.length)return fail('recipient_needs_clarification',i);
      if(!target.some(item=>item.terms.amountMinor===row.amountMinor && item.terms.currency===row.currency))return fail('amount_or_currency_needs_clarification',i);
      return fail('source_account_needs_clarification',i);
    }
    remaining.splice(remaining.indexOf(chosen),1);
    const {accountId,payeeId,currency,amountMinor}=row;
    result.push({args:{accountId,payeeId,currency,amountMinor},account:accounts.find(a=>a.id===accountId),payee:payees.find(p=>p.id===payeeId)});
  }
  return {rows:result};
}

export function verifyBatch(message, items, accounts, payees, groundedRecipient, explicitAmountMinor, sharedContinuation=false) {
  const invalid = (validation, item) => ({validation,...(item===undefined?{}:{item:item+1}),draftCreated:false});
  if(message.includes('?'))return invalid('unaccounted_batch_text');
  const signed=message.replace(/(?:^|\s)без\s+отправки(?!\p{L})/giu,' ').replace(/(?:первый|второй|третий|четв[её]ртый|пятый|шестой|седьмой|восьмой)(?:\s+(?:плат[её]ж|перевод))?\s+[—–]\s+(?=\d)/giu,' ');
  if(/(?:^|[\s:;,(\d])[-−—–+]\s*\d|(?<![\p{L}\d])(?:не|вместо|кроме|минус|плюс|либо|или|без|отмени|отменить)(?![\p{L}\d])/iu.test(signed))
    return invalid('unaccounted_batch_text');
  // Locate the exact non-overlapping text for each row, independently of tool order.
  const common=commonOrder(message,accounts,payees,groundedRecipient,explicitAmountMinor);
  if(common)return verifyCommon(message,items,common,accounts,payees);
  // A follow-up may fill shared slots, but cannot reassign individual rows
  // or switch recipients by reinterpreting earlier turns as different payments.
  if(sharedContinuation)return invalid('unaccounted_batch_text');
  const uses=new Map(),positions=[];
  for(const [index,{quote,...terms}] of items.entries()){
    const starts=positionsOf(message,quote),used=uses.get(quote)||0;
    if(!starts.length || starts.length>1 && starts.length!==items.filter(item=>item.quote===quote).length || used>=starts.length)
      return invalid('quote_not_unique',index);
    positions.push({quote,terms,start:starts[used]});uses.set(quote,used+1);
  }
  positions.sort((a,b)=>a.start-b.start);
  const external=[];
  let end=0;
  for(const p of positions){
    if(p.start<end)return invalid('overlapping_quotes',positions.indexOf(p));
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
  const headerWord=/^(?:[2-8]|два|две|три|четыре|пять|шесть|семь|восемь|подготов[а-я]*|созда[а-я]*|сдела[а-я]*|оплат[а-я]*|переведи[а-я]*|отправ[а-я]*|нуж[а-я]*|пожалуйста|по|учебн[а-я]*|отдельн[а-я]*|платеж[а-я]*|перевод[а-я]*|черновик[а-я]*|кажд[а-я]*|оба|обе|обоим|двум|получател[а-я]*|с|со|из|на|для|счет[а-я]*|основн[а-я]*|резервн[а-я]*|валютн[а-я]*|main|reserve|usd|и|без|отправки)$/u;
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

export function commonBatchReply(saved,text){
  if(!saved?.field || text.length>140)return false;
  const reply=normalize(text).replace(/[.!]$/u,'');
  if(saved.field==='amountMinor')return /^(?:(?:на|по)\s+)?\d|^первый\s/u.test(reply);
  if(saved.field==='accountId')return /^(?:(?:оба|обе|все) )?(?:(?:с|со|из) )?(?:счета )?(?:основного|основы|резервного|валютного|main|reserve|usd)(?: счета)?$/u.test(reply);
  if(saved.field==='currency')return /^(?:в )?(?:byn|usd|рублях|долларах)$/u.test(reply) || /^(?:с|со|из) (?:счета )?(?:основного|резервного|валютного)(?: счета)?$/u.test(reply);
  if(saved.field==='payeeId')return !/[;:\n]/u.test(reply) && !/(?:^| )(?:не|вместо|платеж|перевод|подготовь|отправь|переведи)(?: |$)/u.test(reply);
  return false;
}
