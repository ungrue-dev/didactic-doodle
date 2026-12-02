import assert from 'node:assert/strict';
import test from 'node:test';
import {contourEnv} from './contour.js';
import {previewCompletion} from './contour-completion.js';
import {contourUnavailable} from './contour-unavailable.js';
import {bankRuntime} from '../fresh-synthetic-bank/bank-runtime.mjs';

const preview = {
  VERCEL_ENV:'preview', VERCEL_GIT_COMMIT_REF:'preview/protected-contour',
  VERCEL_URL:'demo-test.invalid', VERCEL_BRANCH_URL:'test-branch.invalid',
  CONTOUR_BANK_URL:'https://preview-bank.invalid', CONTOUR_REDIS_URL:'https://separate-redis.invalid',
  CONTOUR_REDIS_TOKEN:'isolated-redis', CONTOUR_SESSION_SECRET:'s'.repeat(40),
  CONTOUR_BANK_SERVICE_KEY:'b'.repeat(40), CONTOUR_BANK_APPROVAL_KEY:'a'.repeat(40),
  CONTOUR_MODEL_ORIGIN:'https://inference.invalid', CONTOUR_MODEL_ID:'test-model', CONTOUR_MODEL_TOKEN:'test-token',
  CONTOUR_BLOB_READ_WRITE_TOKEN:'vercel_blob_rw_separate_fixture',
  SESSION_SECRET:'ordinary-session', SESSION_REDIS_URL:'https://ordinary-redis.invalid', SESSION_REDIS_TOKEN:'ordinary-redis',
  BLOB_READ_WRITE_TOKEN:'vercel_blob_rw_ordinary_fixture', BANK_URL:'https://ordinary-bank.invalid',
  OPENROUTER_API_KEY:'ordinary-model', UPSTASH_REDIS_REST_TOKEN:'ordinary-upstash', JEV_ENABLED:'true',
};

test('uses the ordinary configuration on main and filters inherited credentials in protected Preview', () => {
  const main = {...preview,VERCEL_ENV:'production',VERCEL_GIT_COMMIT_REF:'main'};
  assert.equal(contourEnv(main),main);
  const isolated = contourEnv(preview);
  assert.equal(isolated.APP_ORIGIN,'https://demo-test.invalid');
  assert.equal(isolated.BANK_URL,preview.CONTOUR_BANK_URL);
  assert.equal(isolated.SESSION_REDIS_URL,preview.CONTOUR_REDIS_URL);
  assert.equal(isolated.SESSION_REDIS_TOKEN,preview.CONTOUR_REDIS_TOKEN);
  assert.equal(isolated.SESSION_SECRET,preview.CONTOUR_SESSION_SECRET);
  assert.equal(isolated.JEV_ENABLED,'false');
  for(const key of ['OPENROUTER_API_KEY','BLOB_READ_WRITE_TOKEN','UPSTASH_REDIS_REST_TOKEN'])assert.equal(Object.hasOwn(isolated,key),false);
  for(const change of [
    {VERCEL_ENV:'production'}, {CONTOUR_BANK_URL:preview.BANK_URL}, {CONTOUR_REDIS_URL:preview.SESSION_REDIS_URL},
    {CONTOUR_REDIS_TOKEN:preview.SESSION_REDIS_TOKEN}, {CONTOUR_BANK_SERVICE_KEY:preview.CONTOUR_BANK_APPROVAL_KEY},
  ])assert.throws(()=>contourEnv({...preview,...change}));
});

test('sends structured tool requests to a single configured gateway', async () => {
  const messages=[{role:'user',content:'Какие счета открыты?'}];
  const tools=[{type:'function',function:{name:'accounts',parameters:{type:'object',properties:{}}}}];
  const tool_choice={type:'function',function:{name:'accounts'}};
  const calls=[];
  const send=previewCompletion(preview,async(url,options)=>{calls.push({url,options});return new Response(null,{status:503})});
  const response=await send({model:'ignored',messages,tools,tool_choice,provider:{allow_fallbacks:true}});
  assert.equal(response.status,503);
  assert.equal(calls.length,1);
  const [{url,options}]=calls;
  assert.equal(url.href,'https://inference.invalid/v1/chat/completions');
  assert.equal(options.headers.Authorization,'Bearer '+preview.CONTOUR_MODEL_TOKEN);
  assert.equal(options.redirect,'error');
  assert.deepEqual(JSON.parse(options.body),{model:preview.CONTOUR_MODEL_ID,messages,tools,tool_choice});
  for(const change of [{VERCEL_ENV:'production'},{CONTOUR_MODEL_ORIGIN:'https://openrouter.ai'},{CONTOUR_MODEL_TOKEN:''}])
    assert.throws(()=>previewCompletion({...preview,...change},()=>assert.fail('unexpected request')));
});

test('validates private bank credentials and Blob destination before opening a session', () => {
  const blobs={get:()=>assert.fail('unexpected read'),put:()=>assert.fail('unexpected write')};
  assert.equal(typeof bankRuntime(preview,blobs),'function');
  for(const change of [
    {VERCEL_ENV:'production'}, {CONTOUR_BANK_SERVICE_KEY:preview.CONTOUR_BANK_APPROVAL_KEY},
    {BLOB_STORE_ID:'store_separate'}, {CONTOUR_BLOB_READ_WRITE_TOKEN:'vercel_blob_rw_ordinary_otherfixture'},
  ])assert.throws(()=>bankRuntime({...preview,...change},blobs));
});

test('configuration failure yields a neutral, uncached service response', () => {
  const res={headers:{},setHeader(key,value){this.headers[key]=value},end(raw){this.body=JSON.parse(raw)}};
  contourUnavailable(null,res);
  assert.equal(res.statusCode,503);
  assert.match(res.headers['Cache-Control'],/no-store/u);
  assert.equal(res.body.code,'service_unavailable');
  assert.doesNotMatch(res.body.error,/контур|preview|redis|blob/iu);
});
