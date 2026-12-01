import {namespace,redisCredentials} from './redis-config.js';
import {randomUUID} from 'node:crypto';
import {boundedJson} from './guards.js';

const fields=['reviewContext','counterpartyName','lastReadDocument','destinationChoice','pending','batchEvidence','repeatChoice','promiseInputs','amountChoice','collection','payeeOffer','recipients','listedUntil'];
const cas="if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end redis.call('SET',KEYS[1],ARGV[2],'EX',120) return 1";
export class MemoryUnavailable extends Error {}
export class MemoryChanged extends Error {}
export function redisTransport(env,request,timing){
 const [url,token]=redisCredentials(env);
 async function command(body,limit=8192){
   const finish=timing?.begin('redis');
   try{
     if(!url || !token || new URL(url).protocol!=='https:')throw Error();
     const response=await request(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(2500),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
     const result=await boundedJson(response,limit);
     if(result.error || !Object.hasOwn(result,'result'))throw Error();
     return result.result;
   }catch{throw new MemoryUnavailable()}finally{finish?.()}
 }
 return {configured:Boolean(url||token),command};
}
export async function chatMemory(env,request,sid,session,timing){
 const {configured,command}=redisTransport(env,request,timing);
 const key=namespace(env)+':chat-memory:v1:'+encodeURIComponent(env.VERCEL_ENV||'local')+':'+sid;
 let previous=configured?await command(['GET',key]):null;
 const saved=previous?JSON.parse(previous):{};
 for(const field of fields){delete session[field];if(Object.hasOwn(saved,field))session[field]=saved[field]}
 return async data=>{
   const next={revision:randomUUID()};
   for(const field of fields)if(data[field]!==undefined)next[field]=data[field];
   const encoded=JSON.stringify(next);
   if(Buffer.byteLength(encoded)>4096)throw new MemoryUnavailable();
   if(await command(['EVAL',cas,1,key,previous||'',encoded])!==1)throw new MemoryChanged();
   previous=encoded;
 };
}
