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

export function documentEvidenceReply(request,result){
  if(!result.found)return 'Документ не найден. Уточните его название или номер.';
  const {title,number,body,bodyTruncated}=result.document;
  const parts=[title,'Номер '+number];
  if(request.asksBody && body)parts.push(body+(bodyTruncated?'…':''));
  return parts.join('\n\n');
}
