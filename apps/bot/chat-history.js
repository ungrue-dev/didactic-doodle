import {displayPlanTerms} from './plan-terminology.js';
import {requestsPayerDirectory} from './promise-evidence.js';
import {availableReviewKind} from './workspace-review-kinds.js';
import {namespace} from './redis-config.js';
import {actionLogFields} from './public/action-log.js';
import {archiveText,conversationMessages} from './conversation-text.js';
import {randomUUID} from 'node:crypto';
import {redisTransport} from './chat-memory.js';

// The durable index contains conversations. A newly issued empty ID has only a
// short-lived reservation, which the first accepted turn consumes atomically.
const saveTurn=`
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not raw and redis.call('EXISTS',KEYS[2])==0 then return -1 end
local turns=cjson.decode(raw or '[]')
local turn=cjson.decode(ARGV[2])
if ARGV[5]~='' then
 local n=#turns
 if turns[n] and turns[n].id==turn.id then n=n-1 end
 local last=turns[n]
 if not last or last.id~=ARGV[5] or not last.payerDirectoryAvailable or last.promiseBinding~=ARGV[6] then return -3 end
end
for i,old in ipairs(turns) do
 if old.id==turn.id then
  if old.user~=turn.user then return -2 end
  if turn.pending then return ARGV[8]=='snapshot' and raw or 1 end
  local retry=old.retryProof
  local draft=turn.draftReplay
  local recovered=old.source=='system' and retry and draft and turn.source~='system' and
    retry.requestProof==draft.requestProof and retry.binding==draft.binding and draft.ids and #draft.ids>0
  if old.pending or recovered then
   turns[i]=turn
   redis.call('HSET',KEYS[1],ARGV[1],cjson.encode(turns))
  elseif turn.workspaceReview and (not old.workspaceReview or old.workspaceReview.id~=turn.workspaceReview.id) then return 0 end
  return 1
 end
end
if ARGV[7]~='' then
 local last=turns[#turns]
 if ARGV[7]=='expired' or not last or last.pending or last.id~=ARGV[7] or not last.transferContext or last.transferContext.binding~=ARGV[6] then return -4 end
end
if #turns>=100 then return 0 end
table.insert(turns,turn)
local index=cjson.decode(redis.call('HGET',KEYS[1],'index') or '[]')
local meta={id=ARGV[1],title=ARGV[3]}
for i,entry in ipairs(index) do
 if entry.id==ARGV[1] then
  meta=table.remove(index,i)
  if #turns==1 then meta.title=ARGV[3] end
  break
 end
end
meta.updatedAt=ARGV[4]
table.insert(index,1,meta)
local saved=cjson.encode(turns)
redis.call('HSET',KEYS[1],'index',cjson.encode(index),ARGV[1],saved)
redis.call('DEL',KEYS[2])
return ARGV[8]=='snapshot' and saved or 1`;
// Old indexes may contain many empty conversations. Count only nonempty turn
// arrays before applying a cursor. HSTRLEN avoids loading whole conversations.
const readPage=`
local index=cjson.decode(redis.call('HGET',KEYS[1],'index') or '[]')
local offset,size=tonumber(ARGV[2]),tonumber(ARGV[3])
local seen,nextCursor=0,-1
local page,meta={},''
for _,row in ipairs(index) do
 if ARGV[1]~='' and row.id==ARGV[1] then meta=cjson.encode(row) end
 if size>0 and nextCursor<0 and redis.call('HSTRLEN',KEYS[1],row.id)>2 then
  seen=seen+1
  if seen>offset+size then nextCursor=offset+size
  elseif seen>offset then table.insert(page,row) end
 end
 if (size==0 or nextCursor>=0) and (ARGV[1]=='' or meta~='') then break end
end
local raw=redis.call('HGET',KEYS[1],ARGV[1]) or ''
if ARGV[1]~='' and meta=='' and raw=='' then
 meta=redis.call('GET',KEYS[2]) or ''
 if meta~='' then raw='[]' end
end
return {cjson.encode(page),nextCursor,meta,raw}`;
// These are historical bank quotes shown with a turn. A new attempt obtains a fresh quote.
function quotedFunds(turn){
 if(turn.fundsRows?.length)return {fundsRows:turn.fundsRows};
 return turn.funds?{funds:turn.funds}:{};
}
export const threadId=id=>typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);
function payeeCheckpoint(turn,binding){
 const transfer=turn?.transferContext;
 if(!binding || !turn || turn.pending || !transfer || transfer.binding!==binding || !threadId(transfer.operation) || !transfer.terms || transfer.terms.payeeId)return;
 if(turn.actionLog?.some(event=>event==='payees_read' || event==='payees_empty') && !turn.actionLog.some(event=>event.startsWith('draft_')))return transfer;
}
function previousDraftProof(turns){
  const index=turns.findLastIndex(turn=>turn.actionLog?.includes('draft_created'));
  if(index<0 || turns.slice(index+1).some(turn=>turn.pending || !turn.actionLog?.includes('status_read')))return;
  return turns[index].draftReplay;
}

