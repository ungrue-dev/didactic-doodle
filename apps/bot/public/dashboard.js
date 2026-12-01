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

// A currency total cannot substitute for a missing series, even when two accounts share it.
function accountSeries(flow,account) {
  const series=flow?.accounts?.find(row=>row.accountId===account.id && row.currency===account.currency);
  const end=flow?.endInclusive;
  if(!series || typeof end!=='string' || typeof flow.today!=='string' || !Array.isArray(series.days))return null;
  const count=Number(end.slice(8));
  if(count<28 || count>31 || series.days.length!==count)return null;
  const complete=series.days.every((day,i)=>{
    if(day?.date!==end.slice(0,8)+String(i+1).padStart(2,'0'))return false;
    const fact=[day.actualIncomingMinor,day.actualOutgoingMinor,day.actualCloseMinor];
    const forecast=[day.expectedIncomingMinor,day.estimatedOutgoingMinor,day.projectedCloseMinor];
    return (day.date>flow.today || fact.every(Number.isSafeInteger)) &&
      (day.date<flow.today || forecast.every(Number.isSafeInteger) && (!series.taxKnown || Number.isSafeInteger(day.taxDueMinor)));
  });
  return complete?series:null;
}

export function installDashboard(post) {
  const root=document.querySelector('#dashboard');
  let version=0;
  function show(data,review) {
    root.replaceChildren();
    document.querySelector('#business-caption').textContent=data.customer;
    const accounts=data.accounts.filter(a=>!a.status || a.status==='open');
    if(!accounts.length){node(root,'p','Открытых счетов нет.');renderTaxes(root,data.taxes,post,refresh);return;}
    const tax=data.taxes,flow=data.monthlyCashflow;
    const group=node(root,'section',undefined,'account-forecasts');
    group.setAttribute('aria-label','Месячный прогноз по счетам');
    const chartRequest=review?.kind==='cashflow';
    let selectedChart=null;
    for(const account of accounts){
      const series=accountSeries(flow,account);
      const hero=node(group,'article',undefined,'overview-hero account-forecast');
      hero.dataset.accountId=account.id;
      const head=node(hero,'div',undefined,'dashboard-head cashflow-head');
      const name=node(head,'h2',account.name);name.id='forecast-'+account.id;
      hero.setAttribute('aria-labelledby',name.id);
      node(head,'small',account.currency,'account-currency');
      const numbers=node(hero,'div',undefined,'account-balances');
      const projection=node(numbers,'div',undefined,'cashflow-value');
      const through=flow?.endInclusive;
      node(projection,'p',series?'Прогноз на '+dateLabel(through):'Прогноз на конец месяца');
      const net=series?.days.at(-1)?.projectedCloseMinor;
      const final=node(projection,'strong',Number.isSafeInteger(net)?money(net):'—','large-value');
      node(final,'small',' '+account.currency);
      const current=node(numbers,'div',undefined,'account-current');node(current,'span','Сейчас на счёте');
      const balance=series?.currentBalanceMinor??account.balanceMinor;
      node(current,'strong',Number.isSafeInteger(balance)?money(balance)+' '+account.currency:'—','amount');
      if(!series){
        const note=node(hero,'p','Прогноз по этому счёту временно недоступен.','account-unavailable');
        note.setAttribute('role','status');
        node(hero,'button','Обновить прогноз').onclick=refresh;
        continue;
      }
      const requested=chartRequest && account.id===review.accountId &&
        (!review.currency || account.currency===review.currency) && series.days.some(day=>day.date===review.date);
      renderCashflow(hero,{...series,accountName:account.name},flow.today,requested?review.date:undefined);
      if(requested)selectedChart=hero;
      const note=node(hero,'div',undefined,'projection-note');
      const due=series.days.reduce((total,row)=>total+(row.taxDueMinor??0),0);
      if(!series.taxKnown)node(note,'span','Налог пока не учтён в прогнозе.');
      else if(account.id===flow.taxAccountId || due>0)node(note,'span','Налог ИП к уплате до '+dateLabel(through)+' · '+money(due)+' '+account.currency);
      else node(note,'span',flow.taxAccountId?'Налог ИП учитывается на другом счёте.':'Налог ИП не назначен этому счёту.');
    }
    node(root,'p','Ожидаемые оплаты — оценка по истории каждого счёта. В прогноз входят обещанные поступления с назначенным счётом.','forecast-basis');
    if(chartRequest && !selectedChart){
      const note=node(root,'p',review.accountId?'Запрошенный график или дата больше недоступны.':'Для перехода на график укажите счёт в чате.','forecast-status');
      note.setAttribute('role','status');note.tabIndex=-1;note.focus();
    }
    const unassigned=flow?.unassigned?.filter(row=>Number.isSafeInteger(row.expectedIncomingMinor) && row.expectedIncomingMinor>0)||[];
    if(unassigned.length){
      const box=node(group,'section',undefined,'unassigned-promises');
      node(box,'h2','Обещания без счёта');
      const values=node(box,'div',undefined,'unassigned-values');
      for(const row of unassigned){
        const amount=node(values,'strong',money(row.expectedIncomingMinor)+' '+row.currency,'unassigned-amount');
        amount.dataset.currency=row.currency;
      }
      node(box,'p','До конца месяца. Выберите счёт в разделе «Обещания», чтобы включить эти поступления в его прогноз.');
      const dates=unassigned.flatMap(row=>(row.days||[]).map(day=>({...day,currency:row.currency}))).sort((a,b)=>a.date.localeCompare(b.date));
      if(dates.length){
        const details=node(box,'details');node(details,'summary','По датам');
        const list=node(details,'ul');
        for(const day of dates)node(list,'li',dateLabel(day.date)+' · '+money(day.expectedIncomingMinor)+' '+day.currency);
      }
      node(box,'button','Открыть обещания').onclick=()=>document.querySelector('[data-view=promises]').click();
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
    if(selectedChart){
      selectedChart.querySelector('[role=slider]').focus({preventScroll:true});
      selectedChart.scrollIntoView({block:'start'});
    }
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
