import assert from 'node:assert/strict'

// Input goes through hit testing so a hidden rail, closed sheet or obscured button cannot pass.
export function navigation({command,evaluate,waitFor}){
  const element=s=>'document.querySelector('+JSON.stringify(s)+')'
  async function press(expression){
    await waitFor('Boolean('+expression+') && !('+expression+').disabled && !('+expression+').closest("[inert]")')
    const point=await evaluate(`(async()=>{
      const el=(${expression});
      el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
      let previous;
      for(let frame=0;frame<60;frame++){
        await new Promise(resolve=>requestAnimationFrame(resolve));
        const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
        if(r.width && r.height && previous?.x===x && previous.y===y && el.contains(document.elementFromPoint(x,y))){
          return {x,y,mobile:matchMedia('(max-width:800px)').matches};
        }
        previous={x,y};
      }
      throw Error('Control has no stable, reachable point: '+el.textContent);
    })()`)
    const {x,y}=point;
    if(point.mobile){
      await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]})
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))')
      await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    }else{
      await command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x,y})
      await command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x,y})
    }
  }
  async function view(name){
    if(name==='chats'){
      await view('chat')
      if(await evaluate("matchMedia('(max-width:800px)').matches"))await press(element('#history-toggle'))
      await waitFor(element('.archive-panel')+'.checkVisibility()')
      return
    }
    const target='[data-view="'+name+'"]'
    if(await evaluate('Boolean('+element(target)+'.closest("dialog:not([open])"))')){
      await press(element('#more-sections'))
      await waitFor('Boolean('+element(target)+'.closest("dialog:modal"))')
      await evaluate(`Promise.all(document.querySelector('#section-sheet').getAnimations().map(animation=>animation.finished)).then(()=>true)`)
    }
    await press(element(target))
    await waitFor(element(target)+'.hasAttribute("aria-current") && !document.querySelector("#section-sheet[open]")')
  }
  return {press,click:s=>press(element(s)),view}
}

export async function checkSectionNavigation({command,evaluate,waitFor,view,click,width,height}){
  const current=page=>'Boolean(document.querySelector(\'[data-view="'+page+'"][aria-current]\'))'
  const extra=['pending','promises','transactions','documents']
  async function archiveVisible(visible){
    await waitFor('Boolean(document.querySelector(".archive-panel")?.checkVisibility())==='+visible)
    assert.equal(await evaluate('document.querySelector("[data-view=chats]")===null'),true)
  }
  async function historyStep(offset,expected){
    const history=await command('Page.getNavigationHistory',{})
    const entry=history.entries[history.currentIndex+offset]
    assert.equal(new URL(entry.url).hash,'#'+expected)
    await command('Page.navigateToHistoryEntry',{entryId:entry.id})
    await waitFor('location.hash==='+JSON.stringify('#'+expected)+' && '+current(expected))
  }
  async function changeWidth(w,h){
    await command('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:w<=800})
    await command('Emulation.setTouchEmulationEnabled',w<=800?{enabled:true,maxTouchPoints:1}:{enabled:false})
    await waitFor('innerWidth==='+w)
  }
  async function escape(){
    for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
  }
  if(width>800){
    assert.equal(await evaluate('document.querySelectorAll(\'nav[aria-label="Разделы"] [data-view]\').length'),6)
    await changeWidth(320,720)
  }
  await waitFor('document.querySelector("#more-sections")?.checkVisibility()')
  const layout=await evaluate(`(()=>{const nav=document.querySelector('nav[aria-label="Разделы"]');
    const r=nav.getBoundingClientRect();return {routes:[...nav.querySelectorAll('[data-view]')].map(b=>b.dataset.view),
      bottom:r.bottom,width:r.width,viewport:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth}})()`)
  assert.deepEqual(layout.routes.sort(),['chat','overview'])
  assert.ok(Math.abs(layout.height-layout.bottom)<=2 && layout.width<=layout.viewport+1 && layout.scrollWidth<=layout.viewport)

  await evaluate("location.hash='chats'")
  await waitFor("location.hash==='#chat/history' && !document.querySelector('#chat-archive').hidden")
  await waitFor('document.querySelector(".archive-entry")')
  await archiveVisible(true)
  assert.equal(await evaluate("document.querySelector('#history-toggle').getAttribute('aria-expanded')"),'true')
  await click('#history-toggle')
  await archiveVisible(false)
  assert.equal(await evaluate("document.querySelector('#history-toggle').getAttribute('aria-expanded')"),'false')
  await click('#history-toggle')
  await waitFor("location.hash==='#chat/history' && !document.querySelector('#chat-archive').hidden")
  await evaluate('history.back()')
  await waitFor("location.hash==='#chat' && document.querySelector('#chat-archive').hidden")
  await evaluate('history.forward()')
  await waitFor("location.hash==='#chat/history' && !document.querySelector('#chat-archive').hidden")
  await click('#history-toggle')
  await waitFor("location.hash==='#chat' && document.querySelector('#chat-archive').hidden")
  await click('#more-sections')
  await waitFor('document.querySelector("#section-sheet[open]") && document.querySelector("#more-sections").getAttribute("aria-expanded")==="true"')
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#section-sheet [data-view]")].map(b=>b.dataset.view).sort()'),extra.slice().sort())
  await escape()
  await waitFor('!document.querySelector("#section-sheet[open]") && document.activeElement.id==="more-sections"')
  await click('#more-sections')
  await waitFor('document.querySelector("#section-sheet[open]")')
  const bounds=await evaluate('document.querySelector("#section-sheet").getBoundingClientRect().toJSON()')
  assert.ok(bounds.top>2)
  await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:16,y:Math.max(1,Math.floor(bounds.top/2))}]})
  await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
  await waitFor('!document.querySelector("#section-sheet[open]") && document.querySelector("#more-sections").getAttribute("aria-expanded")==="false"')
  await evaluate('document.querySelector("#more-sections").focus()')
  for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:type==='keyDown'?'\r':''})
  await waitFor('document.querySelector("#section-sheet[open]") && document.querySelector("#section-sheet").contains(document.activeElement)')
  await historyStep(-1,'chat')
  await waitFor('!document.querySelector("#section-sheet[open]")')
  await historyStep(1,'chat')
  await waitFor('document.querySelector("#section-sheet[open]")')
  await escape()
  await waitFor('!document.querySelector("#section-sheet[open]")')
  for(const name of extra){
    await view(name)
    await archiveVisible(false)
    assert.equal(await evaluate('document.querySelector("#more-sections").getAttribute("aria-current")'),'location')
  }
  await historyStep(-1,'transactions')
  await historyStep(1,'documents')
  await archiveVisible(false)
  await click('#more-sections')
  await waitFor('document.querySelector("#section-sheet[open]")')
  if(width>800){
    await changeWidth(width,height)
    await waitFor('!document.querySelector("#section-sheet[open]") && document.querySelectorAll(\'nav[aria-label="Разделы"] [data-view]\').length===6')
    assert.equal(await evaluate(current('documents')),true)
    await view('pending');await archiveVisible(false)
    await view('chat');await archiveVisible(true)
    assert(await evaluate("document.querySelector('#chat-archive').getBoundingClientRect().right<=document.querySelector('.chat-scroll').getBoundingClientRect().left"))
    assert(await evaluate("document.querySelector('.chat-scroll').checkVisibility()"))
  }else{
    await click('#close-sections')
    await waitFor('!document.querySelector("#section-sheet[open]")')
  }
}
