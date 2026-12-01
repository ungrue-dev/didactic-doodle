import assert from 'node:assert/strict';

// Hold the last row of the expanded list while first-page metadata is refreshed.
// Both the physical pointer target and the additional page must survive the round trip.
export async function checkArchiveRefresh({command,evaluate,waitFor,width,chatId}){
  const before=await evaluate(`(()=>{
    const buttons=document.querySelectorAll('.archive-entry'),button=buttons[buttons.length-1];
    window.pressedArchiveEntry=button;
    button.scrollIntoView({block:'center',behavior:'instant'});
    const r=button.getBoundingClientRect();
    return {count:buttons.length,x:r.left+r.width/2,y:r.top+r.height/2};
  })()`);
  const point={x:before.x,y:before.y};
  if(width<=800){
    await command('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
    await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
  }else await command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
  try{
    await evaluate('document.querySelector(".archive-panel").dispatchEvent(new Event("archive-updated"))');
    assert(await evaluate('window.pressedArchiveEntry.isConnected'),'The pressed archive row disappeared during refresh');
    await waitFor('!document.querySelector(".archive-more").disabled');
    assert.equal(await evaluate('document.querySelectorAll(".archive-entry").length'),before.count);
    assert(await evaluate('window.pressedArchiveEntry===document.querySelector(".archive-panel li:last-child .archive-entry")'));
  }finally{
    if(width<=800){
      await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await command('Emulation.setTouchEmulationEnabled',{enabled:false});
    }else await command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
    await evaluate('delete window.pressedArchiveEntry');
  }
  await waitFor('location.hash==="#chat" && localStorage.getItem("vadarod.activeChat")==='+JSON.stringify(chatId));
}
