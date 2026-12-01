import {availableReviewKind} from './workspace-review-kinds.js';
import {namespace} from './redis-config.js';
import {actionLogFields} from './public/action-log.js';
import {archiveText,conversationMessages} from './conversation-text.js';
import {randomUUID} from 'node:crypto';
import {redisTransport} from './chat-memory.js';

const newThread=`
local index=cjson.decode(redis.call('HGET',KEYS[1],'index') or '[]')
local meta=cjson.decode(ARGV[1])
table.insert(index,1,meta)
redis.call('HSET',KEYS[1],'index',cjson.encode(index),meta.id,'[]')
return 1`;
const appendPair=`
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not raw then return 0 end
local turns=cjson.decode(raw)
local turn=cjson.decode(ARGV[2])
for _,v in ipairs(turns) do
 if v.id==turn.id then
  if turn.workspaceReview and (not v.workspaceReview or v.workspaceReview.id~=turn.workspaceReview.id) then return 0 end
  return 1
 end
end
if #turns>=100 then return 0 end
table.insert(turns,turn)
local index=cjson.decode(redis.call('HGET',KEYS[1],'index'))
for i,meta in ipairs(index) do
 if meta.id==ARGV[1] then
  table.remove(index,i)
  if #turns==1 then meta.title=ARGV[3] end
  meta.updatedAt=ARGV[4]
  table.insert(index,1,meta)
  break
 end
end
redis.call('HSET',KEYS[1],'index',cjson.encode(index),ARGV[1],cjson.encode(turns))
return 1`;
// Slice the existing Redis index inside Redis so opening one old chat never
// transfers the whole sidebar. Existing v2 archives require no migration.
const readPage=`
local index=cjson.decode(redis.call('HGET',KEYS[1],'index') or '[]')
local first=tonumber(ARGV[2])+1
local last=math.min(#index,first+tonumber(ARGV[3])-1)
local page={}
for i=first,last do table.insert(page,index[i]) end
local meta=''
if ARGV[1]~='' then
 for _,row in ipairs(index) do if row.id==ARGV[1] then meta=cjson.encode(row) break end end
end
return {cjson.encode(page),last<#index and last or -1,meta,redis.call('HGET',KEYS[1],ARGV[1]) or ''}`;
export const threadId=id=>typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);
export function chatHistory(env,request,sid,timing){
 const {command}=redisTransport(env,request,timing);
 const key=namespace(env)+':history:v2:'+encodeURIComponent(env.VERCEL_ENV||'local')+':'+sid;
 async function page(id,cursor,size){
   const [encoded,next,meta,turns]=await command(['EVAL',readPage,1,key,id,cursor,size],4*1024*1024);
   const rows=JSON.parse(encoded);
   return {page:{chats:Array.isArray(rows)?rows:[],...(next>=0?{nextCursor:next}:{})},meta,turns};
 }
 return {
   async list(cursor,size=20){return (await page('',cursor,size)).page},
   async create(){
     const chat={id:randomUUID(),title:'Новый чат',updatedAt:new Date().toISOString()};
     if(!await command(['EVAL',newThread,1,key,JSON.stringify(chat)]))return null;
     return chat;
   },
   async conversation(id,requestId,query){
     const raw=await command(['HGET',key,id],4*1024*1024);
     if(!raw)return null;
     const turns=JSON.parse(raw);
     const messages=conversationMessages(turns,requestId,query);
     const position=turns.findLastIndex(turn=>turn.id!==requestId && Object.hasOwn(turn,'transferContext'));
     const last=turns[position];
     // Replay only user evidence after the last checkpoint of this specific payment.
     const paymentTrail=last?.transferContext && turns.length-position<=12
       ? turns.slice(position).filter(t=>t.id!==requestId && t.source!=='system').map(t=>t.user) : [];
     const previous=turns.findLastIndex(t=>t.actionLog?.some(code=>code==='promise_saved'||code==='promise_preview') && t.id!==requestId);
     const promiseInputs=turns.slice(previous+1).filter(t=>t.id!==requestId).slice(-7).map(t=>t.user);
     const lastTurn=turns.findLast(t=>t.id!==requestId);
     const pointer=lastTurn?.workspaceReview;
     const reminder=lastTurn?.reviewReminder;
     const activeReminder=reminder?.startsWith('workspace:') && !availableReviewKind(reminder.slice('workspace:'.length))?undefined:reminder;
     const lastReview=lastTurn?.actionLog?.includes('awaiting_confirmation')?'payment':
       lastTurn?.actionLog?.includes('promise_preview')?'promise':
       availableReviewKind(pointer?.preview?.kind)?'workspace:'+pointer.preview.kind:activeReminder;
     return {remaining:100-turns.length,messages,promiseInputs,paymentTrail,lastReview,lastReviewGuide:lastReview?.startsWith('workspace:')?(lastTurn?.reviewGuide || pointer?.preview):undefined,transferContext:last?.transferContext,reference:turns.findLast(t=>Object.hasOwn(t,'reference'))?.reference};
   },
   async hasWorkspaceReview(id,reviewId){
     const raw=await command(['HGET',key,id],4*1024*1024);
     return Boolean(raw && JSON.parse(raw).some(turn=>turn.workspaceReview?.id===reviewId && availableReviewKind(turn.workspaceReview.preview?.kind)));
   },
   async read(id,cursor,includeIndex=false,allTurns=includeIndex){
     const {page:index,meta,turns:raw}=await page(id,0,includeIndex?100:0);
     if(!meta || !raw)return null;
     const chat=JSON.parse(meta);
     const turns=JSON.parse(raw),end=Math.max(0,turns.length-cursor),start=allTurns?0:Math.max(0,end-25);
     return {chat,...(includeIndex?index:{}),...(start?{nextCursor:cursor+25}:{}),messages:turns.slice(start,end).flatMap(t=>[{role:'user',text:t.user},{role:t.source==='system'?'notice':'assistant',text:t.assistant,...(availableReviewKind(t.workspaceReview?.preview?.kind)?{workspaceReview:t.workspaceReview}:{}),...actionLogFields(t.actionLog)}])};
   },
   async append(id,requestId,message,response,transferContext,reference,reviewReminder,previousGuide){
     const user=archiveText(message,'user');
     const assistant=archiveText(response.error || response.message,'assistant');
     const review=response.workspaceReview;
     const pointer=review?{chatId:id,id:review.id,preview:{kind:review.preview.kind}}:undefined;
     // Only stable interface metadata is retained for follow-up questions.
     const preview=review?.preview;
     const guide=preview?{kind:preview.kind,...(preview.mode?{mode:preview.mode}:{}),...(preview.status?{status:preview.status}:{}),...(preview.label?{label:preview.label}:{})}:
       reviewReminder?.startsWith('workspace:')?previousGuide:undefined;
     const turn={id:requestId||randomUUID(),user,assistant,...(guide?{reviewGuide:guide}:{}),...(pointer?{workspaceReview:pointer}:{}),...(reviewReminder?{reviewReminder}:{}),...(response.source==='system'?{source:'system'}:{}),...actionLogFields(response.actionLog),...(transferContext!==undefined?{transferContext}:{}),...(reference!==undefined?{reference}:{})};
     return await command(['EVAL',appendPair,1,key,id,JSON.stringify(turn),user.slice(0,60)||'Новый чат',new Date().toISOString()])===1;
   }
 };
}
