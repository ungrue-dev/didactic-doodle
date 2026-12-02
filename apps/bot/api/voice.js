import {isContour} from '../contour.js';
import {boundedJson, codec, exactFields} from '../guards.js';
import {exactHttpsOrigins} from '../embed-policy.js';
import {sessionStore} from '../sessions.js';
import {redisTransport} from '../chat-memory.js';
import {namespace} from '../redis-config.js';

const sampleBytes=16000*2*60;
const maxEnvelope=4*Math.ceil((sampleBytes+4096)/3)+256;
const rateScript="local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n";
const serviceError='Голосовой сервис временно недоступен. Попробуйте позже или продолжите текстом.';

function problem(status,message){return Object.assign(new Error(message),{status})}
async function requestBody(req){
  const tooLarge=()=>problem(413,'Запись слишком большая. Продиктуйте сообщение длительностью до минуты.');
  if(Number(req.headers['content-length'])>maxEnvelope)throw tooLarge();
  let raw=req.body;
  if(raw===undefined){
    const parts=[];let size=0;
    for await(const part of req){
      const bytes=Buffer.from(part);size+=bytes.length;
      if(size>maxEnvelope)throw tooLarge();
      parts.push(bytes);
    }
    raw=Buffer.concat(parts,size);
  }
  if(Buffer.isBuffer(raw))raw=raw.toString('utf8');
  if(Buffer.byteLength(typeof raw==='string'?raw:JSON.stringify(raw))>maxEnvelope)throw tooLarge();
  try{return typeof raw==='string'?JSON.parse(raw):raw}
  catch{throw problem(400,'Не удалось прочитать голосовой запрос. Повторите запись.')}
}

// Inspect the PCM frame count, including WAV files with metadata before the data chunk.
function validWav(data){
  if(typeof data!=='string' || data.length<60 || data.length%4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data))return false;
  const bytes=Buffer.from(data,'base64');
  if(bytes.length<44 || bytes.toString('ascii',0,4)!=='RIFF' || bytes.readUInt32LE(4)!==bytes.length-8 || bytes.toString('ascii',8,12)!=='WAVE')return false;
  let format=false,samples=false,offset=12;
  while(offset+8<=bytes.length){
    const type=bytes.toString('ascii',offset,offset+4),size=bytes.readUInt32LE(offset+4);
    offset+=8;
    if(offset+size>bytes.length)return false;
    if(type==='fmt '){
      if(format || size<16 || bytes.readUInt16LE(offset)!==1 || bytes.readUInt16LE(offset+2)!==1 ||
        bytes.readUInt32LE(offset+4)!==16000 || bytes.readUInt32LE(offset+8)!==32000 ||
        bytes.readUInt16LE(offset+12)!==2 || bytes.readUInt16LE(offset+14)!==16)return false;
      format=true;
    }
    if(type==='data'){
      if(!format || samples || size<2 || size%2 || size>sampleBytes)return false;
      samples=true;
    }
    offset+=size+(size%2);
  }
  return samples && offset===bytes.length;
}

async function audioBytes(response){
  if(!/^audio\/(mpeg|mp3)\b/i.test(response.headers.get('content-type')||'')){
    await response.body?.cancel();throw Error('Missing audio');
  }
  const reader=response.body.getReader(),chunks=[];let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.length;
      if(size>4*1024*1024)throw Error('Audio too large');
      chunks.push(value);
    }
    if(!size)throw Error('Empty audio');
    return Buffer.concat(chunks,size);
  }catch(error){await reader.cancel().catch(()=>{});throw error}
  finally{reader.releaseLock()}
}

export function makeVoice(env=process.env,request=fetch){
  return async(req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    function json(status,value){res.statusCode=status;res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(value))}
    const enabled=!isContour(env);
    if(req.method==='GET')return json(200,{enabled});
    if(!enabled)return json(403,{error:'В этом режиме доступен текстовый чат.'});
    const disconnected=new AbortController();
    const onClose=()=>{if(!res.writableEnded)disconnected.abort()};
    res.on('close',onClose);
    try{
      const origins=[new URL(env.APP_ORIGIN).origin,...exactHttpsOrigins(env.APP_ORIGIN_ALIASES)];
      if(req.method!=='POST' || !origins.includes(req.headers.origin) || !/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(403,{error:'Откройте голосовой ввод в помощнике.'});
      if(!(env.SESSION_SECRET?.length>=32))throw Error('Missing session configuration');
      const cookie=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith('vsession='));
      let sid;
      try{sid=codec(env.SESSION_SECRET).open(cookie?.slice(9),'session').sid}
      catch{return json(401,{error:'Обновите страницу для доступа к голосу.'})}
      if(!await (await sessionStore(env)).get(sid))return json(401,{error:'Сессия истекла. Обновите страницу.'});
      const body=await requestBody(req);
      const transcribe=body?.action==='transcribe';
      if(transcribe){
        if(!exactFields(body,['action','format','data']) || body.format!=='wav' || !validWav(body.data))return json(400,{error:'Не удалось прочитать запись. Продиктуйте сообщение до одной минуты ещё раз.'});
      }else if(!exactFields(body,['action','text']) || body.action!=='speak' || typeof body.text!=='string' || !body.text.trim() || body.text.length>1000){
        return json(400,{error:'Не удалось прочитать текст для озвучивания.'});
      }
      const key=env.OPENROUTER_API_KEY||env.OPEN_ROUTER_API_KEY;
      if(!key)throw Error('Missing speech credentials');
      const {command}=redisTransport(env,request);
      const count=await command(['EVAL',rateScript,1,namespace(env)+':voice:'+encodeURIComponent(env.VERCEL_ENV||'local')+':'+sid]);
      if(!Number.isSafeInteger(count) || count<1)throw Error('Speech quota unavailable');
      if(count>16){res.setHeader('Retry-After','60');return json(429,{error:'Слишком много голосовых запросов. Продолжите текстом или повторите через минуту.'})}
      const path=transcribe?'transcriptions':'speech';
      const payload=transcribe?{model:'openai/whisper-large-v3-turbo',input_audio:{data:body.data,format:'wav'},language:'ru'}
        :{model:'qwen/qwen3-tts-1.7b',input:body.text.trim(),voice:'vivian',response_format:'mp3'};
      const upstream=await request('https://openrouter.ai/api/v1/audio/'+path,{method:'POST',redirect:'error',signal:disconnected.signal,
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(payload)});
      if(!upstream.ok){
        await upstream.body?.cancel();
        if(upstream.status===429)return json(429,{error:'Голосовой сервис занят. Повторите позже или введите сообщение текстом.'});
        throw Error('Speech provider unavailable');
      }
      if(transcribe){
        const result=await boundedJson(upstream,64000),text=typeof result.text==='string'?result.text.trim():'';
        if(!text)return json(422,{error:'Речь не распознана. Попробуйте ещё раз или введите сообщение текстом.'});
        return json(200,{text});
      }
      const mp3=await audioBytes(upstream);
      res.setHeader('Content-Type','audio/mpeg');
      res.end(mp3);
    }catch(error){if(!res.destroyed)json(error.status||503,{error:error.status?error.message:serviceError})}
    finally{res.off('close',onClose)}
  };
}
export default makeVoice();
