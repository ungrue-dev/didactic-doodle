import {installVoice} from './voice.js';
import {directoryDialog} from './directory-dialog.js';
import {samePayer,payerLabel} from './counterparty-identity.js';
import {openCounterpartyEditor,payerPicker} from './payer-directory.js';
import {decisionLabels} from './workspace-review-labels.js';
import {renderWorkspaceReview} from './workspace-review.js';
import {openDismissibleDialog} from './dialog.js';
import {openDocument} from './documents.js';
import {installDashboard} from './dashboard.js';
import {installBalanceFloor,showFloorWarning} from './balance-floor.js';
import {renderActionLog} from './action-log.js';
import {markdown,installViews,installHistory} from './views.js';
import {installNavigation} from './navigation.js';
const currentSection=installNavigation();
if (/^\/embed\/?$/.test(location.pathname)) document.body.classList.add('embedded');
const log=document.querySelector('#log'),form=document.querySelector('form'),input=document.querySelector('#msg');
const add=(parent,tag,value)=>{const e=document.createElement(tag);e.textContent=value;parent.append(e);return e};
const chatScroll=document.querySelector('.chat-scroll');
const nearChatEnd=()=>chatScroll.scrollHeight-chatScroll.scrollTop-chatScroll.clientHeight<=24;
function scroll(){chatScroll.scrollTop=log.childElementCount?chatScroll.scrollHeight:0}
// A short bank read installs the session cookie before the first model call.
// Replies in different conversations can then finish independently.
let sessionRequest=Promise.resolve(),bankReady=false,bootstrap;
async function ensureBankSession(){
 await sessionRequest;
 if(!bankReady){
   bootstrap??=post({action:'getFloors'}).finally(()=>{bootstrap=undefined});
   await bootstrap;
 }
}
const voiceReady=installVoice({input,prepareSession:ensureBankSession});
async function post(body){
 if(body.action==='chat'){
   await ensureBankSession();
   return sendRequest(body);
 }
 if(body.action==='newChat' && historyUI?.id)return sendRequest(body);
 if(!['prepareIncoming','newChat','getFloors','getOverview'].includes(body.action))return sendRequest(body);
 const result=sessionRequest.then(()=>sendRequest(body));
 sessionRequest=result.then(()=>{if(body.action!=='newChat')bankReady=true},()=>{});
 return result;
}
async function sendRequest(body){
 let response,data;
 try{
   response=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   data=await response.json();
 }catch(error){
   if(response?.status>=500)throw Object.assign(Error('Сервис временно недоступен. Проверьте состояние в разделах «На подтверждении» и «История операций» перед повтором.'),{status:response.status,uncertain:true});
   if(error instanceof SyntaxError)throw Object.assign(Error('Сервис вернул нечитаемый ответ. Откройте историю чата для проверки.'),{uncertain:body.action==='chat'});
   if(error instanceof TypeError)throw Object.assign(Error('Связь с сервисом прервалась. Проверьте историю чата.'),{uncertain:body.action==='chat'});
   throw error;
 }
 if(!response.ok){
   const fallback=response.status>=500?'Сервис временно недоступен. Проверьте состояние в разделах «На подтверждении» и «История операций».':'Сервис недоступен.';
   const detail=typeof data?.error==='string' && data.error.trim();
   throw Object.assign(Error(detail||fallback),{code:data?.code,status:response.status,actionLog:data?.actionLog,historySaved:data?.historySaved,funds:data?.funds,fundsRows:data?.fundsRows});
 }
 return data;
}
const fields={totalMinor:'Всего к списанию',expiresAt:'Действителен до',accountName:'Название счёта',payeeName:'Получатель',balanceAfterMinor:'Остаток',transaction:'Операция',draftId:'Черновик',at:'Время',direction:'Направление',eventKey:'Номер события',id:'Номер',accountId:'Счёт',payeeId:'Код получателя',amountMinor:'Сумма',currency:'Валюта',status:'Статус',feeMinor:'Комиссия'};
function show(parent,obj){
 const states={pending:'На проверке',cancelled:'Отменён',confirmed:'Подтверждён',incoming:'Поступление',outgoing:'Списание'};
 for(const [k,v] of Object.entries(obj)){
   const row=add(parent,'div','');
   if(v && typeof v==='object'){add(row,'strong',fields[k]||k);show(row,v);continue}
   let value=states[v]||String(v);
   if(k.endsWith('Minor'))value=new Intl.NumberFormat('ru-RU',{style:'currency',currency:obj.currency||'BYN'}).format(v/100);
   if(k==='expiresAt')value=new Date(v).toLocaleString('ru-RU');
   row.textContent=(fields[k]||k)+' · '+value;
 }
}
function showReceipt(dialog,receipt,draft){
 const tx=receipt.transaction||receipt;
 const money=new Intl.NumberFormat('ru-RU',{style:'currency',currency:tx.currency});
 add(dialog,'h2',money.format(tx.amountMinor/100));
 if(!receipt.transaction){
   const incoming=tx.direction==='incoming';
   add(dialog,'strong',incoming?'Учебное поступление зачислено':'Учебное списание');
   add(dialog,'p','Счёт · '+(tx.accountName||tx.accountId));
   add(dialog,'p',(incoming?'Отправитель · ':'Получатель · ')+(tx.payeeName||tx.payeeId));
   add(dialog,'p','Время · '+new Date(tx.at).toLocaleString('ru-RU'));
   add(dialog,'p','Номер операции · '+tx.id);
   return;
 }
 add(dialog,'strong','Перевод выполнен');
 const matched=receipt.draftId===draft.id && tx.payeeId===draft.payeeId;
 add(dialog,'p','Получатель · '+(matched && draft.payeeName || tx.payeeId));
 add(dialog,'p','Доступный остаток · '+money.format(receipt.balanceAfterMinor/100));
 const details=add(dialog,'details','');
 add(details,'summary','Реквизиты операции');
 show(details,{id:receipt.id,draftId:receipt.draftId,transaction:{id:tx.id,accountId:tx.accountId,payeeId:tx.payeeId,at:tx.at}});
}
function openReceipt(receipt,draft,trigger){const dialog=add(document.body,'dialog','');dialog.className='operation-receipt';dialog.setAttribute('aria-label','Квитанция');showReceipt(dialog,receipt,draft);add(dialog,'button','Закрыть').onclick=()=>dialog.close();dialog.onclose=()=>{dialog.remove();if(trigger?.isConnected)trigger.focus()};openDismissibleDialog(dialog)}
function notifyIncome(tx){
 const notice=document.querySelector('#income-notice'),open=document.querySelector('#income-open');
 const amount=new Intl.NumberFormat('ru-RU',{style:'currency',currency:tx.currency}).format(tx.amountMinor/100);
 document.querySelector('#income-amount').textContent='+'+amount;
 document.querySelector('#income-announcement').textContent='Учебное поступление зачислено, '+amount;
 open.onclick=()=>openReceipt(tx);
 document.querySelector('#income-dismiss').onclick=()=>{
   notice.hidden=true;
   document.querySelector('#income-announcement').textContent='';
   const trigger=document.querySelector('#incoming');
   (trigger.hidden?document.querySelector('[data-view][aria-current]'):trigger).focus();
 };
 if(!notice.hidden){
   for(const animation of notice.getAnimations({subtree:true})){
     animation.currentTime=0;animation.play();
   }
 }
 notice.hidden=false;
}

