import {isDocumentSelector,sameDocumentSelector,requestedDocumentNumbers} from './document-selectors.js';
import {readRecordsTool,isReceiptId} from './records-read-tools.js';

const kinds=['document','receipt','draft','incoming','cashflow'];
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const docId=/^[a-z][a-z0-9-]{0,40}$/;
const props={
  kind:{type:'string',enum:kinds},
  id:{type:'string',maxLength:160,description:'ID банковской записи. Для документа также подходит точный номер или название из запроса. При неоднозначности опусти поле.'},
  date:{type:'string',description:'Для графика: дата ISO, today, tomorrow или monthEnd.'},
  currency:{type:'string',enum:['BYN','USD']},
  accountId:{type:'string',pattern:'^[a-z][a-z0-9_-]{0,40}$',description:'Для графика: ID конкретного открытого счёта, названного пользователем.'}
};
export const destinationProposalTools=[{type:'function',function:{name:'reviewDestination',
  description:'По явной просьбе пользователя предложить открыть документ для просмотра/подписи, квитанцию, активный платёжный черновик, диалог учебного поступления или точку месячного графика. Только проверка и ссылка на штатный экран; переход и все решения делает человек. При отказе объясни причину по-русски без служебных кодов. При нескольких вариантах предложи открыть конкретный по названию или ID.',
  parameters:{type:'object',properties:props,required:['kind'],additionalProperties:false}}}];

export function validateDestinationTool(name,args){
  if(name!=='reviewDestination' || !args || typeof args!=='object' || Array.isArray(args) ||
      !kinds.includes(args.kind) || Object.keys(args).some(k=>!Object.hasOwn(props,k)))throw Error('invalid_destination');
  const {kind,id,date,currency,accountId}=args;
  if(id!==undefined && (typeof id!=='string' || (kind==='document'?!isDocumentSelector(id):kind==='receipt'?!isReceiptId(id):kind!=='draft'||!uuid.test(id))))throw Error('invalid_destination_id');
  if((date!==undefined || currency!==undefined || accountId!==undefined) && kind!=='cashflow')throw Error('invalid_chart_fields');
  if(accountId!==undefined && (typeof accountId!=='string' || !/^[a-z][a-z0-9_-]{0,40}$/u.test(accountId)))throw Error('invalid_chart_account');
  if(currency!==undefined && !props.currency.enum.includes(currency))throw Error('invalid_currency');
  if(date!==undefined && (typeof date!=='string' || !/^(?:\d{4}-\d{2}-\d{2}|today|tomorrow|monthEnd)$/.test(date)))throw Error('invalid_date');
}
const normalize=s=>s.toLowerCase().replace(/ё/gu,'е').replace(/[^\p{L}\p{N}-]+/gu,' ').trim();
const tokens=s=>' '+normalize(s)+' ';
const direct=/^(?:(?:пожалуйста|давай|теперь|тогда|можешь|можете|да)\s+)*(?:дай(?:те)?|откро(?:й|йте)|покажи(?:те)?|выведи(?:те)?|перейди(?:те)?|переключи(?:те)?|подпиши(?:те)?|проверь(?:те)?|смоделируй(?:те)?|запусти(?:те)?|создай(?:те)?|хочу\s+(?:открыть|увидеть|посмотреть|подписать|проверить)|хотел(?:а)?\s+бы\s+(?:открыть|увидеть|посмотреть))(?=\s|$)/u;
const disallowed=/(?:^|\s)(?:вместо|или|либо|кроме|если)(?=\s|$)|(?:^|\s)не\s+(?:надо|нужно|показыв|открыва|переходи)/u;
const subjects={document:/документ|подпи[сш]|(?:^|\s)акт(?:[а-я]*)(?=\s|$)|смет|накладн/u,
  receipt:/квитанц|чек/u,draft:/черновик|ожидающ[а-я]*\s+(?:платеж|перевод)|(?:платеж|перевод)[а-я]*\s+на\s+подтвержден/u,
  incoming:/(?:демо|учебн|тестов)[а-я-]*\s*поступлен|поступлен[а-я]*\s+(?:демо|учебн|тестов)/u,cashflow:/график|диаграмм/u};
