import {taxSnapshot,cashFlowTax} from './taxes.mjs';
import {randomUUID} from 'node:crypto';
const formatter=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk',year:'numeric',month:'2-digit',day:'2-digit'});
const day=86400000;
const dateOf=ms=>new Date(ms).toISOString().slice(0,10);
const epoch=date=>Date.parse(date+'T00:00:00Z');
function requireValue(ok,status,code){if(!ok)throw Object.assign(new Error(code),{status})}
export function dueDate(input,now){
  if(typeof input!=='string')return null;
  const value=input.trim().toLowerCase(),today=epoch(formatter.format(now));
  const fixed=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const ru=/^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
  if(fixed||ru){
    const iso=fixed?value:ru[3]+'-'+ru[2]+'-'+ru[1];
    return Number.isFinite(epoch(iso)) && dateOf(epoch(iso))===iso?iso:null;
  }
  const special={сегодня:0,завтра:1,послезавтра:2,'через неделю':7,'через две недели':14,'через 2 недели':14};
  if(Object.hasOwn(special,value))return dateOf(today+special[value]*day);
  const m=/^через (\d{1,3}) (день|дня|дней|неделю|недели|недель)$/.exec(value);
  return m?dateOf(today+Number(m[1])*(m[2].startsWith('нед')?7:1)*day):null;
}
export function promiseSnapshot(state,now){
  const today=formatter.format(now),mid=epoch(today),d=new Date(mid);
  const monday=mid-((d.getUTCDay()+6)%7)*day;
  const records=Object.values(state.promises||{}).map(row=>({id:row.id,payer:row.payer,dueDate:row.dueDate,amountMinor:row.amountMinor,currency:row.currency,version:row.version,transactionId:row.transactionId,status:row.status==='open'&&row.dueDate<today?'overdue':row.status})).sort((a,b)=>a.dueDate.localeCompare(b.dueDate));
  const tax=taxSnapshot(state,now);
  const periods=[['week',dateOf(monday),dateOf(monday+7*day)],['month',today.slice(0,7)+'-01',dateOf(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1))]].map(([kind,start,end])=>{
    const currencies=['BYN','USD'].map(currency=>{
      const inside=date=>date>=start&&date<end;
      const actualMinor=state.tx.filter(t=>t.direction==='incoming'&&t.currency===currency&&inside(formatter.format(new Date(t.at)))).reduce((sum,t)=>sum+t.amountMinor,0);
      const promisedMinor=records.filter(r=>r.status==='open'&&r.currency===currency&&inside(r.dueDate)).reduce((sum,r)=>sum+r.amountMinor,0);
      const totalMinor=actualMinor+promisedMinor, taxDueMinor=cashFlowTax(tax,currency,start,end);
      return {currency,actualMinor,promisedMinor,totalMinor,taxDueMinor,netMinor:taxDueMinor===null?null:totalMinor-taxDueMinor};
    });
    return {kind,start,endInclusive:dateOf(epoch(end)-day),currencies};
  });
  const linked=new Set(records.map(r=>r.transactionId));
  const incoming=state.tx.filter(t=>t.direction==='incoming'&&!linked.has(t.id)).map(({id,at,currency,amountMinor})=>({id,at,currency,amountMinor}));
  return {today,zone:'Europe/Minsk',records,periods,incoming};
}
export function promiseRoute(state,method,id,action,b,now){
  const rows=state.promises??={};
  if(method==='GET'&&!id&&!action)return {status:200,result:promiseSnapshot(state,now)};
  requireValue(method==='POST',405,'promise_method');
  const fields=(...names)=>Object.keys(b).length===names.length&&names.every(n=>Object.hasOwn(b,n));
  requireValue(!id&&!action||Object.hasOwn(rows,id),404,'promise_missing');
  const old=rows[id];
  if(old)requireValue(old.status==='open'&&old.version===b.version,409,'promise_changed');
  if(action==='match'){
    requireValue(fields('version','transactionId'),400,'promise_fields');
    const tx=state.tx.find(t=>t.id===b.transactionId&&t.direction==='incoming'&&t.currency===old.currency&&t.amountMinor===old.amountMinor);
    requireValue(tx&&!Object.values(rows).some(r=>r.transactionId===tx.id),409,'promise_changed');
    old.transactionId=tx.id;old.status='matched';old.version++;
  }else if(action==='cancel'){
    requireValue(fields('version'),400,'promise_fields');old.status='cancelled';old.version++;
  }else{
    requireValue(id?action==='edit'&&fields('version','payer','amountMinor','currency','date'):fields('requestId','payer','amountMinor','currency','date'),400,'promise_fields');
    const date=dueDate(b.date,now);
    requireValue(date && typeof b.payer==='string'&&b.payer.trim()===b.payer&&b.payer.length>=1&&b.payer.length<=80&&!/[\u0000-\u001f]/u.test(b.payer)&&
      Number.isSafeInteger(b.amountMinor)&&b.amountMinor>0&&b.amountMinor<=1e9&&['BYN','USD'].includes(b.currency),400,'promise_fields');
    const terms={payer:b.payer,amountMinor:b.amountMinor,currency:b.currency,dueDate:date};
    if(old){Object.assign(old,terms);old.version++}
    else{
      requireValue(typeof b.requestId==='string'&&/^[a-f\d-]{36}$/i.test(b.requestId),400,'promise_fields');
      const previous=Object.values(rows).find(r=>r.requestId===b.requestId);
      const intent=JSON.stringify([b.payer,b.amountMinor,b.currency,b.date]);
      if(previous){requireValue(previous.intent===intent,409,'promise_changed');return {status:200,result:{id:previous.id}}}
      requireValue(Object.keys(rows).length<100,409,'promise_limit');
      const row={...terms,id:randomUUID(),status:'open',version:1,requestId:b.requestId,intent};rows[row.id]=row;
      return {status:201,result:{id:row.id}};
    }
  }
  return {status:200,result:{id}};
}
