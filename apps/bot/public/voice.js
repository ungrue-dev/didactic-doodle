const icons={
  microphone:'<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3m-3 0h6"/>',
  speaker:'<path d="M11 5 6 9H3v6h3l5 4zm4 3a5 5 0 0 1 0 8m3-11a9 9 0 0 1 0 14"/>',
  stop:'<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
  cancel:'<path d="m6 6 12 12M18 6 6 18"/>'
};
function icon(button,name,label){
  button.title=label;button.setAttribute('aria-label',label);
  button.innerHTML='<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+icons[name]+'</svg>';
}
function button(className){
  const node=document.createElement('button');node.type='button';node.className=className;return node;
}

async function makeWav(blob){
  // Decode the browser's native recording (WebM, MP4 or Ogg) and downmix to one 16 kHz PCM channel.
  const context=new OfflineAudioContext(1,1,16000);
  const decoded=await context.decodeAudioData(await blob.arrayBuffer());
  const frames=Math.min(decoded.length,16000*60);
  if(!frames)throw Error('Запись пуста. Продиктуйте сообщение ещё раз.');
  const mono=new OfflineAudioContext(1,frames,16000),source=mono.createBufferSource();
  source.buffer=decoded;source.connect(mono.destination);source.start();
  const audio=(await mono.startRendering()).getChannelData(0);
  const buffer=new ArrayBuffer(44+frames*2),view=new DataView(buffer);
  function four(offset,s){for(let i=0;i<4;i++)view.setUint8(offset+i,s.charCodeAt(i))}
  four(0,'RIFF');view.setUint32(4,36+frames*2,true);four(8,'WAVE');four(12,'fmt ');
  view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
  view.setUint32(24,16000,true);view.setUint32(28,32000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);
  four(36,'data');view.setUint32(40,frames*2,true);
  for(let i=0;i<frames;i++){const value=Math.max(-1,Math.min(1,audio[i]));view.setInt16(44+2*i,Math.round(value*(value<0?32768:32767)),true)}
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(new Blob([buffer],{type:'audio/wav'}));
  });
}
function speechChunks(text){
  const parts=[];let rest=text.trim();
  while(rest.length>1000){
    const sample=rest.slice(0,1000),end=sample.search(/[.!?…][^.!?…]*$/u);
    let at=end>=350?end+1:sample.lastIndexOf(' ');
    if(at<1)at=1000;
    parts.push(rest.slice(0,at));rest=rest.slice(at).trimStart();
  }
  if(rest)parts.push(rest);
  return parts;
}
function stopTracks(stream){for(const track of stream?.getTracks()||[])track.stop()}

