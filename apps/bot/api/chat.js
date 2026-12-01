import {chatHistory,threadId} from '../chat-history.js';
import {chatMemory,MemoryChanged,MemoryUnavailable} from '../chat-memory.js';
import {boundedJson,codec,exactFields} from '../guards.js';
import {sessionStore} from '../sessions.js';
import {createHmac, randomUUID} from 'node:crypto';

const deepseek = 'deepseek/deepseek-v4-flash-0731';
const criteria = {accounts:'баланс и счета', transactions:'история операций',payees:'получатели',transfer:'подготовка перевода',other:'прочее'};
const id = {type:'string', pattern:'^[a-zA-Z0-9_-]{1,80}$'};
const accountId={type:'string',enum:['main','reserve','usd','archive']};
const proposal = {accountId,payeeId:id,amountMinor:{type:'integer',minimum:1,maximum:1000000000},currency:{type:'string',enum:['BYN','USD']}};
const specs = {accounts:{},transactions:{accountId},payees:{},status:{draftId:id},propose:proposal};
const descriptions={accounts:'Прочитать счета, валюты и остатки.',transactions:'Прочитать историю операций, при необходимости по счёту.',payees:'Прочитать справочник доступных получателей.',status:'Проверить фактическое состояние указанного черновика.',propose:'Только по просьбе подготовить новый перевод. Указать проверяемые условия и сумму в сотых долях валюты. Создаёт черновик для проверки человеком.'};
const tools = Object.entries(specs).map(([name,properties])=>({type:'function',function:{name,description:descriptions[name],parameters:{type:'object',properties,required:name==='transactions'?[]:Object.keys(properties),additionalProperties:false}}}));
function check(ok){if(!ok)throw Error('invalid')}
function validate(name,args){
 check(Object.hasOwn(specs,name)&&args&&typeof args==='object'&&!Array.isArray(args));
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
 async function json(url,headers,body,deadline){return boundedJson(await upstream(url,headers,body,deadline),64000)}
 const base=new URL(env.BANK_URL);check(base.protocol==='https:'||(base.protocol==='http:'&&base.hostname==='127.0.0.1'));
 const key=env.OPENROUTER_API_KEY;
 const classify=body=>json('https://openrouter.ai/api/alpha/decisions',{Authorization:'Bearer '+key},body,AbortSignal.any([signal,AbortSignal.timeout(1500)]));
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
 async function showPayees(result){
   const rows=result.payees.slice(0,10);
   check(rows.every(p=>typeof p.id==='string' && new RegExp(id.pattern).test(p.id) && typeof p.name==='string' && p.name.length<=100));
   await remember({...session,recipients:rows.map(p=>p.id),listedUntil:Date.now()+120000});
   return send(200,{message:rows.map((p,i)=>(i+1)+'. '+p.name).join('\n')||'Список получателей пуст.'});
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
 const {pending,amountChoice,collection,listedUntil,recipients:previousRecipients,...rest}=session;
 const readInterruption=isChat && collection?.until>Date.now() && /^(?:(?:покажи|скажи)\s+)?(?:баланс|остатки|сч[её]та|история(?: операций)?|список получателей|кому ты можешь перевести деньги)[?!.]?$/iu.test(body.message.trim());
 if(isChat && (pending || amountChoice || collection || listedUntil))await remember(readInterruption?{...rest,collection}:rest);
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
 if(/^кому ты можешь перевести деньги[?!.]?$/iu.test(body.message.trim()))return showPayees(await bank('payees'));
 
 async function retainAmountChoice(){
   const input=body.message;
   if(!/^(?:переведи|отправь|подготовь)\s/iu.test(input) || /[?;]|\sи\s|\n/iu.test(input))return;
   const matches=[...input.matchAll(monetaryTerm)];
   if(matches.length!==2)return;
   const {payees}=await bank('payees');
   const recipientText=input.replace(/(?<=USD|BYN)\s+(?:или|либо)\s+(?=\d)/iu,' ');
   const payee=payees.find(p=>p.id===groundedRecipient(recipientText,payees));
   if(!payee)return;
   // Only quotation marks inside one exact directory-name span belong to the recipient.
   const namesInQuotes=[payee.name,payee.name.replace('«','„').replace('»','“'),payee.name.replace('«','“').replace('»','”')];
   const displayed=namesInQuotes.find(name=>input.includes(name));
   if(/["'«»„“”‘’]/u.test(displayed?input.replace(displayed,' '):input))return;
   const currency=/^(?:usd|доллар|бакс)/iu.test(matches[0][3])?'USD':'BYN';
   const choices=matches.map((_,i)=>{
     const other=matches[1-i];
     return explicitAmountMinor(input.slice(0,other.index)+input.slice(other.index+other[0].length),currency,payee);
   });
   if(!choices.every(Number.isSafeInteger) || choices[0]===choices[1])return;
   const {accounts}=await bank('accounts');
   const names={main:/основн|\bmain\b/iu,reserve:/резервн|\breserve\b/iu,usd:/валютн|\busd\b/iu,archive:/архивн|\barchive\b/iu};
   const named=accounts.filter(a=>names[a.id]?.test(input.replace(monetaryTerm,' ')));
   if(!named.length && /(?:^|\s)(?:с|со|из)\s|сч[её]т/iu.test(input))return;
   const sources=named.length?named:accounts.filter(a=>a.status==='open' && a.currency===currency);
   if(sources.length!==1 || sources[0].status!=='open' || sources[0].currency!==currency)return;
   await remember({...session,amountChoice:{payeeId:payee.id,accountId:sources[0].id,currency,choices,until:Date.now()+120000,key:randomUUID()}});
   return {currency,choices};
 }
 let typed;
 const startPayment=/^(?:переведи|отправь|новый\s+перевод|подготовь\s+(?:чек|перевод|черновик))(?:\s+(?:деньги|бабки))?(?:\s+(.+?))?[.!]?$/iu.exec(body.message.trim());
 const resume=/^продолж(?:и|им)(?:\s+(?:этот|наш))?\s+перевод[.!]?$/iu.test(body.message.trim());
 const cancel=/^(?:отмена|отмени|отмени перевод|отменить перевод)[.!]?$/iu.test(body.message.trim());
 const binding=createHmac('sha256',env.SESSION_SECRET).update('conversation-payment:'+memoryScope).digest('hex');
 const query=body.message.toLowerCase().replace(/ё/gu,'е').replace(/\s+/gu,' ').trim();
 const lookup=/^(?:найди|покажи) последнюю исходящую операцию с (основного|резервного|валютного) счета[.!]?(?: назови получателя, сумму и валюту[.!]?)?$/u.exec(query);
 const funds=/^хватит ли на (основном|резервном|валютном) счете,? чтобы повторить (?:именно )?(?:эту|ту) операцию\?(?: покажи остаток и разницу[.!]?)?$/u.exec(query);
 const repeat=/^(?:если хватает,? )?(?:подготовь|подготовьте) такой же перевод(?: тому же получателю)?(?: с того же счета)?(?:,? но на (\d{1,7}(?:[.,]\d{1,2})?) (byn|usd))?[.!]?(?: только черновик[.!]?)?$/u.exec(query);
 const ids={основного:'main',основном:'main',резервного:'reserve',резервном:'reserve',валютного:'usd',валютном:'usd'};
 const money=(minor,currency)=>(minor/100).toFixed(2)+' '+currency;
 async function readSelected(accountId,transactionId){
   const [{transactions},{accounts},{payees}]=await Promise.all([bank('transactions?accountId='+encodeURIComponent(accountId)),bank('accounts'),bank('payees')]);
   const rows=transactions.filter(t=>t.accountId===accountId && t.direction==='outgoing').sort((a,b)=>b.at.localeCompare(a.at));
   const tx=transactionId?rows.find(t=>t.id===transactionId):rows[0];
   if(!tx || (!transactionId && rows[1]?.at===tx.at) || !Number.isSafeInteger(tx.amountMinor) || tx.amountMinor<=0)return;
   const account=accounts.find(a=>a.id===tx.accountId && a.status==='open' && a.currency===tx.currency);
   const payee=payees.find(p=>p.id===tx.payeeId);
   if(account && payee)return {tx,account,payee};
 }
 if(lookup || funds || repeat){
   financialRead=true;
   const selected=reference?.binding===binding?reference:null;
   if(!lookup && (!selected || (funds && ids[funds[1]]!==selected.accountId)))return send(200,{message:'Какую исходящую операцию и счёт использовать?'});
   const accountId=lookup?ids[lookup[1]]:selected.accountId;
   const entry=await readSelected(accountId,lookup?undefined:selected.id);
   if(!entry)return send(200,{message:'Не удалось однозначно выбрать операцию. Уточните получателя и дату.'});
   const {account,payee,tx}=entry;
   refUpdate={binding,id:tx.id,accountId};
   if(lookup)return send(200,{message:payee.name+' · '+money(tx.amountMinor,tx.currency)});
   const amountMinor=repeat?.[1]?Math.round(Number(repeat[1].replace(',','.'))*100):tx.amountMinor;
   if(repeat?.[2] && repeat[2].toUpperCase()!==tx.currency)return send(200,{message:'Для другой валюты укажите счёт и новые условия.'});
   if(amountMinor<=0 || amountMinor>proposal.amountMinor.maximum)return send(200,{message:'Какую сумму перевода подготовить?'});
   const difference=account.balanceMinor-amountMinor;
   if(funds || difference<0)return send(200,{message:(difference>=0?'Средств хватает. ':'Недостаточно средств. ')+account.name+': '+money(account.balanceMinor,tx.currency)+'. Разница: '+money(difference,tx.currency)+'.'});
   typed={collected:true,transaction:true,acceptedPayee:true,account,payee,key:body.requestId||randomUUID(),args:{accountId,payeeId:payee.id,currency:tx.currency,amountMinor}};
   transferUpdate=null;
 }
 const saved=savedTransfer?.binding===binding?savedTransfer:undefined;
 if(startPayment||cancel)transferUpdate=null;
 if(resume && !collection && !saved)return send(200,{message:'Какой перевод подготовить? Укажите получателя, сумму, валюту и счёт.'});
 const live=collection?.until>Date.now();
 const affirmative=/^да[.!]?$/iu.test(body.message.trim());
 const collecting=live || Boolean(saved && !startPayment && !affirmative);
 if(affirmative && !collecting && !(pending?.until>Date.now()))return send(200,{message:'Что именно вы хотите сделать? Для отправки подготовленного черновика используйте кнопку подтверждения.'});
 if((collecting||saved) && cancel)return send(200,{message:'Подготовка перевода отменена.'});
 if(!typed && (startPayment || (collecting && !readInterruption))){
   const [{accounts},{payees}]=await Promise.all([bank('accounts'),bank('payees')]);
   const fragment=startPayment?startPayment[1]:resume?null:body.message;
   const previous=live?collection:(saved && {...saved.terms,key:saved.operation});
   const yes=live && !startPayment && affirmative;
   const acceptPayee=yes && collection.confirmPayee && !collection.confirmUnit;
   function checkpoint(state){
     const terms={};
     for(const name of ['accountId','payeeId','currency','amountMinor'])if(state[name]!==undefined)terms[name]=state[name];
     // A pending suggestion or unit question has not been selected by the user.
     if(state.confirmPayee)delete terms.payeeId;
     if(state.confirmUnit)delete terms.currency;
     transferUpdate={binding,terms,operation:state.key};
   }
   const update=acceptPayee?{confirmPayee:false}:yes && collection.confirmUnit?{currency:'BYN',confirmUnit:false}:fragment?paymentSlots(fragment,accounts,payees):{};
   if(!update && collecting && /^(?:нет|лучше|поправка|исправление|точнее)(?:\s|[,.:])/iu.test(body.message)){
     transferUpdate=null;
     return send(200,{message:'Уточните новые условия перевода: получателя, сумму, валюту и счёт.'});
   }
   if(!update && collecting && !startPayment && /^\s*\d[^?;]*(?:\sили\s|\sлибо\s)\d/iu.test(body.message)){
     const next={...previous,until:Date.now()+120000};delete next.amountMinor;
     checkpoint(next);
     await remember({...session,collection:next});
     return send(200,{message:'Укажите одну точную сумму перевода.'});
   }
   if(update && startPayment && !update.accountId && /(?:^|\s)бун(?:\s|$)/iu.test(body.message)){
     delete update.currency;update.confirmUnit=true;
   }
   if(update?.currency)update.confirmUnit=false;
   if(update && !yes && collection?.confirmPayee && update.payeeId)update.confirmPayee=false;
   if(update){
     const prior=startPayment?{}:previous||{};
     const state={...prior,...update,key:prior.key||randomUUID(),until:Date.now()+120000};
     if(update.recipientHint)delete state.payeeId;
     if(update.payeeId)delete state.recipientHint;
     if(update.accountId && !state.currency && state.amountMinor && !state.confirmUnit){
       state.currency=accounts.find(a=>a.id===update.accountId && a.status==='open')?.currency;
     }
     const open=accounts.filter(a=>a.status==='open' && (!state.currency||a.currency===state.currency));
     const account=open.find(a=>a.id===state.accountId);
     const payee=payees.find(p=>p.id===state.payeeId);
     const missing=[];
     if(!payee)missing.push(state.recipientHint?.length?'точное название получателя ('+state.recipientHint.join(' или ')+')':'получателя из справочника');
     if(!state.amountMinor)missing.push('сумму');
     if(!state.currency)missing.push('валюту');
     if(!account)missing.push('счёт списания'+(open.length?' ('+open.map(a=>a.name).join(', ')+')':''));
     // Keep existing complete single-turn commands on their validated path.
     if(!startPayment || missing.length){
       if(missing.length){
         checkpoint(state);
         await remember({...session,collection:state});
         return send(200,{message:state.confirmUnit?'Вы имели в виду белорусские рубли (BYN)?':'Укажите '+missing.join(', ')+'.'});
       }
       if(!live && saved && !resume){
         checkpoint(state);
         return send(200,{message:'Сохранены условия: '+payee.name+', '+(state.amountMinor/100)+' '+state.currency+', '+account.name+'. Чтобы подготовить новый черновик, напишите «продолжи перевод».'});
       }
       typed={collected:true,acceptedPayee:acceptPayee,key:state.key,account,payee,args:{payeeId:payee.id,accountId:account.id,currency:state.currency,amountMinor:state.amountMinor}};
     }
   }
 }
 const numeric=/^(\d{1,8}(?:[.,]\d{1,2})?)(?:\s*(USD|BYN|доллар(?:ов|а)?|бакс(?:ов|а)?|рублей|рубля|рубль))?[.!]?$/iu.exec(body.message.trim());
 if(numeric && amountChoice?.until>Date.now()){
   const {currency,choices,accountId,payeeId,key}=amountChoice;
   const [{accounts},{payees}]=await Promise.all([bank('accounts'),bank('payees')]);
   const account=accounts.find(a=>a.id===accountId && a.status==='open' && a.currency===currency);
   const payee=payees.find(p=>p.id===payeeId);
   const amountMinor=payee && explicitAmountMinor(numeric[1]+' '+(numeric[2]||currency),currency,payee);
   if(!account || !payee || !choices.includes(amountMinor))return send(200,{message:'Повторите поручение с точными условиями перевода.'});
   typed={args:{amountMinor,currency,accountId,payeeId},account,payee,key};
 }
 let transfer=/^(.+?)\s+(?:переведи|отправь)\s+(\d{1,7})(?:[.,](\d{1,2}))?\s+(доллар(?:ов|а)?|бакс(?:ов|а)?|usd|byn|рублей|рубля|рубль)[.!]?$/iu.exec(body.message.trim());
 if(!transfer){
   const reverse=/^(?:переведи|отправь)(?:,\s*пожалуйста,?)?\s+(\d{1,7})(?:[.,](\d{1,2}))?\s+(доллар(?:ов|а)?|бакс(?:ов|а)?|usd|byn|рублей|рубля|рубль)\s+(?:получателю\s+)?(.+?)[.!]?$/iu.exec(body.message.trim());
   if(reverse)transfer=[reverse[0],reverse[4],reverse[1],reverse[2],reverse[3]];
 }
 const requested=transfer && shortName(transfer[1]);
 const continuing=!transfer && Boolean(pending && pending.until>Date.now());
 const answer=continuing?body.message.trim().replace(/[.!?]+$/u,'').trim():body.message;
 const affirmed=continuing && /^да(?:\s*,|\s|$)/iu.test(answer);
 const reply=shortName(affirmed?answer.replace(/^да(?:\s*,\s*|\s+|$)/iu,''):answer);
 if(affirmed && !reply?.suffix){
   await remember({...session,pending});
   return send(200,{message:'Осталось указать категорию и номер получателя для '+(pending.amountMinor/100)+' '+pending.currency+'.'});
 }
 const recipientHint=transfer?transfer[1]:body.message;
 if(!typed && !transfer && !continuing && /^\d{3}$/u.test(recipientHint.trim()))return send(200,{message:clarify});
 if(!typed && (reply || (transfer && (requested || /^[а-яё]{2,20}$/iu.test(transfer[1]))) || (continuing && !/^(баланс|история|получатели|операции|счета)$/iu.test(recipientHint.trim()) && /^(?:[а-яё]{2,20}|\d{3})$/iu.test(recipientHint.trim())))){
   const name=reply||requested;
   const {payees}=await bank('payees');
   let matches=name?directoryMatches(name,payees):hintMatches(recipientHint,payees,continuing);
   if(!transfer && !continuing)return send(200,{message:'Укажите получателя, сумму и валюту перевода в одном сообщении.'});
   if(continuing)matches=matches.filter(p=>pending.ids.includes(p.id));
   if(!matches.length || matches.length>2){
     if(continuing && /^(?:ему|туда|ей)$/iu.test(recipientHint.trim())){
       await remember({...session,pending});
       return send(200,{message:'Осталось указать категорию и номер получателя для '+(pending.amountMinor/100)+' '+pending.currency+'.'});
     }
     return send(200,{message:clarify});
   }
   const currency=continuing?pending.currency:/^(?:usd|доллар|бакс)/iu.test(transfer[4])?'USD':'BYN';
   const {accounts}=await bank('accounts');
   const sources=accounts.filter(a=>a.status==='open' && a.currency===currency);
   if(sources.length!==1 || (continuing && sources[0].id!==pending.accountId))return send(200,{message:'Уточните счёт списания, получателя и сумму перевода.'});
   const amountMinor=continuing?pending.amountMinor:Number(transfer[2])*100+Number((transfer[3]||'').padEnd(2,'0'));
   const payee=matches[0],args={payeeId:payee.id,accountId:sources[0].id,currency,amountMinor};
   validate('propose',args);
   if(!name?.suffix || matches.length!==1){
     if(!continuing && !requested?.category && !(listedUntil>Date.now() && matches.every(p=>previousRecipients?.includes(p.id))))return send(200,{message:clarify});
     const ids=matches.map(p=>p.id);
     await remember({...session,pending:{ids,accountId:args.accountId,currency,amountMinor,until:continuing?pending.until:Date.now()+120000,key:continuing?pending.key:randomUUID()}});
     return send(200,{message:'Какого получателя вы имеете в виду: '+matches.map(p=>p.name).join(' или ')+'? Для черновика на '+(amountMinor/100)+' '+currency+' со счёта «'+sources[0].name+'» напишите категорию и номер.'});
   }
   typed={args,account:sources[0],payee,key:continuing?pending.key:body.requestId||randomUUID()};
 }
 // Ordinals in ordinary notes (for example, a first box) do not select a bank payee.
 const recipientRequest=/перев(?:еди|ести|од)|отправь|оплат|кинь|получател/iu.test(body.message);
 const ordinalOnly=/^\s*(?:[а-яё]+|\d+-(?:му|й|го|ому))[.!]?\s*$/iu.test(body.message);
 const index=recipientRequest || ordinalOnly ? recipientReference(body.message) : undefined;
 const listed=listedUntil>Date.now()?previousRecipients:undefined;
 const target=index===undefined?undefined:listed?.[index];
 if(index!==undefined && (!Array.isArray(listed)||listed.length>10||typeof target!=='string'||!new RegExp(id.pattern).test(target)))return send(200,{message:clarify});
 // Only a standalone display request can finish the turn directly from one tool.
 const displayRequest=body.message.trim().replace(/[.!?]$/u,'').trim();
 const wantsList=/^(?:покажи(?:те)?\s+)?(?:список (?:получателей|контрагентов)|получателей|контрагентов)$/iu.test(displayRequest);
 const wantsAccounts=/^(?:(?:покажи(?:те)?|скажи(?:те)?)\s+)?(?:баланс|остаток|остатки|сч[её]та|список счетов|сколько денег)(?:\s+(?:на (?:моих |всех )?счетах|на каждом сч[её]те))?$/iu.test(displayRequest);
 const plain=body.message.toLowerCase();
 const clearRead=/баланс|остаток|истори|покажи.*(?:операци|сч[её]т)|список получател/iu.test(plain) &&
   !/переведи|перевод.{0,20}(?:byn|usd)|отправь|кинь|оплати|подготов|затем|потом/iu.test(plain);
 const reasoningOptions=clearRead?{}:{reasoning:{effort:'low'}};
 let hint='other';
 const state=(body.message.toLowerCase().match(/баланс|сч[её]т|перевод|перевести|операци|получател|истори/g)||[]).slice(0,12).join(' ')||'прочее';
 try{const d=await classify({model:'typesafe/jev-1.14',state,questions:{intent:{type:'choice',instructions:'Определи тему запроса',criteria}}});const a=d.answers.intent;if(a.type==='choice'&&Object.hasOwn(criteria,a.choice))hint=a.choice}catch{}
 const messages=[{role:'system',content:'Ты Вадарod, помощник учебного банка. Отвечай по-русски. Сначала пойми цель: на вопрос о возможностях ответь словами, для сведений вызови инструмент чтения. Используй данные банка. Готовь новый черновик только по явной просьбе; уточнение имени продолжает выбранный перевод. Используй сумму пользователя, без конвертации. Если условий не хватает, задай один вопрос только о недостающих данных. Получателей выбирают из справочника. Для нескольких переводов вызови propose отдельно для каждого в одном ответе (до трёх). Черновик ожидает решения, деньги ещё не отправлены. Изменение или подтверждение карточки выполняет человек в интерфейсе; «да» не отправляет перевод. О результате суди по банковскому статусу. Используй факты и договорённости из предыдущих реплик этого чата, включая формат ответа. Если пользователь исправил факт, для той же задачи действует последнее явное исправление. Если данных нет, уточни. Основанием для нового черновика служат только текущее поручение и проверенные условия активного перевода. Подсказка темы: '+hint+(target?' Получатель из показанного списка: '+target:'')},...conversation,{role:'user',content:body.message}];
 if(typed){
   const {account,payee,args}=typed;
   messages[0].content+=' Выбран получатель '+payee.id+' и счёт '+account.id+'. Предложи ровно один черновик по условиям пользователя; amountMinor выражается в сотых долях валюты.';
   if(typed.collected || continuing || (numeric && amountChoice))messages[0].content+=' Условия из предыдущего запроса пользователя: '+(args.amountMinor/100)+' '+args.currency+'.';
 }
 const amountQuestion='Уточните точную сумму и валюту перевода.';
 let correcting=false,questionFallback,verifiedOptions;
 function choiceQuestion(options){
   const amounts=options.choices.map(n=>String(n/100).replace('.',','));
   return 'Какую сумму перевести — '+amounts.join(' или ')+' '+options.currency+'?';
 }
 function showsChoices(question,options){
   const amounts=[...question.matchAll(/\d+(?:[.,]\d+)?/gu)].map(m=>Number(m[0].replace(',','.')));
   return question.endsWith('?') && amounts.length===2 && options.choices.every(n=>amounts.includes(n/100));
 }
 async function clarifyTerms(calls,fallback){
   verifiedOptions=calls.length===1?await retainAmountChoice():undefined;
   questionFallback=verifiedOptions?choiceQuestion(verifiedOptions):fallback;
   for(const call of calls)messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify({draftCreated:false,reason:questionFallback,instruction:'Задай один короткий вопрос о недостающем или противоречивом условии. Назови варианты из исходной просьбы, не выбирая за пользователя. Переводы доступны только получателям из справочника.'})});
 }
 function requestCorrection(calls,round){
   if(correcting || round>=2)return false;
   correcting=true;
   for(const call of calls)messages.push({role:'tool',tool_call_id:call.id,content:'Черновики не созданы. Сумма в предложении не совпала с запросом. Перечитай условия пользователя и заново предложи все переводы с точными суммами в сотых долях валюты.'});
   return true;
 }
 modelLoop: for(let round=0;round<3;round++){
 let m,category='network';
 try{
   const response=await upstream('https://openrouter.ai/api/v1/chat/completions',{Authorization:'Bearer '+key},{model:deepseek,...reasoningOptions,service_tier:'default',messages,tools,...(questionFallback?{tool_choice:'none'}:{}),provider:{require_parameters:true,allow_fallbacks:true,max_price:{prompt:0.15,completion:0.40}}});
   if(!response.ok){
     category=completionCategory(response.status);
     if(response.status===429){
       const delay=response.headers.get('retry-after');
       await response.body?.cancel();
       const error=/^[1-9]\d{0,3}$/.test(delay) && Number(delay)<=3600
         ? 'OpenRouter ограничил частоту запросов. Повторите через '+Number(delay)+' сек.'
         : completionErrors.rate;
       return send(503,{code:'model_rate',error});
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
   return send(503,{code:'model_'+category,error:completionErrors[category]});
 }
 if(questionFallback){
   const question=typeof m.content==='string'?m.content.trim():'';
   const usable=!m.tool_calls?.length && question?.endsWith('?') && question.length<=500 && !/реквизит/iu.test(question);
   return send(200,{message:usable && (!verifiedOptions || showsChoices(question,verifiedOptions))?question:questionFallback});
 }
 if(correcting && m.tool_calls?.some(c=>c.function.name!=='propose'))return send(200,{message:amountQuestion});
 if(!m.tool_calls?.length){
   if(typed && !typed.acceptedPayee && m.content?.trim().endsWith('?') && !/реквизит/iu.test(m.content)){
     const {args,payee,account,key}=typed;
     await remember({...session,collection:{...args,key,confirmPayee:true,until:Date.now()+120000}});
     return send(200,{message:'Подготовить черновик для '+payee.name+' на '+(args.amountMinor/100)+' '+args.currency+' со счёта «'+account.name+'»?'});
   }
   if(typed?.acceptedPayee)return send(200,{message:'Черновик не подготовлен. Повторите поручение с точными условиями.'});
   if(/(?:пришлите|сообщите|укажите|предоставьте|отправьте).{0,50}реквизит/iu.test(m.content||'')){
     const {payees}=await bank('payees');
     if(!groundedRecipient(body.message,payees,target))return send(200,{message:clarify});
     return send(200,{message:'Уточните сумму, валюту и счёт списания для выбранного получателя.'});
   }
   if(!m.content?.trim())return send(200,{message:'Уточните, что нужно сделать: показать баланс, получателей или подготовить перевод?'});
   if(m.content.trim().endsWith('?')){
     if(financialRead){
       // Archive only field labels from the final question, never the financial tool output.
       const question=m.content.trim().split(/[.!?\n]/u).map(part=>part.trim()).filter(Boolean).at(-1)||'';
       const fields=[[/получател|кому/iu,'получателя'],[/сумм|сколько/iu,'сумму'],[/валют/iu,'валюту'],[/сч[её]т.*списа|с какого сч[её]та/iu,'счёт списания']];
       const requested=fields.filter(([match])=>match.test(question)).map(([,label])=>label);
       if(requested.length)archiveQuestion='Уточните '+requested.join(', ')+'.';
     }
     const options=await retainAmountChoice();
     if(options && !showsChoices(m.content.trim(),options))return send(200,{message:choiceQuestion(options)});
   }
   return send(200,{message:m.content.slice(0,2400)});
 }
 check(m.tool_calls.length<=3);messages.push(m);
 const calls=m.tool_calls.map(call=>{
   const name=call.function.name,args=JSON.parse(call.function.arguments);
   validate(name,args);
   return {name,args,id:call.id};
 });
 if(typed && calls.some(c=>c.name==='propose')){
   const args=calls[0].args;
   if(calls.length!==1 || ['accountId','payeeId','currency'].some(k=>typed.args[k]!==args[k])){await clarifyTerms(calls,clarify);continue modelLoop;}
   if(args.amountMinor!==typed.args.amountMinor){
     if(requestCorrection(calls,round))continue;
     return send(200,{message:amountQuestion});
   }
   if(typed.transaction){
     const latest=await readSelected(args.accountId,refUpdate.id);
     if(!latest || latest.payee.id!==args.payeeId || latest.tx.currency!==args.currency || latest.account.balanceMinor<args.amountMinor)
       return send(200,{message:'Операция недоступна или на счёте недостаточно средств. Черновик не подготовлен.'});
   }
   return send(200,{message:'Проверьте условия перевода.',...await review(args,typed.account,typed.payee,typed.key,0)});
 }
 if(calls.some(c=>c.name==='propose')){
   if(calls.some(c=>c.name!=='propose')){await clarifyTerms(calls,'Уточните получателей и суммы переводов.');continue modelLoop;}
   const {payees}=await bank('payees');
   const {accounts}=await bank('accounts');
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
     if(requestCorrection(calls,round))continue;
     return send(200,{message:amountQuestion});
   }
   const requestId=body.requestId||randomUUID();
   const drafts=[];
   for(const [i,{args}] of calls.entries()){
     try{
       drafts.push(await review(args,accounts.find(a=>a.id===args.accountId),recipients[i],requestId,i));
     }catch{
       return send(200,{drafts,message:'Не удалось проверить черновик №'+(i+1)+'. Подготовка остановлена. Проверено: '+drafts.length+' из '+calls.length+'. Деньги не списаны.'});
     }
   }
   if(drafts.length===1)return send(200,{message:'Проверьте условия перевода.',...drafts[0]});
   return send(200,{message:'Проверьте и подтвердите каждый перевод отдельно.',drafts});
 }
 for(const {name,args,id:callId} of calls){
 if(['accounts','transactions','status'].includes(name))financialRead=true;
 const result=await bank(name==='status'?'drafts/'+args.draftId:name==='transactions' && args.accountId?'transactions?accountId='+encodeURIComponent(args.accountId):name);
 if(!typed && calls.length===1 && name==='accounts' && wantsAccounts){
   const accounts=result.accounts;
   return send(200,{accounts,message:accounts.map(a=>a.name+' · '+new Intl.NumberFormat('ru-RU',{style:'currency',currency:a.currency}).format(a.balanceMinor/100)+(a.status==='closed'?' (закрыт)':'')).join('\n')});
 }
 if(!typed && calls.length===1 && name==='payees' && wantsList){
   return showPayees(result);
 }
 const content=JSON.stringify(name==='transactions'?transactionPage(result.transactions):result);
 check(Buffer.byteLength(content)<=4000);
 messages.push({role:'tool',tool_call_id:callId,content})}}
 return send(200,{message:questionFallback||'Уточните запрос, чтобы продолжить.'});
 }catch(error){if(error instanceof MemoryUnavailable)return send(503,{code:'memory_unavailable',error:'Память диалога недоступна. Повторите поручение позже.'});
 if(error instanceof MemoryChanged)return send(409,{code:'memory_changed',error:'Поступил другой ответ. Повторите уточнение.'});
 if(error.editCode==='draft_unavailable')return send(409,{code:error.editCode,error:'Эта версия уже закрыта, изменена или истекла.'});
 if(error.editCode==='edit_invalid')return send(422,{code:error.editCode,error:'Банк не принял изменения. Проверьте условия.'});
 if(error instanceof InsufficientFunds)return send(409,{code:'insufficient_funds',error:'Недостаточно средств. Укажите меньшую сумму в новом черновике.'});return send(400,{error:'Не удалось выполнить запрос. Проверьте доступность сервиса и повторите попытку.'})}}
}
export default makeHandler();
