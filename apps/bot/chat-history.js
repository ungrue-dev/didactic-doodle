import {randomUUID} from 'node:crypto';
import {redisTransport} from './chat-memory.js';

const newThread=`
local index=cjson.decode(redis.call('HGET',KEYS[1],'index') or '[]')
local meta=cjson.decode(ARGV[1])
if #index>=100 then return 0 end
table.insert(index,1,meta)
redis.call('HSET',KEYS[1],'index',cjson.encode(index),meta.id,'[]')
return 1`;
const appendPair=`
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not raw then return 0 end
local turns=cjson.decode(raw)
local turn=cjson.decode(ARGV[2])
for _,v in ipairs(turns) do if v.id==turn.id then return 1 end end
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
const readThread="return {redis.call('HGET',KEYS[1],'index') or '[]',redis.call('HGET',KEYS[1],ARGV[1]) or ''}";
export const threadId=id=>typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);
function safeText(value){
 const text=String(value||'').replace(/[\u0000-\u001f\u007f]/g,' ').trim();
 if(/парол|секрет|токен|password|secret|bearer|api[_ -]?key|ticket|vsession|https?:\/\/|[a-zA-Z0-9_+=/.\-]{24,}|\d{8,}/iu.test(text))return 'Сообщение скрыто.';
 if(/баланс|остаток|квитанци|реквизит|balanceMinor|receipt/i.test(text) && /\d/.test(text))return 'Сведения о счёте скрыты.';
 return text.slice(0,600);
}
export function chatHistory(env,request,sid){
 const {command}=redisTransport(env,request);
 const key='vadarod:history:v2:'+encodeURIComponent(env.VERCEL_ENV||'local')+':'+sid;
 return {
   async list(cursor,size=20){const rows=JSON.parse(await command(['HGET',key,'index'],65536)||'[]');return {chats:rows.slice(cursor,cursor+size),...(rows.length>cursor+size?{nextCursor:cursor+size}:{})}},
   async create(){
     const chat={id:randomUUID(),title:'Новый чат',updatedAt:new Date().toISOString()};
     if(!await command(['EVAL',newThread,1,key,JSON.stringify(chat)]))return null;
     return chat;
   },
   async conversation(id,requestId){
     const raw=await command(['HGET',key,id],1048576);
     if(!raw)return null;
     const turns=JSON.parse(raw);
     // Archive admission limits each thread to 100 pairs of 600 characters per role.
     const messages=turns.filter(turn=>turn.id!==requestId).flatMap(turn=>[
       {role:'user',content:safeText(turn.user)},{role:'assistant',content:safeText(turn.assistant)}
     ]);
     const last=turns.findLast(turn=>Object.hasOwn(turn,'transferContext'));
     return {remaining:100-turns.length,messages,transferContext:last?.transferContext,reference:turns.findLast(t=>Object.hasOwn(t,'reference'))?.reference};
   },
   async read(id,cursor,includeIndex=false){
     const [index,raw]=await command(['EVAL',readThread,1,key,id],1048576);
     if(!raw)return null;
     const chats=JSON.parse(index),chat=chats.find(c=>c.id===id);
     if(!chat)return null;
     const turns=JSON.parse(raw),end=Math.max(0,turns.length-cursor),start=includeIndex?0:Math.max(0,end-25);
     return {chat,...(includeIndex?{chats}:{}),...(start?{nextCursor:cursor+25}:{}),messages:turns.slice(start,end).flatMap(t=>[{role:'user',text:t.user},{role:'assistant',text:t.assistant}])};
   },
   async append(id,requestId,message,response,financialRead,archiveQuestion,transferContext,reference){
     const user=safeText(message);
     const assistant=response.draft||response.drafts?'Подготовлен учебный черновик.':response.receipt?'Квитанция учебной операции.':response.accounts?'Показаны сведения учебного банка.':financialRead?(archiveQuestion||'Показаны сведения учебного банка.'):safeText(response.message);
     const turn={id:requestId||randomUUID(),user,assistant,...(transferContext!==undefined?{transferContext}:{}),...(reference!==undefined?{reference}:{})};
     return await command(['EVAL',appendPair,1,key,id,JSON.stringify(turn),user.slice(0,60)||'Новый чат',new Date().toISOString()])===1;
   }
 };
}
