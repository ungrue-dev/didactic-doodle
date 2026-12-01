import {chatHistory,threadId} from '../chat-history.js';
import {chatMemory,MemoryChanged,MemoryUnavailable} from '../chat-memory.js';
import {boundedJson,codec,exactFields} from '../guards.js';
import {sessionStore} from '../sessions.js';
import {createHmac, randomUUID} from 'node:crypto';

const deepseek = 'deepseek/deepseek-v4-flash-0731';
const id = {type:'string', pattern:'^[a-zA-Z0-9_-]{1,80}$'};
const accountId={type:'string',enum:['main','reserve','usd','archive']};
const proposal = {accountId,payeeId:id,amountMinor:{type:'integer',minimum:1,maximum:1000000000},currency:{type:'string',enum:['BYN','USD']}};
const specs = {suggestPayees:{ids:{type:'array',items:id,minItems:1,maxItems:5,uniqueItems:true}},collect:{mode:{type:"string",enum:["start","update"]}},accounts:{},transactions:{accountId},payees:{},status:{draftId:id},propose:proposal};
const descriptions={suggestPayees:'Показать варианты, когда нужен выбор получателя. Передай до пяти ID из справочника, затем задай вопрос.',collect:'Проверить поля текущего поручения по словам пользователя. start начинает новое поручение, update дополняет активное. Не создаёт черновик.',accounts:'Прочитать счета, валюты и остатки.',transactions:'Прочитать историю операций, при необходимости по счёту.',payees:'Прочитать справочник доступных получателей.',status:'Проверить фактическое состояние указанного черновика.',propose:'Только по просьбе подготовить новый перевод. Указать проверяемые условия и сумму в сотых долях валюты. Создаёт черновик для проверки человеком.'};
const tools = Object.entries(specs).map(([name,properties])=>({type:'function',function:{name,description:descriptions[name],parameters:{type:'object',properties,required:name==='transactions'?[]:Object.keys(properties),additionalProperties:false}}}));
function check(ok){if(!ok)throw Error('invalid')}
function validate(name,args){
 check(Object.hasOwn(specs,name)&&args&&typeof args==='object'&&!Array.isArray(args));
 if(name==='suggestPayees'){check(exactFields(args,['ids']) && Array.isArray(args.ids) && args.ids.length>=1 && args.ids.length<=5 && new Set(args.ids).size===args.ids.length && args.ids.every(x=>typeof x==='string' && new RegExp(id.pattern).test(x)));return}
 const fields=specs[name];if(name==='transactions' && !Object.keys(args).length)return;check(Object.keys(args).length===Object.keys(fields).length);
 for(const [k,r] of Object.entries(fields)){const x=args[k];check(r.pattern?typeof x==='string'&&new RegExp(r.pattern).test(x):r.enum?r.enum.includes(x):Number.isSafeInteger(x)&&x>=r.minimum&&x<=r.maximum)}
}
const completionErrors={
 auth:'OpenRouter отклонил авторизацию. Проверьте доступ ключа.',
 credits:'OpenRouter отклонил оплату. Проверьте состояние аккаунта.',
 route:'Нет доступного маршрута для выбранной модели и цены.',
 rate:'OpenRouter ограничил частоту запросов. Попробуйте позже.',
 upstream:'Сбой сервиса OpenRouter. Попробуйте позже.',
 timeout:'Истекло время ожидания ответа модели.',
 network:'Не удалось соединиться с OpenRouter. Повторите запрос.',
 malformed:'Получен некорректный ответ модели. Повторите запрос.',
 rejected:'OpenRouter отклонил запрос к модели.'
};
function completionCategory(status){
 if(status>=500)return 'upstream';
 return ({401:'auth',403:'auth',402:'credits',404:'route',429:'rate'})[status]||'rejected';
}
class InsufficientFunds extends Error {}
const clarify='Уточните получателя: укажите точное название из списка или попросите показать получателей. Перевод доступен только получателю из этого списка.';
function recipientReference(message){
 const matches=[...message.toLowerCase().matchAll(/(?<![\p{L}\d])(перв|втор|трет|четв[её]рт|пят|шест|седьм|восьм|девят|десят(?!ь))[а-яё]*|(?<![\p{L}\d])(\d+)-(?:му|й|го|ому)(?![\p{L}\d])/gu)];
 if(!matches.length)return undefined;
 if(matches.length!==1)return -1;
 const [,word,number]=matches[0];
 return number?Number(number)-1:['перв','втор','трет','четверт','пят','шест','седьм','восьм','девят','десят'].indexOf(word.replace('ё','е'));
}
// Match identifiers as complete phrases. A category such as «мастерская» is not an identity.
function words(text){
 return text.normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
const categoryForms={мастерская:'мастерская',мастерской:'мастерская',мастерскую:'мастерская',типография:'типография',типографии:'типография',типографию:'типография',студия:'студия',студии:'студия',студию:'студия'};
const categoryPattern=Object.keys(categoryForms).join('|');
const namePattern=new RegExp('^('+categoryPattern+')(?:\\s*(?:демо\\s*)?(\\d{3}))?$','u');
function shortName(text){
 // Preserve digits exactly; only normalize punctuation used in directory names.
 const normalized=text.normalize('NFKC').toLowerCase().replace(/[«»„“”"‐‑–—-]/gu,' ').trim().replace(/\s+/gu,' ');
 const match=namePattern.exec(normalized);
 return match && {category:categoryForms[match[1]],suffix:match[2]};
}
function directoryMatches(name,payees){
 return payees.filter(p=>{
   const entry=shortName(p.name);
   return entry && entry.category===name.category && (!name.suffix || entry.suffix===name.suffix);
 });
}
function hintMatches(text,payees,pending){
 const hint=text.trim().toLowerCase();
 if(pending && /^\d{3}$/.test(hint))return payees.filter(p=>shortName(p.name)?.suffix===hint);
 if(!/^[а-яё]{5,12}$/u.test(hint))return [];
 function near(form){
   if(form.startsWith(hint))return true;
   if(Math.abs(form.length-hint.length)>1)return false;
   let i=0,j=0,diffs=0;
   while(i<form.length && j<hint.length){
     if(form[i]===hint[j]){i++;j++;continue}
     if(++diffs>1)return false;
     if(form.length>=hint.length)i++;
     if(hint.length>=form.length)j++;
   }
   return diffs+form.length-i+hint.length-j<=1;
 }
 return payees.filter(p=>Object.keys(categoryForms).some(form=>categoryForms[form]===shortName(p.name)?.category && near(form)));
}
function shortAliases(payee){
 const entry=shortName(payee.name);
 if(!entry?.suffix)return [];
 return Object.keys(categoryForms).filter(form=>categoryForms[form]===entry.category).map(form=>form+' '+entry.suffix);
}
function groundedRecipient(clause,payees,contextId){
 const input=' '+words(clause)+' ';
 if(/ (?:не|или|либо|вместо|кроме|возможно|наверное) /u.test(input))return undefined;
 const named=payees.filter(p=>{
   const brand=/«([^»]+)»/u.exec(p.name)?.[1];
   return [p.id,p.name,brand,...shortAliases(p)].filter(Boolean).some(alias=>input.includes(' '+words(alias)+' '));
 });
 if(named.length>1)return undefined;
 if(contextId){
   // Only a direct dative selection refers to the last numbered list.
   const direct=/ (?:первому|второму|третьему|четвертому|пятому|шестому|седьмому|восьмому|девятому|десятому|\d+ му)(?: получателю)? (?=(?:\d+|byn |usd |с |из |$))/u.test(input);
   return direct && !named.length ? contextId : undefined;
 }
 if(named.length!==1)return undefined;
 const payee=named[0];
 const brand=/«([^»]+)»/u.exec(payee.name)?.[1];
 const inflected=payee.name.replace(/^Мастерская /u,'мастерской ').replace(/^Типография /u,'типографии ').replace(/^Студия /u,'студии ');
 const accusative=payee.name.replace(/^Мастерская /u,'мастерскую ').replace(/^Типография /u,'типографию ').replace(/^Студия /u,'студию ');
 for(const alias of [payee.name,inflected,accusative,payee.id,brand,...shortAliases(payee)].filter(Boolean)){
   const needle=' '+words(alias)+' ';
   const pos=input.indexOf(needle);
   if(pos<0)continue;
   const before=input.slice(0,pos).trim(),after=input.slice(pos+needle.length).trim();
   const addressed=/(?:^| )(?:получателю|для|кому|в|на|переведи|отправь|кинь|оплати)$/u.test(before) || /(?:^| )\d+(?: (?:byn|usd|рублей|рубля|рубль))?$/u.test(before);
   if(addressed && /^(?:$|\d|с |со |из |на сумму |пожалуйста$|пж$)/u.test(after))return payee.id;
 }
 return undefined;
}
const monetaryTerm=/(?<![\p{L}\d.,+\-−])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(USD|BYN|доллар(?:ов|а)?|бакс(?:ов|а)?|рублей|рубля|рубль)(?![\p{L}\d])/giu;
function explicitAmountMinor(clause,currency,payee){
 // Remove directory numbers before interpreting monetary terms.
 const entry=shortName(payee.name);
 const forms=Object.keys(categoryForms).filter(form=>categoryForms[form]===entry?.category);
 let text=clause;
 if(entry?.suffix){
   const alias=new RegExp('(?:демо[\\s-]*|(?:'+forms.join('|')+')\\s+)'+entry.suffix+'(?!\\d)','giu');
   text=text.replace(alias,' ');
 }
 text=text.replace(/(?:^|\s)\d+-му(?=\s)/giu,' ');
 const money=monetaryTerm;
 const matches=[...text.matchAll(money)];
 if(matches.length!==1)return undefined;
 const rest=text.replace(money,' ').replace(/(?<![\p{L}\d])p\d+(?![\p{L}\d])/giu,' ');
 if(/[\d+−]/u.test(rest) || /(?:^|\s)[-–—](?=\s|$)/u.test(rest) || /(?:^|\s)(?:от|до|около|примерно|приблизительно|максимум|минимум|больше|меньше|плюс|минус|тысяч[аи]?|миллион[а-я]*)(?=\s|$)/iu.test(rest))return undefined;
 const [,whole,fraction='',unit]=matches[0];
 const amount=Number(whole.replace(/\s/g,''))*100+Number(fraction.padEnd(2,'0'));
 if((/^(?:usd|доллар|бакс)/iu.test(unit)?'USD':'BYN')!==currency || !Number.isSafeInteger(amount) ||
    amount<proposal.amountMinor.minimum || amount>proposal.amountMinor.maximum)return undefined;
 return amount;
}
// Accept only complete slot fragments. Unparsed words cannot silently change a saved payment.
function paymentSlots(text,accounts,payees){
 let rest=text.trim().replace(/^(?:нет,?\s+лучше|лучше|поправка|исправление|точнее)[,:]?\s+/iu,'');
 const recipientSelection=/^([а-яё]+)\s+(?:хочу\s+)?(?:перевести|отправить)[.!]?$/iu.exec(rest);
 if(recipientSelection)rest=recipientSelection[1];
 const slots={};
 const take=(pattern,apply)=>{rest=rest.replace(pattern,(...match)=>{apply(...match);return ' '})};
 take(/(?<![\p{L}\d])(?:с|со)\s+(?:сч[её]та\s+)?(основного|резервного|валютного)(?:\s+сч[её]та)?(?!\p{L})/iu,(_,name)=>{
   slots.accountId={основного:'main',резервного:'reserve',валютного:'usd'}[name.toLowerCase()];
 });
 take(/(?<![\p{L}\d])(?:usd|доллар(?:а|ов)?|бакс(?:ов|а)?|byn|бун|рубль|рубля|рублей)(?!\p{L})/iu,unit=>{
   slots.currency=/^(?:usd|доллар|бакс)/iu.test(unit)?'USD':'BYN';
 });
 // A directory suffix belongs to its category, never to the amount.
 const category=new RegExp('(?<![\\p{L}\\d])(?:получателю\\s+)?[«„“"]*('+categoryPattern+')(?:\\s+[«„“"]*(?:демо[\\s-]*)?(\\d{3})(?!\\d)[»“”"]*)?(?!\\p{L})','iu');
 take(category,(_,form,suffix)=>{
   const matches=directoryMatches({category:categoryForms[form.toLowerCase()],suffix},payees);
   if((suffix || recipientSelection) && matches.length===1)slots.payeeId=matches[0].id;
   else slots.recipientHint=matches.slice(0,2).map(p=>p.name);
 });
 take(/(?<![\p{L}\d.,+-])(\d{1,8}(?:[.,]\d{1,2})?)([кk])?(?![\p{L}\d]|[.,]\d)/iu,(_,amount,thousands)=>{
   const [whole,fraction='']=amount.split(/[.,]/);
   slots.amountMinor=(Number(whole)*100+Number(fraction.padEnd(2,'0')))*(thousands?1000:1);
 });
 if(!Object.keys(slots).length || !/^[\s,.!]*$/u.test(rest) || /[,\.]\s*[,\.]/u.test(rest.trim()))return;
 if(slots.amountMinor!==undefined && (slots.amountMinor<1 || slots.amountMinor>proposal.amountMinor.maximum))return;
 if(slots.accountId && !accounts.some(a=>a.id===slots.accountId && a.status==='open'))return;
 return slots;
}
function transactionPage(records){
 const page={transactions:[],omitted:records.length};
 for(const record of records){
   page.transactions.push(record);page.omitted--;
   if(Buffer.byteLength(JSON.stringify(page))>4000){page.transactions.pop();page.omitted++;break}
 }
 return page;
}
export function makeHandler(env=process.env, request=fetch){
 let store;
 return async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
 let record,archiveQuestion,financialRead=false;
 let conversation=[],savedTransfer,transferUpdate,reference,refUpdate;
 const send=async(status,data)=>{
   if(record && status===200){
     try{if(!await record(data,financialRead,archiveQuestion)){data={...data,historySaved:false,historyError:'archive_limit'}}}
     catch{data={...data,historySaved:false}}
   }
   res.statusCode=status;res.end(JSON.stringify(data));
 };
 try{
 const origin=new URL(env.APP_ORIGIN);check(origin.protocol==='https:'||origin.hostname==='127.0.0.1');
 check(env.SESSION_SECRET?.length>=32);const tokens=codec(env.SESSION_SECRET);
 if(req.method!=='POST'||req.headers.origin!==origin.origin||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return send(403,{error:'Запрос отклонён.'});
 let raw=req.body;if(raw===undefined){const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;check(size<=8192);chunks.push(chunk)}raw=Buffer.concat(chunks).toString()}
 const body=typeof raw==='string'?JSON.parse(raw):raw;check(body&&Buffer.byteLength(JSON.stringify(body))<=8192);
 const isChat=body.action==='chat',prepare=body.action==='prepareIncoming';
 const historyAction=['listChats','newChat','getChat','openArchive'].includes(body.action);
 if(isChat)check(Object.keys(body).every(k=>['action','message','requestId','chatId'].includes(k)) && (!Object.hasOwn(body,'chatId') || threadId(body.chatId)) && (!Object.hasOwn(body,'requestId') || (typeof body.requestId==='string' && /^[a-f0-9-]{36}$/i.test(body.requestId)))&&typeof body.message==='string'&&body.message.trim()&&body.message.length<=1200);
 else if(historyAction){
   const withThread=body.action==='getChat'||(body.action==='openArchive' && Object.hasOwn(body,'chatId'));
   const fields=withThread?['action','chatId']:['action'];
   if(Object.hasOwn(body,'cursor')){check(['getChat','listChats'].includes(body.action) && Number.isSafeInteger(body.cursor) && body.cursor>=0 && body.cursor<=100);fields.push('cursor')}
   check(exactFields(body,fields) && (!withThread||threadId(body.chatId)));
 }
 else if(body.action==='editOptions')check(exactFields(body,['action','ticket']));
 else if(body.action==='replaceDraft'){
   check(exactFields(body,['action','ticket','terms']));
   validate('propose',body.terms);
 }
 else if(prepare)check(exactFields(body,['action']));
 else check(['confirm','cancel','incoming'].includes(body.action)&&exactFields(body,['action','ticket']));
 const cookies=(req.headers.cookie||'').split(';').map(c=>c.trim());
 const getCookie=name=>cookies.find(c=>c.startsWith(name+'='))?.slice(name.length+1);
 const issued=[];
 function issue(name,value,age){
   issued.push(name+'='+value+'; HttpOnly; SameSite=Strict; Path=/; Max-Age='+age+(origin.protocol==='https:'?'; Secure':''));
   res.setHeader('Set-Cookie',issued.length===1?issued[0]:issued);
 }
 if(historyAction || (isChat && body.chatId)){
   let owner;
   const token=getCookie('varchive');
   if(token)owner=tokens.open(token,'archive').sid;
   if(!owner && body.action==='newChat')owner=randomUUID();
   if(!owner)return body.action==='listChats'||(body.action==='openArchive'&&!body.chatId)?send(200,{chats:[]}):send(404,{error:'Чат не найден.'});
   issue('varchive',tokens.seal({sid:owner,kind:'archive',until:Date.now()+31536000000}),31536000);
   const history=chatHistory(env,request,owner);
   if(body.action==='openArchive'){
     if(!body.chatId)return send(200,await history.list(0,100));
     const result=await history.read(body.chatId,0,true);
     return result?send(200,result):send(404,{error:'Чат не найден.'});
   }
   if(body.action==='listChats')return send(200,await history.list(body.cursor||0));
   if(body.action==='newChat'){
     const chat=await history.create();
     return chat?send(200,{chat}):send(409,{code:'archive_limit',error:'Сохранено 100 чатов. Существующие чаты доступны.'});
   }
   if(body.action==='getChat'){
     const result=await history.read(body.chatId,body.cursor||0);
     return result?send(200,result):send(404,{error:'Чат не найден.'});
   }
   const window=await history.conversation(body.chatId,body.requestId,body.message);
   if(!window)return send(404,{error:'Чат не найден.'});
   conversation=window.messages;savedTransfer=window.transferContext;reference=window.reference;
   if(reference)refUpdate=null;
   if(!window.remaining)return send(409,{code:'archive_limit',error:'В чате сохранено 100 пар сообщений. Создайте новый чат.'});
   record=(response,read,question)=>history.append(body.chatId,body.requestId,body.message,response,read,question,(response.draft||response.drafts)?null:transferUpdate,refUpdate);
 }
 const cookie=getCookie('vsession');
 let identity;
 if(cookie)try{identity=tokens.open(cookie,'session')}catch(error){if(!(isChat && body.chatId))throw error}
 let sid=identity?.sid,until=identity?.until??Date.now()+86400000;
 const card=isChat||prepare||historyAction?undefined:tokens.open(body.ticket,body.action==='incoming'?'incoming':'draft');
 if(card)check(card.sid===sid);
 const signal=AbortSignal.timeout(18000);
 function upstream(url,headers,body,deadline=signal){return request(url,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body),signal:deadline,redirect:'error'})}
 const base=new URL(env.BANK_URL);check(base.protocol==='https:'||(base.protocol==='http:'&&base.hostname==='127.0.0.1'));
 const key=env.OPENROUTER_API_KEY;
 if(isChat&&!key?.trim())return send(503,{code:'model_key_missing',error:'Модель отключена. Настройте серверный ключ OpenRouter.'});
 const db=await (store??=sessionStore(env));
 let session=sid && await db.get(sid);
 const bankRequest=async(path,token,payload,extra={})=>{
   const url=new URL('/v1/'+path,base);
   const headers={Authorization:'Bearer '+token,...extra};
   if(env.VERCEL_ENV==='preview' || env.VERCEL_ENV==='production'){
     check(base.protocol==='https:' && base.href===base.origin+'/' && url.origin===base.origin);
     const identity=req.headers['x-vercel-oidc-token'];
     check(typeof identity==='string' && identity.length>0);
     headers['x-vercel-trusted-oidc-idp-token']=identity;
   }
   const response=await upstream(url,headers,payload);
   if(path.endsWith('/replace') && !response.ok && response.status<500){
     const detail=await boundedJson(new Response(response.body),2048);
     const unavailable=['already_confirmed','draft_cancelled','draft_expired','replacement_conflict','replacement_unavailable','route_missing'].includes(detail.error);
     throw Object.assign(new Error(),{editCode:unavailable?'draft_unavailable':'edit_invalid'});
   }
   if(body.action==='confirm' && response.status===409){
     const detail=await boundedJson(new Response(response.body),2048);
     if(detail.error==='insufficient_funds')throw new InsufficientFunds();
     throw Error();
   }
   return boundedJson(response,64000);
 };
 if(!session){
   until=Date.now()+86400000;
   check(['chat','prepareIncoming','newChat'].includes(body.action));check(env.BANK_SERVICE_KEY?.length>=32);
   sid=randomUUID();await db.reserve?.(sid);
   session=await bankRequest('sessions',env.BANK_SERVICE_KEY,{});
   check(session.sessionId && session.sessionToken && session.proposalToken);
   await db.put(sid,session);
   issue('vsession',tokens.seal({sid,kind:'session',until}),86400);
 }
 const bank=(path,payload,extra)=>bankRequest(path,payload===undefined?session.sessionToken:session.proposalToken,payload,extra);
 const memoryScope=body.chatId?sid+':'+body.chatId:sid;
 const saveMemory=isChat?await chatMemory(env,request,memoryScope,session):null;
 async function remember(data){
   await saveMemory(data);
   session=data;
 }
 async function review(args,account,payee,requestId,i){
       const draftKey=createHmac('sha256',env.SESSION_SECRET).update(JSON.stringify(['draft',memoryScope,requestId,i])).digest('hex');
       const draft=await bank('drafts',args,{'Idempotency-Key':draftKey});
       return reviewCard(draft,args,account,payee);
 }
 function reviewCard(draft,args,account,payee){
       check(Object.keys(proposal).every(k=>draft[k]===args[k]) && draft.status==='pending' && typeof draft.id==='string' && new RegExp(id.pattern).test(draft.id));
       return {draft:{...draft,accountName:account.name,payeeName:payee.name,feeMinor:0},ticket:tokens.seal({sid,kind:'draft',key:draft.id,draftId:draft.id,until:Date.now()+300000})};
 }
 if(body.action==='editOptions'||body.action==='replaceDraft'){
   const path='drafts/'+card.draftId;
   const [{accounts},{payees}]=await Promise.all([bank('accounts'),bank('payees')]);
   const open=accounts.filter(a=>a.status==='open');
   if(body.action==='editOptions'){
     const existing=await bank(path);
     if(existing.status!=='pending'||existing.expiresAt<=Date.now())return send(409,{code:'draft_unavailable',error:'Черновик уже закрыт или истёк.'});
     return send(200,{accounts:open.map(({id,name,currency})=>({id,name,currency})),payees:payees.map(({id,name})=>({id,name}))});
   }
   const terms=body.terms;
   const account=open.find(a=>a.id===terms.accountId && a.currency===terms.currency);
   const payee=payees.find(p=>p.id===terms.payeeId);
   if(!account||!payee)return send(422,{code:'edit_invalid',error:'Проверьте получателя и валюту открытого счёта.'});
   const key=createHmac('sha256',env.SESSION_SECRET).update(JSON.stringify(['replace',sid,card.draftId])).digest('hex');
   const revision=await bank(path+'/replace',terms,{'Idempotency-Key':key});
   check(revision.id!==card.draftId);

   return send(200,reviewCard(revision,terms,account,payee));
 }
 if(body.action==='prepareIncoming')return send(200,{ticket:tokens.seal({sid,kind:'incoming',key:randomUUID(),until:Date.now()+300000})});
 if(['confirm','cancel','incoming'].includes(body.action)){
   const incoming=body.action==='incoming';check(incoming?card.kind==='incoming':card.kind==='draft'&&card.draftId);
   const path=incoming?'demo/incoming':'drafts/'+card.draftId+'/'+body.action;
   let payload={};
   if(body.action!=='cancel'){
     check(env.BANK_APPROVAL_KEY?.length>=32);
     const target=incoming?'incoming':'confirm:'+card.draftId;
     const expires=Date.now()+60000;
     const signature=createHmac('sha256',env.BANK_APPROVAL_KEY).update(JSON.stringify([session.sessionId,target,card.key,expires])).digest('hex');
     payload={approval:{expires,signature}};
   }
   return send(200,{receipt:await bank(path,payload,{'Idempotency-Key':card.key})});
 }
 const binding=createHmac('sha256',env.SESSION_SECRET).update('conversation-payment:'+memoryScope).digest('hex');
 let active=session.collection?.until>Date.now()?session.collection:null;
 const verified=savedTransfer?.binding===binding?savedTransfer.terms:null;
 const ordinal=recipientReference(body.message);
 const target=session.listedUntil>Date.now()?session.recipients?.[ordinal]:undefined;
 const messages=[{role:'system',content:'Ты помощник учебного банка. Отвечай по-русски своими словами. Используй историю этого чата для понимания фрагментов и исправлений. Для банковских фактов вызывай инструменты. При новом поручении или уточнении вызывай collect с режимом start или update, чтобы проверить текущие поля. Если условий недостаточно, спроси только о недостающем. Используй только справочник и не запрашивай реквизиты. Явное поручение с полными условиями — propose, до трёх отдельных черновиков. Предложение и подтверждение различны: только человек может подтвердить в интерфейсе. Ранее показанные карточки редактируются в интерфейсе. История сама по себе не разрешает создавать черновики.'},...conversation,{role:'system',content:JSON.stringify({verifiedTerms:active?Object.fromEntries(Object.keys(proposal).filter(k=>active[k]!==undefined).map(k=>[k,active[k]])):verified})},{role:'user',content:body.message}];
 let collectedThisTurn=false, cards=[], sealed=false, choices=[];
 const cardData=()=>cards.length===1?cards[0]:cards.length?{drafts:cards}:{};
 const providerFailure=(code,error)=>cards.length?send(200,{...cardData(),code,message:error}):send(503,{code,error});
 const feedback=(calls,result)=>{for(const c of calls)messages.push({role:'tool',tool_call_id:c.id,content:JSON.stringify(result)})};
 const clarifyTerms=async(calls,validation)=>feedback(calls,{draftCreated:false,validation});
 modelLoop: for(let round=0;round<5;round++){
 let m,category='network';
 try{
   const response=await upstream('https://openrouter.ai/api/v1/chat/completions',{Authorization:'Bearer '+key},{model:deepseek,reasoning:{effort:"low"},service_tier:'default',messages,tools,...((sealed || round===4)?{tool_choice:'none'}:{}),provider:{require_parameters:true,allow_fallbacks:true,max_price:{prompt:0.15,completion:0.40}}});
   if(!response.ok){
     category=completionCategory(response.status);
     if(response.status===429){
       const delay=response.headers.get('retry-after');
       await response.body?.cancel();
       const error=/^[1-9]\d{0,3}$/.test(delay) && Number(delay)<=3600
         ? 'OpenRouter ограничил частоту запросов. Повторите через '+Number(delay)+' сек.'
         : completionErrors.rate;
       return providerFailure('model_rate',error);
     }
     await response.body?.cancel();
     throw Error();
   }
   category='malformed';
   const r=await boundedJson(response,64000);
   m=r?.choices?.[0]?.message;
   check(m && (typeof m.content==='string'||m.tool_calls?.length) &&
     (m.tool_calls==null || (Array.isArray(m.tool_calls) && m.tool_calls.every(c=>
       typeof c?.function?.name==='string' && typeof c.function.arguments==='string'))));
 }catch(error){
   if(signal.aborted || error?.name==='TimeoutError')category='timeout';
   else if(category==='malformed' && error instanceof TypeError)category='network';
   return providerFailure('model_'+category,completionErrors[category]);
 }
 if(!m.tool_calls?.length){
   if(!m.content?.trim())return providerFailure('model_malformed',completionErrors.malformed);
   return send(200,{message:m.content.slice(0,2400),...cardData(),...(choices.length && !cards.length?{counterpartyChoices:choices}:{})});
 }
 check(!sealed && round<4);
 check(m.tool_calls.length<=3);messages.push(m);
 const calls=m.tool_calls.map(call=>{
   const name=call.function.name,args=JSON.parse(call.function.arguments);
   validate(name,args);
   return {name,args,id:call.id};
 });
 if(calls.some(c=>c.name==='suggestPayees')){
   choices=[];
   if(calls.length!==1){feedback(calls,{validation:'suggest_separately'});continue}
   const {payees}=await bank('payees');
   const selected=calls[0].args.ids.map(id=>payees.find(row=>row.id===id));
   if(selected.every(row=>row && typeof row.name==='string' && row.name.length>0 && row.name.length<=100))choices=selected.map(({id,name})=>({id,name}));
   feedback(calls,{counterpartyChoices:choices});continue;
 }
 if(calls.some(c=>c.name==='collect')){
   if(calls.length!==1){feedback(calls,{validation:'collect_separately'});continue}
   const [{accounts},{payees}]=await Promise.all([bank('accounts'),bank('payees')]);
   const mode=calls[0].args.mode;
   const fresh=paymentSlots(body.message,accounts,payees);
   const prior=mode==='update' && active?active:{};
   if(mode==='update' && !fresh){feedback(calls,{validation:'no_verified_update'});continue}
   const state={...prior,...fresh,key:prior.key||body.requestId||randomUUID(),until:Date.now()+120000};
   if(fresh?.recipientHint)delete state.payeeId;
   if(fresh?.accountId && !state.currency)state.currency=accounts.find(a=>a.id===fresh.accountId)?.currency;
   const terms=Object.fromEntries(Object.keys(proposal).filter(k=>state[k]!==undefined).map(k=>[k,state[k]]));
   await remember({...session,collection:state}); active=state;collectedThisTurn=Boolean(fresh);
   transferUpdate={binding,terms,operation:state.key};
   feedback(calls,{verifiedTerms:terms,possibleRecipients:state.recipientHint});continue;
 }
 if(calls.length===1 && calls[0].name==='propose' && collectedThisTurn && Object.keys(proposal).every(k=>calls[0].args[k]===active[k])){
   const args=calls[0].args;
   const [{accounts},{payees}]=await Promise.all([bank('accounts'),bank('payees')]);
   const account=accounts.find(a=>a.id===args.accountId && a.status==='open' && a.currency===args.currency);
   const payee=payees.find(p=>p.id===args.payeeId);
   if(!account || !payee || account.balanceMinor<args.amountMinor){feedback(calls,{validation:'unavailable_terms_or_funds'});continue}
   cards=[await review(args,account,payee,active.key,0)];
   const {collection,...rest}=session;await remember(rest);
   feedback(calls,{status:'pending_human_review'});sealed=true;continue;
 }
 if(calls.some(c=>c.name==='propose')){
   if(calls.some(c=>c.name!=='propose')){await clarifyTerms(calls,'Уточните получателей и суммы переводов.');continue modelLoop;}
   const [{payees},{accounts}]=await Promise.all([bank('payees'),bank('accounts')]);
   const recipients=calls.map(c=>payees.find(p=>p.id===c.args.payeeId));
   if(recipients.some(p=>!p || (target && p.id!==target))){await clarifyTerms(calls,clarify);continue modelLoop;}
   const group=/^([^:\n]+):\s*([^:]+)$/u.exec(body.message);
   const count=group && /(?:^|\s)(два|две|три|2|3)\s+(?:отдельных\s+)?(?:учебных\s+)?перевод[а-я]*\s+получателю\s+/iu.exec(group[1]);
   const shared=count && (['три','3'].includes(count[1].toLowerCase())?3:2)===calls.length && groundedRecipient(group[1],payees);
   let terms=shared?group[2]:body.message;
   if(shared){
     const suffix=calls.length===2?/\.\s+Нужны (?:только черновики|два отдельных черновика без отправки)\.\s*$/iu:/\.\s+Нужны только черновики\.\s*$/iu;
     terms=terms.replace(suffix,'');
   }
   const clauses=terms.split(/;|\n|\s+и\s+/iu);
   if(clauses.length!==calls.length){await clarifyTerms(calls,clarify);continue modelLoop;}
   const amounts=calls.map(({args},i)=>explicitAmountMinor(clauses[i],args.currency,recipients[i]));
   const amountsValid=amounts.every(Number.isSafeInteger);
   if(shared){
     // Only inherit the header for amount/currency/source lines with no other recipient text.
     const line=/^\s*(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:BYN|USD|доллар(?:ов|а)?|рублей|рубля|рубль)\s+(?:с|со)\s+(?:(?:сч[её]та)\s+)?(?:основн(?:ой|ого)|резервн(?:ый|ого)|валютн(?:ый|ого)|main|reserve|usd)(?:\s+сч[её]та)?\s*[.!]?\s*$/iu;
     if(calls.some(({args},i)=>shared!==args.payeeId || !line.test(clauses[i]))){await clarifyTerms(calls,clarify);continue modelLoop;}
    }else if(calls.some((c,i)=>groundedRecipient(clauses[i],payees,target)!==c.args.payeeId)){
     await clarifyTerms(calls,amountsValid?clarify:'Уточните получателя из справочника и точную сумму с валютой.');continue modelLoop;
   }
   if(!amountsValid){await clarifyTerms(calls,'Уточните точную сумму цифрами и валюту каждого перевода.');continue modelLoop;}
   const names={main:/основн|\bmain\b/iu,reserve:/резервн|\breserve\b/iu,usd:/валютн|долларов.*сч[её]т/iu,archive:/архивн|\barchive\b/iu};
   const explicit=text=>accounts.filter(a=>names[a.id]?.test(text));
   const header=group && /^(?:(?:два|три|2|3)\s+перевода|переводы\s+(?:два|три))\s+(?:с|со)\s+(?:сч[её]та\s+)?(?:основного|резервного|валютного|архивного)(?:\s+сч[её]та)?$/iu.test(group[1].trim())?group[1]:'';
   const headerSources=explicit(header);
   for(const [i,{args}] of calls.entries()){
     const account=accounts.find(a=>a.id===args.accountId);
     const clause=clauses.length===calls.length?clauses[i]:body.message;
     const sources=Array.from(new Set([...headerSources,...explicit(clause)]));
     const currencies=[...new Set([...clause.matchAll(/(?<!\p{L})(usd|byn|доллар(?:ов|а)?|бакс(?:ов|а)?|рублей|рубля|рубль)(?!\p{L})/giu)].map(m=>/^(?:usd|доллар|бакс)/iu.test(m[0])?'USD':'BYN'))];
     if(currencies.length>1 || (currencies.length===1 && currencies[0]!==args.currency) || !account || account.currency!==args.currency)
       {await clarifyTerms(calls,'Уточните счёт и валюту перевода. Конвертация не поддерживается.');continue modelLoop;}
     if(account.status!=='open'||sources.some(a=>a.status!=='open')){await clarifyTerms(calls,'Указанный счёт закрыт. Выберите открытый счёт.');continue modelLoop;}
     if(sources.length!==1 || sources[0].id!==account.id){
       const candidates=accounts.filter(a=>a.status==='open' && a.currency===args.currency);
       if(sources.length || !currencies.length || candidates.length!==1 || candidates[0].id!==account.id)
         {await clarifyTerms(calls,'Уточните счёт списания для '+args.currency+': '+candidates.map(a=>a.name).join(', ')+'.');continue modelLoop;}
     }
   }
   if(calls.some(({args},i)=>args.amountMinor!==amounts[i])){
     feedback(calls,{validation:'amount_mismatch',draftCreated:false});continue;
   }
   if(calls.some(({args})=>accounts.find(a=>a.id===args.accountId).balanceMinor<args.amountMinor)){
     feedback(calls,{validation:'insufficient_funds'});continue;
   }
   const requestId=body.requestId||randomUUID();
   for(const [i,{args}] of calls.entries()){
     const account=accounts.find(a=>a.id===args.accountId);
     try{cards.push(await review(args,account,recipients[i],requestId,i))}
     catch(error){if(!cards.length)throw error;return send(200,{...cardData(),code:'bank_partial',message:'Банк прервал подготовку следующих черновиков.'})}
   }
   feedback(calls,{status:'pending_human_review'});sealed=true;continue;
 }
 for(const {name,args,id:callId} of calls){
 if(['accounts','transactions','status'].includes(name))financialRead=true;
 const result=await bank(name==='status'?'drafts/'+args.draftId:name==='transactions' && args.accountId?'transactions?accountId='+encodeURIComponent(args.accountId):name);
 if(name==='payees'){
   const rows=result.payees.slice(0,10);
   await remember({...session,recipients:rows.map(p=>p.id),listedUntil:Date.now()+120000});
 }
 const content=JSON.stringify(name==='transactions'?transactionPage(result.transactions):result);
 check(Buffer.byteLength(content)<=4000);
 messages.push({role:'tool',tool_call_id:callId,content})}}
 return providerFailure('model_malformed',completionErrors.malformed);
 }catch(error){if(error instanceof MemoryUnavailable)return send(503,{code:'memory_unavailable',error:'Память диалога недоступна. Повторите поручение позже.'});
 if(error instanceof MemoryChanged)return send(409,{code:'memory_changed',error:'Поступил другой ответ. Повторите уточнение.'});
 if(error.editCode==='draft_unavailable')return send(409,{code:error.editCode,error:'Эта версия уже закрыта, изменена или истекла.'});
 if(error.editCode==='edit_invalid')return send(422,{code:error.editCode,error:'Банк не принял изменения. Проверьте условия.'});
 if(error instanceof InsufficientFunds)return send(409,{code:'insufficient_funds',error:'Недостаточно средств. Укажите меньшую сумму в новом черновике.'});return send(400,{error:'Не удалось выполнить запрос. Проверьте доступность сервиса и повторите попытку.'})}}
}
export default makeHandler();