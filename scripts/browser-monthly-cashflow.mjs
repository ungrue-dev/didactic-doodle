import assert from 'node:assert/strict'

const compact=text=>text.replace(/\s/gu,'')
const format=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2})
const money=minor=>compact(format.format(minor/100))
const cards='#dashboard .account-forecast'
const active=cards+':not([inert])'
const previousButton='[data-account-prev]',nextButton='[data-account-next]'
const element=selector=>'document.querySelector('+JSON.stringify(selector)+')'

// Called inside Chromium for either the top-level page or the embedded document.
function readCard(doc){
  const card=doc.querySelector('#dashboard .account-forecast:not([inert])')
  const view=doc.defaultView,root=doc.documentElement
  const current=card.querySelector('.account-balance-panel'),projection=card.querySelector('.account-projection-panel')
  const viewport=doc.querySelector('.account-carousel-viewport').getBoundingClientRect()
  const metrics=node=>{
    const rect=node.getBoundingClientRect(),style=view.getComputedStyle(node)
    return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,background:style.backgroundColor}
  }
  const amount=current.querySelector('.account-current .amount'),estimate=projection.querySelector('.cashflow-value .large-value')
  return {
    id:card.dataset.accountId, width:root.clientWidth,scrollWidth:root.scrollWidth,x:view.scrollX,
    mainWidth:doc.querySelector('main').clientWidth,mainScrollWidth:doc.querySelector('main').scrollWidth,
    viewport:{left:viewport.left,right:viewport.right},card:metrics(card),current:metrics(current),projection:metrics(projection),
    currentText:amount.textContent,forecastText:estimate.textContent,
    currentSize:parseFloat(view.getComputedStyle(amount).fontSize),forecastSize:parseFloat(view.getComputedStyle(estimate).fontSize),
    currency:current.querySelector('.account-currency').textContent,name:current.querySelector('h2').textContent,
    chartInside:!!projection.querySelector('svg.cashflow-plot'),amounts:[metrics(amount),metrics(estimate)]
  }
}

function checkCard(state,account,series,width){
  assert.equal(state.id,account.id)
  assert.equal(state.name,account.name)
  assert.equal(state.currency,account.currency)
  assert.equal(compact(state.currentText),money(account.balanceMinor)+account.currency,account.name+' current bank balance')
  assert.equal(compact(state.forecastText),money(series.days.at(-1).projectedCloseMinor)+account.currency,account.name+' closing forecast')
  assert.ok(state.currentSize>state.forecastSize,account.name+' current balance must be more prominent')
  assert.ok(state.current.bottom<=state.projection.top+1 && state.chartInside,account.name+' separate panels')
  if(width!==undefined)assert.equal(state.width,width,account.name+' layout viewport')
  assert.ok(state.scrollWidth<=state.width+1 && state.mainScrollWidth<=state.mainWidth+1,account.name+' horizontal page overflow')
  assert.equal(state.x,0)
  for(const panel of [state.current,state.projection])assert.equal(panel.background,'rgb(255, 255, 255)')
  for(const rect of [state.card,state.current,state.projection,...state.amounts]){
    assert.ok(rect.right>rect.left && rect.left>=Math.max(-1,state.viewport.left-1) &&
      rect.right<=Math.min(state.width+1,state.viewport.right+1),account.name+' content outside active slide')
  }
}

async function touchDrag(command,evaluate,point,offsets,onMove){
  await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]})
  try{
    for(const delta of offsets){
      await command('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:point.x+delta.x,y:point.y+delta.y}]})
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))')
      if(onMove)await onMove()
    }
  }finally{await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})}
}

