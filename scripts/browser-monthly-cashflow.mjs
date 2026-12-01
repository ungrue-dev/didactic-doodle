import assert from 'node:assert/strict'

// Exercises the displayed day and amounts against the same session's bank response.
export async function checkMonthlyCashflow({evaluate,waitFor,command,api,kind}){
  let overview=await api({action:'getOverview'})
  if(!overview.taxes.supported){
    const taxes=overview.taxes
    await api({action:'setTaxes',version:taxes.version,inputs:{...taxes.inputs,regime:'income-tax',year:2026,quarter:4}})
    await evaluate('document.querySelector("[data-view=overview]").click()')
    overview=await api({action:'getOverview'})
    await waitFor("document.querySelector('.tax-panel')?.textContent.includes('Ставка · '+"+overview.taxes.ratePercent+"+'%')")
  }
  const {monthlyCashflow:model,taxes}=overview
  assert.ok(model?.currencies.length>=2)
  const slider='.monthly-cashflow [role=slider]',selection='.cashflow-day time'
  const selector=s=>'document.querySelector('+JSON.stringify(s)+')'
  const currentDate=()=>evaluate(selector(selection)+'.dateTime')
  const compact=s=>s.replace(/\s/gu,'')
  const money=n=>compact(new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(n/100))
  async function checkDay(series,index){
    const day=series.days[index]
    assert.equal(await currentDate(),day.date)
    const details=await evaluate(`Object.fromEntries(Array.from(document.querySelectorAll('.cashflow-day dl>div'),row=>[row.querySelector('dt').textContent,[...row.querySelectorAll('dd')].map(e=>e.textContent)]))`)
    for(const [label,fact,forecast] of [
      ['Поступления',day.actualIncomingMinor,day.expectedIncomingMinor],['Оплаты',day.actualOutgoingMinor,day.estimatedOutgoingMinor],
      ['Остаток',day.actualCloseMinor,day.projectedCloseMinor],
    ]){
      const amounts=[...(day.actualCloseMinor===null?[]:[fact]),...(day.projectedCloseMinor===null?[]:[forecast])]
      assert.deepEqual(details[label].map(compact),amounts.map(money),series.currency+' '+day.date+' '+label)
    }
    if(day.projectedCloseMinor!==null){
      assert.equal(compact(details['Налог'].at(-1)),series.taxKnown?money(day.taxDueMinor):'Неучтён')
    }
    assert.equal(await evaluate(selector(slider)+'.getAttribute("aria-valuenow")'),String(index+1))
  }
  async function navigate(key,keyCode){
    await evaluate(selector(slider)+'.focus()')
    for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:keyCode})
  }
  for(const currency of ['BYN','USD']){
    const series=model.currencies.find(row=>row.currency===currency)
    await evaluate(`[...document.querySelectorAll('.currency-options button')].find(b=>b.textContent===${JSON.stringify(currency)}).click()`)
    await waitFor(selector('.monthly-cashflow [aria-label="День месяца"]'))
    assert.equal(await evaluate("document.querySelector('.currency-options [aria-pressed=true]').textContent"),currency)
    assert.equal(await evaluate("document.querySelector('.cashflow-day-head span').textContent"),currency)
    assert.equal(await evaluate("!!document.querySelector('.cashflow-plot .cashflow-actual') && !!document.querySelector('.cashflow-plot .cashflow-forecast')"),true)
    const end=series.days.length-1
    assert.equal(compact(await evaluate(selector('#dashboard .large-value')+'.textContent')),money(series.days[end].projectedCloseMinor)+currency)
    await checkDay(series,series.days.findIndex(day=>day.date===model.today))
    await navigate('End',35);await checkDay(series,end)
    await navigate('ArrowLeft',37);await checkDay(series,end-1)
    await navigate('Home',36);await checkDay(series,0)

    const point=await evaluate(`(()=>{const el=document.querySelector('.cashflow-plot');el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
    if(kind==='desktop')await command('Input.dispatchMouseEvent',{type:'mouseMoved',...point})
    else{
      await command('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1})
      await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]})
      await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
      await command('Emulation.setTouchEmulationEnabled',{enabled:false})
    }
    // With an even number of days the physical pixel at the centre may select either neighbour.
    const displayed=await currentDate()
    const mid=series.days.findIndex(day=>day.date===displayed)
    assert.ok(Math.abs(mid-end/2)<=0.5)
    await checkDay(series,mid)
  }
  await evaluate("document.querySelector('.currency-options button').click()")
  assert.match(await evaluate("document.querySelector('.overview-hero').innerText"),/оплаты.{0,8}оценка по истории/iu)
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
