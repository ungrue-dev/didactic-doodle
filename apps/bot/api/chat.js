import {id,proposal,specs,tools,withVerifiedToolFields} from '../bank-tool-contracts.js';
import {systemPrompt} from '../contour-prompt-parts.js';
import {emptyTransactions,unavailableBank,validStatementPeriod} from '../public/transaction-search.js';
import {retryBankRead} from '../bank-read.js';
import {identityUnp,invalidUnp,unpError} from '../public/counterparty-identity.js';
import {localPaymentIssue,draftIssue,failedDraftState,issueSummary,issueRules,ungroundedPaymentError} from '../payment-issues.js';
import {verifiedFunds,fundsDescription,groupShortfall} from '../payment-funds.js';
import {chatTiming} from '../chat-timing.js';
import {requestCompletion} from '../model-transport.js';
import {previewCompletion} from '../contour-completion.js';
import {isContour,contourEnv} from '../contour.js';
import {contourUnavailable} from '../contour-unavailable.js';
import {asksCurrentDraftStatus,bankDraftStatusText,currentDraftReference,describesDraftState,readDraftState} from '../current-draft-status.js';
import {isDocumentSelector,requestedDocumentNumbers} from '../document-selectors.js';
import {chartDateReply,isDestinationChoiceReply,refersToReadDocument,requiresDocumentContext,documentReferenceTool} from '../review-destinations.js';
import {isWorkspaceProposal,validateWorkspaceProposal,workspaceProposals,proposalInstructions,claimsWorkspaceExecution,requestedWorkspaceReview,reviewPresentation,conflatesReviewButtons} from '../workspace-proposals.js';
import {isWorkspaceRead,validateWorkspaceRead,workspaceReads,workspaceInstructions} from '../workspace-read-tools.js';
import {asksForBankDefinition,contourRecordRequest,requiredRecordFacts,documentEvidenceReply,appendDocumentEvidence,emptyRecordReply,describesEmptyRecords} from '../contour-record-reads.js';
import {containsModelInstructions,exposesPaymentInternals,actionFacts,canonicalCardLabels,draftActions,promiseActions,narrationRules,paymentFieldLabels,unsupportedActionClaim} from '../action-narration.js';
import {draftSummaryMessages,matchesDraftAmounts} from '../draft-summary.js';
import {batchCount,numberedAmountReply,numberedPaymentPlan,commonBatchReply,explicitBatchRequest,batchRows,completeRowQuotes,verifyBatch,clarificationEvidence,completeBatchEvidence} from '../batch-payments.js';
import {exactHttpsOrigins,trustedParents} from '../embed-policy.js';
import {documentAction,validDocumentRequest,humanDocumentAction,documentEnvelopeBytes,requestsDocumentForm} from '../business-documents.js';
import {invalidFloorAmount} from '../settings-proposals.js';
import {explicitPromiseCancellation} from '../promise-review-handoff.js';
import {classifyIntent} from '../jev-intent.js';
import {counterpartyIntent,counterpartyPrompt,counterpartyStatus,ungroundedCounterparty} from '../counterparty-intent.js';
import {requestsPayerDirectory,promiseDateChange,correctedPromiseDate,verifyPromiseFields} from '../promise-evidence.js';
import {claimPromiseVersion,pendingPromiseVersion,promiseDecisionKey} from '../promise-card-versions.js';
import {collectionPrompt,clarificationQuestion,inaccurateClarification,claimsPromiseSaved,claimsPromiseCard} from '../promise-collection.js';
import {promiseAction,promiseRequest,promiseEvidence,promiseRead} from '../promised-incoming.js';
import {requestedPlanColumns,containsPlanRows,bankPlanTable,incompletePlanCardNarration,mentionsPlanInstructions} from '../contour-plan-reads.js';
import {agentActions,readTool,statementSearch,exactNamedStatement,exactNamedStatementList,scopedAccountStatement,singleStatementRow,singleStatementReply} from '../agent-actions.js';
import {displayPlanTerms} from '../plan-terminology.js';
import {archiveText} from '../conversation-text.js';
import {actionLogFields} from '../public/action-log.js';
import {chatHistory,threadId} from '../chat-history.js';
import {chatMemory,MemoryChanged,MemoryUnavailable} from '../chat-memory.js';
import {boundedJson,codec,exactFields} from '../guards.js';
import {declinesRepeat,misstatesRepeatRefusal,postedOutgoing,repeatChoicesText,repeatSelection,boundPaymentTool} from '../repeat-payment.js';
import {sessionStore} from '../sessions.js';
import {createHash,createHmac, randomUUID} from 'node:crypto';

