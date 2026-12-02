import test from 'node:test';
import assert from 'node:assert/strict';
import {makeHandler} from './api/chat.js';
import {makeActivity} from './api/activity.js';
import embed from './api/embed.js';

test('protected chat and activity fail closed before using ordinary service credentials',async () => {
  const ordinary={VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'preview/protected-contour',VERCEL:'1',
    SESSION_DB:':memory:',SESSION_DATABASE_URL:'postgres://shared.invalid/db',SESSION_SECRET:'s'.repeat(32),
    UPSTASH_REDIS_REST_URL:'https://shared-redis.invalid',UPSTASH_REDIS_REST_TOKEN:'shared',
    BANK_URL:'https://shared-bank.invalid',BANK_SERVICE_KEY:'b'.repeat(32),BANK_APPROVAL_KEY:'a'.repeat(32),
    OPENROUTER_API_KEY:'synthetic'};
  let requests=0;
  const network=async()=>{requests++;throw Error('Network access unexpected')};
  for(const endpoint of [makeHandler,makeActivity]){
    const handle=endpoint(ordinary,network);
    const res={headers:{},setHeader(k,v){this.headers[k]=v},end(raw){this.value=JSON.parse(raw)}};
    await handle({get headers(){throw Error('Unexpected request access')}},res);
    assert.equal(res.statusCode,503);
    assert.equal(res.value.code,'service_unavailable');
    assert.doesNotMatch(res.value.error,/контур|защищённый стенд/iu);
    assert.match(res.headers['Cache-Control'],/no-store/);
    assert.equal(requests,0);
  }
});

test('embedded Preview advertises only its configured frame parents',async t=>{
  const config={VERCEL_GIT_COMMIT_REF:'preview/protected-contour',EMBED_PARENT_ORIGINS:'https://ordinary.invalid',
    CONTOUR_EMBED_PARENT_ORIGINS:'https://isolated.invalid'};
  for(const [key,value] of Object.entries(config)){
    const previous=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous});
  }
  const res={headers:{},setHeader(key,value){this.headers[key]=value},end(){}};
  await embed({method:'HEAD'},res);
  assert.match(res.headers['Content-Security-Policy'],/frame-ancestors 'self' https:\/\/isolated\.invalid;/u);
  assert.doesNotMatch(res.headers['Content-Security-Policy'],/ordinary\.invalid/u);
});
