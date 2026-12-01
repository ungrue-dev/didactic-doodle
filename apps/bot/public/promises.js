import {openCounterpartyEditor} from './payer-directory.js';
import {identityLabel,invalidUnp,payerLabel,samePayer,unpError} from './counterparty-identity.js';
import {decisionLabels} from './workspace-review-labels.js';
const digits=new Intl.NumberFormat('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2});
const money=(minor,currency)=>digits.format(minor/100)+' '+currency;
const dateFormat=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});
const displayDate=iso=>dateFormat.format(new Date(iso+'T00:00:00Z'));
function periodEnd(start,days){
  const date=new Date(start+'T00:00:00Z');
  date.setUTCDate(date.getUTCDate()+days-1);
  return date.toISOString().slice(0,10);
}
function el(container,tag,value){const node=document.createElement(tag);if(value!=null)node.textContent=value;container.append(node);return node}
async function post(body){
  let response,data;
  try{
    response=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    data=await response.json();
  }catch{
    throw Error('Связь с банком прервалась. Обновите список план-поступлений перед повтором.');
  }
  if(response.status>=500)throw Error('Банк временно недоступен. Обновите список план-поступлений перед повтором.');
  if(!response.ok)throw Error(data.error||'Не удалось загрузить план-поступления. Обновите список.');
  return data;
}
export async function renderPromises(panel,preview,previousEnd){
  const root=el(panel,'section');root.className='promised-incoming';
  const status=el(root,'p','Загружаю…');status.setAttribute('role','status');
  let data,through=previousEnd;
  async function refresh(){
    if(root.parentNode!==panel)return;
    panel.replaceChildren();
    await renderPromises(panel,undefined,through);
  }
  function showError(target,error){
    target.textContent=error.message;
    const retry=el(target,'button','Обновить список');retry.type='button';
    retry.onclick=refresh;
  }
  try{data=await post({action:'listPromises'})}catch(error){showError(status,error);return}
  if(root.parentNode!==panel)return;
  through=previousEnd>=data.today?previousEnd:periodEnd(data.today,30);
  root.replaceChildren();
  const heading=el(root,'div');heading.className='plan-heading';
  el(heading,'h1','План-поступления');
  const notice=el(root,'p');notice.className='plan-notice';notice.setAttribute('role','status');
  const accounts=data.periods.find(p=>Array.isArray(p.accounts))?.accounts||[];
  const accountName=id=>accounts.find(a=>a.accountId===id)?.accountName||'Счёт недоступен';
  const editor=el(root,'div');editor.className='plan-editor';
  const button=(parent,label,fn)=>{const b=el(parent,'button',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){showError(notice,e)}finally{b.disabled=false}};return b};
  function reviewHeading(row,title){
    el(editor,'h3',title);
    el(editor,'p',row.payer+' · '+money(row.amountMinor,row.currency)+' · '+row.dueDate+' · '+accountName(row.accountId));
  }
  function edit(row,proposal){
    editor.replaceChildren();
    if(proposal)reviewHeading(row,'Проверка изменения план-поступления');
    else el(editor,'h2',row?'Изменить план-поступление':'Новое план-поступление');
    const f=el(editor,'form');
    function field(label,tag,type,value){const l=el(f,'label',label+' '),input=el(l,tag);if(type)input.type=type;if(value)input.value=value;input.required=true;return input}
    const payer=field(identityLabel,'input','text',row?.payer);payer.maxLength=80;
    const suggestions=el(f,'datalist');suggestions.id='promise-payer-choices';payer.setAttribute('list',suggestions.id);
    const known=[];
    const create=button(f,'Создать контрагента',()=>{
      f.hidden=true;
      openCounterpartyEditor(editor,{value:payer.value.trim(),saveLabel:'Сохранить и выбрать',
        current:()=>f.isConnected,
        save:(name,requestId)=>post({action:'createCounterparty',name,requestId,confirmed:true}),
        onSaved(data,notice){
          const saved=data.counterparty;
          if(!saved?.name)throw Error('Не удалось получить имя сохранённого контрагента.');
          addOption(saved);payer.value=saved.name;payer.setCustomValidity('');updateCreate();
          notice.closest('.payer-editor').remove();f.hidden=false;amount.focus();
        },
        onCancel(){f.hidden=false;payer.focus()}
      });
    });
    function updateCreate(){
      const query=payer.value.trim();
      create.hidden=!query || known.some(row=>samePayer(query,row));
    }
    function addOption(row){
      if(known.some(p=>samePayer(row.unp||row.name,p)))return;
      known.push(row);
      const option=el(suggestions,'option');option.value=row.name;
      if(row.unp)option.label=payerLabel(row);
    }
    updateCreate();
    post({action:'listPromisePayers'}).then(({payers})=>{
      if(!f.isConnected)return;
      payers.forEach(addOption);updateCreate();
    }).catch(()=>{
      if(f.isConnected)el(payer.parentNode,'small','Справочник временно недоступен. Введите УНП или наименование вручную.');
    });
    payer.oninput=()=>{payer.setCustomValidity('');updateCreate()};
    const amount=field('Сумма','input','text',row?((proposal?.proposedAmountMinor??row.amountMinor)/100).toFixed(2):'');amount.inputMode='decimal';amount.oninput=()=>amount.setCustomValidity('');
    const currency=field('Валюта','select');for(const c of ['BYN','USD'])el(currency,'option',c);currency.value=proposal?.proposedCurrency||row?.currency||'BYN';
    const account=field('Счёт зачисления','select');
    function accountOptions(selected){
      account.replaceChildren();
      const compatible=accounts.filter(a=>a.currency===currency.value);
      for(const accountRow of compatible)el(account,'option',accountRow.accountName+' · '+accountRow.currency).value=accountRow.accountId;
      account.value=(compatible.find(a=>a.accountId===selected)||compatible.find(a=>a.accountId==='main')||compatible[0])?.accountId||'';
    }
    accountOptions(row?.accountId);
    currency.onchange=()=>accountOptions(account.value);
    const date=field('Дата оплаты','input','date',proposal?.proposedDate||row?.dueDate);
    const controls=el(f,'div');controls.className='plan-form-actions';
    const save=el(controls,'button',decisionLabels.edit);save.type='submit';const requestId=crypto.randomUUID();
    button(controls,'Закрыть',()=>{editor.replaceChildren();addPlan.focus()});
    f.onsubmit=async e=>{e.preventDefault();if(invalidUnp(payer.value) && payer.value!==row?.payer){payer.setCustomValidity(unpError);payer.reportValidity();return}
      const m=/^(\d{1,8})(?:[.,](\d{1,2}))?$/.exec(amount.value.trim());if(!m || Number(amount.value.trim().replace(',','.'))<=0){amount.setCustomValidity('Введите положительную сумму, до двух знаков после запятой.');amount.reportValidity();return}
      save.disabled=true;try{const terms={payer:payer.value.trim(),amountMinor:Number(m[1])*100+Number((m[2]||'').padEnd(2,'0')),currency:currency.value,date:date.value,accountId:account.value};
        await post(row?{action:'editPromise',id:row.id,version:row.version,terms}:{action:'addPromise',requestId,terms});await refresh();
      }catch(err){showError(notice,err)}finally{save.disabled=false}};
    const first=proposal?.proposedDate?date:proposal?.proposedAmountMinor?amount:payer;
    first.focus();
  }
  const available=row=>data.incoming.filter(t=>t.currency===row.currency && t.amountMinor===row.amountMinor && (!row.accountId || row.accountId===t.accountId));
  function matchControls(parent,row,matches,proposal){
    const choice=el(parent,'select');choice.setAttribute('aria-label','Фактическое поступление для сверки');
    if(proposal && !proposal.transactionId){
      const empty=el(choice,'option','Выберите поступление');empty.value='';
    }
    for(const tx of matches){
      const date=new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Minsk'}).format(new Date(tx.at));
      const option=el(choice,'option',date+' · '+money(tx.amountMinor,tx.currency)+' · '+accountName(tx.accountId)+' · '+tx.id);option.value=tx.id;
    }
    if(proposal?.transactionId)choice.value=proposal.transactionId;
    const confirm=button(parent,decisionLabels.match,async()=>{
      const tx=matches.find(tx=>tx.id===choice.value);if(!tx)return;
      await post({action:'matchPromise',id:row.id,version:row.version,transactionId:tx.id,...(tx.accountId?{accountId:tx.accountId}:{})});await refresh();
    });
    confirm.disabled=!choice.value;choice.onchange=()=>{confirm.disabled=!choice.value};
    return choice;
  }
  const addPlan=button(heading,'Добавить план-поступление',()=>edit());
  addPlan.className='plan-primary';
  const period=el(root,'section');period.className='plan-period';period.setAttribute('aria-label','Период прогноза поступлений');
  const periodsLabel=el(period,'h2','Период');
  const periodControls=el(period,'div');periodControls.className='plan-range';
  const presets=el(periodControls,'div');presets.className='plan-presets';presets.setAttribute('role','group');presets.setAttribute('aria-label',periodsLabel.textContent);
  const presetButtons=[7,14,30].map(days=>{
    const control=button(presets,days+' дней',()=>applyPeriod(periodEnd(data.today,days)));
    return {days,control};
  });
  const calendar=el(periodControls,'label');
  calendar.className='plan-through';
  el(calendar,'span','С '+displayDate(data.today)+' по');
  const end=el(calendar,'input');end.type='date';end.min=data.today;end.required=true;end.setAttribute('aria-label','Конец периода включительно');
  end.onchange=()=>{
    if(!end.reportValidity())return;
    applyPeriod(end.value);
  };
  const totals=el(root,'section');totals.className='plan-totals';totals.setAttribute('aria-label','Прогноз поступлений по счетам');
  const ledger=el(root,'section');ledger.className='plan-ledger';
  const listHeading=el(ledger,'div');listHeading.className='plan-list-heading';
  el(listHeading,'h2','Поступления за период');
  const count=el(listHeading,'span');count.setAttribute('aria-live','polite');
  const entries=el(ledger,'div');
  const outside=el(root,'details');outside.className='plan-outside';
  const otherCount=el(outside,'summary');
  const otherEntries=el(outside,'div');
  const statuses={open:'Ожидается',overdue:'Просрочено',cancelled:'Отменено',matched:'Сверено с поступлением'};
  function renderEntry(parent,row){
    const item=el(parent,'article');item.className='plan-entry';
    el(item,'strong',row.payer);
    const value=el(item,'b',money(row.amountMinor,row.currency));value.className='plan-entry-value';
    el(item,'p',displayDate(row.dueDate)+' · '+accountName(row.accountId));
    const status=el(item,'span',statuses[row.status]);status.className='plan-state';status.dataset.status=row.status;
    if(!['open','overdue'].includes(row.status))return;
    const actions=el(item,'div');actions.className='plan-entry-actions';
    button(actions,'Изменить',()=>edit(row));
    button(actions,'Отменить план-поступление',async()=>{await post({action:'cancelPromise',id:row.id,version:row.version});await refresh()});
    const matches=available(row);
    if(matches.length)matchControls(actions,row,matches);
  }
  function applyPeriod(value){
    through=value;
    end.value=through;
    for(const {days,control} of presetButtons)control.setAttribute('aria-pressed',String(periodEnd(data.today,days)===through));
    const inside=row=>row.dueDate>=data.today && row.dueDate<=through;
    const records=data.records.filter(inside);
    totals.replaceChildren();
    for(const account of accounts){
      const promised=records.filter(row=>row.accountId===account.accountId && row.status==='open' && !row.transactionId)
        .reduce((sum,row)=>sum+row.amountMinor,0);
      const received=data.receivedToday?.[account.accountId];
      const card=el(totals,'div');card.className='plan-total';card.dataset.accountId=account.accountId;
      el(card,'h3',account.accountName);
      el(card,'small','Запланировано');
      el(card,'strong',money(promised,account.currency));
      if(Number.isSafeInteger(received)){
        el(card,'span','Поступило '+money(received,account.currency));
        el(card,'span','Итого '+money(promised+received,account.currency));
      }
    }
    count.textContent=String(records.length);
    entries.replaceChildren();
    if(!records.length)el(entries,'p','За выбранный период план-поступлений нет.');
    for(const row of records)renderEntry(entries,row);
    const rest=data.records.filter(r=>!inside(r));
    outside.hidden=!rest.length;
    otherCount.textContent='Вне периода · '+rest.length;
    otherEntries.replaceChildren();
    for(const row of rest)renderEntry(otherEntries,row);
  }
  applyPeriod(through);
  if(preview?.kind!=='reviewPromise')return;
  const row=data.records.find(r=>r.id===preview.id);
  const stale=()=>{
    notice.textContent='Данные план-поступления или фактического платежа изменились. Проверьте актуальные записи ниже.';
    notice.tabIndex=-1;notice.focus();
  };
  if(!row || !['open','overdue'].includes(row.status) || (Object.hasOwn(preview,'accountId') && row.accountId!==preview.accountId) ||
    ['version','status','payer','amountMinor','currency','dueDate'].some(k=>row[k]!==preview[k]))return stale();
  if(preview.mode==='edit'){edit(row,preview);return}
  if(preview.mode==='cancel'){
    reviewHeading(row,'Проверка отмены план-поступления');
    button(editor,decisionLabels.cancel,async()=>{
      await post({action:'cancelPromise',id:row.id,version:row.version});await refresh();
    });
    button(editor,'Закрыть',()=>editor.replaceChildren()).focus();return;
  }
  if(preview.mode==='match'){
    const matches=available(row);
    if(!matches.length || matches.length!==preview.matchCount ||
      (preview.transactionId && !matches.some(tx=>tx.id===preview.transactionId)))return stale();
    reviewHeading(row,'Проверка сверки план-поступления');
    const select=matchControls(editor,row,matches,preview);
    button(editor,'Закрыть',()=>editor.replaceChildren());
    select.focus();
  }
}
