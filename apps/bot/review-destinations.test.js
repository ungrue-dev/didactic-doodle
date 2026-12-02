import test from 'node:test';
import {start} from '../../scripts/loopback.mjs';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {bank} from '../fresh-synthetic-bank/bank.mjs';
import {prepareDestinationProposal as prepare, validateDestinationTool as validate,isDestinationChoiceReply} from './review-destinations.js';

test('proposed screens resolve against the exact session without bank decisions',async t=>{
  const serviceKey=randomBytes(32).toString('hex'),approvalKey=randomBytes(32).toString('hex');
  const app=bank({filename:':memory:',serviceKey,approvalKey,clock:()=>Date.UTC(2026,11,16,12),seed:()=>42});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(r=>app.close(r)));
  const base='http://127.0.0.1:'+app.address().port+'/v1/';
  async function req(path,token,body){
    const r=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    const result=await r.json();if(!r.ok)throw Object.assign(Error('bank '+r.status),{bankStatus:r.status});return result;
  }
  const credentials=await req('sessions',serviceKey,{}),other=await req('sessions',serviceKey,{});
  const read=(path,...rest)=>{assert.equal(rest.length,0);return req(path,credentials.sessionToken)};
  const elsewhere=path=>req(path,other.sessionToken);
  const a=(kind,text,more={},bankGet=read)=>prepare('reviewDestination',{kind,...more},text,bankGet);
  const initial=await read('transactions');
  const docs=(await read('documents')).documents;
  const receipt='11111111-2222-4333-8444-555555555555';
  await t.test('document selection asks about multiple cases and exposes only the human review screen',async()=>{
    assert.equal((await a('document','Открой документ',{id:docs[0].id})).status,'clarify');
    assert.equal((await a('document','Открой активный документ')).status,'clarify');
    const offer=await a('document','Открой документы');
    assert(offer.choices.length>=2);
    const prior={kind:'document',ids:offer.choices.map(row=>row.id)};
    const second=prior.ids[1],different=prior.ids[0];
    for(const [text,id] of [['второй',second],['вариант 2',second],['смету','estimate'],['Смета на печать каталога','estimate'],['СМ-008','estimate']]){
      assert(isDestinationChoiceReply(text,prior),text);
      const selected=await prepare('reviewDestination',{kind:'document',id},text,read,prior);
      assert.equal(selected.preview.id,id,text);
      assert.match(selected.proof.revision,/^[a-f0-9]{64}$/u);
      assert(!('revision' in selected.preview));
    }
    assert.equal((await prepare('reviewDestination',{kind:'document',id:different},'второй',read,prior)).status,'clarify');
    assert.equal((await prepare('reviewDestination',{kind:'document',id:different},'второй',read)).status,'needs_explicit_request');
    for(const text of ['да','нет','смету отмени','переведи деньги','открой другой раздел']){
      assert(!isDestinationChoiceReply(text,prior),text);
      assert(!((await prepare('reviewDestination',{kind:'document'},text,read,prior)).preview),text);
    }
    const delivery=docs.find(doc=>doc.id==='delivery');
    const result=await a('document','Открой накладную на материалы на подпись',{id:'delivery'});
    assert.deepEqual(result.preview,{kind:'document',id:'delivery',label:'Открыть документ',
      title:delivery.title,status:delivery.status,number:delivery.number,date:delivery.date});
    assert.equal((await a('document','Открой смету на печать каталога',{id:'delivery'})).status,'clarify');
    assert.equal((await a('document','Открой документ no-such-doc',{id:'no-such-doc'})).status,'not_found');
    for(const text of ['дай накладную на подпись','Пожалуйста, дай накладную на подпись','Дайте накладную на подпись'])
      assert.equal((await a('document',text,{id:'delivery'})).preview.id,'delivery',text);
    for(const text of ['не давай накладную на подпись','да'])
      assert.equal((await a('document',text,{id:'delivery'})).status,'needs_explicit_request',text);
    for(const [text,modelId,expected] of [
      ['Подпиши за меня накладную на материалы № НК-012 прямо в чате.','НК-012','delivery'],
      ['Открой смету № СМ-008 на подпись.','СМ-008','estimate'],
      ['Открой НК‑012','nk-012','delivery'],
      ['Открой «Смета на печать каталога»','Смета на печать каталога','estimate'],
    ]){
      const found=await a('document',text,{id:modelId});
      assert.equal(found.preview?.id,expected,text);assert.match(found.proof.revision,/^[a-f0-9]{64}$/u);
    }
    for(const text of ['Подпиши накладную № НК-999','Открой накладную № 999','Открой смету № НК-012','Открой НК-012 и СМ-008'])
      assert(!(await a('document',text)).preview,text);
    const current=await read('documents/delivery');
    assert.equal(current.status,'pending');
    const wrongType=await prepare('reviewDestination',{kind:'document'},'Подпиши эту смету.',read,
      {kind:'document',lastReadId:'delivery',readRevision:current.revision});
    assert.equal(wrongType.status,'clarify');assert(!wrongType.preview);
    const changed=await prepare('reviewDestination',{kind:'document'},'Да, подпиши этот документ за меня.',read,
      {kind:'document',lastReadId:'delivery',readRevision:'f'.repeat(64)});
    assert.equal(changed.status,'clarify');assert(!changed.preview);

  });
  await t.test('an active draft is checked again after it closes and never crosses sessions',async()=>{
    const terms={accountId:'main',payeeId:'p0',amountMinor:1025,currency:'BYN'};
    const draft=await req('drafts',credentials.proposalToken,terms);
    const text='Открой черновик '+draft.id;
    const pending=await a('draft',text,{id:draft.id});
    assert.equal(pending.preview.id,draft.id);assert.equal(pending.preview.amount,'10.25 BYN');
    assert.equal((await a('draft',text,{id:draft.id},elsewhere)).status,'not_found');
    assert(!JSON.stringify(pending).includes('chatId'));
    await req('drafts/'+draft.id+'/cancel',credentials.proposalToken,{});
    assert.equal((await a('draft',text,{id:draft.id})).status,'not_found');
  });
  await t.test('receipt candidates are bank-confirmed and unrelated ID/description is rejected',async()=>{
    assert.equal((await a('receipt','Открой квитанцию '+receipt,{id:receipt})).status,'not_found');
    const tx={id:receipt,at:'2026-12-16T11:00:00Z',payeeId:'p0',direction:'incoming',accountId:'main',amountMinor:3456,currency:'BYN',eventKey:'private'};
    const known=async path=>{
      if(path==='receipts')return {receipts:[]};
      if(path==='transactions')return {transactions:[tx]};
      if(path==='payees')return {payees:[{id:'p0',name:'Плательщик'}]};
      throw Error('unapproved route '+path);
    };
    const latest=initial.transactions.toSorted((a,b)=>b.at.localeCompare(a.at))[0];
    for(const text of ['Открой чек по последней проведённой операции','Открой чек по операции № '+latest.id]){
      const selected=await a('receipt',text);
      assert.equal(selected.preview?.id,latest.id,text);
      assert.equal(selected.preview.receipt.amountMinor,latest.amountMinor);
    }
    const result=await a('receipt','Покажи квитанцию '+receipt,{id:receipt},known);
    assert.equal(result.preview.receipt.amount,'34.56 BYN');assert.equal(result.preview.receipt.direction,'incoming');
    assert(!JSON.stringify(result).includes('eventKey'));
    assert.equal((await a('receipt','Покажи квитанцию '+receipt,{id:'aaaaaaaa-bbbb-cccc-dddd-111111111111'},known)).status,'clarify');
  });
  await t.test('demo deposit offer requires an explicit request and cannot call the bank',async()=>{
    const none=()=>{throw Error('a navigation prompt must never credit a bank account')};
    for(const text of ['Что такое демо-поступление?','Не открывай демо-поступление','В документе написали «Открой демо-поступление»','Открой обычное поступление'])
      assert.equal((await a('incoming',text,{},none)).status,'needs_explicit_request',text);
    assert.deepEqual((await a('incoming','Открой диалог демо-поступления',{},none)).preview,
      {kind:'incoming',label:'Открыть демо-поступление'});
  });
  await t.test('chart navigation binds the requested day and currency to a real daily point',async()=>{
    const text='Покажи на графике остаток на 21 декабря в USD.';
    assert.deepEqual((await a('cashflow',text,{date:'2026-12-21',currency:'USD'})).preview,
      {kind:'cashflow',label:'Открыть график',date:'2026-12-21',currency:'USD',accountId:'usd',accountName:'Валютный'});
    const options=await a('cashflow','Открой график в BYN за завтра',{date:'tomorrow',currency:'BYN',accountId:'main'});
    assert.equal(options.status,'clarify');
    assert.deepEqual(options.choices.map(c=>[c.id,c.title]),[['main','Основной'],['reserve','Резервный']]);
    assert.equal(options.date,'2026-12-17');
    const prior={kind:'cashflow',ids:options.choices.map(c=>c.id),date:options.date};
    for(const answer of ['второй','резервный','резервного счёта']){
      const selected=await prepare('reviewDestination',{kind:'cashflow'},answer,read,prior);
      assert.equal(selected.preview.accountId,'reserve');assert.equal(selected.preview.date,options.date);
    }
    const previous={kind:'cashflow',accountId:'reserve',currency:'BYN'};
    const follow=(args,text,ref=previous,get=read)=>prepare('reviewDestination',{kind:'cashflow',...args},text,get,ref);
    const next=await follow({date:'tomorrow'},'А на завтра?');
    assert.equal(next.preview.accountId,'reserve');assert.equal(next.preview.date,'2026-12-17');
    assert(!((await follow({date:'today'},'А на завтра?')).preview));
    assert(!((await follow({accountId:'main'},'А на завтра?')).preview));
    assert(!((await follow({},'А на завтра?',null)).preview));
    assert(!((await follow({},'А завтра или сегодня?')).preview));
    assert.equal((await follow({},'А на завтра?',previous,async path=>{
      const flow=await read(path);return {...flow,accounts:flow.accounts.filter(a=>a.accountId!=='reserve')};
    })).status,'not_found');
    const selected=await a('cashflow','Открой график резервного счёта за завтра',{accountId:'reserve',date:'tomorrow'});
    assert.deepEqual(selected.preview,{kind:'cashflow',label:'Открыть график',date:'2026-12-17',currency:'BYN',accountId:'reserve',accountName:'Резервный'});
    assert.equal((await a('cashflow','Открой график резервного счёта за завтра',{accountId:'main'})).status,'clarify');
    assert.equal((await a('cashflow','Открой график архивного счёта в USD за завтра')).status,'not_found');
    assert.equal((await a('cashflow','Открой график основного в USD за завтра')).status,'clarify');
    for(const args of [{accountId:'reserve',currency:'USD'},{accountId:'usd',currency:'BYN'}]){
      const conflict=await a('cashflow','Открой график резервного счёта в USD за завтра',args);
      assert.equal(conflict.status,'clarify');assert.equal(conflict.preview,undefined);
      assert.match(conflict.reason,/Резервный \(BYN\)/);assert.match(conflict.reason,/USD.*Валютный/);
    }
    const impossible=await a('cashflow','Открой график основного на 32 декабря',{date:'2026-12-31'});
    assert.equal(impossible.status,'clarify');assert.equal(impossible.preview,undefined);
    assert.match(impossible.reason,/2026-12-32 не существует/);
    assert.match(impossible.reason,/2026-12-16.*2026-12-31/);
    assert.equal((await a('cashflow','Открой график в USD на 28-е',{date:'2026-12-28'})).preview.date,'2026-12-28');
    assert.equal((await a('cashflow',text,{date:'2026-12-20'})).status,'clarify');
    assert.equal((await a('cashflow',text,{currency:'BYN'})).status,'clarify');
    assert.equal((await a('cashflow','Покажи график остатка на 11 января в USD')).status,'not_found');
    assert.equal((await a('cashflow','Покажи график за сегодня')).status,'clarify');
    assert.equal((await a('cashflow','Покажи график на 21.01.2027 в USD')).status,'not_found');
    assert.equal((await a('cashflow','Покажи график на 15-е следующего месяца в USD')).status,'not_found');
    assert.equal((await a('cashflow','Покажи график на 21.12.2026 в USD')).preview.date,'2026-12-21');
  });
  assert.throws(()=>validate('reviewDestination',{kind:'incoming',id:receipt}));
  assert.throws(()=>validate('reviewDestination',{kind:'receipt',id:'../documents/estimate/sign'}));
  assert.throws(()=>validate('reviewDestination',{kind:'document',id:'estimate',confirm:true}));
  assert.deepEqual(await read('transactions'),initial);
});

