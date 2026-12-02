import {randomBytes} from 'node:crypto';
import {contourTextContext,encodeContourText} from './contour-privacy-text.js';
import {isPromiseDateText} from './promise-evidence.js';
import {readSystemParts} from './contour-prompt-parts.js';
import {tools as catalog} from './bank-tool-contracts.js';
import {decisionLabels,reviewLabels} from './public/workspace-review-labels.js';

// Field names are protocol vocabulary. In particular, a field supplied by a
// document, a customer, or an extension is not itself safe to send as a JSON key.
const words=s=>new Set(s.trim().split(/\s+/u));
const money=words('amountMinor balanceMinor availableMinor availableBalanceMinor totalMinor feeMinor shortfallMinor floorMinor previousMinor newMinor actualMinor promisedMinor balanceAfterMinor currentBalanceMinor requestedAmountMinor requiredMinor previousFloorMinor debitMinor actualIncomingMinor actualOutgoingMinor actualCloseMinor expectedIncomingMinor estimatedOutgoingMinor projectedCloseMinor');
const counters=words('offset nextOffset limit count total requestedCount item index size maximum newDrafts omitted row readRevision');
const dates=words('date dueDate from to today start end endInclusive asOf');
const decimalMoney=words('amount balance available floor currentBalance totalAmount fee shortfall actualIncoming actualOutgoing actualClose expectedIncoming estimatedOutgoing projectedClose');
const identifier=words('id payeeId accountId draftId transactionId documentId receiptId promiseId selectedPayeeId previousAccountId lastReadId payerId selectedId previouslyReadDocumentId');
const names=words('name payer recipient sourceAccount accountName payeeName payerName recipientName title number fileName signer sender cancelledBy');
const structure=words(`
  accounts account drafts draft transfers transfer transactions transaction payees payee recipients selected selectedPayee
  documents document attachment receipts receipt promises promise floors days rows items periods series weeks months week month
  settings preview presentation choices actions requiredTool requestedTool requestedRows requested sourceAccounts batchAwaitingDetails
  verifiedTerms verifiedCollection verifiedBankResult reviewedDrafts draftCreated missingFields possibleRecipients missing missingTerms
  decision state data found direction status kind mode currency order validation result reason field fields confirmation confirmed
  selectedId selectedAccount selectionRequired offerSelection restored authorizesDraft sufficient signed sent withdrawn changed saved
  accountChoices unassigned reviewed approved requiresIndividualHumanConfirmation completed excluded pending firstButton finalButton nextButton
  cleared alreadyHandled buttonLabel label cardButton effect appliesChange location opensOnUserClick screenOpened requiresSeparateHumanClick
  next operation type tooltip warning warnings funds paymentIssue requestedFields documentForm candidates criteria
  promiseCollection payerCandidates recipientDirectory records incoming columns method zone enabled currencies receivedToday
  ordinalRecipient transactionReference readReference destinations destinationChoice quotes requiredFields ambiguous complete registered showList
  directorySource promiseReviewAvailable counterpartyForm editableNameField confirmationButton bankChanged counterpartySavedByThisRequest
  promiseRegisteredByThisRequest counterpartyRequestDeclined repeatDeclined existingPaymentsChanged draftRequestSent newDrafts
  offeredChoice previouslySelectedAccount actionInfo requestedAction action nextAction firstAction finalAction receiptAvailable bodyTruncated signature delivery cancellation
  previousStatus signedAt sentAt cancelledAt at revision next code column ids lastReadId transactionId selectedPayeeId
  userMessage quote selector terms accountIds payeeIds confirmedFields details body text unp inn iban bic phone email address
`);
const permitted=new Set([...money,...counters,...dates,...decimalMoney,...names,...identifier,...structure]);
const publicFields=words('accountId amountMinor currency payeeId payer date получатель сумма счёт валюта');
publicFields.add('счёт списания');
const movements=['actualIncoming','actualOutgoing','actualClose','expectedIncoming','estimatedOutgoing','projectedClose'];
const reviewControls=new Set([...Object.values(reviewLabels),...Object.values(decisionLabels),'Открыть демо-поступление',
  'Отправить','Подтвердить отправку','Подписать и отправить','Подтвердить подпись и отправку']);
