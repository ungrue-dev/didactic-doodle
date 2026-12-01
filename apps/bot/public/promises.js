const money=(n,c)=>new Intl.NumberFormat('ru-RU',{style:'currency',currency:c}).format(n/100);
function el(container,tag,value){const node=document.createElement(tag);if(value!=null)node.textContent=value;container.append(node);return node}
async function post(body){
  const response=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();if(!response.ok)throw Error(data.error||'Не удалось загрузить обещания.');return data;
}
export async function renderPromises(panel){
  const root=el(panel,'section');root.className='promised-incoming';
  const status=el(root,'p','Загружаю…');status.setAttribute('role','status');
  let data;
  try{data=await post({action:'listPromises'})}catch(e){status.textContent=e.message;return}
  async function refresh(){if(root.parentNode!==panel)return;panel.replaceChildren();await renderPromises(panel)}
  root.replaceChildren();
  el(root,'h2','Обещано · не поступило');
  for(const period of data.periods){
    el(root,'h3',(period.kind==='week'?'Календарная неделя':'Календарный месяц')+' · '+period.start+' — '+period.endInclusive+' · '+data.zone);
    for(const c of period.currencies){
      el(root,'p','Поступило '+money(c.actualMinor,c.currency)+' · Обещано '+money(c.promisedMinor,c.currency)+' · Итого '+money(c.totalMinor,c.currency));
      if(Number.isSafeInteger(c.taxDueMinor) && Number.isSafeInteger(c.netMinor)){
        el(root,'p','Налог ИП к сроку '+money(c.taxDueMinor,c.currency)+' · После налога '+money(c.netMinor,c.currency));
      }else el(root,'p','Налог к сроку неизвестен. Итог после налога пока недоступен.');
    }
  }
  el(root,'p','Просроченные и отменённые обещания исключены из прогноза.');
  const notice=el(root,'p');notice.setAttribute('role','status');
  const editor=el(root,'div');
  const button=(parent,label,fn)=>{const b=el(parent,'button',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){notice.textContent=e.message}finally{b.disabled=false}};return b};
  function edit(row){
    editor.replaceChildren();const f=el(editor,'form');
    function field(label,tag,type,value){const l=el(f,'label',label+' '),input=el(l,tag);if(type)input.type=type;if(value)input.value=value;input.required=true;return input}
    const payer=field('Плательщик','input','text',row?.payer);payer.maxLength=80;
    const amount=field('Сумма','input','text',row?(row.amountMinor/100).toFixed(2):'');amount.inputMode='decimal';
    const currency=field('Валюта','select');for(const c of ['BYN','USD'])el(currency,'option',c);currency.value=row?.currency||'BYN';
    const date=field('Дата оплаты','input','date',row?.dueDate);
    const save=el(f,'button','Сохранить');save.type='submit';const requestId=crypto.randomUUID();
    button(f,'Закрыть',()=>editor.replaceChildren());
    f.onsubmit=async e=>{e.preventDefault();const m=/^(\d{1,8})(?:[.,](\d{1,2}))?$/.exec(amount.value.trim());if(!m){notice.textContent='Введите сумму цифрами, до двух знаков после запятой.';return}
      save.disabled=true;try{const terms={payer:payer.value.trim(),amountMinor:Number(m[1])*100+Number((m[2]||'').padEnd(2,'0')),currency:currency.value,date:date.value};
        await post(row?{action:'editPromise',id:row.id,version:row.version,terms}:{action:'addPromise',requestId,terms});await refresh();
      }catch(err){notice.textContent=err.message}finally{save.disabled=false}};
    payer.focus();
  }
  button(root,'Добавить обещание',()=>edit());
  for(const row of data.records){
    const item=el(root,'article');el(item,'strong',row.payer+' · '+money(row.amountMinor,row.currency));
    el(item,'p',row.dueDate+' · '+({open:'Ожидается',overdue:'Просрочено',cancelled:'Отменено',matched:'Сверено с поступлением'}[row.status]));
    if(!['open','overdue'].includes(row.status))continue;
    button(item,'Изменить',()=>edit(row));
    button(item,'Отменить обещание',async()=>{await post({action:'cancelPromise',id:row.id,version:row.version});await refresh()});
    const matches=data.incoming.filter(t=>t.currency===row.currency&&t.amountMinor===row.amountMinor);
    if(matches.length){
      const choice=el(item,'select');choice.setAttribute('aria-label','Фактическое поступление для сверки');
      for(const tx of matches){const o=el(choice,'option',new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Minsk'}).format(new Date(tx.at))+' · '+money(tx.amountMinor,tx.currency)+' · '+tx.id);o.value=tx.id}
      button(item,'Подтвердить сверку',async()=>{await post({action:'matchPromise',id:row.id,version:row.version,transactionId:choice.value});await refresh()});
    }
  }
}
