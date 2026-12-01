import {createHash,createHmac,randomUUID} from 'node:crypto';
import {exactFields} from './guards.js';

const maxPdfBytes=2*1024*1024;
export const documentEnvelopeBytes=4*Math.ceil(maxPdfBytes/3)+65536;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const sha=data=>createHash('sha256').update(data).digest('hex');
export const documentAction=action=>['listDocuments','readDocument','signDocument','createDocument','readDocumentFile'].includes(action);
export function requestsDocumentForm(message){
  return /^(?:(?:пожалуйста[, ]+|я\s+хочу\s+|хочу\s+|давай\s+))?(?:(?:добавь(?:те)?|добавить|создай(?:те)?|создать|загрузи(?:те)?|загрузить|прикрепи(?:те)?|прикрепить)\s+(?:новый\s+)?(?:pdf[- ]?)?документ(?:\s+(?:для\s+(?:подписания|подписи)|на\s+подпись))?|(?:открой(?:те)?|покажи(?:те)?)\s+форму\s+(?:для\s+)?(?:создания|загрузки|добавления)\s+документа)[.!]?$/iu.test(message.trim());
}
const textField=(v,max)=>typeof v==='string' && v.trim().length>0 && v.length<=max && !/[\u0000-\u001f\u007f]/u.test(v);
function validAttachment(a){
  if(!exactFields(a,['name','contentBase64']) || !textField(a.name,120) || /[/\\]/u.test(a.name) || !/\.pdf$/iu.test(a.name.trim()) ||
    typeof a.contentBase64!=='string' || a.contentBase64.length>4*Math.ceil(maxPdfBytes/3))return false;
  const bytes=Buffer.from(a.contentBase64,'base64');
  return bytes.length>0 && bytes.length<=maxPdfBytes && bytes.toString('base64')===a.contentBase64;
}
export function validDocumentRequest(body) {
  if(body.action==='listDocuments')return exactFields(body,['action']);
  if(body.action==='createDocument'){
    const fields=['action','requestId','confirmed','title','body','date'];
    if(Object.hasOwn(body,'number'))fields.push('number');
    if(Object.hasOwn(body,'attachment'))fields.push('attachment');
    return exactFields(body,fields) && body.confirmed===true && typeof body.requestId==='string' && uuid.test(body.requestId) &&
      textField(body.title,160) && (!Object.hasOwn(body,'number') || textField(body.number,80)) &&
      typeof body.date==='string' && /^\d{4}-\d{2}-\d{2}$/u.test(body.date) &&
      typeof body.body==='string' && body.body.length<=10000 && (body.body.trim().length>0 || Object.hasOwn(body,'attachment')) &&
      (!Object.hasOwn(body,'attachment') || validAttachment(body.attachment));
  }
  if(body.action==='readDocument'||body.action==='readDocumentFile')return exactFields(body,['action','id']) && typeof body.id==='string' && /^[a-z][a-z0-9-]{0,40}$/.test(body.id);
  return exactFields(body,['action','ticket','confirmed']) && body.confirmed===true && typeof body.ticket==='string';
}
export async function humanDocumentAction({body,bank,tokens,sid,bankSessionId,approvalKey}) {
  if(body.action==='listDocuments')return bank('documents');
  if(body.action==='readDocumentFile')return {file:await bank('documents/'+body.id+'/attachment')};
  if(body.action==='createDocument'){
    if(!(approvalKey?.length>=32))throw Object.assign(Error('Missing approval key'),{bankStatus:503});
    const key=body.requestId,expires=Date.now()+60000,title=body.title.trim(),text=body.body.trim();
    const number=body.number?.trim()??'ДОК-'+BigInt('0x'+key.slice(0,8)).toString();
    const attachment=body.attachment && {name:body.attachment.name.trim(),contentBase64:body.attachment.contentBase64};
    const digest=attachment?sha(Buffer.from(attachment.contentBase64,'base64')):null;
    const target='create-document:'+sha(JSON.stringify([title,number,body.date,text,attachment?.name??null,digest]));
    const signature=createHmac('sha256',approvalKey).update(JSON.stringify([bankSessionId,target,key,expires])).digest('hex');
    const document=await bank('documents',{title,number,date:body.date,body:text,...(attachment?{attachment}:{}),approval:{expires,signature}},{'Idempotency-Key':key});
    return {document};
  }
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