export function chatHistory(env,request,sid,timing){
 const {command}=redisTransport(env,request,timing);
 const key=namespace(env)+':history:v2:'+encodeURIComponent(env.VERCEL_ENV||'local')+':'+sid;
 // The hash tag puts the reservation in the existing archive's Redis Cluster slot.
 const reservation=id=>'{'+key+'}:empty:'+id;
 async function save(id,turn,questionId='',binding='',payeeQuestion='',snapshot=false){
   return command(['EVAL',saveTurn,2,key,reservation(id),id,JSON.stringify(turn),turn.user.slice(0,60)||'Новый чат',new Date().toISOString(),questionId,binding,payeeQuestion,snapshot?'snapshot':''],snapshot?4*1024*1024:8192);
 }
 async function page(id,cursor,size){
   const [encoded,next,meta,turns]=await command(['EVAL',readPage,2,key,reservation(id),id,cursor,size],4*1024*1024);
   const rows=JSON.parse(encoded);
   return {page:{chats:Array.isArray(rows)?rows:[],...(next>=0?{nextCursor:next}:{})},meta,turns};
 }
 return {
   async list(cursor,size=20){return (await page('',cursor,size)).page},
   async create(){
     const chat={id:randomUUID(),title:'Новый чат',updatedAt:new Date().toISOString()};
     if(await command(['SET',reservation(chat.id),JSON.stringify(chat),'EX',86400,'NX'])!=='OK')return null;
     return chat;
   },
   async accept(id,requestId,message,questionId,binding,payeeQuestion,snapshot=false){return save(id,{id:requestId,user:archiveText(message,'user'),pending:true},questionId,binding,payeeQuestion,snapshot)},
   async conversation(id,requestId,query,snapshot){
     const raw=snapshot??await command(['HGET',key,id],4*1024*1024);
     if(!raw)return null;
     const turns=JSON.parse(raw);
     const messages=conversationMessages(turns.map(t=>t.pending?{...t,source:'system'}:t),requestId,query);
     // A recorded clear closes the order even in archives with no explicit null checkpoint.
     const cleared=turn=>turn?.actionLog?.some(event=>event==='terms_cleared' || event==='terms_clear_checked');
     const position=turns.findLastIndex(turn=>turn.id!==requestId && (Object.hasOwn(turn,'transferContext') || cleared(turn)));
     const last=turns[position];
     const collectionStopped=Boolean(cleared(last));
     const transferContext=collectionStopped?null:last?.transferContext;
     // Replay only user evidence after the last checkpoint of this specific payment.
     const paymentTrail=transferContext && turns.length-position<=12
       ? turns.slice(position).filter(t=>t.id!==requestId && t.source!=='system').map(t=>t.user) : [];
     // Replaying a request must never borrow payer evidence from a later turn.
     const current=turns.findIndex(t=>t.id===requestId);
     const priorTurns=current<0?turns:turns.slice(0,current);
     const completed=turns[current];
     // An earlier release sometimes rejected this exact field without saving a
     // new checkpoint. Reads, changed instructions and uncertain writes break continuity.
     const later=priorTurns.slice(position+1);
     // Checking available accounts or recipients can be part of choosing payment details.
     // A separate banking task ends implicit continuation, including while Redis is warm.
     const transferInterrupted=Boolean(transferContext && later.some(turn=>
       turn.newDocumentForm || turn.workspaceReview || turn.promiseBinding ||
       turn.actionLog?.some(event=>!/^(?:accounts|payees|terms)_/u.test(event))));

     const awaitingTransfer=Boolean(transferContext?.operation && current===turns.length-1 && completed.pending &&
       later.every(t=>!t.pending && t.user===archiveText(query,'user') && t.actionLog?.length &&
         t.actionLog.every(event=>event==='terms_incomplete')) &&
       last.actionLog?.some(event=>['terms_incomplete','terms_collected','terms_insufficient'].includes(event)) &&
       !last.actionLog.some(event=>event.startsWith('draft_')));
     const replay=completed && !completed.pending && completed.actionLog?.includes('draft_created')
       ? {user:completed.user,proof:completed.draftReplay,previousOperation:priorTurns.findLast(t=>Object.hasOwn(t,'transferContext'))?.transferContext}:undefined;
     const promiseBinding=priorTurns.at(-1)?.promiseBinding;
     const boundary=priorTurns.findLastIndex(t=>t.promiseBinding!==promiseBinding);
     const promiseInputs=promiseBinding?priorTurns.slice(boundary+1).filter(t=>!t.counterpartyTurn).map(t=>t.user).filter(text=>!requestsPayerDirectory(text)).slice(-7):[];
     const lastTurn=turns.findLast(t=>t.id!==requestId);
     const lastPaymentQuestion=Boolean(lastTurn?.actionLog?.includes('terms_incomplete') &&
       lastTurn.actionLog.every(event=>/^(?:accounts|payees|terms)_/u.test(event)));
     const pointer=lastTurn?.workspaceReview;
     const reminder=lastTurn?.reviewReminder;
     const activeReminder=reminder?.startsWith('workspace:') && !availableReviewKind(reminder.slice('workspace:'.length))?undefined:reminder;
     const lastReview=lastTurn?.actionLog?.includes('awaiting_confirmation')?'payment':
       lastTurn?.actionLog?.includes('promise_preview')?'promise':
       availableReviewKind(pointer?.preview?.kind)?'workspace:'+pointer.preview.kind:activeReminder;
     return {remaining:100-turns.length,replay,retryProof:completed?.retryProof,retryOrEarlierTurn:current>=0 && (!completed.pending || current<turns.length-1),lastDraftProof:previousDraftProof(priorTurns),replayPromise:Boolean(completed && !completed.pending && completed.actionLog?.includes('promise_preview')),messages,promiseInputs,promiseBinding,paymentTrail,awaitingTransfer,transferInterrupted,collectionStopped,lastPaymentQuestion,lastReview,lastReviewGuide:lastReview?.startsWith('workspace:')?(lastTurn?.reviewGuide || pointer?.preview):undefined,transferContext,reference:turns.findLast(t=>Object.hasOwn(t,'reference'))?.reference};
   },
   async payeeQuestion(id,questionId,binding){
     const raw=await command(['HGET',key,id],4*1024*1024);
     if(!raw)return;
     const turns=JSON.parse(raw),turn=turns.at(-1);
     if(turn?.id===questionId && !turns.some(t=>t.pending))return payeeCheckpoint(turn,binding);
   },
   async hasWorkspaceReview(id,reviewId){
     const raw=await command(['HGET',key,id],4*1024*1024);
     return Boolean(raw && JSON.parse(raw).some(turn=>turn.workspaceReview?.id===reviewId && availableReviewKind(turn.workspaceReview.preview?.kind)));
   },
   async read(id,cursor,includeIndex=false,allTurns=includeIndex,binding){
     const {page:index,meta,turns:raw}=await page(id,0,includeIndex?100:0);
     if(!meta || !raw)return null;
     const chat=JSON.parse(meta);
     const turns=JSON.parse(raw),end=Math.max(0,turns.length-cursor),start=allTurns?0:Math.max(0,end-25);
     return {chat,...(includeIndex?index:{}),...(start?{nextCursor:cursor+25}:{}),messages:turns.slice(start,end).flatMap(t=>[{role:'user',text:t.user},...(t.pending?[]:[{role:t.source==='system'?'notice':'assistant',text:displayPlanTerms(t.assistant),...quotedFunds(t),...(t===turns.at(-1) && !turns.some(row=>row.pending) && payeeCheckpoint(t,binding)?{payeeQuestionId:t.id}:{}),...(t.newDocumentForm?{documentForm:{mode:'create'}}:{}),...(binding && t===turns.at(-1) && t.promiseBinding===binding && t.payerDirectoryAvailable?{payerDirectoryAvailable:true}:{}),...(availableReviewKind(t.workspaceReview?.preview?.kind)?{workspaceReview:t.workspaceReview}:{}),...actionLogFields(t.actionLog)}])])};
   },
   async append(id,requestId,message,response,transferContext,reference,reviewReminder,previousGuide,promiseBinding,counterpartyTurn,draftReplay,retryProof){
     const user=archiveText(message,'user');
     const assistant=archiveText(response.error || response.message,'assistant');
     const review=response.workspaceReview;
     const pointer=review?{chatId:id,id:review.id,preview:{kind:review.preview.kind}}:undefined;
     // Only stable interface metadata is retained for follow-up questions.
     const preview=review?.preview;
     const guide=preview?{kind:preview.kind,...(preview.mode?{mode:preview.mode}:{}),...(preview.status?{status:preview.status}:{}),...(preview.label?{label:preview.label}:{})}:
       reviewReminder?.startsWith('workspace:')?previousGuide:undefined;
     if(draftReplay){
       const cards=response.draft?[response]:(response.drafts || []);
       const ids=cards.map(card=>card?.draft?.id).filter(threadId);
       if(ids.length && ids.length<=8 && ids.length===cards.length)draftReplay={...draftReplay,ids};
     }
     const turn={id:requestId||randomUUID(),user,assistant,...quotedFunds(response),...(draftReplay?{draftReplay}:{}),...(response.documentForm?.mode==='create'?{newDocumentForm:true}:{}),...(counterpartyTurn && promiseBinding?{counterpartyTurn:true}:{}),...(promiseBinding?{promiseBinding,...(response.payerDirectory?{payerDirectoryAvailable:true}:{})}:{}),...(guide?{reviewGuide:guide}:{}),...(pointer?{workspaceReview:pointer}:{}),...(reviewReminder?{reviewReminder}:{}),...(response.source==='system'?{source:'system'}:{}),...actionLogFields(response.actionLog),...(transferContext!==undefined?{transferContext}:{}),...(reference!==undefined?{reference}:{})};
     if(retryProof && !draftReplay && response.source==='system')turn.retryProof=retryProof;
     return await save(id,turn)===1;
   }
 };
}
