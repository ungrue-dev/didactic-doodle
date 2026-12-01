import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import test from 'node:test';
import {makeHandler} from '../apps/bot/api/chat.js';
import {app} from '../apps/bot/server.js';
import {fixtureModel} from './model-fixture.mjs';
import {start} from './loopback.mjs';

function client(url){
  const cookies=new Map();
  return async(body,expected=200)=>{
    const response=await fetch(url+'/api/chat',{method:'POST',headers:{origin:url,'content-type':'application/json',cookie:[...cookies.values()].join('; ')},body:JSON.stringify(body)});
    for(const line of response.headers.getSetCookie()){
      const cookie=line.split(';',1)[0];cookies.set(cookie.split('=',1)[0],cookie);
    }
    const data=await response.json();
    assert.equal(response.status,expected,`${body.action}: ${data.code||data.error||response.status}`);
    return data;
  };
}

async function allChats(post){
  const ids=[];
  let cursor;
  do {
    const page=await post({action:'listChats',...(cursor===undefined?{}:{cursor})});
    ids.push(...page.chats.map(chat=>chat.id));cursor=page.nextCursor;
  } while(cursor!==undefined);
  return ids;
}

test('Concurrent empty chats stay private until first use and scope retries and action logs to their owner',async t=>{
  const demo=await start(0,{model:fixtureModel,seed:()=>42});t.after(demo.close);
  const people=await Promise.all([0,1].map(async()=>{
    const post=client(demo.url),ids=[(await post({action:'newChat'})).chat.id];
    await post({action:'getOverview'});
    return {post,ids};
  }));
  for(let wave=0;wave<4;wave++){
    await Promise.all(people.map(async({post,ids})=>{
      const rows=await Promise.all(Array.from({length:6},()=>post({action:'newChat'})));
      ids.push(...rows.map(row=>row.chat.id));
    }));
  }
  assert.equal(new Set(people.flatMap(p=>p.ids)).size,50);
  const requestId=randomUUID();
  await Promise.all(people.map(async({post,ids},n)=>{
    assert.deepEqual(await allChats(post),[]);
    assert.deepEqual((await post({action:'getChat',chatId:ids.at(-1)})).messages,[]);
    const message=n?'Показать баланс':'баланс';
    const request={action:'chat',chatId:ids[0],message,requestId};
    const responses=await Promise.all(Array.from({length:3},()=>post(request)));
    for(const response of responses)assert.deepEqual(response.actionLog,['accounts_read']);
    const archive=await post({action:'openArchive',chatId:ids[0]});
    assert.equal(archive.messages.length,2);
    assert.equal(archive.messages[0].text,message);
    assert.deepEqual(archive.messages[1].actionLog,['accounts_read']);
    assert.equal(archive.chat.title,message);
    assert.deepEqual(await allChats(post),[ids[0]]);
    assert.deepEqual(archive.chats.map(chat=>chat.id),[ids[0]]);
    const other=people[1-n].ids[0];
    for(const action of ['getChat','openArchive'])assert.equal((await post({action,chatId:other},404)).error,'Чат не найден.');
    assert.equal((await post({...request,chatId:other},404)).error,'Чат не найден.');
  }));
  const anonymous=client(demo.url);
  assert.deepEqual(await anonymous({action:'openArchive'}),{chats:[]});
  await anonymous({action:'getChat',chatId:people[0].ids[0]},404);
});

test('A full 100-turn archive preserves all four pages and rejects an additional turn before running the provider',async t=>{
  let calls=0;
  const model=(url,options)=>{
    if(new URL(url).pathname.endsWith('/chat/completions')){
      calls++;return Response.json({choices:[{message:{content:'Записано.'}}]});
    }
    return fixtureModel(url,options);
  };
  const demo=await start(0,{model});t.after(demo.close);
  const post=client(demo.url),chatId=(await post({action:'newChat'})).chat.id;
  await post({action:'getOverview'});
  const messages=Array.from({length:100},(_,i)=>'Тема разговора № '+(i+1));
  for(let i=0;i<messages.length;i+=5){
    const results=await Promise.all(messages.slice(i,i+5).map(message=>post({action:'chat',chatId,message,requestId:randomUUID()})));
    assert(results.every(result=>result.source==='model' && result.historySaved!==false));
  }
  const before=calls;
  const limit=await post({action:'chat',chatId,message:'Новый вопрос',requestId:randomUUID()},409);
  assert.equal(limit.code,'archive_limit');assert.equal(limit.source,'system');assert.equal(calls,before);
  let cursor,all=[];
  do {
    const page=await post({action:'getChat',chatId,...(cursor===undefined?{}:{cursor})});
    assert.equal(page.messages.length,50);all=[...page.messages,...all];cursor=page.nextCursor;
  }while(cursor!==undefined);
  assert.deepEqual(new Set(all.filter(m=>m.role==='user').map(m=>m.text)),new Set(messages));
  assert.deepEqual((await post({action:'openArchive',chatId})).messages,all);
  const current=await post({action:'openArchive',chatId,includeIndex:false});
  assert.equal(current.chat.id,chatId);assert.deepEqual(current.messages,all);
  assert.equal(Object.hasOwn(current,'chats'),false);assert.equal(Object.hasOwn(current,'nextCursor'),false);
  assert((await post({action:'newChat'})).chat.id!==chatId);
});

async function configuredServer(t,overrides){
  const env={APP_ORIGIN:'',VERCEL:'1',VERCEL_ENV:'production',SESSION_SECRET:'s'.repeat(32),BANK_URL:'https://synthetic-bank.invalid',...overrides};
  const calls=[];
  const server=app(makeHandler(env,async(url)=>{calls.push(url);throw Error('Unexpected external call');}));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  env.APP_ORIGIN='http://127.0.0.1:'+server.address().port;
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return {post:client(env.APP_ORIGIN),calls};
}

for(const [name,env,body,code] of [
  ['session signature',{SESSION_SECRET:undefined},{action:'newChat'},'session_key_missing'],
  ['OpenRouter',{}, {action:'chat',message:'Переведи 50 BYN'},'model_key_missing'],
  ['private session storage',{SESSION_DB:':memory:',BANK_SERVICE_KEY:'b'.repeat(32)},{action:'getOverview'},'session_store_unavailable'],
  ['bank service credential',{}, {action:'getOverview'},'bank_key_missing'],
  ['archive storage',{}, {action:'newChat'},'memory_unavailable'],
]){
  test(`Hosted configuration fails explicitly without ${name} and makes no external call`,async t=>{
    const {post,calls}=await configuredServer(t,env),data=await post(body,503);
    assert.equal(data.code,code);assert.equal(data.source,'system');assert(data.error);assert.equal(data.message,undefined);assert.deepEqual(calls,[]);
  });
}
