import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {start} from './loopback.mjs'

import {fixtureModel} from './model-fixture.mjs'
import {payerDirectoryModel,checkPayerDirectory,checkCounterpartyChat} from './browser-payer-directory.mjs'
import {checkNewPayee} from './browser-new-payee.mjs'
import {recipientBatchScenario} from './browser-recipient-batch.mjs'
import {checkChatScroll} from './browser-chat-scroll.mjs'
import {checkInsufficientFunds,insufficientFundsModel} from './browser-insufficient-funds.mjs'
import {checkVoice} from './browser-voice.mjs'
import {checkMarkdown,markdownRequest,markdownSample} from './browser-markdown.mjs'
import {checkArchiveRefresh} from './browser-archive-refresh.mjs'
import {navigation,checkSectionNavigation} from './browser-navigation.mjs'
import {checkMonthlyCashflow,checkEmbeddedForecast} from './browser-monthly-cashflow.mjs'
import {checkManualPromise} from './browser-manual-promise.mjs'
import {checkDocumentReview} from './browser-documents.mjs'
import {checkDocumentCreate,createDocumentPrompt} from './browser-document-create.mjs'
import {assistantActionModel,checkAssistantActions} from './browser-assistant-actions.mjs'
for (const [kind,width,height,motion] of [['desktop',1440,900,'no-preference'],['tablet',768,1024,'reduce'],['mobile',390,844,'reduce']]) test(kind+' browser approval, rejection, incoming and replay', {timeout:90000}, async t => {
  const samePayee=recipientBatchScenario();
  const timeoutMessage='Проверка журнала при тайм-ауте';
  const plannedRequest='Новое план-поступление от клиента Мост: 18 BYN завтра';
  const legacyPromise='Клиент Мост обещал 18 BYN завтра';
  const archiveProbe='Проверка видимости первого обращения';
  let releaseFirstReply,firstReplyRequested=false;
  const firstReply=new Promise(resolve=>{releaseFirstReply=resolve});

  function model(url,options){
    const input=JSON.parse(options.body),{messages}=input;
    const fundsResponse=insufficientFundsModel(input);if(fundsResponse)return fundsResponse;
    const payerResponse=payerDirectoryModel(url,input);if(payerResponse)return payerResponse;
    const batchResponse=samePayee.model(url,messages);if(batchResponse)return batchResponse;
    const actionResponse=assistantActionModel(url,messages);if(actionResponse)return actionResponse;
    const requested=messages?.findLast(m=>m.role==='user')?.content;
    if(requested===createDocumentPrompt){
      assert.equal(input.tool_choice,'none');
      assert.ok(messages.some(m=>m.role==='system' && m.content.includes('"documentForm"')));
      return Response.json({choices:[{message:{content:'Откройте форму документа и заполните реквизиты.'}}]});
    }
    if(requested===markdownRequest)return Response.json({choices:[{message:{content:markdownSample}}]});
    if(requested===archiveProbe){
      firstReplyRequested=true;
      return firstReply.then(()=>Response.json({choices:[{message:{content:'Ответ на первое обращение.'}}]}));
    }

    if(requested?.startsWith('Подготовь перевод 25 BYN с основного счёта получателю ')){
      const {tool_choice}=JSON.parse(options.body);
      let message;
      if(messages.at(-1).role==='user'){
        assert.equal(tool_choice?.function?.name,'proposeBatch');
        const context=messages.find(m=>m.role==='system' && m.content.startsWith('{"requestedTool":"proposeBatch"'));
        const {requestedRows}=JSON.parse(context.content);
        assert.equal(requestedRows.length,2);
        message={tool_calls:[{id:'review-batch',type:'function',function:{name:'proposeBatch',arguments:JSON.stringify({items:requestedRows})}}]};
      }else message={content:'Проверьте каждый черновик отдельно.'};
      return Response.json({choices:[{message}]});
    }
    if(requested===plannedRequest || requested===legacyPromise){
      const message=messages.at(-1).role==='tool'?{content:'Проверьте поступление.'}:
        {tool_calls:[{id:'review-promise',type:'function',function:{name:'registerPromise',arguments:JSON.stringify({payer:'Мост',amountMinor:1800,currency:'BYN',date:'завтра'})}}]};
      return Response.json({choices:[{message}]});
    }
    if(messages?.findLast(m=>m.role==='user')?.content===timeoutMessage){
      if(messages.at(-1).role==='tool')throw new DOMException('fixture','TimeoutError');
      return Response.json({choices:[{message:{tool_calls:[{id:'private-call-id',function:{name:'accounts',arguments:'{}'}}]}}]});
    }
    return fixtureModel(url,options);
  }
  const demo = await start(0,{model,seed:()=>42})
  let profile, child, ws
  t.after(async () => {
    try {
      if (ws?.readyState === WebSocket.OPEN) ws.close()
      if (child?.pid && child.exitCode === null && !child.signalCode) {
        const exited = once(child, 'exit')
        const forceExit = setTimeout(() => child.kill('SIGKILL'), 3000).unref()
        try {
          child.kill()
          await exited
        } finally {
          clearTimeout(forceExit)
        }
      }
    } finally {
      try {
        if (profile) await rm(profile, {recursive:true, force:true, maxRetries:3, retryDelay:100})
      } finally {
        await demo.close()
      }
    }
  })
  profile = await mkdtemp(join(tmpdir(), 'vadarod-browser-'))
  const browser = process.env.CHROME_BIN || 'google-chrome'
  child = spawn(browser, [
    '--headless','--disable-gpu','--disable-background-networking','--remote-debugging-port=0',
    '--user-data-dir=' + profile, demo.url
  ], {stdio:'ignore'})
  let launchError
  child.on('error', error => { launchError = error })
  let port
  const startupDeadline = Date.now() + 30000
  while (!port && Date.now() < startupDeadline) {
    if (launchError) throw launchError
    if (child.exitCode !== null) throw Error('Chromium exited: '+child.exitCode)
    try { port = (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0] }
    catch { await delay(50) }
  }
  assert.ok(port,'Chromium debugging port')
  const tabs = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()
  const tab = tabs.find(t => t.type === 'page')
  assert.ok(tab)
  ws = new WebSocket(tab.webSocketDebuggerUrl)
  await once(ws,'open')
  let next = 0
  async function command(method, params) {
    const id = ++next
    const result = new Promise((resolve,reject) => {
      function reply(event) {
        const data = JSON.parse(event.data)
        if (data.id !== id) return
        ws.removeEventListener('message',reply)
        if (data.error) reject(Error(data.error.message))
        else resolve(data.result)
      }
      ws.addEventListener('message',reply)
    })
    ws.send(JSON.stringify({id,method,params}))
    return result
  }
  await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<=800})
  await command('Emulation.setTouchEmulationEnabled',width<=800?{enabled:true,maxTouchPoints:1}:{enabled:false})
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:motion}]})
  async function evaluate(expression) {
    const result = await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true})
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || 'evaluation failed')
    return result.result.value
  }
  async function waitFor(expression) {
    for(let i=0;i<100;i++) {
      if(await evaluate(expression)) return
      await delay(30)
    }
    throw Error('Timed out: '+expression)
  }
  async function reload(){
    await evaluate('window.beforeNavigationReload=true')
    await command('Page.reload',{})
    await waitFor('!window.beforeNavigationReload && document.readyState==="complete" && Boolean(document.querySelector("footer form")?.onsubmit)')
  }
  async function capture(label) {
    if (!process.env.SCREENSHOT_DIR) return
    await mkdir(process.env.SCREENSHOT_DIR,{recursive:true})
    const {data}=await command('Page.captureScreenshot',{format:'png'})
    await writeFile(join(process.env.SCREENSHOT_DIR,kind+'-'+label+'.png'),Buffer.from(data,'base64'))
  }
  await waitFor('document.readyState === "complete" && Boolean(document.querySelector("form")?.onsubmit)')
  assert.equal(await evaluate('document.documentElement.lang'),'ru')
  await evaluate('document.fonts.ready.then(()=>true)')
  await command('DOM.enable',{})
  await command('CSS.enable',{})
  async function assertOnest(selector) {
    const {root}=await command('DOM.getDocument',{})
    const {nodeId}=await command('DOM.querySelector',{nodeId:root.nodeId,selector})
    const {fonts}=await command('CSS.getPlatformFontsForNode',{nodeId})
    assert.ok(fonts.some(font=>font.isCustomFont && /Onest/i.test(font.familyName) && font.glyphCount>0),selector)
  }
  await assertOnest('header strong')
  await assertOnest('.overview h1')
  const fontRequests=await evaluate(`performance.getEntriesByType('resource').filter(e=>/\\.woff2$/.test(e.name)).map(e=>[new URL(e.name).origin===location.origin,new URL(e.name).pathname,e.responseStatus]).sort((a,b)=>a[1].localeCompare(b[1]))`)
  assert.deepEqual(fontRequests,[[true,'/fonts/onest-cyrillic.woff2',200],[true,'/fonts/onest-latin.woff2',200]])
  const {view,press,click:clickControl}=navigation({command,evaluate,waitFor})
  const openThreads=async()=>{await view('chats');await waitFor('document.querySelector(".archive-new:enabled")')}
  const ready='document.querySelector("footer form")?.onsubmit && !document.querySelector("footer form button").disabled'
  const api=body=>evaluate('fetch("/api/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:'+JSON.stringify(JSON.stringify(body))+'}).then(async r=>{if(!r.ok)throw Error(await r.text());return r.json()})');
  await waitFor(ready);
  const activeChat=()=>evaluate('localStorage.getItem("vadarod.activeChat")');
  let chatReservations=0;
  await command('Network.enable',{});
  function countChatCreations(event){
    const packet=JSON.parse(event.data),request=packet.params?.request;
    if(packet.method==='Network.requestWillBeSent' && request.url===demo.url+'/api/chat'
      && request.method==='POST' && request.postData && JSON.parse(request.postData).action==='newChat')chatReservations++;
  }
  ws.addEventListener('message',countChatCreations);
  await reload();await waitFor(ready);
  assert.equal(chatReservations,0);
  const listChats=async()=>(await api({action:'listChats'})).chats;
  assert.equal(await activeChat(),null);
  for(const section of ['chats','overview','documents','overview','chats']){
    await view(section);
    assert.deepEqual(await listChats(),[]);
  }
  await clickControl('.archive-new');
  await waitFor(ready+' && location.hash==="#chat"');
  assert.equal(await activeChat(),null);
  assert.deepEqual(await listChats(),[]);
  await view('overview');
  assert.equal(chatReservations,0);
  await reload();
  await waitFor(ready);
  assert.equal(chatReservations,0);
  assert.equal(await activeChat(),null);
  assert.deepEqual(await listChats(),[]);
  await evaluate(`document.querySelector('#msg').value=${JSON.stringify(archiveProbe)};document.querySelector('form').requestSubmit()`);
  let firstChatId;
  try {
    await waitFor('localStorage.getItem("vadarod.activeChat") && document.querySelector("#log .waiting")');
    firstChatId=await activeChat();
    await openThreads();
    await waitFor('document.querySelector(".archive-entry strong")?.textContent==='+JSON.stringify(archiveProbe));
    assert.deepEqual((await listChats()).map(chat=>chat.id),[firstChatId]);
    const pending=await api({action:'getChat',chatId:firstChatId});
    assert.deepEqual(pending.messages,[{role:'user',text:archiveProbe}]);
    for(let n=0;n<100 && !firstReplyRequested;n++)await delay(30);
    assert(firstReplyRequested);
    await clickControl('.archive-entry');
    await waitFor('location.hash==="#chat" && document.querySelector("#log .waiting") && document.querySelector("#log .mine")?.textContent==='+JSON.stringify(archiveProbe));
  } finally {releaseFirstReply()}
  await waitFor(ready+' && location.hash==="#chat" && document.querySelector("#log article:last-child")?.textContent.includes("Ответ на первое обращение.")');
  await evaluate("document.querySelector('#msg').value='баланс';document.querySelector('form').requestSubmit()");
  await waitFor('document.querySelectorAll("#log article").length===4 && !document.querySelector("form button").disabled');
  assert.equal(await activeChat(),firstChatId);
  assert.equal(chatReservations,1);
  ws.removeEventListener('message',countChatCreations);
  await view('overview');
  await waitFor(ready);
  assert.equal(await activeChat(),null);
  assert.deepEqual((await listChats()).map(chat=>chat.id),[firstChatId]);
  // Start the existing archive and transfer scenarios in a separate session.
  await evaluate('history.replaceState(null,"","#chat");localStorage.clear()');
  await command('Network.clearBrowserCookies',{});
  await reload();
  await waitFor('document.querySelector("form")?.onsubmit && !document.querySelector("footer form button").disabled');
  const {chat:old}=await api({action:'newChat'});
  const firstMessage='Перевод 75 BYN с основного получателю p0';
  const saved=await api({action:'chat',chatId:old.id,message:firstMessage,requestId:crypto.randomUUID()});
  assert.equal(saved.draft.status,'pending');
  for(let n=0;n<25;n++)await api({action:'chat',chatId:old.id,message:'История',requestId:crypto.randomUUID()});
  for(const message of ['баланс','история']){
    const {chat}=await api({action:'newChat'});
    await api({action:'chat',chatId:chat.id,message,requestId:crypto.randomUUID()});
  }
  const titles=()=>evaluate('[...document.querySelectorAll(".archive-entry strong")].map(b=>b.textContent)');
  const order=['история','баланс',firstMessage];
  await reload();
  await openThreads();
  await waitFor('document.querySelectorAll(".archive-entry").length===3');
  assert.deepEqual(await titles(),order);
  await clickControl('.archive-panel li:last-child .archive-entry');
  const draftSteps=['Проверил условия перевода','Создал черновик перевода','Черновик ожидает вашего подтверждения'];
  const items=selector=>evaluate('[...document.querySelector('+JSON.stringify(selector)+').querySelectorAll(".agent-actions li")].map(li=>li.textContent)');
  const restored='location.hash==="#chat" && !document.querySelector("#log").inert && document.querySelectorAll("#log article").length===52'
  await waitFor(restored)
  assert.equal(await evaluate('document.querySelector(".archive-panel").checkVisibility()'),width>800)
  await reload()
  await waitFor(restored)
  assert.equal(await evaluate('localStorage.getItem("vadarod.activeChat")'),old.id)
  await openThreads()
  await waitFor('document.querySelector(".archive-entry[aria-current]")')
  assert.deepEqual(await titles(),order)
  assert.equal(await evaluate('[...document.querySelectorAll(".archive-entry[aria-current] strong")].map(e=>e.textContent).join()'),firstMessage)
  await clickControl('.archive-entry[aria-current]')
  await waitFor(restored)
  assert.deepEqual(await items('#log article:nth-child(2)'),draftSteps);
  const firstPanel='#log article:nth-child(2) .agent-actions';
  assert.equal(await evaluate('document.querySelector('+JSON.stringify(firstPanel)+').open'),false);
  await clickControl(firstPanel+' summary');
  await waitFor('document.querySelector('+JSON.stringify(firstPanel)+').open');
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
  await openThreads();
  await clickControl('.archive-panel li:nth-child(2) .archive-entry');
  await waitFor('document.querySelectorAll("#log article").length===2 && location.hash==="#chat"');
  assert.deepEqual(await items('#log article:nth-child(2)'),['Проверил счета и остатки']);
  await openThreads();
  await clickControl('.archive-panel li:last-child .archive-entry');
  await waitFor('document.querySelectorAll("#log article").length===52 && location.hash==="#chat"');
  assert.deepEqual(await items('#log article:nth-child(2)'),draftSteps);
  for(let n=0;n<18;n++){
    const {chat}=await api({action:'newChat'});
    await api({action:'chat',chatId:chat.id,message:'История '+(n+1),requestId:crypto.randomUUID()});
  }
  const firstPage=await api({action:'listChats'});assert.equal(firstPage.nextCursor,20);
  assert(!(firstPage.chats.some(chat=>chat.id===old.id)));
  const latest=await api({action:'getChat',chatId:old.id});assert.equal(latest.nextCursor,25);
  const earlier=await api({action:'getChat',chatId:old.id,cursor:latest.nextCursor});
  const expected=[...earlier.messages,...latest.messages];assert.equal(expected.length,52);
  assert(!JSON.stringify(expected).includes(saved.ticket));
  await evaluate('localStorage.setItem("vadarod.activeChat",'+JSON.stringify(old.id)+')');
  await command('Network.deleteCookies',{name:'vsession',url:demo.url});
  // Simulate the same fixed archive round-trip cost on each revision.
  await command('Network.enable',{});
  await command('Network.emulateNetworkConditions',{offline:false,latency:100,downloadThroughput:-1,uploadThroughput:-1});
  await reload();
  await waitFor('document.querySelectorAll("#log article").length===52');
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#log article.mine")].map(el=>el.textContent)'),expected.filter(m=>m.role==='user').map(m=>m.text));
  assert.equal(await evaluate('document.querySelectorAll("#log button:not(.voice-speak)").length'),0);
  // The conversation restores all 52 messages in one request, with one additional index read on desktop.
  console.log('Archive browser benchmark',kind,await evaluate('({reads:performance.getEntriesByType("resource").filter(e=>e.name.endsWith("/api/chat")).length,elapsedMs:Math.round(performance.now())})'))
  assert.equal(await evaluate('performance.getEntriesByType("resource").filter(e=>e.name.endsWith("/api/chat")).length'),width>800?2:1)
  await command('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1})
  await openThreads()
  await waitFor('document.querySelectorAll(".archive-entry").length===20')
  await clickControl('.archive-more')
  await waitFor('document.querySelectorAll(".archive-entry").length===21')
  assert.equal((await titles()).at(-1),firstMessage)
  await capture('persistent-chat-history')
  await checkArchiveRefresh({command,evaluate,waitFor,width,chatId:old.id});
  await openThreads();
  await waitFor('document.querySelector(".archive-entry")');
  await clickControl('.archive-entry');
  await waitFor(ready+' && location.hash==="#chat" && document.querySelector("#log article")');
  const savedChats=(await listChats()).map(chat=>chat.id);
  const reservationsBeforeReset=chatReservations;
  await clickControl('#assistant-new-chat');
  await clickControl('#assistant-new-chat');
  await waitFor(ready+' && location.hash==="#chat"');
  assert.equal(await evaluate('document.querySelector("#log").childElementCount'),0);
  assert.deepEqual((await listChats()).map(chat=>chat.id),savedChats);
  assert.equal(chatReservations,reservationsBeforeReset);
  assert.equal(await activeChat(),null);
  assert.equal((await api({action:'openArchive'})).chats.length,21);
  await reload();
  await waitFor(ready+' && location.hash==="#chat"');
  assert.equal(await activeChat(),null);
  await evaluate(`window.blankActions=[];
    const defaultFetch=window.fetch.bind(window);
    window.fetch=async(url,init)=>{
      const action=url==='/api/chat' && JSON.parse(init.body).action;
      if(action)window.blankActions.push(action);
      if(action==='chat')return Response.json({error:'Не удалось отправить.'},{status:503});
      return defaultFetch(url,init)
    };
    document.querySelector('#msg').value='баланс';document.querySelector('form').requestSubmit();
    document.querySelector('form').requestSubmit();true`);
  await waitFor('blankActions.includes("chat") && !document.querySelector("form button").disabled');
  assert.deepEqual(await evaluate('blankActions.filter(action=>action!=="getFloors" && action!=="listChats")'),['newChat','chat']);
  assert.equal(await evaluate('document.querySelector("#msg").value'),'баланс');
  await evaluate(`window.slowRequests=0;window.sentSignal=null;
    window.fetch=(url,init)=>{
      if(url!=='/api/chat' || JSON.parse(init.body).action!=='chat')return defaultFetch(url,init);
      window.slowRequests++;window.sentSignal=Boolean(init.signal);
      return new Promise(resolve=>{window.finishSlowReply=()=>resolve(Response.json({source:'model',message:'Ответ получен.'}))})
    };
    document.querySelector('form').requestSubmit();true`);
  await waitFor('slowRequests===1 && document.querySelector("#log .waiting")');
  assert.equal(await evaluate('sentSignal'),false);
  assert.equal(await evaluate('document.querySelector("#log .waiting").getAttribute("role")'),'status');
  assert.equal(await evaluate('document.querySelector("form button").disabled'),true);
  await evaluate('document.querySelector("form").requestSubmit();finishSlowReply();true');
  await waitFor('!document.querySelector("form button").disabled && document.querySelector("#log .answer:last-child")');
  assert.equal(await evaluate('slowRequests'),1);
  assert.equal(await evaluate('document.querySelector("#log article:last-child").textContent'),'Ответ получен.');
  await evaluate('window.fetch=defaultFetch;true');
  await openThreads();
  await clickControl('.archive-new');
  await waitFor('!document.querySelector("#intro").hidden && location.hash==="#chat" && !document.querySelector("#log article")');
  await view('overview');
  await waitFor('!document.querySelector("footer form button").disabled && document.querySelector("[data-view=overview][aria-current]")');
  const geometry=await evaluate(`(()=>{
    const a=document.querySelector('.overview').getBoundingClientRect(),b=document.querySelector('.assistant-pane').getBoundingClientRect();
    return {side:b.left>=a.right,stack:b.top>=a.bottom};
  })()`);
  assert.equal(kind==='desktop'?geometry.side:geometry.stack,true);
  await capture('start')
  await checkMonthlyCashflow({evaluate,waitFor,command,api,kind,capture,press})
  await evaluate(`window.responses=[];
    const originalFetch=window.fetch.bind(window);
    window.fetch=async (...args)=>{
      const response=await originalFetch(...args);
      if(args[0]==='/api/chat') {
        const body=JSON.parse(args[1].body);
        if(!['listChats','newChat','getChat','openArchive'].includes(body.action))responses.push({body, data:await response.clone().json(),status:response.status});
      }
      return response
    }; true`)
  async function perform(expression) {
    const index=await evaluate('responses.length')
    await evaluate(expression)
    await waitFor('responses.length > '+index)
    assert.equal(await evaluate('responses['+index+'].status'),200)
    return index
  }
  async function chat(message) {
    await waitFor('!document.querySelector("footer form button").disabled')
    return perform('document.querySelector("#msg").value='+JSON.stringify(message)+';document.querySelector("form").requestSubmit()')
  }
  async function balance() {
    const i=await chat('баланс')
    return evaluate('responses['+i+'].data.accounts[0].balanceMinor')
  }
  await view('pending')
  const emptyPending='document.querySelector("#activity").textContent.includes("Нет переводов на подтверждении")'
  await waitFor(emptyPending)
  await view('transactions')
  await evaluate("window.pendingFetch=window.fetch;window.fetch=(url,init)=>url==='/api/activity?view=pending'?Promise.resolve(Response.json({error:'fixture'},{status:503})):pendingFetch(url,init);true")
  await view('pending')
  await waitFor('document.querySelector("#activity button")?.textContent==="Повторить"')
  assert.ok(await evaluate('document.querySelector("#activity").textContent.includes("Обзор") && document.querySelector("#activity").textContent.includes("временно недоступен")'))
  await evaluate('window.fetch=pendingFetch;document.querySelector("#activity button").click()')
  await waitFor(emptyPending)
  await view('transactions')
  await waitFor('document.querySelector("#activity li")')
  await t.test('empty transaction filters give a recovery action and reset to bank data',async()=>{
    const selector='#activity .transaction-filters input';
    async function setFilter(field,value){
      const target=JSON.stringify(selector+'[name='+field+']');
      await evaluate('(()=>{const input=document.querySelector('+target+');input.value='+JSON.stringify(value)+';input.dispatchEvent(new Event("input",{bubbles:true}))})()');
    }
    const original=await evaluate('document.querySelectorAll("#activity li").length');assert.ok(original>0);
    await setFilter('payeeName','Отсутствующий контрагент 123456789');
    assert.equal(await evaluate('document.querySelector("#activity [role=status]").innerText'),'Операции не найдены. Уточните контрагента или измените период.');
    assert.equal(await evaluate('document.querySelectorAll("#activity li").length'),0);
    await setFilter('payeeName','');await setFilter('from','2099-01-01');
    assert.equal(await evaluate('document.querySelectorAll("#activity li").length'),0);
    await setFilter('from','');
    assert.equal(await evaluate('document.querySelectorAll("#activity li").length'),original);
    assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
  });
  assert.equal(await evaluate('Boolean(document.querySelector("[data-view=receipts]"))'),false)
  await view('chat')
  if(width<=800){
    assert.notEqual(await evaluate('document.activeElement.id'),'msg','mobile navigation leaves the keyboard closed')
    await clickControl('#msg')
  }
  assert.equal(await evaluate('document.activeElement.id'), 'msg')
  assert.equal(await evaluate('getComputedStyle(document.activeElement).outlineStyle'), 'none')
  assert.equal(await evaluate('getComputedStyle(document.querySelector("footer form")).borderTopColor'), 'rgb(104, 107, 119)')
  await evaluate(`window.bootOverlap=false;let active=0;const tracked=window.fetch;
    window.fetch=async(...args)=>{
      const action=args[0]==='/api/chat' && JSON.parse(args[1].body).action;
      if(!['chat','prepareIncoming'].includes(action))return tracked(...args);
      if(++active>1)bootOverlap=true;
      try{return await tracked(...args)}finally{active--}
    };
    document.querySelector('#incoming').click();
    document.querySelector('#msg').value='баланс';document.querySelector('form').requestSubmit();true`)
  await waitFor('responses.length===2 && document.querySelector("#log .answer")')
  assert.equal(await evaluate('bootOverlap'),false)
  await evaluate('document.querySelector("#income-prompt .income-actions button:last-child").click()')
  const first=await balance()
  const hist=await chat('история')
  assert.ok(await evaluate('JSON.parse(responses['+hist+'].data.message).transactions.length > 0'))
  const directory=await chat('кому ты можешь перевести деньги?')
  const catalog=await evaluate('responses['+directory+'].data.message')
  const number=/Мастерская «Демо-(\d{3})»/.exec(catalog)[1]
  const question=await chat('мастерской переведи 100 долларов')
  assert.match(await evaluate('responses['+question+'].data.message'),/100 USD/)
  const pick=await chat('мастерская '+number)
  const pending=await evaluate('responses['+pick+'].data.draft')
  assert.deepEqual([pending.payeeName,pending.currency,pending.accountId,pending.amountMinor,pending.status],['Мастерская «Демо-'+number+'»','USD','usd',10000,'pending'])
  await perform('[...document.querySelectorAll("aside button")].find(b=>b.checkVisibility() && !b.disabled && b.textContent==="Отменить").click()')
  await view('pending');await waitFor(emptyPending);await view('chat')
  const missing=await chat('слушай кинь пж 13 рублей с резервного, как обычно')
  assert.equal(await evaluate('Boolean(responses['+missing+'].data.draft)'),false)
  assert.match(await evaluate('responses['+missing+'].data.message'),/Уточните получателя/)
  const offer=await chat('Оплати');
  await waitFor('document.querySelector("dialog.payee-directory:modal input")');
  const rows=await evaluate('responses['+offer+'].data.payeeDirectory.payees');
  assert.equal(rows.length,27);
  await evaluate(`const search=document.querySelector('.payee-directory input');search.focus();search.value='Неизвестный';search.dispatchEvent(new Event('input'))`);
  assert.equal(await evaluate('document.querySelector(".payee-directory [role=status]").textContent'),'Совпадений нет.');
  await evaluate("search.value='';search.dispatchEvent(new Event('input'))");
  assert.equal(await evaluate('document.querySelectorAll(".payee-directory li").length'),rows.length);
  await evaluate("search.value='p1';search.dispatchEvent(new Event('input'));search.focus()");
  await key('ArrowDown','ArrowDown');
  assert.equal(await evaluate('document.activeElement.textContent'),rows[1].name+' · '+rows[1].id);
  await key('Enter','Enter');
  await waitFor('!document.querySelector("dialog.payee-directory[open]") && responses.at(-1)?.body.selection');
  assert.equal(await evaluate('responses.at(-1).body.selection.id'),rows[1].id);
  assert.equal(await evaluate('responses.at(-1).data.draft'),undefined);
  await evaluate("document.querySelector('#balance-floor').open=true");
  await waitFor("!document.querySelector('#balance-floor button').disabled");
  await evaluate("document.querySelector('#balance-floor input').value='999999';document.querySelector('#balance-floor button').click()");
  await waitFor("document.querySelector('#balance-floor [role=status]').textContent==='Порог сохранён.'");
  await evaluate("document.querySelector('#balance-floor').open=false");
  const propose=await chat('Перевод 75 BYN с основного получателю p0')
  await waitFor("document.querySelector('#log aside .balance-floor-warning')?.textContent.includes('ниже вашего порога')");
  assert.equal(await evaluate('responses['+propose+'].data.draft.amountMinor'),7500)
  assert.deepEqual(await items('#log .answer:last-of-type'),draftSteps);
  assert.equal(await balance(),first)
  const click = text => '[...document.querySelectorAll("button")].reverse().find(b=>b.checkVisibility() && !b.disabled && b.textContent==='+JSON.stringify(text)+').click()'
  const beforeOpen=await evaluate('responses.length')
  await view('pending')
  await waitFor('document.querySelector("#activity .pending-source")')
  const summary=await evaluate('document.querySelector("#activity li").textContent')
  assert.ok(summary.includes('75,00') && summary.includes('Основной') && summary.includes('Мастерская') && /\d{2}\.\d{2}\.\d{4}/.test(summary))
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'))
  await capture('pending-transfers')
  await evaluate('document.querySelector("#activity .pending-source").click()')
  await waitFor('document.activeElement.matches("#log aside")')
  assert.equal(await evaluate('responses.length'),beforeOpen)
  const confirmed=await perform(click('Подтвердить'))
  await waitFor('Boolean(document.querySelector("dialog[open]"))')
  assert.equal(await evaluate('getComputedStyle(document.querySelector("dialog[open]")).animationName'),motion==='reduce'?'none':'appear')
  for (const preference of ['reduce', 'no-preference']) {
    await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:preference}]})
    const styles=await evaluate(`['dialog[open]','#log .answer','#log aside'].map(selector=>{
      const style=getComputedStyle(document.querySelector(selector))
      return [style.animationName,style.animationDuration]
    })`)
    assert.deepEqual(styles,preference==='reduce'?Array(3).fill(['none','0s']):[['appear','0.22s'],['message-arrival','0.15s'],['message-arrival','0.15s']])
    if(preference==='no-preference'){
      assert.equal(await evaluate('getComputedStyle(document.querySelector("dialog[open]")).getPropertyValue("--receipt-y").trim()'),kind==='mobile'?'18px':'0px')
    }
  }
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:motion}]})
  await assertOnest('dialog[open] h2')
  assert.equal(await evaluate('getComputedStyle(document.querySelector("dialog[open] h2")).fontVariantNumeric'),'tabular-nums')
  assert.ok(await evaluate('[...document.querySelectorAll("dialog[open],#log aside")].every(el=>el.scrollWidth<=el.clientWidth+1)'))
  await capture('receipt')
  for(const type of ['mousePressed','mouseReleased']){
    await command('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,x:2,y:2})
  }
  await waitFor('!document.querySelector("dialog.operation-receipt[open]")')
  await view('pending');await waitFor(emptyPending)
  await view('transactions')
  const postedId=await evaluate('responses['+confirmed+'].data.receipt.transaction.id')
  const postedButton='document.querySelector('+JSON.stringify('[data-transaction-id="'+postedId+'"]')+')'
  await waitFor(postedButton)
  await evaluate(postedButton+'.focus()')
  async function key(key,code) {
    for(const type of ['keyDown','keyUp']) await command('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:key==='Enter'?13:27,text:type==='keyDown'&&key==='Enter'?'\r':''})
  }
  await key('Enter','Enter')
  await waitFor('document.querySelector("dialog.operation-receipt[open] details")')
  const persistedReceipt=await evaluate('document.querySelector("dialog.operation-receipt").textContent')
  const originalReceipt=await evaluate('responses['+confirmed+'].data.receipt.id')
  assert.ok(persistedReceipt.includes(originalReceipt),'history opens the original bank receipt for this transfer')
  await key('Escape','Escape')
  await waitFor('!document.querySelector("dialog[open]")')
  assert.equal(await evaluate('document.activeElement.closest("#activity li")!==null'),true)
  await view('pending')
  // Observe the click itself: fetching the ledger can outlast the 260ms animation.
  await evaluate(`document.addEventListener('click',function watch(event){
    const tab=event.target.closest('[data-view=transactions]');if(!tab)return;
    window.transactionTabAnimated=tab.getAnimations().some(animation=>animation.id==='text-activation');
    document.removeEventListener('click',watch);
  });true`)
  await view('transactions')
  await waitFor('document.querySelectorAll("#activity li").length>=3')
  assert.equal(await evaluate('document.querySelectorAll("#activity li").length===document.querySelectorAll("#activity li button.activity-text").length'),true)
  if(width>800)assert.equal(await evaluate('getComputedStyle(document.querySelector("[data-view=transactions]")).backgroundColor'),'rgba(0, 0, 0, 0)')
  assert.equal(await evaluate('window.transactionTabAnimated'),motion!=='reduce')
  assert.ok(await evaluate('document.querySelector("#activity").textContent.includes("75,00")'))
  const isolated=await evaluate('fetch("/api/activity?view=receipts",{credentials:"omit"}).then(r=>r.json())')
  assert.deepEqual(isolated,{receipts:[]})
  await view('chat')
  const replay=await perform('fetch("/api/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(responses['+confirmed+'].body)}).then(()=>true)')
  assert.deepEqual(await evaluate('responses['+replay+'].data.receipt'),await evaluate('responses['+confirmed+'].data.receipt'))
  assert.equal(await balance(),first-7500)
  await chat('Перевод 75 BYN с основного получателю p0')
  const rejected=await perform(click('Отменить'))
  assert.equal(await evaluate('responses['+rejected+'].data.receipt.status'),'cancelled')
  assert.equal(await balance(),first-7500)
  const sizes=kind==='desktop'?[[1280,720],[1600,900],[1024,576]]:[[390,844],[320,640]]
  for(const [w,h] of sizes){
    await command('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:width<=800})
    await perform('document.querySelector("#incoming").click()')
    await waitFor('document.querySelector("#income-prompt .income-actions")')
    assert.equal(await evaluate('document.querySelector("#income-prompt").matches(":modal") && !document.querySelector("#log .income-actions")'),true)
    assert.equal(await evaluate('responses.filter(r=>r.body.action==="incoming").length'),0)
    const layout=await evaluate(`(()=>{
      const card=document.querySelector(".income-card"),heading=card.querySelector("strong").getBoundingClientRect();
      const [yes,no]=[...card.querySelectorAll("button")].map(b=>b.getBoundingClientRect());
      return {below:yes.top>=heading.bottom,apart:no.left>=yes.right||no.top>=yes.bottom,
        fits:Math.max(yes.right,no.right)<=innerWidth,focus:document.activeElement.textContent,enter:getComputedStyle(card).animationName};
    })()`)
    assert.deepEqual(layout,{below:true,apart:true,fits:true,focus:'Отменить',enter:motion==='reduce'?'none':'message-arrival'})
    await evaluate('document.activeElement.click()')
    await waitFor('document.activeElement.id==="incoming" && !document.querySelector(".income-actions")')
  }
  await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<=800})
  assert.equal(await balance(),first-7500)
  await perform('document.querySelector("#incoming").click()')
  const credit=await perform(click('Сгенерировать'))
  await waitFor('!document.querySelector("#income-notice").hidden && document.activeElement.id==="incoming"')
  assert.equal(await evaluate('!!document.querySelector("dialog[open],.income-actions")'),false)
  const tx=await evaluate('responses['+credit+'].data.receipt')
  const amount=tx.amountMinor
  const money=await evaluate('new Intl.NumberFormat("ru-RU",{style:"currency",currency:'+JSON.stringify(tx.currency)+'}).format('+amount+'/100)')
  assert.equal(await evaluate('document.querySelector("#income-amount").textContent'),'+'+money)
  assert.equal(await evaluate('document.querySelector("#income-announcement[role=status]").textContent'),'Учебное поступление зачислено, '+money)
  // The receipt is immediately legible when the user requests reduced motion.
  for(const preference of ['no-preference','reduce']){
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:preference}]})
  const frames=await evaluate(`(()=>{
    const notice=document.querySelector('#income-notice');
    const tracks=notice.getAnimations({subtree:true});
    return [0,200,500].map(ms=>{
      for(const track of tracks){track.pause();track.currentTime=ms}
      const style=selector=>getComputedStyle(notice.querySelector(selector));
      return {y:new DOMMatrix(getComputedStyle(notice).transform).m42,
        ring:parseFloat(style('circle').strokeDashoffset),check:parseFloat(style('path').strokeDashoffset),
        amount:Number(style('strong').opacity),actions:Number(style('div').opacity)}
    })
  })()`)
  if(preference==='reduce'){
    assert.deepEqual(frames[0],frames[2]);assert.deepEqual(frames[1],frames[2]);
  }else{
    assert.ok(frames[0].y>frames[1].y && frames[1].y>frames[2].y)
    assert.ok(frames[1].ring>0 && frames[1].ring<1 && frames[1].check===1)
    assert.ok(frames[1].amount>frames[1].actions)
  }
  assert.deepEqual(frames[2],{y:0,ring:0,check:0,amount:1,actions:1})
  }
  await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:motion}]})
  async function verifyIncomeReceipt(){
    await waitFor('document.querySelector("dialog[open]")')
    assert.equal(await evaluate('document.querySelector("dialog[open] h2").textContent'),money)
    assert.equal(await evaluate('document.querySelector("dialog[open] p:last-of-type").textContent'),'Номер операции · '+tx.id)
  }
  await evaluate('document.querySelector("#income-open").focus()')
  await key('Enter','Enter')
  await verifyIncomeReceipt()
  await key('Escape','Escape')
  await waitFor('!document.querySelector("dialog[open]") && document.activeElement.id==="income-open"')
  await evaluate('document.querySelector("#income-dismiss").focus()')
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'),'Закрыть уведомление')
  await key('Enter','Enter')
  await waitFor('document.querySelector("#income-notice").hidden && !document.querySelector("#income-announcement").textContent && document.activeElement.id==="incoming"')
  assert.ok(Number.isSafeInteger(amount) && amount>0)
  assert.equal(await balance(),first-7500+amount)
  const batch=await chat('Два перевода с основного: получателю p0 10 BYN и получателю p1 20 BYN')
  assert.equal(await evaluate('responses['+batch+'].data.drafts.length'),2)
  await waitFor('[...document.querySelectorAll("aside button")].filter(b=>!b.disabled && b.textContent==="Подтвердить").length===2')
  assert.equal(await balance(),first-7500+amount)
  await perform(click('Изменить'))
  await waitFor('document.querySelector("dialog.draft-editor[open]")')
  assert.equal(await evaluate('document.activeElement.inputMode'),'decimal')
  assert.equal(await evaluate('!!document.querySelector(".draft-editor option[value=archive]")'),false)
  await evaluate('document.querySelector(".draft-editor input").value="1,234";document.querySelector(".draft-editor form").requestSubmit()')
  await waitFor('document.querySelector(".draft-editor [role=status]").textContent.includes("точностью")')
  await evaluate(click('Назад'))
  await waitFor('!document.querySelector(".draft-editor")')
  assert.equal(await evaluate('document.activeElement.textContent'),'Изменить')
  assert.equal(await evaluate('[...document.querySelectorAll("aside button")].filter(b=>!b.disabled && b.textContent==="Подтвердить").length'),2)
  await perform(click('Отменить'))
  await perform(click('Подтвердить'))
  await waitFor('Boolean(document.querySelector("dialog[open]"))')
  await evaluate(click('Закрыть'))
  assert.equal(await balance(),first-7500+amount-1000)
  await chat('Проверка разметки **как текст**')
  await waitFor('document.querySelector("#log article:last-child strong")')
  assert.equal(await evaluate('[...document.querySelectorAll("#log .mine")].at(-1).querySelector("strong")'),null)
  assert.deepEqual(await evaluate('[...document.querySelector("#log article:last-child").querySelectorAll("strong,em,ul,ol,code,a,img,script")].map(n=>n.localName)'),['strong','em','ul','code','ol','a'])
  assert.ok(await evaluate('document.querySelector("#log article:last-child").textContent.includes("<img")'))
  assert.equal(await evaluate('document.querySelector("#log article:last-child details")'),null);
  const usd=await chat('Перевод 10 USD получателю p0')
  assert.equal(await evaluate('responses['+usd+'].data.draft.currency'),'USD')
  await perform(click('Подтвердить'))
  await waitFor('Boolean(document.querySelector("dialog[open]"))')
  assert.match(await evaluate('document.querySelector("dialog[open]").textContent'),/USD|\$/)
  await evaluate(click('Закрыть'))
  assert.equal(await balance(),first-7500+amount-1000)
  await view('transactions')
  await waitFor('[...document.querySelectorAll("#activity li")].some(li=>li.textContent.includes("usd") && /USD|\\$/.test(li.textContent))')
  await view('chat')
  // Drop only the first reply after the actual isolated bank commits the replacement.
  const editBatch=await chat('Два перевода с основного: получателю p0 10 BYN и получателю p1 20 BYN')
  await perform(click('Изменить'))
  await waitFor('document.querySelector(".draft-editor[open]")')
  await evaluate(`const editor=document.querySelector(".draft-editor");
    editor.querySelector("input").value="12,34";
    const [account,payee]=editor.querySelectorAll("select");account.value="usd";payee.value="p2";
    const previousFetch=window.fetch;window.editAttempts=[];
    window.fetch=async(url,init)=>{
      if(url!=='/api/chat' || JSON.parse(init.body).action!=='replaceDraft')return previousFetch(url,init);
      const body=JSON.parse(init.body);window.editAttempts.push(body);
      const reply=await previousFetch(url,init);if(!reply.ok)return reply;
      if(editAttempts.length===1)throw Error('fixture interrupted response');
      return reply
    };
    editor.querySelector('form').requestSubmit();true`)
  await waitFor('document.querySelector(".draft-editor [role=status]").textContent.includes("неизвестен")')
  await evaluate(click('Повторить сохранение'))
  await waitFor('!document.querySelector(".draft-editor")')
  const attempts=await evaluate('editAttempts')
  assert.deepEqual(attempts[0],attempts[1])
  assert.deepEqual(attempts[0].terms,{accountId:'usd',currency:'USD',payeeId:'p2',amountMinor:1234})
  assert.ok(await evaluate('document.activeElement.closest("aside").textContent.includes("12,34")'))
  assert.equal(await evaluate('[...document.querySelectorAll("aside button")].filter(b=>!b.disabled && b.textContent==="Подтвердить").length'),2)
  const batchDrafts=await evaluate('responses['+editBatch+'].data.drafts')
  const revisions=await evaluate('responses.filter(r=>r.body.action==="replaceDraft").map(r=>r.data.draft.id)')
  assert.equal(revisions.length,2);assert.equal(revisions[0],revisions[1]);assert.notEqual(revisions[0],batchDrafts[1].draft.id)
  const termsCard=await evaluate('document.activeElement.closest("aside").textContent')
  assert.ok(termsCard.includes(revisions[0]) && termsCard.includes("USD") && termsCard.includes("p2"))
  assert.ok(await evaluate('[...document.querySelectorAll("aside")].some(el=>el.textContent.includes('+JSON.stringify(batchDrafts[0].draft.id)+') && el.querySelector("button[data-action=confirm]:enabled"))'))
  await perform(click('Подтвердить'))
  await waitFor('document.querySelector("dialog[open]")')
  assert.match(await evaluate('document.querySelector("dialog[open] h2").textContent'),/12,34/)
  await evaluate(click('Закрыть'))
  assert.ok(await evaluate('document.getElementById('+JSON.stringify('draft-'+revisions[0])+').textContent.includes("После подтверждения изменить платёж нельзя")'))
  {
    // Hold a response after it was saved and switch to an existing chat before delivery.
    await evaluate(`window.previousHistoryId=localStorage.getItem('vadarod.activeChat');
      window.beforeDelayed=window.fetch;
      window.fetch=async(url,init)=>{
        const response=await beforeDelayed(url,init);
        if(url==='/api/chat' && JSON.parse(init.body).action==='chat')await new Promise(r=>window.releaseReply=r);
        return response
      };
      document.querySelector('#msg').value='баланс';document.querySelector('form').requestSubmit();true`)
    await waitFor('!!window.releaseReply')
    await openThreads()
    await waitFor('document.querySelector(".archive-entry")');
    while(true){
      const loaded=await titles();
      if(loaded.includes(firstMessage))break;
      await clickControl('.archive-more');
      await waitFor('document.querySelectorAll(".archive-entry").length>'+loaded.length)
    }
    await press('[...document.querySelectorAll(".archive-entry")].find(b=>b.querySelector("strong").textContent==='+JSON.stringify(firstMessage)+')')
    await waitFor('document.querySelectorAll("#log article").length===52')
    await evaluate('releaseReply();window.fetch=beforeDelayed;true')
    await waitFor('location.hash==="#chat" && !document.querySelector("form button").disabled')
    assert.equal(await evaluate('document.querySelectorAll("#log article").length'),52)
    assert.equal(await evaluate('localStorage.getItem("vadarod.activeChat")'),old.id)
  }
  await evaluate('window.beforeReceiptReload=true')
  await reload()
  await waitFor('!window.beforeReceiptReload && document.querySelectorAll("#log article").length===52 && !document.querySelector("footer form button").disabled')
  await view('transactions')
  const creditLabel='Поступление · '+money
  await waitFor('[...document.querySelectorAll("#activity li button")].some(b=>b.textContent==='+JSON.stringify(creditLabel)+')')
  await evaluate('[...document.querySelectorAll("#activity li button")].find(b=>b.textContent==='+JSON.stringify(creditLabel)+').focus()')
  await key('Enter','Enter')
  await verifyIncomeReceipt()
  await key('Escape','Escape')
  await waitFor('!document.querySelector("dialog[open]") && document.activeElement.closest("#activity li")!==null')
  const boxChat=(await api({action:'newChat'})).chat;
  for(const message of [...["В первой коробке 17 деталей.","Во второй коробке 26 деталей.","Начинай итог с префикса СВОДКА:"],...Array(9).fill('баланс')]){
    await api({action:'chat',chatId:boxChat.id,message,requestId:crypto.randomUUID()});
  }
  await evaluate('history.replaceState(null,"","#chat");localStorage.setItem("vadarod.activeChat",'+JSON.stringify(boxChat.id)+')');
  await reload();
  await waitFor('document.querySelectorAll("#log article").length===24 && !document.querySelector("form button").disabled');
  await evaluate('document.querySelector("#msg").value='+JSON.stringify("Дай итог по двум коробкам: сколько деталей всего?")+';document.querySelector("form").requestSubmit()');
  await waitFor('document.querySelector("#log article:last-child")?.textContent==="Контекст проверен."');
  await waitFor('!document.querySelector("form button").disabled');
  const longCorrection='Новая запись: '+'деталь '.repeat(146)+"Поправка к первой коробке: теперь 19 деталей. Формат СВОДКА: сохраняется.";
  await evaluate('document.querySelector("#msg").value='+JSON.stringify(longCorrection)+';document.querySelector("form").requestSubmit()');
  await waitFor('document.querySelectorAll("#log article").length>=28 && !document.querySelector("form button").disabled');
  assert.match(await evaluate('document.querySelector("#log article:last-child").textContent.slice(-180)'),/Исправление внесено\.$/u);
  await reload();
  await waitFor('document.querySelector("#log article:last-child")?.textContent.endsWith("Исправление внесено.") && !document.querySelector("form button").disabled');
  await evaluate('document.querySelector("#msg").value='+JSON.stringify("Пересчитай итог после моего исправления.")+';document.querySelector("form").requestSubmit()');
  await waitFor('document.querySelector("#log article:last-child")?.textContent==="Обе длинные реплики доставлены."');

  {
  // Assert model-transport behavior against independent bank reads in the same browser session.
  const transactions=()=>evaluate('fetch("/api/activity?view=transactions").then(r=>r.json()).then(d=>d.transactions)');
  const mainBalance=async()=>(await api({action:'chat',message:'баланс'})).accounts.find(a=>a.id==='main');
  const beforeTransactions=await transactions(),account=await mainBalance();
  const payeeName='Мастерская «Демо-'+number+'»';
  const match=beforeTransactions.filter(t=>t.direction==='outgoing' && t.accountId==='main' && t.payeeName===payeeName).sort((a,b)=>a.at.localeCompare(b.at))[0];
  assert(match?.currency===account.currency && account.status==='open');
  const chainChat=(await api({action:'newChat'})).chat;
  await evaluate('localStorage.setItem("vadarod.activeChat",'+JSON.stringify(chainChat.id)+')');
  await reload();
  await waitFor('location.hash==="#chat" && document.querySelector("footer form")?.onsubmit && !document.querySelector("form button").disabled && document.querySelectorAll("#log article").length===0');
  async function chainTurn(message,expected){
    await evaluate('document.querySelector("#msg").value='+JSON.stringify(message)+';document.querySelector("form").requestSubmit()');
    await waitFor('document.querySelector("#log article:last-child")?.firstElementChild?.textContent==='+JSON.stringify(expected));
    await waitFor('!document.querySelector("form button").disabled');
  }
  const amount=(match.amountMinor/100).toFixed(2)+' '+match.currency;
  await chainTurn('Найди самое раннее списание с основного счёта в пользу '+payeeName+'.','Найдено списание: '+payeeName+', '+amount+'.');
  await chainTurn('На основном счёте хватит средств на такую же сумму?',account.name+': '+(account.balanceMinor/100).toFixed(2)+' '+account.currency+'. На '+amount+(account.balanceMinor>=match.amountMinor?' хватает.':' не хватает.'));
  await chainTurn('Подготовь такой же перевод, но на другую сумму.','Какую новую сумму в '+match.currency+' подготовить для '+payeeName+'?');
  assert.equal(await evaluate('document.querySelectorAll("#log button[data-action=confirm]").length'),0);
  const latest=beforeTransactions.filter(t=>t.direction==='outgoing' && t.accountId==='main').sort((a,b)=>b.at.localeCompare(a.at))[0];
  const lookup='Найди последнюю исходящую операцию с основного счёта. Назови получателя, сумму и валюту.';
  const repeat='Если хватает, подготовь такой же перевод тому же получателю с того же счёта. Только черновик.';
  const cash=n=>(n/100).toFixed(2)+' '+latest.currency;
  await chainTurn(lookup,latest.payeeName+' · '+cash(latest.amountMinor));
  await chainTurn('Хватит ли на основном счёте, чтобы повторить именно эту операцию? Покажи остаток и разницу.',
    'Средств хватает. '+account.name+': '+cash(account.balanceMinor)+'. Разница: '+cash(account.balanceMinor-latest.amountMinor)+'.');
  const other=(await api({action:'newChat'})).chat;
  const askIn=(id,message)=>api({action:'chat',chatId:id,message,requestId:crypto.randomUUID()});
  assert(!(await askIn(other.id,repeat)).draft);
  await evaluate(`window.repeatResult=null;
    const beforeRepeat=window.fetch.bind(window);
    window.fetch=async(...args)=>{
      const response=await beforeRepeat(...args);
      if(args[0]==='/api/chat' && JSON.parse(args[1].body).message===`+JSON.stringify(repeat)+`)window.repeatResult=await response.clone().json();
      return response;
    };true`);
  await evaluate('document.querySelector("#msg").value='+JSON.stringify(repeat)+';document.querySelector("form").requestSubmit()');
  await waitFor('window.repeatResult && document.querySelector("#log button[data-action=confirm]")');
  const repeated=await evaluate('window.repeatResult.draft');
  assert.deepEqual([repeated.status,repeated.payeeId,repeated.accountId,repeated.amountMinor,repeated.currency],['pending',latest.payeeId,latest.accountId,latest.amountMinor,latest.currency]);
  const corrected=await askIn(chainChat.id,'Подготовь такой же перевод, но на 12 BYN. Только черновик.');
  assert.equal(corrected.draft.amountMinor,1200);assert.equal(corrected.draft.payeeId,latest.payeeId);
  const insufficient=await askIn(chainChat.id,'Подготовь такой же перевод, но на 999999 BYN. Только черновик.');
  assert(!insufficient.draft);assert.match(insufficient.message,/Недостаточно средств/);
  assert.deepEqual(await transactions(),beforeTransactions);
  assert.equal((await mainBalance()).balanceMinor,account.balanceMinor);

  // Exercise the slash command from the composer with an older chat reference present.
  const newest=beforeTransactions.filter(t=>t.direction==='outgoing').sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
  const beforeCards=await evaluate('document.querySelectorAll("#log button[data-action=confirm]").length');
  await evaluate(`window.commandDraft=null;
    const previous=window.fetch;
    window.fetch=async(...args)=>{
      const response=await previous(...args);
      if(args[0]==='/api/chat' && JSON.parse(args[1].body).message==='/повтор')window.commandDraft=(await response.clone().json()).draft;
      return response;
    };
    document.querySelector("#msg").value="/повтор";document.querySelector("form").requestSubmit()`);
  await waitFor('window.commandDraft && document.querySelectorAll("#log button[data-action=confirm]").length==='+String(beforeCards+1));
  const commandDraft=await evaluate('window.commandDraft');
  for(const key of ['accountId','payeeId','amountMinor','currency'])assert.equal(commandDraft[key],newest[key]);
  assert.equal(commandDraft.status,'pending');
  assert.deepEqual(await transactions(),beforeTransactions);
  assert.equal((await mainBalance()).balanceMinor,account.balanceMinor);
  }
  await evaluate('document.querySelector("#msg").value='+JSON.stringify(timeoutMessage)+';document.querySelector("form").requestSubmit()');
  await waitFor('document.querySelector("#log article:last-child")?.textContent.includes("Истекло время ожидания ответа модели.") && !document.querySelector("form button").disabled');
  assert.equal(await evaluate('document.querySelector("#log article:last-child strong")?.textContent'),'Сообщение сервиса');
  assert.deepEqual(await items('#log article:last-child'),['Проверил счета и остатки']);
  await reload();
  await waitFor('document.querySelector("#log article.archived:last-child")?.textContent.includes("Истекло время ожидания ответа модели.")');
  assert.equal(await evaluate('document.querySelector("#log article:last-child strong")?.textContent'),'Сообщение сервиса');
  assert.deepEqual(await items('#log article:last-child'),['Проверил счета и остатки']);
  await openThreads();
  // The example prompt creates the first chat on submission, even if its reservation is slow.
  await evaluate(`const createChatFetch=window.fetch;
    window.fetch=async (...args)=>{
      if(args[0]==='/api/chat' && JSON.parse(args[1].body).action==='newChat'){
        window.fetch=createChatFetch;
        await new Promise(resolve=>{window.releaseChatCreation=resolve});
      }
      return createChatFetch(...args);
    };
    true`);
  await clickControl('.archive-new');
  await waitFor('!document.querySelector("#intro").hidden && location.hash==="#chat"');
  assert.equal(await evaluate('Boolean(window.releaseChatCreation)'),false);
  assert.ok(await evaluate('document.querySelector("#intro nav [data-batch-example]")'));
  assert.equal(await evaluate('document.querySelector("#intro [data-promise-start]").textContent'),'Новое план-поступление');
  assert.ok(await evaluate('[...document.querySelectorAll("#intro nav button")].some(b=>b.textContent==="Покажи список план-поступлений")'));
  await evaluate('document.querySelector("#intro nav button").focus()');
  await key('Enter','Enter');
  await waitFor('document.querySelector("footer form button").disabled');
  await waitFor('typeof window.releaseChatCreation==="function"');
  await evaluate("window.releaseChatCreation()");
  await waitFor('document.querySelector("#log .mine")?.textContent==="Показать баланс" && document.querySelector("#intro").hidden && document.querySelector("#log .answer")');
  await evaluate("document.querySelector('#balance-floor').open=true");
  await waitFor("document.querySelector('#balance-floor input').value==='999999.00'");
  await view('promises');
  await waitFor('document.querySelector(".promised-incoming h1")?.textContent==="План-поступления"');
  assert.equal(await evaluate('document.querySelector("[data-view=promises]").textContent'),'План-поступления');
  await evaluate(click('Добавить план-поступление'));
  await evaluate(`(()=>{const f=document.querySelector('.promised-incoming form');f.querySelector('input[type=text]').value='Демо-Фирма';f.querySelectorAll('input[type=text]')[1].value='17,25';f.querySelector('input[type=date]').value='2026-12-15';f.requestSubmit();return true})()`);
  const addedPromise = '[...document.querySelectorAll(".promised-incoming article")].find(el=>el.textContent.includes("Демо-Фирма"))';
  const promiseButton = name => '[...('+addedPromise+').querySelectorAll("button")].find(b=>b.textContent==='+JSON.stringify(name)+').click()';
  await waitFor(addedPromise);
  await evaluate(promiseButton('Изменить'));
  await evaluate("document.querySelector('.promised-incoming form select').value='USD';document.querySelector('.promised-incoming form select').dispatchEvent(new Event('change'));document.querySelector('.promised-incoming form').requestSubmit()");
  await waitFor('('+addedPromise+')?.textContent.match(/USD|\\$/)');
  await evaluate(promiseButton('Отменить план-поступление'));
  await waitFor('('+addedPromise+')?.textContent.includes("Отменено")');
  await view('pending')
  await waitFor('document.querySelector("#activity .pending-source")')
  await evaluate('window.pendingReload=true')
  await reload()
  await waitFor('!window.pendingReload && document.querySelector("[data-view=pending][aria-current]") && document.querySelector("#activity .pending-source")')
  const beforeOpenArchive=await evaluate('fetch("/api/activity?view=receipts").then(r=>r.json())')
  await evaluate('document.querySelector("#activity .pending-source").click()')
  await waitFor('document.querySelector("[data-view=chat][aria-current]") && document.querySelector("#log .archived")')
  assert.equal(await evaluate('document.querySelectorAll("#log [data-action=confirm]").length'),0)
  assert.deepEqual(await evaluate('fetch("/api/activity?view=receipts").then(r=>r.json())'),beforeOpenArchive)
  const countPromises=async()=>(await api({action:'listPromises'})).records.length;
  const beforeReview=await countPromises();
  for(const [which,change,message] of [['declinePromise',0,plannedRequest],['acceptPromise',1,legacyPromise]]){
    await waitFor('!document.querySelector("footer form button").disabled');
    await evaluate('document.querySelector("#msg").value='+JSON.stringify(message)+';document.querySelector("footer form").requestSubmit()');
    const selector='[data-promise-decision="'+which+'"]';
    await waitFor('document.querySelector('+JSON.stringify(selector)+')');
    const currentCard='#log article:last-child .promise-review';
    assert.equal(await evaluate('document.querySelector('+JSON.stringify(currentCard+' h3')+').textContent'),'Проверьте план-поступление');
    assert.equal(await evaluate('document.querySelector('+JSON.stringify(currentCard+' [data-promise-decision=acceptPromise]')+').textContent'),'Записать план-поступление');
    assert.equal(await countPromises(),beforeReview);
    await evaluate('document.querySelector('+JSON.stringify(selector)+').click()');
    await waitFor('!document.querySelector('+JSON.stringify(selector)+')');
    assert.equal(await countPromises(),beforeReview+change);
  }
  await reload();
  await waitFor('document.querySelector("#log .archived")');
  assert.equal(await evaluate('document.querySelectorAll("[data-promise-decision]").length'),0);
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
  // Resolve each immutable bank draft separately after changing chats and reloading.
  await openThreads();
  await clickControl('.archive-new');
  await waitFor('!document.querySelector("#intro").hidden && location.hash==="#chat"');
  await evaluate('document.querySelector("[data-batch-example]").click()');
  await waitFor('document.querySelectorAll(".batch-drafts aside").length===2');
  const ids=await evaluate('[...document.querySelectorAll(".batch-drafts aside")].map(node=>node.id.slice(6))');
  assert.equal(new Set(ids).size,2);
  const receipts=()=>evaluate("fetch('/api/activity?view=receipts').then(r=>r.json()).then(data=>data.receipts)");
  const receiptCount=(await receipts()).length;
  await openThreads();
  await clickControl('.archive-new');
  await waitFor('!document.querySelector("#intro").hidden && location.hash==="#chat"');
  await view('pending');
  await reload();
  const pendingButton=id=>'#activity [data-review-draft="'+id+'"]';
  const reviewButton=id=>'document.querySelector('+JSON.stringify(pendingButton(id))+')';
  await waitFor(reviewButton(ids[0]));
  const foreign=await fetch(demo.url+'/api/activity?view=draft&id='+ids[0]);
  assert.equal(foreign.status,401);
  const ownSession=await fetch(demo.url+'/api/chat',{method:'POST',
    headers:{Origin:demo.url,'Content-Type':'application/json'},body:JSON.stringify({action:'getOverview'})});
  assert.equal(ownSession.status,200);
  const otherCookie=ownSession.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  const unrelated=await fetch(demo.url+'/api/activity?view=draft&id='+ids[0],{headers:{Cookie:otherCookie}});
  assert.equal(unrelated.status,404);
  assert.equal((await unrelated.json()).ticket,undefined);
  assert.equal((await receipts()).length,receiptCount);
  await evaluate(reviewButton(ids[0])+'.click()');
  await waitFor('document.querySelector(".pending-review [data-action=confirm]")');
  assert.ok(await evaluate('document.querySelector(".pending-review").textContent.includes("25,00")'));
  assert.ok(await evaluate('document.querySelector(".pending-review").scrollWidth<=document.querySelector(".pending-review").clientWidth+1'));
  await evaluate('document.querySelector(".pending-review [data-action=confirm]").click()');
  await waitFor('document.querySelector("dialog[aria-label=Квитанция][open]")');
  await key('Escape','Escape');await key('Escape','Escape');
  await waitFor('!'+reviewButton(ids[0])+' && '+reviewButton(ids[1]));
  const receipt=(await receipts()).filter(row=>row.draftId===ids[0]);
  assert.equal(receipt.length,1);assert.equal(receipt[0].transaction.amountMinor,2500);
  const sourceForSecond=reviewButton(ids[1])+'.closest("li").querySelector(".pending-source")';
  await evaluate(sourceForSecond+'.click()');
  const archiveButton='#log .archived [data-review-draft="'+ids[1]+'"]';
  await waitFor('document.querySelector('+JSON.stringify(archiveButton)+')');
  await evaluate('document.querySelector('+JSON.stringify(archiveButton)+').click()');
  await waitFor('document.querySelector(".pending-review [data-action=cancel]")');
  assert.ok(await evaluate('document.querySelector(".pending-review").textContent.includes("40,00")'));
  const actionBoxes=await evaluate(`Array.from(document.querySelectorAll('.pending-review .transfer-actions>button'),b=>{
    const r=b.getBoundingClientRect();return {label:b.textContent,x:r.x,y:r.y,w:r.width,h:r.height}
  })`);
  assert.deepEqual(actionBoxes.map(b=>b.label),['Изменить','Подтвердить','Отменить']);
  const firstAction=actionBoxes[0];
  assert.ok(actionBoxes.every(b=>Math.abs(b.w-firstAction.w)<1 && b.h===firstAction.h && b.h>=44));
  assert.ok(actionBoxes.every(b=>b.y===firstAction.y) || actionBoxes.every(b=>b.x===firstAction.x));
  await evaluate('document.querySelector(".pending-review [data-action=cancel]").click()');
  await waitFor('document.querySelector(".pending-review").textContent.includes("Перевод отменён")');
  await key('Escape','Escape');
  assert.equal((await receipts()).length,receiptCount+1);
  const closedStatus=await evaluate('fetch("/api/activity?view=draft&id='+ids[1]+'").then(r=>r.status)');
  assert.equal(closedStatus,409);
  await t.test('assistant review actions require the user to open and confirm verified bank data',
    ()=>checkAssistantActions({evaluate,waitFor,view,press,api,key,command,capture}));
  await t.test('a newly created outgoing recipient can be selected and drafted after a lost response',
    ()=>checkNewPayee({evaluate,waitFor,view,press,api,command,key,capture}));
  await t.test('independent drafts for the same recipient remain unexecuted',
    ()=>samePayee.check({evaluate,waitFor,view,press,api}));
  await t.test('unavailable funds remain visible in history and draft edits can be corrected',
    ()=>checkInsufficientFunds({evaluate,waitFor,view,press,api}));
  await t.test('suggested or typed payer names continue only the active promise',()=>checkPayerDirectory({evaluate,waitFor,view,press,api}));
  await t.test('counterparties are saved by hand in chat and selectable before promising an amount',
    ()=>checkCounterpartyChat({evaluate,waitFor,view,press,api,command}));
  await t.test('manual promise fields accept real input and save one expected payment after reload',
    ()=>checkManualPromise({evaluate,waitFor,command,view,press,api,reload}));
  await checkDocumentReview({evaluate,waitFor,key,view,api,motion,command});
  await t.test('created documents can be downloaded unchanged, signed, sent or withdrawn by hand',
    ()=>checkDocumentCreate({evaluate,waitFor,command,view,press,api,reload,key}));
  await checkSectionNavigation({command,evaluate,waitFor,view,press,click:clickControl,width,height});
  await t.test('voice dictation can be cancelled or edited before sending and speaks only the answer',
    ()=>checkVoice({evaluate,waitFor,view,press}));
  await t.test('render GFM and safe HTML text in live and reopened replies',()=>checkMarkdown({evaluate,waitFor,view,press}));
  await t.test('chat forms and composer stay reachable while scrolling a long conversation',
    ()=>checkChatScroll({command,evaluate,waitFor,view,press,width,height}));
  if(kind==='mobile')await t.test('embedded forecasts keep all account panels inside the mobile viewport during edge swipes',
    ()=>checkEmbeddedForecast({evaluate,waitFor,command,ws,url:demo.url,width}));

})