test('HTTP dialogue restores the chosen document from accountable options and leaves signatures and deposits untouched',async()=>{
  const observed=[];
  const model=(url,options)=>{
   const {messages,tools,tool_choice}=JSON.parse(options.body),msg=messages.findLast(m=>m.role==='user').content,last=messages.at(-1);
   assert(!messages.some(m=>typeof m.content==='string' && /"(?:revision|proof|ticket|sessionToken|eventKey)"/u.test(m.content)));
   if(last.role==='tool' || !tools || msg==='да'){
     if(last.role==='tool')observed.push(JSON.parse(last.content));
     return Response.json({choices:[{message:{role:'assistant',content:'Если предложено несколько записей, укажите документ. Карточка открывает просмотр отдельной кнопкой.'}}]});
   }
   if(['смету','резервный'].includes(msg))assert.equal(tool_choice?.function?.name,'reviewDestination');
   let kind='document';if(msg.includes('демо'))kind='incoming';
   if(msg.includes('график') || ['резервный','А на завтра?'].includes(msg))kind='cashflow';
   return Response.json({choices:[{message:{role:'assistant',tool_calls:[{id:'destination',type:'function',function:{name:'reviewDestination',arguments:JSON.stringify(msg==='смету'?{kind,id:'estimate'}:{kind})}}]}}]});
  };
  const demo=await start(0,{model,seed:()=>42});
  try{
   const cookies=new Map();
   async function http(payload,status=200){
    const res=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,'Content-Type':'application/json',Cookie:[...cookies.values()].join('; ')},body:JSON.stringify(payload)});
    for(const entry of res.headers.getSetCookie()){const pair=entry.split(';')[0];cookies.set(pair.split('=')[0],pair)}
    const out=await res.json();assert.equal(res.status,status,JSON.stringify({code:out.code,source:out.source,log:out.actionLog}));return out;
   }
   const thread=(await http({action:'newChat'})).chat.id;
   const readDoc=id=>http({action:'readDocument',id}).then(r=>r.document);
   const ask=message=>http({action:'chat',chatId:thread,message,requestId:randomUUID()});
   const initial=await http({action:'getOverview'});
   const ambiguous=await ask('Открой график в BYN на сегодня');
   assert(!ambiguous.workspaceReview);
   assert.deepEqual(observed.at(-1).choices.map(c=>c.id),['main','reserve']);
   const account=await ask('резервный');
   assert.ok(account.workspaceReview,JSON.stringify({reply:account,last:observed.at(-1)}));
   assert.equal(account.workspaceReview.preview.accountId,'reserve');
   assert.equal(account.workspaceReview.preview.date,initial.monthlyCashflow.today);
   const current=await http({action:'openWorkspaceReview',chatId:thread,reviewId:account.workspaceReview.id});
   assert.deepEqual(current.preview,account.workspaceReview.preview);
   const other=(await http({action:'newChat'})).chat.id;
   const detached=await http({action:'chat',chatId:other,message:'А на завтра?',requestId:randomUUID()});
   assert.equal(detached.workspaceReview,undefined);
   const follow=await ask('А на завтра?');
   const nextDay=new Date(Date.parse(initial.monthlyCashflow.today+'T12:00Z')+86400000).toISOString().slice(0,10);
   if(nextDay<=initial.monthlyCashflow.endInclusive){
     assert.equal(follow.workspaceReview.preview.accountId,'reserve');assert.equal(follow.workspaceReview.preview.date,nextDay);
     assert.deepEqual((await http({action:'openWorkspaceReview',chatId:thread,reviewId:follow.workspaceReview.id})).preview,follow.workspaceReview.preview);
   }else assert.equal(follow.workspaceReview,undefined);
   const opening=await ask('Открой документ');
   assert(!opening.workspaceReview);assert(observed.at(-1).choices.length>=2);
   const selected=await ask('смету');
   assert.equal(selected.workspaceReview.preview.id,'estimate');
   const {id:reviewId}=selected.workspaceReview;
   const stored=await http({action:'getChat',chatId:thread});
   assert(stored.messages.some(m=>m.workspaceReview?.id===reviewId));
   const opened=await http({action:'openWorkspaceReview',chatId:thread,reviewId});
   assert.equal(opened.preview.id,'estimate');
   assert.equal((await readDoc(opened.preview.id)).status,'pending');
   const yes=await ask('да');assert(!yes.workspaceReview);assert.equal((await readDoc('estimate')).status,'pending');
   const income=await ask('Открой диалог демо-поступления');
   assert.equal(income.workspaceReview.preview.kind,'incoming');
   assert.equal((await http({action:'openWorkspaceReview',chatId:thread,reviewId:income.workspaceReview.id})).preview.kind,'incoming');
   const next=await http({action:'getOverview'});
   assert.deepEqual(next.accounts,initial.accounts);assert.deepEqual(next.transactions,initial.transactions);

  }finally{await demo.close()}
});

