import {kinds} from './workspace-review-kinds.js';
import {reviewLabels,decisionLabels} from './public/workspace-review-labels.js';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {namespace} from './redis-config.js';
import {redisTransport} from './chat-memory.js';
import {threadId} from './chat-history.js';
import {settingsProposalTools,validateSettingsTool,prepareSettingsProposal,requestedSettingTool} from './settings-proposals.js';
import {promiseProposalTools,validatePromiseProposalTool,preparePromiseProposal,requestedPromiseTool} from './promise-review-handoff.js';
import {destinationProposalTools,validateDestinationTool,prepareDestinationProposal,requestedDestinationKind} from './review-destinations.js';

const groups=[
  [settingsProposalTools,validateSettingsTool,prepareSettingsProposal],
  [promiseProposalTools,validatePromiseProposalTool,preparePromiseProposal],
  [destinationProposalTools,validateDestinationTool,prepareDestinationProposal]
];
export const proposalTools=groups.flatMap(([tools])=>tools);
const handlers=new Map();
for(const [tools,validate,prepare] of groups){
  for(const tool of tools)handlers.set(tool.function.name,{validate,prepare});
}
export const isWorkspaceProposal=name=>handlers.has(name);
export function validateWorkspaceProposal(name,args){handlers.get(name).validate(name,args)}
export function requestedWorkspaceReview(text){
  const kind=requestedDestinationKind(text);
  if(kind)return {name:'reviewDestination',kind};
  const name=requestedSettingTool(text) || requestedPromiseTool(text);
  return name?{name}:undefined;
}
export function reviewPresentation(preview){
  const {kind,mode,status}=preview;
  const buttonLabel=preview.label || reviewLabels[kind];
  const finalKey=kind==='reviewPromise'?mode:kind==='document'&&status!=='pending'?undefined:kind;
  let finalLabel=decisionLabels[finalKey];
  let nextLabel;
  if(kind==='document' && ['send','signAndSend','cancel'].includes(mode)){
    const allowed=status==='signed' || status==='pending' && mode!=='send' || status==='sent' && mode==='cancel';
    const labels={send:['Отправить','Подтвердить отправку'],
      signAndSend:['Подписать и отправить',status==='signed'?'Подтвердить отправку':'Подтвердить подпись и отправку'],
      cancel:['Отменить','Подтвердить отмену']};
    [nextLabel,finalLabel]=allowed?labels[mode]:[];
    if(mode==='send' && status==='pending')finalLabel=decisionLabels.document;
  }
  return {buttonLabel,opensOnUserClick:true,screenOpened:false,bankChanged:false,
    cardButton:{label:buttonLabel,effect:'open_screen_only',appliesChange:false},
    ...(nextLabel?{nextButton:{label:nextLabel,effect:mode?'show_document_confirmation':'show_signature_confirmation'}}:{}),
    finalButton:finalLabel?{label:finalLabel,location:'inside_opened_screen',requiresSeparateHumanClick:true}:null,
    ...(kind==='draft'?{alternativeDecisionLabel:decisionLabels.cancelAction}:{}),
    ...(kind==='incoming'?{amountKnown:false,detailsShownBeforeCredit:false,editableFields:[],parametersSelectedBy:'bank',dismissButton:decisionLabels.cancelAction}:{})};
}

export const proposalInstructions='По явной просьбе пользователя изменить порог используй prepareBalanceFloor, изменить, отменить или сверить план-поступление — preparePromiseReview. По явной просьбе перейти к конкретному документу, квитанции, черновику, графику или форме демопоступления вызывай reviewDestination. Для вопросов о состоянии используй инструменты чтения. При status=review карточка подготовлена, экран ещё не открыт. Назови настоящую кнопку из presentation.buttonLabel и объясни своими словами, что пользователь может нажать её. Кнопка карточки только открывает экран и никогда не сохраняет изменение. Если объясняешь, как применить предложение, раздельно назови первую кнопку и точное имя finalButton.label внутри открытой формы. Если указан nextButton, он открывает отдельное подтверждение перед finalButton. Для отправки неподписанного документа сначала нужна отдельная подпись пользователя кнопкой «Подписать». Об отправке документа сообщай только как об отправке внутри демобанка. При отмене отправленного документа происходит отзыв внутри демобанка. Для finalButton=null описывай доступный просмотр, не предлагай подпись или проведение. Фразы «я открыл», «открываю» и «форма уже открыта» неверны. В диалоге демопоступления нет полей ввода: «Сгенерировать» поручает учебному банку выбрать параметры и провести поступление, «Отменить» закрывает диалог. Подготовка карточки ничего не меняет. Не утверждай, что документ подписан, план-поступление отменено или деньги переведены. Если status иной, объясни результат и уточни недостающие данные; не заявляй о карточке.';