function editDraft(el,d,edit,options){
 const dialog=add(document.body,'dialog','');
 dialog.className='draft-editor';
 dialog.setAttribute('aria-label','Изменить черновик');
 add(dialog,'h2','Изменить черновик');
 const original=d.draft;
 const value=new Intl.NumberFormat('ru-RU',{style:'currency',currency:original.currency}).format(original.amountMinor/100);
 add(dialog,'p',original.payeeName+' · '+value+' · № '+original.id.slice(-8));
 const editor=add(dialog,'form','');
 function field(label,tag){
   const wrapper=add(editor,'label',label);
   return add(wrapper,tag,'');
 }
 const account=field('Счёт списания','select');
 for(const row of options.accounts)add(account,'option',row.name+' · '+row.currency).value=row.id;
 account.value=d.draft.accountId;
 const payee=field('Получатель','select');
 for(const row of options.payees)add(payee,'option',row.name).value=row.id;
 payee.value=d.draft.payeeId;
 const amount=field('Сумма','input');
 amount.inputMode='decimal';amount.required=true;amount.maxLength=12;
 amount.value=(d.draft.amountMinor/100).toFixed(2).replace('.',',');
 const hint=add(editor,'p','После сохранения проверьте новые условия и подтвердите перевод отдельно.');
 hint.setAttribute('role','status');
 const save=add(editor,'button','Сохранить изменения');
 const back=add(editor,'button','Назад');back.type='button';
 back.onclick=()=>dialog.close();
 dialog.onclose=()=>{dialog.remove();if(edit.isConnected&&!edit.disabled)edit.focus()};
 let attempt,pending=false;
 dialog.oncancel=event=>{if(pending||attempt)event.preventDefault()};
 editor.onsubmit=async event=>{
   event.preventDefault();if(pending)return;
   if(!attempt){
     const parts=/^(\d{1,8})(?:[.,](\d{1,2}))?$/.exec(amount.value.trim());
     const minor=parts?Number(parts[1])*100+Number((parts[2]||'').padEnd(2,'0')):0;
     if(minor<1||minor>1000000000){hint.textContent='Введите сумму от 0,01 до 10 000 000 с точностью до копеек.';amount.focus();return}
     const source=options.accounts.find(row=>row.id===account.value);
     if(!source||!payee.value){hint.textContent='Выберите открытый счёт и получателя.';return}
     attempt={accountId:source.id,currency:source.currency,payeeId:payee.value,amountMinor:minor};
   }
   pending=true;
   for(const node of [amount,account,payee,save,back])node.disabled=true;
   try{
     const next=await post({action:'replaceDraft',ticket:d.ticket,terms:attempt});
     pendingChanged();dialog.close();el.replaceChildren();card(next,el,'Изменённый перевод — проверьте условия');
     const title=el.querySelector('strong');title.tabIndex=-1;title.focus();
   }catch(error){
     if(error.code==='draft_unavailable'){dialog.close();el.replaceChildren();const note=add(el,'p',error.message);note.tabIndex=-1;note.focus();return}
     if(error.code==='edit_invalid' || error.code==='insufficient_funds'){
       attempt=undefined;
       for(const node of [amount,account,payee,back])node.disabled=false;
       hint.textContent=error.message;
       renderFunds(hint,error);
     }else{
       hint.textContent='Статус сохранения неизвестен. Повторите с теми же условиями или закройте редактор и проверьте историю.';
       save.textContent='Повторить сохранение';
       for(const b of el.querySelectorAll('button'))b.disabled=true;
       back.disabled=false;back.textContent='Закрыть';
       back.onclick=()=>{
         dialog.close();
         edit.disabled=false;edit.textContent='Проверить сохранение';
         edit.onclick=()=>{document.body.append(dialog);dialog.showModal();save.focus()};
         edit.focus();
       };
     }
     save.disabled=false;save.focus();
   }finally{pending=false}
 };
 dialog.showModal();amount.focus();
}
function card(d,el=add(log,'aside',''),heading='Учебный перевод'){
 el.id=(log.contains(el)?'draft-':'review-')+d.draft.id;
 el.tabIndex=-1;
 el.setAttribute('aria-label',heading+' · '+d.draft.payeeName);
 add(el,'strong',heading);
 const {balanceWarning,...terms}=d.draft;
 show(el,terms);showFloorWarning(el,balanceWarning);
 el.classList.add('transfer-card');
 const actions=add(el,'div','');actions.className='transfer-actions';
 const edit=add(actions,'button','Изменить');
 for(const [action,label] of [['confirm',decisionLabels.draft],['cancel',decisionLabels.cancelAction]]){
   const b=add(actions,'button',label);
   b.dataset.action=action;
   b.onclick=async()=>{
     const buttons=[...el.querySelectorAll('button')];
     buttons.forEach(x=>x.disabled=true);
     try{
       const r=await post({action,ticket:d.ticket});
       const message=action==='confirm'?'Перевод выполнен':'Перевод отменён';
       for(const item of new Set([el,document.getElementById('draft-'+d.draft.id)])){
         if(!item)continue;
         item.replaceChildren();add(item,'strong',message);
         add(item,'p',action==='confirm'?'После подтверждения изменить платёж нельзя.':'Банк отменил этот черновик.');
       }
       pendingChanged();refreshDashboard();
       if(action==='confirm' && el.isConnected)openReceipt(r.receipt,d.draft);
     }catch(e){
       const notice=add(el,'div',e.message);
       renderFunds(notice,e);
       buttons.forEach(x=>x.disabled=e.code==='insufficient_funds' && x.dataset.action==='confirm');
       if(e.code==='insufficient_funds' && log.contains(el))input.focus();
     }
   };
 }
 edit.onclick=async()=>{
   const buttons=[...el.querySelectorAll('button')],prior=buttons.map(b=>b.disabled);
   buttons.forEach(b=>b.disabled=true);
   try{
     const options=await post({action:'editOptions',ticket:d.ticket});
     buttons.forEach((b,i)=>b.disabled=prior[i]);
     if(el.isConnected)editDraft(el,d,edit,options);
   }catch(error){
     if(error.code==='draft_unavailable')el.replaceChildren();
     else buttons.forEach((b,i)=>b.disabled=prior[i]);
     const note=add(el,'p',error.message);note.setAttribute('role','status');note.tabIndex=-1;note.focus();
   }
 };
}
async function reviewDraft(id,trigger){
 const dialog=add(document.body,'dialog','');
 dialog.className='pending-review';dialog.setAttribute('aria-label','Проверка отдельного перевода');
 const panel=add(dialog,'aside','');
 const status=add(panel,'p','Запрашиваем актуальные реквизиты у банка…');status.setAttribute('role','status');
 const close=add(dialog,'button','Закрыть');close.onclick=()=>dialog.close();
 dialog.onclose=()=>{dialog.remove();if(trigger.isConnected)trigger.focus()};
 dialog.showModal();
 try{
   const response=await fetch('/api/activity?view=draft&id='+encodeURIComponent(id),{cache:'no-store'});
   const data=await response.json();
   if(!dialog.open)return;
   if(!response.ok)throw Error(data.error||'Не удалось проверить черновик.');
   panel.replaceChildren();
   card(data,panel,'Проверьте реквизиты перевода');
   panel.focus();
 } catch(error){if(dialog.open)status.textContent=error.message}
}
const readSections=new Map([
 ['documents_read','documents'],['document_read','documents'],
 ['pending_drafts_read','pending'],
 ['receipts_read','transactions'],['receipt_read','transactions'],
 ['balance_floors_read','floor']
]);
function renderFunds(parent,data){
 const rows=data.fundsRows?.length ? data.fundsRows : data.funds ? [{funds:data.funds}] : [];
 for(const {row,funds} of rows){
   const note=add(parent,'section','');note.className='funds-summary';
   const grouped=funds.paymentCount>1;
   const title=(grouped?'Группа переводов · ':row?'Перевод '+row+' · ':'')+funds.accountName;
   add(note,'strong',title);
   const amounts=add(note,'dl','');
   const format=new Intl.NumberFormat('ru-RU',{style:'currency',currency:funds.currency});
   for(const [key,label] of [['balanceMinor','Доступно'],['amountMinor',grouped?'Сумма переводов ('+funds.paymentCount+')':'Сумма перевода'],['feeMinor','Комиссия'],['totalMinor','К списанию'],['shortfallMinor','Не хватает']]){
     if(!Number.isSafeInteger(funds[key]))continue;
     add(amounts,'dt',label);add(amounts,'dd',format.format(funds[key]/100));
   }
 }
}
function renderAssistantAnswer(row,text,events,review){
 markdown(row,text);
 void voiceReady.then(voice=>voice?.addSpeaker(row));
 renderActionLog(row,events);
 renderWorkspaceReview(row,review,workspaceUI);
 if(!Array.isArray(events))return;
 const destinations=new Set(events.map(code=>readSections.get(code)).filter(Boolean));
 if(!destinations.size)return;
 const group=add(row,'div','');group.className='answer-sections';
 group.setAttribute('role','group');group.setAttribute('aria-label','Перейти к данным ответа');
 for(const destination of destinations){
   if(destination==='floor'){
     const panel=document.querySelector('#balance-floor'),summary=panel.querySelector('summary');
     const button=add(group,'button',summary.textContent);button.type='button';
     button.onclick=()=>{panel.open=true;summary.focus();summary.scrollIntoView({block:'nearest'});};
   }else{
     const tab=document.querySelector('[data-view="'+destination+'"]');
     const button=add(group,'button',tab.textContent);button.type='button';
     button.onclick=()=>tab.click();
   }
 }
}
function archivedPending(root,chatId){
 // Archive text contains no credentials. Resolve the current bank list when this chat opens.
 const section=add(root,'section','');
 fetch('/api/activity?view=pending',{cache:'no-store'}).then(async response=>{
   if(!response.ok || !section.isConnected)return;
   const data=await response.json();
   if(!section.isConnected)return;
   for(const draft of data.pending.filter(row=>row.chatId===chatId)){
     const amount=new Intl.NumberFormat('ru-RU',{style:'currency',currency:draft.currency}).format(draft.amountMinor/100);
     const button=add(section,'button','Проверить перевод · '+draft.payeeName+' · '+amount);
     button.dataset.reviewDraft=draft.id;button.onclick=()=>reviewDraft(draft.id,button);
   }
 }).catch(()=>{});
}
const sending=new Set();
let navigating=false;
function updateComposer(){
 const disabled=navigating || sending.has(historyUI?.thread);
 form.querySelector('button').disabled=disabled;
 void voiceReady.then(voice=>voice?.setBlocked(disabled));
}
function notifyError(message){
 const note=add(log,'p',message);note.setAttribute('role','alert');
}
function serviceNotice(row,text,events,review){
 row.replaceChildren();row.classList.remove('waiting','answer');
 add(row,'strong','Сообщение сервиса');add(row,'p',text);
 renderActionLog(row,events);
 renderWorkspaceReview(row,review,workspaceUI);
}
function documentFormLink(row,form){
 if(form?.mode!=='create')return;
 const open=add(row,'button','Открыть форму документа');open.type='button';
 open.onclick=()=>openSection('documents',{kind:'newDocument'});
}
let historyUI;
const payerUI=payerPicker({
 post,currentChat:()=>historyUI?.id,busy:()=>navigating||sending.has(historyUI?.thread),
 send:(message,chatId,questionId)=>submitChat(message,undefined,chatId,questionId),
 writeName(){if(!input.value.trim())input.value='Плательщик: ';input.focus()}
});
historyUI=installHistory({
 post,
 blocked(value){navigating=value;log.inert=value;updateComposer()},
 activate(messages,error,background,nodes){
   for(const dialog of log.querySelectorAll('.counterparty-dialog[open]'))dialog.close();
   payerUI.clear();
   void voiceReady.then(voice=>voice?.reset());input.setCustomValidity('');
   log.replaceChildren(...(nodes||[]));input.value='';
   const lastDraftAnswer=messages.findLast(m=>m.actionLog?.includes('draft_created'));
   for(const message of messages){
     const row=add(log,'article','');row.className='archived';
     if(message.role==='assistant')renderAssistantAnswer(row,message.text,message.actionLog,message.workspaceReview);
     else if(message.role==='notice')serviceNotice(row,message.text,message.actionLog,message.workspaceReview);
     else {row.textContent=message.text;row.classList.add('mine')}
     if(message.role!=='user'){renderFunds(row,message);documentFormLink(row,message.documentForm)}
     if(message===messages.at(-1) && message.role!=='user' && message.payerDirectoryAvailable===true)payerUI.show(row,null,historyUI.id);
     if(message===messages.at(-1) && message.payeeQuestionId)renderPayeeDirectory(row,null,historyUI.id,message.payeeQuestionId);
     if(message===lastDraftAnswer)archivedPending(row,historyUI.id);
   }
   if(error)notifyError(error);
   if(!background)document.querySelector('[data-view=chat]').click();
   if(!log.hidden){document.querySelector('#intro').hidden=Boolean(log.children.length);scroll()}
 },
 showError:notifyError
});
const refreshDashboard=installDashboard(post);
const {openSection,pendingChanged}=installViews(openReceipt,historyUI,refreshDashboard,reviewDraft,currentSection);
const workspaceUI={
 post,currentChat:()=>historyUI.id,
 onApplied(kind){
   if(kind==='balanceFloor')document.querySelector('#balance-floor').dispatchEvent(new Event('floor-changed'));
 },
 async open(preview,trigger,active,actionTicket){
   switch(preview.kind){
     case 'document':return openDocument(preview.id,trigger);
     case 'draft':return reviewDraft(preview.id,trigger);
     case 'incoming':{
       if(typeof actionTicket!=='string' || !actionTicket)throw Error('Не удалось проверить предложение поступления.');
       return prepareIncoming(trigger,actionTicket);
     }
     case 'reviewPromise':return openSection('promises',preview);
     case 'cashflow':return openSection('overview',preview);
     case 'receipt':{
       const view=preview.receipt?.transactionId===preview.id?'transactions':'receipts';
       const res=await fetch('/api/activity?view='+view,{cache:'no-store'});
       if(!res.ok)throw Error('Не удалось перечитать квитанцию.');
       const data=await res.json();
       const receipt=data[view].find(item=>item.id===preview.id);
       if(!receipt)throw Error('Квитанция больше недоступна.');
       const tx=receipt.transaction||receipt;
       if(active())openReceipt(receipt,{id:receipt.draftId,payeeId:tx.payeeId,payeeName:receipt.payeeName||tx.payeeName},trigger);
       return;
     }
   }
 }
};
function renderPromiseReview(line,review,chatId){
 const section=add(line,'section','');section.className='promise-review';
 add(section,'h3','Проверьте план-поступление');
 const terms=review.terms;
 const money=new Intl.NumberFormat('ru-RU',{style:'currency',currency:terms.currency});
 const rows=add(section,'dl','');
 for(const [label,value] of [['Плательщик',terms.payer],['Сумма',money.format(terms.amountMinor/100)],['Срок',terms.date],['Счёт зачисления',review.accountName||('Счёт по умолчанию в '+terms.currency)]]){
   const row=add(rows,'div','');add(row,'dt',label);add(row,'dd',value);
 }
 const status=add(section,'p','Запись появится в списке план-поступлений после подтверждения.');status.setAttribute('role','status');
 const buttons=add(section,'div','');buttons.className='promise-actions';
 for(const [action,label] of [['acceptPromise',decisionLabels.promise],['declinePromise',decisionLabels.cancelAction]]){
   const button=add(buttons,'button',label);button.type='button';button.dataset.promiseDecision=action;
   button.onclick=async()=>{
     if(historyUI.id!==chatId || navigating || !section.isConnected || button.disabled)return;
     const controls=[...buttons.querySelectorAll('button')];controls.forEach(b=>b.disabled=true);
     try{
       const result=await post({action,ticket:review.ticket});
       if(!['accepted','declined'].includes(result.decision))throw Error('Сервис не подтвердил решение. Проверьте раздел «План-поступления».');
       buttons.remove();status.textContent=result.decision==='accepted'?'План-поступление записано.':'Вы отказались от записи.';
       if(result.at){const time=add(section,'time',new Date(result.at).toLocaleString('ru-RU'));time.dateTime=result.at;}
       if(result.decision==='accepted' && result.id)add(section,'small','Номер записи · '+result.id);
       if(result.decision==='accepted')refreshDashboard();
     }catch(error){
       status.textContent=error.message;
       if(error.status===409)buttons.remove();else controls.forEach(b=>b.disabled=false);
     }
   };
 }
}
function renderPayeeDirectory(line,directory,chatId,questionId=directory?.questionId){
 const {section,trigger,dialog,body,open}=directoryDialog(line,'payee-directory','Выбор получателя');
 const results=add(body,'div','');
 const label=add(results,'label','Поиск получателя');
 const search=add(label,'input','');search.type='search';search.placeholder='УНП или наименование контрагента';search.maxLength=80;search.autocomplete='off';
 const create=add(results,'button','Создать контрагента');create.type='button';
 const list=add(results,'ul','');
 const empty=add(results,'p','');empty.setAttribute('role','status');
 const current=()=>historyUI.id===chatId && section.isConnected && !sending.has(historyUI.thread) && !navigating;
 let selecting=false,refresh;
 async function renew(){
   if(directory && (!questionId || directory.expiresAt>Date.now()+3000))return;
   refresh??=post({action:'refreshPayeeDirectory',chatId,questionId}).then(data=>{
     directory=data.payeeDirectory;
     filter();
   }).finally(()=>{refresh=undefined});
   await refresh;
 }
 function launch(){
   open();
   renew().catch(error=>{if(section.isConnected)empty.textContent=error.message});
 }
 trigger.onclick=()=>{if(current())launch()};
 async function select(payee){
   if(!current() || selecting)return;
   selecting=true;
   try{
     await renew();
     if(!current() || !dialog.open)return;
     if(!directory.payees.some(row=>row.id===payee.id)){
       empty.textContent='Справочник изменился. Выберите получателя из актуального списка.';
       return;
     }
     dialog.close();
     const message='Выбираю получателя: '+payee.name+' ('+payee.id+')';
     await submitChat(message,{listId:directory.listId,id:payee.id},chatId);
   }catch(error){if(current())empty.textContent=error.message}
   finally{selecting=false}
 }
 function filter(){
   const value=search.value.trim(),query=value.toLocaleLowerCase('ru');
   list.replaceChildren();
   for(const payee of directory?.payees||[]){
     if(!(payerLabel(payee)+' '+payee.id).toLocaleLowerCase('ru').includes(query))continue;
     const button=add(add(list,'li',''),'button',payerLabel(payee)+' · '+payee.id);button.type='button';
     button.onclick=()=>select(payee);
   }
   create.disabled=!directory;
   create.hidden=directory?.payees.some(payee=>samePayer(value,payee) || payee.id===value);
   empty.textContent=!directory?'Загружаем справочник…':list.childElementCount?'':query?'Совпадений нет.':'В справочнике пока нет получателей.';
 }
 create.onclick=()=>{
   if(!current())return;
   results.hidden=true;
   openCounterpartyEditor(body,{value:search.value.trim(),current,saveLabel:'Сохранить и выбрать',
     save:async(name,requestId)=>{
       await renew();
       if(!current())throw Error('Чат уже изменился.');
       return post({action:'createCounterparty',purpose:'payee',listId:directory.listId,chatId,name,requestId,confirmed:true});
     },
     onSaved:({payee})=>{
       if(!directory.payees.some(row=>row.id===payee.id))directory.payees.push(payee);
       if(dialog.open)return select(payee);
       body.querySelector('.payer-editor')?.remove();results.hidden=false;search.value=payee.name;filter();
     },
     onCancel:()=>{results.hidden=false;search.focus()}
   });
 };
 search.oninput=filter;
 search.onkeydown=event=>{if(event.key==='ArrowDown'){event.preventDefault();list.querySelector('button')?.focus()}};
 filter();
 if(directory)launch();
}
form.onsubmit=event=>{event.preventDefault();return submitChat(input.value.trim())};
async function submitChat(message,selection,sourceChat,payerQuestionId){
 const thread=historyUI.thread;
 if(!message || navigating || sending.has(thread) || (sourceChat && thread.id!==sourceChat))return;
 sending.add(thread);updateComposer();payerUI.submitted(thread.id);if(!sourceChat)input.value='';
 document.querySelector('#intro').hidden=true;
 const prior=thread.retry;
 const retry=prior?.message===message && prior.line.isConnected && prior.payerQuestionId===payerQuestionId &&
   prior.selection?.listId===selection?.listId && prior.selection?.id===selection?.id?prior:null;
 prior?.button.remove();delete thread.retry;
 const requestId=retry?.requestId??crypto.randomUUID();
 if(!retry)add(log,'article',message).className='mine';
 const line=retry?.line || add(log,'article','');
 line.textContent='Помощник готовит ответ…';line.className='waiting';line.setAttribute('role','status');scroll();
 const nodes=[...log.children];
 let chatId,followReply=false;
 try{
   chatId=await historyUI.ensure(thread);
   historyUI.track(thread,nodes);
   const d=await post({action:'chat',chatId,message,requestId,...(selection?{selection}:{}),...(payerQuestionId?{payerQuestionId}:{})});
   if(line.isConnected){
     followReply=nearChatEnd();
     if(d.source==='system')serviceNotice(line,d.error,d.actionLog,d.workspaceReview);
     else{renderAssistantAnswer(line,d.message,d.actionLog,d.workspaceReview);line.className='answer'}
     log.querySelectorAll('[data-directory="payee-directory"]').forEach(el=>el.remove());
     renderFunds(line,d);
     if(d.payeeDirectory)renderPayeeDirectory(line,d.payeeDirectory,chatId);
     if(d.payerDirectory || d.counterpartyForm)payerUI.show(line,d.payerDirectory,chatId,d.counterpartyForm);
     documentFormLink(line,d.documentForm);
     if(d.promiseReview)renderPromiseReview(line,d.promiseReview,chatId);
     if(d.draft)card(d);
     else if(d.drafts?.length){
       const group=add(line,'section','');
       group.className='batch-drafts';group.setAttribute('aria-label','Отдельные черновики переводов');
       d.drafts.forEach((entry,index)=>card(entry,add(group,'aside',''),'Перевод '+(index+1)+' из '+d.drafts.length));
     }
   }
   if(d.draft||d.drafts)pendingChanged();
   if(d.historySaved===false){
     const warning=d.historyError==='archive_limit'
       ?'Ответ не сохранён: достигнут предел истории чата.'
       :'Ответ не сохранён: история временно недоступна.';
     if(line.isConnected)notifyError(warning);
     historyUI.failed(chatId,warning);
   }
 }catch(error){
   followReply=nearChatEnd();
   serviceNotice(line,error.message,error.actionLog);
   renderFunds(line,error);
   if(chatId && (error.uncertain || error.code==='draft_status_unknown') && line.isConnected && historyUI.thread===thread){
     const button=add(line,'button','Повторить запрос');button.type='button';
     thread.retry={message,selection,payerQuestionId,requestId,line,button};
     button.onclick=()=>{
       if(historyUI.thread!==thread || thread.retry?.requestId!==requestId)return;
       if(input.value.trim()===message)input.value='';
       submitChat(message,selection,chatId,payerQuestionId);
     };
   }else if(!error.historySaved)historyUI.failed(chatId,error.message);
   if(!selection && line.isConnected && historyUI.thread===thread && !input.value)input.value=message;
 }finally{
   sending.delete(thread);historyUI.finished(chatId);updateComposer();
   if(line.isConnected && !log.hidden && followReply){
     scroll();
     if(!document.querySelector('dialog[open]') && document.activeElement===document.body)input.focus({preventScroll:true});
   }
 }
}
document.querySelector('[data-batch-example]').onclick=async event=>{
 const button=event.currentTarget;
 button.disabled=true;
 try{
   const {transactions}=await post({action:'getOverview'});
   const recipients=[...new Set(transactions.map(row=>row.payeeName).filter(Boolean))];
   if(recipients.length<2){
     input.value='Подготовь два отдельных платежа';input.focus();return;
   }
   input.value='Подготовь перевод 25 BYN с основного счёта получателю '+recipients[0]+'; подготовь перевод 40 BYN с резервного счёта получателю '+recipients[1];
   form.requestSubmit();
 }catch(error){notifyError(error.message)}
 finally{button.disabled=false}
};
document.querySelector('[data-document-start]').onclick=()=>openSection('documents',{kind:'newDocument'});
document.querySelectorAll('#intro nav button:not([data-batch-example],[data-document-start])').forEach(b=>b.onclick=()=>{input.value=b.textContent;form.requestSubmit()});

