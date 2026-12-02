import {threadId} from './chat-history.js';

export const asksCurrentDraftStatus=text=>/^(?:какой (?:сейчас )?статус (?:у )?(?:этого|последнего) (?:черновика|платежа|перевода)|(?:проверь(?:те)?|покажи(?:те)?) статус (?:этого|последнего) (?:черновика|платежа|перевода)|что (?:сейчас )?с этим черновиком)[?!.]*$/iu.test(text.trim().replace(/ё/giu,'е'));

const states={
  pending:{label:'Ожидает подтверждения',phrase:/^(?:ожидает (?:вашего )?подтверждения|ждет (?:вашего )?подтверждения|на (?:подтверждении|проверке)|требует (?:вашего )?подтверждения)$/u},
  confirmed:{label:'Подтверждён',phrase:/^(?:уже )?(?:подтвержден|проведен|исполнен)$/u},
  cancelled:{label:'Отменён',phrase:/^(?:уже )?отменен$/u},
  replaced:{label:'Заменён другим черновиком',phrase:/^заменен(?: (?:другим|новым) черновиком)?$/u},
  expired:{label:'Срок действия истёк',phrase:/^(?:(?:срок (?:его )?действия|срок) истек|просрочен)$/u},
};

export function readDraftState(row,id,now=Date.now()){
  if(!threadId(id) || row?.id!==id || !['pending','confirmed','cancelled'].includes(row.status))return;
  if(row.replacedBy){
    if(row.status==='confirmed' || !threadId(row.replacedBy))return;
    return 'replaced';
  }
  if(row.status==='pending' && Number.isSafeInteger(row.expiresAt) && row.expiresAt<=now)return 'expired';
  return row.status;
}

export const bankDraftStatusText=state=>'Статус черновика — '+states[state].label.toLowerCase()+'.';

// An answer to a status-only question may report the state and little else.
// Extra financial claims cannot be verified from a status read.
export function describesDraftState(text,state){
  if(typeof text!=='string')return false;
  const phrase=text.toLocaleLowerCase('ru').replaceAll('ё','е').replace(/\*\*/gu,'').trim().replace(/\s+/gu,' ')
    .replace(/[.!]$/u,'').replace(/^(?:по данным банка[, ]+)?(?:статус (?:этого )?(?:черновика|платежа|перевода)\s*[:—-]\s*|(?:(?:этот|ваш) )?(?:черновик|платеж|перевод) )?(?:сейчас )?/u,'');
  return states[state].phrase.test(phrase);
}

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
