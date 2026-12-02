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
  const complete = previewCompletion(env, async (url, options) => {
    calls++;
    assert.equal(url.href, 'https://inference.invalid/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-only');
    assert.deepEqual(JSON.parse(options.body), {model: 'test-model', ...body});
    return new Response(null, {status: 200});
  });
  const reply = await complete({...body, model: 'ignored', endpoint: 'https://other.invalid',
    provider: {allow_fallbacks: true}});
  assert.equal(reply.status, 200);
  assert.equal(calls, 1);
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

test('preview chat runs an account tool against its bank and sends tool evidence only to the private model', async t => {
  const config = {...env, CONTOUR_ENABLED:'true', CONTOUR_APP_ORIGIN:'https://chat-preview.invalid',
    CONTOUR_BANK_URL:'https://bank-preview.invalid', CONTOUR_REDIS_URL:'https://redis-preview.invalid',
    CONTOUR_REDIS_TOKEN:'redis-fixture', CONTOUR_BANK_SERVICE_KEY:'s'.repeat(40),
    CONTOUR_BANK_APPROVAL_KEY:'a'.repeat(40), CONTOUR_SESSION_SECRET:'c'.repeat(40),
    JEV_ENABLED:'true', OPENROUTER_API_KEY:'public-fixture'};
  const fetchLocal = globalThis.fetch;
  const calls = [];
  let outage = false;
  const request = async (target, options) => {
    const url = new URL(target);
    calls.push(url.href);
    if (url.origin === config.CONTOUR_REDIS_URL) {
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
    assert.equal(url.href, config.CONTOUR_MODEL_ORIGIN+'/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-only');
    assert.equal(options.headers['x-vercel-trusted-oidc-idp-token'], undefined);
    const payload = JSON.parse(options.body);
    assert.equal(payload.model, env.CONTOUR_MODEL_ID);
    assert.equal(payload.provider, undefined);
    if (outage) return Response.json({}, {status:503});
    const toolResult = payload.messages.findLast(message => message.role === 'tool');
    if (toolResult) {
      assert.match(toolResult.content, /12345/);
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
      'x-vercel-oidc-token':'preview-workload'}, body:JSON.stringify({action:'chat', message:'Покажи счета'}),
  });
  const reply = await post();
  const data = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(data));
  assert.equal(data.source,'model');
  assert.ok(data.actionLog?.includes('accounts_read'));
  assert.ok(calls.includes(config.CONTOUR_BANK_URL+'/v1/accounts'));
  const modelCalls = () => calls.filter(url => url.startsWith(config.CONTOUR_MODEL_ORIGIN+'/')).length;
  assert.equal(modelCalls(),2);
  outage = true;
  const failure = await post();
  assert.equal(failure.status,503);
  assert.equal((await failure.json()).code,'model_upstream');
  assert.equal(modelCalls(),3);
  assert.ok(calls.every(target => [config.CONTOUR_MODEL_ORIGIN,config.CONTOUR_REDIS_URL,config.CONTOUR_BANK_URL].includes(new URL(target).origin)));
});
