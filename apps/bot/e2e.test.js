import {once} from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {app} from './server.js';
import {makeHandler} from './api/chat.js';
const listen=async s=>{await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port};
test('separate HTTP services, scoped sessions, human approvals and replay',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'vadarod-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const serviceKey='fixture-service-key-'.repeat(2),approvalKey='fixture-approval-key-'.repeat(2);
 const ledger=bank({filename:join(dir,'ledger.sqlite'),serviceKey,approvalKey,seed:()=>42});
 const origin=await listen(ledger);t.after(()=>ledger.close());
 const env={BANK_URL:origin,BANK_SERVICE_KEY:serviceKey,BANK_APPROVAL_KEY:approvalKey,OPENROUTER_API_KEY:'fixture',SESSION_SECRET:'s'.repeat(32),SESSION_DB:join(dir,'sessions.sqlite')};
 const fake=async(url,o)=>{
   if(new URL(url).origin===origin)return fetch(url,o);
   assert.equal(new URL(url).origin,'https://openrouter.ai');
   assert.notEqual(new URL(url).pathname,'/api/v1/key');
   const body=JSON.parse(o.body);
   if(url.endsWith('/decisions')){assert(!body.state.includes('7500'));return Response.json({answers:{intent:{type:'choice',choice:'transfer'}}})}
   assert.equal(body.service_tier,'default');
   assert.equal(body.model,'deepseek/deepseek-v4-flash-0731');
   assert.deepEqual(body.provider,{require_parameters:true,allow_fallbacks:true,max_price:{prompt:0.15,completion:0.40}});
   assert.equal(Object.hasOwn(body,'max_tokens'),false);
   assert.deepEqual(body.tools.map(x=>x.function.name),['accounts','transactions','payees','status','propose']);
   const last=body.messages.at(-1);
   const message=last.role==='tool'?{content:last.content}:{tool_calls:[{id:'call1',type:'function',function:last.content==='баланс'?{name:'accounts',arguments:'{}'}:{name:'propose',arguments:JSON.stringify({accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:7500})}}]};
   return Response.json({choices:[{message}]});
 };
 const chat=app(makeHandler(env,fake));env.APP_ORIGIN=await listen(chat);t.after(()=>chat.close());
 const post=(body,cookie='',origin=env.APP_ORIGIN)=>fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',cookie},body:JSON.stringify(body)});
 const balance=async cookie=>JSON.parse((await (await post({action:'chat',message:'баланс'},cookie)).json()).message).accounts[0].balanceMinor;
 const start=async()=>{const r=await post({action:'chat',message:'баланс'});assert.equal(r.status,200);return {cookie:r.headers.get('set-cookie').split(';')[0],initial:JSON.parse((await r.json()).message).accounts[0].balanceMinor}};
 assert.match(await (await fetch(env.APP_ORIGIN)).text(),/Чем помочь/);
 const a=await start(),b=await start();
 const draft=async()=>{const r=await post({action:'chat',message:'Перевод 7500'},a.cookie);assert.equal(r.status,200);return r.json()};
 const review=await draft();assert.equal(review.draft.status,'pending');assert.equal(review.draft.currency,'BYN');assert(review.draft.payeeName);
 assert.equal(await balance(a.cookie),a.initial);
 const confirm={action:'confirm',ticket:review.ticket};
 assert.equal((await post(confirm,b.cookie)).status,400);
 assert.equal((await post(confirm,a.cookie,'https://invalid.example')).status,403);
 const first=await (await post(confirm,a.cookie)).json();assert.equal(first.receipt.transaction.amountMinor,7500);
 assert.deepEqual(await (await post(confirm,a.cookie)).json(),first);
 assert.equal(await balance(a.cookie),a.initial-7500);assert.equal(await balance(b.cookie),b.initial);
 const second=await draft();const cancelled=await (await post({action:'cancel',ticket:second.ticket},a.cookie)).json();assert.equal(cancelled.receipt.status,'cancelled');
 assert.equal((await post({...confirm,ticket:second.ticket},a.cookie)).status,400);
 const prep=await (await post({action:'prepareIncoming'},a.cookie)).json();
 const incoming={action:'incoming',ticket:prep.ticket};const credit=await (await post(incoming,a.cookie)).json();
 assert.deepEqual(await (await post(incoming,a.cookie)).json(),credit);
 assert.equal(await balance(a.cookie),a.initial-7500+credit.receipt.amountMinor);
});

