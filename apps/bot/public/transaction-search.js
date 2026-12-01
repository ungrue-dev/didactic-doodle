export const emptyTransactions='Операции не найдены. Уточните контрагента или измените период.';
export const unavailableBank='Не удалось получить данные банка. Откройте «Историю операций» или обновите данные позже.';
const bankCalendar=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk',year:'numeric',month:'2-digit',day:'2-digit'});
const normalized=value=>String(value??'').toLocaleLowerCase('ru').replace(/ё/gu,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export function validStatementPeriod({from,to}){
  for(const date of [from,to]){
    if(date===undefined)continue;
    const time=Date.parse(date+'T00:00:00Z');
    if(!Number.isFinite(time) || new Date(time).toISOString().slice(0,10)!==date)return false;
  }
  return !from || !to || from<=to;
}
export function matchesTransaction(row,{payeeName,from,to}){
  const query=normalized(payeeName);
  if(payeeName?.trim() && (!query || !normalized(row.payeeName).includes(query)))return false;
  if(!from && !to)return true;
  const time=Date.parse(row.at);
  if(!Number.isFinite(time))return false;
  const day=bankCalendar.format(time);
  return (!from || day>=from) && (!to || day<=to);
}
export function installTransactionFilters(panel,status,rows,renderRow){
  const filters=document.createElement('div');filters.className='transaction-filters';
  filters.setAttribute('role','search');filters.setAttribute('aria-label','Поиск операций');
  const inputs={};
  for(const [key,title,type] of [['payeeName','Контрагент','search'],['from','С даты','date'],['to','По дату','date']]){
    const label=document.createElement('label');label.textContent=title;
    const input=document.createElement('input');input.type=type;input.name=key;
    if(type==='search')input.placeholder='Наименование контрагента';
    label.append(input);filters.append(label);inputs[key]=input;
  }
  status.before(filters);
  const list=document.createElement('ul');panel.append(list);
  function refresh(){
    inputs.from.max=inputs.to.value;inputs.to.min=inputs.from.value;
    list.replaceChildren();
    if(inputs.from.value && inputs.to.value && inputs.from.value>inputs.to.value){
      status.textContent='Укажите дату окончания после даты начала или в тот же день.';status.hidden=false;return;
    }
    const query={payeeName:inputs.payeeName.value,from:inputs.from.value,to:inputs.to.value};
    for(const row of rows)if(matchesTransaction(row,query))renderRow(list,row);
    const empty=list.childElementCount===0;
    status.textContent=empty?emptyTransactions:'';
    status.hidden=!empty;
  }
  filters.addEventListener('input',refresh);
  refresh();
}
