import {isDocumentSelector} from './document-selectors.js';

// Only bind whole, single-purpose requests. A filter, an ordinal, an action,
// or a second question needs the ordinary conversational tool selection.
const lists=[
  ['documents', /^(?:(?:покажи(?:те)?|перечисли(?:те)?) (?:мои |все )?(?:(?:список|названия) (?:доступных )?(?:банковских )?документов|документы)|какие документы(?: (?:есть|доступны)(?: в моем банке)?)?)$/u],
  ['pendingDrafts', /^(?:(?:покажи(?:те)?|перечисли(?:те)?|какие) (?:все )?(?:мои )?(?:черновики|платежи|переводы)(?: из всех моих чатов)?(?: сейчас)? на подтверждении|что (?:сейчас )?на подтверждении)$/u],
  ['receipts', /^(?:покажи(?:те)?|перечисли(?:те)?|какие) (?:мои |все )?(?:(?:список )?(?:квитанции|чеки)|список (?:квитанций|чеков))(?: по проведенным переводам)?(?: доступны(?: в моем банке)?)?$/u],
  ['balanceFloors', /^(?:покажи(?:те)?|перечисли(?:те)?|какие) (?:все )?(?:сохраненные |настроенные )?пороги (?:остатков|остатка)(?: по (?:всем )?счетам)?(?:,? включая выключенные)?$/u],
];

export function contourRecordRequest(message){
  const text=message.trim().replace(/[.?!]+$/u,'').trim();
  const detail=/^прочитай(?:те)? (?:документ )?[«"]([^«»"]{1,160})[»"](?: и (?:назови(?:те)?|скажи(?:те)?) (?:его )?(номер(?: и условия)?))?$/iu.exec(text);
  if(detail && isDocumentSelector(detail[1]))return {name:'documentDetail',args:{id:detail[1]},asksNumber:Boolean(detail[2])};
  const normalized=text.toLowerCase().replace(/ё/gu,'е').replace(/\s+/gu,' ');
  const match=lists.find(([,pattern])=>pattern.test(normalized));
  return match && {name:match[0],args:{}};
}


// Keep the bank's exact values on the server; the model writes its own answer.
export function requiredRecordFacts(request,result){
  if(request.name==='documents')return result.documents.map(row=>row.title);
  if(request.name==='documentDetail' && result.found && request.asksNumber)return [result.document.number];
  return [];
}