// When the reply attributes a bank change to a button, ground the instruction
// in the actual final control of that form. Opening a card alone has no effect.
export function conflatesReviewButtons(answer,presentation){
  if(!presentation?.finalButton)return false;
  const plain=answer.toLowerCase().replace(/ё/g,'е').replace(/[*_`«»“”"]/g,'');
  const opening=presentation.buttonLabel.toLowerCase().replace(/ё/g,'е');
  const final=presentation.finalButton.label.toLowerCase().replace(/ё/g,'е');
  const mentionsOpen=plain.includes(opening);
  if(mentionsOpen && presentation.finalButton.label===decisionLabels.cancel && !plain.includes(final) &&
    /(?:сразу|автоматически)\s+отмен(?:ит|яет|ится)|отменится\s+(?:сразу|автоматически)/u.test(plain) &&
    !/не\s+отмен/u.test(plain))return true;
  const claimsChange=/(?:сохран|примен|вносит|внес[её]т|зафикс|вступит|изменит|подтвердит|подписать|подписывает|проводит|зачислит)/u;
  for(const claim of plain.matchAll(/(?:именно она|эта кнопка|сразу|автоматически)[^.?!]{0,40}(?:вносит|применяет|сохраняет|внесет|изменяет|изменит|установит|подписывает|зачисляет)/gu)){
    if(/(?:^|\s)не\s+(?:вносит|применяет|сохраняет|внесет|изменяет|изменит|установит|подписывает|зачисляет)/u.test(claim[0]))continue;
    const before=plain.slice(0,claim.index);
    if(before.lastIndexOf(opening)>before.lastIndexOf(final))return true;
  }
  if(!plain.includes(final) && claimsChange.test(plain) &&
    (mentionsOpen || /(?:нажм|нажати|кнопк)/u.test(plain)) &&
    !/(?:не меняет|ничего не|не сохранит|не сохраняет|остается прежн)/u.test(plain))return true;
  return false;
}
// The model may describe a proposed change, but cannot report executing it.
export function claimsWorkspaceExecution(text,preview){
  if(!preview)return false;
  const clauses=text.toLowerCase().replace(/ё/g,'е').split(/[.!?;\n]+/u);
  return clauses.some(clause=>{
    if(preview.kind==='reviewPromise' && preview.mode==='cancel'){
      const plain=clause.replace(/[*_`]/gu,'');
      const completed=/(?:^|[,;:—])\s*(?:(?:я |мы )(?:уже )?отменил[аи]?\s+(?:ваш[ае]? |эт[оау] )?(?:план-поступление|обещание)|(?:план-поступление|обещание|запись)\s+(?:(?:был[ао]?|уже|успешно)\s+)*(?:отменен[ао]?|аннулирован[ао]?)|отмена\s+(?:(?:была|уже|успешно)\s+)*(?:выполнена|подтверждена|завершена)|отменено)(?!\p{L})/u;
      if(completed.test(plain))return true;
    }
    if(preview.kind==='balanceFloor'){
      const plain=clause.replace(/[*_`]/gu,'');
      if(/(?:^|[,;:])\s*(?:вы (?:уже |успешно )?подтвердили (?:это |новое )?(?:изменение|порог)|изменение(?: порога)? подтверждено|порог подтвержден)(?!\p{L})/u.test(plain))return true;
    }
    if(preview.kind==='document'){
      const change=/(?:документ|акт|смета|накладная)\s+(?:(?:уже|успешно|был[аио]?)\s+)*(отправлен|отозван|отменен|подписан)[ао]?/u.exec(clause)?.[1];
      if(change && preview.status==='pending')return true;
      if(change==='отправлен' && preview.status==='signed' || change==='отменен' && ['signed','sent'].includes(preview.status))return true;
      if(/(?:^|\s)(?:отправил|отозвал|отменил|подписал)[аи]?\s+(?:этот |эту |ваш )?(?:документ|акт|смету|накладную)/u.test(clause) && !/не\s+(?:отправил|отозвал|отменил|подписал)/u.test(clause))return true;
    }
    if(/(?:^\s*|[,:—]\s*|(?:^|\s)я\s+)(?:уже\s+)?(?:открыл[аи]?|открываю)(?=\s|$)/u.test(clause))return true;
    if(/(?:форм[ауы]|экран|график|карточк[ауи]|документ)\s+(?:уже\s+)?открыт[аы]?/u.test(clause) && !/(?:не |будет |после )/u.test(clause))return true;
    if(preview.kind==='incoming'){
      const manual=/(?:ввести|введи|ввод|внесите|укаж|указа|выбер|выбрат|задайте|задать|заполн)[^.!?]{0,45}(?:сумм|реквизит|валют|счет|плательщик)/u;
      if(manual.test(clause) && !/(?:(?:банк|систем[аы]|генератор) (?:сам[ао]? |автоматически )?(?:выбер|зада)|не (?:нужно|требуется|надо|придется|можно)|нельзя|невозможно)/u.test(clause))return true;
      if(/(?:провер|покажа|показан).{0,55}(?:сумм|реквизит)/u.test(clause) && !/(?:не |после )/u.test(clause))return true;
    }
    if(/(?:не|будет|будут|буду|после|когда|если|можно|чтобы)\s/u.test(clause))return false;
    if(/(?:^|\s)(?:я\s+)?(?:установил|изменил|поменял|записал|отменил|сверил|зачислил|перевел|подписал)[аи]?\s+(?:новый\s+|ваш[аиуе]?\s+)?(?:порог|(?:обещание|план-поступление)|поступление|деньги|документ|акт)/u.test(clause))return true;
    if(['balanceFloor','reviewPromise','incoming'].includes(preview.kind)){
      return /(?:порог|(?:обещание|план-поступление)|поступление|изменения)\s+(?:уже\s+|успешно\s+)?(?:установлен|изменен|отменен|сверен|зачислен|сохранен|применен)/u.test(clause);
    }
    return false;
  });
}

function problem(status,code,message){return Object.assign(Error(message),{status,code})}
const stale=()=>problem(409,'review_stale','Данные изменились или предложение уже использовано. Проверьте раздел и при необходимости подготовьте новое предложение.');
const missing=()=>problem(404,'review_unavailable','Предложение недоступно в текущей сессии. Попросите помощника подготовить его снова.');

export function workspaceProposals(env,request,owner,chatId,bankSessionId,until,bankGet,timing){
  const {command}=redisTransport(env,request,timing);
  const base=namespace(env)+':workspace-review:v1:'+encodeURIComponent(env.VERCEL_ENV||'local')+':'+owner+':'+chatId+':';
  function lifetime(){const seconds=Math.floor((until-Date.now())/1000);if(seconds<1)throw missing();return Math.min(86400,seconds)}
  async function load(id){
    const value=await command(['GET',base+id],32768);
    if(!value)throw missing();
    const saved=JSON.parse(value);
    if(saved.bankSessionId!==bankSessionId)throw missing();
    return saved;
  }
  async function prepare(name,args,userMessage,requestId,priorChoice){
    const {prepare}=handlers.get(name);
    const {proof,...result}=await prepare(name,args,userMessage,bankGet,priorChoice);
    if(!result || typeof result.status!=='string' || Buffer.byteLength(JSON.stringify(result))>12288)throw Error('Invalid proposal result');
    if(result.status!=='review')return {result};
    if(!kinds[name]?.includes(result.preview?.kind) || Buffer.byteLength(JSON.stringify(result.preview))>8192)throw Error('Invalid review');
    const id=threadId(requestId)?requestId:randomUUID();
    const state={bankSessionId,name,args,userMessage,preview:result.preview,...(proof===undefined?{}:{proof}),...(priorChoice?{priorChoice}:{})};
    // Keep evidence for revalidation inside the session. The long-lived message only stores a pointer.
    const exists=await command(['SET',base+id,JSON.stringify({...state,decisionKey:randomUUID()}),'EX',lifetime(),'NX']);
    if(exists!=='OK'){
      const {decisionKey,...original}=await load(id);
      if(!isDeepStrictEqual(original,state))throw stale();
    }
    return {result,review:{chatId,id,preview:result.preview},
      ...(result.preview.kind==='document'?{documentReference:{id:result.preview.id,revision:proof.revision}}:{})};
  }
  async function open(id,apply,writeBank,issueIncoming){
    const saved=await load(id);
    const {name,args,userMessage,preview}=saved;
    if(!handlers.has(name) || !kinds[name].includes(preview?.kind))throw missing();
    if(await command(['GET',base+id+':used']))throw stale();
    const result=await handlers.get(name).prepare(name,args,userMessage,bankGet,saved.priorChoice);
    if(result.status!=='review' || !isDeepStrictEqual(result.proof,saved.proof))throw stale();
    let comparable=result.preview;
    // The old chart action stored a currency/date. Preparing it again can bind it
    // to an account only if the original request still selects a unique chart.
    if(preview.kind==='cashflow' && !preview.accountId && result.preview.accountId){
      const {accountId,accountName,...legacy}=result.preview;
      comparable=legacy;
    }
    if(!isDeepStrictEqual(comparable,preview))throw stale();
    if(!apply)return preview.kind==='incoming'?{preview,actionTicket:issueIncoming(saved.decisionKey)}:{preview:result.preview};
    if(preview.kind!=='balanceFloor')throw problem(400,'human_action_required','Используйте действие в соответствующем разделе.');
    // One claim per proposal, even if a response was lost or the user later restores the old values.
    if(await command(['SET',base+id+':used','1','EX',lifetime(),'NX'])!=='OK')throw stale();
    try{
      await writeBank('balance-floors',{accountId:preview.accountId,currency:preview.currency,floorMinor:preview.floorMinor,expectedFloorMinor:preview.previousMinor});
    }catch(error){
      if(error.bankStatus===409)throw stale();
      throw problem(503,'review_outcome_unknown','Не удалось подтвердить результат изменения. Проверьте текущие настройки перед новой попыткой.');
    }
    return {status:'applied',preview};
  }
  return {prepare,open};
}