const generic=(status,reason,choices)=>({status,reason,...(choices?{choices}:{})});
const review=preview=>({status:'review',preview});
const labels={document:'Открыть документ',receipt:'Открыть квитанцию',draft:'Проверить черновик',incoming:'Открыть демо-поступление',cashflow:'Открыть график'};
const months='января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const relative=(date,flow)=>date==='today'?flow.today:date==='tomorrow'?new Date(Date.parse(flow.today+'T12:00:00Z')+86400000).toISOString().slice(0,10):date==='monthEnd'?flow.endInclusive:date;

function namedAccount(account,text){
  const words=tokens(text),name=normalize(account.accountName);
  if(words.includes(' id '+account.accountId+' '))return true;
  if((name!==account.currency.toLowerCase() && words.includes(' '+name+' ')) ||
    (account.accountId!==account.currency.toLowerCase() && words.includes(' '+account.accountId+' ')))return true;
  if(!/^[а-я]+(?:ый|ой|ий)$/u.test(name))return false;
  return new RegExp('(?:^| )'+name.slice(0,-2)+'(?:ый|ой|ий|ого|его|ому|ему|ом|ем)(?: |$)','u').test(text);
}

const chartDayPattern=new RegExp(String.raw`^(?:(?:а|теперь|тогда|лучше|покажи) )*(?:на |за )?(?:сегодня|завтра|конец месяца|\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4}|\d{1,2} (?:${months.join('|')})(?: \d{4})?)$`,'iu');
export const chartDateReply=message=>chartDayPattern.test(message.trim().replace(/[!?.]+$/u,'').replace(/\s+/gu,' ').trim());
async function chart(args,text,raw,bankGet,previous){
  const flow=await bankGet('monthly-cashflow');
  const range='Доступный период графика с '+flow.today+' по '+flow.endInclusive+'.';
  const units=new Set();
  for(const match of text.matchAll(/(?:^|\s)(byn|usd|рубл[а-я]*|доллар[а-я]*)(?=\s|$)/gu))
    units.add(/^(?:usd|доллар)/u.test(match[1])?'USD':'BYN');
  const dates=new Set(text.match(/\b\d{4}-\d{2}-\d{2}\b/g)||[]);
  for(const [,d,m,y] of raw.matchAll(/(?<!\d)(\d{1,2})[./](\d{1,2})[./](\d{4})(?!\d)/gu))
    dates.add(y+'-'+m.padStart(2,'0')+'-'+d.padStart(2,'0'));
  if(/следующ[а-я]*\s+(?:месяц|год)|предыдущ[а-я]*\s+месяц|прошл[а-я]*\s+(?:месяц|год)/u.test(text))return generic('not_found',range);
  for(const [tag,pattern] of [['today',/сегодня/u],['tomorrow',/(?:^|\s)завтра(?=\s|$)/u],['monthEnd',/кон(?:ец|це)\s+месяца/u]])
    if(pattern.test(text))dates.add(relative(tag,flow));
  const monthDate=new RegExp('(?:^|\\s)([0-3]?\\d)(?:-?(?:е|го|й))?\\s+('+months.join('|')+')(?:\\s+(\\d{4}))?(?=\\s|$)','gu');
  for(const [,d,m,y] of text.matchAll(monthDate))dates.add((y||flow.today.slice(0,4))+'-'+String(months.indexOf(m)+1).padStart(2,'0')+'-'+d.padStart(2,'0'));
  if(!dates.size){
    const day=/(?:^|\s)(?:на|за)\s+([0-3]?\d)(?:-?(?:е|го|й))?(?:\s+число)?(?=\s|$)/gu;
    for(const [,d] of text.matchAll(day))dates.add(flow.month+'-'+d.padStart(2,'0'));
  }
  if(units.size>1 || dates.size>1)return generic('clarify','specify_one_date_and_account');
  const dateHint=/(?:^| )(?:через|вчера|послезавтра|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье|недел[а-я]*|дн[яей]*|[0-9]+)(?: |$)/u;
  if(!dates.size && dateHint.test(text))return generic('clarify','specify_one_date_and_account');
  const date=dates.size?[...dates][0]:flow.today;
  const [currency]=units;
  const parsed=new Date(date+'T12:00:00Z');
  if(Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0,10)!==date){
    return generic('clarify','Календарной даты '+date+' не существует. '+range);
  }
  if(date<flow.today || date>flow.endInclusive)return generic('not_found',range);
  if(!Array.isArray(flow.accounts))return generic('not_found','account_forecast_unavailable');
  if(previous && !flow.accounts.some(a=>a.accountId===previous.accountId && a.currency===previous.currency))return generic('not_found','account_unavailable');
  const named=flow.accounts.filter(account=>previous?account.accountId===previous.accountId:namedAccount(account,text));
  if(/(?:^| )(?:архивн(?:ый|ой|ого|ому|ом)|archive)(?: |$)/u.test(text))return generic('not_found','График доступен только для открытых счетов.');
  const options=named.length?named:flow.accounts.filter(account=>!currency || account.currency===currency);
  if(named.some(account=>currency && account.currency!==currency)){
    const accounts=named.map(a=>a.accountName+' ('+a.currency+')').join(', ');
    const alternatives=flow.accounts.filter(a=>a.currency===currency).map(a=>a.accountName);
    const available=alternatives.length?'Счета в '+currency+': '+alternatives.join(', ')+'.':'Открытых счетов в '+currency+' нет.';
    return generic('clarify','Валюта графика совпадает с валютой счёта. Выбран '+accounts+'. '+available+' Уточните счёт.');
  }
  if((args.date && relative(args.date,flow)!==date) || (args.currency && currency && args.currency!==currency))return generic('clarify','chart_terms_conflict');
  if(!options.length)return generic('not_found','account_unavailable');
  if(options.length!==1){
    return {...generic('clarify','choose_one_account',options.slice(0,8).map(a=>({id:a.accountId,title:a.accountName,currency:a.currency}))),date};
  }
  const [account]=options;
  if((args.accountId && account.accountId!==args.accountId) || (args.currency && account.currency!==args.currency))return generic('clarify','chart_terms_conflict');
  if(!account.days.some(row=>row.date===date))return generic('not_found','outside_month');
  return review({kind:'cashflow',label:labels.cashflow,date,currency:account.currency,accountId:account.accountId,accountName:account.accountName});
}

