import {openCounterpartyEditor} from './payer-directory.js';
import {identityLabel,invalidUnp,payerLabel,samePayer,unpError} from './counterparty-identity.js';
import {decisionLabels} from './workspace-review-labels.js';
const money=(n,c)=>new Intl.NumberFormat('ru-RU',{style:'currency',currency:c}).format(n/100);
function el(container,tag,value){const node=document.createElement(tag);if(value!=null)node.textContent=value;container.append(node);return node}
async function post(body){
  const response=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();if(!response.ok)throw Error(data.error||'Не удалось загрузить план-поступления.');return data;
}
export async function renderPromises(panel,preview){
  const root=el(panel,'section');root.className='promised-incoming';
  const status=el(root,'p','Загружаю…');status.setAttribute('role','status');
  let data;
  try{data=await post({action:'listPromises'})}catch(e){status.textContent=e.message;return}
  async function refresh(){if(root.parentNode!==panel)return;panel.replaceChildren();await renderPromises(panel)}
  root.replaceChildren();
  el(root,'h1','План-поступления');
  for(const period of data.periods){
    const section=el(root,'section');section.className='promise-period';
    el(section,'h3',(period.kind==='week'?'Календарная неделя':'Календарный месяц')+' · '+period.start+' — '+period.endInclusive+' · '+data.zone);
    const accounts=Array.isArray(period.accounts)?period.accounts:null;
    if(!accounts)el(section,'p','Сводка по отдельным счетам временно недоступна.');
    for(const row of accounts||[]){
      const line=el(section,'div');line.dataset.accountId=row.accountId;
      el(line,'strong',row.accountName+' · '+row.currency);
      el(line,'p','Поступило '+money(row.actualMinor,row.currency)+' · Запланировано '+money(row.promisedMinor,row.currency)+' · Итого '+money(row.totalMinor,row.currency));
    }
    for(const group of period.unassigned||[]){
      if(group.promisedMinor>0)el(section,'p','Без назначенного счёта · '+money(group.promisedMinor,group.currency));
    }
  }
  el(root,'p','Просроченные и отменённые план-поступления исключены из прогноза.');
  const notice=el(root,'p');notice.setAttribute('role','status');
  const accounts=data.periods.find(p=>Array.isArray(p.accounts))?.accounts||[];
  const accountName=id=>accounts.find(a=>a.accountId===id)?.accountName||'Счёт не указан';
  const editor=el(root,'div');
  const button=(parent,label,fn)=>{const b=el(parent,'button',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){notice.textContent=e.message}finally{b.disabled=false}};return b};
  function reviewHeading(row,title){
    el(editor,'h3',title);
    el(editor,'p',row.payer+' · '+money(row.amountMinor,row.currency)+' · '+row.dueDate+' · '+accountName(row.accountId));
  }
  function edit(row,proposal){
    editor.replaceChildren();
    if(proposal)reviewHeading(row,'Проверка изменения план-поступления');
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
    const amount=field('Сумма','input','text',row?((proposal?.proposedAmountMinor??row.amountMinor)/100).toFixed(2):'');amount.inputMode='decimal';
    const currency=field('Валюта','select');for(const c of ['BYN','USD'])el(currency,'option',c);currency.value=proposal?.proposedCurrency||row?.currency||'BYN';
    const account=field('Счёт зачисления','select');account.required=false;
    function accountOptions(selected){
      account.replaceChildren();
      el(account,'option','Счёт не указан').value='';
      for(const row of accounts.filter(a=>a.currency===currency.value))el(account,'option',row.accountName+' · '+row.currency).value=row.accountId;
      account.value=Array.from(account.options).some(o=>o.value===selected)?selected:'';
    }
    accountOptions(row?.accountId);
    currency.onchange=()=>accountOptions(account.value);
    const date=field('Дата оплаты','input','date',proposal?.proposedDate||row?.dueDate);
    const save=el(f,'button',decisionLabels.edit);save.type='submit';const requestId=crypto.randomUUID();
    button(f,'Закрыть',()=>editor.replaceChildren());
    f.onsubmit=async e=>{e.preventDefault();if(invalidUnp(payer.value) && payer.value!==row?.payer){payer.setCustomValidity(unpError);payer.reportValidity();return}
      const m=/^(\d{1,8})(?:[.,](\d{1,2}))?$/.exec(amount.value.trim());if(!m){notice.textContent='Введите сумму цифрами, до двух знаков после запятой.';return}
      save.disabled=true;try{const terms={payer:payer.value.trim(),amountMinor:Number(m[1])*100+Number((m[2]||'').padEnd(2,'0')),currency:currency.value,date:date.value};
        if(!row || currency.value!==row.currency || account.value!==(row.accountId||''))terms.accountId=account.value||null;
        await post(row?{action:'editPromise',id:row.id,version:row.version,terms}:{action:'addPromise',requestId,terms});await refresh();
      }catch(err){notice.textContent=err.message}finally{save.disabled=false}};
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
  button(root,'Добавить план-поступление',()=>edit());
  for(const row of data.records){
    const item=el(root,'article');el(item,'strong',row.payer+' · '+money(row.amountMinor,row.currency));
    el(item,'p',row.dueDate+' · '+accountName(row.accountId)+' · '+({open:'Ожидается',overdue:'Просрочено',cancelled:'Отменено',matched:'Сверено с поступлением'}[row.status]));
    if(!['open','overdue'].includes(row.status))continue;
    button(item,'Изменить',()=>edit(row));
    button(item,'Отменить план-поступление',async()=>{await post({action:'cancelPromise',id:row.id,version:row.version});await refresh()});
    const matches=available(row);
    if(matches.length)matchControls(item,row,matches);
  }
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
