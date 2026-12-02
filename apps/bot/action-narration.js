import {decisionLabels} from './public/workspace-review-labels.js';

// Recognise model-facing envelopes by their property names. Public tables,
// code fences and JSON containing ordinary business fields are valid answers.
const contextKeys=new Set([
 'promiseCollection','payerCandidates','payerInstruction','clarificationInstruction','documentForm',
 'counterpartyForm','editableNameField','counterpartySavedByThisRequest','promiseRegisteredByThisRequest','counterpartyRequestDeclined','promiseReviewAvailable',
 'batchAwaitingDetails','quoteInstructions','reviewInstructions','previouslyReadDocumentId','ordinalRecipient','repeatDeclined'
]);
function containsContextObject(text){
 const plain=text.replace(/&quot;|&#34;|&#x22;|\\"/giu,'"');
 const fields=new Set();
 for(const [,key] of plain.matchAll(/(?:^|[{,\n])\s*["']?([a-zA-Z][a-zA-Z0-9_]*)["']?\s*:/gu)){
   if(contextKeys.has(key))return true;
   fields.add(key);
 }
 // Also catch the contents of an envelope copied without its outer key.
 return (fields.has('instruction') && fields.has('terms') && fields.has('complete') && fields.has('missing')) ||
   (fields.has('instruction') && (fields.has('bankChanged') || fields.has('confirmationButton') || fields.has('requestedTool'))) ||
   (fields.has('bankChanged') && fields.has('confirmationButton')) || (fields.has('requiredTool') && fields.has('reason')) ||
   (fields.has('verifiedTerms') && (fields.has('selectedPayee') || fields.has('transactionReference'))) ||
   (fields.has('showList') && fields.has('directorySource'));
}

const paymentInstructions = [
 /(?:упомяни|скопируй|приведи) (?:номер|идентификатор) (?:временной )?ссылки/iu,
 /(?:перечисли|сообщи|запроси|уточни) (?:только |все )?(?:отсутствующие|недостающие|незаполненные) поля/iu,
 /не переноси (?:в ответ )?(?:технические|служебные) (?:коды|токены|имена)/iu,
 /(?:упомяни|перечисли|приведи) (?:только )?(?:фактически проверенные|фактические проверенные) значения/iu,
 /задай (?:один |только один )?(?:уточняющий )?вопрос (?:пользователю|по (?:недостающим|отсутствующим) полям|об? (?:недостающих|отсутствующих) полях)/iu,
];

// These are internal field names and model-directed instructions that have appeared in visible completions.
export function containsModelInstructions(text){
 const privateInstruction=/(?:не (?:упоминай|показывай|выводи) (?:(?:служебные|технические) (?:коды|инструкции)|коды и технические названия)|нужно запросить только недостающие поля|(?:сообщи|объясни|предложи) пользователю|уточни у пользователя(?![а-яё]))/iu;
 const plain=text.replace(/[*_`]/gu,'').replace(/\s+/gu,' ');
 return paymentInstructions.some(pattern=>pattern.test(plain)) || privateInstruction.test(text) || containsContextObject(text) || /(?:тема|намерение) по классификатору|(?:классификатор(?:а|у|ом)?|классификация)\s+JeV|укажи(?:те)? лимиты перевода, которые удалось подтвердить/iu.test(text) || /\b(?:accountChoices|requestedRows|workspaceInstructions|pending_human_review|tool_calls)\b|(?:опиши|сформулируй)\s+(?:проверенный результат|следующий шаг по проверенным фактам)|(?:не используй|не показывай)\s+(?:технические термины|(?:API|служебные)[- ]имена)|ответь(?:те)?\s+пользователю\s+(?:по-русски|своими словами)/iu.test(text);
}

// Check payment clarifications only. Identifiers can be public fields on a receipt.
export function exposesPaymentInternals(text){
 return /(?<![\p{L}\p{N}_])(?:p\d+|payeeId|accountId|amountMinor)(?![\p{L}\p{N}_])|минорн[а-яё]*\s+единиц|\bminor\s+units?\b/iu.test(text);
}

// Expose only capabilities and public UI labels to the model. Tickets stay in the response to the browser.
export const paymentFieldLabels={accountId:'счёт списания',payeeId:'получатель',amountMinor:'сумма',currency:'валюта'};
export const draftActions=[decisionLabels.draft,decisionLabels.cancelAction];
export const promiseActions=[decisionLabels.promise,decisionLabels.cancelAction];

export function actionFacts({directory,selectedPayee,promiseReview,cards,decision,active,accountChoices}){
 if(decision)return decision;
 if(promiseReview)return {kind:'promiseReview',status:'awaiting_human_decision',moreFields:[],
   actions:promiseActions,credited:false,registered:false};
 if(cards.length)return {kind:'paymentReview',status:'pending_human_review',moreFields:[],
   actions:draftActions,location:'На подтверждении'};
 const remainingPaymentFields=['amountMinor','currency','accountId']
   .filter(key=>active?.[key]===undefined).map(key=>paymentFieldLabels[key]);
 if(selectedPayee)return {kind:'recipientSelected',recipient:selectedPayee.name,
   remainingPaymentFields,next:'подготовить черновик'};
 if(directory)return {kind:'directory',next:'выбрать получателя из показанного списка',
   remainingPaymentFields,submitsPayment:false,accountChoices};
 if(accountChoices)return {kind:'paymentClarification',remainingPaymentFields,accountChoices};
 return null;
}

const paymentFields='Для платежа нужны только получатель из справочника, сумма, валюта и открытый счёт списания. Проси лишь недостающие поля. '+
 'Пользователь выбирает счёт по банковскому названию. Для выбора предложи названия из accountChoices с валютами. Договор, назначение, номер счёта и реквизиты здесь не заполняются.';
function cardActions(facts){
 if(!facts?.actions?.length)return;
 if(facts.kind==='paymentReview' || facts.kind==='paymentDecision')return draftActions;
 if(facts.kind==='promiseReview' || facts.kind==='promiseDecision')return promiseActions;
}
export function narrationRules(facts){
 const base='Объясни следующий шаг своими словами по проверенным UI-фактам. Имена полей API в разговоре не используй.';
 const actions=cardActions(facts);
 if(!actions && facts?.kind==='paymentDecision')return base+' В этом чате нет черновиков, ожидающих решения.';
 if(!actions)return base+' '+paymentFields;
 const decision=actions===promiseActions?'План-поступление в карточке уже заполнено. Запись план-поступления требует нажатия человеком.':
   'Каждый черновик перевода требует отдельного решения человека в его карточке.';
 return base+' '+decision+' Если называешь кнопки, перенеси их подписи дословно из actions. Согласие текстом оставляет решение открытым.';
}

// Use the card's current label when the model refers to its cancel button.
export function canonicalCardLabels(text,facts){
 const actions=cardActions(facts);
 if(!actions)return text;
 return text.replace(/([«„“‘"'`][ \u00a0]*(?:\*\*)?)(?:Отклонить|Отказаться)((?:\*\*)?[ \u00a0]*[»“”’"'`])/giu,
   (_label,open,close)=>open+actions[1]+close)
   .replace(/\*\*(?:Отклонить|Отказаться)\*\*/giu,'**'+actions[1]+'**')
   .replace(/((?:нажмите|выберите|кнопк[ауи])\s+)(?:Отклонить|Отказаться)(?!\p{L})/giu,(_label,prefix)=>prefix+actions[1]);
}

export function unsupportedActionClaim(answer,facts){
 if(!facts)return false;
 if(facts.accountChoices && /\b(?:accountId|payeeId|amountMinor|currency)\b/iu.test(answer))return true;
 const sentences=answer.toLowerCase().replace(/ё/g,'е').split(/[.!?;\n]+/u);
 return sentences.some(part=>{
   if(/(?:не\s+(?:нуж|треб|надо|обязател|выполн|подтверж|провед|отправ|зарегистр)|не\s+могу|без\s+(?:договор|реквизит|назначен))/u.test(part))return false;
   if(/(?:выполню|проведу|отправлю|подтвержу|осуществлю|совершу)\s+(?:эт\S*\s+)?(?:операци|платеж|перевод|оплат)/u.test(part))return true;
   if(/(?:платеж|перевод|оплат[ау])\s+(?:успешно\s+)?(?:подтвержден|проведен|списан|выполнен|отправлен)/u.test(part))return true;
   if(/(?:напиш|ответь|пришли|сообщи)(?:ите|те)?\s+[«"„“]?(?:да|подтверждаю|подтверди|записать (?:обещание|план-поступление))(?![а-я])/u.test(part))return true;
   if(['promiseReview','promiseDecision'].includes(facts.kind) && /(?:(?:зарегистрирую|запишу|сохраню)\s+(?:ваше\s+)?(?:обещание|план-поступление)|(?:обещание|план-поступление)\s+(?:успешно\s+)?(?:зарегистрировано|записано|сохранено)|(?:зарегистрировал|записал|сохранил)[аи]?\s+(?:ваше\s+)?(?:обещание|план-поступление))/u.test(part))return true;
   const unsupported=/(?:договор|назначени[еяю]|реквизит|(?:номер|iban)\s+(?:вашего\s+)?счета|счет[- ]фактур|номер\s+счета)/u.test(part);
   const request=/(?:како[ейю]|каки[ейм]|что (?:написать|указать)|уточни|укажи|назови|пришли|сообщи|предостав|добавь|заполн|введи|понадоб|необход|нуж|требу|обязател|подтвердить реквизиты)/u.test(part);
   return unsupported && (request || /^\s*[-*\d.\s]*(?:\*\*)?(?:номер договора|назначение|реквизиты)/u.test(part));
 });
}