export async function installVoice({input,prepareSession}){
  // Both entry pages use the same static assets. Only the server knows whether
  // this deployment may offer audio, so the controls start absent.
  try{
    const response=await fetch('/api/voice',{credentials:'same-origin',cache:'no-store'});
    if(!response.ok || (await response.json()).enabled!==true)return;
  }catch{return}

  const form=input.form,mic=button('voice-button voice-mic'),cancel=button('voice-button voice-cancel');
  const status=document.createElement('p');status.className='voice-status';status.setAttribute('role','status');
  icon(mic,'microphone','Надиктовать сообщение');icon(cancel,'cancel','Отменить диктовку');
  cancel.hidden=true;input.parentElement.append(mic,cancel);form.before(status);
  let recording,reading,blocked=false;
  function show(message=''){status.textContent=message}
  function update(){
    mic.disabled=blocked || Boolean(recording && !recording.recorder);
    icon(mic,recording?'stop':'microphone',recording?'Завершить запись':'Надиктовать сообщение');
    mic.setAttribute('aria-pressed',String(Boolean(recording)));
    cancel.hidden=!recording;
  }
  function stopRecording(){
    const job=recording;recording=null;
    if(job){
      job.controller.abort();clearTimeout(job.timer);
      if(job.recorder?.state==='recording')job.recorder.stop();
      stopTracks(job.stream);
    }
    update();
  }
  function stopReading(){
    const job=reading;reading=null;
    if(!job)return;
    job.controller.abort();job.audio.onended=null;job.audio.onerror=null;
    job.audio.pause();job.audio.removeAttribute('src');job.audio.load();job.audio.remove();
    if(job.url)URL.revokeObjectURL(job.url);
    icon(job.button,'speaker','Озвучить ответ');job.button.setAttribute('aria-pressed','false');
  }
  function reset(){stopRecording();stopReading();show()}
  async function api(data,signal){
    await prepareSession();
    const res=await fetch('/api/voice',{method:'POST',credentials:'same-origin',signal,
      headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    if(!res.ok){
      const error=await res.json().catch(()=>({}));
      throw Error(error.error||'Голосовой сервис временно недоступен. Продолжите текстом.');
    }
    return res;
  }
  async function transcribe(job,blob){
    if(job!==recording)return;
    clearTimeout(job.timer);stopTracks(job.stream);job.recorder=null;update();show('Распознаём речь…');
    try{
      const data=await makeWav(blob);
      if(job!==recording)return;
      const response=await api({action:'transcribe',format:'wav',data},job.controller.signal);
      const {text}=await response.json();
      if(job!==recording)return;
      if(!text?.trim())throw Error('Речь не распознана. Попробуйте ещё раз.');
      input.value=[input.value.trimEnd(),text.trim()].filter(Boolean).join(' ');
      input.dispatchEvent(new Event('input',{bubbles:true}));input.focus({preventScroll:true});
      show(input.value.length>input.maxLength?'Сократите сообщение до '+input.maxLength+' символов.':'Проверьте текст и нажмите «Отправить».');
    }catch(error){
      if(job===recording)show(error.name==='EncodingError'?'Не удалось прочитать запись. Попробуйте ещё раз или введите текст.':error.message||'Не удалось распознать речь. Введите сообщение текстом.');
    }finally{if(job===recording){recording=null;update()}}
  }
  async function start(){
    if(blocked)return;
    if(recording?.recorder?.state==='recording'){recording.recorder.stop();return}
    if(recording)return;
    stopReading();
    if(!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.OfflineAudioContext){
      show('Микрофон недоступен в этом браузере. Введите сообщение текстом.');return;
    }
    const job={controller:new AbortController()};recording=job;update();show('Ожидаем доступ к микрофону…');
    try{
      const stream=await navigator.mediaDevices.getUserMedia({audio:true});
      if(recording!==job){stopTracks(stream);return}
      job.stream=stream;
      const mime=['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(type=>MediaRecorder.isTypeSupported(type));
      const recorder=new MediaRecorder(stream,mime?{mimeType:mime}:undefined),parts=[];
      job.recorder=recorder;recorder.ondataavailable=event=>{if(event.data.size)parts.push(event.data)};
      recorder.onstop=()=>transcribe(job,new Blob(parts,{type:recorder.mimeType}));
      recorder.onerror=()=>{if(recording===job){stopRecording();show('Запись прервалась. Попробуйте ещё раз или введите сообщение текстом.')}};
      recorder.start();
      job.timer=setTimeout(()=>{if(recorder.state==='recording')recorder.stop()},60000);
      update();show('Идёт запись · до 1 минуты');
    }catch(error){
      if(recording!==job)return;
      stopRecording();
      show(error.name==='NotAllowedError'?'Разрешите микрофон в настройках браузера или введите сообщение текстом.':
        'Не удалось включить микрофон. Проверьте устройство или введите сообщение текстом.');
    }
  }
  input.addEventListener('input',()=>{
    if(!reading && !recording)show();
    input.setCustomValidity(input.value.length>input.maxLength?'Сократите сообщение до '+input.maxLength+' символов.':'');
  });
  form.addEventListener('submit',()=>{if(!reading && !recording)show()});
  mic.onclick=start;cancel.onclick=()=>{stopRecording();show('Диктовка отменена.');input.focus()};
  function addSpeaker(row){
    const content=row.querySelector('.markdown');
    if(!content?.textContent.trim())return;
    const play=button('voice-button voice-speak');icon(play,'speaker','Озвучить ответ');play.setAttribute('aria-pressed','false');
    content.after(play);
    play.onclick=async()=>{
      const wasActive=reading?.button===play;reset();
      if(wasActive)return;
      const job={button:play,audio:new Audio(),controller:new AbortController()};
      reading=job;icon(play,'stop','Остановить озвучивание');play.setAttribute('aria-pressed','true');
      const chunks=speechChunks(content.innerText||content.textContent);
      async function next(){
        if(reading!==job)return;
        if(!chunks.length){stopReading();show();return}
        try{
          show('Готовим озвучивание…');
          const response=await api({action:'speak',text:chunks.shift()},job.controller.signal);
          const blob=await response.blob();
          if(reading!==job)return;
          if(job.url)URL.revokeObjectURL(job.url);
          job.url=URL.createObjectURL(blob);job.audio.src=job.url;
          await job.audio.play();if(reading===job)show();
        }catch(error){
          if(reading!==job)return;
          if(error.name==='NotAllowedError'){
            job.audio.controls=true;play.after(job.audio);show('Нажмите воспроизведение, чтобы услышать ответ.');return;
          }
          stopReading();show(error.message||'Не удалось воспроизвести ответ. Текст доступен в чате.');
        }
      }
      job.audio.onended=next;
      job.audio.onerror=()=>{if(reading===job){stopReading();show('Не удалось воспроизвести запись. Текст доступен в чате.')}};
      await next();
    };
  }
  const route=new MutationObserver(reset);route.observe(document.body,{attributes:true,attributeFilter:['data-page']});
  window.addEventListener('pagehide',reset);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)reset()});
  return {addSpeaker,reset,setBlocked(value){blocked=value;if(value && recording){stopRecording();show()}update()}};
}
