import assert from 'node:assert/strict'

export async function checkManualPromise({evaluate,waitFor,command,view,press,api,reload}){
  await view('promises')
  const root='.promised-incoming',form=root+' form'
  const payer='ООО «Мобильная форма»',actualMinor=12345
  const get=selector=>'document.querySelector('+JSON.stringify(selector)+')'
  const button=text=>'[...document.querySelectorAll("'+root+' button")].find(b=>b.textContent==='+JSON.stringify(text)+')'
  const read=()=>api({action:'listPromises'})
  const accounts=async()=>(await api({action:'getOverview'})).accounts.map(({id,balanceMinor})=>({id,balanceMinor}))
  const initial=await read(),balances=await accounts()
  assert(!initial.records.some(record=>record.payer===payer))
  const through=get(root+' .plan-through input')
  const plus=days=>new Date(Date.parse(initial.today+'T00:00:00Z')+(days-1)*86400000).toISOString().slice(0,10)
  const expected=end=>initial.records.filter(row=>row.dueDate>=initial.today&&row.dueDate<=end)
  for(const days of [7,14,30]){
    await press(button(days+' дней'))
    assert.equal(await evaluate(through+'.value'),plus(days))
    assert.equal(await evaluate(button(days+' дней')+'.getAttribute("aria-pressed")'),'true')
    assert.equal(await evaluate('document.querySelectorAll(".plan-ledger article").length'),expected(plus(days)).length)
  }
  await evaluate(through+'.value='+JSON.stringify(initial.today)+';'+through+'.dispatchEvent(new Event("change"))')
  assert.equal(await evaluate('document.querySelectorAll(".plan-ledger article").length'),expected(initial.today).length)
  assert.equal(await evaluate(through+'.min'),initial.today)
  assert.equal(await evaluate('document.querySelectorAll(".plan-presets [aria-pressed=true]").length'),0)
  assert.equal(await evaluate('document.querySelector(".promised-incoming").scrollWidth<=document.querySelector(".promised-incoming").clientWidth'),true)
  await evaluate(through+'.value='+JSON.stringify(plus(0))+';'+through+'.dispatchEvent(new Event("change"))')
  assert.equal(await evaluate(through+'.validity.rangeUnderflow'),true)
  assert.equal(await evaluate('document.querySelectorAll(".plan-ledger article").length'),expected(initial.today).length)
  await press(button('30 дней'))
  await press(button('Добавить план-поступление'))
  await waitFor(get(form))
  const labels=await evaluate('Array.from('+get(form)+'.querySelectorAll("label"),l=>l.firstChild.textContent.trim())')
  assert.deepEqual(labels,['УНП или наименование контрагента','Сумма','Валюта','Счёт зачисления','Дата оплаты'])
  async function pressKey(key,code){
    for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code})
  }
  async function field(index){
    const control=get(form)+'.querySelectorAll("input,select")['+index+']'
    await press(control)
    await waitFor('document.activeElement==='+control)
    return control
  }
  await field(0);await command('Input.insertText',{text:payer})
  const amount=await field(1);await command('Input.insertText',{text:'123,45'})
  assert.equal(await evaluate(amount+'.value'),'123,45')
  for(const [index,value] of [[2,'USD'],[3,'usd']]){
    const select=await field(index)
    await pressKey('Escape',27)
    await pressKey('End',35)
    await waitFor(select+'.value==='+JSON.stringify(value))
  }
  const date=await field(4)
  // Browser date pickers use OS-specific segment ordering; enter their ISO value after a real hit-tested click.
  await pressKey('Escape',27)
  await evaluate(date+'.value='+JSON.stringify(initial.today))
  assert.equal(await evaluate(get(form)+'.checkValidity()'),true)
  await press(get(form+' button[type=submit]'))
  const rowCount='[...document.querySelectorAll("'+root+' article>strong")].filter(el=>el.textContent.startsWith('+JSON.stringify(payer)+')).length'
  await waitFor(rowCount+'===1')
  await reload()
  await waitFor(rowCount+'===1')
  const after=await read(),matches=after.records.filter(row=>row.payer===payer)
  assert.equal(after.records.length,initial.records.length+1)
  assert.equal(matches.length,1)
  const {accountId,currency,amountMinor,dueDate}=matches[0]
  assert.deepEqual({accountId,currency,amountMinor,dueDate},{accountId:'usd',currency:'USD',amountMinor:actualMinor,dueDate:initial.today})
  assert.deepEqual(await accounts(),balances,'Recording a promise must not post a credit')
  const unp='291234567',canonical='УНП '+unp
  const row=`[...document.querySelectorAll(${JSON.stringify(root+' article')})].find(a=>a.querySelector('strong')?.textContent.startsWith(${JSON.stringify(payer)}))`
  await press(row+'.querySelector("button")')
  const identity=get(form+' input[list]')
  await waitFor(identity+'.list.options.length>0')
  async function replaceIdentity(value){
    await press(identity)
    await evaluate(identity+'.select()')
    await command('Input.insertText',{text:value})
  }
  await replaceIdentity('УНП 12345')
  await press(get(form+' button[type=submit]'))
  assert.match(await evaluate(identity+'.validationMessage'),/УНП/u)
  assert.deepEqual((await read()).records,after.records)
  await replaceIdentity(unp)
  await press(button('Создать контрагента'))
  const editIdentity=get(root+' .payer-editor input')
  assert.equal(await evaluate(editIdentity+'.value'),unp)
  await press(button('Отменить'))
  assert.equal(await evaluate(identity+'.value'),unp)
  assert.equal(await evaluate('document.activeElement==='+identity),true)
  const directory=async()=>(await api({action:'listPromisePayers'})).payers.filter(p=>p.unp===unp)
  assert.deepEqual(await directory(),[])
  await press(button('Создать контрагента'))
  await press(button('Сохранить и выбрать'))
  await waitFor(identity+'.value==='+JSON.stringify(canonical))
  assert.deepEqual(await directory(),[{name:canonical,unp}])
  assert.deepEqual((await read()).records,after.records,'Selecting a saved counterparty must leave the plan untouched')
  assert.deepEqual(await accounts(),balances)
  assert(await evaluate(get(form)+'.querySelectorAll("input")[1].value==="123.45"'))
  assert(await evaluate(`[...${identity}.list.options].some(o=>o.value===${JSON.stringify(canonical)})`))
  await press(get(form+' button[type=submit]'))
  const updated=`[...document.querySelectorAll(${JSON.stringify(root+' article>strong')})].some(el=>el.textContent.startsWith(${JSON.stringify(canonical)}))`
  await waitFor(updated)
  await reload();await waitFor(updated)
  const saved=(await read()).records.filter(r=>r.id===matches[0].id)
  assert.equal(saved.length,1)
  assert.deepEqual([saved[0].payer,saved[0].amountMinor,saved[0].accountId],[canonical,actualMinor,accountId])
  assert.deepEqual(await accounts(),balances)
  for(const period of after.periods){
    const previous=initial.periods.find(p=>p.kind===period.kind)
    const promised=p=>p.accounts.find(a=>a.accountId===accountId).promisedMinor
    assert.equal(promised(period)-promised(previous),actualMinor,'Expected income for '+period.kind)
  }
}