// Drag to the physical edges, beyond the chart's padding. Inspect the document
// while the finger is down as well as after each slide has settled.
async function checkCompactSlides({command,evaluate,waitFor,open,model,width,embedded=false}){
  const doc=embedded?'document.querySelector("iframe").contentDocument':'document'
  const inPage=code=>'((doc)=>{'+code+'})('+doc+')'
  const view=inPage("const c=doc.querySelector('#dashboard .account-forecast:not([inert])'), v=doc.querySelector('.account-carousel-viewport'); return c && v && Math.abs(c.getBoundingClientRect().left-v.getBoundingClientRect().left)<1 && c.dataset.accountId")
  const frameLeft=embedded?await evaluate('document.querySelector("iframe").getBoundingClientRect().left'):0
  async function check(index){
    await waitFor(view+'==='+JSON.stringify(open[index].id))
    const series=model.accounts.find(row=>row.accountId===open[index].id)
    const snapshot=await evaluate('('+readCard+')('+doc+')')
    checkCard(snapshot,open[index],series,width)
  }
  async function drag(direction){
    const point=await evaluate(inPage(`
      const v=doc.querySelector('.account-carousel-viewport'), plot=v.querySelector('.account-forecast:not([inert]) .cashflow-plot')
      plot.scrollIntoView({block:'center',behavior:'instant'})
      const r=plot.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2
      if(!v.contains(doc.elementFromPoint(x,y)))throw Error('Chart cannot receive an edge swipe')
      const host=doc.defaultView.frameElement?.getBoundingClientRect()
      return {x:x+(host?.left||0),y:y+(host?.top||0)}
    `))
    const end=frameLeft+(direction<0?2:width-2)
    const offsets=[0.35,0.7,1].map(factor=>({x:(end-point.x)*factor,y:0}))
    await touchDrag(command,evaluate,point,offsets,async()=>{
      const widthState=await evaluate(inPage(`const root=doc.documentElement, win=doc.defaultView;
        return [root.clientWidth,root.scrollWidth,win.scrollX,win.visualViewport.width,win.visualViewport.offsetLeft]`))
      assert.equal(widthState[0],width,'layout viewport during swipe')
      assert.ok(widthState[1]<=width+1 && widthState[2]===0 && widthState[3]<=width+1 && widthState[4]===0,
        'viewport shifted during swipe: '+JSON.stringify(widthState))
    })
  }
  await check(0)
  const scroll=await evaluate(inPage(`const root=doc.scrollingElement, main=doc.querySelector('main');
    const before=main.scrollTop;
    main.scrollTo({top:main.scrollHeight,behavior:'instant'});
    const result={height:root.clientHeight,scrollHeight:root.scrollHeight,outerScroll:root.scrollTop,
      mainScrolled:main.scrollTop>0,mainEnd:main.scrollTop+main.clientHeight,mainHeight:main.scrollHeight};
    main.scrollTo({top:before,behavior:'instant'});
    return result`))
  assert.ok(scroll.scrollHeight<=scroll.height+1 && scroll.outerScroll===0,'extra scrollable space outside mobile main: '+JSON.stringify(scroll))
  assert.ok(scroll.mainScrolled && Math.abs(scroll.mainEnd-scroll.mainHeight)<=1,'last dashboard row must be reachable inside main')
  await drag(1);await check(0)
  for(let i=1;i<open.length;i++){await drag(-1);await check(i)}
  await drag(-1);await check(open.length-1)
  for(let i=open.length-2;i>=0;i--){await drag(1);await check(i)}
}

