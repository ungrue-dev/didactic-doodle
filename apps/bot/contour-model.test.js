import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {previewCompletion} from './contour-completion.js';
import {classifyIntent} from './jev-intent.js';
import {makeHandler} from './api/chat.js';
import {app} from './server.js';

const env = {VERCEL_ENV: 'preview', CONTOUR_MODEL_ORIGIN: 'https://inference.invalid',
  CONTOUR_MODEL_ID: 'test-model', CONTOUR_MODEL_TOKEN: 'synthetic-only'};
const body = {messages: [{role: 'user', content: 'Покажи счета'}], tools: [], tool_choice: 'auto'};

test('uses the configured model and fixed destination, excluding public provider options', async () => {
  let calls = 0;
  const controller = new AbortController();
  const complete = previewCompletion(env, async (url, options) => {
    calls++;
    assert.equal(url.href, 'https://inference.invalid/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-only');
    assert.equal(options.signal,controller.signal);
    const payload=JSON.parse(options.body);
    assert.equal(payload.model,'test-model');
    assert.ok(payload.messages.some(message=>message.role==='user'));
    assert.equal(payload.provider,undefined);
    assert.equal(payload.endpoint,undefined);
    return Response.json({choices:[{message:{role:'assistant',content:'Готово'}}]},{
      status:201,statusText:'Created',headers:{'Content-Encoding':'gzip','Content-Length':'12','X-Request-Id':'fixture'},
    });
  });
  const reply = await complete({...body, model: 'ignored', endpoint: 'https://other.invalid',
    provider: {allow_fallbacks: true}},controller.signal);
  assert.ok(reply instanceof Response);
  assert.equal(reply.status,201);
  assert.equal(reply.statusText,'Created');
  assert.equal(reply.headers.get('content-length'),null);
  assert.equal(reply.headers.get('content-encoding'),null);
  assert.equal(reply.headers.get('x-request-id'),'fixture');
  assert.equal((await reply.json()).choices[0].message.content,'Готово');
  assert.equal(calls, 1);
});

test('declines an aborted request and rejects unusable or unrequested completion data', async () => {
  const cancelled=AbortSignal.abort();
  const never=previewCompletion(env,()=>assert.fail('gateway contacted after cancellation'));
  await assert.rejects(never(body,cancelled),{name:'AbortError'});
  for(const makeResponse of [
    ()=>new Response('broken JSON'),
    ()=>new Response('x'.repeat(64001)),
    ()=>Response.json({choices:[{message:{role:'assistant',tool_calls:[{id:'unknown',type:'function',
      function:{name:'propose',arguments:'{}'}}]}}]}),
  ]){
    let calls=0;
    const complete=previewCompletion(env,async()=>{calls++;return makeResponse()});
    await assert.rejects(complete({...body,tool_choice:'none'}));
    assert.equal(calls,1);
  }
});

test('preserves provider rate-limit status and backoff without sending another request', async () => {
  let calls=0;
  const complete=previewCompletion(env,async()=>{calls++;return new Response(null,{status:429,headers:{'Retry-After':'3'}})});
  const reply=await complete(body);
  assert.equal(reply.status,429);
  assert.equal(reply.headers.get('retry-after'),'3');
  assert.equal(calls,1);
});

test('an abbreviated reference can be corrected once before a tool call or narration reaches the consumer',async()=>{
  const tests=[{truncateTwice:false,toolCall:false},{truncateTwice:true,toolCall:false},{truncateTwice:false,toolCall:true}];
  for(const {truncateTwice,toolCall} of tests){
    const privateValue=toolCall?'private-draft-id':'ВнутренняяОрганизация';
    const messages=[{role:'system',content:JSON.stringify({selectedPayee:{id:privateValue}})}];
    const payloads=[];
    const complete=previewCompletion(env,async(url,options)=>{
      assert.equal(url.origin,env.CONTOUR_MODEL_ORIGIN);
      assert.ok(!options.body.includes(privateValue));
      const payload=JSON.parse(options.body);
      const facts=JSON.parse(payload.messages.at(-1).content);
      payloads.push(payload);
      const masked=facts.selectedPayee.id;
      const reference=payloads.length===1 || truncateTwice?'[REF…_5]':masked;
      const message=toolCall?{role:'assistant',tool_calls:[{type:'function',id:'status-call',function:{
        name:'status',arguments:JSON.stringify({draftId:reference})
      }}]}:{role:'assistant',content:'Плательщик '+reference};
      return Response.json({choices:[{message}]});
    });
    const invocation=complete({messages,...(toolCall?{tools:[{type:'function',function:{name:'status',parameters:{
      type:'object',properties:{draftId:{type:'string'}},required:['draftId']
    }}}],tool_choice:{type:'function',function:{name:'status'}}}:{tool_choice:'none'})});
    if(truncateTwice)await assert.rejects(invocation,{code:'contour_model_reply_invalid'});
    else{
      const reply=(await (await invocation).json()).choices[0].message;
      if(toolCall)assert.deepEqual(JSON.parse(reply.tool_calls[0].function.arguments),{draftId:privateValue});
      else assert.equal(reply.content,'Плательщик '+privateValue);
    }
    assert.equal(payloads.length,2);
    assert.deepEqual(payloads[1].messages.slice(1),payloads[0].messages);
    assert.deepEqual(payloads[1].tools,payloads[0].tools);
  }
});

