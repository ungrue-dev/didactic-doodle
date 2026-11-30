import {markdown,installViews} from './views.js';
const log=document.querySelector('#log'),form=document.querySelector('form'),input=document.querySelector('#msg');
const add=(parent,tag,value)=>{const e=document.createElement(tag);e.textContent=value;parent.append(e);return e};
const scroll=()=>log.lastElementChild?.scrollIntoView({block:'end'});
async function post(body){const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Object.assign(Error(d.error||'Сервис недоступен.'),{code:d.code});return d}
const fields={accountName:'Название счёта',payeeName:'Получатель',balanceAfterMinor:'Остаток',transaction:'Операция',draftId:'Черновик',at:'Время',direction:'Направление',eventKey:'Номер события',id:'Номер',accountId:'Счёт',payeeId:'Код получателя',amountMinor:'Сумма',currency:'Валюта',status:'Статус',feeMinor:'Комиссия'};
function show(parent,obj){for(const [k,v] of Object.entries(obj)){const row=add(parent,'div','');if(v&&typeof v==='object'){add(row,'strong',fields[k]||k);show(row,v)}else row.textContent=(fields[k]||k)+' · '+(k.endsWith('Minor')?new Intl.NumberFormat('ru-RU',{style:'currency',currency:obj.currency||'BYN'}).format(v/100):({pending:'На проверке',cancelled:'Отклонён',confirmed:'Подтверждён',incoming:'Поступление',outgoing:'Списание'}[v]||String(v)))}}
function showReceipt(dialog,receipt,draft){
 const tx=receipt.transaction;
 const money=new Intl.NumberFormat('ru-RU',{style:'currency',currency:tx.currency});
 add(dialog,'h2',money.format(tx.amountMinor/100));
 add(dialog,'strong','Перевод выполнен');
 const matched=receipt.draftId===draft.id && tx.payeeId===draft.payeeId;
 add(dialog,'p','Получатель · '+(matched && draft.payeeName || tx.payeeId));
 add(dialog,'p','Доступный остаток · '+money.format(receipt.balanceAfterMinor/100));
 const details=add(dialog,'details','');
 add(details,'summary','Реквизиты операции');
 show(details,{id:receipt.id,draftId:receipt.draftId,transaction:{id:tx.id,accountId:tx.accountId,payeeId:tx.payeeId,at:tx.at}});
}
function openReceipt(receipt,draft){const dialog=add(document.body,'dialog','');dialog.setAttribute('aria-label','Квитанция');showReceipt(dialog,receipt,draft);add(dialog,'button','Закрыть').onclick=()=>dialog.close();dialog.onclose=()=>dialog.remove();dialog.showModal()}
installViews(openReceipt);
function card(d){const el=add(log,'aside','');add(el,'strong','Учебный перевод');show(el,d.draft);
 for(const [action,label] of [['confirm','Подтвердить'],['cancel','Отклонить']]){const b=add(el,'button',label);b.onclick=async()=>{const buttons=[...el.querySelectorAll('button')];buttons.forEach(x=>x.disabled=true);try{const r=await post({action,ticket:d.ticket});add(el,'strong',action==='confirm'?'Квитанция':'Отмена');if(action==='confirm'){openReceipt(r.receipt,d.draft)}else show(el,r.receipt)}catch(e){add(el,'p',e.message);buttons.forEach(x=>x.disabled=e.code==='insufficient_funds' && x===buttons[0]);if(e.code==='insufficient_funds')input.focus()}scroll()}}}
let busy=false;
form.onsubmit=async e=>{e.preventDefault();const message=input.value.trim();if(!message||busy)return;busy=true;input.value='';document.querySelector('#intro').hidden=true;add(log,'article',message).className='mine';const line=add(log,'article','Проверяю…');scroll();try{const d=await post({action:'chat',message,requestId:crypto.randomUUID()});markdown(line,d.message||'');line.classList.add('answer');if(d.draft)card(d);else if(Array.isArray(d.drafts))d.drafts.forEach(card)}catch(e){line.textContent=e.message}finally{busy=false;scroll();input.focus()}};
document.querySelectorAll('#intro nav button').forEach(b=>b.onclick=()=>{input.value=b.textContent;form.requestSubmit()});

document.querySelector('#incoming').onclick=async e=>{
 const b=e.currentTarget;b.disabled=true;
 try{
   const {ticket}=await post({action:'prepareIncoming'});const box=add(log,'aside','');
   add(box,'strong','Сгенерировать учебное поступление?');
   const yes=add(box,'button','Сгенерировать'),no=add(box,'button','Отклонить');
   no.onclick=()=>box.remove();
   yes.onclick=async()=>{yes.disabled=no.disabled=true;try{const r=await post({action:'incoming',ticket});show(box,r.receipt)}catch(e){add(box,'p',e.message);yes.disabled=no.disabled=false}scroll()};
   scroll();
 }catch(e){add(log,'p',e.message);scroll()}finally{b.disabled=false}
};
