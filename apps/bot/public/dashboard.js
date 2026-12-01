import {renderTaxes} from './tax-ui.js';
const number = new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const money = minor => number.format(minor / 100);
const dateLabel = iso => new Date(iso+'T12:00:00Z').toLocaleDateString('ru-RU',{day:'numeric',month:'short',timeZone:'UTC'});

function node(parent,tag,text,className) {
  const element=document.createElement(tag);
  if(text!==undefined)element.textContent=text;
  if(className)element.className=className;
  parent.append(element);
  return element;
}

function chart(parent,start,end,balance,promised,currency) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  function shape(name,attrs) {
    const child=document.createElementNS(svg.namespaceURI,name);
    for(const [key,val] of Object.entries(attrs))child.setAttribute(key,val);
    svg.append(child);
  }
  parent.append(svg);
  svg.setAttribute('viewBox','0 0 300 82');
  svg.setAttribute('preserveAspectRatio','none');
  svg.setAttribute('role','img');
  const sums=new Map();
  for(const record of promised)sums.set(record.dueDate,(sums.get(record.dueDate)||0)+record.amountMinor);
  const target=balance+promised.reduce((sum,r)=>sum+r.amountMinor,0);
  svg.setAttribute('aria-label','Остаток от '+money(balance)+' до '+money(target)+' '+currency);
  const points=[...sums].sort(([a],[b])=>a.localeCompare(b));
  const levels=[balance];
  for(const [,value] of points)levels.push(levels.at(-1)+value);
  const peak=Math.max(1,...levels),low=Math.min(0,...levels);
  const y=value=>72-60*(value-low)/(peak-low);
  const x=day=>9+281*(Date.parse(day)-Date.parse(start))/Math.max(86400000,Date.parse(end)-Date.parse(start));
  for (const pos of [16,44,72])shape('path',{d:'M6 '+pos+'H294',stroke:'#507366','stroke-dasharray':'2 4'});
  let sum=balance,path='M8 '+y(sum);
  for(const [day,value] of points) {
    sum+=value;path+=' H'+x(day)+' V'+y(sum);
  }
  path+=' H293';
  shape('path',{d:path+' V78 H8 Z',fill:'#d3fa87',opacity:'.08'});
  shape('path',{d:path,fill:'none',stroke:'#d3fa87','stroke-width':2.8,pathLength:1,class:'projection-line'});
  shape('circle',{cx:293,cy:y(target),r:3.5,fill:'#d3fa87'});
  const dates=node(parent,'div',undefined,'axis');
  node(dates,'span',dateLabel(start));node(dates,'span',dateLabel(end));
}

