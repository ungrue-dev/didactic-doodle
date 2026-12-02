import {tools} from './bank-tool-contracts.js';
import {isJevIntent} from './jev-intent.js';

const knownTools = new Set(tools.map(tool => tool.function.name));
const modelProtocolCodes = new Set([
  'ok_tool','ok_text','empty_message','provider_http','provider_error','transport_error',
  'response_json','missing_message','envelope','tool_name','tool_envelope','arguments_missing',
  'arguments_null','arguments_empty','arguments_type','arguments_json','arguments_schema',
  'reference_fragment','unknown_reference',
]);

// Each sample covers a complete upstream operation, including the response body.
// Sums can exceed wall time when bank or Redis requests run concurrently.
export function chatTiming(started) {
  const calls={model:[],bank:[],redis:[]};
  let jev='jev;dur=0.0;desc="skipped"';
  function recordJev(duration,status,intent){
    const detail=status==='ok' && isJevIntent(intent)?'ok intent='+intent:status==='skipped'?'skipped':'degraded';
    jev='jev;dur='+duration.toFixed(1)+';desc="'+detail+'"';
  }
  function begin(stage) {
    const call={start:performance.now()};
    calls[stage].push(call);
    return usage=>{
      if(call.end!==undefined)return;
      call.end=performance.now();
      if(stage==='model' && usage){
        const tokens={
          input:usage.prompt_tokens,
          output:usage.completion_tokens,
          cached:usage.prompt_tokens_details?.cached_tokens,
          reasoning:usage.completion_tokens_details?.reasoning_tokens
        };
        call.tokens=Object.entries(tokens).filter(([,n])=>Number.isSafeInteger(n) && n>=0)
          .map(([name,n])=>name+'='+n).join(' ');
      }
    };
  }
  const protocol=[];
  function recordModelProtocol(label) {
    if (protocol.length < 12 && modelProtocolCodes.has(label)) protocol.push(label);
  }
  let modelTools;
  function recordModelReply(toolCalls) {
    modelTools ??= [];
    for (const call of toolCalls ?? []) {
      if (knownTools.has(call?.function?.name)) modelTools.push(call.function.name);
    }
  }
  function header() {
    const now=performance.now(),duration=c=>(c.end??now)-c.start;
    const metrics=['chat;dur='+(now-started).toFixed(1),jev];
    for(const [stage,samples] of Object.entries(calls)){
      const sum=samples.reduce((value,sample)=>value+duration(sample),0);
      metrics.push(stage+';dur='+sum.toFixed(1)+';desc="'+samples.length+(stage==='model'?' calls':' calls summed')+'"');
    }
    for(const [i,sample] of calls.model.entries()){
      metrics.push('model'+(i+1)+';dur='+duration(sample).toFixed(1)+(sample.tokens?';desc="'+sample.tokens+'"':''));
    }
    if (modelTools) metrics.push('model_tools;desc="'+(modelTools.join('+') || 'none')+'"');
    if (protocol.length) metrics.push('model_protocol;desc="'+protocol.join('+')+'"');
    return metrics.join(', ');
  }
  return {begin,header,recordJev,recordModelReply,recordModelProtocol};
}
