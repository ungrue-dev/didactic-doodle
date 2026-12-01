import {createHmac,randomUUID} from 'node:crypto';
import {exactFields} from './guards.js';

export const documentAction = action=>['listDocuments','readDocument','signDocument'].includes(action);
export function validDocumentRequest(body) {
  if(body.action==='listDocuments')return exactFields(body,['action']);
  if(body.action==='readDocument')return exactFields(body,['action','id']) && typeof body.id==='string' && /^[a-z][a-z0-9-]{0,40}$/.test(body.id);
  return exactFields(body,['action','ticket','confirmed']) && body.confirmed===true && typeof body.ticket==='string';
}
export async function humanDocumentAction({body,bank,tokens,sid,bankSessionId,approvalKey}) {
  if(body.action==='listDocuments')return bank('documents');
  if(body.action==='readDocument'){
    const document=await bank('documents/'+body.id);
    if(document.status==='signed')return {document};
    return {document,ticket:tokens.seal({kind:'document',sid,key:randomUUID(),docId:document.id,revision:document.revision,until:Date.now()+300000})};
  }
  const card=tokens.open(body.ticket,'document');
  if(card.sid!==sid || !approvalKey || approvalKey.length<32)throw Error('invalid document approval');
  const expires=Date.now()+60000;
  const target='sign-document:'+card.docId+':'+card.revision;
  const signature=createHmac('sha256',approvalKey).update(JSON.stringify([bankSessionId,target,card.key,expires])).digest('hex');
  const document=await bank('documents/'+card.docId+'/sign',{revision:card.revision,approval:{expires,signature}},{'Idempotency-Key':card.key});
  return {document};
}
