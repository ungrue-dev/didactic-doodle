import {renderCashflow} from './cashflow-chart.js';
import {renderTaxes} from './tax-ui.js';
const number = new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const money = minor => number.format(minor / 100);
const dateLabel = iso => new Date(iso+'T12:00:00Z').toLocaleDateString('ru-RU',{day:'numeric',month:'long',timeZone:'UTC'});

function node(parent,tag,text,className) {
  const element=document.createElement(tag);
  if(text!==undefined)element.textContent=text;
  if(className)element.className=className;
  parent.append(element);
  return element;
}

export function installDashboard(post) {
  const root=document.querySelector('#dashboard');
  let chosen=null,version=0;
  function show(data,review) {
    root.replaceChildren();
    document.querySelector('#business-caption').textContent=data.customer;
    const currencies=[...new Set(data.accounts.map(a=>a.currency))];
    if(!currencies.length){node(root,'p','Открытых счетов нет.');renderTaxes(root,data.taxes,post,refresh);return;}
    if(review?.kind==='cashflow' && currencies.includes(review.currency))chosen=review.currency;
    if(!currencies.includes(chosen))chosen=currencies[0];
    const tax=data.taxes,flow=data.monthlyCashflow;
    const series=flow?.currencies?.find(item=>item.currency===chosen && item.days?.length);
    const balance=series?.currentBalanceMinor??data.accounts.filter(a=>a.currency===chosen).reduce((sum,a)=>sum+a.balanceMinor,0);
    const hero=node(root,'article',undefined,'overview-hero');
    const head=node(hero,'div',undefined,'dashboard-head cashflow-head');
    node(head,'h2','Прогноз остатка');
    if(currencies.length>1){
      const options=node(head,'div',undefined,'currency-options');
      options.setAttribute('role','group');options.setAttribute('aria-label','Валюта расчёта');
      for(const c of currencies){
        const button=node(options,'button',c);button.type='button';
        button.setAttribute('aria-pressed',String(c===chosen));
        button.onclick=()=>{chosen=c;show(data);root.querySelector('.currency-options [aria-pressed="true"]').focus();};
      }
    }
    const totals=node(root,'section',undefined,'summary-metrics');
    const metric=(label,value)=>{
      const cell=node(totals,'div');node(cell,'small',label);
      const n=node(cell,'strong',money(value));node(n,'small',' '+chosen);
    };
    metric('Баланс счетов',balance);
    if(series){
      const schedule=series.days,through=flow.endInclusive;
      const last=schedule.at(-1),net=last.projectedCloseMinor;
      const projection=node(hero,'div',undefined,'cashflow-value');
      const value=node(projection,'strong',Number.isSafeInteger(net)?money(net):'—','large-value');
      node(value,'small',' '+chosen);
      node(projection,'p','Ожидаемый остаток на '+dateLabel(through)+' '+through.slice(0,4));
      const requested=review?.kind==='cashflow';
      const available=requested && series.currency===review.currency && series.days.some(day=>day.date===review.date);
      renderCashflow(hero,series,flow.today,available?review.date:undefined);
      if(requested && !available)node(hero,'p','Выбранная дата или валюта больше не входит в текущий график.').setAttribute('role','status');
      const sum=key=>schedule.reduce((total,row)=>total+(row[key]??0),0);
      metric('Обещано к поступлению',sum('expectedIncomingMinor'));
      const note=node(hero,'div',undefined,'projection-note');
      const due=sum('taxDueMinor');
      const taxText=!series.taxKnown?'Налог пока не учтён в прогнозе':tax && tax.currency!==chosen?'Налог ИП рассчитывается в '+tax.currency:'Налог ИП к уплате до '+dateLabel(through)+' · '+money(due)+' '+chosen;
      node(note,'span',taxText);
      node(note,'small','Ожидаемые оплаты — оценка по истории. Будущие приходы включают открытые обещания клиентов.');
    }else{
      const p=node(hero,'p','Месячный прогноз временно недоступен.');p.setAttribute('role','status');
      node(hero,'button','Повторить загрузку графика').onclick=refresh;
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
  async function refresh(review){
    if(document.body.dataset.page!=='overview')return;
    const own=++version;
    try{const data=await post({action:'getOverview'});if(own===version && document.body.dataset.page==='overview')show(data,review);}
    catch(error){
      if(own!==version)return;
      root.replaceChildren();
      const p=node(root,'p','Не удалось загрузить данные банка.');p.setAttribute('role','status');
      node(root,'button','Повторить').onclick=refresh;
    }
  }
  return refresh;
}