// Serve just the test host through CDP. The iframe, its security policy, static
// assets and bank traffic all come from the normal /embed HTTP route.
export async function checkEmbeddedForecast({evaluate,waitFor,command,ws,url,width}){
  const host=url+'/browser-test-forecast-host'
  const html='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Forecast host</title><style>*{box-sizing:border-box}body{margin:0}iframe{display:block;width:100%;height:100dvh;border:0}</style><iframe src="/embed" title="Бизнес-банк"></iframe>'
  await command('Fetch.enable',{patterns:[{urlPattern:host,resourceType:'Document'}]})
  let listener
  try{
    const fulfilled=new Promise((resolve,reject)=>{
      listener=event=>{
        const packet=JSON.parse(event.data)
        if(packet.method!=='Fetch.requestPaused' || packet.params.request.url!==host)return
        command('Fetch.fulfillRequest',{requestId:packet.params.requestId,responseCode:200,
          responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'}],body:Buffer.from(html).toString('base64')}).then(resolve,reject)
      }
      ws.addEventListener('message',listener)
    })
    await Promise.all([fulfilled,command('Page.navigate',{url:host})])
  }finally{
    ws.removeEventListener('message',listener)
    await command('Fetch.disable',{})
  }
  const frame='document.querySelector("iframe")'
  await waitFor(frame+'?.contentDocument?.querySelector(".account-forecast .cashflow-plot")')
  assert.equal(await evaluate(frame+'.contentWindow.location.pathname'),'/embed')
  const overview=await evaluate(frame+`.contentWindow.fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'getOverview'})}).then(r=>r.json())`)
  const open=overview.accounts.filter(account=>account.status!=='closed')
  assert.equal(open.length,3)
  await checkCompactSlides({evaluate,waitFor,command,width,open,model:overview.monthlyCashflow,embedded:true})
  // A banking host can allocate less space than the phone's physical screen.
  await evaluate(frame+'.style.width="320px"')
  await waitFor(frame+'.contentDocument.documentElement.clientWidth===320')
  await checkCompactSlides({evaluate,waitFor,command,width:320,open,model:overview.monthlyCashflow,embedded:true})
  const hostWidth=await evaluate('[innerWidth,document.documentElement.scrollWidth,scrollX]')
  assert.deepEqual(hostWidth,[width,width,0])
}

// Compare the rendered accounts, selected dates and money with the bank in this browser session.
export async function checkMonthlyCashflow({evaluate,waitFor,command,api,kind,capture,press}){
  const overview=await api({action:'getOverview'})
  const model=overview.monthlyCashflow
  assert(!Object.hasOwn(overview,'taxes'))
  assert(!Object.hasOwn(model,'taxAccountId'))
  const open=overview.accounts.filter(account=>account.status!=='closed')
  const ids=open.map(account=>account.id)
  assert.deepEqual(ids.toSorted(),['main','reserve','usd'])
  assert.deepEqual(model.accounts.map(row=>row.accountId).toSorted(),ids.toSorted())
  await waitFor(`document.querySelectorAll('${cards} [role=slider]').length===${ids.length}`)
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${cards}'),node=>node.dataset.accountId)`),ids)
  assert.equal(await evaluate("Boolean(document.querySelector('#dashboard .currency-options'))"),false)

  const dates=()=>evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('${cards}'),node=>[node.dataset.accountId,node.querySelector('time').dateTime]))`)
  async function showing(index){
    await waitFor(`document.querySelector('${active}')?.dataset.accountId===${JSON.stringify(ids[index])}`)
    assert.equal(await evaluate(`document.querySelectorAll('${active}').length`),1)
    assert.equal(await evaluate("document.querySelector('.account-carousel-count').textContent.trim()"),(index+1)+' из '+ids.length)
    for(const [selector,disabled] of [[previousButton,index===0],[nextButton,index===ids.length-1]]){
      const button=await evaluate(element(selector)+'.getAttribute("aria-disabled")')
      assert.equal(button==='true',disabled)
    }
    await waitFor(`Math.abs(document.querySelector('${active}').getBoundingClientRect().left -
      document.querySelector('.account-carousel-viewport').getBoundingClientRect().left)<1`)
    assert.equal(await evaluate(`document.querySelectorAll('${cards}[inert]').length`),ids.length-1)
  }
  async function swipe(dx,dy,returnToStart=false){
    const point=await evaluate(`(()=>{const stage=document.querySelector('${active} .cashflow-plot');stage.scrollIntoView({block:'center',behavior:'instant'});
      const r=stage.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
    const positions=returnToStart?[1,2,3,4,5,4,3,2,1,0]:[1,2,3,4,5]
    await touchDrag(command,evaluate,point,positions.map(i=>({x:dx*i/5,y:dy*i/5})))
  }
  async function revisit(){
    await evaluate("window.previousForecast=document.querySelector('#dashboard').firstElementChild")
    for(const route of ['chats','overview']){
      const tab=element('[data-view="'+route+'"]')
      await evaluate(tab+'.click()')
      await waitFor(`document.body.dataset.page==='${route}'`)
    }
    await waitFor('!window.previousForecast.isConnected')
  }
  async function checkGeometry(){
    const violations=await evaluate(`(()=>{
      const failures=[],right=document.documentElement.clientWidth;
      if(document.documentElement.scrollWidth>right+1)failures.push('page overflow');
      for(const card of document.querySelectorAll('${active}')){
        for(const node of [card,...card.querySelectorAll('h2,.large-value,.account-current,.cashflow-scale,.cashflow-dates,.cashflow-day dd,svg')]){
          const rect=node.getBoundingClientRect(),bounds=card.getBoundingClientRect();
          if(!rect.width || rect.left < Math.max(-1,bounds.left-1) || rect.right > Math.min(right+1,bounds.right+1))failures.push(card.dataset.accountId+' '+node.tagName);
        }
        const svg=card.querySelector('svg.cashflow-plot'),box=svg.viewBox.baseVal;
        for(const path of svg.querySelectorAll('.cashflow-actual,.cashflow-forecast,.cashflow-debit,.cashflow-credit')){
          const b=path.getBBox();
          if(b.x<box.x-0.1 || b.y<box.y-0.1 || b.x+b.width>box.width+0.1 || b.y+b.height>box.height+0.1)failures.push(card.dataset.accountId+' '+path.getAttribute('class'));
        }
      }
      return failures
    })()`)
    assert.deepEqual(violations,[])
  }
  const captureAtTop=async label=>{
    await evaluate('window.scrollTo({top:0,behavior:"instant"})')
    await evaluate("Promise.all(Array.from(document.querySelectorAll('.cashflow-plot')).flatMap(plot=>plot.getAnimations().map(animation=>animation.finished))).then(()=>true)")
    await capture(label)
  }
  await showing(0)
  assert.equal(await evaluate(element(previousButton)+'.getAttribute("aria-label")'),'Предыдущий счёт')
  assert.equal(await evaluate(element(nextButton)+'.getAttribute("aria-label")'),'Следующий счёт')
  await evaluate(element(nextButton)+'.focus()')
  for(const [key,keyCode,index] of [['End',35,ids.length-1],['ArrowLeft',37,ids.length-2],['Home',36,0]]){
    for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:keyCode})
    await showing(index)
  }
  await checkGeometry()
  if(kind==='desktop'){
    const point=await evaluate(`(()=>{const v=document.querySelector('.account-carousel-viewport');
      v.scrollIntoView({block:'center',behavior:'instant'});const r=v.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+70}})()`)
    const wheel=deltaX=>command('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX,deltaY:0})
    await wheel(24)
    await waitFor(`document.querySelector('.account-carousel-track').getBoundingClientRect().left <
      document.querySelector('.account-carousel-viewport').getBoundingClientRect().left-10`)
    await wheel(46)
    await wheel(80) // Momentum within this gesture must not advance a second account.
    await showing(1)
    await wheel(-85)
    await showing(0)
  }
  await captureAtTop('account-forecasts')
  if(kind==='mobile'){
    try{
      await command('Emulation.setDeviceMetricsOverride',{width:320,height:640,deviceScaleFactor:1,mobile:true})
      await captureAtTop('account-forecasts-320')
      await checkCompactSlides({command,evaluate,waitFor,open,model,width:320})
    }finally{
      await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
    }
  }

  for(const [i,accountId] of ids.entries()){
    if(i>0)await press(element(nextButton))
    await showing(i);await checkGeometry()
    const {currency,days,currentBalanceMinor}=model.accounts.find(series=>series.accountId===accountId)
    const account=open.find(row=>row.id===accountId)
    const card=cards+'[data-account-id="'+accountId+'"]'
    const node=selector=>element(card+' '+selector)
    const slider=node('[role=slider]')
    const content=selector=>evaluate(node(selector)+'.textContent')
    assert.equal(await content('h2'),account.name)
    assert.equal(await content('.account-currency'),currency)
    assert.equal(await evaluate(slider+'.getAttribute("aria-label")'),'День месяца · '+account.name)
    checkCard(await evaluate('('+readCard+')(document)'),account,model.accounts.find(row=>row.accountId===accountId),kind==='mobile'?390:undefined)
    for(const [selector,field] of [['.cashflow-actual','actualCloseMinor'],['.cashflow-forecast','projectedCloseMinor']]){
      const {path,dashes}=await evaluate(`(()=>{const line=${node(selector)};return {path:line.getAttribute('d'),dashes:getComputedStyle(line).strokeDasharray}})()`)
      const daily=days.filter(day=>Number.isSafeInteger(day[field]))
      assert.equal(dashes,'none')
      assert.doesNotMatch(path,/[HV]/u)
      const [start,...curves]=path.split(' C')
      assert.equal(curves.length,daily.length-1)
      let prevY=Number(start.split(' ').at(-1))
      for(const segment of curves){
        const [,controlY1,,controlY2,,endY]=segment.split(' ').map(Number)
        const low=Math.min(prevY,endY),high=Math.max(prevY,endY)
        assert.ok([controlY1,controlY2].every(y=>y>=low && y<=high),'balance wave overshoots a daily close')
        prevY=endY
      }
    }
    if(days.some(day=>[day.actualCloseMinor,day.projectedCloseMinor].some(value=>Number.isSafeInteger(value) && value<0))){
      assert.match(await content('.cashflow-scale'),/[−-]/u,account.name+' negative balance scale')
    }
    const previous=await dates()
    async function checkDay(index){
      const day=days[index]
      const expectedDates={...previous,[accountId]:day.date}
      assert.deepEqual(await dates(),expectedDates,account.name+' independent day '+day.date)
      const details=await evaluate(`Object.fromEntries(Array.from(${node('.cashflow-day')}.querySelectorAll('dl>div'),row=>[row.querySelector('dt').textContent,[...row.querySelectorAll('dd')].map(e=>e.textContent)]))`)
      for(const [label,fact,forecast] of [
        ['Поступления',day.actualIncomingMinor,day.expectedIncomingMinor],['Оплаты',day.actualOutgoingMinor,day.estimatedOutgoingMinor],
        ['Остаток',day.actualCloseMinor,day.projectedCloseMinor],
      ]){
        const amounts=[...(day.actualCloseMinor===null?[]:[fact]),...(day.projectedCloseMinor===null?[]:[forecast])]
        assert.deepEqual(details[label].map(compact),amounts.map(money),account.name+' '+day.date+' '+label)
      }
      assert(!Object.hasOwn(details,'Налог'))
      assert.equal(await evaluate(slider+'.getAttribute("aria-valuenow")'),String(index+1))
    }
    async function key(key,keyCode){
      await evaluate(slider+'.focus()')
      for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:keyCode})
    }
    await checkDay(days.findIndex(day=>day.date===model.today))
    const last=days.length-1
    await key('End',35);await checkDay(last)
    await key('ArrowLeft',37);await checkDay(last-1)
    await key('Home',36);await checkDay(0)
    const point=await evaluate(`(()=>{const el=${node('.cashflow-plot')};el.scrollIntoView({block:'center',behavior:'instant'});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
    if(kind==='desktop')await command('Input.dispatchMouseEvent',{type:'mouseMoved',...point})
    else{
      await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]})
      await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    }
    const dayShown=(await dates())[accountId]
    const mid=days.findIndex(day=>day.date===dayShown)
    await checkDay(mid)
    assert.ok(Math.abs(mid-last/2)<=0.5)
    if(i===1){
      await key('End',35);await checkDay(last)
    }else if(i===2){
      await key('Home',36);await checkDay(0)
    }
    let projected=currentBalanceMinor
    for(const day of days.filter(row=>row.date>=model.today)){
      assert(!Object.hasOwn(day,'taxDueMinor'))
      projected+=day.expectedIncomingMinor-day.estimatedOutgoingMinor
      assert.equal(day.projectedCloseMinor,projected,account.name+' '+day.date)
    }
  }
  const selectedDates=await dates()
  await press(element(previousButton));await showing(1)
  assert.deepEqual(await dates(),selectedDates)
  if(kind!=='desktop'){
    await swipe(75,0,true);await showing(1);assert.deepEqual(await dates(),selectedDates)
    await swipe(0,55);await showing(1);assert.deepEqual(await dates(),selectedDates)
    await swipe(74,0);await showing(0);assert.deepEqual(await dates(),selectedDates)
    await swipe(-74,0);await showing(1);assert.deepEqual(await dates(),selectedDates)
  }
  await revisit();await showing(1)
  assert.deepEqual(await dates(),selectedDates)
  const [main,reserve]=['main','reserve'].map(id=>model.accounts.find(row=>row.accountId===id))
  assert.equal(main.currency,reserve.currency)
  assert.notDeepEqual(main.days.map(day=>day.projectedCloseMinor),reserve.days.map(day=>day.projectedCloseMinor))
  const unassigned=await evaluate("Array.from(document.querySelectorAll('#dashboard .unassigned-amount'),e=>[e.dataset.currency,e.textContent])")
  assert.deepEqual(unassigned.map(([currency,value])=>[currency,compact(value)]),model.unassigned.filter(row=>row.expectedIncomingMinor>0).map(row=>[row.currency,money(row.expectedIncomingMinor)+row.currency]))
  assert.equal(await evaluate("document.querySelector('header .header-brand strong')?.textContent.trim()"),'VADAROD')
  assert.doesNotMatch(await evaluate("document.querySelector('header .header-brand').textContent"),/прототип модуля/iu)
  assert.equal(await evaluate("Boolean(document.querySelector('.tax-panel,.tax-dialog,.forecast-basis'))"),false)
  assert.doesNotMatch(await evaluate("document.querySelector('#dashboard').innerText"),/налог|ожидаемые оплаты — оценка|дисклеймер/iu)
  // The seeded bank exposes three open accounts. Limit its real HTTP response to
  // exercise normal dashboard navigation for customers with one or zero accounts.
  await evaluate(`window.forecastFetch=window.fetch;window.forecastAccountCount=1;
    window.fetch=async (url,options)=>{
      const response=await window.forecastFetch(url,options);
      if(url!=='/api/chat' || JSON.parse(options.body).action!=='getOverview' || !response.ok)return response;
      const data=await response.json();
      data.accounts=data.accounts.filter(a=>a.status==='open').slice(0,window.forecastAccountCount);
      const ids=new Set(data.accounts.map(a=>a.id));
      data.monthlyCashflow.accounts=data.monthlyCashflow.accounts.filter(a=>ids.has(a.accountId));
      return Response.json(data);
    };`)
  try{
    await revisit()
    await waitFor(`document.querySelectorAll('${cards}').length===1 && document.querySelector('${active} [role=slider]')`)
    assert.equal(await evaluate(element(active)+'.dataset.accountId'),ids[0])
    assert.equal(await evaluate("[...document.querySelectorAll('[data-account-prev],[data-account-next]')].filter(el=>el.checkVisibility() && !el.disabled && el.getAttribute('aria-disabled')!=='true').length"),0)
    await evaluate('window.forecastAccountCount=0')
    await revisit()
    await waitFor("document.querySelector('#dashboard')?.textContent.includes('Открытых счетов нет')")
    assert.equal(await evaluate(`document.querySelectorAll('${cards}').length`),0)
    assert.equal(await evaluate("document.querySelectorAll('#dashboard [data-account-prev],#dashboard [data-account-next]').length"),0)
  }finally{
    await evaluate('window.fetch=window.forecastFetch;delete window.forecastFetch;delete window.forecastAccountCount;true')
    await revisit()
    await waitFor(`document.querySelectorAll('${cards}').length===${ids.length}`)
  }
  await evaluate(`new Promise(resolve=>{
    document.documentElement.scrollTo({top:0,behavior:'instant'})
    document.querySelector('main').scrollTo({top:0,behavior:'instant'})
    requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))
  })`)
}
