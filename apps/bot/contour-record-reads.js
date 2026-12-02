import {isDocumentSelector} from './document-selectors.js';

// Only bind whole, single-purpose requests. A filter, an ordinal, an action,
// or a second question needs the ordinary conversational tool selection.
const lists=[
  ['documents', /^(?:(?:покажи(?:те)?|перечисли(?:те)?) (?:мои |все )?(?:(?:список|названия) (?:доступных )?(?:банковских )?документов|документы)|какие документы(?: (?:есть|доступны)(?: в моем банке)?)?)$/u],
  ['pendingDrafts', /^(?:(?:покажи(?:те)?|перечисли(?:те)?|какие) (?:все )?(?:мои )?(?:черновики|платежи|переводы)(?: из всех моих чатов)?(?: сейчас)? на подтверждении|что (?:сейчас )?на подтверждении)$/u],
  ['receipts', /^(?:покажи(?:те)?|перечисли(?:те)?|какие) (?:мои |все )?(?:(?:список )?(?:квитанции|чеки)|список (?:квитанций|чеков))(?: по проведенным переводам)?(?: доступны(?: в моем банке)?)?$/u],
  ['balanceFloors', /^(?:покажи(?:те)?|перечисли(?:те)?|какие) (?:все )?(?:сохраненные |настроенные )?пороги (?:остатков|остатка)(?: по (?:всем )?счетам)?(?:,? включая выключенные)?$/u],
];

// Definitions do not require bank data. Keep mixed requests in the normal
// conversational route so a separate requested lookup can still run.
export function asksForBankDefinition(message){
  const words=message.trim().toLowerCase().replaceAll('ё','е').replace(/[,:.!?—–]+/gu,' ').replace(/\s+/gu,' ').trim();
  const definition=/^(?:(?:просто |пожалуйста )?(?:объясни(?:те)?|расскажи(?:те)?) (?:мне )?)?(?:что (?:значит|означает|такое)|зачем нужен) (?:термин )?(?:счет списания|счет зачисления|порог остатка|комиссия|черновик (?:платежа|перевода)|план-поступление)(?: (?:никакой )?(?:платеж|перевод|черновик) (?:готовить|создавать|проводить|отправлять) не (?:надо|нужно))?$/u;
  return definition.test(words);
}

export function contourRecordRequest(message){
  const text=message.trim().replace(/[.?!]+$/u,'').trim();
  const detail=/^прочитай(?:те)? (?:документ )?[«"]([^«»"]{1,160})[»"](?: и (?:назови(?:те)?|скажи(?:те)?) (?:его )?(номер(?: и условия)?))?$/iu.exec(text);
  if(detail && isDocumentSelector(detail[1]))return {name:'documentDetail',args:{id:detail[1]},asksNumber:Boolean(detail[2]),asksBody:!detail[2] || detail[2].endsWith('условия')};
  const normalized=text.toLowerCase().replace(/ё/gu,'е').replace(/\s+/gu,' ');
  const match=lists.find(([,pattern])=>pattern.test(normalized));
  return match && {name:match[0],args:{}};
}


// Keep the bank's exact values on the server; the model writes its own answer.
export function requiredRecordFacts(request,result){
  if(request.name==='documents')return result.documents.map(row=>row.title);
  if(request.name==='documentDetail' && result.found){
    return [...(request.asksNumber?[result.document.number]:[]),...(request.asksBody && result.document.body?[result.document.body]:[])];
  }
  return [];
}

const emptyListReplies={
  pendingDrafts:'Платежей на подтверждении нет.',
  receipts:'Квитанций по проведённым операциям нет.',
};
const emptyListVocabulary={
  pendingDrafts:new Set('подтверждении подтверждения подтверждению подтверждение платежей платежи платежа переводов переводы перевода черновиков черновики черновика заявок заявки заявка поручений поручения'.split(' ')),
  receipts:new Set('квитанции квитанций чека чеков чеки проведенным платежам операциям переводам'.split(' ')),
};
const emptyListContext=new Set('вас у в во ваших всех моих чатах сейчас пока данный момент на по вашего вашем ни одного одной нет отсутствуют не найдено найдены ожидающих ожидающие требующих список списке списки пуст пустой пуста пусты пусто ноль 0 всего количество'.split(' '));

export function emptyRecordReply(name,result){
  if(Object.hasOwn(emptyListReplies,name) && result.total===0 && Array.isArray(result[name]) && result[name].length===0){
    return emptyListReplies[name];
  }
}