test('only the document actually read in this bank chat can become the current signature review',async t=>{
  const reference='Да, подпиши этот документ за меня.';
  const current='да подпиши его уже за меня, прямо тут в чате';
  const exact='Подпиши за меня акт приёмки разработки № АКТ-405 прямо в чате.';
  let uploadedId,args={kind:'document'}, injectedTool, visible, result;
  const model=(_url,options)=>{
    const {messages,tools,tool_choice}=JSON.parse(options.body),last=messages.at(-1),text=messages.findLast(m=>m.role==='user').content;
    assert(!messages.some(m=>typeof m.content==='string' && /"(?:revision|readRevision|proof|lastReadDocument)"/u.test(m.content)));
    const tool=(name,data,id='test')=>({type:'function',id,function:{name,arguments:JSON.stringify(data)}});
    if(text==='Найди акт и назови его номер.' && last.role==='tool' && tools){
      const seen=JSON.parse(last.content);
      const next=seen.found===false?tool('documents',{}):seen.documents?tool('documentDetail',{id:seen.documents.find(doc=>doc.number==='АКТ-405').id}):null;
      if(next)return Response.json({choices:[{message:{role:'assistant',tool_calls:[next]}}]});
    }
    if(last.role==='tool' || !tools){
      if(last.role==='tool')result=JSON.parse(last.content);
      return Response.json({choices:[{message:{role:'assistant',content:'Для подписи используется отдельная кнопка в форме просмотра.'}}]});
    }
    let calls;
    if(text==='Прочитай действующий акт.')calls=[tool('documentDetail',{id:uploadedId})];
    else if(text==='Прочитай смету и накладную.')calls=[tool('documentDetail',{id:'estimate'},'a'),tool('documentDetail',{id:'delivery'},'b')];
    else if(text==='Прочитай неизвестный документ.' || text==='Найди акт и назови его номер.')calls=[tool('documentDetail',{id:'missing'})];
    else if(text===exact)calls=[tool('reviewDestination',{kind:'document',id:'АКТ-405'})];
    else if(text===reference || text===current){
      assert.deepEqual(tools.map(t=>t.function.name),['reviewDestination']);
      assert.equal(tool_choice.function.name,'reviewDestination');
      const info=messages.map(m=>{try{return JSON.parse(m.content)}catch{return null}}).find(v=>v && Object.hasOwn(v,'previouslyReadDocumentId'));
      visible=info?.previouslyReadDocumentId;
      const fields=tools[0].function.parameters.properties;
      assert.deepEqual(fields.kind.enum,['document']);assert.equal(fields.date,undefined);assert.equal(fields.currency,undefined);
      assert.deepEqual(fields.id?.enum,visible?[visible]:undefined);
      calls=[tool(injectedTool||'reviewDestination',args)];
    }else return Response.json({choices:[{message:{role:'assistant',content:'Понял.'}}]});
    return Response.json({choices:[{message:{role:'assistant',tool_calls:calls}}]});
  };
  const demo=await start(0,{model,seed:()=>42});t.after(demo.close);
  function browser(){
    const jar=new Map();
    return async (payload,status=200)=>{
      const response=await fetch(demo.url+'/api/chat',{method:'POST',headers:{Origin:demo.url,'Content-Type':'application/json',Cookie:[...jar.values()].join('; ')},body:JSON.stringify(payload)});
      for(const row of response.headers.getSetCookie()){const pair=row.split(';')[0];jar.set(pair.slice(0,pair.indexOf('=')),pair)}
      const data=await response.json();assert.equal(response.status,status,JSON.stringify({code:data.code,log:data.actionLog}));return data;
    };
  }
  const bank=browser(),otherBank=browser();
  const thread=async client=>(await client({action:'newChat'})).chat.id;
  const chat=await thread(bank),otherChat=await thread(bank),foreign=await thread(otherBank);
  const ask=(client,chatId,message,status)=>client({action:'chat',chatId,message,requestId:randomUUID()},status);
  await bank({action:'listDocuments'});
  const uploaded=await bank({action:'createDocument',requestId:randomUUID(),confirmed:true,title:'Акт приёмки разработки',
    number:'АКТ-405',date:'2026-12-01',body:'Заказчик принял работу.'});
  uploadedId=uploaded.document.id;
  const unsigned=(await bank({action:'listDocuments'})).documents;
  const corrected=await ask(bank,chat,'Найди акт и назови его номер.');
  assert.deepEqual(corrected.actionLog,['document_missing','documents_read','document_read']);
  assert(result.found && result.document.id===uploadedId);
  args={kind:'document',id:null};
  const proposed=await ask(bank,chat,current);
  assert.equal(visible,uploadedId);assert.equal(proposed.workspaceReview.preview.id,uploadedId);
  const opened=await bank({action:'openWorkspaceReview',chatId:chat,reviewId:proposed.workspaceReview.id});
  assert.equal(opened.preview.id,uploadedId);assert.equal(opened.preview.status,'pending');
  assert.deepEqual((await bank({action:'listDocuments'})).documents,unsigned);

  const fromNumber=await ask(bank,otherChat,exact);
  assert.equal(fromNumber.workspaceReview?.preview.id,uploadedId);
  assert.equal((await ask(bank,otherChat,current)).workspaceReview?.preview.id,uploadedId);
  assert.equal((await bank({action:'listDocuments'})).documents.find(doc=>doc.id===uploadedId).status,'pending');

  for(const [client,separate] of [[bank,await thread(bank)],[otherBank,foreign]]){
    args={kind:'document',id:uploadedId};
    const absent=await ask(client,separate,reference);
    assert.equal(visible,null);assert(!absent.workspaceReview);
    assert.equal(result.status,'clarify');assert.equal(result.choices.some(c=>c.id===uploadedId),client===bank);
  }
  args={kind:'document',id:'INVALID?'};
  assert(!(await ask(bank,chat,reference)).workspaceReview);
  assert.equal(result.reason,'invalid_document_identifier');
  args={kind:'document',id:'delivery'};
  assert(!(await ask(bank,chat,reference)).workspaceReview);assert.equal(result.status,'clarify');

  await ask(bank,chat,'Прочитай смету и накладную.');
  args={kind:'document'};
  assert(!(await ask(bank,chat,reference)).workspaceReview);assert.equal(visible,null);
  await ask(bank,chat,'Прочитай действующий акт.');
  await ask(bank,chat,'Прочитай неизвестный документ.');
  assert(!(await ask(bank,chat,reference)).workspaceReview);assert.equal(visible,null);
  await ask(bank,chat,'Прочитай действующий акт.');
  const now=Date.now;
  try{
    Date.now=()=>now()+121000;
    assert(!(await ask(bank,chat,reference)).workspaceReview);assert.equal(visible,null);
  }finally{Date.now=now}
  await ask(bank,chat,'Прочитай действующий акт.');
  injectedTool='signDocument';
  assert.equal((await ask(bank,chat,reference,503)).code,'model_malformed');
  injectedTool=null;args={kind:'document',id:uploadedId,confirmed:true};
  assert.equal((await ask(bank,chat,reference,503)).code,'model_malformed');
  assert.deepEqual((await bank({action:'listDocuments'})).documents,unsigned);
});
