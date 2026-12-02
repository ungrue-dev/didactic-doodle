import test from 'node:test';
import assert from 'node:assert/strict';
import {start} from '../../scripts/loopback.mjs';

function wav(frames=1600, rate=16000){
  const b=Buffer.alloc(44+frames*2);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);
  b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(frames*2,40);
  return b.toString('base64');
}
async function fixture(t,model){
  const demo=await start(0,{model});
  t.after(demo.close);
  const headers={'Content-Type':'application/json',Origin:demo.url};
  const session=await fetch(demo.url+'/api/chat',{method:'POST',headers,body:JSON.stringify({action:'getOverview'})});
  assert.equal(session.status,200);
  headers.Cookie=session.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  return (body,overrides)=>fetch(demo.url+'/api/voice',{method:'POST',headers:{...headers,...overrides},body:JSON.stringify(body)});
}
test('dictation and read-aloud use the server key, fixed audio models and no banking tools',async t=>{
  const seen=[];
  const send=await fixture(t,(url,opts)=>{
    const payload=JSON.parse(opts.body);
    assert.equal(opts.headers.Authorization,'Bearer local-fixture');assert.equal(payload.tools,undefined);seen.push(url);
    if(url.endsWith('/transcriptions')){
      assert.equal(payload.model,'openai/whisper-large-v3-turbo');assert.equal(payload.language,'ru');
      assert.equal(payload.input_audio.format,'wav');assert.equal(payload.input_audio.data,wav());
      return Response.json({text:'  Двадцать рублей.  '});
    }
    assert.deepEqual(payload,{model:'qwen/qwen3-tts-1.7b',input:'Ответ',voice:'vivian',response_format:'mp3'});
    return new Response('ID3-audio',{headers:{'Content-Type':'audio/mpeg'}});
  });
  const reply=await send({action:'transcribe',format:'wav',data:wav()});
  assert.equal(reply.status,200);assert.deepEqual(await reply.json(),{text:'Двадцать рублей.'});
  const audio=await send({action:'speak',text:'Ответ'});assert.equal(audio.status,200);
  assert.equal(audio.headers.get('Content-Type'),'audio/mpeg');assert.equal(await audio.text(),'ID3-audio');
  assert.match(audio.headers.get('Cache-Control'),/no-store/);
  assert.deepEqual(seen,['https://openrouter.ai/api/v1/audio/transcriptions','https://openrouter.ai/api/v1/audio/speech']);
});
test('invalid input, foreign origin and expired sessions cannot call a speech provider',async t=>{
  let calls=0;
  const send=await fixture(t,()=>{calls++;return Response.json({text:'hello'})});
  const job={action:'speak',text:'Ответ'};
  assert.equal((await send(job,{Origin:'https://example.com'})).status,403);
  assert.equal((await send(job,{Cookie:'vsession=invalid'})).status,401);
  assert.equal((await send({action:'speak',text:'а'.repeat(1001)})).status,400);
  assert.equal((await send({...job,model:'other'})).status,400);
  for(const data of ['broken',wav(1600,8000),wav(1+60*16000)]){
    assert.equal((await send({action:'transcribe',format:'wav',data})).status,400);
  }
  assert.equal((await send({action:'transcribe',format:'wav',data:'a'.repeat(2700000)})).status,413);
  assert.equal(calls,0);
});
test('silence, provider errors and per-session request limits preserve text chat as an alternative',async t=>{
  let calls=0;
  const send=await fixture(t,url=>{
    calls++;
    return url.endsWith('/transcriptions')?Response.json({text:' '}):new Response('provider-specific detail',{status:500});
  });
  const recording={action:'transcribe',format:'wav',data:wav()};
  const empty=await send(recording);assert.equal(empty.status,422);assert.match((await empty.json()).error,/не распознана/);
  const speech={action:'speak',text:'Ответ'};
  const outage=await send(speech);assert.equal(outage.status,503);assert.match((await outage.json()).error,/продолжите текстом/i);
  for(let i=0;i<14;i++)assert.equal((await send(recording)).status,422);
  const limited=await send(speech);assert.equal(limited.status,429);assert.equal(limited.headers.get('Retry-After'),'60');assert.equal(calls,16);
});

test('protected Preview rejects both audio actions before touching payload, session or provider',async()=>{
  const {makeVoice}=await import('./api/voice.js');
  const env={VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'preview/protected-contour'};
  const handle=makeVoice(env,()=>assert.fail('provider called'));
  for(const action of ['transcribe','speak']){
    const req={method:'POST',get body(){assert.fail(action+' payload read')},get headers(){assert.fail('session consulted')}};
    const res={setHeader(){},end(data){this.json=JSON.parse(data)}};
    await handle(req,res);
    assert.equal(res.statusCode,403);
    assert.match(res.json.error,/текстовый чат/);
  }
  for(const [config,enabled] of [[env,false],[{VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'feature/example'},true]]){
    const res={setHeader(){},end(data){this.json=JSON.parse(data)}};
    await makeVoice(config,()=>assert.fail('network used for capabilities'))({method:'GET'},res);
    assert.equal(res.statusCode,200);assert.deepEqual(res.json,{enabled});
  }
});

test('dictation and read-aloud stay uninstalled when the capability is disabled or unreadable',async t=>{
  const {installVoice}=await import('./public/voice.js');
  const cases=[()=>Response.json({enabled:false}),()=>Response.json({enabled:'true'}),
    ()=>new Response(null,{status:503}),()=>{throw new Error('offline')}];
  for(const response of cases){
    const fetch=t.mock.method(globalThis,'fetch',response);
    try {
      assert.equal(await installVoice({}),undefined);
      assert.equal(fetch.mock.callCount(),1);
      const [url,options]=fetch.mock.calls[0].arguments;
      assert.equal(url,'/api/voice');assert.equal(options.cache,'no-store');
    }finally{fetch.mock.restore()}
  }
});
