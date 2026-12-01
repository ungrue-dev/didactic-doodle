import assert from 'node:assert/strict';

const floorRequest='Установи порог остатка 500 BYN на основном счёте.';
const incomeRequest='Открой окно создания учебного поступления.';
const documentRequest='Открой смету на печать каталога для просмотра и подписи.';
const badDocumentRequest='Открой документ с номером missing-doc.';
const requests=new Map([
  [floorRequest,['prepareBalanceFloor',{accountId:'main',currency:'BYN',floorMinor:50000}]],
  [incomeRequest,['reviewDestination',{kind:'incoming'}]],
  [documentRequest,['reviewDestination',{kind:'document',id:'estimate'}]],
  [badDocumentRequest,['reviewDestination',{kind:'document',id:'missing-doc'}]],
]);

export function assistantActionModel(url,messages){
  if(!new URL(url).pathname.endsWith('/chat/completions') || !messages)return;
  const text=messages.findLast(m=>m.role==='user')?.content;
  const promise=/^Отмени план-поступление ([\w-]+)$/.exec(text||'');
  const reserveChart=/^Открой график резервного счёта на (\d{4}-\d{2}-\d{2})\.$/.exec(text||'');
  let entry=requests.get(text);
  if(promise)entry=['preparePromiseReview',{mode:'cancel',id:promise[1]}];
  if(reserveChart)entry=['reviewDestination',{kind:'cashflow',accountId:'reserve',date:reserveChart[1]}];
  if(!entry)return;
  if(text===floorRequest && messages.at(-1).role==='tool')return new Response(null,{status:503});
  const [name,args]=entry;
  const message=messages.at(-1).role==='user'?
    {tool_calls:[{id:'review',type:'function',function:{name,arguments:JSON.stringify(args)}}]}:
    {content:'Проверьте результат в чате.'};
  return Response.json({choices:[{message}]});
}

