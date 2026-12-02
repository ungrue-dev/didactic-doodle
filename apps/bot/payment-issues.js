import {fundsDescription} from './payment-funds.js';
import {unsupportedActionClaim} from './action-narration.js';

// Explanations of verified tool outcomes, never instructions to execute a transfer.
const textChecks = {
  ambiguous_amount: ['В поручении указаны две возможные суммы.', 'Укажите одну сумму перевода.'],
  nonpositive_amount: ['Сумма перевода должна быть больше нуля.', 'Укажите сумму больше нуля.'],
  quote_not_unique: ['Не получилось однозначно сопоставить строки поручения с текстом сообщения.', 'Уточните, какие получатель, сумма и счёт относятся к каждой спорной строке.'],
  overlapping_quotes: ['У двух строк поручения пересекаются фрагменты текста.', 'Разделите условия этих переводов на отдельные строки.'],
  unaccounted_batch_text: ['Часть поручения не удалось отнести к конкретному переводу.', 'Укажите отдельно условия каждого перевода.'],
  batch_count_mismatch: ['Количество разобранных строк расходится с указанным количеством переводов.', 'Уточните число переводов и их строки.'],
  batch_limit: ['В одном поручении можно подготовить до восьми переводов.', 'Разделите список на группы до восьми переводов.'],
  recipient_needs_clarification: ['Не удалось проверить получателя.', 'Уточните получателя из справочника.'],
  shared_recipient_needs_clarification: ['Не удалось определить общего получателя.', 'Уточните имя получателя из справочника.'],
  amount_or_currency_needs_clarification: ['Не удалось проверить сумму и валюту.', 'Уточните сумму и валюту.'],
  source_account_needs_clarification: ['Не удалось проверить счёт списания.', 'Уточните, с какого открытого счёта подготовить перевод.'],
  currency_mismatch: ['Валюта перевода и счёта расходятся.', 'Уточните валюту и счёт списания.'],
  account_closed: ['Для поручения указан закрытый счёт.', 'Выберите открытый счёт.'],
  insufficient_funds: ['Доступного остатка на счёте недостаточно.', 'Проверьте сумму и счёт списания.'],
};
const aliases = {source_account_unverified:'source_account_needs_clarification',amount_mismatch:'amount_or_currency_needs_clarification',amount_or_currency_unverified:'amount_or_currency_needs_clarification',recipient_unverified:'recipient_needs_clarification'};
const accusativeFieldNames={получатель:'получателя',сумма:'сумму перевода',валюта:'валюту','счёт списания':'счёт списания'};
const fieldList=new Intl.ListFormat('ru',{type:'conjunction'});
export function localPaymentIssue(result) {
  const fields=result.missingFields;
  const [detail,next]=textChecks[aliases[result.validation]||result.validation] ||
    [fields?.length?'Для подготовки черновика не хватает данных.':'Не удалось проверить условия поручения.', 'Уточните условия перевода.'];
  const amountOnly=fields?.length===1 && fields[0]==='сумма' && ['ambiguous_amount','nonpositive_amount'].includes(result.validation);
  return {stage:'проверка условий',draftRequestSent:false,...(result.validation==='nonpositive_amount'?{invalidAmount:true}:{}),detail:result.funds?fundsDescription(result.funds):detail,...(result.funds?{funds:result.funds}:{}),
    next:amountOnly?next:fields?.length?'Укажите '+fieldList.format(fields.map(field=>accusativeFieldNames[field]??field))+'.':result.funds?'Укажите меньшую сумму или другой счёт списания.':next,...(fields?.length?{missingFields:fields}:{}),...(Number.isInteger(result.item)?{row:result.item}:{})};
}