const fixedEnums={
  label:reviewControls,buttonLabel:reviewControls,effect:words('open_screen_only show_document_confirmation show_signature_confirmation'),
  location:words('inside_opened_screen'),
  mode:words('inspect repeat start update clear resume create standalone promise edit cancel match view sign send signAndSend'),
  currency:words('BYN USD'),direction:words('incoming outgoing'),order:words('newest oldest'),
  kind:words('document receipt draft chart incoming balanceFloor promise promiseReview reviewPromise cashflow week month'),
  status:words('open closed pending signed unsigned sent cancelled canceled replaced expired posted rejected confirmed review pending_human_review active matched overdue unchanged ready clarify_once selected scheduled ok partial_range outside_month account_forecast_unavailable choose_one_account account_unavailable currency_unavailable'),
  confirmation:words('explicit_user_click_on_each_card'),
  columns:new Set(['date',...movements]),zone:words('Europe/Minsk'),directorySource:words('bank unavailable'),
  missingFields:publicFields, missing:publicFields, ambiguous:publicFields, requiredFields:publicFields, field:publicFields,
  validation:words('batch_limit batch_requires_separate_request no_verified_update currency_mismatch unavailable_terms_or_funds insufficient_funds amount_mismatch directory_required prepare_requested_review verify_current_payment_fragment separate_workspace_read promise_operations_must_be_separate promise_terms_unverified promise_account_unavailable invalid_calendar_date unexpected_repeat_tool repeat_terms_mismatch reference_separately use_selected_reference history_changed reference_unavailable unverified_repeat collect_separately verified_terms_required draft_status_unknown not_submitted'),
};
const schemas=new Map(catalog.map(({function:spec})=>[spec.name,spec.parameters]));
const toolInputs=Object.fromEntries(catalog.map(({function:spec})=>[spec.name,Object.keys(spec.parameters.properties)]));
for(const {function:spec} of catalog){
  for(const [key,prop] of Object.entries(spec.parameters.properties)){
    if(fixedEnums[key] && prop.enum)for(const item of prop.enum)fixedEnums[key].add(item);
  }
}
const expectedTools=new Set(Object.keys(toolInputs));
const optionalEmptyReads=new Set(['accounts','transactions','promises','incomeForecast','monthlyCashflow','balanceFloors','documents','receipts','pendingDrafts']);
const clarification='Используй доступные банковские инструменты. Возвращай непрозрачные ссылки на предоставленные значения без изменений. Действия с деньгами подтверждает пользователь.';
class UnusableContourMessage extends Error {}
const fault=()=>{throw new UnusableContourMessage('Unusable protected model message')};
export class InvalidContourReply extends Error {
  constructor(reason='envelope'){super('Invalid protected model response');this.code='contour_model_reply_invalid';this.reason=reason}
}
export class IncompleteContourReference extends InvalidContourReply {
  constructor(){super('reference_fragment')}
}
export class InvalidContourArguments extends InvalidContourReply {
  constructor(reason='arguments_schema'){super(reason)}
}
const exactReference=/\[R_[0-9A-V]{12}\]/gu;
const referenceFragment=/(?:\[\s*R(?:EF)?(?=\s*[_….*:\]\-])|\bR(?:EF)?\s*(?:_|…|\.{2,}))/iu;
const plain=v=>v!==null && typeof v==='object' && !Array.isArray(v) && [Object.prototype,null].includes(Object.getPrototypeOf(v));
function isoDate(value){
  if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value))return false;
  const day=new Date(value+'T00:00:00Z');
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0,10)===value;
}
function safeScalar(key,value){
  if(value===null || typeof value==='boolean')return true;
  if(money.has(key))return Number.isSafeInteger(value) && Math.abs(value)<=1_000_000_000_000;
  if(counters.has(key))return Number.isSafeInteger(value) && value>=0 && value<=10000;
  if(dates.has(key))return isoDate(value) || ['today','tomorrow','monthEnd'].includes(value) || key==='date' && isPromiseDateText(value);
  if(key==='currencies')return fixedEnums.currency.has(value);
  if(fixedEnums[key] instanceof Set)return fixedEnums[key].has(value);
  if(['required','requiredTool','requestedTool'].includes(key))return expectedTools.has(value);
  if(decimalMoney.has(key))return typeof value==='string' && /^-?\d{1,13}\.\d{2}(?: (?:BYN|USD))?$/u.test(value);
  return false;
}

