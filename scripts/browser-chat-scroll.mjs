import assert from 'node:assert/strict';
import {dismissDirectory,pickerTrigger} from './browser-directory-dialog.mjs';
import {markdownRequest} from './browser-markdown.mjs';

export async function checkChatScroll({command,evaluate,waitFor,view,press,width,height}){
  const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const floor='#balance-floor';
  const name='dialog.counterparty-dialog[open] .payer-editor:not([hidden]) input';
  const ready='!document.querySelector("footer form button").disabled';
  const setHeight=nextHeight=>command('Emulation.setDeviceMetricsOverride',{
    width,height:nextHeight,deviceScaleFactor:1,mobile:width<=800
  });

  async function send(text){
    await waitFor(ready);
    await evaluate(`document.querySelector('#msg').value=${JSON.stringify(text)};document.querySelector('footer form').requestSubmit()`);
  }
  async function reachable(selector){
    const geometry=await evaluate(`(()=>{
      const control=${element(selector)};
      control.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
      const rect=control.getBoundingClientRect();
      const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
      const composer=document.querySelector('footer form');
      const composerRect=composer.getBoundingClientRect();
      const input=document.querySelector('#msg');
      const inputRect=input.getBoundingClientRect();
      const nav=document.querySelector('.bottom-navigation');
      const bottom=nav?.getBoundingClientRect().top??innerHeight;
      return {visible:control.contains(hit),insideTranscript:rect.bottom<=composerRect.top+1,
        composerVisible:input.contains(document.elementFromPoint(inputRect.x+inputRect.width/2,inputRect.y+inputRect.height/2)),
        aboveNavigation:composerRect.bottom<=bottom+1,composerTop:composerRect.top};
    })()`);
    assert.ok(geometry.visible && geometry.insideTranscript,`${selector} is covered while scrolling: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.composerVisible && geometry.aboveNavigation,`Composer is covered: ${JSON.stringify(geometry)}`);
    return geometry.composerTop;
  }

  await view('chats');await press(element('.archive-new'));
  await waitFor('location.hash==="#chat" && !document.querySelector("#log article") && '+ready);
  await send(markdownRequest);
  await waitFor('document.querySelector("#log .markdown table") && '+ready);
  await send('Добавь контрагента');
  await waitFor(element(name)+' && '+ready);
  await dismissDirectory({press,waitFor});
  if(!await evaluate(element(floor)+'.open'))await press(element(floor+' summary'));
  try{
    if(width<=390){
      const compactHeight=Math.min(height,470);
      await setHeight(compactHeight);
      await waitFor('innerHeight==='+compactHeight);
    }
    const atTop=await reachable(floor+' button');
    for(const selector of ['#log .markdown table th',pickerTrigger,floor+' summary']){
      const atControl=await reachable(selector);
      assert.ok(Math.abs(atTop-atControl)<=1,'Composer moves when scrolling the conversation');
    }

    const gesture=await evaluate(`(()=>{
      const top=document.querySelector('.assistant-heading').getBoundingClientRect().bottom;
      const bottom=document.querySelector('.assistant-pane footer').getBoundingClientRect().top;
      const pane=document.querySelector('.assistant-pane').getBoundingClientRect();
      return {x:pane.x+pane.width/2,start:top+(bottom-top)*.8,end:top+(bottom-top)*.2,
        summaryY:document.querySelector('#balance-floor summary').getBoundingClientRect().top};
    })()`);
    if(width<=800){
      await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:gesture.x,y:gesture.start}]});
      for(const progress of [.25,.5,.75,1]){
        const y=gesture.start+(gesture.end-gesture.start)*progress;
        await command('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:gesture.x,y}]});
      }
      await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }else{
      await command('Input.dispatchMouseEvent',{type:'mouseWheel',x:gesture.x,y:gesture.start,deltaX:0,deltaY:240});
    }
    await waitFor(element(floor+' summary')+'.getBoundingClientRect().top < '+(gesture.summaryY-12));
    assert.ok(Math.abs((await evaluate(element('footer form')+'.getBoundingClientRect().top'))-atTop)<=1);
  }finally{
    await setHeight(height);
    await evaluate(element(floor)+'.open=false');
  }
}