test('rejects invalid environment, credentials, or origin before network access', () => {
  let calls = 0;
  for (const change of [{VERCEL_ENV: 'production'}, {VERCEL_ENV: 'development'}, {CONTOUR_MODEL_ID: ''},
    {CONTOUR_MODEL_TOKEN: ''}, {CONTOUR_MODEL_ORIGIN: 'http://inference.invalid'},
    {CONTOUR_MODEL_ORIGIN: 'https://inference.invalid/path'}, {CONTOUR_MODEL_ORIGIN: 'https://x.openrouter.ai'},
    {CONTOUR_MODEL_ORIGIN: 'https://account:password@inference.invalid'}]) {
    assert.throws(() => previewCompletion({...env, ...change}, () => { calls++; }));
  }
  assert.equal(calls, 0);
});

test('the OpenRouter Preview path masks data for both allowed key names and never takes over a partial private configuration',async()=>{
  const base={VERCEL_ENV:'preview',CONTOUR_ENABLED:'true'};
  const secret='ФикстураНевидимоеИмя';
  for(const keyName of ['OPENROUTER_API_KEY','OPEN_ROUTER_API_KEY']){
    const complete=previewCompletion({...base,[keyName]:'preview-key',OPENROUTER_MODEL:'demo/selected'},async(url,options)=>{
      assert.equal(new URL(url).href,'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(options.headers.Authorization,'Bearer preview-key');
      assert.equal(options.redirect,'error');
      assert.ok(!options.body.includes(secret));
      const payload=JSON.parse(options.body);
      assert.equal(payload.model,'demo/selected');
      assert.equal(payload.reasoning.effort,'low');
      assert.equal(payload.provider.require_parameters,true);
      const masked=payload.messages.find(message=>message.role==='user').content;
      return Response.json({choices:[{message:{role:'assistant',content:masked}}]});
    });
    const response=await complete({messages:[{role:'user',content:secret}],tool_choice:'none'});
    assert.equal((await response.json()).choices[0].message.content,secret);
  }
  for(const incomplete of [{CONTOUR_MODEL_ID:'missing-origin'},{CONTOUR_MODEL_TOKEN:''},{CONTOUR_MODEL_ORIGIN:'https://private.invalid'}]){
    assert.throws(()=>previewCompletion({...base,OPENROUTER_API_KEY:'present',...incomplete},()=>assert.fail('unexpected request')));
  }
});

test('propagates gateway failure without another request', async () => {
  let calls = 0;
  const complete = previewCompletion(env, async () => {
    calls++;
    throw new Error('Gateway unavailable');
  });
  await assert.rejects(complete(body), /Gateway unavailable/);
  assert.equal(calls, 1);
});

test('protected classifier skips the public service even when explicitly enabled and given a key', async () => {
  let calls = 0;
  const result = await classifyIntent({env:{VERCEL_ENV:'preview', VERCEL_GIT_COMMIT_REF:'preview/protected-contour',
    JEV_ENABLED:'true'}, key:'inherited-public-key', message:'Счета', request:() => { calls++; }});
  assert.equal(result.status, 'skipped');
  assert.equal(calls, 0);
});

for(const provider of ['private','OpenRouter'])
test('preview chat runs an account tool and sends masked evidence only to the configured '+provider+' endpoint', async t => {
  const config = {...env, CONTOUR_ENABLED:'true', CONTOUR_APP_ORIGIN:'https://chat-preview.invalid',
    CONTOUR_BANK_URL:'https://bank-preview.invalid', CONTOUR_REDIS_URL:'https://redis-preview.invalid',
    CONTOUR_REDIS_TOKEN:'redis-fixture', CONTOUR_BANK_SERVICE_KEY:'s'.repeat(40),
    CONTOUR_BANK_APPROVAL_KEY:'a'.repeat(40), CONTOUR_SESSION_SECRET:'c'.repeat(40),
    JEV_ENABLED:'true', OPENROUTER_API_KEY:'public-fixture'};
  const isPrivate=provider==='private';
  const redisOrigin=config.CONTOUR_REDIS_URL;
  if(!isPrivate){
    delete config.CONTOUR_MODEL_ORIGIN;
    delete config.CONTOUR_MODEL_ID;
    delete config.CONTOUR_MODEL_TOKEN;
    delete config.OPENROUTER_API_KEY;
    config.OPEN_ROUTER_API_KEY='preview-fixture';
    config.KV_REST_API_URL=redisOrigin;
    config.KV_REST_API_TOKEN=config.CONTOUR_REDIS_TOKEN;
    delete config.CONTOUR_REDIS_TOKEN;
    delete config.CONTOUR_REDIS_URL;
  }
  const modelOrigin=isPrivate?env.CONTOUR_MODEL_ORIGIN:'https://openrouter.ai';
  const fetchLocal = globalThis.fetch;
  const calls = [];
  const marker='КонтрагентРежимПревью';
  let outage = false;
  const request = async (target, options) => {
    const url = new URL(target);
    calls.push(url.href);
    if (url.origin === redisOrigin) {
      const [op] = JSON.parse(options.body);
      if (op === 'SET') return Response.json({result:'OK'});
      if (op === 'GET') return Response.json({result:null});
      if (op === 'EVAL') return Response.json({result:1});
      throw new Error('Unexpected Redis operation');
    }
    if (url.origin === config.CONTOUR_BANK_URL) {
      assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'], 'preview-workload');
      if (url.pathname === '/v1/sessions') {
        return Response.json({sessionId:'fixture', sessionToken:'test-read', proposalToken:'test-propose'});
      }
      assert.equal(url.pathname, '/v1/accounts');
      return Response.json({accounts:[{id:'main', name:'Синтетический счёт', status:'open', currency:'BYN', balanceMinor:12345}]});
    }
    if(!isPrivate && url.href==='https://openrouter.ai/api/alpha/decisions'){
      assert.equal(options.headers.Authorization,'Bearer preview-fixture');
      const state=JSON.parse(options.body).state;
      assert.ok(state.message);
      assert.ok(!state.message.includes(marker));
      return Response.json({answers:{intent:{type:'choice',choice:'accounts'}}});
    }
    assert.equal(url.href,modelOrigin+(isPrivate?'/v1/chat/completions':'/api/v1/chat/completions'));
    assert.equal(options.headers.Authorization,isPrivate?'Bearer synthetic-only':'Bearer preview-fixture');
    assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'], undefined);
    const payload = JSON.parse(options.body);
    assert.equal(payload.model,isPrivate?env.CONTOUR_MODEL_ID:'deepseek/deepseek-v4-flash-0731');
    assert.equal(payload.provider?.require_parameters,isPrivate?undefined:true);
    assert.ok(!options.body.includes(marker));
    if (outage) return Response.json({}, {status:503});
    const toolResult = payload.messages.findLast(message => message.role === 'tool');
    if (toolResult) {
      assert.match(toolResult.content, /12345/);
      assert.doesNotMatch(toolResult.content,/Синтетический счёт/);
      return Response.json({choices:[{message:{content:'На синтетическом счёте 123,45 BYN.'}}]});
    }
    assert.ok(payload.tools.some(tool => tool.function.name === 'accounts'));
    return Response.json({choices:[{message:{tool_calls:[{id:'accounts-read',type:'function',
      function:{name:'accounts',arguments:'{}'}}]}}]});
  };
  t.mock.method(globalThis, 'fetch', request);
  const server = app(makeHandler(config, request));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const post = () => fetchLocal('http://127.0.0.1:'+server.address().port+'/api/chat', {
    method:'POST', headers:{Origin:config.CONTOUR_APP_ORIGIN, 'Content-Type':'application/json',
      'x-vercel-oidc-token':'preview-workload'}, body:JSON.stringify({action:'chat', message:'Покажи счета '+marker}),
  });
  const reply = await post();
  const data = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(data));
  assert.match(reply.headers.get('server-timing'),isPrivate?/jev;[^,]*desc="skipped"/u:/jev;[^,]*desc="ok intent=accounts"/u);
  assert.equal(data.source,'model');
  assert.match(reply.headers.get('server-timing'),/model_tools;desc="accounts"/u);
  assert.ok(data.actionLog?.includes('accounts_read'));
  assert.ok(calls.includes(config.CONTOUR_BANK_URL+'/v1/accounts'));
  const modelCalls = () => calls.filter(url => url.endsWith('/chat/completions')).length;
  assert.equal(modelCalls(),2);
  assert.equal(calls.filter(url=>url.endsWith('/alpha/decisions')).length,isPrivate?0:1);
  outage = true;
  const failure = await post();
  assert.equal(failure.status,503);
  assert.equal((await failure.json()).code,'model_upstream');
  assert.equal(modelCalls(),3);
  assert.ok(calls.every(target => [modelOrigin,redisOrigin,config.CONTOUR_BANK_URL].includes(new URL(target).origin)));
});
