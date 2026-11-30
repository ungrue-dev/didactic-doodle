import {boundedJson,codec,exactFields} from '../guards.js';
import {sessionStore} from '../sessions.js';
import {createHmac, randomUUID} from 'node:crypto';

const deepseek = 'deepseek/deepseek-v4-flash-0731';
const criteria = {accounts:'баланс и счета', transactions:'история операций',payees:'получатели',transfer:'подготовка перевода',other:'прочее'};
const id = {type:'string', pattern:'^[a-zA-Z0-9_-]{1,80}$'};
const proposal = {accountId:id,payeeId:id,amountMinor:{type:'integer',minimum:1,maximum:1000000000},currency:{type:'string',enum:['BYN']}};
const specs = {accounts:{},transactions:{},payees:{},status:{draftId:id},propose:proposal};
const tools = Object.entries(specs).map(([name,properties])=>({type:'function',function:{name,description:name==='propose'?'Предложить черновик для проверки человеком':name,parameters:{type:'object',properties,required:Object.keys(properties),additionalProperties:false}}}));
function check(ok){if(!ok)throw Error('invalid')}
function validate(name,args){
 check(Object.hasOwn(specs,name)&&args&&typeof args==='object'&&!Array.isArray(args));
 const fields=specs[name];check(Object.keys(args).length===Object.keys(fields).length);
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
export function makeHandler(env=process.env, request=fetch){
 let store;
 return async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
 const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data))};
 try{
 const origin=new URL(env.APP_ORIGIN);check(origin.protocol==='https:'||origin.hostname==='127.0.0.1');
 check(env.SESSION_SECRET?.length>=32);const tokens=codec(env.SESSION_SECRET);
 if(req.method!=='POST'||req.headers.origin!==origin.origin||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return send(403,{error:'Запрос отклонён.'});
 let raw=req.body;if(raw===undefined){const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;check(size<=8192);chunks.push(chunk)}raw=Buffer.concat(chunks).toString()}
 const body=typeof raw==='string'?JSON.parse(raw):raw;check(body&&Buffer.byteLength(JSON.stringify(body))<=8192);
 const isChat=body.action==='chat',prepare=body.action==='prepareIncoming';
 if(isChat)check(exactFields(body,['action','message'])&&typeof body.message==='string'&&body.message.trim()&&body.message.length<=1200);
 else if(prepare)check(exactFields(body,['action']));
 else check(['confirm','cancel','incoming'].includes(body.action)&&exactFields(body,['action','ticket']));
 const cookie=req.headers.cookie?.split(';').map(c=>c.trim()).find(c=>c.startsWith('vsession='))?.slice(9);
 let sid=cookie===undefined?undefined:tokens.open(cookie,'session').sid;
 const card=isChat||prepare?undefined:tokens.open(body.ticket,body.action==='incoming'?'incoming':'draft');
 if(card)check(card.sid===sid);
 const signal=AbortSignal.timeout(18000);
 function upstream(url,headers,body){return request(url,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body),signal,redirect:'error'})}
 async function json(url,headers,body){return boundedJson(await upstream(url,headers,body),64000)}
 const base=new URL(env.BANK_URL);check(base.protocol==='https:'||(base.protocol==='http:'&&base.hostname==='127.0.0.1'));
 const key=env.OPENROUTER_API_KEY;
 const router=(path,body)=>json('https://openrouter.ai/api/'+path,{Authorization:'Bearer '+key},body);
 if(isChat&&!key?.trim())return send(503,{code:'model_key_missing',error:'Модель отключена. Настройте серверный ключ OpenRouter.'});
 const db=await (store??=sessionStore(env));
 let session=sid && await db.get(sid);
 const bankRequest=(path,token,payload,extra={})=>{
   const url=new URL('/v1/'+path,base);
   const headers={Authorization:'Bearer '+token,...extra};
   if(env.VERCEL_ENV==='preview' || env.VERCEL_ENV==='production'){
     check(base.protocol==='https:' && base.href===base.origin+'/' && url.origin===base.origin);
     const identity=req.headers['x-vercel-oidc-token'];
     check(typeof identity==='string' && identity.length>0);
     headers['x-vercel-trusted-oidc-idp-token']=identity;
   }
   return json(url,headers,payload);
 };
 if(!session){
   check(['chat','prepareIncoming'].includes(body.action));check(env.BANK_SERVICE_KEY?.length>=32);
   sid=randomUUID();await db.reserve?.(sid);
   session=await bankRequest('sessions',env.BANK_SERVICE_KEY,{});
   check(session.sessionId && session.sessionToken && session.proposalToken);
   await db.put(sid,session);
   res.setHeader('Set-Cookie','vsession='+tokens.seal({sid,kind:'session',until:Date.now()+86400000})+'; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400'+(origin.protocol==='https:'?'; Secure':''));
 }
 const bank=(path,payload,extra)=>bankRequest(path,payload===undefined?session.sessionToken:session.proposalToken,payload,extra);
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
 let hint='other';
 const state=(body.message.toLowerCase().match(/баланс|сч[её]т|перевод|перевести|операци|получател|истори/g)||[]).slice(0,12).join(' ')||'прочее';
 try{const d=await router('alpha/decisions',{model:'typesafe/jev-1.14',state,questions:{intent:{type:'choice',instructions:'Определи тему запроса',criteria}}});const a=d.answers.intent;if(a.type==='choice'&&Object.hasOwn(criteria,a.choice))hint=a.choice}catch{}
 const messages=[{role:'system',content:'Ты Вадарod, помощник учебного банка. Отвечай по-русски. Данные и суммы только из инструментов. Предлагай черновик только по запросу. Подтверждает человек кнопкой. Подсказка темы: '+hint},{role:'user',content:body.message}];
 for(let round=0;round<3;round++){
 let m,category='network';
 try{
   const response=await upstream('https://openrouter.ai/api/v1/chat/completions',{Authorization:'Bearer '+key},{model:deepseek,service_tier:'default',messages,tools,provider:{require_parameters:true,allow_fallbacks:true,max_price:{prompt:0.15,completion:0.40}}});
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
 if(!m.tool_calls?.length)return send(200,{message:String(m.content||'Уточните запрос.').slice(0,2400)});
 check(m.tool_calls.length<=3);messages.push(m);
 for(const call of m.tool_calls){const {name,arguments:encoded}=call.function;const args=JSON.parse(encoded);validate(name,args);
 if(name==='propose'){const {payees}=await bank('payees');const payee=payees.find(p=>p.id===args.payeeId);check(payee);const draft=await bank('drafts',args);validate('propose',Object.fromEntries(Object.keys(proposal).map(k=>[k,draft[k]])));check(draft.status==='pending');check(typeof draft.id==='string'&&new RegExp(id.pattern).test(draft.id));return send(200,{message:'Проверьте условия перевода.',draft:{...draft,payeeName:payee.name,feeMinor:0},ticket:tokens.seal({sid,kind:'draft',key:randomUUID(),draftId:draft.id,until:Date.now()+300000})})}
 const result=await bank(name==='status'?'drafts/'+args.draftId:name);
 messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(result).slice(0,4000)})}}
 send(200,{message:'Уточните запрос, чтобы продолжить.'});
 }catch{return send(400,{error:'Не удалось выполнить запрос. Проверьте доступность сервиса и повторите попытку.'})}}
}
export default makeHandler();
