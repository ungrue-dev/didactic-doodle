import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyIntent} from './jev-intent.js';
import {chatTiming} from './chat-timing.js';
import {contourEnv} from './contour.js';

const secret='test-openrouter-key';
const config={VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'preview/protected-contour',
  CONTOUR_APP_ORIGIN:'https://chat.invalid',CONTOUR_BANK_URL:'https://bank.invalid',
  CONTOUR_BANK_SERVICE_KEY:'s'.repeat(32),CONTOUR_BANK_APPROVAL_KEY:'a'.repeat(32),CONTOUR_SESSION_SECRET:'c'.repeat(32),
  CONTOUR_REDIS_URL:'https://redis.invalid',CONTOUR_REDIS_TOKEN:'fixture-only',OPENROUTER_API_KEY:secret};
const official='добавь обещание, мне должны выплатить 100 бун 12 декабря';
const privateNames=['ООО «Клевер-Интеграция»','990208324','private_order@example.invalid','31 декабря','12094','private-history-marker'];

test('protected OpenRouter JeV receives only canonical topic cues and its real reply is recorded in Server-Timing',async()=>{
  const env=contourEnv(config),timing=chatTiming(performance.now()),states=[];
  const request=async(url,options)=>{
    assert.equal(url,'https://openrouter.ai/api/alpha/decisions');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer '+secret);
    assert.equal(options.method,'POST');
    assert.ok(options.signal instanceof AbortSignal);
    const {model,state,questions}=JSON.parse(options.body);
    assert.equal(model,'typesafe/jev-1.14');
    assert.deepEqual(Object.keys(state).sort(),['context','message']);
    assert.equal(state.context,'promise');
    assert.deepEqual(Object.keys(questions),['intent']);
    assert.equal(questions.intent.type,'choice');
    for(const privatePart of [...privateNames,'100','12 декабря','добавь обещание, мне должны выплатить'])assert.ok(!options.body.includes(privatePart));
    states.push(state.message);
    return Response.json({answers:{intent:{type:'choice',choice:'promise_create'}}});
  };
  for(const message of [official,official+'; '+privateNames.join(' ')]){
    assert.deepEqual(await classifyIntent({env,key:secret,request,timing,message,context:'promise',history:privateNames}),{status:'ok',intent:'promise_create'});
  }
  assert.ok(states.every(s=>s.includes('план-поступление от клиента') && s.includes('хочет подготовить или добавить')));
  assert.equal(states[0],states[1]);
  assert.match(timing.header(),/desc="ok intent=promise_create"/u);
});

test('private, incomplete, disabled and incorrectly marked configurations cannot send a classifier request',async()=>{
  const never=()=>assert.fail('JeV contacted without a configured and enabled protected OpenRouter mode');
  const correct=contourEnv(config);
  const cases=[
    [config,secret],
    [contourEnv({...config,CONTOUR_MODEL_ID:'private-model'}),secret],
    [{...correct,CONTOUR_MODEL_ORIGIN:'https://private.invalid'},secret],
    [{...correct,CONTOUR_MODEL_TOKEN:''},secret],
    [{...correct,VERCEL_ENV:'production'},secret],
    [{...correct,JEV_ENABLED:'false'},secret],
    [{...correct,CONTOUR_ENABLED:undefined},secret],
    [correct,'wrong-fixture'],
    [correct,undefined],
  ];
  for(const [env,key] of cases)assert.deepEqual(await classifyIntent({env,key,request:never,message:official}),{status:'skipped',intent:'other'});
});

test('a request for saved plans keeps the plural list intent without sending payer data to JeV',async()=>{
  const states=[];
  const request=async(_url,options)=>{
    states.push(JSON.parse(options.body).state.message);
    return Response.json({answers:{intent:{type:'choice',choice:'other'}}});
  };
  for(const message of ['Покажи мои план-поступления: плательщик, сумма и срок.',
    'Какие у меня план-поступления от ООО «Лён»?',official,'Отмени план-поступление']){
    await classifyIntent({env:contourEnv(config),key:secret,request,message});
  }
  for(const state of states.slice(0,2))assert.match(state,/перечислить ранее зарегистрированные план-поступления/u);
  for(const state of states.slice(2))assert.doesNotMatch(state,/перечислить ранее зарегистрированные/u);
  assert.ok(states.every(state=>!state.includes('Лён')));
});

test('the classifier can distinguish a requested outgoing payment from money expected from someone else',async()=>{
  const states=[];
  const env=contourEnv(config);
  const request=async(_url,options)=>{
    states.push(JSON.parse(options.body).state.message);
    // A cue must not decide the intent for JeV.
    return Response.json({answers:{intent:{type:'choice',choice:'other'}}});
  };
  for(const message of [
    'Нужно оплатить контрагенту ООО «Лён» 120 с основного в белорусских рублях',
    'Переведи 120 BYN получателю ООО «Лён»',
    'Мне обещали заплатить 120 BYN',
    'Мне заплатят 120 BYN',
    'Не надо оплатить контрагенту ООО «Лён»',
  ]){
    const result=await classifyIntent({env,key:secret,request,message});
    assert.deepEqual(result,{status:'ok',intent:'other'});
  }
  assert.match(states[0],/необходимости исходящего платежа/u);
  assert.match(states[1],/поручением перевести деньги/u);
  for(const incoming of states.slice(2,4)){
    assert.match(incoming,/план-поступление от клиента/u);
    assert.doesNotMatch(incoming,/исходящего платежа|поручением перевести|перевод или оплату/u);
  }
  assert.match(states[4],/отрицание/u);
  assert.doesNotMatch(states[4],/необходимости исходящего платежа/u);
  for(const state of states)assert.doesNotMatch(state,/Лён|120|BYN|контрагенту/iu);
});