export async function checkAssistantActions({evaluate,waitFor,view,press,api,key,command,capture}){
  const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const count=selector=>'document.querySelectorAll('+JSON.stringify(selector)+').length';
  const card='.workspace-review';
  const button='[data-open-review]';
  const settings='dialog.workspace-settings[open]';
  const floor=async()=> (await api({action:'getFloors'})).accounts.find(a=>a.id==='main').floorMinor;
  async function ask(text,expectsCard=true){
    const before=await evaluate(count('#log article'));
    await waitFor('!document.querySelector("footer form button").disabled');
    await evaluate(`document.querySelector('#msg').value=${JSON.stringify(text)};document.querySelector('footer form').requestSubmit()`);
    await waitFor(`${count('#log article')}>${before} && !document.querySelector('footer form button').disabled`);
    const last=element('#log article:last-child');
    if(expectsCard)await waitFor(last+`?.querySelector('${card} ${button}')`);
    return last;
  }
  async function openReview(last){await press(last+`.querySelector('${card} ${button}')`);}
  async function newChat(){
    await view('chats');await press(element('.archive-new'));
    await waitFor('document.body.dataset.page==="chat" && !document.querySelector("footer form button").disabled');
  }

  await newChat();
  const originalFloor=await floor();assert.notEqual(originalFloor,50000);
  let last=await ask(floorRequest);assert.equal(await floor(),originalFloor);
  assert.match(await evaluate(last+'.innerText'),/Сообщение сервиса/);
  await openReview(last);await waitFor(element(settings));
  const displayed=await evaluate(element(settings)+'.innerText');assert.match(displayed,/500/);assert.match(displayed,/BYN/);
  await press(element(settings+' [data-cancel-review]'));await waitFor('!'+element(settings));
  assert.equal(await floor(),originalFloor);

  // Return to the recorded conversation, resolve the review through the server and apply once.
  await command('Page.reload',{});
  await waitFor(element('#log .archived '+card+' '+button));
  assert.match(await evaluate(element('#log .archived '+card)+".closest('article').innerText"),/Сообщение сервиса/);
  await press(element('#log .archived '+card+' '+button));
  await waitFor(element(settings+' [data-apply-review]'));
  await press(element(settings+' [data-apply-review]'));
  await waitFor(element(settings+' [role=status]')+"?.textContent.includes('Порог сохранён')");
  assert.equal(await floor(),50000);
  await press(element(settings+' [data-cancel-review]'));await waitFor('!'+element(settings));

  const before=await api({action:'getOverview'});
  const balances=data=>data.accounts.map(({id,balanceMinor})=>({id,balanceMinor}));
  last=await ask(incomeRequest);await openReview(last);
  const prompt='#income-prompt[open]';await waitFor(element(prompt));
  assert.deepEqual(balances(await api({action:'getOverview'})),balances(before));
  await press(`[...${element(prompt)}.querySelectorAll('button')].find(b=>b.textContent==='Отменить')`);
  await waitFor('!'+element(prompt));assert.deepEqual(balances(await api({action:'getOverview'})),balances(before));

  await openReview(last);await press(element(prompt+' [data-action=generate]'));
  await waitFor('!'+element(prompt));
  const credited=await api({action:'getOverview'});
  const income=credited.transactions.find(tx=>!before.transactions.some(t=>t.id===tx.id));
  assert(income && income.direction==='incoming' && income.amountMinor>0);
  for(const a of before.accounts){
    const expected=a.balanceMinor+(a.id===income.accountId?income.amountMinor:0);
    assert.equal(credited.accounts.find(other=>other.id===a.id).balanceMinor,expected);
  }
  await openReview(last);await press(element(prompt+' [data-action=generate]'));
  await waitFor('!'+element(prompt));
  const replayed=await api({action:'getOverview'});
  assert.deepEqual(balances(replayed),balances(credited));
  assert.deepEqual(replayed.transactions,credited.transactions);
  await press(element('#income-dismiss'));
  await waitFor(element('#income-notice')+'.hidden');


  const originalDoc=(await api({action:'readDocument',id:'estimate'})).document;
  last=await ask(documentRequest);await openReview(last);
  const documentDialog='dialog.business-document[open]';await waitFor(element(documentDialog));
  assert((await evaluate(element(documentDialog)+'.innerText')).includes(originalDoc.title));
  await key('Escape','Escape');await waitFor('!'+element(documentDialog));
  assert.deepEqual((await api({action:'readDocument',id:'estimate'})).document,originalDoc);

  await view('chat');
  const records=async()=> (await api({action:'listPromises'})).records;
  const promise=(await records()).find(row=>['open','overdue'].includes(row.status));assert(promise);
  last=await ask('Отмени план-поступление '+promise.id);
  assert.equal(await evaluate(last+`.querySelector('${card} ${button}').textContent`),'Проверить план-поступление');
  await openReview(last);
  const cancelPromise="[...document.querySelectorAll('#activity button')].find(b=>b.textContent==='Подтвердить отмену')";
  await waitFor('Boolean('+cancelPromise+')');
  assert.deepEqual((await records()).find(row=>row.id===promise.id),promise);
  await press(cancelPromise);
  await waitFor('!('+cancelPromise+')');
  assert.equal((await records()).find(row=>row.id===promise.id).status,'cancelled');

  await view('overview');
  const chart=(await api({action:'getOverview'})).monthlyCashflow;
  const mainChart='#dashboard .account-forecast[data-account-id="main"] [role=slider]';
  await waitFor(element(mainChart));
  await evaluate(element('[data-account-next]')+'.focus()');
  await key('Home','Home');
  await waitFor(element(mainChart)+'.checkVisibility()');
  await evaluate(element(mainChart)+'.focus()');
  await key('End','End');

  const readDates=()=>evaluate("Object.fromEntries(Array.from(document.querySelectorAll('#dashboard .account-forecast'),card=>[card.dataset.accountId,card.querySelector('time').dateTime]))");
  const priorDates=await readDates();
  assert.equal(priorDates.main,chart.endInclusive);
  await view('chat');
  const target=chart.today===chart.endInclusive?chart.start:chart.endInclusive;
  last=await ask('Открой график резервного счёта на '+target+'.');
  await openReview(last);
  const reserve='#dashboard .account-forecast[data-account-id="reserve"]';
  await waitFor(`location.hash==='#overview' && document.activeElement===${element(reserve+' [role=slider]')}`);
  assert.deepEqual(await readDates(),{...priorDates,reserve:target});
  assert.equal(await evaluate("document.querySelector('#dashboard .account-forecast:not([inert])')?.dataset.accountId"),'reserve');
  assert.equal(await evaluate("document.querySelectorAll('#dashboard .account-forecast:not([inert])').length"),1);
  assert.equal(await evaluate(`${element(reserve+' [role=slider]')}.getAttribute('aria-valuenow')`),String(Number(target.slice(-2))));
  assert.equal(await evaluate(`(()=>{const r=${element(reserve)}.getBoundingClientRect();return r.top>=-1 && r.top<innerHeight && r.bottom>0})()`),true);
  await evaluate("Promise.all(Array.from(document.querySelectorAll('.cashflow-plot')).flatMap(plot=>plot.getAnimations().map(animation=>animation.finished))).then(()=>true)");
  await capture('reserve-from-chat');
  await view('chats');await waitFor(element('.archive-panel')+'?.checkVisibility()');

  await view('chat');last=await ask(badDocumentRequest,false);
  assert.equal(await evaluate(last+`.querySelector('${card}')!==null`),false);
  assert.equal(await evaluate(element(documentDialog)+'!==null'),false);
}