const draftStates = {
  pending:'Черновик готов и ожидает вашего решения.',
  confirmed:'При проверке банк вернул ранее подтверждённый перевод.',
  cancelled:'Банк вернул отменённый черновик.',
  insufficient_funds:'Банк отклонил запрос на черновик из-за недостаточного остатка. Проверьте сумму и счёт списания.',
  key_conflict:'Банк отклонил запрос на черновик из-за расхождения с условиями ранее отправленного запроса.',
  draft_expired:'Срок предыдущего черновика истёк.',
  session_draft_limit:'Банк отклонил запрос. Достигнут лимит черновиков этой сессии.',
  rejected:'Сервис банка отклонил запрос на черновик. Причина не уточнена.',
  unknown:'Не удалось проверить, появился ли черновик. Перед повтором откройте раздел «На подтверждении».',
  not_submitted:'Запрос на черновик не отправлялся.',
};
export function failedDraftState(error) {
  if(Object.hasOwn(draftStates,error?.draftCode))return error.draftCode;
  return 'unknown';
}
export function draftIssue(outcomes,requested) {
  const rows=Array.from({length:requested},(_,i)=>{
    const state=outcomes[i]?.status||'not_submitted';
    const funds=outcomes[i]?.funds;
    return {row:i+1,state,detail:funds?fundsDescription(funds)+' Укажите меньшую сумму или другой счёт списания.':draftStates[state]||draftStates.unknown,...(funds?{funds}:{})};
  });
  return {stage:'запрос черновиков',rows,paymentConfirmationSent:false};
}
export function issueSummary(issue) {
  if(issue.rows)return issue.rows.map(r=>(issue.rows.length>1?'Строка '+r.row+'. ':'')+r.detail).join('\n');
  return (issue.row?'Строка '+issue.row+'. ':'')+issue.detail+' Запрос на черновик не отправлялся. '+issue.next;
}

export const issueRules='Опиши проверенный результат по строкам своими словами. Проверка текста поручения происходит до запроса на создание черновика. Из совпадения фрагментов нельзя заключить, что существует платёж, списание или дубликат. Не предлагай повторить попытку при неизвестном результате без проверки раздела «На подтверждении». Для перевода используются только получатель, сумма, валюта и открытый счёт списания. Проси только недостающие поля. Назначение, договор и реквизиты не запрашиваются. Не показывай технические коды.';