const indexedFields=new Set([...names,...identifier,'payerCandidates','unp','inn','iban','bic','phone','email','address','ids','accountIds','payeeIds']);
const scalarKeys=new Set([...identifier,...names,...money,...dates,...decimalMoney,'unp','inn','iban','bic','phone','email','address','body','text','quote','mode','kind','currency','status']);
const lexemes=value=>[...value.matchAll(/[\p{L}\p{M}\p{N}_]+|[^\s]/gu)].map(match=>({
  word:match[0].normalize('NFC').toLowerCase().replaceAll('ё','е'),
  start:match.index,end:match.index+match[0].length
}));

// A bounded trie gives known bank names priority even when all their words also
// belong to the public banking vocabulary. Compare whole words, longest first.
const pairedQuotes=new Map([['«','»'],['"','"'],['„','“'],['“','”']]);
function identityIndex(){
  const root=new Map();
  let nodes=0;
  function insert(raw,token){
    if(typeof raw!=='string' || !raw.trim())return;
    const parts=lexemes(raw);
    if(parts.length>128)fault();
    let children=root;
    for(const {word} of parts){
      if(!children.has(word)){
        if(++nodes>120000)fault();
        children.set(word,new Map());
      }
      children=children.get(word);
    }
    children.token??=token;
  }
  function encode(value,alias){
    if(value.length>16000)return alias(value,'text');
    const tokens=lexemes(value),segments=[];
    let pos=0,context;
    for(let i=0;i<tokens.length;i++){
      let found,children=root;
      for(let j=i;j<tokens.length && (children=children.get(tokens[j].word));j++){
        if(children.token)found={token:children.token,last:j};
      }
      if(!found)continue;
      // The account ID "usd" is also a currency unit. In an explicit sum the
      // unit is public; let the money parser read its number and currency together.
      if(i===found.last && ['usd','byn'].includes(tokens[i].word) && i>0 &&
          (/^\d{1,5}$/u.test(tokens[i-1].word) || ['валюта','валюте','в'].includes(tokens[i-1].word)))continue;
      context??=contourTextContext(value);
      let start=tokens[i].start,end=tokens[found.last].end;
      // A pair of quotes wraps one private name. Treating the quote marks as
      // independent private values creates two false selectors for the model.
      if(start>pos && end<value.length && pairedQuotes.get(value[start-1])===value[end]){start--;end++;}
      const before=encodeContourText(value.slice(pos,start),alias,context);
      if(before)segments.push(before);
      segments.push(found.token);
      i=found.last;
      pos=end;
      if(tokens[i+1]?.end===end)i++;
    }
    const after=encodeContourText(value.slice(pos),alias,context);
    if(after)segments.push(after);
    return segments.join(' ');
  }
  return {insert,encode};
}

