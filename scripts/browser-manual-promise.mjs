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
  await press(button('Добавить обещание'))
  await waitFor(get(form))
  const labels=await evaluate('Array.from('+get(form)+'.querySelectorAll("label"),l=>l.firstChild.textContent.trim())')
  assert.deepEqual(labels,['Плательщик','Сумма','Валюта','Счёт зачисления','Дата оплаты'])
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
  for(const period of after.periods){
    const previous=initial.periods.find(p=>p.kind===period.kind)
    const promised=p=>p.accounts.find(a=>a.accountId===accountId).promisedMinor
    assert.equal(promised(period)-promised(previous),actualMinor,'Expected income for '+period.kind)
  }
}