// This guard is scoped to the current payment failure. A successful read of the
// ledger in another turn cannot prove the identity or status of these transfers.
export function ungroundedPaymentError(text,issue) {
  if(unsupportedActionClaim(text,{kind:'paymentValidation'}))return true;
  const normalized=text.toLowerCase().replace(/ё/g,'е');
  if(issue.currencies && !issue.currencies.every(code=>normalized.includes(code.toLowerCase())))return true;
  if(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/iu.test(text))return true;
  if(/дубликат|дублирующ|не\s*уникальн|повторное списание|уже (?:есть|существ|имеется).{0,35}(?:платеж|перевод|списан)|(?:платеж|списание|перевод).{0,20}уже (?:есть|существ|имеется)/u.test(normalized))return true;
  if(!issue.rows?.some(r=>r.state==='confirmed') && /(?:уже\s+|успешно\s+)?(?:списал[иа]?|списан[ыоа]?|перевел[иа]?|проведен[аы]?|подтвержден[аы]?|совершен[аы]?|оплачен[аы]?)(?![а-я])/u.test(normalized.replace(/не\s+(?:были?\s+)?(?:списан[ыоа]?|подтвержден[аы]?|проведен[аы]?|совершен[аы]?|оплачен[аы]?)/gu,'')))return true;
  if(issue.funds && !/(?:недостат|не хват|превыша|меньш[еую]|больше остатка)/u.test(normalized))return true;
  const allPending=issue.rows?.length>0 && issue.rows.every(r=>r.state==='pending');
  const plain=normalized.replace(/[*_`]/gu,'');
  const requestsRecipient=/(?:выбер|выбрат|укаж|уточн|назов|нужен|требуется)[а-я]*\s+(?:(?:еще раз|снова|пожалуйста|нужного)\s+)?(?:получател|контрагент|справочник)/u;
  const reportsFailedCheck=/не удалось (?:проверить|подтвердить) (?:условия|параметры)|проверка условий[^.!?\n]{0,60}(?:не прошла|неудач|неуспеш)/u;
  // A verified, ready card has no outstanding questions for the chat to settle.
  if(allPending && (plain.includes('?') || /(?:уточните|укажите|назовите|введите)\s+(?:сумм|валют|счет|как(?:ой|ую)|номер черновика)/u.test(plain)))return true;
  if((allPending || issue.missingFields?.length) && reportsFailedCheck.test(plain))return true;
  if((allPending || issue.missingFields?.length && !issue.missingFields.includes('получатель')) && requestsRecipient.test(plain))return true;
  if(allPending && /(?:черновик|карточк)[а-я]*[^.!?\n]{0,45}?(?:не (?:был[аио]? )?(?:создан|готов|подготовлен|сформирован)|отсутствует)|запрос на (?:создание )?черновик[а-я]* не (?:был )?отправ/u.test(plain))return true;
  const pending=issue.rows?.some(r=>r.state==='pending');
  if(pending && /(?:ни одного|ни один|ничего не|все.{0,8}не)\s*(?:черновик[а-я]*\s+)?(?:не )?(?:созда|подготов|готов)|черновик[аи]? не (?:созданы|подготовлены)/u.test(normalized))return true;
  if(issue.rows?.some(r=>!['pending','confirmed','cancelled'].includes(r.state)) &&
    /(?:все|оба|обе)\s+(?:ваши?\s+)?(?:платеж[аи]?|перевод[аы]?|черновик[аи]?)\s+(?:готов|создан|подготовлен)/u.test(normalized))return true;
  if(!pending){
    const visible=normalized.replace(/[*_`]/gu,'');
    const created=/(?:черновик[аи]?[^.!?\n]{0,100}?\s(?:уже )?(?:появился|появились|доступен|готов|создан|подготовлен|ожидает подтверждения)|(?:появился|появились|готов|доступен|создан|подготовлен) (?:новый )?черновик)/u;
    if(visible.split(/[.!?;\n]/u).some(part=>created.test(part) && !/(?:не |ли |будет |чтобы )/u.test(part)))return true;
  }
  const claimsBankRefusal=/банк.{0,30}(?:вернул|отклон|отказ|запрет|заблокир|не принял|обнаруж)|(?:отклон[еия]|отказ|ошибк).{0,18}банк/u.test(normalized);
  if(!issue.rows && claimsBankRefusal)return true;
  if(!issue.rows && !issue.funds && !issue.detail.includes('остатка') && /недостаточно средств|не хватает (?:средств|денег)/u.test(normalized))return true;
  if(!issue.rows && /(?:черновик[аи]?\s+(?:готов[ы]?|создан[ы]?|подготовлен[ы]?)|(?:создал[аи]?|подготовил[аи]?|созданы?|подготовлены?)\s+(?:два |все )?черновик)/u.test(normalized))return true;
  if(issue.rows?.some(r=>r.state==='unknown') && !/(?:не удалось|неизвест|неясн|нет (?:ответа|подтверждения)|не получ|не подтвержд|не могу (?:проверить|установить)|не можем (?:проверить|установить))/u.test(normalized))return true;
  if(issue.rows?.some(r=>r.state==='insufficient_funds') && !/(?:недостат|не хватает|не хватило|не хватит)/u.test(normalized))return true;
  if(issue.rows?.length>1 && new Set(issue.rows.map(r=>r.state)).size>1){
    const mention=/(?:строк[а-я]*|позиц[а-я]*|черновик[а-я]*|перевод[а-я]*|платеж[а-я]*)\s*(?:№|номер)?\s*([1-8])|(?:^|\n)\s*([1-8])\s*[).:—–-]|(?<![а-я])(перв|втор|трет|четверт|пят|шест|седьм|восьм)[а-я]*/gu;
    const ordinals=['перв','втор','трет','четверт','пят','шест','седьм','восьм'];
    const mentions=[...normalized.matchAll(mention)];
    const states={pending:/готов|на подтверждении|ожидает|нужно подтвердить/u,insufficient_funds:/недостат|не хват/u,
      not_submitted:/не отправл|не подавал/u,confirmed:/подтвержден/u,cancelled:/отменен/u,
      rejected:/отклонил|отклонен/u,key_conflict:/расхож|отлича/u,draft_expired:/истек|истекл/u,
      session_draft_limit:/лимит/u,unknown:/не удалось|неизвест|неясн|нет ответа|не получ|не подтвержд|не могу проверить/u};
    const described=new Set();
    for(const [i,m] of mentions.entries()){
      const row=Number(m[1]||m[2])||ordinals.indexOf(m[3])+1;
      const segment=normalized.slice(m.index,mentions[i+1]?.index);
      const state=issue.rows[row-1]?.state;
      if(state && states[state]?.test(segment))described.add(row);
    }
    if(issue.rows.some(r=>!described.has(r.row)))return true;
  }
  return false;
}