// One map per provider request. The same value in a tool enum, a bank row,
// history and the next user message must receive the same reference.
export function createContourPrivacy(){
  const outbound=new Map(),inbound=new Map(),historyIds=new Map();
  const index=identityIndex();
  function alias(value,field){
    if(typeof value!=='string' && typeof value!=='number')fault();
    const key=typeof value+'\0'+value;
    let token=outbound.get(key);
    if(!token){
      if(outbound.size>=12000)fault();
      // A short independent reference is easier for a model to copy exactly.
      // The reverse index is private to this round, including collision checks.
      do{
        const value=randomBytes(8).readBigUInt64BE() & 0x0fffffffffffffffn;
        token='[R_'+value.toString(32).toUpperCase().padStart(12,'0')+']';
      }while(inbound.has(token));
      outbound.set(key,token);
      inbound.set(token,{value,fields:new Set()});
    }
    const {fields}=inbound.get(token);
    if(!fields.has(field) && indexedFields.has(field))index.insert(value,token);
    fields.add(field);
    return token;
  }
  function encodeField(key,value,depth=0){
    if(depth>18)fault();
    if(scalarKeys.has(key) && value!==null && typeof value==='object')fault();
    if(key==='days' && Array.isArray(value)){
      return value.map(row=>{
        if(!Array.isArray(row))return encodeField('',row,depth+1);
        if(row.length!==1+movements.length || !isoDate(row[0]))fault();
        return row.map((cell,i)=>encodeField(i?movements[i-1]:'date',cell,depth+1));
      });
    }
    if(key==='receivedToday' && plain(value)){
      return Object.fromEntries([...fixedEnums.currency].filter(code=>Object.hasOwn(value,code))
        .map(code=>[code,encodeField('actualMinor',value[code],depth+1)]));
    }
    if(Array.isArray(value))return value.map(item=>encodeField(key,item,depth+1));
    if(plain(value)){
      const pairs=Object.entries(value).filter(([name,child])=>child!==undefined && permitted.has(name));
      return Object.fromEntries(pairs.map(([name,child])=>[name,encodeField(name,child,depth+1)]));
    }
    if(safeScalar(key,value))return value;
    if(typeof value==='string' && value.length===0)return '';
    return alias(value,key);
  }
  function text(value){
    if(typeof value!=='string')fault();
    return index.encode(value,alias);
  }
  function system(message){
    const parts=readSystemParts(message);
    if(parts)return parts.map(part=>typeof part==='string'?part:JSON.stringify(encodeField('',part.data))).join(' ');
    let parsed;
    try{parsed=JSON.parse(message.content)}catch{return clarification}
    return plain(parsed)?JSON.stringify(encodeField('',parsed)):clarification;
  }
  function encodeMessages(messages){
    if(!Array.isArray(messages) || !messages.length)fault();
    const prepared=new Map();
    for(const message of messages){
      if(!plain(message))fault();
      if(message.role==='system')prepared.set(message,system(message));
      if(message.role==='tool')prepared.set(message,JSON.stringify(encodeField('',JSON.parse(message.content))));
    }
    return messages.map(message=>{
      if(!plain(message))fault();
      const role=message.role;
      if(role==='system')return {role,content:prepared.get(message)};
      if(role==='tool'){
        const id=historyIds.get(message.tool_call_id);
        if(!id)fault();
        return {role,tool_call_id:id,content:prepared.get(message)};
      }
      if(role==='user')return {role,content:text(message.content)};
      if(role!=='assistant')fault();
      const result={role,content:message.content==null?null:text(message.content)};
      if(message.tool_calls?.length){
        result.tool_calls=message.tool_calls.map(call=>{
          const name=call?.function?.name;
          if(call.type!=='function' || !expectedTools.has(name) || typeof call.id!=='string' || !call.id || historyIds.has(call.id))fault();
          const id='call_'+randomBytes(12).toString('hex');
          historyIds.set(call.id,id);
          const args=JSON.parse(call.function.arguments);
          if(!plain(args) || Object.keys(args).some(k=>!toolInputs[name].includes(k)))fault();
          return {id,type:'function',function:{name,arguments:JSON.stringify(encodeField('',args))}};
        });
      }
      return result;
    });
  }
  function restoredText(value){
    if(typeof value!=='string')fault();
    // Validate the wire text before inserting originals: even a customer whose
    // literal name resembles a reference may be restored without a second pass.
    if(referenceFragment.test(value.replace(exactReference,'')))throw new IncompleteContourReference();
    return value.replace(exactReference,token=>{
      if(!inbound.has(token))throw new InvalidContourReply('unknown_reference');
      return String(inbound.get(token).value);
    });
  }
  function restoreArg(key,value){
    if(value===null || typeof value==='boolean'){
      if(key==='floorMinor' && value===null || key==='offerSelection' && typeof value==='boolean')return value;
      fault();
    }
    if(safeScalar(key,value))return value;
    if(typeof value!=='string')fault();
    const entry=inbound.get(value);
    if(!entry && referenceFragment.test(value) && !/^\[R_[0-9A-V]{12}\]$/u.test(value))throw new IncompleteContourReference();
    if(!entry && /^\[R_[0-9A-V]{12}\]$/u.test(value))throw new InvalidContourArguments('unknown_reference');
    if(identifier.has(key)){
      if(!entry || typeof entry.value!=='string' || ![...entry.fields].some(field=>identifier.has(field) || key==='id' && ['name','title','number','text','literal'].includes(field)))fault();
      return entry.value;
    }
    if(entry)return entry.value;
    if(key==='quote')return restoredText(value);
    fault();
  }
  function decodeObject(spec,args,offered){
    if(!plain(args) || !offered?.properties ||
        Object.keys(args).some(k=>!Object.hasOwn(spec.properties,k) || !Object.hasOwn(offered.properties,k)) ||
        [...(spec.required??[]),...(offered.required??[])].some(k=>!Object.hasOwn(args,k)))fault();
    return Object.fromEntries(Object.entries(args).map(([key,value])=>{
      const prop=spec.properties[key];
      const offeredProp=offered.properties[key];
      if(prop.type==='array'){
        if(!Array.isArray(value) || value.length<prop.minItems || value.length>prop.maxItems)fault();
        return [key,value.map(row=>decodeObject(prop.items,row,offeredProp.items))];
      }
      const restored=restoreArg(key,value);
      const type=restored===null?'null':Number.isSafeInteger(restored)?'integer':typeof restored;
      if(![prop.type].flat().includes(type) || prop.enum && !prop.enum.includes(restored) ||
          offeredProp.enum && !offeredProp.enum.includes(restored) ||
          type==='integer' && (restored<prop.minimum || restored>prop.maximum) ||
          type==='string' && (restored.length<prop.minLength || restored.length>prop.maxLength ||
          prop.pattern && !new RegExp(prop.pattern,'u').test(restored)))fault();
      return [key,restored];
    }));
  }
  function decodeCompletion(data,allowedNames=[],roundSchemas=schemas,forced){
    const allowed=new Set(allowedNames);
    const choice=data?.choices?.[0],m=choice?.message;
    if(data?.error || choice?.error || choice?.finish_reason==='error')throw new InvalidContourReply('provider_error');
    if(!plain(m))throw new InvalidContourReply('missing_message');
    if((m.role && m.role!=='assistant') || (m.content!=null && typeof m.content!=='string'))fault();
    const finish=choice.finish_reason;
    if(finish!=null && !['tool_calls','stop','length','content_filter'].includes(finish))fault();
    if(m.refusal || m.function_call)fault();
    const message={role:'assistant',content:null};
    if(m.tool_calls!=null){
      if(!Array.isArray(m.tool_calls) || m.tool_calls.length>8)fault();
      const originalIds=new Set();
      message.tool_calls=m.tool_calls.map(call=>{
        const name=call?.function?.name;
        if(!allowed.has(name) || !expectedTools.has(name))throw new InvalidContourReply('tool_name');
        if(call.type!=='function' || typeof call.id!=='string' || !call.id || originalIds.has(call.id))
          throw new InvalidContourReply('tool_envelope');
        originalIds.add(call.id);
        const offered=roundSchemas.get(name);
        let serialized=call.function.arguments;
        const missing=serialized===undefined,blank=typeof serialized==='string' && !serialized.trim();
        // Several native providers omit the JSON string for a parameterless read.
        // Only the sole requested read on a closed, zero-field schema can mean {}.
        if((missing || blank) && name===forced && m.tool_calls.length===1 && optionalEmptyReads.has(name) &&
           offered?.type==='object' && offered.additionalProperties===false && !offered.required?.length &&
           plain(offered.properties) && !Object.keys(offered.properties).length)serialized='{}';
        if(typeof serialized!=='string')throw new InvalidContourReply(missing?'arguments_missing':serialized===null?'arguments_null':'arguments_type');
        let args;
        try{
          args=decodeObject(schemas.get(name),JSON.parse(serialized),offered);
        }catch(error){
          if(m.tool_calls.length!==1)throw new InvalidContourReply();
          if(error instanceof SyntaxError)throw new InvalidContourArguments(blank?'arguments_empty':'arguments_json');
          if(error instanceof UnusableContourMessage)throw new InvalidContourArguments();
          throw error;
        }
        return {id:'call_'+randomBytes(12).toString('hex'),type:'function',function:{name,arguments:JSON.stringify(args)}};
      });
    }
    if(m.content!=null)message.content=restoredText(m.content);
    const result={choices:[{message,...(finish && {finish_reason:finish})}]};
    if(plain(data.usage)){
      const usage={};
      for(const key of ['prompt_tokens','completion_tokens','total_tokens'])if(Number.isSafeInteger(data.usage[key]) && data.usage[key]>=0)usage[key]=data.usage[key];
      result.usage=usage;
    }
    return result;
  }
  return {encodeField,encodeMessages,decodeCompletion};
}
