import {renderCashflow} from './cashflow-chart.js';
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
      (day.date<flow.today || forecast.every(Number.isSafeInteger));
  });
  return complete?series:null;
}

function accountCarousel(group,accounts,rememberAccount,dayPickers) {
  group.setAttribute('aria-roledescription','карусель');
  const controls=node(group,'div',undefined,'account-carousel-controls');
  node(controls,'h2','Прогноз по счетам');
  const position=node(controls,'span',undefined,'account-carousel-count');
  const status=node(controls,'span',undefined,'carousel-announcement');
  status.setAttribute('role','status');
  function arrow(label,key){
    const button=node(controls,'button');button.type='button';button.dataset[key]='';
    button.setAttribute('aria-label',label);
    button.setAttribute('aria-controls','account-carousel-viewport');
    return button;
  }
  const prev=arrow('Предыдущий счёт','accountPrev'),next=arrow('Следующий счёт','accountNext');
  if(accounts.length===1){prev.hidden=next.hidden=position.hidden=true;}
  const viewport=node(group,'div',undefined,'account-carousel-viewport');viewport.id='account-carousel-viewport';
  const track=node(viewport,'div',undefined,'account-carousel-track');
  let active=-1;

  function positionTrack(offset=0, animate=true){
    track.classList.toggle('settling',animate);
    const position=Math.max(0,Math.min(accounts.length-1,active-offset/(viewport.clientWidth||1)));
    track.style.transform='translateX('+(-100*position)+'%)';
  }
  function show(index){
    if(index<0 || index>=accounts.length || active===index)return;
    const previous=active,old=track.children[previous],current=track.children[index];
    const restoreFocus=old?.contains(document.activeElement);
    active=index;
    for(const card of track.children)card.inert=card!==current;
    positionTrack(0,previous!==-1);
    prev.setAttribute('aria-disabled',String(index===0));next.setAttribute('aria-disabled',String(index===accounts.length-1));
    position.textContent=(index+1)+' из '+accounts.length;
    status.textContent=accounts[index].name+' · '+accounts[index].currency+' · '+position.textContent;
    rememberAccount(accounts[index].id);
    if(restoreFocus)(current.querySelector('[role=slider],button') || current).focus({preventScroll:true});
  }
  prev.onclick=()=>show(active-1);next.onclick=()=>show(active+1);
  controls.onkeydown=event=>{
    const target={ArrowLeft:active-1,ArrowRight:active+1,Home:0,End:accounts.length-1};
    if(Object.hasOwn(target,event.key)){event.preventDefault();show(target[event.key]);}
  };
  // Horizontal wheel deltas are how macOS browsers deliver two-finger scrolling.
  // Keep the momentum tail of a single gesture on the same account.
  let wheelDistance=0,wheelCommitted=false,wheelTimer;
  function endWheel(){
    clearTimeout(wheelTimer);
    wheelDistance=0;
    wheelCommitted=false;
    positionTrack();
  }
  viewport.addEventListener('wheel',event=>{
    if(accounts.length<2 || event.ctrlKey || event.metaKey || gesture ||
       Math.abs(event.deltaX)<=Math.abs(event.deltaY)*1.2)return;
    const unit=event.deltaMode===1?16:event.deltaMode===2?viewport.clientWidth:1;
    if(event.cancelable)event.preventDefault();
    clearTimeout(wheelTimer);
    wheelTimer=setTimeout(endWheel,180);
    if(wheelCommitted)return;
    wheelDistance+=event.deltaX*unit;
    positionTrack(-wheelDistance,false);
    if(Math.abs(wheelDistance)>=48){
      wheelCommitted=true;
      show(active+Math.sign(wheelDistance));
    }
  },{passive:false});

  let gesture;
  function reset(){
    if(gesture)positionTrack();
    gesture=null;
    document.removeEventListener('pointerdown',additionalPointer,true);
  }
  function additionalPointer(event){if(event.pointerType!=='mouse' && !event.isPrimary)reset();}
  viewport.addEventListener('pointerdown',event=>{
    if(event.pointerType==='mouse' || !event.isPrimary || event.target.closest('button,a'))return;
    endWheel();
    gesture={id:event.pointerId,x:event.clientX,y:event.clientY,stage:event.target.closest('.cashflow-stage'),moved:false};
    document.addEventListener('pointerdown',additionalPointer,true);
  });
  viewport.addEventListener('pointermove',event=>{
    if(gesture?.id!==event.pointerId)return;
    const dx=event.clientX-gesture.x,dy=event.clientY-gesture.y;
    if(Math.hypot(dx,dy)>10)gesture.moved=true;
    if(gesture.moved)positionTrack(Math.abs(dx)>Math.abs(dy)*1.4?dx:0,false);
  });
  viewport.addEventListener('pointercancel',reset);
  viewport.addEventListener('pointerup',event=>{
    if(gesture?.id!==event.pointerId)return;
    const {x,y,stage,moved}=gesture;
    const dx=event.clientX-x,dy=event.clientY-y;
    reset();
    if(Math.abs(dx)>=42 && Math.abs(dx)>Math.abs(dy)*1.4)show(active+(dx<0?1:-1));
    else if(stage && !moved && Math.hypot(dx,dy)<=10)dayPickers.get(track.children[active])?.(event.clientX);
  });
  return {track,show};
}