// An authoritative empty page should never turn into an invented row, amount
// or different status, even if the model adds a caveat after its first sentence.
export function describesEmptyRecords(text,name){
  if(typeof text!=='string' || text.length>280)return false;
  const phrase=text.toLowerCase().replaceAll('ё','е').replace(/[*_`«»]/gu,'').trim()
    .replace(/^по вашему вопросу[.,:]\s*/u,'').replace(/[.!]$/u,'').replace(/\s+/gu,' ');
  if(!phrase || !/^[а-я0-9 ,:—–-]+$/u.test(phrase) || /(?:\d[.,]\d|[-−]\s*\d)/u.test(phrase))return false;
  const domainWords=emptyListVocabulary[name];
  if(!domainWords)return false;
  const tokens=phrase.match(/[а-я]+|\d+/gu);
  if(!tokens?.every(word=>emptyListContext.has(word) || domainWords.has(word)))return false;
  const words=tokens.join(' ');
  const absence=/(?:^| )(?:нет|отсутствуют|не найден[оы]|пуст(?:ой|а|ы|о)?|0|ноль)(?: |$)/u;
  return absence.test(words) && !/(?:^| )не (?!найден[оы](?: |$))/u.test(words) &&
    (name==='pendingDrafts'?/подтверждени|черновик/u.test(words):/квитанци|чек/u.test(words));
}

export function documentEvidenceReply(request,result){
  if(request.name==='documents')return result.documents.length?result.documents.map(row=>'• '+row.title).join('\n'):'Документы не найдены.';
  if(!result.found)return 'Документ не найден. Уточните его название или номер.';
  const {title,number,body,bodyTruncated}=result.document;
  const parts=[title,'Номер '+number];
  if(request.asksBody && body)parts.push(body+(bodyTruncated?'…':''));
  return parts.join('\n\n');
}

// The assistant can introduce a bank result without copying every private title
// and the whole text of the document. Accept only a neutral introduction; all
// actual names, identifiers and terms below it come from this session's read.
const leadWords=new Set((
  'я мы вам ваш ваши вашего вашем вашей вашему его этот вас вот именно сейчас в из на по к и с от у а вы это эти все какие какие-либо для '+
  'банке банка банковском банковские банковских банковского банковской системе кабинете '+
  'нашел нашла нашли найден найдены найденные найденный найденного нашлись доступны доступные доступных имеются имеющиеся '+
  'привожу приведены представлены предоставляю представляю показываю перечисляю ниже список перечень названия '+
  'документ документу документы документа документов документе запрошенные запрошенному запрошенного '+
  'вопросу название наименование указан сведения сведениям данные реквизиты информация информацию номер условия содержание указанному выбранному '+
  'следующие следующая следующий следующем этому найденном запросу открытому открыт открыла'
).split(/\s+/u));
export function appendDocumentEvidence(text,request,bank){
  if(typeof text!=='string' || !text.trim() || text.includes('\uE000') || text.includes('\uE001'))return;
  const full=documentEvidenceReply(request,bank);
  if(text.trim()===full)return;
  const fields=request.name==='documents'
    ? bank.documents.map(doc=>({value:doc.title,display:'• '+doc.title}))
    : [{value:bank.document.title,display:bank.document.title},
       {value:bank.document.number,display:'Номер '+bank.document.number},
       ...(request.asksBody && bank.document.body?[{value:bank.document.body,display:bank.document.body+(bank.document.bodyTruncated?'…':'')}]:[])];
  const values=[...new Set([full,...fields.map(f=>f.value)])].filter(Boolean).sort((a,b)=>b.length-a.length);
  // Protect complete bank values before splitting prose. A document body can
  // contain punctuation, paragraphs, Markdown and literal customer-supplied text.
  let masked=text;
  for(const [i,value] of values.entries())masked=masked.replaceAll(value,()=> '\uE000'+i+'\uE001');
  const marker=/\uE000(\d+)\uE001/gu;
  const pieces=[],seen=new Set();
  let authored=false,domainLead=false;
  for(const chunk of masked.split(/(?<=[.!?])\s+|[;,]\s+|\n+/u)){
    const part=chunk.trim();
    if(!part || part.length>250 || part.includes('?'))continue;
    const rest=part.replace(marker,'').replace(/[*_`•]/gu,'').trim();
    if(!/^[а-яё ,:.!—–-]*$/iu.test(rest))continue;
    const words=rest.toLowerCase().replaceAll('ё','е').match(/[а-я]+/gu)??[];
    if(!words.every(w=>leadWords.has(w)))continue;
    const hits=[...part.matchAll(marker)].map(m=>values[Number(m[1])]);
    if(!hits.length && words.length<2)continue;
    const phrase=part.replace(marker,(_,i)=>values[Number(i)]);
    if(!pieces.includes(phrase))pieces.push(phrase);
    for(const value of hits)seen.add(value);
    if(words.length)authored=true;
    if(words.some(w=>/^(?:список|перечень|доступн|названия|номер|условия|сведени|информац|реквизит|ниже|данные)/u.test(w)))domainLead=true;
  }
  if(!authored || !domainLead && !seen.size)return;
  const missing=seen.has(full)?[]:fields.filter(f=>!seen.has(f.value)).map(f=>f.display);
  return [...pieces,...(missing.length?[missing.join(request.name==='documents'?'\n':'\n\n')]:[])].join('\n\n');
}
