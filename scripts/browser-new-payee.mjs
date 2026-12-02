import assert from 'node:assert/strict';
import {checkDirectoryBackdrop,dismissDirectory,pickerTrigger} from './browser-directory-dialog.mjs';

export async function checkNewPayee({evaluate,waitFor,view,press,api,command,key,capture}){
  const picker='dialog.counterparty-dialog.payee-directory[open]',name='ООО «Морская карта»';
  const node=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const button=text=>'[...'+node(picker)+'.querySelectorAll("button")].find(b=>b.textContent==='+JSON.stringify(text)+')';
  const search=node(picker+' input[type=search]'),edit=node(picker+' .payer-editor input');
  const activity=key=>evaluate('fetch("/api/activity?view='+key+'").then(r=>r.json()).then(d=>d.'+key+')');
  const balances=async()=>(await api({action:'getOverview'})).accounts.map(({id,balanceMinor})=>({id,balanceMinor}));
  const openingBalances=await balances(); // Establish the bank cookie before parallel activity reads.
  const baseline=[openingBalances,...await Promise.all([activity('transactions'),activity('receipts'),activity('pending')])];
  const send=message=>evaluate('document.querySelector("#msg").value='+JSON.stringify(message)+';document.querySelector("footer form").requestSubmit()');
  await view('chats');await press(node('.archive-new'));
  const ready='!document.querySelector("footer form button").disabled';
  await waitFor('location.hash==="#chat" && '+ready);
  await evaluate(`window.payeeOriginalFetch=window.fetch;window.payeeResults=[];
    window.fetch=async(...args)=>{
      const response=await window.payeeOriginalFetch(...args);
      if(args[0]==='/api/chat' && args[1]?.body){
        const body=JSON.parse(args[1].body);
        if(body.action==='refreshPayeeDirectory')window.renewedPayeeDirectory=(await response.clone().json()).payeeDirectory;
        if(['chat','createCounterparty'].includes(body.action)){
          window.payeeResults.push({body,status:response.status,data:await response.clone().json()});
          if(body.message==='37 BYN с основного' && response.ok && window.payeeResults.filter(r=>r.body.message===body.message).length===1)
            throw TypeError('Connection dropped after the bank returned the draft');
          if(body.purpose==='payee' && response.ok && window.payeeResults.filter(r=>r.body.purpose==='payee').length===1)
            return Response.json({error:'Ответ банка не доставлен.'},{status:503});
        }
      }
      return response;
    };true`);
  try{
    await send('Оплати');await waitFor(search+' && '+ready);
    const offer=await evaluate('window.payeeResults.at(-1)');
    assert.ok(offer.data.payeeDirectory.listId);assert(!offer.data.payeeDirectory.payees.some(p=>p.name===name));
    await evaluate('Promise.all('+node(picker)+'.getAnimations().map(animation=>animation.finished)).then(()=>true)');
    await capture('recipient-directory');
    await evaluate(search+'.value="Демо";'+search+'.dispatchEvent(new Event("input"))');
    await checkDirectoryBackdrop({evaluate,waitFor,command});
    assert.ok(await evaluate(node(pickerTrigger)+'.checkVisibility()'));
    assert.equal(await evaluate('window.payeeResults.length'),1);
    await press(node(pickerTrigger));await waitFor(search+' && '+ready);
    assert.equal(await evaluate(search+'.value'),'Демо');
    await dismissDirectory({press,waitFor,key},'escape');
    await evaluate(node(pickerTrigger)+'.focus()');await key('Enter','Enter');
    await waitFor(search+' && '+ready);
    await dismissDirectory({press,waitFor,key});
    assert.equal(await evaluate('window.payeeResults.length'),1);
    assert.deepEqual(await activity('pending'),baseline[3]);
    await view('chats');
    const opened='[...document.querySelectorAll(".archive-entry")].find(b=>b.querySelector("strong")?.textContent==="Оплати")';
    await waitFor(opened);await press(opened);
    await waitFor(node(pickerTrigger));
    await press(node(pickerTrigger));await waitFor(search+' && '+ready);
    await waitFor('Boolean(window.renewedPayeeDirectory)');
    const renewed=await evaluate('window.renewedPayeeDirectory');
    assert.notEqual(renewed.listId,offer.data.payeeDirectory.listId);
    assert.equal(renewed.questionId,offer.data.payeeDirectory.questionId);

    await evaluate(search+'.value='+JSON.stringify(name)+';'+search+'.dispatchEvent(new Event("input"))');
    assert.equal(await evaluate(node(picker+' [role=status]')+'.textContent'),'Совпадений нет.');
    await press(button('Создать контрагента'));
    assert.equal(await evaluate(edit+'.value'),name);
    await press(button('Отменить'));
    assert.equal(await evaluate(search+'.value'),name);
    assert.equal(await evaluate('document.activeElement==='+search),true);
    assert.equal(await evaluate('window.payeeResults.length'),1);
    await press(button('Создать контрагента'));await press(button('Сохранить и выбрать'));
    await waitFor(node(picker+' .payer-editor [role=status]')+'?.textContent.includes("не доставлен")');
    await press(button('Сохранить и выбрать'));
    await waitFor('!'+node(picker)+' && '+ready+' && window.payeeResults.some(r=>r.body.selection)');
    const requests=await evaluate('window.payeeResults');
    const saves=requests.filter(r=>r.body.purpose==='payee');
    assert.equal(saves.length,2);assert.equal(saves[0].status,200);assert.deepEqual(saves[1],saves[0]);
    const {payee}=saves[0].data;
    assert.equal(payee.name,name);assert.ok(payee.id);assert.equal(saves[0].body.confirmed,true);
    const selected=requests.at(-1);
    assert.equal(selected.status,200);assert.equal(selected.body.chatId,offer.body.chatId);
    assert.deepEqual(selected.body.selection,{id:payee.id,listId:renewed.listId});
    assert.equal(selected.data.draft,undefined);assert.deepEqual(await activity('pending'),baseline[3]);
    const stale=await evaluate(`(async()=>{
      const old=window.payeeResults.find(r=>r.body.purpose==='payee').body;
      const response=await window.payeeOriginalFetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...old,requestId:crypto.randomUUID(),name:'ООО «Устаревший список»'})});
      return response.status;
    })()`);
    assert.equal(stale,409);
    await send('37 BYN с основного');
    const retryButton='[...document.querySelectorAll("#log button")].find(b=>b.textContent==="Повторить запрос")';
    await waitFor(retryButton+' && '+ready);
    assert.equal((await activity('pending')).filter(d=>!baseline[3].some(old=>old.id===d.id)).length,1);
    await press(retryButton);
    await waitFor(node('#log .transfer-card')+' && '+ready);
    const attempts=await evaluate("window.payeeResults.filter(r=>r.body.message==='37 BYN с основного')");
    assert.equal(attempts.length,2);
    assert.deepEqual(attempts[1].body,attempts[0].body);
    assert.equal(attempts[1].data.draft.id,attempts[0].data.draft.id);
    assert.deepEqual(attempts[1].data.actionLog,['status_read','awaiting_confirmation']);
    assert.equal(await evaluate('[...document.querySelectorAll("#log .mine")].filter(el=>el.textContent==="37 BYN с основного").length'),1);
    const draft=(await evaluate('window.payeeResults.at(-1)')).data.draft;
    assert.deepEqual([draft.payeeId,draft.payeeName,draft.accountId,draft.amountMinor,draft.status],[payee.id,name,'main',3700,'pending']);
    assert.equal((await activity('pending')).filter(d=>!baseline[3].some(old=>old.id===d.id)).length,1);
    // If only the recipient is missing, choosing from the reopened dialog completes
    // the same transfer. Browsing and closing the catalog must not create another one.
    await view('chats');await press(node('.archive-new'));
    const previousIds=new Set((await activity('pending')).map(row=>row.id));
    await send('Подготовь перевод 39 BYN с резервного счёта');
    await waitFor(search+' && '+ready);
    await dismissDirectory({press,waitFor,key},'escape');
    assert.deepEqual(new Set((await activity('pending')).map(row=>row.id)),previousIds);
    await press(node(pickerTrigger));await waitFor(search+' && '+ready);
    await evaluate(search+'.value='+JSON.stringify(name)+';'+search+'.dispatchEvent(new Event("input"))');
    assert.equal(await evaluate('document.activeElement==='+search),true);
    for(const type of ['keyDown','keyUp']){
      await command('Input.dispatchKeyEvent',{type,key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40});
    }
    assert.equal(await evaluate('document.activeElement==='+node(picker+' li button')),true);
    await key('Enter','Enter');
    await waitFor(node('#log .transfer-card')+' && '+ready);
    const last=await evaluate('window.payeeResults.at(-1)');
    assert.deepEqual([last.body.selection.id,last.data.draft?.payeeId,last.data.draft?.accountId,
      last.data.draft?.amountMinor,last.data.draft?.currency],[payee.id,payee.id,'reserve',3900,'BYN']);
    assert.equal(last.data.actionLog.filter(event=>event==='draft_created').length,1);
    assert.deepEqual((await activity('pending')).filter(row=>!previousIds.has(row.id)).map(row=>row.id),[last.data.draft.id]);
    await view('chats');
    await press('[...document.querySelectorAll(".archive-entry")].find(b=>b.textContent.includes("Подготовь перевод 39 BYN"))');
    const review=node('#log button[data-review-draft="'+last.data.draft.id+'"]');
    await waitFor(review);
    assert.ok((await evaluate(review+'.textContent')).includes(payee.name));
    assert.equal(await evaluate('Boolean('+node(pickerTrigger)+')'),false);
    assert.equal(await evaluate('[...document.querySelectorAll("#log .mine")].some(row=>row.textContent==='+
      JSON.stringify(last.body.message)+')'),true);
    const unchanged=await Promise.all([balances(),activity('transactions'),activity('receipts')]);
    assert.deepEqual(unchanged,baseline.slice(0,3));
  }finally{
    await evaluate('document.querySelector("dialog.counterparty-dialog[open]")?.close();window.fetch=window.payeeOriginalFetch;delete window.payeeOriginalFetch;delete window.payeeResults;delete window.renewedPayeeDirectory;true');
  }
}
