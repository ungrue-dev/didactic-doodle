import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {markdownRequest} from './browser-markdown.mjs';

export async function checkVoice({view,press,waitFor,evaluate}){
  await view('chat');
  const mic='document.querySelector(".voice-mic")',cancel='document.querySelector(".voice-cancel")';
  await waitFor(mic+' && !'+mic+'.disabled');
  // Simulate a device with Web Audio. Chrome still records, decodes and resamples its real MediaRecorder output.
  await evaluate(`(()=>{
    const state=window.voiceCheck={jobs:[],stream:null,context:null,oldFetch:window.fetch,oldGet:navigator.mediaDevices.getUserMedia};
    navigator.mediaDevices.getUserMedia=async()=>{
      state.context ||= new AudioContext();
      await state.context.resume();
      const tone=state.context.createOscillator(),dest=state.context.createMediaStreamDestination();
      tone.connect(dest);tone.start();state.stream=dest.stream;
      state.stream.getAudioTracks()[0].addEventListener('ended',()=>tone.stop(),{once:true});
      return state.stream;
    };
    window.fetch=async(url,opts)=>{
      if(url!=='/api/voice')return state.oldFetch.call(window,url,opts);
      const job=JSON.parse(opts.body);state.jobs.push(job);
      if(job.action==='transcribe'){
        state.wav=Uint8Array.from(atob(job.data),c=>c.charCodeAt(0));
        return Response.json({text:'Проверь остаток'});
      }
      await new Promise(resolve=>{state.releaseSpeech=resolve});
      return new Response(state.wav,{headers:{'Content-Type':'audio/wav'}});
    };
  })()`);
  try{
    await evaluate('document.querySelector("#msg").value="Уточнение:"');
    const before=await evaluate('document.querySelectorAll("#log .mine").length');
    await press(mic);await waitFor('document.querySelector(".voice-status").textContent.includes("Идёт запись")');
    await press(cancel);await waitFor('voiceCheck.stream.getTracks()[0].readyState==="ended"');
    assert.equal(await evaluate('voiceCheck.jobs.length'),0);
    await press(mic);await waitFor('document.querySelector(".voice-status").textContent.includes("Идёт запись")');
    await delay(350);await press(mic);
    await waitFor('document.querySelector("#msg").value==="Уточнение: Проверь остаток"');
    assert.deepEqual(await evaluate(`({submitted:document.querySelectorAll('#log .mine').length, jobs:voiceCheck.jobs.map(j=>j.action),
      format:voiceCheck.jobs[0].format,rate:new DataView(voiceCheck.wav.buffer).getUint32(24,true),stopped:voiceCheck.stream.getTracks()[0].readyState})`),
      {submitted:before,jobs:['transcribe'],format:'wav',rate:16000,stopped:'ended'});
    await evaluate('document.querySelector("#msg").value='+JSON.stringify(markdownRequest)+';document.querySelector("footer form").requestSubmit()');
    const play='document.querySelector("#log .answer:last-child .voice-speak")';
    await waitFor(play);await press(play);
    await waitFor('voiceCheck.jobs.some(j=>j.action==="speak")');
    assert.equal(await evaluate('voiceCheck.jobs.at(-1).text.includes("План на неделю")'),true);
    assert.equal(await evaluate('voiceCheck.jobs.at(-1).text.includes("Действия агента")'),false);
    const micTop=()=>evaluate(mic+'.getBoundingClientRect().top');
    const beforePlayback=await micTop();
    await evaluate('voiceCheck.releaseSpeech()');
    await waitFor('!document.querySelector(".voice-status").textContent');
    assert.ok(Math.abs(await micTop()-beforePlayback)<1,'Microphone must stay in the same place when the playback status clears');
    await evaluate('navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException("denied","NotAllowedError")}');
    await press(mic);await waitFor('document.querySelector(".voice-status").textContent.includes("Разрешите микрофон")');
    assert.equal(await evaluate('document.querySelectorAll("#log .mine").length'),before+1);
  }finally{
    await evaluate(`(async()=>{
      const s=voiceCheck;window.fetch=s.oldFetch;navigator.mediaDevices.getUserMedia=s.oldGet;
      for(const track of s.stream?.getTracks()||[])track.stop();
      if(s.context && s.context.state!=='closed')await s.context.close();
      delete window.voiceCheck;
    })()`);
  }
}
