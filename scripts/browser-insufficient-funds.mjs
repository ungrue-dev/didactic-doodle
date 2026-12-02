import assert from 'node:assert/strict'

const expensive='Переведи 9999999 BYN с основного счёта получателю Бумага «Крапинка»'
const amountMinor=999999900

export function insufficientFundsModel(input){
  if(input.messages?.findLast(m=>m.role==='user')?.content!==expensive)return
  const tool=input.tool_choice?.function?.name
  const message=tool==='propose'
    ? {tool_calls:[{id:'review-funds',type:'function',function:{name:tool,arguments:JSON.stringify({accountId:'main',payeeId:'p3',currency:'BYN',amountMinor})}}]}
    : {content:'Не хватает 300 BYN. Укажите меньшую сумму.'}
  return Response.json({choices:[{message}]})
}

export async function checkInsufficientFunds({evaluate,waitFor,view,press,api}){
  const node=selector=>'document.querySelector('+JSON.stringify(selector)+')'
  const pending=()=>evaluate('fetch("/api/activity?view=pending").then(r=>r.json()).then(d=>d.pending)')
  const send=message=>evaluate(node('#msg')+'.value='+JSON.stringify(message)+';document.querySelector("footer form").requestSubmit()')
  const balances=async()=>(await api({action:'getOverview'})).accounts
  const ready='!document.querySelector("footer form button").disabled'
  async function newChat(){
    await view('chats');await press(node('.archive-new'));await waitFor('location.hash==="#chat" && '+ready)
  }
  const accounts=await balances(),main=accounts.find(a=>a.id==='main')
  const expected=[['Доступно',main.balanceMinor],['Сумма перевода',amountMinor],['Комиссия',0],['К списанию',amountMinor],['Не хватает',amountMinor-main.balanceMinor]]
  async function checkPanel(selector){
    const table=node(selector)
    await waitFor(table+'?.checkVisibility()')
    assert.equal(await evaluate(table+'.querySelector("strong").textContent'),main.name)
    const rendered=await evaluate('[...'+table+'.querySelectorAll("dt")].map(dt=>[dt.textContent,dt.nextElementSibling.textContent])')
    const money=new Intl.NumberFormat('ru-RU',{style:'currency',currency:main.currency})
    assert.deepEqual(rendered,expected.map(([label,minor])=>[label,money.format(minor/100)]))
    assert.ok(await evaluate(`(()=>{const panel=${table},bounds=panel.getBoundingClientRect();
      return bounds.left>=0 && bounds.right<=innerWidth && panel.scrollWidth<=panel.clientWidth+1})()`),
      'The shortfall and all amounts fit inside the viewport')
  }

  const before=await pending()
  await newChat();await send(expensive)
  await checkPanel('#log article:last-child .funds-summary')
  assert.doesNotMatch(await evaluate(node('#log article:last-child')+'.innerText'),/Сообщение сервиса|300 BYN/u)
  assert.deepEqual(await pending(),before)
  const chatId=await evaluate('localStorage.getItem("vadarod.activeChat")')
  const {messages}=await api({action:'getChat',chatId})
  const saved=messages.at(-1)
  assert.equal(saved.role,'assistant')
  assert.equal(saved.funds?.shortfallMinor,amountMinor-main.balanceMinor)
  await view('chats')
  await press('[...document.querySelectorAll(".archive-entry")].find(b=>b.textContent.includes("Переведи 9999999"))')
  await checkPanel('#log article.archived:last-child .funds-summary')
  assert.doesNotMatch(await evaluate(node('#log article.archived:last-child')+'.innerText'),/Сообщение сервиса|300 BYN/u)
  assert.equal(await evaluate('Boolean(document.querySelector("#log aside"))'),false)

  await newChat();await send('Перевод 75 BYN с основного получателю p0')
  await press('[...document.querySelectorAll("#log aside button")].find(b=>b.textContent==="Изменить")')
  const editor='.draft-editor',input=node(editor+' input'),form=node(editor+' form')
  await waitFor(node(editor)+'?.open')
  const original=await pending()
  assert.equal(original.length,before.length+1)
  const originalId=original.find(d=>!before.some(previous=>previous.id===d.id)).id
  await evaluate(input+'.value="9999999";'+form+'.requestSubmit()')
  await checkPanel(editor+' [role=status] .funds-summary')
  assert.equal(await evaluate(form+'.querySelectorAll(":disabled").length'),0)
  assert.deepEqual(await pending(),original)
  await evaluate(input+'.value="1,25";'+form+'.requestSubmit()')
  await waitFor('!'+node(editor)+' && '+node('#log aside strong')+'?.textContent.includes("Изменённый")')
  const after=await pending(),replacement=after.find(d=>!before.some(previous=>previous.id===d.id))
  assert.equal(after.length,original.length)
  assert.ok(replacement && replacement.id!==originalId)
  assert.equal(replacement.amountMinor,125)
  assert.deepEqual(await balances(),accounts)
}
