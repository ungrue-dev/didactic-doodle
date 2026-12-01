import assert from 'node:assert/strict'

const compact=text=>text.replace(/\s/gu,'')
const format=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2})
const money=minor=>compact(format.format(minor/100))
const cards='#dashboard .account-forecast'
const element=selector=>'document.querySelector('+JSON.stringify(selector)+')'

// Compare the rendered accounts, selected dates and money with the bank in this browser session.
export async function checkMonthlyCashflow({evaluate,waitFor,command,api,kind,capture}){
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
  async function checkGeometry(){
    const violations=await evaluate(`(()=>{
      const failures=[],right=document.documentElement.clientWidth;
      if(document.documentElement.scrollWidth>right+1)failures.push('page overflow');
      for(const card of document.querySelectorAll('${cards}')){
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
  await checkGeometry()
  await captureAtTop('account-forecasts')
  if(kind==='mobile'){
    try{
      await command('Emulation.setDeviceMetricsOverride',{width:320,height:640,deviceScaleFactor:1,mobile:true})
      await checkGeometry()
      await captureAtTop('account-forecasts-320')
    }finally{
      await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
    }
  }

  for(const series of model.accounts){
    const {accountId,currency,days}=series
    const account=open.find(row=>row.id===accountId)
    const card=cards+'[data-account-id="'+accountId+'"]'
    const node=selector=>element(card+' '+selector)
    const slider=node('[role=slider]')
    const content=selector=>evaluate(node(selector)+'.textContent')
    assert.equal(await content('h2'),account.name)
    assert.equal(await content('.account-currency'),currency)
    assert.equal(await evaluate(slider+'.getAttribute("aria-label")'),'День месяца · '+account.name)
    assert.equal(compact(await content('.account-current .amount')),money(account.balanceMinor)+currency)
    assert.equal(compact(await content('.large-value')),money(days.at(-1).projectedCloseMinor)+currency)
    assert.equal(await evaluate(`Boolean(${node('.cashflow-actual')} && ${node('.cashflow-forecast')})`),true)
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
      await command('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1})
      await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]})
      await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
      await command('Emulation.setTouchEmulationEnabled',{enabled:false})
    }
    const dayShown=(await dates())[accountId]
    const mid=days.findIndex(day=>day.date===dayShown)
    await checkDay(mid)
    assert.ok(Math.abs(mid-last/2)<=0.5)
    let projected=series.currentBalanceMinor
    for(const day of days.filter(row=>row.date>=model.today)){
      assert(!Object.hasOwn(day,'taxDueMinor'))
      projected+=day.expectedIncomingMinor-day.estimatedOutgoingMinor
      assert.equal(day.projectedCloseMinor,projected,account.name+' '+day.date)
    }
  }
  const [main,reserve]=['main','reserve'].map(id=>model.accounts.find(row=>row.accountId===id))
  assert.equal(main.currency,reserve.currency)
  assert.notDeepEqual(main.days.map(day=>day.projectedCloseMinor),reserve.days.map(day=>day.projectedCloseMinor))
  const unassigned=await evaluate("Array.from(document.querySelectorAll('#dashboard .unassigned-amount'),e=>[e.dataset.currency,e.textContent])")
  assert.deepEqual(unassigned.map(([currency,value])=>[currency,compact(value)]),model.unassigned.filter(row=>row.expectedIncomingMinor>0).map(row=>[row.currency,money(row.expectedIncomingMinor)+row.currency]))
  assert.equal(await evaluate("document.querySelector('header .header-brand strong')?.textContent.trim()"),'VADAROD')
  assert.doesNotMatch(await evaluate("document.querySelector('header .header-brand').textContent"),/прототип модуля/iu)
  assert.equal(await evaluate("Boolean(document.querySelector('.tax-panel,.tax-dialog,.forecast-basis'))"),false)
  assert.doesNotMatch(await evaluate("document.querySelector('#dashboard').innerText"),/налог|ожидаемые оплаты — оценка|дисклеймер/iu)
  await evaluate('window.scrollTo(0,0)')
}
