import {Agent} from 'undici';

// Node fetch uses Undici's five-minute header and body-idle limits by default.
// A quiet connection is valid while a reasoning model prepares its completion.
// DNS/TCP/TLS setup remains bounded; no model-specific policy is shared with the bank.
const dispatcher=new Agent({connectTimeout:10000,headersTimeout:0,bodyTimeout:0});

export function requestCompletion(request,key,body,signal,model='deepseek/deepseek-v4-flash-0731'){
  return request('https://openrouter.ai/api/v1/chat/completions',{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({
      model,reasoning:{effort:'low'},service_tier:'default',...body,
      provider:{sort:'latency',require_parameters:true,allow_fallbacks:true,max_price:{prompt:0.15,completion:0.40}},
    }),redirect:'error',dispatcher,signal,
  });
}
