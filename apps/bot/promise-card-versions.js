import {createHash} from 'node:crypto';
import {redisTransport} from './chat-memory.js';
import {namespace} from './redis-config.js';

// The bank expects a UUID and treats it as the identity of the entire plan, across edits.
// A client-generated message ID may legitimately occur in a different chat.
export function promiseDecisionKey(chatId,requestId){
  const bytes=createHash('sha256').update(JSON.stringify([chatId,requestId])).digest().subarray(0,16);
  bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
  const hex=bytes.toString('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
function versionKey(env,card){
  return [namespace(env),'plan-review',encodeURIComponent(env.VERCEL_ENV||'local'),card.sid,card.key,card.version].join(':');
}
export async function pendingPromiseVersion(env,request,card,timing){
  return !await redisTransport(env,request,timing).command(['GET',versionKey(env,card)]);
}

// A rendered version can be confirmed, declined or replaced exactly once.
// A retry of that same choice is forwarded to the bank with the original idempotency key.
export async function claimPromiseVersion(env,request,card,choice,timing){
  const {command}=redisTransport(env,request,timing);
  const key=versionKey(env,card);
  if(card.until<=Date.now())return false;
  // Replaying the same request ID must not revive a stale version in this 24-hour banking session.
  if(await command(['SET',key,choice,'EX',86400,'NX'])==='OK')return true;
  return await command(['GET',key])===choice;
}