import {boundedJson,codec} from './guards.js';
import {randomUUID} from 'node:crypto';
import {readFile,access} from 'node:fs/promises';
test('signed credentials enforce their own field list and purpose',()=>{
 const tokens=codec('test-only'),sid=randomUUID(),until=Date.now()+60000;
 for(const record of [{kind:'session',sid,until},{kind:'incoming',sid,until,key:randomUUID()},{kind:'draft',sid,until,key:randomUUID(),draftId:randomUUID()}]){
   const token=tokens.seal(record);
   assert.deepEqual(tokens.open(token,record.kind),record);
   for(const purpose of ['session','incoming','draft'].filter(p=>p!==record.kind))assert.throws(()=>tokens.open(token,purpose));
   assert.throws(()=>tokens.seal({...record,extra:true}));
   assert.throws(()=>tokens.seal({...record,sid:[sid]}));
 }
});
test('upstream parser stops and cancels at byte limit',async()=>{
 let cancelled=false;
 const stream=new ReadableStream({pull(c){c.enqueue(new Uint8Array(20))},cancel(){cancelled=true}});
 await assert.rejects(boundedJson(new Response(stream),30));assert(cancelled);
 assert.deepEqual(await boundedJson(Response.json({ok:true}),11),{ok:true});
});
test('ineligible requests leave private storage unopened and CSP matches hosted configuration',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'vadarod-guards-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 let calls=0;const env={SESSION_DB:join(dir,'sessions.sqlite'),SESSION_SECRET:'s'.repeat(32),BANK_URL:'http://127.0.0.1:1'};
 const chat=app(makeHandler(env,async()=>{calls++;throw Error()}));
 env.APP_ORIGIN=await listen(chat);t.after(()=>chat.close());
 const post=body=>fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await post({action:'chat',message:' '})).status,400);
 const missing=await post({action:'chat',message:'баланс'});assert.equal(missing.status,503);assert.equal((await missing.json()).code,'model_key_missing');
 await assert.rejects(access(env.SESSION_DB),{code:'ENOENT'});assert.equal(calls,0);
 const page=await fetch(env.APP_ORIGIN);
 const {headers}=JSON.parse(await readFile(new URL('./vercel.json',import.meta.url),'utf8'));
 const policy=page.headers.get('content-security-policy');assert.equal(policy,headers[0].headers[0].value);
 assert.match(policy,/frame-ancestors 'none'/);assert.match(policy,/script-src 'self'/);assert(!policy.includes('unsafe-inline'));
});

for(const mode of ['preview','production']) test(`${mode} chat sends workload identity only to the configured bank`, async t=>{
  const env={VERCEL_ENV:mode,BANK_URL:'https://bank.example',SESSION_DB:':memory:',SESSION_SECRET:'s'.repeat(40),BANK_SERVICE_KEY:'b'.repeat(40),OPENROUTER_API_KEY:'fixture'};
  let bankCalls=0,modelCalls=0,failureMode=null;
  const request=async(url,options)=>{
    assert.equal(options.redirect,'error');
    if(new URL(url).origin===env.BANK_URL){
      assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'],'fixture-workload');
      assert.equal(options.headers.Authorization,'Bearer '+env.BANK_SERVICE_KEY);
      bankCalls++;
      return Response.json({sessionId:'fixture',sessionToken:'read',proposalToken:'propose'});
    }
    assert.equal(new URL(url).origin,'https://openrouter.ai');
    assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'],undefined);
    modelCalls++;
    assert.notEqual(new URL(url).pathname,'/api/v1/key');
    if(String(url).endsWith('/decisions'))return Response.json({answers:{intent:{type:'choice',choice:'other'}}});
    if(failureMode==='network')throw new TypeError('private-provider-detail');
    if(failureMode==='timeout')throw new DOMException('private-provider-detail','TimeoutError');
    if(failureMode!==null)return Response.json({error:'private-provider-detail'},{status:failureMode,headers:{'Retry-After':'45'}});
    return Response.json({choices:[{message:{content:'Готово'}}]});
  };
  const server=app(makeHandler(env,request));server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>server.close());env.APP_ORIGIN='http://127.0.0.1:'+server.address().port;
  const post=token=>fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{Origin:env.APP_ORIGIN,'Content-Type':'application/json',...(token?{'x-vercel-oidc-token':token}:{})},body:JSON.stringify({action:'chat',message:'Привет'})});
  assert.equal((await post()).status,400);assert.equal(bankCalls,0);
  const ok=await post('fixture-workload');assert.equal(ok.status,200);assert.equal((await ok.json()).message,'Готово');
  assert.equal(bankCalls,1);assert.equal(modelCalls,2);
  env.BANK_URL='http://127.0.0.1';assert.equal((await post('fixture-workload')).status,400);assert.equal(bankCalls,1);
  env.BANK_URL='https://bank.example';
  for(const [mode,category] of [[401,'auth'],[403,'auth'],[402,'credits'],[404,'route'],[429,'rate'],[503,'upstream'],[400,'rejected'],['network','network'],['timeout','timeout'],[200,'malformed']]){
    failureMode=mode;
    const before=modelCalls;
    const rejected=await post('fixture-workload');assert.equal(rejected.status,503);
    const failure=await rejected.json();assert.equal(failure.code,'model_'+category);
    if(mode===429){assert.equal(modelCalls-before,2);assert.match(failure.error,/45 сек/)}
    assert.deepEqual(Object.keys(failure).sort(),['code','error']);assert(!JSON.stringify(failure).includes('private-provider-detail'));
  }
});