function check(ok){if(!ok)throw Error('invalid')}
function validate(name,args,partial=false){
 if(isWorkspaceRead(name))return validateWorkspaceRead(name,args);
 if(isWorkspaceProposal(name))return validateWorkspaceProposal(name,args);
 if(name==='proposeBatch'){
   check(exactFields(args,['items']) && Array.isArray(args.items) && args.items.length>=2 && args.items.length<=8);
   for(const item of args.items){
     check(item && typeof item.quote==='string' && item.quote.trim() && item.quote.length<=1200);
     const {quote,...terms}=item;validate('propose',terms,true);
   }
   return;
 }
 check(Object.hasOwn(specs,name)&&args&&typeof args==='object'&&!Array.isArray(args));
 if(name==='payees'){check(!Object.keys(args).length || (exactFields(args,['offerSelection']) && typeof args.offerSelection==='boolean'));return}
 const fields=specs[name];
 const keys=Object.keys(args);
 check(keys.every(k=>Object.hasOwn(fields,k)) && (partial || name==='transactions' || Object.keys(fields).every(k=>(name==='registerPromise' && k==='accountId') || Object.hasOwn(args,k))));
 for(const k of keys){const r=fields[k],x=args[k];check(r.pattern?typeof x==='string'&&new RegExp(r.pattern).test(x):r.enum?r.enum.includes(x):r.type==='string'?typeof x==='string' && x.length>0 && x.length<=r.maxLength:Number.isSafeInteger(x)&&x>=r.minimum&&x<=r.maximum)}
}
const completionErrors={
 auth:'OpenRouter отклонил авторизацию. Проверьте доступ ключа.',
 credits:'OpenRouter отклонил оплату. Проверьте состояние аккаунта.',
 route:'Нет доступного маршрута для выбранной модели и цены.',
 rate:'OpenRouter ограничил частоту запросов. Попробуйте позже.',
 upstream:'Помощник временно недоступен. Проверьте данные в разделе «История операций» или вернитесь к чату позже.',
 timeout:'Истекло время ожидания ответа модели.',
 network:'Не удалось соединиться с OpenRouter. Повторите запрос.',
 malformed:'Получен некорректный ответ модели. Повторите запрос.',
 rejected:'OpenRouter отклонил запрос к модели.'
};
function completionCategory(status){
 if(status===408 || status===504)return 'timeout';
 if(status>=500)return 'upstream';
 return ({401:'auth',403:'auth',402:'credits',404:'route',429:'rate'})[status]||'rejected';
}
class PaymentDirectoryUnavailable extends Error {}
class InsufficientFunds extends Error {
 constructor(detail,terms){
   super('insufficient_funds');
   this.draftCode='insufficient_funds';
   const funds=verifiedFunds(detail?.funds,terms);
   if(funds?.shortfallMinor>0)this.funds=funds;
 }
}
function recipientReference(message){
 const matches=[...message.toLowerCase().matchAll(/(?<![\p{L}\d])(перв|втор|трет|четв[её]рт|пят|шест|седьм|восьм|девят|десят(?!ь))[а-яё]*|(?<![\p{L}\d])(\d+)-(?:му|й|го|ому)(?![\p{L}\d])/gu)];
 if(!matches.length)return undefined;
 if(matches.length!==1)return -1;
 const [,word,number]=matches[0];
 return number?Number(number)-1:['перв','втор','трет','четверт','пят','шест','седьм','восьм','девят','десят'].indexOf(word.replace('ё','е'));
}
// Match identifiers as complete phrases. A category such as «мастерская» is not an identity.
function words(text){
 return text.normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
const categoryForms={мастерская:'мастерская',мастерской:'мастерская',мастерскую:'мастерская',типография:'типография',типографии:'типография',типографию:'типография',студия:'студия',студии:'студия',студию:'студия'};
const categoryPattern=Object.keys(categoryForms).join('|');
const namePattern=new RegExp('^('+categoryPattern+')(?:\\s*(?:демо\\s*)?(\\d{3}))?$','u');
function shortName(text){
 // Preserve digits exactly; only normalize punctuation used in directory names.
 const normalized=text.normalize('NFKC').toLowerCase().replace(/[«»„“”"‐‑–—-]/gu,' ').trim().replace(/\s+/gu,' ');
 const match=namePattern.exec(normalized);
 return match && {category:categoryForms[match[1]],suffix:match[2]};
}
function directoryMatches(name,payees){
 return payees.filter(p=>{
   const entry=shortName(p.name);
   return entry && entry.category===name.category && (!name.suffix || entry.suffix===name.suffix);
 });
}
function hintMatches(text,payees,pending){
 const hint=text.trim().toLowerCase();
 if(pending && /^\d{3}$/.test(hint))return payees.filter(p=>shortName(p.name)?.suffix===hint);
 if(!/^[а-яё]{5,12}$/u.test(hint))return [];
 function near(form){
   if(form.startsWith(hint))return true;
   if(Math.abs(form.length-hint.length)>1)return false;
   let i=0,j=0,diffs=0;
   while(i<form.length && j<hint.length){
     if(form[i]===hint[j]){i++;j++;continue}
     if(++diffs>1)return false;
     if(form.length>=hint.length)i++;
     if(hint.length>=form.length)j++;
   }
   return diffs+form.length-i+hint.length-j<=1;
 }
 return payees.filter(p=>Object.keys(categoryForms).some(form=>categoryForms[form]===shortName(p.name)?.category && near(form)));
}
function shortAliases(payee){
 const entry=shortName(payee.name);
 if(!entry?.suffix)return [];
 return Object.keys(categoryForms).filter(form=>categoryForms[form]===entry.category).map(form=>form+' '+entry.suffix);
}
function groundedRecipient(clause,payees,contextId){
 const input=' '+words(clause)+' ';
 if(/ (?:не|или|либо|вместо|кроме|возможно|наверное) /u.test(input))return undefined;
 const named=payees.filter(p=>{
   const brand=/«([^»]+)»/u.exec(p.name)?.[1];
   return [p.id,p.name,brand,...shortAliases(p)].filter(Boolean).some(alias=>input.includes(' '+words(alias)+' '));
 });
 if(named.length>1)return undefined;
 if(contextId){
   // Only a direct dative selection refers to the last numbered list.
   const direct=/ (?:первому|второму|третьему|четвертому|пятому|шестому|седьмому|восьмому|девятому|десятому|\d+ му)(?: получателю)? (?=(?:\d+|byn |usd |с |из |$))/u.test(input);
   return direct && !named.length ? contextId : undefined;
 }
 if(named.length!==1)return undefined;
 const payee=named[0];
 const brand=/«([^»]+)»/u.exec(payee.name)?.[1];
 const inflected=payee.name.replace(/^Мастерская /u,'мастерской ').replace(/^Типография /u,'типографии ').replace(/^Студия /u,'студии ');
 const accusative=payee.name.replace(/^Мастерская /u,'мастерскую ').replace(/^Типография /u,'типографию ').replace(/^Студия /u,'студию ');
 for(const alias of [payee.name,inflected,accusative,payee.id,brand,...shortAliases(payee)].filter(Boolean)){
   const needle=' '+words(alias)+' ';
   const pos=input.indexOf(needle);
   if(pos<0)continue;
   const before=input.slice(0,pos).trim(),after=input.slice(pos+needle.length).trim();
   const addressed=/(?:^| )(?:получателю|для|кому|в|на|переведи|отправь|кинь|оплати)$/u.test(before) || /(?:^| )\d+(?: (?:byn|usd|рублей|рубля|рубль))?$/u.test(before);
   if(addressed && /^(?:$|\d|с |со |из |на сумму |пожалуйста$|пж$|подготовь(?:те)? (?:оба|обе|все)(?: перевода| платежа| черновика)?$)/u.test(after))return payee.id;
 }
 return undefined;
}
const monetaryTerm=/(?<![\p{L}\d.,+\-−])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(USD|BYN|доллар(?:ов|а)?|бакс(?:ов|а)?|рублей|рубля|рубль)(?![\p{L}\d])/giu;
function explicitAmountMinor(clause,currency,payee){
 // Remove directory numbers before interpreting monetary terms.
 const entry=shortName(payee.name);
 const forms=Object.keys(categoryForms).filter(form=>categoryForms[form]===entry?.category);
 let text=clause;
 if(entry?.suffix){
   const alias=new RegExp('(?:демо[\\s-]*|(?:'+forms.join('|')+')\\s+)'+entry.suffix+'(?!\\d)','giu');
   text=text.replace(alias,' ');
 }
 text=text.replace(/(?:^|\s)\d+-му(?=\s)/giu,' ');
 const money=monetaryTerm;
 const matches=[...text.matchAll(money)];
 if(matches.length!==1)return undefined;
 const rest=text.replace(money,' ').replace(/(?<![\p{L}\d])p\d+(?![\p{L}\d])/giu,' ');
 if(/[\d+−]/u.test(rest) || /(?:^|\s)[-–—](?=\s|$)/u.test(rest) || /(?:^|\s)(?:от|до|около|примерно|приблизительно|максимум|минимум|больше|меньше|плюс|минус|тысяч[аи]?|миллион[а-я]*)(?=\s|$)/iu.test(rest))return undefined;
 const [,whole,fraction='',unit]=matches[0];
 const amount=Number(whole.replace(/\s/g,''))*100+Number(fraction.padEnd(2,'0'));
 if((/^(?:usd|доллар|бакс)/iu.test(unit)?'USD':'BYN')!==currency || !Number.isSafeInteger(amount) ||
    amount<proposal.amountMinor.minimum || amount>proposal.amountMinor.maximum)return undefined;
 return amount;
}
const paymentOrder=/^(?:(?:плат[её]ж|перевод)\s+(?:надо|нужен)[.,…\s]+(?:ну[,\s]+)?)?(?:(?:подготовь(?:те)?|создай(?:те)?|оформи(?:те)?)\s+(?:один\s+)?(?:плат[её]ж(?:ное\s+поручение)?|перевод|черновик(?:\s+(?:перевода|плат[её]жа))?)|(?:мне\s+)?нужна\s+плат[её]жка|(?:мне\s+)?(?:надо|нужно|хочу)\s+(?:оплатить|перевести|отправить)|оплати(?:те)?|переведи(?:те)?|отправь(?:те)?)(?=[\s,])/iu;
// Retain the other explicit fields while the user corrects an invalid amount.
// The entire remainder must still pass paymentSlots, and no amount may survive.
function unresolvedPaymentAmount(text,accounts,payees){
 const number=String.raw`\d+(?:[.,]\d+)?`;
 const unit=String.raw`(?:byn|usd|руб(?:лей|ля|ль)?|бун|доллар(?:а|ов)?)`;
 const alternative=new RegExp(String.raw`(?<![\p{L}\d.,+−-])${number}(?:\s+(${unit}))?\s+(?:или|либо)\s+${number}(?:\s+(${unit}))?(?![\p{L}\d.,])`,'iu').exec(text);
 const invalid=alternative || /(?<![\p{L}\d.,+−-])(?:[-−]\s*\d+(?:[.,]\d+)?|0+(?:[.,]0+)?)(?![\p{L}\d.,])/u.exec(text);
 if(!invalid)return;
 if(alternative?.[1] && alternative[2] && alternative[1].toLowerCase()!==alternative[2].toLowerCase())return;
 const currency=alternative?.[1] || alternative?.[2] || '';
 const rest=text.slice(0,invalid.index)+' '+currency+' '+text.slice(invalid.index+invalid[0].length);
 const fields=rest.trim()?paymentSlots(rest,accounts,payees):{};
 if(!fields || fields.amountMinor!==undefined || fields.recipientHint)return;
 return {...fields,amountUnspecified:true,amountProblem:alternative?'ambiguous_amount':'nonpositive_amount'};
}
function writtenPaymentFields(message,accounts,payees){
 const normalized=value=>value.normalize('NFKC').toLowerCase().replace(/ё/gu,'е').replace(/[«»„“”"]/gu,'"').replace(/\s+/gu,' ').trim();
 const body=normalized(message).replace(paymentOrder,'').replace(/^[\s,]*(?:пожалуйста[,\s]+)?/u,'')
   .replace(/[.!]\s*только (?:подготовь(?:те)?|черновик|на проверку)[.!]?$/u,'');
 // Consume exactly one full directory name and the entire order. Remaining
 // conditions, negatives, another name or an unrecognised amount block this path.
 const tokens=new Set(body.split(/[\s,.!]+/u));
 const candidates=payees.filter(row=>body.includes(normalized(row.name)) || tokens.has(row.id.toLowerCase()));
 if(candidates.length>1)return;
 const payee=candidates[0];
 let rest=body;
 if(payee){
   const name=body.includes(normalized(payee.name))?normalized(payee.name):payee.id.toLowerCase();
   const index=body.indexOf(name);
   if((index>0 && !/[\s,]/u.test(body[index-1])) || (index+name.length<body.length && !/[\s,.!]/u.test(body[index+name.length])))return;
   const before=body.slice(0,index).replace(/(?:^|\s)(?:получатель|получателю|контрагенту?|для)\s*[:—]?\s*$/u,' ');
   rest=(before+' '+body.slice(index+name.length)).trim();
 }
 rest=rest.replace(/(?:^|\s)на(?: сумму)? (?=\d)/u,' ').trim();
 const directory=payee?[]:payees;
 const fields=/^[,.!\s]*$/u.test(rest)?{}:paymentSlots(rest,accounts,directory) || unresolvedPaymentAmount(rest,accounts,directory);
 // paymentSlots also accepts an inflected directory category with its unique
 // number, e.g. «Типографии “Демо-123”». The whole remainder must still parse.
 if(!payee && !Object.keys(fields||{}).length)return;
 if(!fields || fields.recipientHint || (fields.amountUnspecified && !payee && !fields.payeeId))return;
 if(fields.accountId && accounts){
   const account=accounts.find(a=>a.id===fields.accountId && a.status==='open');
   if(!account)return;
   fields.currency??=account.currency;
 }
 return payee?{...fields,payeeId:payee.id}:fields;
}
// Accept only complete slot fragments. Unparsed words cannot silently change a saved payment.
function paymentSlots(text,accounts,payees){
 // A correction must discard exactly one numeric literal. Extra recipients,
 // amounts, alternatives and unknown words stay unparsed.
 const corrected=text.trim().replace(/^(?:\d{1,8}(?:[.,]\d{1,2})?(?:\s*(?:byn|usd|[кk]))?)(?:\s*(?:…|\.{2,3}|,)\s*|\s+)нет[,\s]+(?:(?:поправка|точнее|лучше)[:,\s]+)?(?=\d)/iu,'');
 const unspecified=/[.!]\s*сумму\s+(?:пока\s+)?не\s+указал[аи]?[.!]?$/iu;
 const amountUnspecified=unspecified.test(corrected);
 let rest=corrected.replace(unspecified,'').replace(/^(?:(?:нет,?\s+)?(?:лучше|пусть\s+будет)|поправка|исправление|точнее)[,:]?\s+/iu,'');
 rest=rest.replace(/\.\s*только черновик[.!]?$/iu,'').replace(/\.\s*сумма\s+(?=\d)/iu,' ');
 const recipientSelection=/^([а-яё]+)\s+(?:хочу\s+)?(?:перевести|отправить)[.!]?$/iu.exec(rest);
 if(recipientSelection)rest=recipientSelection[1];
 else rest=rest.replace(/^переведи,?\s+пожалуйста,?\s+/iu,'').replace(/^подготовь\s+(?:чек|черновик)\s+/iu,'').replace(/(?:^|\s)(?:переведи|отправь)(?=\s)/iu,' ');
 rest=rest.replace(/(?<!\p{L})(?:(?:рублей|рубля|рубль)\s+)?в\s+белорусских\s+рублях(?!\p{L})|(?<!\p{L})белорусск(?:их\s+рублей|ий\s+рубль|их\s+рубля)(?!\p{L})/giu,'BYN');
 rest=rest.replace(/(?<![\p{L}\d.,+−-])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,8})\s+руб(?:ль|ля|лей|\.?)\s+(\d{1,2})\s+коп(?:ейка|ейки|еек|\.?)(?!\p{L})/iu,
   (_,whole,minor)=>whole+','+minor.padStart(2,'0')+' BYN');
 rest=rest.replace(/(?<!\p{L})в\s+(?:долларах|баксах)(?!\p{L})/giu,'USD');
 rest=rest.replace(/(?<!\p{L})руб\.?(?!\p{L})/giu,'BYN');
 rest=rest.replace(/(?<!\p{L})сумма\s*:?\s+(?=\d)/iu,'');
 rest=rest.replace(/(?<!\p{L})сч[её]т(?:\s+списания)?\s*[:—]?\s+(основной|резервный|валютный)(?!\p{L})/iu,
   (_,name)=>'с '+{основной:'основного',резервный:'резервного',валютный:'валютного'}[name.toLowerCase()]);
 const namedSource=/^(основной|резервный|валютный)(?:\s+сч[её]т)?[.!]?$/iu.exec(rest.trim());
 if(namedSource)rest='с '+{основной:'основного',резервный:'резервного',валютный:'валютного'}[namedSource[1].toLowerCase()];
 const slots=amountUnspecified?{amountUnspecified:true}:{};
 rest=rest.replace(/(?<![\p{L}\d.,+-])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,8})(?:[.,](\d{1,2}))?\s+(?=(?:usd|byn|бун|доллар(?:а|ов)?|бакс(?:а|ов)?|рублей|рубля|рубль)(?!\p{L}))/iu,(_,whole,fraction='')=>{slots.amountMinor=Number(whole.replace(/\s/gu,''))*100+Number(fraction.padEnd(2,'0'));return ' '});
 const take=(pattern,apply)=>{rest=rest.replace(pattern,(...match)=>{apply(...match);return ' '})};
 take(/(?<![\p{L}\d])(?:с|со)\s+(?:сч[её]та\s+)?(основного|основы|резервного|валютного)(?:\s+сч[её]та)?(?!\p{L})/iu,(_,name)=>{
   slots.accountId={основы:'main',основного:'main',резервного:'reserve',валютного:'usd'}[name.toLowerCase()];
 });
 take(/(?<![\p{L}\d])(?:(?:в\s+)?(?:usd|byn)|в\s+бунах|доллар(?:а|ов)?|бакс(?:ов|а)?|byn|бун|рубль|рубля|рублей)(?!\p{L})/iu,unit=>{
   slots.currency=/^(?:(?:в\s+)?usd|доллар|бакс)/iu.test(unit)?'USD':'BYN';
 });
 // A directory suffix belongs to its category, never to the amount.
 const category=new RegExp('(?<![\\p{L}\\d])(?:получателю\\s+)?[«„“"]*('+categoryPattern+')(?:\\s+[«„“"]*(?:демо[\\s-]*)?(\\d{3})(?!\\d)[»“”"]*)?(?!\\p{L})','iu');
 take(category,(_,form,suffix)=>{
   const matches=directoryMatches({category:categoryForms[form.toLowerCase()],suffix},payees);
   if((suffix || recipientSelection) && matches.length===1)slots.payeeId=matches[0].id;
   else slots.recipientHint=matches.slice(0,2).map(p=>p.name);
 });
 take(/(?<![\p{L}\d.,+-])((?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,8})(?:[.,]\d{1,2})?)([кk])?(?![\p{L}\d]|[.,]\d)/iu,(_,amount,thousands)=>{
   const [whole,fraction='']=amount.replace(/\s/gu,'').split(/[.,]/);
   if(slots.amountMinor!==undefined){slots.amountMinor=NaN;return}
   slots.amountMinor=(Number(whole)*100+Number(fraction.padEnd(2,'0')))*(thousands?1000:1);
 });
 if(!Object.keys(slots).length || !/^[\s,.!]*$/u.test(rest) || /[,\.]\s*[,\.]/u.test(rest.trim()))return;
 if(slots.amountMinor!==undefined && (amountUnspecified || !Number.isSafeInteger(slots.amountMinor) || slots.amountMinor<1 || slots.amountMinor>proposal.amountMinor.maximum))return;
 if(slots.accountId && accounts && !accounts.some(a=>a.id===slots.accountId && a.status==='open'))return;
 return slots;
}
function continuationSlots(text,accounts,payees){
 // Standalone fragments may update an active draft. Questions, new commands,
 // conjunctions and unparsed prose always take the normal dialogue route.
 if(/(?:переведи|отправь|подготовь|перевести|отправить|черновик)/iu.test(text))return;
 if(payees.length && !text.includes('?')){
   const selection=text.trim().replace(/^(?:поправка|точнее|нет[, ]+лучше)[:,\s]+/iu,'');
   const recipient=words(selection.replace(/^получател[ью]\s*[:—-]?\s+/iu,''));
   const unp=identityUnp(selection.replace(/^получател[ью]\s*[:—-]?\s+/iu,''));
   const matches=payees.filter(p=>words(p.name)===recipient || p.id===recipient || (unp && p.unp===unp));
   if(matches.length===1)return {payeeId:matches[0].id};
   const terms=writtenPaymentFields(selection,accounts,payees);
   if(terms?.payeeId)return terms;
 }
 const changeSource=/^(?:(?:нет|точнее|поправка)[,:]?\s+(?:не\s+)?(?:со?\s+|сч[её]т|основн|резервн|валютн)|не\s+(?:со?\s+|основн|резервн|валютн)|со?\s+другого(?:\s+сч[её]та)?|(?:измени|поменяй)\s+сч[её]т)/iu.test(text.trim());
 const reply=text.trim()
   .replace(/^(?:тогда[,\s]+|да,\s*|нет,\s*)/iu,'')
   .replace(/^не\s+(?:основной|резервный|валютный)(?:\s+сч[её]т)?[,\s]+а\s+(?=(?:основной|резервный|валютный))/iu,'')
   .replace(/^не\s+со?\s+(?:основного|основы|резервного|валютного)(?:\s+сч[её]та)?[,\s]+а\s+(?=со?\s+)/iu,'')
   .replace(/;\s*(?=сумма\s*:?\s+\d)/iu,' ')
   .replace(/^(?:поменяй|измени|исправь)(?:\s+сумму)?\s+на\s+(?=\d)/iu,'');
 const fields=paymentSlots(reply,accounts,payees);
 if(!fields && changeSource && !text.includes('?'))return {requiresAccount:true};
 // An unresolved explicit correction revokes the old field; later answers must not revive it.
 if(!fields && !text.includes('?') && /^(?:(?:поправка|точнее|нет[, ]+лучше)[:,\s]+)?получатель\s*[:—]\s*\S/iu.test(text.trim()))return {recipientHint:[]};
 if(!fields && /^(?:нет[, ]+(?:пусть будет|лучше)|поправка|исправь сумму|точнее|сумма вместо прежней)[,:\s]+/iu.test(text.trim()) &&
   /\d/u.test(text) && !/(?:получател|сч[её]т|назначени|дату)/iu.test(text))return {amountUnspecified:true};
 const named=shortName(text);
 if(fields?.recipientHint && named){
   const found=directoryMatches(named,payees);
   if(found.length===1){delete fields.recipientHint;fields.payeeId=found[0].id}
 }
 return fields;
}
function directoryDigest(rows){return createHash('sha256').update(JSON.stringify(rows.map(p=>p.id))).digest('hex')}
function savedPayeeOffer(directory,operation){
 return {listId:directory.listId,count:directory.payees.length,digest:directoryDigest(directory.payees),until:directory.expiresAt,...(operation?{operation,questionId:directory.questionId}:{})};
}
function payeeDirectory(payees){
 const rows=payees.map(({id:payeeId,name,unp})=>{
   check(typeof payeeId==='string' && new RegExp(id.pattern).test(payeeId) && typeof name==='string' && name.length>0 && name.length<=100);
   return {id:payeeId,name,...(unp?{unp}:{})};
 });
 check(new Set(rows.map(p=>p.id)).size===rows.length);
 return {listId:randomUUID(),expiresAt:Date.now()+120000,payees:rows};
}
function transactionPage(records){
 const page={transactions:[],omitted:records.length};
 for(const record of records){
   page.transactions.push(record);page.omitted--;
   if(Buffer.byteLength(JSON.stringify(page))>4000){page.transactions.pop();page.omitted++;break}
 }
 return page;
}
export function makeHandler(config=process.env, request=fetch){
 let env;
 try { env=contourEnv(config) } catch { return contourUnavailable }
 let store;
 return async function handler(req,res){
 const timingStarted=performance.now();
 let timing;
 res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
 let record,archiveOwner,reviewChat,workspaceReview,payerQuestionId,payerDirectory,counterpartyTurn,counterpartyForm;
 let replayPromise=false,conversation=[],promiseInputs=[],priorPromiseBinding,promiseBinding,paymentTrail=[],awaitingTransfer=false,transferInterrupted=false,lastPaymentQuestion=false,lastReview,lastReviewGuide,reviewReminder,savedTransfer,transferUpdate,reference,refUpdate;
 const actions=agentActions();
 const reviewedKeys=[];
 let replay,requestProof,originalBinding,lastDraftProof,staleCollectionClear=false,collectionStopped=false;
 const send=async(status,data)=>{
   if(typeof data.message==='string')data={...data,message:displayPlanTerms(data.message)};
   if(typeof data.error==='string')data={...data,error:displayPlanTerms(data.error)};
   if(data.error)data={...data,source:'system'};
   if(actions.events.length)data={...data,...actionLogFields(actions.events)};
   if(record){
     try{
       const saved=await record(data);
       if(!saved)data={...data,historySaved:false,historyError:'archive_limit'};
       else if(status!==200)data={...data,historySaved:true};
     }catch{data={...data,historySaved:false}}
   }
   if(data.workspaceReview && data.historySaved===false){
     const {workspaceReview:discard,...rest}=data;
     data={...rest,source:'system',code:'review_archive_unavailable',error:'Не удалось сохранить предложение в чате. Подготовьте его ещё раз.'};
     status=503;
   }
   const payload=JSON.stringify(data);
   if(timing)res.setHeader('Server-Timing',timing.header());
   res.statusCode=status;res.end(payload);
 };
 try{
 const origin=new URL(env.APP_ORIGIN);check(origin.protocol==='https:'||origin.hostname==='127.0.0.1');
 const acceptedOrigins=[origin.origin,...exactHttpsOrigins(env.APP_ORIGIN_ALIASES)];
 if(req.method!=='POST'||!acceptedOrigins.includes(req.headers.origin)||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return send(403,{error:'Запрос отклонён.'});
 const tooLarge=()=>send(413,{error:'Слишком большой запрос. Максимальный размер PDF — 2 МиБ.'});
 if(Number(req.headers['content-length'])>documentEnvelopeBytes)return tooLarge();
 let raw=req.body;
 if(raw===undefined){
   const chunks=[];let size=0;
   for await(const chunk of req){const bytes=Buffer.from(chunk);size+=bytes.length;if(size>documentEnvelopeBytes)return tooLarge();chunks.push(bytes)}
   raw=Buffer.concat(chunks).toString('utf8');
 }
 if(Buffer.isBuffer(raw))raw=raw.toString('utf8');
 const bytes=Buffer.byteLength(typeof raw==='string'?raw:JSON.stringify(raw));
 if(bytes>documentEnvelopeBytes)return tooLarge();
 const body=typeof raw==='string'?JSON.parse(raw):raw;check(body && typeof body==='object');
 if(body.action!=='createDocument')check(bytes<=8192);
 const isChat=body.action==='chat',prepare=body.action==='prepareIncoming';
 const newDocument=isChat && typeof body.message==='string' && requestsDocumentForm(body.message);
 if(isChat)timing=chatTiming(timingStarted);
 if(!(env.SESSION_SECRET?.length>=32))return send(503,{code:'session_key_missing',error:'Сервис сессий отключён. Настройте серверный ключ подписи сессий.'});
 const tokens=codec(env.SESSION_SECRET);
 const openReview=body.action==='openWorkspaceReview',applyReview=body.action==='applyWorkspaceReview';
 const started=performance.now();
 // The browser may disconnect, but a long completion never expires our bank or archive access.
 const client=new AbortController();
 if(isChat)res.once?.('close',()=>{if(!res.writableEnded)client.abort()});
 const actionDeadline=isChat?undefined:AbortSignal.timeout(18000);
 const scopedRequest=(url,options={})=>{
   const limit=actionDeadline ?? AbortSignal.timeout(18000);
   return request(url,{...options,signal:options.signal?AbortSignal.any([limit,options.signal]):limit});
 };
 const refreshPayees=body.action==='refreshPayeeDirectory';
 let payeeHistory;
 const overview=body.action==='getOverview';
 const createCounterparty=body.action==='createCounterparty';
 const createPayee=createCounterparty && body.purpose==='payee';
 const promiseDecision=['acceptPromise','declinePromise'].includes(body.action);
 const floorAction=body.action==='getFloors'||body.action==='setFloor';
 const historyAction=['listChats','newChat','getChat','openArchive'].includes(body.action);
 if(isChat)check(Object.keys(body).every(k=>['action','message','requestId','chatId','selection','payerQuestionId'].includes(k)) && (!Object.hasOwn(body,'payerQuestionId') || (threadId(body.chatId) && !body.selection && threadId(body.payerQuestionId) && /^плательщик:\s*\S/iu.test(body.message))) && (!Object.hasOwn(body,'selection') || (threadId(body.chatId) && body.selection && exactFields(body.selection,['listId','id']) && threadId(body.selection.listId) && typeof body.selection.id==='string' && new RegExp(id.pattern).test(body.selection.id))) && (!Object.hasOwn(body,'chatId') || threadId(body.chatId)) && (!Object.hasOwn(body,'requestId') || (typeof body.requestId==='string' && /^[a-f0-9-]{36}$/i.test(body.requestId)))&&typeof body.message==='string'&&body.message.trim()&&body.message.length<=1200);
 else if(openReview||applyReview)check(exactFields(body,applyReview?['action','chatId','reviewId','confirmed']:['action','chatId','reviewId']) &&
   threadId(body.chatId) && threadId(body.reviewId) && (!applyReview||body.confirmed===true));
 else if(createCounterparty){
   const fields=['action','name','requestId','confirmed'];
   if(createPayee){fields.push('purpose','chatId','listId');check(threadId(body.chatId) && threadId(body.listId))}
   check(exactFields(body,fields) && threadId(body.requestId) && body.confirmed===true);
   if(typeof body.name==='string' && invalidUnp(body.name))return send(400,{error:unpError});
   if(typeof body.name!=='string' || !body.name.trim() || body.name.trim().length>80 || /[\u0000-\u001f\u007f]/u.test(body.name))
     return send(400,{error:'Укажите УНП или наименование контрагента до 80 символов.'});
 }
 else if(refreshPayees)check(exactFields(body,['action','chatId','questionId']) && threadId(body.chatId) && threadId(body.questionId));
 else if(overview)check(exactFields(body,['action']));
 else if(historyAction){
   const withThread=body.action==='getChat'||(body.action==='openArchive' && Object.hasOwn(body,'chatId'));
   const fields=withThread?['action','chatId']:['action'];
   if(Object.hasOwn(body,'includeIndex')){check(body.action==='openArchive' && withThread && body.includeIndex===false);fields.push('includeIndex')}
   if(Object.hasOwn(body,'cursor')){check(['getChat','listChats'].includes(body.action) && Number.isSafeInteger(body.cursor) && body.cursor>=0 && (body.action==='listChats' || body.cursor<=100));fields.push('cursor')}
   check(exactFields(body,fields) && (!withThread||threadId(body.chatId)));
 }
 else if(documentAction(body.action)){
   const content=body.action==='createDocument' && body.attachment?.contentBase64;
   if(typeof content==='string' && Buffer.byteLength(content,'base64')>2*1024*1024)return tooLarge();
   check(validDocumentRequest(body));
 }
 else if(floorAction){
   if(body.action==='getFloors')check(exactFields(body,['action']));
   else check(exactFields(body,['action','accountId','currency','floorMinor']) && typeof body.accountId==='string' && ['BYN','USD'].includes(body.currency) && (body.floorMinor===null || Number.isSafeInteger(body.floorMinor) && body.floorMinor>=0));
 }
 else if(promiseDecision)check(exactFields(body,['action','ticket']));
 else if(body.action==='editOptions')check(exactFields(body,['action','ticket']));
 else if(body.action==='replaceDraft'){
   check(exactFields(body,['action','ticket','terms']));
   validate('propose',body.terms);
 }
 else if(promiseAction(body.action))check(promiseRequest(body));
 else if(prepare)check(exactFields(body,['action']));
 else check(['confirm','cancel','incoming'].includes(body.action)&&exactFields(body,['action','ticket']));
 const cookies=(req.headers.cookie||'').split(';').map(c=>c.trim());
 const getCookie=name=>cookies.find(c=>c.startsWith(name+'='))?.slice(name.length+1);
 const issued=[];
 function issue(name,value,age){
   const flags=origin.protocol==='https:'
     ? (trustedParents(env).length ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Strict; Secure')
     : 'SameSite=Strict';
   issued.push(name+'='+value+'; HttpOnly; '+flags+'; Path=/; Max-Age='+age);
   res.setHeader('Set-Cookie',issued.length===1?issued[0]:issued);
 }
 const conversationBinding=scope=>createHmac('sha256',env.SESSION_SECRET).update('conversation-payment:'+scope).digest('hex');
 if(historyAction || refreshPayees || openReview || applyReview || (isChat && body.chatId)){
   let owner;
   const token=getCookie('varchive');
   if(token)owner=tokens.open(token,'archive').sid;
   if(!owner && body.action==='newChat')owner=randomUUID();
   if(!owner)return body.action==='listChats'||(body.action==='openArchive'&&!body.chatId)?send(200,{chats:[]}):send(404,{error:'Чат не найден.'});
   issue('varchive',tokens.seal({sid:owner,kind:'archive',until:Date.now()+31536000000}),31536000);
   const history=chatHistory(env,scopedRequest,owner,timing);archiveOwner=owner;
   let currentBinding;
   const sessionCookie=getCookie('vsession');
   if(body.chatId && sessionCookie){
     try{currentBinding=conversationBinding(tokens.open(sessionCookie,'session').sid+':'+body.chatId)}catch{/* An expired bank session cannot restore a previous question. */}
   }
   if(refreshPayees){
     if(!currentBinding)return send(409,{code:'choice_unavailable',error:'Банковская сессия этого поручения истекла.'});
     payeeHistory=history;
   }
   if(openReview || applyReview){
     if(!await history.hasWorkspaceReview(body.chatId,body.reviewId))return send(404,{code:'review_unavailable',error:'Предложение не найдено в этом чате.'});
   }
   if(body.action==='openArchive'){
     if(!body.chatId)return send(200,await history.list(0,100));
     const result=await history.read(body.chatId,0,body.includeIndex!==false,true,currentBinding);
     return result?send(200,result):send(404,{error:'Чат не найден.'});
   }
   if(body.action==='listChats')return send(200,await history.list(body.cursor||0));
   if(body.action==='newChat'){
     const chat=await history.create();
     check(chat);return send(200,{chat});
   }
   if(body.action==='getChat'){
     const result=await history.read(body.chatId,body.cursor||0,false,false,currentBinding);
     return result?send(200,result):send(404,{error:'Чат не найден.'});
   }
   if(isChat){
     const requestId=body.requestId || randomUUID();
     payerQuestionId=requestId;
     let payeeQuestion;
     if(body.selection){
       const snapshot={};
       if(currentBinding)await chatMemory(env,scopedRequest,tokens.open(sessionCookie,'session').sid+':'+body.chatId,snapshot,timing);
       const offer=snapshot.payeeOffer;
       payeeQuestion=offer?.listId===body.selection.listId && offer.until>Date.now()?offer.questionId:'expired';
     }
     // Use the turn accepted by the atomic write. A replica read immediately afterwards can lag.
     const accepted=await history.accept(body.chatId,requestId,body.message,body.payerQuestionId,currentBinding,payeeQuestion,true);
     if(accepted===-4)return send(409,{code:'choice_unavailable',error:'Список устарел. Откройте список получателей заново.'});
     if(accepted===-3)return send(409,{code:'payer_question_changed',error:'В этом чате уже другой вопрос. Откройте актуальный список плательщиков.'});
     if(accepted===-1)return send(404,{error:'Чат не найден.'});
     if(accepted===-2)return send(409,{code:'request_changed',error:'С этим идентификатором уже принято другое сообщение.'});
     if(accepted===0)return send(409,{code:'archive_limit',error:'В чате сохранено 100 пар сообщений. Создайте новый чат.'});
     requestProof=createHmac('sha256',env.SESSION_SECRET).update(JSON.stringify([body.chatId,requestId,body.message,
       body.selection?.listId??null,body.selection?.id??null,body.payerQuestionId??null])).digest('hex');
     record=response=>history.append(body.chatId,requestId,body.message,response,(response.draft||response.drafts)?null:transferUpdate,refUpdate,reviewReminder,lastReviewGuide,promiseBinding,counterpartyTurn,
       reviewedKeys.length?{binding:originalBinding,requestProof,keys:reviewedKeys}:undefined,
       isContour(env) && originalBinding && response.source==='system' && (body.selection || lastPaymentQuestion ||
         paymentOrder.test(body.message.trim()) || actions.events.some(event=>/^(?:terms|draft)_/u.test(event)))
         ?{binding:originalBinding,requestProof}:undefined);
     if(typeof accepted!=='string')throw new MemoryUnavailable();
     const window=await history.conversation(body.chatId,requestId,body.message,accepted);
     if(window.retryProof && (window.retryProof.binding!==currentBinding || window.retryProof.requestProof!==requestProof)){
       record=undefined;return send(409,{code:'request_changed',error:'Повторите исходный запрос в той же банковской сессии.'});
     }
     replay=window.replay;lastDraftProof=window.lastDraftProof;staleCollectionClear=window.retryOrEarlierTurn;
     collectionStopped=window.collectionStopped;
     if(replay){
       record=undefined;
       const sameInput=replay.proof?replay.proof.requestProof===requestProof:replay.user===body.message;
       if(!sameInput)return send(409,{code:'request_changed',error:'Повторите исходный запрос без изменений.'});
       if(!currentBinding || (replay.proof && replay.proof.binding!==currentBinding))
         return send(409,{code:'draft_unavailable',error:'Исходная банковская сессия недоступна.'});
     }
     replayPromise=window.replayPromise;
     conversation=window.messages;promiseInputs=window.promiseInputs;priorPromiseBinding=window.promiseBinding;savedTransfer=window.transferContext;paymentTrail=window.paymentTrail;awaitingTransfer=window.awaitingTransfer;transferInterrupted=window.transferInterrupted;lastPaymentQuestion=window.lastPaymentQuestion;lastReview=window.lastReview;lastReviewGuide=window.lastReviewGuide;reference=window.reference;

   }
 }
 const cookie=getCookie('vsession');
 let identity;
 if(cookie)try{identity=tokens.open(cookie,'session')}catch(error){if(!(isChat && body.chatId) && !openReview && !applyReview)throw error}
 if((openReview||applyReview) && !identity)return send(404,{code:'review_unavailable',error:'Исходная банковская сессия недоступна.'});
 let sid=identity?.sid,until=identity?.until??Date.now()+86400000;
 const card=refreshPayees||createCounterparty||openReview||applyReview||documentAction(body.action)||isChat||prepare||historyAction||overview||floorAction||promiseAction(body.action)?undefined:tokens.open(body.ticket,promiseDecision?'promise':body.action==='incoming'?'incoming':'draft');
 if(card)check(card.sid===sid);
 const base=new URL(env.BANK_URL);check(base.protocol==='https:'||(base.protocol==='http:'&&base.hostname==='127.0.0.1'));
 const protectedModel=isContour(env);
 // Clearing the conversation's incomplete order is distinct from cancelling a bank draft.
 const stopCollection=isChat && protectedModel && !body.selection && /^(?:(?:я )?передумал[аи]?[,.!]?\s+)?(?:пожалуйста[, ]+)?(?:отмени(?:те)?|прекрати(?:те)?|останови(?:те)?) (?:подготовку|оформление|сбор (?:данных|реквизитов)(?: для)?)(?: (?:этого|текущего|моего))? (?:перевода|плат[её]жа)(?:,? пожалуйста)?[.!]?$/iu.test(body.message.trim().replace(/\s+/gu,' '));
 const key=env.OPENROUTER_API_KEY?.trim() || env.OPEN_ROUTER_API_KEY?.trim();
 let complete;
 if(isChat){
   if(protectedModel){
     try{complete=previewCompletion(env,request,timing.recordModelProtocol)}
     catch{return send(503,{code:'model_config_missing',error:'Помощник временно недоступен. Обратитесь к администратору.'})}
   }else{
     if(!key)return send(503,{code:'model_key_missing',error:'Модель отключена. Настройте серверный ключ OpenRouter.'});
     complete=(body,signal)=>requestCompletion(request,key,body,signal);
   }
 }
 const bankKeyMissing={code:'bank_key_missing',error:'Сервис банка отключён. Настройте серверный ключ доступа к банку.'};
 if(!sid && !(env.BANK_SERVICE_KEY?.length>=32))return send(503,bankKeyMissing);
 let db,session;
 try{
   db=await (store??=sessionStore(env));
   session=sid && await db.get(sid);
 }catch{
   store=undefined;
   return send(503,{code:'session_store_unavailable',error:'Хранилище банковских сессий недоступно. Проверьте подключение к хранилищу.'});
 }
 const readBankResponse=async(path,token,payload,extra={})=>{
   const url=new URL('/v1/'+path,base);
   const headers={Authorization:'Bearer '+token,...extra};
   if(env.VERCEL_ENV==='preview' || env.VERCEL_ENV==='production'){
     check(base.protocol==='https:' && base.href===base.origin+'/' && url.origin===base.origin);
     const identity=req.headers['x-vercel-oidc-token'];
     check(typeof identity==='string' && identity.length>0);
     headers['x-vercel-trusted-oidc-idp-token']=identity;
   }
   // The dashboard can still display its other cards if the optional chart stalls.
   const response=await scopedRequest(url,{method:payload===undefined?'GET':'POST',
     headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(payload),redirect:'error',
     ...(path==='monthly-cashflow'?{signal:AbortSignal.timeout(6000)}:{})});
   if(path==='drafts' && [400,401,403,404,409,422].includes(response.status)){
     const detail=await boundedJson(new Response(response.body),2048).catch(()=>({}));
     if(detail?.error==='insufficient_funds')throw new InsufficientFunds(detail,payload);
     throw Object.assign(new Error(),{draftCode:['draft_expired','key_conflict','session_draft_limit'].includes(detail?.error)?detail.error:'rejected'});
   }
   if(path.startsWith('promise-reviews/') && response.status===409){
     await response.body?.cancel();
     throw Object.assign(new Error(),{editCode:'promise_decided'});
   }
   if(path.endsWith('/replace') && !response.ok && response.status<500){
     const detail=await boundedJson(new Response(response.body),2048);
     if(detail?.error==='insufficient_funds')throw new InsufficientFunds(detail,payload);
     const unavailable=['already_confirmed','draft_cancelled','draft_expired','replacement_conflict','replacement_unavailable','route_missing'].includes(detail.error);
     throw Object.assign(new Error(),{editCode:unavailable?'draft_unavailable':'edit_invalid'});
   }
   if(/^(?:drafts\/[^/]+\/(?:confirm|cancel)|demo\/incoming)$/u.test(path) && [400,401,403,404,409,422].includes(response.status)){
     const detail=await boundedJson(new Response(response.body),2048).catch(()=>({}));
     if(detail?.error==='insufficient_funds')throw new InsufficientFunds(detail);
     const bankReason={already_confirmed:'Банк сообщает, что перевод уже подтверждён. Проверьте его в истории операций.',
       draft_expired:'Срок черновика истёк.',draft_cancelled:'Черновик уже отменён.'};
     throw Object.assign(new Error(),{decisionError:Object.hasOwn(bankReason,detail?.error)?bankReason[detail.error]: 'Банк отклонил запрос. Проверьте текущее состояние в истории операций.'});
   }
   if(path==='documents' && payload && !response.ok){
     const detail=await boundedJson(new Response(response.body),2048).catch(()=>({}));
     throw Object.assign(Error('Document creation failed'),{bankStatus:response.status,documentCode:detail?.error});
   }
   if(!response.ok){await response.body?.cancel();throw Object.assign(Error('Bank request failed'),{bankStatus:response.status,retryAfter:response.headers.get('retry-after')})}
   if(path==='documents')return boundedJson(response,256*1024);
   if(path.startsWith('documents/') && path.endsWith('/attachment'))return boundedJson(response,documentEnvelopeBytes);
   return boundedJson(response,(path==='transactions'||path.startsWith('transactions?'))?512000:path==='promises'?256000:64000);
 };
 async function bankRequest(...args){
   const finish=timing?.begin('bank');
   try{return await readBankResponse(...args)}finally{finish?.()}
 }
 if(!session){
   if(refreshPayees)return send(409,{code:'choice_unavailable',error:'Банковская сессия этого поручения истекла.'});
   if(replay)return send(409,{code:'draft_unavailable',error:'Исходная банковская сессия недоступна.'});
   if(body.action==='createDocument')return send(409,{error:'Банковская сессия истекла. Откройте раздел «Документы» ещё раз.'});
   if(body.action==='readDocumentFile')return send(404,{error:'Файл не найден в этой сессии.'});
   if(createCounterparty)return send(409,{error:'Банковская сессия истекла. Откройте список плательщиков заново.'});
   if(openReview||applyReview)return send(404,{code:'review_unavailable',error:'Исходная банковская сессия недоступна.'});
   until=Date.now()+86400000;
   check(['listDocuments','chat','prepareIncoming','newChat','getFloors','getOverview','listPromises','addPromise'].includes(body.action));
   if(!(env.BANK_SERVICE_KEY?.length>=32))return send(503,bankKeyMissing);
   sid=randomUUID();await db.reserve?.(sid);
   session=await bankRequest('sessions',env.BANK_SERVICE_KEY,{});
   check(session.sessionId && session.sessionToken && session.proposalToken);
   await db.put(sid,session);
   issue('vsession',tokens.seal({sid,kind:'session',until}),86400);
 }
 const bank=async(path,payload,extra)=>{
   const token=payload===undefined?session.sessionToken:session.proposalToken;
   const load=()=>bankRequest(path,token,payload,extra);
   if(payload!==undefined || (path!=='accounts' && path!=='payees'))return load();
   try{return await retryBankRead(load,{signal:actionDeadline||client.signal,retryRequestTimeout:true})}
   catch{throw new PaymentDirectoryUnavailable()}
 };
 const paymentDirectory=()=>Promise.all([bank('accounts'),bank('payees')]);
 if(refreshPayees){
   const save=await chatMemory(env,scopedRequest,sid+':'+body.chatId,session,timing);
   const checkpoint=await payeeHistory.payeeQuestion(body.chatId,body.questionId,conversationBinding(sid+':'+body.chatId));
   if(!checkpoint)return send(409,{code:'choice_unavailable',error:'В этом чате уже другой вопрос. Откройте актуальный список получателей.'});
   const {payees}=await bank('payees'),directory={...payeeDirectory(payees),questionId:body.questionId};
   await save({...session,payeeOffer:savedPayeeOffer(directory,checkpoint.operation)});
   return send(200,{payeeDirectory:directory});
 }
 if(archiveOwner && body.chatId)reviewChat=workspaceProposals(env,scopedRequest,archiveOwner,body.chatId,session.sessionId,until,path=>bank(path),timing);
 if(openReview||applyReview){
   try{
     const issueIncoming=key=>tokens.seal({sid,kind:'incoming',key,until:Math.min(until,Date.now()+300000)});
     return send(200,await reviewChat.open(body.reviewId,applyReview,bank,issueIncoming));
   }catch(error){return send(error.status||503,{code:error.code||'review_unavailable',error:error.status?error.message:'Не удалось проверить предложение. Попробуйте позже.'})}
 }
 if(createCounterparty){
   const name=body.name.trim(),key=body.requestId;
   if(!(env.BANK_APPROVAL_KEY?.length>=32))return send(503,{error:'Банк временно не может принять нового контрагента.'});
   const expires=Date.now()+60000;
   let saveOffer;
   if(createPayee){
     saveOffer=await chatMemory(env,scopedRequest,sid+':'+body.chatId,session,timing);
     if(session.payeeOffer?.listId!==body.listId || !(session.payeeOffer.until>Date.now()))return send(409,{error:'Список получателей устарел. Откройте его заново.'});
     if(session.payeeOffer.questionId){
       const owner=getCookie('varchive') && tokens.open(getCookie('varchive'),'archive').sid;
       const authorized=owner && await chatHistory(env,scopedRequest,owner,timing).payeeQuestion(body.chatId,session.payeeOffer.questionId,conversationBinding(sid+':'+body.chatId));
       if(!authorized)return send(409,{error:'В этом чате уже другой вопрос.'});
     }
   }
   const target=(createPayee?'payment-payee:create:':'promise-payer:create:')+createHash('sha256').update(name).digest('hex');
   const signature=createHmac('sha256',env.BANK_APPROVAL_KEY).update(JSON.stringify([session.sessionId,target,key,expires])).digest('hex');
   try{
     const result=await bank('promise-payers',{name,...(createPayee?{purpose:'payee'}:{}),approval:{expires,signature}},{'Idempotency-Key':key});
     check(typeof result.payer?.name==='string' && result.payer.name.trim());
     if(createPayee){
       const payee=result.payee;
       check(typeof payee?.id==='string' && new RegExp(id.pattern).test(payee.id) && typeof payee.name==='string');
       const payeeOffer={...session.payeeOffer,addedId:payee.id,until:Date.now()+120000};
       await saveOffer({...session,payeeOffer});
       return send(200,{payee});
     }
     return send(200,{counterparty:{name:result.payer.name,...(result.payer.unp?{unp:result.payer.unp}:{})}});
   }catch(error){
     if(error.bankStatus===400)return send(400,{error:'Банк не принял данные. Проверьте УНП или наименование контрагента.'});
     if(error.bankStatus===409)return send(409,{error:'Запрос уже использован для другого контрагента. Откройте форму заново.'});
     return send(503,{error:'Не удалось получить подтверждение банка. Попробуйте сохранить ещё раз.'});
   }
 }
 if(documentAction(body.action)){
   try{return send(200,await humanDocumentAction({body,bank,tokens,sid,bankSessionId:session.sessionId,approvalKey:env.BANK_APPROVAL_KEY}))}
   catch(error){
     if(body.action==='readDocument' && error.bankStatus===404)return send(404,{error:'Документ не найден в этой сессии.'});
     if(body.action==='createDocument' || body.action==='readDocumentFile'){
       const status=[400,403,404,409,413,422].includes(error.bankStatus)?error.bankStatus:503;
       const reasons={document_file_quota:'С этим PDF вложения превысят 4 МиБ на демосессию. Выберите меньший файл или добавьте текст.',
         document_limit:'В этой демосессии уже добавлено 50 документов.',session_storage_limit:'Для документа не хватает места в этой демосессии.',
         key_conflict:'С этой попыткой сохранения уже связан другой документ. Откройте список и проверьте запись.',
         invalid_pdf:'Банк не смог прочитать PDF. Проверьте файл.',invalid_filename:'Выберите PDF с обычным именем файла до 120 символов.'};
       if(Object.hasOwn(reasons,error.documentCode))return send(status,{error:reasons[error.documentCode]});
       const messages={400:'Проверьте реквизиты документа и формат PDF.',403:'Действие с документом недоступно.',404:'Файл не найден в этой сессии.',409:'Список документов изменился. Откройте его и проверьте запись.',413:'Выберите PDF размером до 2 МиБ.',422:'Проверьте реквизиты документа и формат PDF.'};
       return send(status,{error:messages[status]||'Банк временно недоступен. Попробуйте позже.'});
     }
     if(error.bankStatus>=500)return send(503,{error:'Банк временно недоступен. Откройте документ заново, чтобы проверить результат.'});
     return send(409,{error:'Не удалось получить или подтвердить эту версию документа. Откройте документ заново, чтобы проверить статус.'});
   }
 }
 if(overview){
   const [accountData,promises,ledger,directory,monthlyCashflow]=await Promise.all([
     bank('accounts'),bank('promises'),bank('transactions'),bank('payees'),
     bank('monthly-cashflow').catch(()=>null)
   ]);
   const names=new Map(directory.payees.map(p=>[p.id,p.name]));
   const transactions=[...ledger.transactions].sort((a,b)=>b.at.localeCompare(a.at)).slice(0,4)
     .map(tx=>({...tx,payeeName:names.get(tx.payeeId)||tx.payeeId}));
   const month=promises.periods.find(p=>p.kind==='month');
   return send(200,{customer:accountData.customer,monthlyCashflow,accounts:accountData.accounts.filter(a=>a.status==='open'),
     transactions,today:promises.today,zone:promises.zone,through:month.endInclusive,
     expected:promises.records.filter(r=>r.status==='open' && r.dueDate>=promises.today && r.dueDate<=month.endInclusive)});
 }
 if(promiseDecision){
   const decision=body.action==='acceptPromise'?'accept':'decline';
   if(card.version && !await claimPromiseVersion(env,scopedRequest,card,decision,timing))return send(409,{code:'promise_version_closed',error:'Эта версия карточки уже изменена или закрыта. Проверьте актуальные условия.'});
   const terms=card.terms;
   const fingerprint=createHash('sha256').update(JSON.stringify([terms.payer,terms.amountMinor,terms.currency,terms.date,...(Object.hasOwn(terms,'accountId')?[terms.accountId]:[])])).digest('hex');
   const target='promise-review:'+decision+':'+card.key+':'+fingerprint;
   const expires=Math.min(card.until,Date.now()+60000);
   check(env.BANK_APPROVAL_KEY?.length>=32);
   const signature=createHmac('sha256',env.BANK_APPROVAL_KEY).update(JSON.stringify([session.sessionId,target,card.key,expires])).digest('hex');
   const result=await bank('promise-reviews/'+card.key+'/'+decision,{terms,approval:{expires,signature}},{'Idempotency-Key':card.key});
   return send(200,result);
 }
 if(floorAction){
   const {accountId,currency,floorMinor}=body;
   return send(200,await bank('balance-floors',body.action==='getFloors'?undefined:{accountId,currency,floorMinor}));
 }
 if(promiseAction(body.action)){
   try{return send(200,await bank(...promiseRequest(body)))}catch(error){
     if(error.bankStatus>=500 || error instanceof TypeError || error.name==='TimeoutError'){
       return send(503,{code:'bank_unavailable',error:'Банк временно недоступен. Перед повтором обновите список план-поступлений и проверьте запись.'});
     }
     return send(409,{error:'Не удалось сохранить или загрузить план-поступления. Проверьте поля и обновите список.'});
   }
 }
 const command=isChat && /^\/повтор(?:\s+([\s\S]*))?$/iu.exec(body.message.trim());
 const memoryScope=body.chatId?sid+':'+body.chatId:sid;
 originalBinding=conversationBinding(memoryScope);
 const draftRequestKey=(requestId,index)=>createHmac('sha256',env.SESSION_SECRET).update(JSON.stringify(['draft',memoryScope,requestId,index])).digest('hex');
 if(replay){
   // Older turns have the same bank idempotency index, but no stored key list.
   const byTurn=()=>Array.from({length:8},(_,index)=>draftRequestKey(body.requestId,index));
   async function readKeys(keys){
     const query=new URLSearchParams({chatId:body.chatId});
     for(const key of keys)query.append('key',key);
     const result=await bank('pending-drafts?'+query);
     check(Number.isSafeInteger(result.matched) && Array.isArray(result.drafts));
     return result;
   }
   try{
     let result=await readKeys(replay.proof?.keys??byTurn());
     if(!replay.proof && !result.matched && replay.previousOperation?.binding===originalBinding && replay.previousOperation.operation){
       result=await readKeys([draftRequestKey(replay.previousOperation.operation,0)]);
     }
     actions.events.push('status_read');
     const now=Date.now();
     const cards=result.drafts.filter(d=>threadId(d.id) && d.status==='pending' && Number.isSafeInteger(d.expiresAt) && d.expiresAt>now)
       .map(draft=>({draft,ticket:tokens.seal({sid,kind:'draft',key:draft.id,draftId:draft.id,until:Math.min(draft.expiresAt,until)})}));
     if(!cards.length)return send(200,{source:'system',error:'По этому запросу нет черновиков, ожидающих подтверждения.'});
     actions.events.push('awaiting_confirmation');
     return send(200,{source:'bank',message:cards.length===1?'Банк вернул действующий черновик.':'Банк вернул действующие черновики.',...(cards.length===1?cards[0]:{drafts:cards})});
   }catch{return send(503,{code:'draft_status_unknown',error:'Не удалось заново проверить черновики. Повторите запрос.'})}
 }
 const saveMemory=isChat?await chatMemory(env,scopedRequest,memoryScope,session,timing):null;
 async function remember(data){
   if(stopCollection && staleCollectionClear)return;
   await saveMemory(data);
   session=data;
 }
 async function review(args,account,payee,requestId,i,includeClosed=false){
       const draftKey=draftRequestKey(requestId,i);
       const finish=actions.begin('draft_unknown');
       let draft;
       try{draft=await bank('drafts',args,{'Idempotency-Key':draftKey,'X-Check-Draft-Funds':'1',...(body.chatId?{'X-Source-Chat':body.chatId}:{})})}catch(error){
         if(error.draftCode)finish('draft_rejected');
         throw error;
       }
       if(includeClosed && ['confirmed','cancelled'].includes(draft.status)){
         check(Object.keys(proposal).every(k=>draft[k]===args[k]));
         finish('status_read');return {closed:{id:draft.id,status:draft.status}};
       }
       const card=reviewCard(draft,args,account,payee);
       reviewedKeys.push(draftKey);
       finish('draft_created');actions.events.push('awaiting_confirmation');
       return card;
 }
 function reviewCard(draft,args,account,payee){
       check(Object.keys(proposal).every(k=>draft[k]===args[k]) && draft.status==='pending' && typeof draft.id==='string' && new RegExp(id.pattern).test(draft.id));
       return {draft:{...draft,accountName:account.name,payeeName:payee.name},ticket:tokens.seal({sid,kind:'draft',key:draft.id,draftId:draft.id,until:Date.now()+300000})};
 }
 if(body.action==='editOptions'||body.action==='replaceDraft'){
   const path='drafts/'+card.draftId;
   const [{accounts},{payees}]=await paymentDirectory();
   const open=accounts.filter(a=>a.status==='open');
   if(body.action==='editOptions'){
     const existing=await bank(path);
     if(existing.status!=='pending'||existing.expiresAt<=Date.now())return send(409,{code:'draft_unavailable',error:'Черновик уже закрыт или истёк.'});
     return send(200,{accounts:open.map(({id,name,currency})=>({id,name,currency})),payees:payees.map(({id,name})=>({id,name}))});
   }
   const terms=body.terms;
   const account=open.find(a=>a.id===terms.accountId && a.currency===terms.currency);
   const payee=payees.find(p=>p.id===terms.payeeId);
   if(!account||!payee)return send(422,{code:'edit_invalid',error:'Проверьте получателя и валюту открытого счёта.'});
   const key=createHmac('sha256',env.SESSION_SECRET).update(JSON.stringify(['replace',sid,card.draftId])).digest('hex');
   const revision=await bank(path+'/replace',terms,{'Idempotency-Key':key,'X-Check-Draft-Funds':'1'});
   check(revision.id!==card.draftId);

   return send(200,reviewCard(revision,terms,account,payee));
 }
 if(body.action==='prepareIncoming')return send(200,{ticket:tokens.seal({sid,kind:'incoming',key:randomUUID(),until:Date.now()+300000})});
 if(['confirm','cancel','incoming'].includes(body.action)){
   const incoming=body.action==='incoming';check(incoming?card.kind==='incoming':card.kind==='draft'&&card.draftId);
   const path=incoming?'demo/incoming':'drafts/'+card.draftId+'/'+body.action;
   let payload={};
   if(body.action!=='cancel'){
     check(env.BANK_APPROVAL_KEY?.length>=32);
     const target=incoming?'incoming':'confirm:'+card.draftId;
     const expires=Date.now()+60000;
     const signature=createHmac('sha256',env.BANK_APPROVAL_KEY).update(JSON.stringify([session.sessionId,target,card.key,expires])).digest('hex');
     payload={approval:{expires,signature}};
   }
   try{return send(200,{receipt:await bank(path,payload,{'Idempotency-Key':card.key})})}
   catch(error){
     if(error instanceof InsufficientFunds)throw error;
     if(error.decisionError)return send(400,{code:'decision_rejected',error:error.decisionError});
     return send(400,{code:'decision_unknown',error:'Результат действия не удалось проверить. Перед повтором откройте историю операций и раздел «На подтверждении».'});
   }
 }
 function amountChoices(accounts,payees){
   const input=body.message;
   if(!/^(?:переведи|отправь|подготовь)\s/iu.test(input) || /[?;]|\sи\s|\n/iu.test(input))return;
   const matches=[...input.matchAll(monetaryTerm)];
   if(matches.length!==2)return;

   const recipientText=input.replace(/(?<=USD|BYN)\s+(?:или|либо)\s+(?=\d)/iu,' ');
   const payee=payees.find(p=>p.id===groundedRecipient(recipientText,payees));
   if(!payee)return;
   // Only quotation marks inside one exact directory-name span belong to the recipient.
   const namesInQuotes=[payee.name,payee.name.replace('«','„').replace('»','“'),payee.name.replace('«','“').replace('»','”')];
   const displayed=namesInQuotes.find(name=>input.includes(name));
   if(/["'«»„“”‘’]/u.test(displayed?input.replace(displayed,' '):input))return;
   const currency=/^(?:usd|доллар|бакс)/iu.test(matches[0][3])?'USD':'BYN';
   const choices=matches.map((_,i)=>{
     const other=matches[1-i];
     return explicitAmountMinor(input.slice(0,other.index)+input.slice(other.index+other[0].length),currency,payee);
   });
   if(!choices.every(Number.isSafeInteger) || choices[0]===choices[1])return;

   const names={main:/основн|\bmain\b/iu,reserve:/резервн|\breserve\b/iu,usd:/валютн|\busd\b/iu,archive:/архивн|\barchive\b/iu};
   const named=accounts.filter(a=>names[a.id]?.test(input.replace(monetaryTerm,' ')));
   if(!named.length && /(?:^|\s)(?:с|со|из)\s|сч[её]т/iu.test(input))return;
   const sources=named.length?named:accounts.filter(a=>a.status==='open' && a.currency===currency);
   if(sources.length!==1 || sources[0].status!=='open' || sources[0].currency!==currency)return;
   return {payeeId:payee.id,accountId:sources[0].id,currency,choices,until:Date.now()+120000,key:randomUUID()};
 }
 const binding=originalBinding;
 const resumeRequested=/^продолж(?:и|им)(?: этот)? перевод[.!]?$/iu.test(body.message.trim());
 const continuePayment=!collectionStopped && (!transferInterrupted || resumeRequested);
 let active=continuePayment && session.collection?.until>Date.now()?session.collection:null;
 const verified=continuePayment && savedTransfer?.binding===binding?{...savedTransfer.terms,...(savedTransfer.requiresAccount && {requiresAccount:true})}:null;
 const outstanding=active || (awaitingTransfer?verified:null);
 let fragment=continuationSlots(body.message,null,[]);
 if(!stopCollection && !fragment && outstanding && (!outstanding.payeeId || /^(?:получател[ью]|поправка|точнее|нет[, ]+лучше)(?:[,:—\s]|$)/iu.test(body.message.trim())) && !body.selection && !body.message.includes('?')){
   const {payees}=await bank('payees');
   fragment=continuationSlots(body.message,null,payees);
 }
 if(!active && awaitingTransfer && verified && fragment && !body.selection){
   active={...verified,key:savedTransfer.operation};
 }
 const ordinal=recipientReference(body.message);
 const target=session.listedUntil>Date.now()?session.recipients?.[ordinal]:undefined;
 let selectedPayee;
 if(body.selection){
   const offer=session.payeeOffer;
   if(offer?.until>Date.now() && offer.listId===body.selection.listId){
     const {payees}=await bank('payees');
     const page=payees.slice(0,offer.count);
     const original=offer.ids?.includes(body.selection.id) || (offer.digest && offer.digest===directoryDigest(page) && page.some(p=>p.id===body.selection.id));
     if(original || offer.addedId===body.selection.id)selectedPayee=payees.find(p=>p.id===body.selection.id);
   }
   if(!selectedPayee || body.message!=='Выбираю получателя: '+selectedPayee.name+' ('+selectedPayee.id+')')return send(409,{code:'choice_unavailable',error:'Список устарел. Запросите актуальный справочник.'});
   if(offer.operation){
     if(!verified || savedTransfer.operation!==offer.operation || verified.payeeId)return send(409,{code:'choice_unavailable',error:'Условия поручения уже изменились.'});
     active={...verified,key:offer.operation};
   }
   active={...active,payeeId:selectedPayee.id,key:active?.key||randomUUID(),until:Date.now()+120000};
   delete active.recipientHint;delete active.confirmPayee;
 }
 const selectedMissing=selectedPayee?Object.keys(proposal).filter(key=>active[key]===undefined):undefined;
 if(selectedMissing?.length){
   // The click is verified user input even when the subsequent model summary fails.
   await remember({...session,collection:active,payeeOffer:undefined});
   const terms=Object.fromEntries(Object.keys(proposal).filter(key=>active[key]!==undefined).map(key=>[key,active[key]]));
   transferUpdate={binding,operation:active.key,terms,...(active.requiresAccount && {requiresAccount:true})};
   actions.events.push('terms_incomplete');
 }
 // The archive identifies the immediately preceding card. Its short-lived bank context
 // belongs to this exact chat and banking session, including after switching tabs.
 const recentReview=body.chatId && session.reviewContext?.bankSessionId===session.sessionId &&
   session.reviewContext.until>Date.now()?session.reviewContext:undefined;
 if(replayPromise){
   if(recentReview?.kind!=='promise' || recentReview.version!==body.requestId || !await pendingPromiseVersion(env,scopedRequest,{...recentReview,sid},timing))
     return send(409,{code:'promise_version_closed',error:'Эта версия карточки уже изменена или закрыта. Проверьте актуальные условия.'});
   const {key,version,terms,until,accountName}=recentReview;
   actions.events.push('promise_preview');
   return send(200,{source:'system',message:'Проверьте карточку план-поступления.',promiseReview:{terms,ticket:tokens.seal({kind:'promise',sid,key,version,terms,until}),...(accountName?{accountName}:{})}});
 }
 const previousPlan=lastReview==='promise' && recentReview?.kind==='promise'?recentReview:undefined;
 const chartReference=lastReview==='workspace:cashflow' && recentReview?.kind==='cashflow' && chartDateReply(body.message)
   ?{kind:'cashflow',accountId:recentReview.accountId,currency:recentReview.currency}:undefined;
 const priorPromise=body.chatId?(priorPromiseBinding===binding?promiseInputs:[]):session.promiseInputs||[];
 if(!body.chatId && priorPromise.length)conversation=priorPromise.map(content=>({role:'user',content}));
 const counterparty=!command && !body.selection && !body.payerQuestionId && counterpartyIntent(body.message,session.counterpartyName);
 counterpartyTurn=Boolean(counterparty);
 if(session.counterpartyName)await remember({...session,counterpartyName:undefined});
 const newPromise=!counterparty && !command && !body.selection && !/^плательщик:/iu.test(body.message.trim()) && promiseEvidence([body.message]);
 const promiseMessages=counterparty?priorPromise:[...(newPromise?[]:priorPromise),body.message];
 let collection=!stopCollection && !command && !body.selection && (newPromise || (priorPromise.length?promiseEvidence(promiseMessages):null));
 let promiseToday,revisedDate;
 const changeDate=previousPlan && !newPromise && !counterparty && !command && !body.selection && promiseDateChange(body.message);
 if(collection || changeDate){
   // Resolve yearless and relative dates against the actual bank's calendar.
   ({date:promiseToday}=await bank('promise-reviews?date='+encodeURIComponent('сегодня')));
   check(typeof promiseToday==='string' && /^\d{4}-\d{2}-\d{2}$/u.test(promiseToday));
   if(changeDate)revisedDate=correctedPromiseDate(changeDate,previousPlan.terms.date,promiseToday);
   collection=revisedDate?{terms:{...previousPlan.terms,date:revisedDate},missing:[],ambiguous:[],complete:true}:promiseEvidence(promiseMessages,promiseToday);
 }
 if(counterparty && collection?.complete)collection=null;
 if(counterparty && !counterparty.declined){
   counterpartyForm={name:counterparty.name,mode:collection?'promise':'standalone',...(counterparty.identityChoices && {identityChoices:counterparty.identityChoices}),...(collection && payerQuestionId?{questionId:payerQuestionId}:{})};
 }
 const jev=await classifyIntent({env,request,key,message:body.message,
   context:priorPromise.length && active?'both':priorPromise.length?'promise':active?'payment':'none',signal:client.signal,timing});
 async function rememberPromise(){
   if(body.chatId || (!collection && !session.promiseInputs))return;
   const pending=collection && !promiseReview?promiseMessages.filter(text=>!requestsPayerDirectory(text)).map(s=>archiveText(s,'user').slice(0,240)).slice(-4):undefined;
   await remember({...session,promiseInputs:pending});
 }
 if(newPromise && session.repeatChoice)await remember({...session,repeatChoice:undefined});
 const pending=session.repeatChoice;
 const declinedRepeat=!stopCollection && !collection && !command && !body.selection && declinesRepeat(body.message,Boolean(pending));
 if(declinedRepeat && pending)await remember({...session,repeatChoice:undefined});
 const choice=!stopCollection && !counterparty && !declinedRepeat && !collection && !command && !body.selection && pending && (!pending.answered || (body.requestId && pending.answered===body.requestId)) ? pending : undefined;
 const repeating=Boolean(command || choice);
 const selector=command?.[1]?.trim() ?? choice?.selector ?? '';
 let repeatStep=repeating?'transactions':undefined, selected, nextChoice;
 async function findRepeat(logSearch=false){
   const [{transactions},{payees}]=await Promise.all([
     logSearch?readTool(actions,'transactions',{},bank):bank('transactions'),
     logSearch?readTool(actions,'payees',{},bank):bank('payees')
   ]);
   return {result:repeatSelection(transactions,payees,selector,choice,body.message),payees};
 }
 let writtenFields,writtenTerms,extendsPayment=false;
 if(!counterparty && !collection && !repeating && !declinedRepeat && !body.selection && paymentOrder.test(body.message.trim()) && !explicitBatchRequest(body.message)){
   const [{accounts},{payees}]=await paymentDirectory();
   writtenFields=writtenPaymentFields(body.message,accounts,payees);
   if(writtenFields && Object.keys(proposal).every(key=>writtenFields[key]!==undefined) &&
      accounts.some(a=>a.id===writtenFields.accountId && a.currency===writtenFields.currency)){
     writtenTerms=writtenFields;active={...writtenTerms,key:body.requestId||randomUUID()};
   }else if(writtenFields && outstanding){
     // A second imperative can answer the pending question (e.g. after a recipient click).
     // Only borrow fields when the message supplies missing terms and contradicts none.
     const supplied=Object.keys(proposal).filter(key=>writtenFields[key]!==undefined);
     extendsPayment=supplied.some(key=>outstanding[key]===undefined) &&
       supplied.every(key=>outstanding[key]===undefined || outstanding[key]===writtenFields[key]);
     if(extendsPayment && !active)active={...verified,key:savedTransfer.operation};
   }
 }
 const messages=[systemPrompt('Ты помощник учебного банка. Отвечай по-русски своими словами. Название ожидаемой оплаты — план-поступление, раздел — «План-поступления». Пользователь может описать ту же оплату словами «мне обещали». Имена контрагентов и цитаты сохраняй дословно. Используй историю этого чата для понимания фрагментов и исправлений. Для банковских фактов вызывай инструменты. При новом поручении или уточнении вызывай collect с режимом start или update, чтобы проверить текущие поля. Валюта открытого счёта из verifiedTerms уже проверена. Не спрашивай её повторно; при полных проверенных условиях вызови propose. Если условий недостаточно, спроси только о недостающем. При просьбе об оплате без получателя вызови payees с offerSelection:true и попроси выбрать из показанного справочника. После выбора используй точный ID. Используй только справочник и не запрашивай реквизиты. Для одного платежа с полными условиями используй propose. Предложение и подтверждение различны: только человек может подтвердить в интерфейсе. Ранее показанные карточки редактируются в интерфейсе. История сама по себе не разрешает создавать черновики. Для списка план-поступлений вызови promises. Для прогноза поступлений за неделю или месяц вызови incomeForecast. По заявлению о план-поступлении уточни отсутствующие сведения, после чего вызови registerPromise для подготовки карточки. План-поступление регистрирует только человек отдельным нажатием «Записать план-поступление». Даже после слова «да» в чате не заявляй о регистрации и не записывай план-поступление. Дата регистрации берётся из слов пользователя. При вопросах о данных не изменяй их. Формулируй итог по фактическим результатам своими словами. Коды validation и статусы объясняй по-русски. draft_status_unknown означает, что результат не удалось проверить; not_submitted означает, что запрос не отправлялся.', workspaceInstructions, proposalInstructions,
   'Для нескольких отдельных платежей используй proposeBatch одним вызовом со всеми строками. Для каждой укажи quote из requestedRows или её дословный фрагмент с суммой. Общие реквизиты могут быть названы один раз. Сверь ID по справочнику. Сумма после «по» относится ко всем только при явном общем условии. При неизвестных полях опусти их и вызови proposeBatch со всеми строками. По результату проверки уточни номер строки и недостающие сведения. Для короткого уточнения по batchAwaitingDetails повтори все исходные quote и добавь к аргументам строки уточнённые поля. Каждый черновик подтверждается отдельно.'),...conversation,{role:'system',content:JSON.stringify({selectedPayee:selectedPayee?{id:selectedPayee.id,name:selectedPayee.name}:undefined,ordinalRecipient:target,transactionReference:reference?.binding===binding?{accountId:reference.accountId,id:reference.id}:undefined,verifiedTerms:active?Object.fromEntries(Object.keys(proposal).filter(k=>active[k]!==undefined).map(k=>[k,active[k]])):verified})},{role:'user',content:body.message}];
 if(declinedRepeat)messages.splice(-1,0,{role:'system',content:JSON.stringify({repeatDeclined:true,newDrafts:0,existingPaymentsChanged:false,
   instruction:'Пользователь отказался повторять перевод. Коротко подтверди, что повтор пропущен. Пользователь не просил оформить другой платёж или отменить уже существующие переводы.'})});
 const unresolvedBatch=session.batchEvidence;
 const savedBatch=!counterparty && !collection && unresolvedBatch && (!unresolvedBatch.answered || unresolvedBatch.answered===body.requestId)?unresolvedBatch:null;
 if(savedBatch)messages.splice(-1,0,{role:'system',content:JSON.stringify({batchAwaitingDetails:{item:savedBatch.item,quotes:savedBatch.spans.map(([start,length])=>savedBatch.text.slice(start,start+length))}})});
 const commonFollow=savedBatch && commonBatchReply(savedBatch,body.message);
 const numberedReply=numberedAmountReply(savedBatch,body.message);
 const batchText=numberedReply?savedBatch.text:commonFollow?savedBatch.text+'\n'+body.message:body.message;
 const needsBatch=!counterparty && !collection && !repeating && !body.selection && Boolean(numberedReply || commonFollow || explicitBatchRequest(body.message));
 const requestedCount=needsBatch?batchCount(batchText):0;
 const batchOverLimit=requestedCount>8;
 let batchDirectory,numberedPlan;
 if(batchOverLimit){
   messages.splice(-1,0,{role:'system',content:JSON.stringify({validation:'batch_limit',requested:requestedCount,maximum:8,draftCreated:false})});
 }else if(needsBatch){
   const [{accounts},{payees}]=await paymentDirectory();
   numberedPlan=numberedPaymentPlan(batchText,accounts,payees,writtenPaymentFields,numberedReply?savedBatch:null,numberedReply);
   batchDirectory={accounts,payees,rows:numberedPlan?.rows??batchRows(batchText,accounts,payees,groundedRecipient,explicitAmountMinor)};
   messages.splice(-1,0,{role:'system',content:JSON.stringify({
     requestedTool:'proposeBatch',requestedRows:batchDirectory.rows,sourceAccounts:accounts.map(({id,name,currency,status})=>({id,name,currency,status})),
     recipientDirectory:payees.map(({id,name})=>({id,name})),
     quoteInstructions:'Скопируй каждую строку requestedRows по порядку, включая её quote и проверенные поля. В одном предложении quote может быть одной суммой; при явном «по» строки могут иметь одинаковую цитату. Для неполных полей используй только подтверждённые в сообщении сведения.'
   })});
 }
 const previousDocument=session.lastReadDocument;
 const recentDocument=body.chatId && previousDocument?.until>Date.now() && previousDocument.bankSessionId===session.sessionId;
 const referringToDocument=refersToReadDocument(body.message) && (!requiresDocumentContext(body.message) || recentDocument);
 const readReference=referringToDocument && recentDocument
   ?{kind:'document',lastReadId:previousDocument.id,readRevision:previousDocument.revision}:undefined;
 const offeredDestination=session.destinationChoice;
 const destinationChoice=offeredDestination?.until>Date.now() && isDestinationChoiceReply(body.message,offeredDestination)
   ?{kind:offeredDestination.kind,ids:offeredDestination.ids,...(offeredDestination.kind==='document' && offeredDestination.mode?{mode:offeredDestination.mode}:{}),...(offeredDestination.kind==='cashflow'?{date:offeredDestination.date}:{})}:undefined;
 if(offeredDestination || (previousDocument && !readReference))await remember({...session,destinationChoice:undefined,lastReadDocument:readReference?previousDocument:undefined});
 let reviewRoute=counterparty?undefined:chartReference?{name:'reviewDestination',kind:'cashflow'}:referringToDocument?{name:'reviewDestination',kind:'document'}:destinationChoice?{name:'reviewDestination',kind:destinationChoice.kind}:requestedWorkspaceReview(body.message);
 const negativeFloor=reviewRoute?.name==='prepareBalanceFloor' && invalidFloorAmount(body.message);
 if(negativeFloor){
   reviewRoute=undefined;
   messages.splice(-1,0,systemPrompt('Пользователь указал отрицательный порог. Порог допускает только ноль или положительную сумму. Объясни это, предложи уточнить сумму; действий в банке нет.'));
 }
 if(reviewRoute?.name==='registerPromise')reviewRoute=undefined;
 if(reviewRoute)collection=null;
 if(collection){
   if(collection.complete)reviewRoute={name:'registerPromise'};
   if(!counterparty?.declined && (collection.missing.includes('payer') || counterpartyForm)){
     payerDirectory={payers:[],source:'unavailable',requested:requestsPayerDirectory(body.message),...(payerQuestionId?{questionId:payerQuestionId}:{})};
     try{
       const {payers}=await bank('promise-payers');
       if(Array.isArray(payers) && payers.every(row=>typeof row?.name==='string')){
         payerDirectory={...payerDirectory,payers:payers.map(({name,unp})=>({name,...(unp?{unp}:{})})),source:'bank'};
       }
     }catch(error){if(client.signal.aborted)throw error}
   }
   if(!counterparty)messages.splice(-1,0,{role:'system',content:JSON.stringify(collectionPrompt(collection,payerDirectory))});
   if(!collection.complete)promiseBinding=binding;
 }

 if(newDocument)messages.splice(-1,0,{role:'system',content:JSON.stringify({documentForm:{mode:'create'},saved:false,signed:false,
   instruction:'Предложи нажать «Открыть форму документа». В ней вводятся название, дата и текст или прикрепляется PDF. Тип документа выбирать не требуется. Сохранение и подпись требуют отдельных действий пользователя.'})});
 if(counterparty)messages.splice(-1,0,{role:'system',content:JSON.stringify(counterpartyPrompt(counterpartyForm))});
 if(reviewRoute && reviewRoute.name!=='registerPromise')messages.splice(-1,0,{role:'system',content:JSON.stringify({
   requestedTool:reviewRoute.name,kind:reviewRoute.kind,offeredChoice:destinationChoice,...(chartReference?{previouslySelectedAccount:chartReference}:{}),
   ...(referringToDocument && protectedModel?{selected:Boolean(readReference)}:referringToDocument?{previouslyReadDocumentId:readReference?.lastReadId??null,
     reviewInstructions:'Запрошен только переход к форме просмотра документа. Решение о подписи, отправке или отмене принимает человек в интерфейсе. Используй kind=document. Если ID неизвестен, опусти id: банк вернёт варианты. Подписывает исключительно пользователь.'}:{}),
   instruction:'Пользователь явно запросил действие. Вызови указанный инструмент для проверки по данным банка. Описывай карточку только после её подготовки.'
 })});
 let keepBatchEvidence=false;
 const documentsRead=new Map();
 let lastDocumentMissing=false;
 const readWorkspace=workspaceReads(actions,async path=>{
   const result=await bank(path);
   if(body.chatId && path==='documents/'+result?.id && /^[a-z][a-z0-9-]{0,40}$/u.test(result.id) && /^[a-f0-9]{64}$/u.test(result.revision))
     documentsRead.set(result.id,result.revision);
   return result;
 },body.message);
 if(repeating)messages.splice(-1,0,systemPrompt('Пользователь повторяет проведённый исходящий платёж. Вызови transactions без фильтра. Для selected вызови transactionReference в режиме repeat с указанными ID, затем при sufficient вызови propose с точными verifiedTerms. При clarify_once задай один вопрос и перечисли варианты по порядку с номерами и ID. При unresolved, no_matching_payment, history_changed или недоступных условиях объясни результат без нового вопроса. Сообщай о черновике только после pending_human_review. Формулируй ответ своими словами.'));
 const selectedReady=selectedMissing?.length===0;
 let readyToPropose=selectedReady || Boolean(writtenTerms),serverDraftResult;
 let collectedThisTurn=Boolean(writtenTerms) || selectedReady, cards=[], sealed=negativeFloor || batchOverLimit || Boolean(collection && !collection.complete), checkedRecipient, accountRows;
 const cardData=()=>cards.length===1?cards[0]:cards.length?{drafts:cards}:{};
 let paymentReport;
 let paymentIssue=batchOverLimit?localPaymentIssue({validation:'batch_limit'}):null;
 if(selectedMissing?.length){
   paymentIssue=localPaymentIssue({missingFields:selectedMissing.map(key=>paymentFieldLabels[key])});
   sealed=true;
 }
 const allCardsReady=()=>cards.length>0 && !paymentIssue &&
   (!paymentReport || paymentReport.rows.length===cards.length && paymentReport.rows.every(row=>row.state==='pending'));
 function sendVerifiedCards(){
   const amount=cards.length===1?new Intl.NumberFormat('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2}).format(cards[0].draft.amountMinor/100)+' '+cards[0].draft.currency:null;
   const message=amount?'Черновик на '+amount+' готов. Проверьте карточку и подтвердите перевод.':
     'Черновики готовы. Проверьте и подтвердите каждый перевод отдельно.';
   return send(200,{source:'bank',message,...cardData()});
 }
 async function sendPaymentResult(data){
   if(data.error && allCardsReady())return sendVerifiedCards();
   const rows=paymentIssue?.rows?.filter(row=>row.funds);
   if(paymentIssue?.funds)data={...data,funds:paymentIssue.funds};
   else if(rows?.length)data=paymentIssue.rows.length===1?{...data,funds:rows[0].funds}:
     {...data,fundsRows:rows.map(({row,funds})=>({row,funds}))};
   if(directory && !cards.length){
     if(payerQuestionId && transferUpdate?.operation && !transferUpdate.terms.payeeId)directory.questionId=payerQuestionId;
     directory.expiresAt=Date.now()+120000;
     await remember({...session,payeeOffer:savedPayeeOffer(directory)});
     return send(200,{...data,payeeDirectory:directory});
   }
   return send(200,data);
 }
 async function sendPromiseQuestion(){
   await rememberPromise();
   return send(200,{code:'promise_clarification',error:clarificationQuestion(collection),...(payerDirectory?{payerDirectory}:{})});
 }
 async function sendPromiseStatus(){
   await rememberPromise();
   const error=promiseReview?'Проверьте карточку. Для регистрации нажмите «Записать план-поступление».':
     decision?.kind==='promiseDecision'?'Решение принимается в открытой карточке план-поступления.':'Карточка план-поступления ещё не подготовлена.';
   return send(200,{code:'promise_review_status',error,...(promiseReview?{promiseReview}:{})});
 }
 async function sendCounterpartyResult(narrative){
   if(counterpartyForm && !counterpartyForm.name)await remember({...session,counterpartyName:counterpartyForm.identityChoices??true});
   await rememberPromise();
   return send(200,{...narrative,...(counterpartyForm?{counterpartyForm}:{}),...(payerDirectory?{payerDirectory}:{})});
 }
 let verifiedDraftState;
 const sendDraftState=()=>send(200,{source:'bank',message:bankDraftStatusText(verifiedDraftState)});
 const providerFailure=(code,error)=>{
   if(protectedModel){
     if(['model_route','model_credits','model_auth'].includes(code))error='Помощник временно недоступен. Обратитесь к администратору.';
     else error=error.replace('OpenRouter','Сервис модели');
   }
   if(verifiedDocument && code.startsWith('model_'))return send(200,{source:'bank',message:documentEvidenceReply(recordRequest,verifiedDocument)});
   if(code.startsWith('model_')){
     if(emptyRecordMessage)return send(200,{source:'bank',message:emptyRecordMessage});
     if(workspaceReview?.preview.kind==='reviewPromise' && workspaceReview.preview.mode==='cancel'){
       const {buttonLabel,finalButton}=reviewPresentation(workspaceReview.preview);
       return send(200,{source:'bank',workspaceReview,message:'Чтобы проверить план-поступление, нажмите «'+buttonLabel+'». Отмену можно подтвердить в форме кнопкой «'+finalButton.label+'».'});
     }
     if(verifiedDraftState)return sendDraftState();
     if(verifiedAccountSelection)return send(200,{source:'bank',message:accountQuestion()});
     if(verifiedPlanRows)return send(200,{source:'bank',message:bankPlanTable(verifiedPlanRows,planColumns)});
     if(selectedMissing?.length && paymentIssue?.missingFields?.length){
       const notice=code==='model_malformed'?'':'Помощник временно недоступен. ';
       return sendPaymentResult({source:'bank',message:notice+'Получатель '+selectedPayee.name+' ('+selectedPayee.id+') выбран. '+paymentIssue.next});
     }
     if(decision?.bankStatus)return send(200,{source:'bank',message:decision.bankStatus});
     if(promiseReview)return sendPromiseStatus();
     if(counterparty)return sendCounterpartyResult({code:'counterparty_form_status',error:counterpartyStatus(counterpartyForm)});
     if(collection && !collection.complete)return sendPromiseQuestion();
   }
   const outcomes=paymentIssue?.rows || paymentReport?.rows;
   if(code==='model_malformed' && (paymentIssue?.funds || outcomes?.length &&
      outcomes.every(row=>!['unknown','rejected'].includes(row.state)))){
     return sendPaymentResult({...cardData(),source:'bank',message:issueSummary(paymentIssue || paymentReport)});
   }
   if(code==='model_malformed' && paymentIssue?.missingFields?.length && paymentIssue.draftRequestSent===false && !paymentReport && !cards.length){
     return sendPaymentResult({source:'bank',message:paymentIssue.next});
   }
   if(paymentIssue || paymentReport || cards.length){
     const verified=paymentIssue || paymentReport || draftIssue(cards.map(c=>({status:c.draft.status})),cards.length);
     // A provider failure after a write is never permission to replay the payment.
     const providerNotice=error.replace(/\s*Повторите (?:запрос|попытку позже)\./gu,'');
     return sendPaymentResult({...cardData(),code,error:providerNotice+' '+issueSummary(verified)});
   }
   if(directory)return code==='model_malformed'
     ? sendPaymentResult({source:'bank',message:'Выберите получателя из банковского справочника.'})
     : sendPaymentResult({code,error});
   return promiseReview || workspaceReview
     ? send(200,{...(promiseReview?{promiseReview}:{}),...(workspaceReview?{workspaceReview}:{}),code,error})
     : send(503,{code,error});
 };
 const unavailableRead=()=>providerFailure('bank_read_unavailable',unavailableBank);
 let hasWorkspaceResult=false;
 const feedback=(calls,result)=>{for(const c of calls)messages.push({role:'tool',tool_call_id:c.id,content:JSON.stringify(result)})};
 let retriedToolFormat=false, directory, promiseReview, accountChoices;
 const standaloneName=shortName(body.message);
 const asksAmountAndPayee=/^(?:переведи(?:те)?|отправь(?:те)?)\s+(?:мне\s+)?(?:деньги|денег)[.!?]?$/iu.test(body.message.trim());
 const barePayment=!repeating && !body.selection && /^(?:оплати|переведи(?:те)? (?:деньги|денег)|подготовь плат[её]ж)[.!]?$/iu.test(body.message.trim());
 // A bare number can answer the pending amount question only while it is still the active question.
 if(session.amountChoice && body.chatId && !lastPaymentQuestion)await remember({...session,amountChoice:undefined});
 const amountChoice=session.amountChoice?.until>Date.now()?session.amountChoice:null;
 const choiceReply=amountChoice && /^(\d{1,8}(?:[.,]\d{1,2})?)(?:\s*(USD|BYN|доллар(?:ов|а)?|бакс(?:ов|а)?|рублей|рубля|рубль))?[.!]?$/iu.exec(body.message.trim());
 const resumesPayment=Boolean(active && resumeRequested);
 const acceptsPayee=Boolean(active?.confirmPayee && /^да[.!]?$/iu.test(body.message.trim()));
 const namesCandidate=Boolean(active?.recipientHint?.length && /^да,\s+/iu.test(body.message.trim()));
 const onlyAccount=fragment && Object.keys(fragment).length===1 && fragment.accountId;
 const accountAfterStop=protectedModel && collectionStopped && !body.selection &&
   !counterparty && !collection && !repeating && !reviewRoute && !needsBatch && onlyAccount;
 const collecting=!accountAfterStop && !stopCollection && !declinedRepeat && !collection && !repeating && !body.selection && Boolean(
   choiceReply || resumesPayment || acceptsPayee || namesCandidate || asksAmountAndPayee ||
   (writtenFields && !writtenTerms) || (active && fragment) || standaloneName && !standaloneName.suffix && categoryForms[words(body.message)]
 );
 const statementAllowed=!collecting && !needsBatch && !collection && !repeating && !reviewRoute;
 const accountWithoutOrder=accountAfterStop || protectedModel && statementAllowed && !active && !body.selection && !resumeRequested &&
   !counterparty && !lastReview && (transferInterrupted || !savedTransfer?.operation && !lastPaymentQuestion) && onlyAccount;
 let verifiedAccountSelection;
 const accountQuestion=()=>verifiedAccountSelection
   ?'Что вы хотите сделать со счётом «'+verifiedAccountSelection.name+'»?'
   :'Какой счёт вы хотите использовать и для какой операции?';
 const planColumns=protectedModel && statementAllowed && !counterparty && !newDocument && !body.selection && requestedPlanColumns(body.message);
 let verifiedPlanRows,planListRetried=false;
 const specificStatement=statementAllowed && protectedModel && exactNamedStatement(body.message);
 const boundStatement=specificStatement || (statementAllowed && protectedModel && (exactNamedStatementList(body.message) || scopedAccountStatement(body.message)));
 // Invalid calendar boundaries are reported before the bank is read. Only
 // verified filters belong in the tool schema presented to the model.
 const statementFields=boundStatement && (validStatementPeriod(boundStatement)?boundStatement:
   Object.fromEntries(Object.entries(boundStatement).filter(([key])=>key!=='from' && key!=='to')));
 const requestedStatement=statementAllowed && (boundStatement || statementSearch(body.message));
 const recordRequest=protectedModel && !reviewRoute && !collecting && !needsBatch && !collection && !repeating &&
   !body.selection && !newDocument && !counterparty && !writtenTerms && !selectedReady && !declinedRepeat && contourRecordRequest(body.message);
 let requiredReadFacts=[],readNarrationRetried=false;
 let verifiedDocument,emptyRecordMessage,emptyRecordRetried=false;
 let statusReference;
 if(protectedModel && asksCurrentDraftStatus(body.message)){
   try{statusReference=await currentDraftReference(lastDraftProof,originalBinding,body.chatId,bank)}catch{return unavailableRead()}
   if(!statusReference.id){
     sealed=true;
     messages.splice(-1,0,systemPrompt('Нельзя однозначно связать этот вопрос с одним проверенным черновиком. Попроси уточнить, о каком платеже речь, по получателю, сумме или номеру. Не сообщай статус конкретного перевода.',{data:{count:statusReference.count}}));
   }
 }
 let expectedTool=stopCollection?'collect':statusReference?(statusReference.id?'status':undefined):reviewRoute?.name || recordRequest?.name || (accountWithoutOrder?'accounts':planColumns?'promises':requestedStatement?'transactions':undefined) || (needsBatch && !batchOverLimit?'proposeBatch':writtenTerms || selectedReady?'propose':collecting?'collect':undefined);
 // A free-form search can span several accounts or periods. Wait for the
 // model to finish its reads before reporting that all of them were empty.
 const onlyEmptyStatement=()=>!collecting && !needsBatch && !decision && !cards.length && !repeating &&
   !collection && !workspaceReview && !reviewRoute && actions.events.length>0 &&
   actions.events.every(event=>event==='transactions_empty');
 let correctedDraftAmounts=false, rejectedPaymentNarration;
 let needsDirectory=Boolean(!collection && barePayment && body.chatId);
 let decision, retriedNarration=false, retriedPromise=false;
 const reviewedCurrency=lastReview==='payment' && !active && fragment && Object.keys(fragment).length===1 && fragment.currency;
 if(lastReview && !collection && !repeating && (reviewedCurrency || /^(?:да|(?:да[, ]+)?(?:подтверди(?:те)?|подтверждаю)(?:\s+(?:(?:этот|это)\s+)?(?:плат[её]ж|перевод|(?:обещание|план-поступление)))?)[.!]?$/iu.test(body.message.trim()))){
   reviewReminder=lastReview;
   if(lastReview==='payment'){
     const finish=actions.begin('status_unknown');
     const {pending}=await bank('pending-drafts');
     check(Array.isArray(pending));
     const inChat=pending.filter(d=>d.chatId===body.chatId);
     const count=inChat.length;
     finish('status_read');
     decision={kind:'paymentDecision',pendingInThisChat:count,recordedByText:false,
       actions:count?draftActions:[],location:'На подтверждении'};
     if(reviewedCurrency){
       const currencies=[...new Set(inChat.map(d=>d.currency))];
       const status=count?'Валюта '+(count===1?'черновика':'черновиков')+' в разделе «На подтверждении» — '+currencies.join(', ')+'.':
         'В этом чате сейчас нет переводов на подтверждении.';
       decision.bankStatus=status+(count && !currencies.includes(reviewedCurrency)?' Чтобы поменять валюту, выберите «Изменить» и совместимый счёт.':'');
       decision.requestedCurrency=reviewedCurrency;
     }
   }else if(lastReview.startsWith('workspace:')){
     const guide=lastReviewGuide||{kind:lastReview.slice('workspace:'.length)};
     decision={kind:'workspaceDecision',reviewKind:guide.kind,recordedByText:false,presentation:reviewPresentation(guide),
       next:'Сообщение ничего не меняет. Предложение можно открыть кнопкой в чате, банк заново проверит данные, а окончательное решение принимает человек в интерфейсе.'};
     if(guide.kind==='balanceFloor'){
       const {buttonLabel,finalButton}=decision.presentation;
       decision.bankStatus='Для изменения порога откройте карточку кнопкой «'+buttonLabel+'» и нажмите «'+finalButton.label+'».';
     }
   }else{
     decision={kind:'promiseDecision',recordedByText:false,actions:promiseActions,location:'открытая карточка план-поступления'};
   }
   sealed=true;
 }
 if(declinedRepeat)sealed=true;
 function collectionMode(requestedMode){
   if(stopCollection)return 'clear';
   return resumesPayment?'resume':needsDirectory || (writtenFields && !extendsPayment) || asksAmountAndPayee?'start':expectedTool==='collect'?(active?'update':'start'):requestedMode;
 }
 async function resolvePayment(mode){
   const [{accounts},{payees}]=await paymentDirectory();
   const resume=mode==='resume' && resumeRequested;
   const yes=mode==='update' && acceptsPayee;
   const options=amountChoices(accounts,payees);
   if(options && !writtenFields?.amountUnspecified)return {amountOptions:options,saveOptions:true};
   const choicePayee=choiceReply && payees.find(p=>p.id===amountChoice.payeeId);
   const chosen=choicePayee && explicitAmountMinor(choiceReply[1]+' '+(choiceReply[2]||amountChoice.currency),amountChoice.currency,choicePayee);
   let fresh=writtenFields?writtenFields:resume?{}:yes?{confirmPayee:false}:collecting?continuationSlots(body.message,accounts,payees):paymentSlots(body.message,accounts,payees);
   if(choiceReply){
     if(!amountChoice.choices.includes(chosen)){
       return {amountOptions:amountChoice};
     }
     fresh={accountId:amountChoice.accountId,payeeId:amountChoice.payeeId,currency:amountChoice.currency,amountMinor:chosen};
   }
   if(mode==='update' && active?.recipientHint?.length && /^\d{3}$/u.test(body.message.trim()))fresh={recipientHint:active.recipientHint};
   if(mode==='update' && active?.recipientHint?.length && /^да,\s+/iu.test(body.message)){
     const name=shortName(body.message.trim().replace(/^да,\s+/iu,'').replace(/[.!]+$/u,''));
     const matches=name?.suffix?directoryMatches(name,payees).filter(p=>active.recipientHint.includes(p.name)):[];
     if(matches.length===1)fresh={payeeId:matches[0].id};
   }
   if(!fresh && mode==='start'){
     const isolated=/^([а-яё]+)\s+(?:переведи|отправь)\s+(.+)$/iu.exec(body.message);
     const possible=isolated && hintMatches(isolated[1],payees,false);
     const money=possible?.length && paymentSlots(isolated[2],accounts,payees);
     if(money?.amountMinor && money.currency)fresh={...money,recipientHint:possible.slice(0,2).map(p=>p.name)};
   }
   // A complete category reply inside an active transfer can identify exactly one directory entry.
   if(mode==='update' && active && fresh?.recipientHint?.length===1){
     const name=shortName(body.message);
     if(name?.category && !name.suffix){
       const matches=directoryMatches(name,payees);
       if(matches.length===1)fresh={payeeId:matches[0].id};
     }
   }
   const prior=(mode==='update'||resume)?(active||verified||{}):{};
   if(mode==='update' && !fresh)return {noUpdate:true};
   let restoredFields={};
   if(mode==='update' && collecting && active && savedTransfer?.binding===binding && savedTransfer.operation===active.key && paymentTrail.length){
     // The first user turn produced the checkpoint. Revalidate a standalone
     // directory name, then fold only unbroken, subsequent user slot fragments.
     const [anchor,...later]=paymentTrail;
     const original=shortName(anchor);
     if(!prior.payeeId && original){
       const matches=directoryMatches(original,payees);
       if(matches.length===1)restoredFields.payeeId=matches[0].id;
     }
     for(const text of later){
       const found=continuationSlots(text,accounts,payees);
       if(!found || found.recipientHint){restoredFields={};break}
       Object.assign(restoredFields,found);
     }
   }
   const state={...prior,...restoredFields,...fresh,key:prior.key||body.requestId||randomUUID(),until:Date.now()+120000};
   if(fresh?.accountId)delete state.requiresAccount;
   if(state.requiresAccount)delete state.accountId;
   if(state.amountUnspecified){delete state.amountProblem;delete state.amountUnspecified;delete state.amountMinor}
   if(restoredFields.payeeId)delete state.recipientHint;
   if(prior.confirmPayee && Object.keys(proposal).some(k=>prior[k]===undefined && fresh?.[k]!==undefined))delete state.confirmPayee;
   if(fresh?.recipientHint)delete state.payeeId;
   if(fresh?.payeeId)delete state.recipientHint;
   if(state.accountId && !state.currency)state.currency=accounts.find(a=>a.id===state.accountId && a.status==='open')?.currency;
   const eligible=accounts.filter(a=>a.status==='open' && a.currency===state.currency);
   if(!state.accountId && !state.requiresAccount && eligible.length===1)state.accountId=eligible[0].id;
   const recipient=payees.find(p=>p.id===state.payeeId);
   const chosenAccount=accounts.find(a=>a.id===state.accountId && a.status==='open');
   // A previous turn cannot authorize a recipient or account missing from today's bank response.
   if(state.payeeId && !recipient)delete state.payeeId;
   if(state.accountId && !chosenAccount){delete state.accountId;state.requiresAccount=true}
   const terms=Object.fromEntries(Object.keys(proposal).filter(k=>state[k]!==undefined).map(k=>[k,state[k]]));
   const missingFields=Object.keys(proposal).filter(k=>terms[k]===undefined);
   const restoring=!active && Boolean(verified) && mode==='update';
   const ready=collecting && fresh && !restoring && !state.confirmPayee && !missingFields.length &&
     recipient && chosenAccount && chosenAccount.currency===state.currency;
   return {mode,state,fresh,accounts,payees,eligible,recipient,chosenAccount,terms,missingFields,restoring,ready};
 }
 async function retainPayment({state,mode,terms,fresh,restoring,recipient}){
   await remember({...session,...(choiceReply || mode==='start'?{amountChoice:undefined}:{}),collection:state});
   active=state;checkedRecipient=recipient;collectedThisTurn=Boolean(fresh) && !restoring;
   transferUpdate={binding,terms,operation:state.key,...(state.requiresAccount && {requiresAccount:true})};
 }
 // Resolve each slot against the bank before choosing the model's required tool.
 let resolvedPayment;
 if(collecting && expectedTool==='collect' && !newDocument && !counterparty && !negativeFloor && !sealed){
   resolvedPayment=await resolvePayment(collectionMode(active?'update':'start'));
   if(resolvedPayment.ready){
     await retainPayment(resolvedPayment);
     actions.events.push('terms_collected');
     readyToPropose=true;expectedTool='propose';
   }
 }
 async function collectPayment(requestedMode){
   const finish=actions.begin('terms_unknown');
   const mode=collectionMode(requestedMode);
   expectedTool=undefined;
   if(mode==='clear'){
     if(!stopCollection){
       const {collection,amountChoice,...rest}=session;await remember(rest);active=null;transferUpdate=null;
       finish('terms_cleared');sealed=true;return {cleared:true};
     }
     if(staleCollectionClear){
       // Replaying an older cancellation must not discard a newer collection.
       finish('terms_clear_checked');sealed=true;return {alreadyHandled:true,cleared:false,bankChanged:false};
     }
     const hadCollection=!collectionStopped && Boolean(session.collection || session.payeeOffer?.operation || session.amountChoice || savedTransfer?.binding===binding);
     if(hadCollection){
       const {collection,amountChoice,payeeOffer,...rest}=session;
       await remember(rest);
     }
     active=null;transferUpdate=null;
     finish(hadCollection?'terms_cleared':'terms_clear_checked');sealed=true;return {cleared:hadCollection,bankChanged:false};
   }
   const result=resolvedPayment || await resolvePayment(mode);
   resolvedPayment=undefined;
   if(result.amountOptions){
     const {amountOptions}=result;
     if(result.saveOptions){await remember({...session,collection:undefined,amountChoice:amountOptions});active=null;}
     sealed=true;finish('terms_incomplete');return {currency:amountOptions.currency,choices:amountOptions.choices};
   }
   if(result.noUpdate){sealed=true;finish('terms_incomplete');return {validation:'no_verified_update',selectionRequired:Boolean(active?.recipientHint?.length),amountMinor:active?.amountMinor,currency:active?.currency};}
   const {state,fresh,accounts,payees,eligible,chosenAccount,terms,missingFields,restoring}=result;
   await retainPayment(result);
   if(chosenAccount && state.currency && chosenAccount.currency!==state.currency){
     finish('terms_incomplete');sealed=true;
     accountChoices=eligible.map(a=>a.name+' ('+a.currency+')');
     paymentIssue={...localPaymentIssue({validation:'currency_mismatch'}),currencies:[chosenAccount.currency,state.currency],
       detail:'Счёт «'+chosenAccount.name+'» ведётся в '+chosenAccount.currency+', а валюта поручения — '+state.currency+'.',
       next:accountChoices.length?'Для перевода в '+state.currency+' выберите счёт: '+accountChoices.join(', ')+'.':'Укажите другую валюту или счёт списания.'};
     return {validation:'currency_mismatch',verifiedTerms:terms,paymentIssue};
   }
   finish(missingFields.length?'terms_incomplete':'terms_collected');
   if(missingFields.length){
     paymentIssue=localPaymentIssue({validation:fresh?.amountProblem,missingFields:missingFields.map(k=>paymentFieldLabels[k])});
     if(missingFields.includes('accountId')){
       accountChoices=accounts.filter(a=>a.status==='open' && (!state.currency || a.currency===state.currency)).map(a=>a.name+' ('+a.currency+')');
     }
     sealed=true;
     if(body.chatId && missingFields.includes('payeeId') && !state.recipientHint?.length){
       directory=payeeDirectory(payees);needsDirectory=false;
       actions.events.push(payees.length?'payees_read':'payees_empty');
     }
   }else if(result.ready){
     readyToPropose=true;expectedTool='propose';
   }
   return {verifiedTerms:terms,missingFields:missingFields.map(key=>paymentFieldLabels[key]),...(directory?{payees:directory.payees}:{}),restored:restoring,recipientName:checkedRecipient?.name,possibleRecipients:state.recipientHint};
 }
 async function paymentFunds(account,terms){
   const query=new URLSearchParams({accountId:terms.accountId,currency:terms.currency,amountMinor:String(terms.amountMinor)});
   try{
     const quote=await bank('payment-funds?'+query);
     const funds=verifiedFunds(quote.funds,terms);
     if(funds)return funds;
     throw new Error('Invalid bank payment quote');
   }catch(error){if(![404,405].includes(error.bankStatus))throw error}
   // A previous bank version can prove a principal shortfall from the account read alone.
   return {accountId:account.id,accountName:account.name,currency:account.currency,balanceMinor:account.balanceMinor,amountMinor:terms.amountMinor};
 }
 async function shortfallForGroup(args,account){
   const prepared=cards.map(card=>card.draft).filter(draft=>draft.accountId===account.id);
   if(!prepared.length)return;
   return groupShortfall(await paymentFunds(account,args),prepared);
 }
 async function keepRejectedTerms(terms){
   const key=active?.key || body.requestId || randomUUID();
   active={...terms,key,until:Date.now()+120000};
   transferUpdate={binding,operation:key,terms};
   await remember({...session,collection:active,payeeOffer:undefined,repeatChoice:undefined});
 }
 async function prepareVerifiedDraft(args){
   expectedTool=undefined;
   const finish=actions.begin('terms_unknown');
   const [{accounts},{payees}]=await paymentDirectory();
   const account=accounts.find(a=>a.id===args.accountId && a.status==='open' && a.currency===args.currency);
   const payee=payees.find(p=>p.id===args.payeeId);
   if(repeating)repeatStep='done';
   if(!account || !payee || !Number.isSafeInteger(account.balanceMinor) || (repeating && payee.name!==selected.recipientName)){
     finish('terms_incomplete');paymentIssue=localPaymentIssue({validation:'unavailable_terms_or_funds'});
     sealed=true;return {validation:'unavailable_terms_or_funds',paymentIssue};
   }
   if(account.balanceMinor<args.amountMinor){
     const funds=await paymentFunds(account,args);
     if((funds.totalMinor??funds.amountMinor)>funds.balanceMinor){
       finish('terms_insufficient');paymentIssue=localPaymentIssue({validation:'insufficient_funds',funds});
       await keepRejectedTerms(args);
       sealed=true;return {validation:'insufficient_funds',paymentIssue};
     }
   }
   finish('terms_ready');
   try{cards=[await review(args,account,payee,active.key,0)];paymentIssue=null}
   catch(error){
     if(error instanceof InsufficientFunds)await keepRejectedTerms(args);
     paymentIssue=draftIssue([{status:failedDraftState(error),funds:error.funds}],1);
     sealed=true;return {validation:failedDraftState(error),paymentIssue};
   }
   const {collection,payeeOffer,amountChoice,...rest}=session;
   if(!repeating || collection || (pending && !choice))await remember(repeating?{...rest,repeatChoice:nextChoice}:rest);
   sealed=true;return {status:'pending_human_review'};
 }
 async function prepareBatchRows(rows,finish){
   finish('terms_ready');
   const requestId=body.requestId||randomUUID(),outcomes=[];
   for(const [index,row] of rows.entries()){
     try{
       const funds=await shortfallForGroup(row.args,row.account);
       if(funds){
         actions.events.push('terms_insufficient');outcomes.push({status:'insufficient_funds',funds});continue;
       }
       const item=await review(row.args,row.account,row.payee,requestId,index,true);
       if(item.closed){outcomes.push(item.closed);continue}
       cards.push(item);outcomes.push({id:item.draft.id,status:item.draft.status});
     }catch(error){
       outcomes.push({index:index+1,status:failedDraftState(error),funds:error.funds});if(error.name==='TimeoutError')break;
     }
   }
   const requested=rows.length;
   paymentReport=draftIssue(outcomes,requested);
   paymentIssue=outcomes.length<requested || outcomes.some(o=>!['pending','confirmed','cancelled'].includes(o.status))?paymentReport:null;
   return {transfers:outcomes,requested,...(paymentIssue?{paymentIssue}:{}),requiresIndividualHumanConfirmation:true};
 }
 const definitionOnly=protectedModel && !body.selection && asksForBankDefinition(body.message);
 modelLoop: for(let round=0;round<5;round++){
 let m,category='network';
 const requestedTool=newDocument || counterparty || negativeFloor || declinedRepeat?undefined:repeatStep && repeatStep!=='done'?repeatStep:expectedTool || (needsDirectory?'payees':undefined);
 const toolChoice=definitionOnly?'none':requestedTool?{type:'function',function:{name:requestedTool}}:(newDocument || counterparty || sealed || round===4 || repeating)?'none':undefined;
 const facts=newDocument || counterparty || declinedRepeat || collection && !collection.complete?null:actionFacts({directory,selectedPayee,promiseReview,cards,decision,active,accountChoices});
 const roundStarted=performance.now();
 let finishModel;
 try{
   const cancelReview=toolChoice==='none' && workspaceReview?.preview.kind==='reviewPromise' && workspaceReview.preview.mode==='cancel';
   // For an empty session-wide list the final reply needs only the completed
   // read and its authoritative total. Earlier questions can refer to other lists.
   const finalContext=emptyRecordMessage?[messages[0],...messages.slice(messages.findLastIndex(message=>message.role==='assistant' && message.tool_calls?.length))]:
     cancelReview?[messages[0],...messages.slice(messages.findLastIndex(message=>message.role==='user'))]:
     toolChoice==='none' && cards.length?draftSummaryMessages(messages,cards,serverDraftResult):messages;
   const finalInstructions=emptyRecordMessage
     ?(recordRequest.name==='pendingDrafts'?'Клиент спросил о платежах на подтверждении во всех его чатах.':'Клиент спросил о квитанциях по проведённым операциям.')+
       ' Банк проверил список. Ответь одним коротким предложением по-русски с его результатом.'+
       (emptyRecordRetried?' Прямо назови вид записей и их отсутствие.':'')
     :cancelReview
     ?'Клиент видит карточку выбранного план-поступления. Коротко предложи проверить её своими словами по-русски. Отмену отдельно подтверждает сам клиент внутри формы. Реквизиты уже видны. Если называешь кнопку, используй её подпись из результата банка.'
     :'Ответь пользователю по-русски своими словами на основе фактов в истории и проверенных результатов банка ниже. Никаких вызовов инструментов или разметки функций. Сообщай только подтверждённые результаты. Если не хватает полей поручения — задай краткий вопрос; при наличии справочника предложи выбрать соответствующее имя.'+(hasWorkspaceResult?' '+workspaceInstructions:'')+(workspaceReview?' '+proposalInstructions:'');
   const requestMessages=toolChoice==='none'?finalContext.map((m,i)=>i===0?systemPrompt(finalInstructions):m):messages;
   const rules=decision?.kind==='workspaceDecision'?proposalInstructions:narrationRules(facts);
   const hint=jev.status==='ok'?'Предполагаемая тема по классификатору JeV: '+jev.intent+'. Проверенные поля и фактические результаты инструментов имеют приоритет.':null;
   const instructions=[];
   if(definitionOnly)instructions.push('Клиент просит только объяснить банковский термин. Дай краткое определение. Для такого вопроса никакие реквизиты не требуются.');
   if(protectedModel && !cancelReview && !emptyRecordMessage)instructions.push('Имена и идентификаторы могут быть заменены временными ссылками. Копируй ссылку дословно из проверенных данных или enum инструмента. Она обозначает того же контрагента, счёт или документ в пределах этого запроса.');
   if(hint && !cancelReview && !emptyRecordMessage)instructions.push(hint);
   if(stopCollection)instructions.push(requestedTool==='collect'
     ?'Останови сбор реквизитов незаконченного перевода в этом чате. Вызови назначенный инструмент с аргументом из его схемы.'
     :'Коротко скажи клиенту своими словами, остановлен ли сбор реквизитов. Если до этого сбор уже остановлен или не начинался, так и скажи. Опиши только результат для клиента. Не цитируй названия команд и их параметры.');
   if(statementFields && requestedTool==='transactions')instructions.push('Вызови transactions один раз. Для каждого указанного фильтра скопируй точное значение его enum, включая полную ссылку на контрагента или счёт. Банк прочитает операции по этим условиям.');
   if(recordRequest?.name==='documents' && requestedTool==='documents')instructions.push('Нужен перечень документов. Вызови documents с пустыми аргументами {}.');
   if(verifiedDocument)instructions.push('Дай краткий ответ своими словами. После своего предложения вставь значение quote: оно дословно раскроется в запрошенные названия или в номер и условия документа. Значение body обозначает реальный текст документа. Не утверждай, что документ или условия недоступны.',{data:{quote:documentEvidenceReply(recordRequest,verifiedDocument)}});
   if(protectedModel && referringToDocument && requestedTool==='reviewDestination')instructions.push('Пользователь просит перейти к подписи только что прочитанного документа. Вызови reviewDestination с единственным аргументом kind=document. Банк сам найдёт последнюю прочитанную в этом чате ревизию. Инструмент лишь открывает карточку проверки, подписать может только пользователь.');
   if(readyToPropose && requestedTool==='propose'){
     const terms=Object.fromEntries(Object.keys(proposal).map(key=>[key,active[key]]));
     instructions.push('Передай проверенные реквизиты перевода в propose:',{data:terms});
   }
   if(facts)instructions.push(rules,{data:facts});
   if(paymentIssue || rejectedPaymentNarration)instructions.push(issueRules,{data:paymentIssue || rejectedPaymentNarration});
   if(protectedModel && collecting && paymentIssue?.missingFields?.length)instructions.push('Показывай получателей по банковским названиям. Сумму в тексте называй в денежных единицах, разделив amountMinor на 100.');
   if(rejectedPaymentNarration)instructions.push('Дай клиенту краткий итог по этим фактам. Если остались незаполненные поля, задай вопрос только о них. Не комментируй предыдущие формулировки.');
   if(verifiedDraftState)instructions.push('Вопрос только о статусе конкретного черновика. Ответь одним коротким предложением по-русски по полю status последнего банковского результата. Не добавляй суммы, реквизиты или действия.');
   const grounded=instructions.length?requestMessages.map((m,i)=>i===0?systemPrompt(m,...instructions):m):requestMessages;
   const availableTools=(repeating && requestedTool===repeatStep || readyToPropose && requestedTool==='propose')?
     [boundPaymentTool(tools.find(t=>t.function.name===requestedTool),selected,active)]:
     stopCollection && requestedTool==='collect'?[withVerifiedToolFields(tools.find(t=>t.function.name==='collect'),{mode:'clear'})]:
     (collecting && requestedTool==='collect' || numberedPlan && requestedTool==='proposeBatch')?tools.filter(t=>t.function.name===requestedTool):
     statusReference?.id && requestedTool==='status'?[withVerifiedToolFields(tools.find(t=>t.function.name===requestedTool),{draftId:statusReference.id})]:
     statementFields && requestedTool==='transactions'?[withVerifiedToolFields(tools.find(t=>t.function.name===requestedTool),statementFields)]:
     planColumns && requestedTool==='promises'?tools.filter(t=>t.function.name==='promises'):
     accountWithoutOrder && requestedTool==='accounts'?tools.filter(t=>t.function.name==='accounts'):
     recordRequest?.name==='documents' && requestedTool==='documents'?tools.filter(t=>t.function.name==='documents'):
     recordRequest && requestedTool===recordRequest.name?[withVerifiedToolFields(tools.find(t=>t.function.name===requestedTool),recordRequest.args)]:
     protectedModel && requestedTool==='registerPromise' && collection?.complete?
       [withVerifiedToolFields(tools.find(t=>t.function.name===requestedTool),collection.terms)]:
     referringToDocument && requestedTool==='reviewDestination'?[documentReferenceTool(protectedModel?undefined:readReference?.lastReadId)]:
     protectedModel && requestedTool==='reviewDestination' && ['cashflow','incoming','document'].includes(reviewRoute?.kind)?
       [withVerifiedToolFields(tools.find(t=>t.function.name===requestedTool),{kind:reviewRoute.kind})]:
     protectedModel && requestedTool==='preparePromiseReview' && explicitPromiseCancellation(body.message)?
       [withVerifiedToolFields(tools.find(t=>t.function.name===requestedTool),{mode:'cancel'})]:
     reviewRoute && requestedTool===reviewRoute.name?tools.filter(t=>t.function.name===requestedTool):tools;
   finishModel=timing.begin('model');
   const response=await complete({messages:grounded,...(toolChoice==='none'?{}:{tools:availableTools}),tool_choice:toolChoice},client.signal);
   if(!response.ok){
     category=completionCategory(response.status);
     if(response.status===429){
       const delay=response.headers.get('retry-after');
       await response.body?.cancel();
       const error=/^[1-9]\d{0,3}$/.test(delay) && Number(delay)<=3600
         ? 'OpenRouter ограничил частоту запросов. Повторите через '+Number(delay)+' сек.'
         : completionErrors.rate;
       finishModel();
       return providerFailure('model_rate',error);
     }
     await response.body?.cancel();
     throw Error();
   }
   category='malformed';
   const r=await boundedJson(response,64000);
   finishModel(r?.usage);
   const choice=r?.choices?.[0];
   m=choice?.message;
   if(protectedModel)timing.recordModelReply(m?.tool_calls);
   // Some reasoning completions finish the required tool round without a visible message.
   // The server can still check an explicit payment fragment against bank records.
   const bankBoundRound=(collecting && expectedTool==='collect') || (readyToPropose && expectedTool==='propose') || (numberedPlan && expectedTool==='proposeBatch');
   const emptyToolRound=bankBoundRound && m?.role==='assistant' && m.content==null && !m.refusal &&
     ['stop','length'].includes(choice.finish_reason) && !m.tool_calls?.length;
   const validCalls=m?.tool_calls==null || (Array.isArray(m.tool_calls) && m.tool_calls.every(c=>
     typeof c?.function?.name==='string' && typeof c.function.arguments==='string'));
   // An unusable tool envelope is never forwarded or executed. In a required
   // payment round the server already knows the user's independently checked input.
   if(bankBoundRound && !validCalls && m?.role==='assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length && !m.refusal)
     m={role:'assistant',content:''};
   else check(m && (typeof m.content==='string'||m.tool_calls?.length||emptyToolRound) && validCalls);
 }catch(error){
   finishModel?.();
   if(error?.code==='contour_model_reply_invalid')category='malformed';
   if(error?.name==='TimeoutError'){
     category='timeout';
     const now=performance.now();
     console.warn('chat_timeout',{stage:'model',round:round+1,elapsedMs:Math.round(now-started),stageMs:Math.round(now-roundStarted)});
   }
   else if(category==='malformed' && error instanceof TypeError)category='network';
   return providerFailure('model_'+category,completionErrors[category]);
 }
 const visible=typeof m.content==='string'?m.content.normalize('NFKC').replace(/&lt;/gi,'<'):'';
 const invalidModelFormat=containsModelInstructions(visible) || /<\s*\/?\s*(?:\|\s*(?:DSML|tool▁calls?)[^>]*|(?:tool_calls?|function_calls?|invoke)(?=[\s>]))/iu.test(visible);
 if(emptyRecordMessage){
   const truthful=!invalidModelFormat && !m.tool_calls?.length && describesEmptyRecords(m.content,recordRequest.name);
   if(truthful)return send(200,{source:'model',message:m.content.trim()});
   if(!emptyRecordRetried && round<4 && !m.tool_calls?.length){
     emptyRecordRetried=true;continue;
   }
   return send(200,{source:'bank',message:emptyRecordMessage});
 }
 if(verifiedDraftState && (invalidModelFormat || m.tool_calls?.length || !describesDraftState(m.content,verifiedDraftState)))return sendDraftState();
 if(newDocument){
   const form={documentForm:{mode:'create'}};
   const message=m.content?.trim() || '';
   if(invalidModelFormat || m.tool_calls?.length || !message || !/форм[уаеы]/iu.test(message) || /справочник|тип документа|уточнит[ье]/iu.test(message) ||
      /(?:сохранил|сохран[её]н|созда[нл]|подписа[нл]|загрузил|загружен|добав(?:ил|лен)|открыл|открыта)/iu.test(message)){
     return send(200,{source:'bank',message:'Нажмите «Открыть форму документа», заполните реквизиты и сохраните документ.',...form});
   }
   return send(200,{source:'model',message:message.slice(0,2400),...form});
 }
 // Collect every recognized payment fragment before accepting prose or another tool. In particular,
 // a later account choice must not resurrect the previous amount after an explicit correction.
 if(collecting && expectedTool==='collect'){
   const result=await collectPayment(active?'update':'start');
   const call=m.tool_calls?.length===1 && m.tool_calls[0];
   if(call?.id && call.function?.name==='collect'){
     messages.push({role:'assistant',content:null,tool_calls:[call]},{role:'tool',tool_call_id:call.id,content:JSON.stringify(result)});
   }else{
     messages.push({role:'system',content:JSON.stringify({verifiedCollection:result})});
   }
   continue;
 }
 if(numberedPlan && expectedTool==='proposeBatch'){
   expectedTool=undefined;sealed=true;
   const finish=actions.begin('terms_unknown');
   let result;
   if(numberedPlan.checkpoint){
     const {item}=numberedPlan.checkpoint;
     if(body.chatId){await remember({...session,batchEvidence:numberedPlan.checkpoint});keepBatchEvidence=true}
     finish('terms_incomplete');
     paymentIssue={...localPaymentIssue({item,missingFields:['сумма']}),next:'Укажите сумму перевода № '+item+'.'};
     result={item,missingFields:['сумма'],paymentIssue,draftCreated:false};
   }else{
     if(numberedReply && body.requestId){await remember({...session,batchEvidence:{...savedBatch,answered:body.requestId}});keepBatchEvidence=true}
     const {accounts,payees}=batchDirectory;
     const rows=numberedPlan.rows.map(({quote,...args})=>({args,account:accounts.find(a=>a.id===args.accountId),payee:payees.find(p=>p.id===args.payeeId)}));
     result=await prepareBatchRows(rows,finish);
   }
   const call=m.tool_calls?.length===1 && m.tool_calls[0];
   if(call?.id && call.function?.name==='proposeBatch'){
     messages.push({role:'assistant',content:null,tool_calls:[call]},{role:'tool',tool_call_id:call.id,content:JSON.stringify(result)});
   }else{
     serverDraftResult=result;messages.push({role:'system',content:JSON.stringify({verifiedBankResult:result})});
   }
   continue;
 }
 if(readyToPropose && expectedTool==='propose'){
   // An explicit complete order is grounded in the user's fields. Never dispatch model-selected replacements.
   const terms=Object.fromEntries(Object.keys(proposal).map(key=>[key,active[key]]));
   const result=await prepareVerifiedDraft(terms);
   const call=m.tool_calls?.length===1 && m.tool_calls[0];
   let requested;
   if(call?.id && call.function?.name==='propose'){
     try{requested=JSON.parse(call.function.arguments)}catch{/* Narrate the bank outcome using server facts. */}
   }
   if(exactFields(requested,Object.keys(proposal)) && Object.keys(proposal).every(key=>requested[key]===terms[key])){
     messages.push({role:'assistant',content:null,tool_calls:[call]},{role:'tool',tool_call_id:call.id,content:JSON.stringify(result)});
   }else{
     serverDraftResult=result;
     messages.push({role:'system',content:JSON.stringify({verifiedBankResult:result})});
   }
   if(round>=4)return providerFailure('model_malformed',completionErrors.malformed);
   continue;
 }
 if(!counterparty && collection && !collection.complete &&
    (m.tool_calls?.length || !m.content?.trim() || containsModelInstructions(m.content) || protectedModel && mentionsPlanInstructions(m.content) ||
      inaccurateClarification(m.content,collection,payerDirectory) || /<\s*\|\s*DSML/iu.test(m.content))){
   if(retriedPromise || round>=4)return sendPromiseQuestion();
   retriedPromise=true;
   messages.push({role:'system',content:'Ответь обычным текстом. '+clarificationQuestion(collection)});
   continue;
 }
 if(declinedRepeat && (m.tool_calls?.length || !m.content?.trim() || misstatesRepeatRefusal(m.content))){
   if(round>=1)return send(200,{source:'system',code:'repeat_declined',error:'Повтор пропущен. Новый черновик не создавался.'});
   messages.push(systemPrompt('Ответь только о снятом запросе на повтор. Запрос не менял черновики в банке. Дополнительные поля не нужны.'));
   continue;
 }
 if(!m.tool_calls?.length && (collection?.complete || decision?.kind==='promiseDecision') &&
    (claimsPromiseSaved(m.content) || collection?.complete && !promiseReview && claimsPromiseCard(m.content) ||
      protectedModel && promiseReview && incompletePlanCardNarration(m.content))){
   if(retriedPromise || round>=4)return sendPromiseStatus();
   retriedPromise=true;
   messages.push(systemPrompt('Запись в банке ещё не выполнена. Сообщи только фактическое состояние карточки и доступное действие пользователя.'));
   continue;
 }
 // DeepSeek may emit its internal tool format in visible content. Never replay or dispatch it.

 if(invalidModelFormat && !counterparty){
   if(retriedToolFormat || round>=4)return providerFailure('model_malformed',completionErrors.malformed);
   retriedToolFormat=true;
   messages.push(systemPrompt('Предыдущий ответ нарушил формат API. Ответь обычным текстом либо вызови доступный инструмент только через структурированное поле tool_calls.'));
   continue;
 }
 if(counterparty){
   const unverified=invalidModelFormat || m.tool_calls?.length || !m.content?.trim() || ungroundedCounterparty(m.content,counterpartyForm);
   if(unverified && round===0){
     messages.push(systemPrompt('Исправь ответ. Опиши только реально доступное поле, кнопку и результат этой реплики:',{data:counterpartyPrompt(counterpartyForm)}));
     continue;
   }
   const narrative=unverified?{source:'system',code:'counterparty_form_status',error:counterpartyStatus(counterpartyForm)}:{source:'model',message:m.content.trim().slice(0,2400)};
   return sendCounterpartyResult(narrative);
 }
 if(!m.tool_calls?.length){
   if(stopCollection && !expectedTool && typeof m.content==='string'){
     // Some providers annotate an otherwise usable sentence with their tool argument.
     m.content=m.content.replace(/\s*\([^()\n]{0,100}\b(?:mode\s*[:=]\s*["']?clear\b|cleared\s*[:=]\s*(?:true|false))[^()\n]{0,100}\)/giu,'').trim();
     if(!m.content || /\b(?:mode|clear|cleared|collect|bankChanged|alreadyHandled)\b/iu.test(m.content)){
       if(round>=4)return providerFailure('model_malformed',completionErrors.malformed);
       messages.push(systemPrompt('Напиши короткое сообщение для клиента по-русски без программного кода и названия инструмента.'));continue;
     }
   }
   if(verifiedAccountSelection){
     const answer=m.content?.trim()||'';
     const question=answer.length<=320 && answer.includes('?') && /(?:что|какую|какая|для чего|зачем)/iu.test(answer) &&
       !/(?:черновик|готов|пров[её]л|списал|перевед|ООО|получател|плательщик|\d)/iu.test(answer);
     return send(200,question?{source:'model',message:answer}:{source:'bank',message:accountQuestion()});
   }
   if(verifiedPlanRows && !containsPlanRows(m.content,verifiedPlanRows,planColumns)){
     if(planListRetried || round>=4)return send(200,{source:'bank',message:bankPlanTable(verifiedPlanRows,planColumns)});
     planListRetried=true;
     messages.push(systemPrompt('Перечисли все прочитанные из банка строки таблицы. Скопируй дословно значения в запрошенных столбцах. Для имени используй точное значение поля payer. Пиши каждую строку на отдельной строке.'));
     continue;
   }
   if(verifiedDocument && !invalidModelFormat){
     const answer=appendDocumentEvidence(m.content,recordRequest,verifiedDocument);
     if(answer)return send(200,{source:'model',message:answer});
     if(readNarrationRetried || round>=4)return send(200,{source:'bank',message:documentEvidenceReply(recordRequest,verifiedDocument)});
     readNarrationRetried=true;
     messages.push(systemPrompt('Представь ответ короткой вводной фразой по-русски и скопируй исходную ссылку quote целиком в отдельной строке.'));
     continue;
   }
   if(requiredReadFacts.length && !requiredReadFacts.every(fact=>(m.content||'').toLocaleLowerCase('ru').includes(fact.toLocaleLowerCase('ru')))){
     if(readNarrationRetried || round>=4)return providerFailure('model_malformed',completionErrors.malformed);
     readNarrationRetried=true;
     messages.push(systemPrompt('В ответе пропущены запрошенные данные. Используй точные названия из списка документов или точный номер из прочитанного документа. Скопируй соответствующие значения из результата инструмента.'));
     continue;
   }
   if(onlyEmptyStatement() && (jev.intent==='transactions' || /(?:выписк|операци|транзакци)/iu.test(body.message))){
     return send(200,{source:'bank',message:emptyTransactions});
   }
   if(numberedPlan?.checkpoint && paymentIssue && (!/(?:сумм|сколько)/iu.test(m.content||'') ||
      /(?:подтвер[а-яё]*|выбер[а-яё]*|уточн[а-яё]*|назов[а-яё]*|укаж[а-яё]*)[^.!?\n]{0,40}(?:получател|контрагент)/iu.test(m.content||''))){
     return sendPaymentResult({source:'bank',message:paymentIssue.next});
   }
   const draftFacts=paymentIssue || paymentReport || (cards.length?draftIssue(cards.map(c=>({status:c.draft.status})),cards.length):null);
   if(protectedModel && collecting && paymentIssue?.missingFields?.length && active && m.content &&
      (exposesPaymentInternals(m.content) || Number.isSafeInteger(active.amountMinor) && !matchesDraftAmounts(m.content,[{draft:active}]))){
     const facts=[];
     if(Number.isSafeInteger(active.amountMinor) && active.amountMinor>0){
       const amount=(active.amountMinor/100).toLocaleString('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2});
       facts.push('Сумма — '+amount+(active.currency?' '+active.currency:'')+'.');
     }
     if(checkedRecipient)facts.push('Получатель — '+checkedRecipient.name+'.');
     facts.push(paymentIssue.next);
     if(accountChoices?.length)facts.push('Доступные счета — '+accountChoices.join(', ')+'.');
     return sendPaymentResult({source:'bank',message:facts.join(' ')});
   }
   if(draftFacts && m.content && ungroundedPaymentError(m.content,draftFacts)){
     if(allCardsReady())return sendVerifiedCards();
     if(rejectedPaymentNarration || round>=4){
       const message=paymentIssue?.missingFields?.length?paymentIssue.next:issueSummary(draftFacts);
       if(draftFacts.rows?.some(row=>['unknown','rejected'].includes(row.state)))
         return sendPaymentResult({...cardData(),code:'payment_summary_unverified',error:message});
       return sendPaymentResult({...cardData(),source:'bank',message});
     }
     rejectedPaymentNarration=draftFacts;sealed=true;
     if(!cards.length)messages.push(systemPrompt('Сформулируй краткий ответ из проверенных полей и результатов по строкам.'));
     continue;
   }
   if(asksAmountAndPayee && paymentIssue?.missingFields?.includes('получатель') && paymentIssue.missingFields.includes('сумма') &&
      (!/(?:сумм|сколько)/iu.test(m.content||'') || !/(?:получател|контрагент|кому)/iu.test(m.content||''))){
     return sendPaymentResult({source:'bank',message:'Кому и какую сумму перевести?'+(directory?' Выберите получателя из списка или укажите его название.':'')});
   }
   if(paymentIssue?.invalidAmount && !/(?:больш[а-яё]*\s+нул|положительн|уточн[а-яё]* сумму|укаж[а-яё]* сумму|какую сумму|сколько)/iu.test(m.content||'')){
     return sendPaymentResult({source:'bank',message:paymentIssue.detail+' '+paymentIssue.next});
   }
   if(paymentIssue?.missingFields?.includes('получатель') && directory &&
      !/(?:кому|получател|контрагент|адресат|выбер[а-яё]*.{0,30}списк)/iu.test(m.content||'')){
     return sendPaymentResult({source:'bank',message:paymentIssue.next+' Получателя можно выбрать из списка.'});
   }
   const deniedFunds=paymentIssue?.funds?[paymentIssue.funds]:(paymentIssue?.rows||[]).flatMap(row=>row.funds?[row.funds]:[]);
   if((cards.length || deniedFunds.length) && m.content && !matchesDraftAmounts(m.content,cards,deniedFunds)){
     if(correctedDraftAmounts || round>=4)return providerFailure('model_malformed',completionErrors.malformed);
     correctedDraftAmounts=true;continue;
   }
   if(!m.content?.trim())return providerFailure('model_malformed',completionErrors.malformed);
   const presentation=workspaceReview?reviewPresentation(workspaceReview.preview):decision?.presentation;
   if(conflatesReviewButtons(m.content,presentation) || claimsWorkspaceExecution(m.content,workspaceReview?.preview || (decision?.kind==='workspaceDecision'?{kind:decision.reviewKind}:null))){
     if(retriedNarration || round>=4)return providerFailure('model_malformed',completionErrors.malformed);
     retriedNarration=true;sealed=true;
     messages.push(systemPrompt('Опиши кнопки по отдельности. Первая открывает форму. Изменение требует отдельного действия внутри формы. Перенеси подписи из этих фактов:',{data:presentation}));
     continue;
   }
   if(unsupportedActionClaim(m.content,facts)){
     if(retriedNarration || round>=4)return providerFailure('model_malformed',completionErrors.malformed);
     retriedNarration=true;sealed=true;
     messages.push(systemPrompt('Исправь описание следующего шага: опиши только действия доступных кнопок и проверенные поля.',{data:facts}));
     continue;
   }
   if(/(?:пришлите|сообщите|укажите|предоставьте|отправьте).{0,50}реквизит/iu.test(m.content)){
     if(round>=3)return providerFailure('model_malformed',completionErrors.malformed);
     messages.push({role:'assistant',content:m.content},systemPrompt('Сторонние реквизиты не принимаются. Ответь пользователю в рамках возможностей справочника.'));continue
   }
   if(expectedTool || needsDirectory){
     if(round>=3)return providerFailure('model_malformed',completionErrors.malformed);
     messages.push({role:'system',content:JSON.stringify({requiredTool:expectedTool || 'payees',reason:reviewRoute?'prepare_requested_review':'verify_current_payment_fragment'})});
     continue;
   }
   if(repeating && repeatStep!=='done')return providerFailure('model_malformed',completionErrors.malformed);
   if(repeating && !cards.length && !choice && (pending || nextChoice))await remember({...session,repeatChoice:nextChoice});
   if(!stopCollection && unresolvedBatch && !keepBatchEvidence)await remember({...session,batchEvidence:undefined});
   if(documentsRead.size===1 && !lastDocumentMissing && !verifiedDocument){
     const [[id,revision]]=documentsRead;
     await remember({...session,lastReadDocument:{id,revision,bankSessionId:session.sessionId,until:Date.now()+120000}});
   }
   const answer=canonicalCardLabels(m.content.trim(),facts).slice(0,2400);
   await rememberPromise();
   if(!collection && !repeating && !cards.length && active){
     const display=checkedRecipient && words(answer).includes(words(checkedRecipient.name));
     const amount=active.amountMinor && String(active.amountMinor/100)+' '+active.currency;
     const asks=display && amount && Object.keys(proposal).every(k=>active[k]!==undefined) &&
       answer.endsWith('?') && answer.split('?').length===2 && answer.includes(amount);
     if(asks || active.confirmPayee){
       active={...active,confirmPayee:Boolean(asks)};await remember({...session,collection:active});
     }
   }
   if(!stopCollection && !selectedPayee && !directory && session.payeeOffer)await remember({...session,payeeOffer:undefined});
   return sendPaymentResult({source:'model',message:answer,...(payerDirectory?{payerDirectory}:{}),...(workspaceReview?{workspaceReview}:{}),...(promiseReview?{promiseReview}:{}),...(accountRows?{accounts:accountRows}:{}),...cardData()});
 }
 if(sealed || round>=4 || m.tool_calls.length>3)return providerFailure('model_malformed',completionErrors.malformed);
 messages.push({...m,role:'assistant'});
 let checkedTerms;
 const rejectTerms=(calls,validation,facts={})=>{
   paymentIssue=localPaymentIssue({validation});
   checkedTerms?.('terms_incomplete');feedback(calls,{draftCreated:false,validation,...facts,paymentIssue});
   sealed=true;
 };
 let calls;
 try{
   calls=m.tool_calls.map(call=>{
     const name=call.function.name,args=JSON.parse(call.function.arguments);
     let invalidDocumentId=false;
     if(expectedTool==='reviewDestination' && reviewRoute?.kind==='document' && name===expectedTool &&
        args?.kind==='document' && Object.hasOwn(args,'id') && Object.keys(args).every(k=>k==='kind'||k==='id') &&
        (args.id===null || typeof args.id==='string') && !isDocumentSelector(args.id)){
       invalidDocumentId=Boolean(args.id?.trim());delete args.id;
     }
     validate(name,args);
     // Some providers spell out the default page on a zero-argument read.
     // The bank receives precisely the same page as with the empty arguments.
     const defaultPage=expectedTool==='documents' && recordRequest?.name===name && name==='documents' &&
       (args.offset??0)===0 && (args.limit??10)===10;
     return {name,args:defaultPage?{}:args,id:call.id,invalidDocumentId};
   });
 }catch{return providerFailure('model_malformed',completionErrors.malformed)}
 if(needsDirectory && (calls.length!==1 || !['collect','payees'].includes(calls[0].name))){
   feedback(calls,{requiredTool:'payees',validation:'directory_required'});continue;
 }
 if(expectedTool && (calls.length!==1 || calls[0].name!==expectedTool ||
     (expectedTool===recordRequest?.name && (!exactFields(calls[0].args,Object.keys(recordRequest.args)) ||
       Object.entries(recordRequest.args).some(([key,value])=>calls[0].args[key]!==value))) ||
     (expectedTool==='reviewDestination' && reviewRoute?.kind && calls[0].args.kind!==reviewRoute.kind))){
   feedback(calls,{validation:reviewRoute?'prepare_requested_review':'verify_current_payment_fragment',requiredTool:expectedTool,kind:reviewRoute?.kind});continue;
 }
 if(calls.some(c=>isWorkspaceProposal(c.name))){
   if(calls.length!==1 || repeating || selectedPayee){feedback(calls,{status:'clarify',reason:'prepare_one_action_separately'});continue}
   expectedTool=undefined;
   if(!reviewChat){feedback(calls,{status:'clarify',reason:'open_chat_to_prepare_review'});sealed=true;continue}
   const [c]=calls;
   const finish=actions.begin('workspace_review_unknown');
   try{
     const explicitDocumentNumber=c.args.kind==='document' && requestedDocumentNumbers(body.message).length===1;
     const outcome=c.invalidDocumentId && !explicitDocumentNumber?{result:{status:'clarify',reason:'invalid_document_identifier'}}:
       await reviewChat.prepare(c.name,c.args,body.message,body.requestId,chartReference||readReference||destinationChoice);
     if(c.name==='reviewDestination' && outcome.result.status==='clarify' && Array.isArray(outcome.result.choices)){
       const ids=outcome.result.choices.slice(0,8).map(row=>row.id);
       if(ids.length)await remember({...session,destinationChoice:{kind:c.args.kind,ids,...(c.args.kind==='document' && outcome.result.mode?{mode:outcome.result.mode}:{}),...(c.args.kind==='cashflow' && outcome.result.date?{date:outcome.result.date}:{}),until:Date.now()+120000}});
     }
     if(outcome.review?.preview.kind==='cashflow' && body.chatId){
       const {accountId,currency}=outcome.review.preview;
       await remember({...session,reviewContext:{kind:'cashflow',bankSessionId:session.sessionId,accountId,currency,until:Date.now()+120000}});
     }
     if(outcome.documentReference)documentsRead.set(outcome.documentReference.id,outcome.documentReference.revision);
     workspaceReview=outcome.review;finish(workspaceReview?'workspace_review_ready':'workspace_review_unavailable');
     const result=workspaceReview?{...outcome.result,presentation:reviewPresentation(workspaceReview.preview)}:outcome.result;
     feedback(calls,result);sealed=true;continue;
   }catch(error){return providerFailure(error.code||'bank_read_unavailable',error.status?error.message:'Не удалось проверить предложение по данным банка. Попробуйте позже.')}
 }
 if(calls.some(c=>isWorkspaceRead(c.name) || ['promises','incomeForecast'].includes(c.name)) &&
    calls.some(c=>!isWorkspaceRead(c.name) && !['accounts','payees','transactions','status','promises','incomeForecast'].includes(c.name))){
   feedback(calls,{validation:'separate_workspace_read',instruction:'Сначала запроси нужные сведения отдельно от подготовки банковских действий.'});continue;
 }
 if(calls.some(c=>c.name==='proposeBatch')){
   if(calls.length!==1 || repeating || selectedPayee){feedback(calls,{validation:'batch_requires_separate_request'});continue}
   expectedTool=undefined;
   const finish=actions.begin('terms_unknown');
   const {accounts,payees}=batchDirectory || await paymentDirectory().then(([a,p])=>({accounts:a.accounts,payees:p.payees}));
   let rawItems=batchDirectory?completeRowQuotes(calls[0].args.items,batchDirectory.rows):calls[0].args.items;
   // Each independently worded order can identify every field without relying on the model
   // to copy an ID or a decimal. Shared terms and incomplete rows still use normal batch evidence.
   if(batchDirectory?.rows.length===requestedCount && batchDirectory.rows.every(row=>{
     if(!paymentOrder.test(row.quote))return false;
     const written=writtenPaymentFields(row.quote,accounts,payees);
     return written && Object.keys(proposal).every(key=>written[key]!==undefined && written[key]===row[key]);
   }))rawItems=batchDirectory.rows;
   const slotReply=savedBatch && (paymentSlots(body.message,accounts,payees) || payees.some(p=>[p.id,p.name].includes(body.message.trim())));
   const evidence=commonFollow?{text:batchText,items:rawItems,continued:true}:completeBatchEvidence(body.message,rawItems,savedBatch,slotReply);
   const result=verifyBatch(evidence.text,evidence.items,accounts,payees,groundedRecipient,explicitAmountMinor,commonFollow);
   if(!result.rows){
     finish('terms_incomplete');
     const missing=result.commonEvidence || clarificationEvidence(evidence.text,evidence.items,result);
     delete result.commonEvidence;
     if(missing && body.chatId){
       await remember({...session,batchEvidence:missing});keepBatchEvidence=true;
     }
     paymentIssue=localPaymentIssue(result);
     const {validation,...evidenceFields}=result;
     feedback(calls,{...evidenceFields,...(!['quote_not_unique','overlapping_quotes'].includes(validation)?{validation}:{}),paymentIssue});sealed=true;continue;
   }
   if(evidence.continued && body.requestId){
     await remember({...session,batchEvidence:{...savedBatch,answered:body.requestId}});keepBatchEvidence=true;
   }
   feedback(calls,await prepareBatchRows(result.rows,finish));sealed=true;continue;
 }
 if(!repeating && calls.some(c=>c.name==='registerPromise')){
   if(calls.length!==1){feedback(calls,{validation:'promise_operations_must_be_separate'});continue}
   const c=calls[0];
   if(expectedTool==='registerPromise'){expectedTool=undefined;sealed=true}
   let result;
   const terms=collection?.complete?verifyPromiseFields(c.args,collection.terms,promiseToday):null;
   if(!terms){result={registered:false,validation:'promise_terms_unverified',requiredFields:['payer','amountMinor','currency','date']}}
   else{
     const query=new URLSearchParams({date:terms.date,currency:terms.currency});
     if(terms.accountId)query.set('accountId',terms.accountId);
     const {date,account}=await bank('promise-reviews?'+query);
     if(!account){result={registered:false,validation:'promise_account_unavailable',field:'accountId'}}
     else if(!date){result={registered:false,validation:'invalid_calendar_date',field:'date'}}
     else{
       const reviewed={...terms,date,accountId:account.id};
       const version=body.requestId||randomUUID(),until=Date.now()+300000;
       const key=revisedDate?previousPlan.key:body.chatId?promiseDecisionKey(body.chatId,version):version;
       if(revisedDate && !await claimPromiseVersion(env,scopedRequest,{...previousPlan,sid},'replaced:'+version,timing))
         return send(409,{code:'promise_version_closed',error:'Эта карточка уже закрыта или изменена. Проверьте актуальное план-поступление.'});
       if(body.chatId)await remember({...session,reviewContext:{kind:'promise',bankSessionId:session.sessionId,key,version,terms:reviewed,until,accountName:account.name}});
       const ticket=tokens.seal({kind:'promise',sid,key,...(body.chatId?{version}:{}),terms:reviewed,until});
       promiseBinding=undefined;promiseReview={terms:reviewed,ticket,accountName:account.name};sealed=true;
       actions.events.push('promise_preview');
       result={status:'awaiting_human_decision',registered:false,payer:terms.payer,amount:(terms.amountMinor/100).toFixed(2)+' '+terms.currency,date,credited:false,accountId:account.id,accountName:account.name};
     }
   }
   feedback(calls,result);continue;
 }
 if(selectedPayee && !selectedReady && calls.some(c=>c.name==='propose'||c.name==='collect')){feedback(calls,{selectedPayeeId:selectedPayee.id,status:'selection_recorded',verifiedTerms:Object.fromEntries(Object.keys(proposal).filter(k=>active[k]!==undefined).map(k=>[k,active[k]]))});continue}
 if(repeating){
   if(calls.length!==1 || calls[0].name!==repeatStep){
     feedback(calls,{validation:'unexpected_repeat_tool',required:repeatStep});continue;
   }
   if(repeatStep==='transactions'){
     const {result}=await findRepeat(true);
     selected=result.transaction;
     repeatStep=selected?'transactionReference':'done';
     if(result.status==='clarify_once'){
       const {accounts}=await readTool(actions,'accounts',{},bank);
       await remember({...session,repeatChoice:{selector,signature:result.signature}});
       return send(200,{source:'bank',message:repeatChoicesText(result,accounts)});
     }
     if(choice){
       nextChoice={...choice,answered:body.requestId||true};
       // Claim a clarification before any draft write. A retry with the same
       // request ID can reuse it, but competing answers cannot both consume it.
       if(!choice.answered)await remember({...session,repeatChoice:nextChoice});
     }
     const {signature,...visible}=result;
     feedback(calls,visible);continue
   }
   if(repeatStep==='propose' && !Object.keys(proposal).every(k=>calls[0].args[k]===active[k])){
     feedback(calls,{validation:'repeat_terms_mismatch',verifiedTerms:Object.fromEntries(Object.keys(proposal).map(k=>[k,active[k]]))});continue
   }
 }
 if(calls.some(c=>c.name==='transactionReference')){
   if(calls.length!==1){feedback(calls,{validation:'reference_separately'});continue}
   const finish=actions.begin('reference_unknown');
   const {accountId,transactionId,mode}=calls[0].args;
   if(repeating && (mode!=='repeat' || selected.id!==transactionId || selected.accountId!==accountId)){
     finish('reference_unavailable');feedback(calls,{validation:'use_selected_reference',transaction:selected});continue
   }
   let tx,accounts,payees;
   if(repeating){
     const [{result:fresh,payees:directory},accountList]=await Promise.all([findRepeat(),bank('accounts')]);
     repeatStep='done';
     if(fresh.status!=='selected' || JSON.stringify(fresh.transaction)!==JSON.stringify(selected)){
       finish('reference_unavailable');feedback(calls,{validation:'history_changed'});continue
     }
     tx=fresh.transaction;accounts=accountList.accounts;payees=directory;
   }else{
     const [ledger,[accountList,payeeList]]=await Promise.all([bank('transactions?accountId='+encodeURIComponent(accountId)),paymentDirectory()]);
     tx=ledger.transactions.find(t=>postedOutgoing(t) && t.id===transactionId && t.accountId===accountId);
     accounts=accountList.accounts;payees=payeeList.payees;
   }
   const account=accounts.find(a=>a.id===accountId && a.status==='open' && a.currency===tx?.currency);
   const payee=payees.find(p=>p.id===tx?.payeeId);
   if(!account||!payee||!Number.isSafeInteger(account.balanceMinor)||!Number.isSafeInteger(tx?.amountMinor)||tx.amountMinor<=0||tx.amountMinor>proposal.amountMinor.maximum){finish('reference_unavailable');feedback(calls,{validation:'reference_unavailable'});continue}
   finish('reference_found');
   const repeat=/^(?:если хватает,? )?(?:подготовь|подготовьте) такой же перевод(?: тому же получателю)?(?: с того же счета)?(?:,? но на (\d{1,7}(?:[.,]\d{1,2})?) (byn|usd))?[.!]?(?: только черновик[.!]?)?$/u.exec(body.message.toLowerCase().replace(/ё/gu,'е').trim());
   if(mode==='repeat' && !repeating && !(reference?.binding===binding && reference.id===tx.id && reference.accountId===accountId && repeat && (!repeat[2] || repeat[2].toUpperCase()===tx.currency))){feedback(calls,{validation:'unverified_repeat'});continue}
   refUpdate={binding,id:tx.id,accountId};
   const amountMinor=!repeating && mode==='repeat' && repeat?.[1]?Math.round(Number(repeat[1].replace(',','.'))*100):tx.amountMinor;
   const terms={accountId,payeeId:payee.id,currency:tx.currency,amountMinor};
   const funds=await paymentFunds(account,terms);
   const sufficient=funds.totalMinor!==undefined?funds.shortfallMinor===0:funds.balanceMinor>=amountMinor;
   if(mode==='repeat' && !sufficient){
     paymentIssue=localPaymentIssue({validation:'insufficient_funds',funds});await keepRejectedTerms(terms);sealed=true;
   }
   if(mode==='repeat' && sufficient){active={...terms,key:body.requestId||randomUUID()};collectedThisTurn=true;if(repeating)repeatStep='propose'}
   feedback(calls,{verifiedTerms:terms,accountName:account.name,recipientName:payee.name,balanceMinor:funds.balanceMinor,sufficient,...(funds.totalMinor!==undefined?{feeMinor:funds.feeMinor,totalMinor:funds.totalMinor}:{}),...(paymentIssue?{paymentIssue}:{})});continue
 }
 if(calls.some(c=>c.name==='collect')){
   if(calls.length!==1){feedback(calls,{validation:'collect_separately'});continue}
   if(protectedModel && calls[0].args.mode==='clear' && !stopCollection){
     feedback(calls,{validation:'clarify_collection_clear',cleared:false,bankChanged:false});sealed=true;continue;
   }
   feedback(calls,await collectPayment(calls[0].args.mode));continue;
 }

 if(calls.length===1 && calls[0].name==='propose' && expectedTool==='propose' && !Object.keys(proposal).every(k=>calls[0].args[k]===active[k])){feedback(calls,{validation:'verified_terms_required',verifiedTerms:Object.fromEntries(Object.keys(proposal).map(k=>[k,active[k]]))});continue}
 if(calls.length===1 && calls[0].name==='propose' && collectedThisTurn && Object.keys(proposal).every(k=>calls[0].args[k]===active[k])){
   feedback(calls,await prepareVerifiedDraft(calls[0].args));continue;
 }
 if(calls.some(c=>c.name==='propose')){
   if(calls.some(c=>c.name!=='propose')){rejectTerms(calls,'mixed_payment_tools');continue modelLoop;}
   checkedTerms=actions.begin('terms_unknown');
   const [{accounts},{payees}]=await paymentDirectory();
   const recipients=calls.map(c=>payees.find(p=>p.id===c.args.payeeId));
   if(recipients.some(p=>!p || (target && p.id!==target))){rejectTerms(calls,'recipient_unverified',{directoryRequired:true});continue modelLoop;}
   const group=/^([^:\n]+):\s*([^:]+)$/u.exec(body.message);
   const count=group && /(?:^|\s)(два|две|три|2|3)\s+(?:отдельных\s+)?(?:учебных\s+)?перевод[а-я]*\s+получателю\s+/iu.exec(group[1]);
   const shared=count && (['три','3'].includes(count[1].toLowerCase())?3:2)===calls.length && groundedRecipient(group[1],payees);
   let terms=shared?group[2]:body.message;
   if(shared){
     const suffix=calls.length===2?/\.\s+Нужны (?:только черновики|два отдельных черновика без отправки)\.\s*$/iu:/\.\s+Нужны только черновики\.\s*$/iu;
     terms=terms.replace(suffix,'');
   }
   const clauses=terms.split(/;|\n|\s+и\s+/iu);
   if(clauses.length!==calls.length){rejectTerms(calls,'recipient_unverified',{directoryRequired:true});continue modelLoop;}
   const amounts=calls.map(({args},i)=>explicitAmountMinor(clauses[i],args.currency,recipients[i]));
   const amountsValid=amounts.every(Number.isSafeInteger);
   if(shared){
     // Only inherit the header for amount/currency/source lines with no other recipient text.
     const line=/^\s*(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:BYN|USD|доллар(?:ов|а)?|рублей|рубля|рубль)\s+(?:с|со)\s+(?:(?:сч[её]та)\s+)?(?:основн(?:ой|ого)|резервн(?:ый|ого)|валютн(?:ый|ого)|main|reserve|usd)(?:\s+сч[её]та)?\s*[.!]?\s*$/iu;
     if(calls.some(({args},i)=>shared!==args.payeeId || !line.test(clauses[i]))){rejectTerms(calls,'recipient_unverified',{directoryRequired:true});continue modelLoop;}
    }else if(calls.some((c,i)=>groundedRecipient(clauses[i],payees,target)!==c.args.payeeId)){
     rejectTerms(calls,amountsValid?'recipient_unverified':'payment_terms_unverified',{directoryRequired:true});continue modelLoop;
   }
   if(!amountsValid){rejectTerms(calls,'amount_or_currency_unverified');continue modelLoop;}
   const names={main:/основн|\bmain\b/iu,reserve:/резервн|\breserve\b/iu,usd:/валютн|долларов.*сч[её]т/iu,archive:/архивн|\barchive\b/iu};
   const explicit=text=>accounts.filter(a=>names[a.id]?.test(text));
   const header=group && /^(?:(?:два|три|2|3)\s+перевода|переводы\s+(?:два|три))\s+(?:с|со)\s+(?:сч[её]та\s+)?(?:основного|резервного|валютного|архивного)(?:\s+сч[её]та)?$/iu.test(group[1].trim())?group[1]:'';
   const headerSources=explicit(header);
   for(const [i,{args}] of calls.entries()){
     const account=accounts.find(a=>a.id===args.accountId);
     const clause=clauses.length===calls.length?clauses[i]:body.message;
     const sources=Array.from(new Set([...headerSources,...explicit(clause)]));
     const currencies=[...new Set([...clause.matchAll(/(?<!\p{L})(usd|byn|доллар(?:ов|а)?|бакс(?:ов|а)?|рублей|рубля|рубль)(?!\p{L})/giu)].map(m=>/^(?:usd|доллар|бакс)/iu.test(m[0])?'USD':'BYN'))];
     if(currencies.length>1 || (currencies.length===1 && currencies[0]!==args.currency) || !account || account.currency!==args.currency)
       {rejectTerms(calls,'currency_mismatch',{conversionAvailable:false});continue modelLoop;}
     if(account.status!=='open'||sources.some(a=>a.status!=='open')){rejectTerms(calls,'account_closed',{openAccounts:accounts.filter(a=>a.status==='open').map(({id,name,currency})=>({id,name,currency}))});continue modelLoop;}
     if(sources.length!==1 || sources[0].id!==account.id){
       const candidates=accounts.filter(a=>a.status==='open' && a.currency===args.currency);
       if(sources.length || !currencies.length || candidates.length!==1 || candidates[0].id!==account.id)
         {rejectTerms(calls,'source_account_unverified',{currency:args.currency,openAccounts:candidates.map(({id,name})=>({id,name}))});continue modelLoop;}
     }
   }
   if(calls.some(({args},i)=>args.amountMinor!==amounts[i])){
     paymentIssue=localPaymentIssue({validation:'amount_mismatch'});checkedTerms('terms_incomplete');feedback(calls,{validation:'amount_mismatch',draftCreated:false,paymentIssue});continue;
   }
   for(const [index,{args}] of calls.entries()){
     const account=accounts.find(a=>a.id===args.accountId);
     if(account.balanceMinor>=args.amountMinor)continue;
     const funds=await paymentFunds(account,args);
     if((funds.totalMinor??funds.amountMinor)<=funds.balanceMinor)continue;
     if(calls.length===1)await keepRejectedTerms(args);
     paymentIssue=localPaymentIssue({validation:'insufficient_funds',funds,...(calls.length>1?{item:index+1}:{})});
     checkedTerms('terms_insufficient');feedback(calls,{validation:'insufficient_funds',paymentIssue});sealed=true;continue modelLoop;
   }
   checkedTerms('terms_ready');paymentIssue=null;
   const requestId=body.requestId||randomUUID();
   for(const [i,{args}] of calls.entries()){
     const account=accounts.find(a=>a.id===args.accountId);
     try{
       const funds=await shortfallForGroup(args,account);
       if(funds){
         actions.events.push('terms_insufficient');
         const outcomes=[...cards.map(()=>({status:'pending'})),{status:'insufficient_funds',funds}];
         paymentIssue=draftIssue(outcomes,calls.length);
         feedback(calls,{paymentIssue,requiresIndividualHumanConfirmation:true});sealed=true;continue modelLoop;
       }
       cards.push(await review(args,account,recipients[i],requestId,i));
     }catch(error){
       const outcomes=calls.slice(0,i).map(()=>({status:'pending'}));
       if(error instanceof InsufficientFunds && calls.length===1)await keepRejectedTerms(args);
       outcomes.push({status:failedDraftState(error),funds:error.funds});
       paymentIssue=draftIssue(outcomes,calls.length);
       // A lost response cannot establish whether the bank created this draft.
       for(const [j,call] of calls.entries()){
         feedback([call],{status:j<i?'pending_human_review':j===i?outcomes[i].status:'not_submitted',paymentIssue});
       }
       sealed=true;continue modelLoop;
     }
   }
   feedback(calls,{status:'pending_human_review'});sealed=true;continue;
 }
 for(const {name,args,id:callId} of calls){
 if(name==='promises' || name==='incomeForecast'){
   const finish=actions.begin('promises_unknown');
   try{
     const snapshot=await bank('promises');
     const result=promiseRead(snapshot,name);
     messages.push({role:'tool',tool_call_id:callId,content:JSON.stringify(result)});
     finish(name==='incomeForecast'?'forecast_read':'promises_read');
     if(name==='promises' && planColumns){
       verifiedPlanRows=result.records;
       expectedTool=undefined;sealed=true;
       messages.push(systemPrompt('В ответе нужна таблица из всех банковских строк. Для каждой верни только эти выбранные поля: '+planColumns.join(', ')+'. Перепиши значения дословно, включая имена плательщиков. Для каждой строки сохрани её собственные сумму и дату.'));
     }
   }catch{return unavailableRead()}
   continue;
 }
 if(isWorkspaceRead(name)){
   try{
     const content=await readWorkspace(name,args);
     if(recordRequest?.name===name){
       const data=JSON.parse(content);
       emptyRecordMessage=emptyRecordReply(name,data);
       if(name==='documents'){
         verifiedDocument=data;
         if(!data.documents.length)return send(200,{source:'bank',message:documentEvidenceReply(recordRequest,data)});
       }
       if(name==='documentDetail'){
         if(!data.found)return send(200,{source:'bank',message:documentEvidenceReply(recordRequest,data)});
         verifiedDocument=data;
         // Keep the read revision even when the model cannot narrate this result.
         const revision=documentsRead.get(data.document.id);
         if(revision)await remember({...session,lastReadDocument:{id:data.document.id,revision,bankSessionId:session.sessionId,until:Date.now()+120000}});
       }
       requiredReadFacts=requiredRecordFacts(recordRequest,data);
       expectedTool=undefined;sealed=true;
     }
     if(name==='documentDetail')lastDocumentMissing=JSON.parse(content).found!==true;
     hasWorkspaceResult=true;
     messages.push({role:'tool',tool_call_id:callId,content});
   }catch{return unavailableRead()}
   continue;
 }
 if(name==='status' && statusReference?.id && expectedTool==='status'){
   if(args.draftId!==statusReference.id)return providerFailure('model_malformed',completionErrors.malformed);
   expectedTool=undefined;sealed=true;
 }
 if(name==='transactions' && expectedTool==='transactions')expectedTool=undefined;
 if(name==='accounts' && (session.amountChoice || active?.recipientHint?.length)){await remember({...session,amountChoice:undefined,collection:active?.recipientHint?.length?undefined:active});if(active?.recipientHint?.length){active=null;transferUpdate=null}}
 let result;
 const searchArgs=requestedStatement && name==='transactions'?boundStatement || {...args,...requestedStatement}:args;
 if(name==='transactions' && !validStatementPeriod(searchArgs)){
   return send(200,{source:'system',error:'Проверьте даты поиска. Дата начала должна быть раньше даты окончания или совпадать с ней.'});
 }
 try{result=await readTool(actions,name,searchArgs,bank)}catch{return unavailableRead()}
 if(name==='status' && statusReference?.id){
   verifiedDraftState=readDraftState(result,statusReference.id);
   if(!verifiedDraftState)return unavailableRead();
   result={status:verifiedDraftState};
 }
 if(name==='transactions' && requestedStatement && calls.length===1 && onlyEmptyStatement()){
   return send(200,{source:'bank',message:emptyTransactions});
 }
 if(name==='transactions' && boundStatement)sealed=true;
 if(name==='transactions' && specificStatement && result.transactions.length){
   const parties=new Map(result.transactions.map(row=>[row.payeeId,row.payeeName]));
   if(parties.size>1){
     const choices=[...parties].map(([payeeId,name])=>({payeeId,name}));
     messages.push({role:'tool',tool_call_id:callId,content:JSON.stringify({status:'clarify_once',choices})},
       systemPrompt('По указанному имени найдены операции нескольких контрагентов. Предложи выбрать нужного из найденных. До выбора не называй отдельную операцию.'));
     sealed=true;continue;
   }
   const row=singleStatementRow(result.transactions,specificStatement.order);
   if(!row)return unavailableRead();
   if(row.direction==='outgoing' && row.status==='posted')refUpdate={binding,id:row.id,accountId:row.accountId};
   return send(200,{source:'bank',message:singleStatementReply(row,specificStatement.order)});
 }
 if(name==='accounts' && accountWithoutOrder){
   verifiedAccountSelection=result.accounts.find(row=>row.id===accountWithoutOrder && row.status==='open');
   if(!verifiedAccountSelection)return send(200,{source:'bank',message:accountQuestion()});
   expectedTool=undefined;sealed=true;
   const {id,name,currency}=verifiedAccountSelection;
   messages.push({role:'tool',tool_call_id:callId,content:JSON.stringify({account:{id,name,currency},draftCreated:false})},
     systemPrompt('Человек назвал только проверенный счёт. Предыдущая тема закрыта. Коротко спроси, что он хочет сделать с этим счётом. Другие действия не запрошены.'));
   continue;
 }
 if(name==='accounts')accountRows=result.accounts;
 if(name==='payees'){
   const rows=result.payees.slice(0,40);
   if((args.offerSelection || needsDirectory) && body.chatId){
     directory=payeeDirectory(result.payees);
     if(needsDirectory){
       active={...active,key:active?.key||body.requestId||randomUUID(),until:Date.now()+120000};
       await remember({...session,collection:active});
       transferUpdate={binding,operation:active.key,terms:Object.fromEntries(Object.keys(proposal).filter(key=>active[key]!==undefined).map(key=>[key,active[key]]))};
       needsDirectory=false;sealed=true;
     }
   }
   while(rows.length && Buffer.byteLength(JSON.stringify({payees:rows}))>3800)rows.pop();
   result.payees=rows;
   await remember({...session,recipients:rows.map(p=>p.id),listedUntil:Date.now()+120000});
 }
 const content=JSON.stringify(name==='transactions'?transactionPage(result.transactions):result);
 check(Buffer.byteLength(content)<=4000);
 messages.push({role:'tool',tool_call_id:callId,content})}}
 return providerFailure('model_malformed',completionErrors.malformed);
 }catch(error){if(error instanceof PaymentDirectoryUnavailable)return send(503,{code:'bank_read_unavailable',error:'Не удалось получить счета или справочник получателей из банка. Проверьте последние операции в разделе «История операций» или вернитесь к переводу позже.'});
 if(error.bankStatus>=500)return send(503,{code:'bank_unavailable',error:unavailableBank});
 if(error instanceof MemoryUnavailable)return send(503,{code:'memory_unavailable',error:'Память диалога недоступна. Повторите поручение позже.'});
 if(error instanceof MemoryChanged)return send(409,{code:'memory_changed',error:'Поступил другой ответ. Повторите уточнение.'});
 if(error.editCode==='promise_decided')return send(409,{code:'promise_decided',error:'Решение по этой карточке уже принято. Проверьте раздел «План-поступления».'});
 if(error.editCode==='draft_unavailable')return send(409,{code:error.editCode,error:'Эта версия уже закрыта, изменена или истекла.'});
 if(error.editCode==='edit_invalid')return send(422,{code:error.editCode,error:'Банк не принял изменения. Проверьте условия.'});
 if(error instanceof InsufficientFunds)return send(409,{code:'insufficient_funds',error:(error.funds?fundsDescription(error.funds):'На счёте недостаточно средств.')+' Укажите меньшую сумму или другой счёт списания.',...(error.funds?{funds:error.funds}:{})});return send(400,{error:'Не удалось выполнить запрос. Проверьте доступность сервиса и повторите попытку.'})}}
}
export default makeHandler();
