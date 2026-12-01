const ns='http://www.w3.org/2000/svg';
const amount=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const compact=new Intl.NumberFormat('ru-RU',{notation:'compact',maximumFractionDigits:2});
const dayLabel=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',timeZone:'UTC'});
const fmt=minor=>amount.format(minor/100);
const dateLabel=date=>dayLabel.format(new Date(date+'T12:00:00Z'));

function element(parent,tag,cls,text) {
  const item=document.createElement(tag);
  if(cls)item.className=cls;
  if(text!==undefined)item.textContent=text;
  parent.append(item);
  return item;
}

function shape(parent,tag,attributes) {
  const item=document.createElementNS(ns,tag);
  for(const [key,value] of Object.entries(attributes))item.setAttribute(key,value);
  parent.append(item);
  return item;
}

function balanceScale(values) {
  const low=Math.min(...values),high=Math.max(...values);
  const flatPadding=Math.max(100,Math.abs(high)*.03);
  const min=low===high?low-flatPadding:low;
  const max=low===high?high+flatPadding:high;
  const rawStep=(max-min)/3;
  const power=10**Math.floor(Math.log10(rawStep));
  const step=[1,2,2.5,5,10].find(n=>n*power>=rawStep)*power;
  const upper=Math.ceil(max/step),lower=Math.floor(min/step);
  return Array.from({length:upper-lower+1},(_,i)=>(upper-i)*step);
}

// Monotone cubic interpolation through the daily balances. Flat days stay
// flat, and the curve cannot introduce a higher peak or a lower trough.
function balancePath(points) {
  const slopes=points.slice(1).map(([x,y],i)=>{
    const [prevX,prevY]=points[i];
    return x===prevX?0:(y-prevY)/(x-prevX);
  });
  const tangents=points.map((_,i)=>{
    const before=slopes[i-1],after=slopes[i];
    if(i===0)return after;
    if(i===points.length-1)return before;
    return before*after>0?2*before*after/(before+after):0;
  });
  const path=['M'+points[0].join(' ')];
  for(let i=1;i<points.length;i++){
    const [x0,y0]=points[i-1],[x1,y1]=points[i];
    const dx=(x1-x0)/3;
    // Today can have both a posted balance and a different projected close.
    if(dx===0)path.push('L'+x1+' '+y1);
    else path.push('C'+[x0+dx,y0+dx*tangents[i-1],x1-dx,y1-dx*tangents[i],x1,y1].join(' '));
  }
  if(points.length===1)path.push('l0 0');
  return path.join(' ');
}