export function installDashboard(post) {
  const root=document.querySelector('#dashboard');
  let version=0,activeAccount;
  const selectedDays=new Map();
  function show(data,review) {
    root.replaceChildren();
    document.querySelector('#business-caption').textContent=data.customer;
    const accounts=data.accounts.filter(a=>!a.status || a.status==='open');
    if(!accounts.length){node(root,'p','Открытых счетов нет.');return;}
    const flow=data.monthlyCashflow;
    const group=node(root,'section',undefined,'account-forecasts');
    group.setAttribute('aria-label','Месячный прогноз по счетам');
    const dayPickers=new Map();
    const carousel=accountCarousel(group,accounts,id=>{activeAccount=id},dayPickers);
    const chartRequest=review?.kind==='cashflow';
    let selectedChart=null;
    for(const account of accounts){
      const series=accountSeries(flow,account);
      const hero=node(carousel.track,'article',undefined,'account-forecast');
      hero.dataset.accountId=account.id;hero.inert=true;
      hero.setAttribute('aria-roledescription','слайд');
      const balancePanel=node(hero,'div',undefined,'account-balance-panel');
      const head=node(balancePanel,'div',undefined,'dashboard-head cashflow-head');
      const name=node(head,'h2',account.name);name.id='forecast-'+account.id;
      hero.setAttribute('aria-labelledby',name.id);
      node(head,'small',account.currency,'account-currency');
      const current=node(balancePanel,'div',undefined,'account-current');
      node(current,'span','Сейчас на счёте');
      const balance=account.balanceMinor??series?.currentBalanceMinor;
      const amount=node(current,'strong',Number.isSafeInteger(balance)?money(balance):'—','amount');
      if(Number.isSafeInteger(balance))node(amount,'small',' '+account.currency);
      const projectionPanel=node(hero,'div',undefined,'account-projection-panel');
      const projection=node(projectionPanel,'div',undefined,'cashflow-value');
      const through=flow?.endInclusive;
      node(projection,'p',series?'Прогноз на '+dateLabel(through):'Прогноз на конец месяца');
      const net=series?.days.at(-1)?.projectedCloseMinor;
      const final=node(projection,'strong',Number.isSafeInteger(net)?money(net):'—','large-value');
      if(Number.isSafeInteger(net))node(final,'small',' '+account.currency);
      if(!series){
        const note=node(projectionPanel,'p','Прогноз по этому счёту временно недоступен.','account-unavailable');
        note.setAttribute('role','status');
        node(projectionPanel,'button','Обновить прогноз').onclick=refresh;
        continue;
      }
      const requested=chartRequest && account.id===review.accountId &&
        (!review.currency || account.currency===review.currency) && series.days.some(day=>day.date===review.date);
      const date=requested?review.date:selectedDays.get(account.id);
      const pickDay=renderCashflow(projectionPanel,{...series,accountName:account.name},flow.today,date,day=>selectedDays.set(account.id,day));
      dayPickers.set(hero,pickDay);
      if(requested)selectedChart=hero;
    }
    const selectedId=selectedChart?.dataset.accountId || activeAccount;
    carousel.show(Math.max(0,accounts.findIndex(account=>account.id===selectedId)));
    if(chartRequest && !selectedChart){
      const note=node(root,'p',review.accountId?'Запрошенный график или дата больше недоступны.':'Для перехода на график укажите счёт в чате.','forecast-status');
      note.setAttribute('role','status');note.tabIndex=-1;note.focus();
    }
    const unassigned=flow?.unassigned?.filter(row=>Number.isSafeInteger(row.expectedIncomingMinor) && row.expectedIncomingMinor>0)||[];
    if(unassigned.length){
      const box=node(root,'section',undefined,'unassigned-promises');
      node(box,'h2','План-поступления без счёта');
      const values=node(box,'div',undefined,'unassigned-values');
      for(const row of unassigned){
        const amount=node(values,'strong',money(row.expectedIncomingMinor)+' '+row.currency,'unassigned-amount');
        amount.dataset.currency=row.currency;
      }
      node(box,'p','До конца месяца. Выберите счёт в разделе «План-поступления», чтобы включить эти поступления в его прогноз.');
      const dates=unassigned.flatMap(row=>(row.days||[]).map(day=>({...day,currency:row.currency}))).sort((a,b)=>a.date.localeCompare(b.date));
      if(dates.length){
        const details=node(box,'details');node(details,'summary','По датам');
        const list=node(details,'ul');
        for(const day of dates)node(list,'li',dateLabel(day.date)+' · '+money(day.expectedIncomingMinor)+' '+day.currency);
      }
      node(box,'button','Открыть план-поступления').onclick=()=>document.querySelector('[data-view=promises]').click();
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