export function installDashboard(post) {
  const root=document.querySelector('#dashboard');
  let chosen=null,version=0;
  function show(data) {
    root.replaceChildren();
    document.querySelector('#business-caption').textContent=data.customer;
    const currencies=[...new Set(data.accounts.map(a=>a.currency))];
    if(!currencies.length){node(root,'p','Открытых счетов нет.');renderTaxes(root,data.taxes,post,refresh);return;}
    if(!currencies.includes(chosen))chosen=currencies[0];
    const balance=data.accounts.filter(a=>a.currency===chosen).reduce((sum,a)=>sum+a.balanceMinor,0);
    const records=data.expected.filter(r=>r.currency===chosen);
    const expected=records.reduce((sum,r)=>sum+r.amountMinor,0);
    const tax=data.taxes;
    const relevant=!tax || tax.currency===chosen;
    const known=!relevant || tax?.supported===true && Number.isSafeInteger(tax.dueMinor) && typeof tax.dueDate==='string';
    const outflows=known && relevant ? [[tax.dueDate,tax.dueMinor],[tax.priorDueDate,tax.priorOutstandingMinor]]
      .filter(([day,value])=>day>=data.today && day<=data.through && Number.isSafeInteger(value) && value>0)
      .map(([dueDate,value])=>({dueDate,amountMinor:-value})) : [];
    const taxDue=-outflows.reduce((total,row)=>total+row.amountMinor,0);
    const net=balance+expected-taxDue;
    const hero=node(root,'article',undefined,'overview-hero');
    const head=node(hero,'div',undefined,'dashboard-head');
    node(head,'h2','Прогноз остатка');node(head,'small','До '+dateLabel(data.through));
    const middle=node(hero,'div',undefined,'projection');
    const left=node(middle,'div');const val=node(left,'strong',known?money(net):'—','large-value');
    node(val,'small',' '+chosen);
    node(left,'p',known?'После обещанных поступлений и налогов по сроку':'Недостаточно данных для прогноза после налогов');
    if(known){
      const movements=[...records,...outflows];
      chart(node(middle,'div',undefined,'projection-chart'),data.today,data.through,balance,movements,chosen);
    }
    const taxLine=node(hero,'div',undefined,'projection-note');
    const taxLabel=!known?'Сумма налога пока неизвестна':relevant?'Налог ИП к уплате до '+dateLabel(data.through)+' · '+money(taxDue)+' '+chosen:'Налог ИП рассчитывается в '+tax.currency;
    node(taxLine,'span',taxLabel);
    node(taxLine,'small','При исполнении обещаний и без других операций.');
    const totals=node(root,'section',undefined,'summary-metrics');
    for(const [label,value] of [['Баланс счетов',balance],['Обещано к поступлению',expected]]) {
      const cell=node(totals,'div');node(cell,'small',label);
      const n=node(cell,'strong',money(value));node(n,'small',' '+chosen);
    }
    if(currencies.length>1){
      const options=node(root,'div',undefined,'currency-options');
      options.setAttribute('aria-label','Валюта расчёта');
      for(const c of currencies){const b=node(options,'button',c);b.type='button';b.setAttribute('aria-pressed',String(c===chosen));b.onclick=()=>{chosen=c;show(data);root.querySelector('[aria-pressed="true"]').focus()};}
    }
    const panel=node(root,'section',undefined,'ledger-preview'),top=node(panel,'div',undefined,'dashboard-head');
    node(top,'h2','Последние операции');
    const all=node(top,'button','Все операции');all.onclick=()=>document.querySelector('[data-view=transactions]').click();
    for(const tx of data.transactions){
      const row=node(panel,'div',undefined,'ledger-row'),incoming=tx.direction==='incoming';
      const badge=node(row,'span',undefined,'ledger-avatar');badge.setAttribute('aria-hidden','true');
      const arrow=document.createElementNS('http://www.w3.org/2000/svg','svg');arrow.setAttribute('viewBox','0 0 24 24');
      const stroke=document.createElementNS(arrow.namespaceURI,'path');
      stroke.setAttribute('d',incoming?'M18 5 5 18m0-9v9h9':'M5 18 18 5m-9 0h9v9');arrow.append(stroke);badge.append(arrow);
      const info=node(row,'div');node(info,'strong',tx.payeeName);
      node(info,'small',new Date(tx.at).toLocaleDateString('ru-RU',{day:'numeric',month:'short',timeZone:data.zone}));
      node(row,'b',(incoming?'+':'−')+money(tx.amountMinor)+' '+tx.currency,incoming?'credit':'debit');
    }
    if(!data.transactions.length)node(panel,'p','Операций пока нет.');
    renderTaxes(root,tax,post,refresh);
  }
  async function refresh(){
    if(document.body.dataset.page!=='overview')return;
    const own=++version;
    try{const data=await post({action:'getOverview'});if(own===version)show(data);}
    catch(error){
      if(own!==version)return;
      root.replaceChildren();
      const p=node(root,'p','Не удалось загрузить данные банка.');p.setAttribute('role','status');
      node(root,'button','Повторить').onclick=refresh;
    }
  }
  return refresh;
}