export function renderCashflow(parent,model,today,selectedDate,onDayChange) {
  const {days,currency,accountName}=model;
  const current=days.findIndex(day=>day.date===today);
  const figure=element(parent,'figure','monthly-cashflow');
  figure.setAttribute('aria-label','Остаток и движение денег за месяц · '+accountName+' · '+currency);
  const legend=element(figure,'figcaption','cashflow-legend');
  for(const [cls,text] of [['fact','Факт'],['forecast','Прогноз'],['credit','Приходы'],['debit','Оплаты']]){
    element(legend,'span','key-'+cls,text);
  }

  const plot=element(figure,'div','cashflow-layout');
  const scale=element(plot,'div','cashflow-scale');
  scale.setAttribute('aria-hidden','true');
  const stage=element(plot,'div','cashflow-stage');
  stage.tabIndex=0;
  stage.setAttribute('role','slider');
  stage.setAttribute('aria-label','День месяца · '+accountName);
  stage.setAttribute('aria-valuemin','1');
  stage.setAttribute('aria-valuemax',String(days.length));
  const svg=shape(stage,'svg',{viewBox:'0 0 1000 192',preserveAspectRatio:'none','aria-hidden':'true',class:'cashflow-plot'});
  const x=i=>14+972*i/Math.max(1,days.length-1);
  const marks=balanceScale(days.flatMap(d=>[d.actualCloseMinor,d.projectedCloseMinor]).filter(Number.isSafeInteger));
  const y=value=>20+100*(marks[0]-value)/(marks[0]-marks.at(-1));
  let captions=marks.map(value=>compact.format(value/100));
  if(new Set(captions).size!==marks.length)captions=marks.map(fmt);
  function scaleLabel(top,text) {
    const label=element(scale,'span',null,text);
    label.style.top=(top/192*100)+'%';
  }
  marks.forEach((v,i)=>{
    const top=y(v);
    scaleLabel(top,captions[i]);
    shape(svg,'line',{x1:0,x2:1000,y1:top,y2:top,class:'cashflow-grid'});
  });

  // Signed daily movements use a separate zero line underneath the balance scale.
  const baseline=161;
  const totals=days.map(day=>({
    incoming:(day.actualIncomingMinor||0)+(day.expectedIncomingMinor||0),
    outgoing:(day.actualOutgoingMinor||0)+(day.estimatedOutgoingMinor||0)
  }));
  const maxFlow=Math.max(0,...totals.flatMap(d=>[d.incoming,d.outgoing]));
  const barHeight=value=>value?Math.max(3,Math.min(25,25*value/(maxFlow||1))):0;
  scaleLabel(baseline,'0');
  shape(svg,'line',{x1:0,x2:1000,y1:baseline,y2:baseline,class:'cashflow-baseline'});
  const barWidth=640/days.length;
  for(const [i,day] of days.entries()){
    const bar=(value,actual,credit)=>{
      const height=barHeight(value);
      if(!height)return;
      const base={x:x(i)-barWidth/2,width:barWidth,class:credit?'cashflow-credit':'cashflow-debit'};
      shape(svg,'rect',{...base,y:credit?baseline-height:baseline,height,opacity:.76});
      if(actual>0){
        const part=height*actual/value;
        shape(svg,'rect',{...base,y:credit?baseline-part:baseline,height:part});
      }
    };
    bar(totals[i].incoming,day.actualIncomingMinor,true);
    bar(totals[i].outgoing,day.actualOutgoingMinor,false);
  }

  function line(points,cls) {
    if(!points.length)return;
    const path=balancePath(points.map(([i,value])=>[x(i),y(value)]));
    shape(svg,'path',{d:path,class:cls,fill:'none','stroke-linecap':'round','stroke-linejoin':'round','vector-effect':'non-scaling-stroke'});
  }
  const actual=[],forecast=[];
  days.forEach((day,i)=>{
    if(Number.isSafeInteger(day.actualCloseMinor))actual.push([i,day.actualCloseMinor]);
    if(Number.isSafeInteger(day.projectedCloseMinor))forecast.push([i,day.projectedCloseMinor]);
  });
  const last=actual.at(-1),first=forecast[0];
  if(last && first && last[0]===first[0] && last[1]!==first[1])forecast.unshift(last);
  line(forecast,'cashflow-forecast');
  line(actual,'cashflow-actual');
  if(current>=0){
    shape(svg,'line',{x1:x(current),x2:x(current),y1:9,y2:188,class:'cashflow-today'});
    const marker=element(stage,'span','cashflow-today-label','Сегодня');
    marker.style.left=(x(current)/10)+'%';
    marker.classList.toggle('at-start',current<3);
    marker.classList.toggle('at-end',current>days.length-4);
  }
  const cursor=shape(svg,'line',{y1:15,y2:188,class:'cashflow-cursor'});
  const axis=element(stage,'div','cashflow-dates');
  for(const i of [0,7,14,21,days.length-1]){
    const label=element(axis,'span',null,String(Number(days[i].date.slice(-2))));
    label.style.left=(x(i)/10)+'%';
  }

  const info=element(figure,'div','cashflow-day');
  const header=element(info,'div','cashflow-day-head');
  const title=element(header,'div','cashflow-day-title');
  element(title,'small',null,'Выбранный день');
  const time=element(title,'time');
  element(header,'span',null,currency);
  const detail=element(info,'dl');
  let selected=-1;
  function show(index,remember=true) {
    index=Math.max(0,Math.min(days.length-1,index));
    if(index===selected)return;
    selected=index;
    const day=days[index];
    if(remember)onDayChange?.(day.date);
    const fact=Number.isSafeInteger(day.actualCloseMinor),projected=Number.isSafeInteger(day.projectedCloseMinor);
    time.dateTime=day.date;time.textContent=dateLabel(day.date);
    const columns=Number(fact)+Number(projected);
    detail.dataset.columns=String(columns);
    detail.replaceChildren();
    function row(name,values,heading=false){
      const group=element(detail,'div',heading?'cashflow-table-head':null);
      element(group,'dt',null,name);
      for(const value of values)element(group,'dd',null,value);
    }
    const pair=(a,b)=>[...(fact?[a]:[]),...(projected?[b]:[])];
    const value=n=>Number.isSafeInteger(n)?fmt(n):'—';
    row('За день',pair('Факт','Прогноз'),true);
    row('Поступления',pair(value(day.actualIncomingMinor),value(day.expectedIncomingMinor)));
    row('Оплаты',pair(value(day.actualOutgoingMinor),value(day.estimatedOutgoingMinor)));
    row('Остаток',pair(value(day.actualCloseMinor),value(day.projectedCloseMinor)));
    cursor.setAttribute('x1',x(index));cursor.setAttribute('x2',x(index));
    cursor.classList.toggle('same-day',current===index);
    const summary=[time.textContent];
    if(fact)summary.push('факт '+fmt(day.actualCloseMinor)+' '+currency);
    if(projected)summary.push('прогноз '+fmt(day.projectedCloseMinor)+' '+currency);
    stage.setAttribute('aria-valuenow',String(index+1));
    stage.setAttribute('aria-valuetext',summary.join(', '));
  }
  function pickDay(clientX) {
    const rect=svg.getBoundingClientRect();
    const plotX=1000*(clientX-rect.left)/rect.width;
    show(Math.round((plotX-14)/972*(days.length-1)));
  }
  // The account carousel distinguishes touch taps, swipes and page scrolling.
  function mouse(event){if(event.pointerType==='mouse')pickDay(event.clientX);}
  stage.addEventListener('pointermove',mouse);
  stage.addEventListener('pointerdown',mouse);
  stage.addEventListener('keydown',event=>{
    const next={ArrowLeft:selected-1,ArrowRight:selected+1,ArrowDown:selected-1,ArrowUp:selected+1,Home:0,End:days.length-1};
    if(Object.hasOwn(next,event.key)){
      event.preventDefault();show(next[event.key]);
    }
  });
  const initial=selectedDate?days.findIndex(day=>day.date===selectedDate):current;
  show(initial<0?Math.max(0,current):initial,Boolean(selectedDate) && initial>=0);
  return pickDay;
}
