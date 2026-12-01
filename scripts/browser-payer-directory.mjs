import assert from 'node:assert/strict';

const request='Добавь обещание на 187 BYN завтра';
const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';
export function payerDirectoryModel(url,messages){
  if(!new URL(url).pathname.endsWith('/chat/completions') || !messages?.some(m=>m.role==='user' && m.content===request))return;
  const last=messages.at(-1);
  const context=messages.findLast(m=>m.role==='system' && m.content.startsWith('{"promiseCollection":'));
  const collection=context && JSON.parse(context.content).promiseCollection;
  if(!collection)return;
  const message=!collection.complete?{content:'Кто должен вам заплатить?'}:last.role==='tool'
    ? {content:'Проверьте карточку обещания.'}
    : {tool_calls:[{id:'review',type:'function',function:{name:'registerPromise',arguments:JSON.stringify(collection.terms)}}]};
  return Response.json({choices:[{message}]});
}

export async function checkPayerDirectory({evaluate,waitFor,view,press,api}){
  const picker='#log .payer-directory',reset=element('.archive-new');
  const list=picker+' li button',rows=()=>evaluate('Array.from(document.querySelectorAll('+JSON.stringify(list)+'),b=>b.textContent)');
  async function fresh(){
    await view('chats');await press(reset);
    await waitFor('location.hash==="#chat" && !document.querySelector("#log article")');
  }
  async function send(text){
    await waitFor('!document.querySelector("footer form button").disabled');
    await evaluate(`document.querySelector('#msg').value=${JSON.stringify(text)};document.querySelector('footer form').requestSubmit()`);
  }
  async function waitPicker(){
    await waitFor('!document.querySelector("footer form button").disabled && '+element(list));
  }
  async function search(text){
    await evaluate(`(()=>{const e=${element(picker+' input')};e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input'))})()`);
  }
  const portfolio=async()=>(await api({action:'listPromises'})).records;
  const original=await portfolio();
  await fresh();await send(request);await waitPicker();
  const id=await evaluate('localStorage.getItem("vadarod.activeChat")');
  const shortlist=await rows();assert.ok(shortlist.length>0 && shortlist.length<=3);
  await search('Нет такого плательщика 9000');
  assert.match(await evaluate(element(picker+' [role=status]')+'.textContent'),/Совпадений нет/u);
  await search('');
  const before=await evaluate(`(window.stalePayerButton=${element(list)},document.querySelectorAll('#log article').length)`);
  await send('Покажи список');await waitPicker();
  assert.ok((await rows()).length>shortlist.length);
  assert.equal(await evaluate('window.stalePayerButton.isConnected'),false);
  await evaluate('window.stalePayerButton.click()');
  assert.equal(await evaluate('document.querySelectorAll("#log article").length'),before+2);
  await fresh();assert.equal(await evaluate('Boolean('+element(picker)+')'),false);
  await view('chats');await press(`[...document.querySelectorAll('.archive-entry')].find(e=>e.textContent.includes(${JSON.stringify(request)}))`);
  await waitFor(element(picker+' button')+'?.textContent==="Показать список плательщиков"');
  assert.deepEqual(await rows(),[]);
  await press(element(picker+' button'));await waitPicker();
  const candidate=(await rows())[1]||shortlist[0];
  await search(candidate.toLowerCase());
  await press(`[...document.querySelectorAll(${JSON.stringify(list)})].find(b=>b.textContent===${JSON.stringify(candidate)})`);
  await waitFor(element('#log .promise-review')+'?.textContent.includes('+JSON.stringify(candidate)+')');
  assert.equal(await evaluate('Boolean('+element(picker)+')'),false);
  assert.deepEqual(await portfolio(),original);
  const archive=await api({action:'getChat',chatId:id});
  assert.equal(archive.messages.filter(m=>m.payerDirectoryAvailable).length,0);
  assert.ok(archive.messages.some(m=>m.role==='user' && m.text==='Плательщик: '+candidate));
  await fresh();await send(request);await waitPicker();
  await press(`[...${element(picker)}.querySelectorAll('button')].find(b=>b.textContent==='Ввести другое имя')`);
  assert.equal(await evaluate("document.activeElement.id"),'msg');
  await send('Плательщик: ООО «Тестовые луга»');
  await waitFor(element('#log .promise-review')+'?.textContent.includes("ООО «Тестовые луга»")');
  assert.deepEqual(await portfolio(),original);

  // The first save reaches the bank but its reply is lost. A retry must reuse
  // the decision key, and saving the counterparty cannot register the promise.
  await fresh();await send(request);await waitPicker();
  const savedName='ООО «Демонстрационная долина»';
  await evaluate(`window.payerSaveCalls=[];window.payerOriginalFetch=window.fetch;
    window.fetch=async(...args)=>{
      if(args[0]==='/api/chat' && JSON.parse(args[1].body).action==='createCounterparty'){
        const data=JSON.parse(args[1].body);window.payerSaveCalls.push(data);
        const response=await window.payerOriginalFetch(...args);
        if(response.ok && window.payerSaveCalls.length===1)return Response.json({error:'Первая квитанция не доставлена.'},{status:503});
        return response;
      }
      return window.payerOriginalFetch(...args)
    };true`);
  const namedButton=label=>`[...${element(picker)}.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(label)})`;
  await press(namedButton('Новый контрагент'));
  await evaluate(element(picker+' .payer-editor input')+'.value='+JSON.stringify(savedName));
  assert.equal(await evaluate('window.payerSaveCalls.length'),0);
  await press(namedButton('Сохранить и выбрать'));
  await waitFor(element(picker+' .payer-editor [role=status]')+'?.textContent.includes("квитанция не доставлена")');
  assert.equal(await evaluate('window.payerSaveCalls.length'),1);
  assert.deepEqual(await portfolio(),original);
  await press(namedButton('Сохранить и выбрать'));
  await waitFor(element('#log .promise-review')+'?.textContent.includes('+JSON.stringify(savedName)+')');
  const saves=await evaluate('window.payerSaveCalls');
  assert.equal(saves.length,2);assert.deepEqual(saves[0],saves[1]);
  assert.equal(saves[0].name,savedName);assert.equal(saves[0].confirmed,true);assert.ok(saves[0].requestId);
  await evaluate('window.fetch=window.payerOriginalFetch;true');
  await fresh();await send(request);await waitPicker();
  await search(savedName);assert.deepEqual(await rows(),[savedName]);
  await search('Тестовые луга');assert.deepEqual(await rows(),[]);
  assert.deepEqual(await portfolio(),original);
}
