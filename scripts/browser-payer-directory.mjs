import assert from 'node:assert/strict';
import {dismissDirectory,pickerTrigger} from './browser-directory-dialog.mjs';

const request='Добавь обещание на 187 BYN завтра';
const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';
const newPromise='Добавь обещание';
const standaloneName='ООО «Медовый сад»';
const typedName='ИП Зелёное поле';
const activeName='ООО «Речной берег»';
const declinedName='ИП Озёрный залив';
const declinedInChat='ИП Тихая пристань';

export function payerDirectoryModel(url,input){
  const {messages,tools,tool_choice}=input;
  if(!new URL(url).pathname.endsWith('/chat/completions'))return;
  const response=message=>Response.json({choices:[{message}]});
  const contexts=messages.filter(m=>m.role==='system' && /^\{"(?:counterpartyForm|counterpartyRequestDeclined|promiseCollection)"/u.test(m.content))
    .map(m=>JSON.parse(m.content));
  if(contexts.some(context=>context.counterpartyRequestDeclined)){
    assert.equal(tool_choice,'none');assert.equal(tools,undefined);
    return response({content:'Хорошо, контрагент не добавлен.'});
  }
  if(contexts.some(context=>context.counterpartyForm)){
    assert.equal(tool_choice,'none');assert.equal(tools,undefined);
    return response({content:'Проверьте название в форме и сохраните его отдельной кнопкой.'});
  }
  if(!messages.some(m=>m.role==='user' && [request,newPromise,'Новое план-поступление','Новое обещание'].includes(m.content)))return;
  const collection=contexts.findLast(context=>context.promiseCollection)?.promiseCollection;
  if(!collection)return;
  if(!collection.complete){
    return response({content:collection.missing.includes('payer')?'Кто должен вам заплатить? Выберите плательщика.'
      :'Укажите сумму, валюту и дату план-поступления.'});
  }
  return response(messages.at(-1).role==='tool'?{content:'Проверьте план-поступление.'}
    :{tool_calls:[{id:'review',type:'function',function:{name:'registerPromise',arguments:JSON.stringify(collection.terms)}}]});
}

export async function checkPayerDirectory({evaluate,waitFor,view,press,api}){
  const picker='dialog.counterparty-dialog.payer-directory[open]',reset=element('.archive-new');
  const list=picker+' li button',rows=()=>evaluate('Array.from(document.querySelectorAll('+JSON.stringify(list)+'),b=>b.textContent)');
  async function fresh(){
    if(await evaluate(element(picker)))await dismissDirectory({press,waitFor});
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
  const shortlist=await rows();assert.ok(shortlist.length>0);
  await search('Нет такого плательщика 9000');
  assert.match(await evaluate(element(picker+' [role=status]')+'.textContent'),/Совпадений нет/u);
  await search('');
  const before=await evaluate(`(window.stalePayerButton=${element(list)},document.querySelectorAll('#log article').length)`);
  await dismissDirectory({press,waitFor});
  await send('Покажи список');await waitPicker();
  assert.ok((await rows()).length>=shortlist.length);
  assert.equal(await evaluate('window.stalePayerButton.isConnected'),false);
  await evaluate('window.stalePayerButton.click()');
  assert.equal(await evaluate('document.querySelectorAll("#log article").length'),before+2);
  await fresh();assert.equal(await evaluate('Boolean('+element(picker)+')'),false);
  await view('chats');await press(`[...document.querySelectorAll('.archive-entry')].find(e=>e.textContent.includes(${JSON.stringify(request)}))`);
  await waitFor(element(pickerTrigger));
  assert.deepEqual(await rows(),[]);
  await press(element(pickerTrigger));await waitPicker();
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
  await press(`[...${element(picker)}.querySelectorAll('button')].find(b=>b.textContent==='Ввести вручную')`);
  assert.equal(await evaluate("document.activeElement.id"),'msg');
  await send('Плательщик: ООО «Тестовые луга»');
  await waitFor(element('#log .promise-review')+'?.textContent.includes("ООО «Тестовые луга»")');
  assert.deepEqual(await portfolio(),original);

  // The first save reaches the bank but its reply is lost. A retry must reuse
  // the decision key, and saving the counterparty cannot register the promise.
  await fresh();await send(request);await waitPicker();
  const rawUnp='ab7654321',savedName='УНП AB7654321';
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
  await search(rawUnp);
  await press(namedButton('Создать контрагента'));
  const identity=element(picker+' .payer-editor input');
  assert.equal(await evaluate(identity+'.value'),rawUnp);
  await press(namedButton('Отменить'));
  const searchField=element(picker+' input[type=search]');
  assert.equal(await evaluate(searchField+'.value'),rawUnp);
  assert.equal(await evaluate('document.activeElement==='+searchField),true);
  assert.equal(await evaluate('window.payerSaveCalls.length'),0);
  assert.deepEqual(await portfolio(),original);
  await press(namedButton('Создать контрагента'));
  assert.equal(await evaluate(identity+'.value'),rawUnp);
  assert.match(await evaluate(identity+'.closest("label").textContent'),/УНП или наименование контрагента/u);
  async function typeIdentity(value){
    await evaluate(`(()=>{const input=${identity};input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input'))})()`);
  }
  await typeIdentity('УНП 1234');
  await press(namedButton('Сохранить и выбрать'));
  assert.equal(await evaluate(identity+'.checkValidity()'),false);
  assert.match(await evaluate(identity+'.validationMessage'),/УНП/u);
  assert.equal(await evaluate('window.payerSaveCalls.length'),0);
  await typeIdentity(rawUnp);
  assert.equal(await evaluate(identity+'.checkValidity()'),true);
  assert.equal(await evaluate('window.payerSaveCalls.length'),0);
  await press(namedButton('Сохранить и выбрать'));
  await waitFor(element(picker+' .payer-editor [role=status]')+'?.textContent.includes("квитанция не доставлена")');
  assert.equal(await evaluate('window.payerSaveCalls.length'),1);
  assert.deepEqual(await portfolio(),original);
  await press(namedButton('Сохранить и выбрать'));
  await waitFor(element('#log .promise-review')+'?.textContent.includes('+JSON.stringify(savedName)+')');
  const saves=await evaluate('window.payerSaveCalls');
  assert.equal(saves.length,2);assert.deepEqual(saves[0],saves[1]);
  assert.equal(saves[0].name,rawUnp);assert.equal(saves[0].confirmed,true);assert.ok(saves[0].requestId);
  await evaluate('window.fetch=window.payerOriginalFetch;true');
  await fresh();await send(request);await waitPicker();
  const savedPayers=(await api({action:'listPromisePayers'})).payers.filter(p=>p.unp==='AB7654321');
  assert.deepEqual(savedPayers,[{name:savedName,unp:'AB7654321'}]);
  for(const query of [rawUnp.slice(0,5),savedName.toLowerCase()]){
    await search(query);assert.deepEqual(await rows(),[savedName]);
  }
  await press(element(list));
  await waitFor(element('#log .promise-review')+'?.textContent.includes('+JSON.stringify(savedName)+')');
  await fresh();await send(request);await waitPicker();
  await search('Тестовые луга');assert.deepEqual(await rows(),[]);
  await fresh();
  const starter=element('#intro [data-promise-start]');
  assert.equal(await evaluate(starter+'.textContent'),'Новое план-поступление');
  await press(starter);await waitPicker();
  assert.equal(await evaluate(element('#log .mine')+'.textContent'),'Новое план-поступление');
  assert.deepEqual(await portfolio(),original);
  await dismissDirectory({press,waitFor});
}

export async function checkCounterpartyChat({evaluate,waitFor,view,press,api,command}){
  const picker='dialog.counterparty-dialog.payer-directory[open]',editor=picker+' .payer-editor:not([hidden])';
  const nameInput=element(editor+' input'),ready='!document.querySelector("footer form button").disabled';
  const button=(scope,label)=>`[...document.querySelectorAll(${JSON.stringify(scope+' button')})].find(b=>b.textContent===${JSON.stringify(label)})`;
  const records=async()=>(await api({action:'listPromises'})).records;
  const accounts=async()=>(await api({action:'getOverview'})).accounts.map(({id,balanceMinor})=>({id,balanceMinor}));
  const before=await records(),balances=await accounts();
  await evaluate(`window.counterpartyCalls=[];window.counterpartyFetch=window.fetch;
    window.fetch=async(...args)=>{
      if(args[0]==='/api/chat' && args[1]?.body){
        const body=JSON.parse(args[1].body);
        if(['chat','createCounterparty'].includes(body.action))window.counterpartyCalls.push(body);
      }
      return window.counterpartyFetch(...args);
    };true`);
  async function fresh(){
    if(await evaluate(element(picker)))await dismissDirectory({press,waitFor});
    await view('chats');await press(element('.archive-new'));
    await waitFor('location.hash==="#chat" && !document.querySelector("#log article") && '+ready);
  }
  async function send(text){
    if(await evaluate(element(picker)))await dismissDirectory({press,waitFor});
    await waitFor(ready);await press(element('#msg'));await command('Input.insertText',{text});
    await press(element('footer form button'));
  }
  async function openEditor(commandText,expected){
    await send(commandText);await waitFor(nameInput+' && '+ready);
    assert.equal(await evaluate(nameInput+'.value'),expected);
  }
  async function save(label){
    await press(button(editor,label));
  }
  async function search(text){
    const search=element(picker+' input[type=search]');
    return evaluate(`(()=>{const e=${search};e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input'));
      return [...document.querySelectorAll(${JSON.stringify(picker+' li button')})].map(b=>b.textContent)})()`);
  }
  const writes=() => evaluate("window.counterpartyCalls.filter(c=>c.action==='createCounterparty')");
  const chats=() => evaluate("window.counterpartyCalls.filter(c=>c.action==='chat')");
  async function standalone(commandText,name,initial){
    await fresh();
    const previous=(await writes()).length;
    await openEditor(commandText,initial);
    if(!initial){
      await save('Сохранить контрагента');assert.equal((await writes()).length,previous);
      await press(nameInput);await command('Input.insertText',{text:name});
    }
    const turns=(await chats()).length;
    assert.equal((await writes()).length,previous);
    await save('Сохранить контрагента');
    await waitFor(`[...document.querySelectorAll('#log [role=status]')].some(s=>s.textContent.includes(${JSON.stringify(name)}))`);
    const sent=await writes();assert.equal(sent.length,previous+1);
    assert.equal(sent.at(-1).name,name);assert.equal(sent.at(-1).confirmed,true);assert.ok(sent.at(-1).requestId);
    assert.equal((await chats()).length,turns,'Standalone save must not choose a payer in chat');
    assert.deepEqual(await records(),before);
  }
  try{
    const longName='ООО «Макет „Оченьдлинноеназваниетипографиибезпробеловдляэкранамобильного“»',unp='УНП 990653275';
    const options=picker+' .identity-choices:not([hidden]) button';
    for(const [index,expected] of [longName,unp].entries()){
      await fresh();await send('Создай нового контрагента '+longName+', '+unp);
      await waitFor(element(options)+' && '+ready);
      assert.deepEqual(await evaluate('Array.from(document.querySelectorAll('+JSON.stringify(options)+'),b=>b.textContent)'),[longName,unp]);
      assert.equal(await evaluate(element(options)+'.scrollWidth<='+element(options)+'.clientWidth+1'),true);
      assert.equal(await evaluate(element(picker)+'.scrollWidth<='+element(picker)+'.clientWidth+1'),true);
      assert.equal(await evaluate('Boolean('+nameInput+')'),false);
      const previous=(await writes()).length;
      if(index){
        await evaluate(element(options)+'.focus()');
        for(const [key,code] of [['Tab',9],['Enter',13]]){
          for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,
            text:type==='keyDown' && key==='Enter'?'\r':''});
        }
      }else await press(element(options));
      await waitFor(nameInput);
      assert.equal(await evaluate(nameInput+'.value'),expected);
      assert.equal((await writes()).length,previous);
      await save('Сохранить контрагента');
      await waitFor(`!${element(picker)} && [...document.querySelectorAll('#log .directory-offer > [role=status]')].some(s=>s.textContent.includes(${JSON.stringify(expected)}))`);
      const sent=await writes();
      assert.equal(sent.length,previous+1);
      assert.deepEqual(Object.keys(sent.at(-1)).sort(),['action','confirmed','name','requestId']);
      assert.equal(sent.at(-1).name,expected);
    }
    assert.deepEqual(await records(),before);
    await evaluate('window.counterpartyCalls.length=0');
    await standalone('Создай контрагента '+standaloneName,standaloneName,standaloneName);
    await standalone('Добавь контрагента',typedName,'');
    await fresh();await openEditor('Добавь контрагента '+declinedName,declinedName);
    await save('Отменить');await waitFor('!'+nameInput);assert.equal((await writes()).length,2);

    await fresh();await press(element('#intro [data-counterparty-start]'));
    await waitFor(nameInput+' && '+ready);assert.equal(await evaluate(nameInput+'.value'),'');
    await openEditor(declinedInChat,declinedInChat);
    await send('Не надо');await waitFor('!'+nameInput+' && '+ready);
    assert.equal((await writes()).length,2);

    await fresh();await send(newPromise);await waitFor(element(picker+' li button')+' && '+ready);
    for(const name of [standaloneName,typedName])assert.deepEqual(await search(name),[name]);
    for(const name of [declinedName,declinedInChat])assert.deepEqual(await search(name),[]);
    assert.deepEqual(await search(standaloneName),[standaloneName]);
    await press(button(picker+' li',standaloneName));
    await waitFor(`document.querySelector('#log article:last-child')?.textContent.includes('сумму') && ${ready}`);
    const choice=(await chats()).at(-1);assert.equal(choice.message,'Плательщик: '+standaloneName);assert.ok(choice.payerQuestionId);
    assert.equal(await evaluate('Boolean(document.querySelector("#log .promise-review"))'),false);
    await send('187 BYN завтра');
    await waitFor(element('#log .promise-review')+'?.textContent.includes('+JSON.stringify(standaloneName)+')');
    assert.deepEqual(await records(),before,'A promise is recorded only on human approval');

    await fresh();await send(request);await waitFor(element(picker+' li button')+' && '+ready);
    await openEditor('Создай контрагента '+activeName,activeName);
    await save('Сохранить и выбрать');
    await waitFor(element('#log .promise-review')+'?.textContent.includes('+JSON.stringify(activeName)+')');
    const active=(await chats()).at(-1);assert.equal(active.message,'Плательщик: '+activeName);assert.ok(active.payerQuestionId);
    assert.deepEqual((await writes()).map(c=>c.name),[standaloneName,typedName,activeName]);
    assert.deepEqual(await records(),before);assert.deepEqual(await accounts(),balances);

  }finally{await evaluate('window.fetch=window.counterpartyFetch;delete window.counterpartyFetch;delete window.counterpartyCalls;true')}
}
