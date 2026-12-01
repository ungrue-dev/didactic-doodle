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
    path.push('C'+[x0+dx,y0+dx*tangents[i-1],x1-dx,y1-dx*tangents[i],x1,y1].join(' '));
  }
  return path.join(' ');
}

export function renderCashflow(parent,model,today,selectedDate,onDayChange) {
  const {currency,accountName}=model;
  const days=model.days.filter(day=>day.date>=today && Number.isSafeInteger(day.projectedCloseMinor));
  const figure=element(parent,'figure','monthly-cashflow');
  figure.setAttribute('aria-label','Прогноз остатка · '+accountName+' · '+currency);
  const plot=element(figure,'div','cashflow-layout');
  const scale=element(plot,'div','cashflow-scale');
  scale.setAttribute('aria-hidden','true');
  const stage=element(plot,'div','cashflow-stage');
  stage.tabIndex=0;
  stage.setAttribute('role','slider');
  stage.setAttribute('aria-label','День прогноза · '+accountName);
  stage.setAttribute('aria-valuemin',String(Number(days[0].date.slice(-2))));
  stage.setAttribute('aria-valuemax',String(Number(days.at(-1).date.slice(-2))));
  const svg=shape(stage,'svg',{viewBox:'0 0 1000 192',preserveAspectRatio:'none','aria-hidden':'true',class:'cashflow-plot'});
  const x=i=>days.length===1?500:14+972*i/(days.length-1);
  const marks=balanceScale(days.map(d=>d.projectedCloseMinor));
  const y=value=>14+158*(marks[0]-value)/(marks[0]-marks.at(-1));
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

  const points=days.map((day,i)=>[x(i),y(day.projectedCloseMinor)]);
  if(points.length>1){
    shape(svg,'path',{d:balancePath(points),class:'cashflow-forecast',fill:'none','stroke-linecap':'round','vector-effect':'non-scaling-stroke'});
  }
  const cursor=shape(svg,'line',{y1:7,y2:182,class:'cashflow-cursor'});
  const dot=shape(svg,'circle',{r:3,class:'cashflow-point','vector-effect':'non-scaling-stroke'});
  const axis=element(stage,'div','cashflow-dates');
  const end=days.length-1;
  const ticks=Array.from({length:Math.min(5,days.length)},(_,i)=>Math.round(i*end/Math.min(4,end||1)));
  for(const i of ticks){
    const label=element(axis,'span',null,i===0?'Сегодня':String(Number(days[i].date.slice(-2))));
    label.style.left=(x(i)/10)+'%';
    if(!i && end)label.className='at-start';
    if(i===end && end)label.className='at-end';
  }

  const info=element(figure,'div','cashflow-day');
  const header=element(info,'div','cashflow-day-head');
  const title=element(header,'div','cashflow-day-title');
  element(title,'small',null,'Выбранный день');
  const time=element(title,'time');

  const detail=element(info,'dl');
  let selected=-1;
  function show(index,remember=true) {
    index=Math.max(0,Math.min(days.length-1,index));
    if(index===selected)return;
    selected=index;
    const day=days[index];
    if(remember)onDayChange?.(day.date);
    time.dateTime=day.date;time.textContent=dateLabel(day.date);
    detail.replaceChildren();
    for(const [label,value] of [['Поступления',day.expectedIncomingMinor],['Оплаты',day.estimatedOutgoingMinor],['Остаток',day.projectedCloseMinor]]){
      const metric=element(detail,'div');
      element(metric,'dt',null,label);
      element(metric,'dd',null,fmt(value)+' '+currency);
    }
    cursor.setAttribute('x1',x(index));cursor.setAttribute('x2',x(index));
    dot.setAttribute('cx',x(index));dot.setAttribute('cy',y(day.projectedCloseMinor));
    stage.setAttribute('aria-valuenow',String(Number(day.date.slice(-2))));
    stage.setAttribute('aria-valuetext',time.textContent+', прогноз '+fmt(day.projectedCloseMinor)+' '+currency);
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
  const initial=selectedDate?days.findIndex(day=>day.date===selectedDate):0;
  show(Math.max(0,initial),Boolean(selectedDate) && initial>=0);
  return pickDay;
}
