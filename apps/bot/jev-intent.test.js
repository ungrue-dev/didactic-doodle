import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {chatTiming} from './chat-timing.js';
import {classifyIntent} from './jev-intent.js';

const url='https://openrouter.ai/api/alpha/decisions';
const message='Запиши обещание клиента оплатить завтра';
const base={env:{VERCEL_ENV:'production'},message,key:'test-fixture'};

test('JeV receives a bounded user turn and one typed question, and returns only a supported topic',async()=>{
  let supplied='promise_create',expectedContext='promise',seen;
  const timing=chatTiming(performance.now());
  const request=async(target,options)=>{
    assert.equal(target,url);
    assert.deepEqual(options.headers,{Authorization:'Bearer test-fixture','Content-Type':'application/json'});
    assert.equal(options.method,'POST');assert.equal(options.redirect,'error');assert.ok(options.signal);
    seen=JSON.parse(options.body);
    assert.deepEqual(Object.keys(seen).sort(),['model','questions','state']);
    assert.equal(seen.model,'typesafe/jev-1.14');
    assert.deepEqual(seen.state,{message,context:expectedContext});
    assert.equal(seen.questions.intent.type,'choice');
    assert.deepEqual(Object.keys(seen.questions),['intent']);
    assert(!JSON.stringify(seen).includes('DO_NOT_SEND'));
    return Response.json({answers:{intent:{type:'choice',choice:supplied}},private:'DO_NOT_SEND'});
  };
  const args={...base,request,timing,context:'promise',bank:{private:'DO_NOT_SEND'},history:[{text:'DO_NOT_SEND'}]};
  const recognized=['payment_create','payment_repeat','payment_status','promise_create','promise_manage','promises_list','incoming_demo',
    'accounts','transactions','payees','income_forecast','monthly_cashflow','balance_floors','documents','document_sign','receipts','navigation','help','other'];
  for(supplied of recognized){
    assert.deepEqual(await classifyIntent(args),{status:'ok',intent:supplied});
    assert(timing.header().includes('desc="ok intent='+supplied+'"'));
  }
  assert.deepEqual(Object.keys(seen.questions.intent.criteria).sort(),recognized.sort());
  expectedContext='none';
  await classifyIntent({...args,context:'DO_NOT_SEND'});
});

test('disabled, invalid and unavailable classifications stay neutral without exposing upstream details',async()=>{
  const timing=chatTiming(performance.now());let calls=0;
  const request=async()=>{++calls;return Response.json({answers:{intent:{type:'choice',choice:'payment_create'}}})};
  for(const env of [{},{VERCEL_ENV:'preview',NODE_ENV:'production'},{VERCEL_ENV:'production',JEV_ENABLED:'false'}]){
    assert.deepEqual(await classifyIntent({...base,env,timing,request}),{status:'skipped',intent:'other'});
    assert(timing.header().includes('desc="skipped"'));
  }
  assert.equal(calls,0);
  assert.equal((await classifyIntent({...base,env:{JEV_ENABLED:'true'},request})).status,'ok');
  assert.equal((await classifyIntent({...base,env:{NODE_ENV:'production'},request})).status,'ok');
  assert.equal(calls,2);
  for(const fake of [()=>new Response('private failure',{status:429}),()=>{throw Error('private failure')},()=>new Response('{'),
    ()=>new Response('x'.repeat(17000)),()=>Response.json({answers:{intent:{type:'choice',choice:'__proto__'}}}),
    ()=>Response.json({answers:{intent:{type:'choice',choice:'private failure'}}}),
    ()=>Response.json({answers:{intent:{type:'noul',choice:'promise_create'}}})]){
    assert.deepEqual(await classifyIntent({...base,timing,request:fake}),{status:'degraded',intent:'other'});
    assert(timing.header().includes('desc="degraded"'));assert(!timing.header().includes('private'));
  }
});

test('JeV times out an unfinished response body without cancelling the main chat signal',async t=>{
  const server=createServer((_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.write('{"answers":')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close()});
  const parent=new AbortController();
  const request=(_target,options)=>fetch('http://127.0.0.1:'+server.address().port,options);
  const started=performance.now();
  assert.deepEqual(await classifyIntent({...base,request,signal:parent.signal}),{status:'degraded',intent:'other'});
  assert(!parent.signal.aborted);assert(performance.now()-started<5000);
});
