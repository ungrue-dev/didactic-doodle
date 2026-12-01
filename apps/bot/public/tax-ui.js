const regimes={'income-tax':'Подоходный налог','single-tax':'Единый налог',other:'Другой режим'};
const inputs=[
  ['incomeMinor','Доходы для расчёта налога'],
  ['thresholdIncomeMinor','Доходы от предпринимательской деятельности для проверки ставки'],
  ['expensesMinor','Документально подтверждённые расходы'],
  ['deductionsMinor','Подтверждённые налоговые вычеты'],
  ['priorAccruedMinor','Начислено за предыдущие кварталы этого года'],
  ['paidMinor','Уже уплачено по этому налогу с начала года']
];
function el(parent,tag,text) {
  const item=document.createElement(tag);if(text!=null)item.textContent=text;parent.append(item);return item;
}
function amount(value,currency) {
  return Number.isSafeInteger(value) ? new Intl.NumberFormat('ru-RU',{style:'currency',currency}).format(value/100) : 'Нет данных';
}
export function taxChangeDisplay({field,before,after},currency){
  const name=inputs.find(([key])=>key===field)?.[1];
  if(name)return [name,amount(before,currency),amount(after,currency)];
  if(field==='regime')return ['Режим налогообложения',regimes[before]||before,regimes[after]||after];
  if(field==='year')return ['Налоговый год',before,after];
  if(field==='quarter')return ['Отчётный квартал',before,after];
  throw Error('Изменилось описание налоговых полей. Откройте расчёт снова.');
}
function edit(tax,post,refresh) {
  const dialog=el(document.body,'dialog');dialog.className='tax-dialog';dialog.setAttribute('aria-labelledby','tax-edit-title');
  el(dialog,'h2','Налоговые данные ИП').id='tax-edit-title';
  const form=el(dialog,'form');
  const field=(title,type,key)=>{
    const label=el(form,'label',title),input=el(label,type);input.name=key;input.required=true;
    return input;
  };
  const regime=field('Режим налогообложения','select','regime');
  for(const [key,name] of Object.entries(regimes))regime.add(new Option(name,key,key===tax.inputs.regime,key===tax.inputs.regime));
  const year=field('Налоговый год','input','year');year.type='number';year.step='1';year.min='2000';year.max='2100';year.value=tax.inputs.year;
  const quarter=field('Отчётный квартал','select','quarter');
  for(let n=1;n<=4;n++)quarter.add(new Option(String(n),String(n),n===tax.inputs.quarter,n===tax.inputs.quarter));
  el(form,'p','Суммы с начала года по конец выбранного квартала, '+tax.currency+'. Для нулевой суммы введите 0.');
  const fields={};
  for(const [key,title] of inputs) {
    const input=field(title,'input',key);input.inputMode='decimal';input.pattern='[0-9]+([.,][0-9]{1,2})?';
    if(Number.isSafeInteger(tax.inputs[key]))input.value=(tax.inputs[key]/100).toFixed(2);
    fields[key]=input;
  }
  const status=el(form,'p');status.setAttribute('role','status');
  const actions=el(form,'div');actions.className='tax-actions';
  const cancel=el(actions,'button','Отмена');cancel.type='button';cancel.onclick=()=>dialog.close();
  const save=el(actions,'button','Сохранить и пересчитать');save.type='submit';
  form.onsubmit=async event=>{
    event.preventDefault();if(save.disabled)return;
    const values={regime:regime.value,year:Number(year.value),quarter:Number(quarter.value)};
    for(const [key,input] of Object.entries(fields)){
      const [whole,fraction='']=input.value.trim().replace(',','.').split('.');
      const minor=Number(whole)*100+Number(fraction.padEnd(2,'0'));
      if(!Number.isSafeInteger(minor)){status.textContent='Сумма слишком велика.';input.focus();return;}
      values[key]=minor;
    }
    save.disabled=true;cancel.disabled=true;status.textContent='Сохраняем…';
    try{await post({action:'setTaxes',version:tax.version,inputs:values});dialog.close();await refresh();}
    catch(error){status.textContent=error.message;}
    finally{save.disabled=false;cancel.disabled=false;}
  };
  dialog.addEventListener('cancel',e=>{if(save.disabled)e.preventDefault()});
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});dialog.showModal();
}
export function renderTaxes(parent,tax,post,refresh) {
  const box=el(parent,'section');box.className='tax-panel';
  el(box,'h2','Налоги ИП в Беларуси');
  if(!tax){
    el(box,'p','Данные налогового сервиса недоступны. Прогноз после налогов нельзя рассчитать.');
    el(box,'button','Повторить загрузку').onclick=refresh;return;
  }
  el(box,'p',(regimes[tax.inputs.regime] || tax.inputs.regime)+' · '+tax.inputs.quarter+' квартал '+tax.inputs.year);
  const rows=el(box,'dl');
  function row(label,value){const group=el(rows,'div');el(group,'dt',label);el(group,'dd',value);}
  row('Платёж за квартал',amount(tax.dueMinor,tax.currency));
  if(tax.dueDate)row('Срок уплаты',tax.dueDate);
  if(tax.priorDueDate && tax.priorOutstandingMinor>0)row('Срок предыдущего платежа',tax.priorDueDate);
  if(tax.filingDate)row('Срок декларации',tax.filingDate);
  if(Number.isSafeInteger(tax.reserveMinor))row('Налоговый резерв',amount(tax.reserveMinor,tax.currency));
  const detail=el(box,'details');el(detail,'summary','Расчёт налога');
  if(!tax.supported)el(box,'p',tax.reason || 'Расчёт для выбранного режима или периода недоступен.');
  if(tax.overdueMinor>0)row('Просрочено по текущему сроку',amount(tax.overdueMinor,tax.currency));
  if(Number.isFinite(tax.ratePercent))el(detail,'p','Ставка · '+tax.ratePercent+'%');
  if(tax.creditMinor>0)el(detail,'p','Переплата · '+amount(tax.creditMinor,tax.currency));
  if(Number.isSafeInteger(tax.taxBaseMinor))el(detail,'p','Налоговая база · '+amount(tax.taxBaseMinor,tax.currency));
  if(Number.isSafeInteger(tax.accruedMinor))el(detail,'p','Начислено с начала года · '+amount(tax.accruedMinor,tax.currency));
  if(Number.isSafeInteger(tax.priorOutstandingMinor))el(detail,'p','Долг за прошлые периоды · '+amount(tax.priorOutstandingMinor,tax.currency));
  if(tax.asOf)el(detail,'p','Дата расчёта · '+tax.asOf);
  const button=el(box,'button','Изменить налоговые данные');button.onclick=()=>edit(tax,post,refresh);
}
