import {threadId} from './chat-history.js';

export const asksCurrentDraftStatus=text=>/^(?:какой (?:сейчас )?статус (?:у )?(?:этого|последнего) (?:черновика|платежа|перевода)|(?:проверь(?:те)?|покажи(?:те)?) статус (?:этого|последнего) (?:черновика|платежа|перевода)|что (?:сейчас )?с этим черновиком)[?!.]*$/iu.test(text.trim().replace(/ё/giu,'е'));

export async function currentDraftReference(proof,binding,chatId,bank){
  if(!proof || proof.binding!==binding || !threadId(chatId))return {count:0};
  if(Array.isArray(proof.ids) && proof.ids.length && proof.ids.length<=8 && proof.ids.every(threadId)){
    const ids=[...new Set(proof.ids)];
    return ids.length===1?{id:ids[0]}:{count:ids.length};
  }
  // Historical entries stored bank idempotency keys, but no draft IDs.
  if(!Array.isArray(proof.keys) || !proof.keys.length || proof.keys.length>8 || !proof.keys.every(k=>/^[a-f0-9]{64}$/u.test(k)))return {count:0};
  const query=new URLSearchParams({chatId});
  for(const key of proof.keys)query.append('key',key);
  const {matched,drafts}=await bank('pending-drafts?'+query);
  if(!Number.isSafeInteger(matched) || !Array.isArray(drafts))throw Error('Invalid bank draft lookup');
  return matched===1 && drafts.length===1 && threadId(drafts[0].id)?{id:drafts[0].id}:{count:matched};
}