document.querySelector('#incoming').onclick=event=>prepareIncoming(event.currentTarget);
function prepareIncoming(trigger,reviewTicket){
 const existing=document.querySelector('#income-prompt');
 if(existing){existing.querySelector('button:not(:disabled)')?.focus();return}
 document.querySelector('#income-notice').hidden=true;
 const box=add(document.body,'dialog','');
 box.id='income-prompt';box.className='income-card';box.setAttribute('aria-labelledby','income-question');
 add(box,'strong','Сгенерировать учебное поступление?').id='income-question';
 const actions=add(box,'div','');actions.className='income-actions';
 const yes=add(actions,'button',decisionLabels.incoming),no=add(actions,'button',decisionLabels.cancelAction);
 yes.dataset.action='generate';yes.disabled=true;
 const status=add(box,'div',reviewTicket?'':'Подготавливаю…');status.setAttribute('role','status');
 let ticket=reviewTicket;
 function close(){
   const restore=box.contains(document.activeElement)||document.activeElement===document.body;
   box.close();box.remove();
   if(restore)(trigger.hidden?document.querySelector('[data-view][aria-current]'):trigger).focus();
 }
 no.onclick=close;
 box.oncancel=e=>{e.preventDefault();if(!no.disabled)close()};
 async function prepare(){
   yes.disabled=true;status.textContent='Подготавливаю…';
   try{
     ({ticket}=await post({action:'prepareIncoming'}));
     if(!box.isConnected)return;
     yes.textContent=decisionLabels.incoming;status.textContent='';
   }catch(error){status.textContent=error.message;yes.textContent='Повторить подготовку'}
   finally{yes.disabled=false}
 }
 yes.onclick=async()=>{
   if(!ticket){await prepare();return}
   if(yes.disabled)return;
   yes.disabled=no.disabled=true;box.setAttribute('aria-busy','true');
   try{
     const result=await post({action:'incoming',ticket});
     close();notifyIncome(result.receipt);refreshDashboard();
   }catch(error){
     status.textContent=error.message;
     yes.textContent='Повторить зачисление';yes.disabled=no.disabled=false;yes.focus();
   }finally{box.removeAttribute('aria-busy')}
 };
 box.showModal();no.focus();if(ticket)yes.disabled=false;else prepare();
}

installBalanceFloor(post);