function described(row,text){
  const hay=tokens(text);
  const fields=[row.id,row.number,row.title,row.payeeName];
  if(fields.filter(Boolean).some(value=>hay.includes(tokens(value))))return true;
  if(!row.title)return false;
  const first=normalize(row.title).split(' ')[0];
  if(first.length<=3)return hay.split(' ').some(word=>[first,first+'а',first+'у',first+'ом',first+'е'].includes(word));
  return hay.split(' ').some(word=>word.length>=3 && word.startsWith(first.slice(0,Math.max(3,first.length-2))));
}
function genericReference(text){
  return normalize(text).split(' ').every(word=>/^(?:мне|мой|мои|мою|моя|наш|эт[ауои]|его|ее|к|на|для|с|пожалуйста|давай|дай|дайте|можешь|можете|теперь|тогда|хочу|откро[а-я]*|открыть|посмотреть|покаж[а-я]*|вывед[а-я]*|перей[а-я]*|провер[а-я]*|подпи[а-я]*|просмотр[а-я]*|текущ[а-я]*|последн[а-я]*|единственн[а-я]*|доступн[а-я]*|ожидающ[а-я]*|подтвержден[а-я]*|активн[а-я]*|документ[а-я]*|квитанц[а-я]*|чек[а-я]*|черновик[а-я]*|перевод[а-я]*|платеж[а-я]*)$/u.test(word));
}
function choice(row){
  const {id,title,number,payeeName,amount,currency,at,status}=row;
  return Object.fromEntries(Object.entries({id,title,number,payeeName,amount,currency,at,status}).filter(([,v])=>v!==undefined));
}
const ordinals='перв втор трет четверт пят шест седьм восьм'.split(' ');
function choiceText(text){
  return normalize(text).replace(/^(?:я\s+)?(?:выбираю|выбрал|выбрала)\s+/u,'').replace(/\s+пожалуйста$/u,'');
}
function ordinal(text){
  const n=/^(?:вариант\s+)?([1-8])(?:-(?:й|я|ю|e|е))?$/u.exec(text);
  if(n)return Number(n[1])-1;
  const word=/^([а-я]+)(?:\s+(?:вариант|документ|квитанцию|черновик))?$/u.exec(text)?.[1];
  if(!word)return -1;
  return ordinals.findIndex(stem=>new RegExp('^'+stem+'(?:ый|ой|ий|ью|ая|яя|ую|юю|ье|е|я|ю)$','u').test(word));
}
export function isDestinationChoiceReply(text,priorChoice){
  if(typeof text!=='string' || !priorChoice || !['document','draft','receipt','cashflow'].includes(priorChoice.kind) ||
     !Array.isArray(priorChoice.ids) || !priorChoice.ids.length || priorChoice.ids.length>8 || text.length>130)return false;
  const reply=choiceText(text);
  if(!reply || /[?;\n]/u.test(text))return false;
  if(ordinal(reply)>=0 || priorChoice.ids.includes(reply))return true;
  if(priorChoice.kind==='document' && /^[а-яa-z]{2,12}-\d+$/u.test(reply))return true;
  if(priorChoice.kind==='cashflow')return /^(?:основн|резервн|валютн)(?:ый|ой|ий|ого|ому|ом)(?: счет(?:а|у|е)?)?$/u.test(reply);
  return priorChoice.kind==='document' && /^(?:акт(?:а|у|ом|е)?|смет[ауые]|накладн(?:ая|ую|ой)|договор(?:а|у)?|соглашени[ея])(?:\s+[а-я0-9-]+){0,4}$/u.test(reply) &&
    !/(?:отмен|отправ|запла|покаж|подпиш|измени|сдела|обнови|откро|оплати|удали|зачисли|переведи)/u.test(reply);
}
async function resolveChoice(args,text,bankGet,prior){
  if(args.kind!==prior.kind)return generic('clarify','choose_from_previous_records');
  const reply=choiceText(text),rank=ordinal(reply);
  let id=rank>=0?prior.ids[rank]:prior.ids.find(candidate=>candidate===reply);
  if(args.kind==='cashflow'){
    if(typeof prior.date!=='string' || !/^\d{4}-\d{2}-\d{2}$/u.test(prior.date))return generic('clarify','specify_one_date_and_account');
    const flow=await bankGet('monthly-cashflow');
    const candidates=(flow.accounts??[]).filter(account=>prior.ids.includes(account.accountId));
    const selected=id?candidates.find(account=>account.accountId===id):candidates.find(account=>namedAccount(account,reply));
    if(!selected || (args.accountId && args.accountId!==selected.accountId))return generic('clarify','choose_from_previous_accounts');
    if((args.currency && args.currency!==selected.currency) || (args.date && relative(args.date,flow)!==prior.date))return generic('clarify','chart_terms_conflict');
    if(prior.date<flow.today || !selected.days.some(row=>row.date===prior.date))return generic('not_found','outside_month');
    return review({kind:'cashflow',label:labels.cashflow,date:prior.date,currency:selected.currency,accountId:selected.accountId,accountName:selected.accountName});
  }
  if(!id && rank<0 && args.kind==='document'){
    const {documents}=await bankGet('documents');
    const offered=documents.filter(row=>prior.ids.includes(row.id));
    const exact=offered.filter(row=>sameDocumentSelector(row,reply));
    const matches=exact.length?exact:offered.filter(row=>described(row,reply));
    if(matches.length===1)id=matches[0].id;
  }
  if(!id)return generic('clarify','choose_from_previous_records');
  if(args.kind!=='document' && args.id && args.id!==id)return generic('clarify','choose_from_previous_records');
  return recordDestination(args.kind,{...args,id:args.id||id},'открой '+id,bankGet);
}
async function recordDestination(kind,args,raw,bankGet){
  const text=normalize(raw.replace(/[‐‑–—]/gu,'-'));
  const listName={document:'documents',receipt:'receipts',draft:'pendingDrafts'}[kind];
  const explicitIds=text.match(/(?:doc-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gu)||[];
  if(kind==='receipt')explicitIds.push(...text.split(' ').filter(id=>/^t\d{1,9}$/u.test(id)));
  if(explicitIds.length>1 || (args.id && explicitIds.length && !explicitIds.includes(args.id)))
    return generic('clarify','specify_one_record');
  let selected;
  const id=explicitIds[0]||args.id;
  const exactId=id && tokens(text).includes(tokens(id));
  const genericText=kind==='receipt'?text.split(' ').filter(word=>
    !/^(?:по|из|моей|истории|чтобы|я|мог|могла|операци[а-я]*|проведенн[а-я]*)$/u.test(word)).join(' '):text;
  if(kind==='receipt' && exactId){
    const result=await readRecordsTool('receiptDetail',{id},bankGet);
    if(!result.found)return generic('not_found','receipt_unavailable');
    selected=result.receipt;
  }else{
    const page=kind==='document'?await bankGet('documents'):await readRecordsTool(listName,{limit:15},bankGet);
    const rows=page[listName];
    const total=kind==='document'?rows.length:page.total;
    let matches=rows.filter(row=>described(row,text));
    if(kind==='document'){
      const exactTitles=rows.filter(row=>typeof row.title==='string' && tokens(text).includes(tokens(row.title)));
      const numbers=requestedDocumentNumbers(raw);
      if(numbers.length>1)return generic('clarify','specify_one_record');
      if(numbers.length){
        const byNumber=rows.filter(row=>row.number && sameDocumentSelector({number:row.number},numbers[0]));
        if(!byNumber.length)return generic('not_found','document_number_unavailable');
        const conflicts=exactTitles.length?exactTitles:matches.filter(row=>!byNumber.some(target=>normalize(target.title).split(' ')[0]===normalize(row.title).split(' ')[0]));
        if(conflicts.some(row=>!byNumber.includes(row)))return generic('clarify','selected_record_conflicts_with_request');
        matches=byNumber;
      }else if(exactTitles.length)matches=exactTitles;
    }
    // An explicitly quoted bank ID wins, including beyond the first list page.
    if(kind==='draft' && exactId){
      selected=rows.find(row=>row.id===id);
      if(!selected && page.nextOffset!==undefined){
        const {pending}=await bankGet('pending-drafts');
        const row=pending.find(r=>r.id===id);
        if(row)selected={...row,amount:(row.amountMinor/100).toFixed(2)+' '+row.currency};
      }
    }else if(matches.length===1 && (total===rows.length || exactId))selected=matches[0];
    else if(!matches.length && genericReference(text) && total===1 && (!id || id===rows[0].id))selected=rows[0];
    else if(!matches.length && genericReference(genericText) && /последн[а-я]*/u.test(text) && kind!=='document')selected=rows[0];
    if(!selected && id && !rows.some(r=>r.id===id) && (exactId||kind==='document'))return generic('not_found','record_unavailable');
    if(!selected && total)return generic('clarify','choose_record_by_name_or_id',(matches.length?matches:rows).slice(0,8).map(choice));
    if(!selected)return generic('not_found','record_unavailable');
    if(args.id && !(kind==='document'?sameDocumentSelector(selected,args.id):args.id===selected.id || (kind==='receipt' && args.id===selected.transactionId))){
      // An unknown model-supplied alias cannot override an exact public number/title in the user's request.
      const userNamed=kind==='document' && (requestedDocumentNumbers(raw).length || tokens(text).includes(tokens(selected.title)));
      if(!userNamed || rows.some(row=>sameDocumentSelector(row,args.id)))return generic('clarify','selected_record_conflicts_with_request');
    }
    if(kind==='receipt'){
      const detail=await readRecordsTool('receiptDetail',{id:selected.id},bankGet);
      if(!detail.found)return generic('not_found','receipt_unavailable');
      selected=detail.receipt;
    }
  }
  const base={kind,id:selected.id,label:labels[kind]};
  if(kind==='document'){
    let doc;
    try{doc=await bankGet('documents/'+selected.id)}catch(error){
      if(error.bankStatus===404)return generic('not_found','document_unavailable');
      throw error;
    }
    if(doc.id!==selected.id || !/^[a-f0-9]{64}$/u.test(doc.revision))throw Error('invalid_bank_document');
    return {...review({...base,title:doc.title,status:doc.status,number:doc.number,date:doc.date}),proof:{revision:doc.revision}};
  }
  if(kind==='draft')return review({...base,accountName:selected.accountName,payeeName:selected.payeeName,amount:selected.amount,currency:selected.currency});
  return review({...base,receipt:selected});
}

const directiveOf=message=>normalize(message.replace(/«[^»]*»|"[^"]*"|„[^“]*“|“[^”]*”/gu,' '));

function documentOperation(message){
  const text=directiveOf(message).replace(/^(?:(?:пожалуйста|да|давай|теперь|тогда) )+/u,'');
  if(/(?:^| )(?:платеж|платежи|перевод|деньги|(?:обещание|план-поступление)|черновик|\d+(?:[.,]\d+)? (?:byn|usd|рубл[а-я]*|доллар[а-я]*))(?= |$)/u.test(text))return;
  if(disallowed.test(text) || /(?:^| )не (?:отправ|отмен|отзыв|отзов|подпис)/u.test(text))return;
  if(/^(?:подпиши(?:те)? (?:его |ее )?и отправь(?:те)?|подписать и отправить)(?: |$)/u.test(text))return 'signAndSend';
  if(/^(?:отправь(?:те)?|отправить)(?: |$)/u.test(text))return 'send';
  if(/^(?:отмени(?:те)?|отменить|отзови(?:те)?|отозвать)(?: |$)/u.test(text))return 'cancel';
}
const namedDocument=message=>subjects.document.test(normalize(message)) || requestedDocumentNumbers(message).length>0;
const explicitDocumentOperation=message=>documentOperation(message) && namedDocument(message);
export function requiresDocumentContext(message){
  return Boolean(documentOperation(message) && !namedDocument(message));
}

// Only explicit requests for a UI action constrain model tool choice. Reading
// document contents or explaining what a chart shows remains a data question.
export function requestedDestinationKind(message){
  const text=directiveOf(message);
  if(explicitDocumentOperation(message))return 'document';
  if(!direct.test(text) || disallowed.test(text) ||
    /(?:^| )(?:что|сколько|какой|какая|какие|почему|объясни|назови|перечисли|номер договора|содержимое|содержание)(?: |$)/u.test(text))return;
  const navigate=/(?:^| )(?:откро(?:й|йте)|открыть|перейди(?:те)?|подпиши(?:те)?|подписать|запусти(?:те)?|смоделируй(?:те)?|на подпись|для подписания|форму|диалог)(?: |$)/u;
  if(!navigate.test(text) && !(/(?:покаж|вывед)/u.test(text) && subjects.cashflow.test(text)))return;
  return kinds.find(kind=>subjects[kind].test(text)) || (subjects.document.test(normalize(message)) || requestedDocumentNumbers(message).length?'document':undefined);
}

// A pronoun alone cannot select a document. This branch is entered only for a
// new explicit request to open/sign the previously read document.
export function refersToReadDocument(message){
  const text=directiveOf(message);
  if(documentOperation(message) && /(?:^| )(?:его|ее|этот документ|этот акт|эту смету|эту накладную)(?: (?:за меня|пожалуйста|уже|прямо|тут|здесь|в чате))*$/u.test(text))return true;
  return /^(?:(?:да|пожалуйста|тогда|теперь|давай) )*(?:подпиши(?:те)?|откро(?:й|йте)|дай(?:те)?)(?: мне)? (?:(?:этот|тот|данный|прочитанный|последний прочитанный) (?:документ|акт|договор)|его|(?:эту|прочитанную) (?:смету|накладную)|ее)(?: (?:на подпись|для подписания|для подписи|за меня|пожалуйста|уже|прямо|тут|здесь|в чате))*$/u.test(text);
}

export function documentReferenceTool(id){
  const base=destinationProposalTools[0].function;
  const properties={kind:{type:'string',enum:['document']}};
  if(id)properties.id={type:'string',enum:[id]};
  return {type:'function',function:{...base,parameters:{...base.parameters,properties}}};
}

async function currentDocument(args,text,bankGet,evidence){
  const id=evidence?.lastReadId;
  if(evidence?.kind!=='document' || !docId.test(id || '') || !/^[a-f0-9]{64}$/u.test(evidence?.readRevision || '')){
    const {documents}=await readRecordsTool('documents',{limit:8},bankGet);
    return generic('clarify','read_or_choose_the_document',documents.map(choice));
  }
  const offer=await recordDestination('document',{kind:'document',id:args.id||id},'открой '+id,bankGet);
  if(offer.status!=='review')return offer;
  if(offer.proof.revision!==evidence.readRevision)return generic('clarify','read_the_changed_document_again');
  const requestedType=directiveOf(text).match(/(?:^| )(акт|договор|смету|накладную)(?: |$)/u)?.[1];
  if(requestedType && !described(offer.preview,requestedType))return generic('clarify','selected_record_conflicts_with_request');
  return offer;
}

async function selectDestination(name,args,userMessage,bankGet,priorChoice){
  validateDestinationTool(name,args);
  if(args.kind==='cashflow' && priorChoice?.kind==='cashflow' && priorChoice.accountId && chartDateReply(userMessage))
    return chart(args,normalize(userMessage),userMessage,bankGet,priorChoice);
  if(args.kind==='document' && refersToReadDocument(userMessage))return currentDocument(args,userMessage,bankGet,priorChoice);
  if(isDestinationChoiceReply(userMessage,priorChoice))return resolveChoice(args,userMessage,bankGet,priorChoice);
  const text=normalize(userMessage.replace(/[‐‑–—]/gu,'-'));
  const directive=directiveOf(userMessage);
  if(!(direct.test(directive) || args.kind==='document' && explicitDocumentOperation(userMessage)) || disallowed.test(directive) || !(subjects[args.kind].test(text) || args.kind==='document' && requestedDocumentNumbers(userMessage).length))
    return generic('needs_explicit_request','ask_to_open_the_bank_screen');
  if(args.kind==='incoming')return review({kind:'incoming',label:labels.incoming});
  if(args.kind==='cashflow')return chart(args,text,userMessage,bankGet);
  return recordDestination(args.kind,args,userMessage,bankGet);
}

export async function prepareDestinationProposal(name,args,userMessage,bankGet,priorChoice){
  const result=await selectDestination(name,args,userMessage,bankGet,priorChoice);
  const previousMode=isDestinationChoiceReply(userMessage,priorChoice) && ['send','signAndSend','cancel'].includes(priorChoice.mode)?priorChoice.mode:undefined;
  const mode=args.kind==='document' && (documentOperation(userMessage) || previousMode);
  if(mode && result.status==='clarify' && result.choices)result.mode=mode;
  if(mode && result.preview?.kind==='document')result.preview={...result.preview,mode};
  return result;
}
