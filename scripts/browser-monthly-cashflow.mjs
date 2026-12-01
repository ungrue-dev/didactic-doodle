import assert from 'node:assert/strict'

const compact=text=>text.replace(/\s/gu,'')
const format=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2})
const money=minor=>compact(format.format(minor/100))
const cards='#dashboard .account-forecast'
const element=selector=>'document.querySelector('+JSON.stringify(selector)+')'

// Compare the rendered accounts, selected dates and money with the bank in this browser session.
export async function checkMonthlyCashflow({evaluate,waitFor,command,api,kind,capture}){
  let overview=await api({action:'getOverview'})
  if(!overview.taxes.supported){
    const taxes=overview.taxes
    await api({action:'setTaxes',version:taxes.version,inputs:{...taxes.inputs,regime:'income-tax',year:2026,quarter:4}})
    await evaluate('document.querySelector("[data-view=overview]").click()')
    overview=await api({action:'getOverview'})
    await waitFor("document.querySelector('.tax-panel')?.textContent.includes('Ставка · '+"+overview.taxes.ratePercent+"+'%')")
  }
  const {monthlyCashflow:model,taxes}=overview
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
      if(day.projectedCloseMinor!==null)assert.equal(compact(details['Налог'].at(-1)),series.taxKnown?money(day.taxDueMinor):'Неучтён')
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
    if(accountId!==model.taxAccountId)assert.ok(days.every(day=>(day.taxDueMinor??0)===0),account.name+' includes another account’s tax')
  }
  const [main,reserve]=['main','reserve'].map(id=>model.accounts.find(row=>row.accountId===id))
  assert.equal(main.currency,reserve.currency)
  assert.notDeepEqual(main.days.map(day=>day.projectedCloseMinor),reserve.days.map(day=>day.projectedCloseMinor))
  const unassigned=await evaluate("Array.from(document.querySelectorAll('#dashboard .unassigned-amount'),e=>[e.dataset.currency,e.textContent])")
  assert.deepEqual(unassigned.map(([currency,value])=>[currency,compact(value)]),model.unassigned.filter(row=>row.expectedIncomingMinor>0).map(row=>[row.currency,money(row.expectedIncomingMinor)+row.currency]))
  assert.match(await evaluate("document.querySelector('#dashboard .forecast-basis').innerText"),/оплаты.{0,8}оценка по истории/iu)
  await evaluate("document.querySelector('.tax-panel summary').click()")
  const panel=await evaluate("document.querySelector('.tax-panel').innerText")
  assert.match(panel,new RegExp('Ставка\\s*·\\s*'+taxes.ratePercent+'%'))
  assert.match(panel,/Платёж за квартал/u)
  const amount=await evaluate("document.querySelector('.tax-panel dl dd').innerText")
  const taxAmount=new Intl.NumberFormat('ru-RU',{style:'currency',currency:taxes.currency}).format(taxes.dueMinor/100)
  assert.equal(compact(amount),compact(taxAmount))
  assert.doesNotMatch(panel,/источник|НЦПИ|nalog\.gov\.by/iu)
  assert.equal(await evaluate("document.querySelectorAll('.tax-panel a').length"),0)
  await evaluate("[...document.querySelectorAll('.tax-panel button')].find(b=>b.textContent==='Изменить налоговые данные').click()")
  await waitFor('document.querySelector(".tax-dialog[open] [name=incomeMinor]")')
  assert.equal(await evaluate("[...document.querySelectorAll('.tax-dialog button')].some(b=>b.textContent==='Сохранить и пересчитать')"),true)
  await evaluate("document.querySelector('.tax-dialog').close()")
  await evaluate("document.querySelector('.tax-panel summary').click();window.scrollTo(0,0)")
}
