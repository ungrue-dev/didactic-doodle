import assert from 'node:assert/strict';
import test from 'node:test';
import {chatTiming} from './chat-timing.js';

function protocol(timing) {
  return timing.header().split(', ').filter(metric=>metric.startsWith('model_protocol;'));
}

test('protocol timings preserve the order of named outcomes while ignoring untrusted values',()=>{
  const timing=chatTiming(performance.now());
  for(const value of ['customer account', 'ok_text", hacked;desc="secret', 'ok_tool\r\nX-Private: yes',
    'constructor', '__proto__', 'OK_TOOL', null, undefined, {}, ['ok_text'], {toString(){throw Error('must not coerce')}}]){
    timing.recordModelProtocol(value);
  }
  assert.deepEqual(protocol(timing),[]);
  timing.recordModelProtocol('arguments_json');
  timing.recordModelProtocol('ok_tool');
  timing.recordModelProtocol('ok_text');
  assert.deepEqual(protocol(timing),['model_protocol;desc="arguments_json+ok_tool+ok_text"']);
  assert.doesNotMatch(timing.header(),/customer|hacked|secret|X-Private|constructor/u);
});

test('every supported label is explicit and each request records at most twelve events',()=>{
  const allowed=['ok_tool','ok_text','empty_message','provider_http','provider_error','transport_error',
    'response_json','missing_message','envelope','tool_name','tool_envelope','arguments_missing',
    'arguments_null','arguments_empty','arguments_type','arguments_json','arguments_schema','reference_fragment','unknown_reference'];
  for(const label of allowed){
    const timing=chatTiming(performance.now());
    timing.recordModelProtocol(label);
    assert.deepEqual(protocol(timing),['model_protocol;desc="'+label+'"']);
  }
  const timing=chatTiming(performance.now());
  for(const label of [...allowed,...allowed])timing.recordModelProtocol(label);
  assert.deepEqual(protocol(timing),['model_protocol;desc="'+allowed.slice(0,12).join('+')+'"']);
});
