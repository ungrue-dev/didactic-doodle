import {counterpartyKey,payerIdentity,resolvePayer} from './counterparties.mjs';
import {accountCatalog, resolvePromiseAccount} from './forecast-accounts.mjs';
import {randomUUID} from 'node:crypto';
const formatter=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk',year:'numeric',month:'2-digit',day:'2-digit'});
const day=86400000;
const months='января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
function validIsoDate(iso){
  const time=epoch(iso);
  return Number.isFinite(time) && dateOf(time)===iso?iso:null;
}
const dateOf=ms=>new Date(ms).toISOString().slice(0,10);
const epoch=date=>Date.parse(date+'T00:00:00Z');
function requireValue(ok,status,code){if(!ok)throw Object.assign(new Error(code),{status})}
export function dueDate(input,now){
  if(typeof input!=='string')return null;
  const value=input.trim().toLowerCase(),localDate=formatter.format(now),today=epoch(localDate);
  const fixed=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const ru=/^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
  if(fixed||ru)return validIsoDate(fixed?value:ru[3]+'-'+ru[2]+'-'+ru[1]);
  const named=/^(\d{1,2})\s+([а-я]+)(?:\s+(\d{4})(?:\s+(?:года|г\.?))?)?$/u.exec(value);
  if(named){
    const month=months.indexOf(named[2])+1;
    if(!month)return null;
    const monthDay=String(month).padStart(2,'0')+'-'+named[1].padStart(2,'0');
    // Without a year, choose the next occurrence in the Minsk business calendar.
    const year=named[3] || Number(localDate.slice(0,4))+(monthDay<localDate.slice(5)?1:0);
    return validIsoDate(year+'-'+monthDay);
  }
  const special={сегодня:0,завтра:1,послезавтра:2,'через неделю':7,'через две недели':14,'через 2 недели':14};
  if(Object.hasOwn(special,value))return dateOf(today+special[value]*day);
  const m=/^через (\d{1,3}) (день|дня|дней|неделю|недели|недель)$/.exec(value);
  return m?dateOf(today+Number(m[1])*(m[2].startsWith('нед')?7:1)*day):null;
}
// A payer can be new. Suggest only people this session knows from a posted
// incoming payment or a recorded promise, without disclosing their transactions.
export function knownPromisePayers(state,now){
  const payees=new Map(state.payees.map(row=>[row.id,row.name]));
  const names=new Map(),numbers=new Set();
  function add(raw,unp){
    if(typeof raw!=='string')return;
    const name=raw.trim();
    if(!name || name.length>80 || /[\p{Cc}]/u.test(name))return;
    const identity=payerIdentity(name)??{name};
    if(/^(?:\d{9}|[A-Z]{2}\d{7})$/u.test(unp??''))identity.unp=unp;
    const key=counterpartyKey(identity.name);
    if(names.has(key) || (identity.unp && numbers.has(identity.unp)))return;
    names.set(key,identity);
    if(identity.unp)numbers.add(identity.unp);
  }
  for(const row of state.counterparties||[])add(row.name,row.unp);
  for(const tx of state.tx){
    if(tx.direction==='incoming' && (!tx.status || tx.status==='posted') && Date.parse(tx.at)<=Number(now))add(payees.get(tx.payeeId));
  }
  for(const promise of Object.values(state.promises||{}))add(promise.payer);
  return {payers:[...names.values()].sort((a,b)=>a.name.localeCompare(b.name,'ru'))};
}
export function promiseSnapshot(state,now,accounts=accountCatalog){
  const today=formatter.format(now),mid=epoch(today),d=new Date(mid);
  const monday=mid-((d.getUTCDay()+6)%7)*day;
  const open=accounts.filter(account=>account.status==='open');
  const posted=state.tx.filter(t=>t.direction==='incoming' && (!t.status || t.status==='posted') && Date.parse(t.at)<=Number(now));
  const receivedToday=Object.fromEntries(open.map(account=>[account.id,0]));
  for(const tx of posted){
    if(Object.hasOwn(receivedToday,tx.accountId) && formatter.format(new Date(tx.at))===today)receivedToday[tx.accountId]+=tx.amountMinor;
  }
  const bankCredits=new Map(posted.map(tx=>[tx.id,tx]));
  const records=Object.values(state.promises||{}).map(row=>({id:row.id,payer:row.payer,dueDate:row.dueDate,amountMinor:row.amountMinor,
    currency:row.currency,accountId:bankCredits.get(row.transactionId)?.accountId ?? resolvePromiseAccount(row,open),
    version:row.version,transactionId:row.transactionId,status:row.status==='open'&&row.dueDate<today?'overdue':row.status})).sort((a,b)=>a.dueDate.localeCompare(b.dueDate));
  const currencyCodes=[...new Set(open.map(account=>account.currency))];
  const periods=[['week',dateOf(monday),dateOf(monday+7*day)],['month',today.slice(0,7)+'-01',dateOf(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1))]].map(([kind,start,end])=>{
    const inside=date=>date>=start && date<end;
    const actual=posted.filter(tx=>inside(formatter.format(new Date(tx.at))));
    const expected=records.filter(row=>row.status==='open' && !row.transactionId && inside(row.dueDate));
    const sum=rows=>rows.reduce((total,row)=>total+row.amountMinor,0);
    function totals(currency,accountId){
      const includes=row=>row.currency===currency && (accountId===undefined || row.accountId===accountId);
      const actualMinor=sum(actual.filter(includes)), promisedMinor=sum(expected.filter(includes));
      const totalMinor=actualMinor+promisedMinor;
      return {currency,actualMinor,promisedMinor,totalMinor};
    }
    const accountLines=open.map(account=>({accountId:account.id,accountName:account.name??account.id,...totals(account.currency,account.id)}));
    const unassigned=new Map();
    for(const row of expected) if(row.accountId===null) unassigned.set(row.currency,(unassigned.get(row.currency)??0)+row.amountMinor);
    return {kind,start,endInclusive:dateOf(epoch(end)-day),accounts:accountLines,
      unassigned:[...unassigned].map(([currency,promisedMinor])=>({currency,promisedMinor})),currencies:currencyCodes.map(currency=>totals(currency))};
  });
  const linked=new Set(records.map(r=>r.transactionId));
  const incoming=posted.filter(t=>t.accountId && !linked.has(t.id)).map(({id,at,accountId,currency,amountMinor})=>({id,at,accountId:accountId??null,currency,amountMinor}));
  return {today,zone:'Europe/Minsk',records,periods,incoming,receivedToday};
}
export function promiseRoute(state,method,id,action,b,now,accounts=accountCatalog){
  const rows=state.promises??={};
  if(method==='GET'&&!id&&!action)return {status:200,result:promiseSnapshot(state,now,accounts)};
  requireValue(method==='POST',405,'promise_method');
  const fields=(...names)=>Object.keys(b).length===names.length&&names.every(n=>Object.hasOwn(b,n));
  requireValue(!id&&!action||Object.hasOwn(rows,id),404,'promise_missing');
  const old=rows[id];
  if(old)requireValue(old.status==='open'&&old.version===b.version,409,'promise_changed');
  if(action==='match'){
    const hasAccount=Object.hasOwn(b,'accountId');
    requireValue(fields('version','transactionId',...(hasAccount?['accountId']:[])),400,'promise_fields');
    if(hasAccount && b.accountId!==null)requireValue(accounts.some(a=>a.id===b.accountId && a.currency===old.currency && a.status==='open'),400,'invalid_promise_account');
    const tx=state.tx.find(t=>t.id===b.transactionId && t.direction==='incoming' && (!t.status || t.status==='posted') &&
      Date.parse(t.at)<=Number(now) && t.currency===old.currency && t.amountMinor===old.amountMinor);
    requireValue(tx && resolvePromiseAccount(old,accounts)===tx.accountId && (!b.accountId || b.accountId===tx.accountId) && !Object.values(rows).some(r=>r.transactionId===tx.id),409,'promise_changed');
    old.transactionId=tx.id;old.accountId=tx.accountId;old.status='matched';old.version++;
  }else if(action==='cancel'){
    requireValue(fields('version'),400,'promise_fields');old.status='cancelled';old.version++;
  }else{
    const hasAccount=Object.hasOwn(b,'accountId');
    const required=[id?'version':'requestId','payer','amountMinor','currency','date'];
    requireValue((!id || action==='edit') && fields(...required,...(hasAccount?['accountId']:[])),400,'promise_fields');
    const priorAccount=old?.currency===b.currency?old?.accountId:undefined;
    const accountId=resolvePromiseAccount({currency:b.currency,accountId:hasAccount?b.accountId:priorAccount},accounts);
    requireValue(accountId,400,'invalid_promise_account');
    const date=dueDate(b.date,now);
    requireValue(date && typeof b.payer==='string'&&b.payer.trim()===b.payer&&b.payer.length>=1&&b.payer.length<=80&&!/[\u0000-\u001f]/u.test(b.payer)&&
      Number.isSafeInteger(b.amountMinor)&&b.amountMinor>0&&b.amountMinor<=1e9&&['BYN','USD'].includes(b.currency),400,'promise_fields');
    const identity=payerIdentity(b.payer);
    requireValue(identity || old?.payer===b.payer,400,'invalid_payer_name');
    const payer=identity?resolvePayer(state,identity).name:b.payer;
    const terms={payer,amountMinor:b.amountMinor,currency:b.currency,dueDate:date,accountId};
    if(old){Object.assign(old,terms);old.version++}
    else{
      requireValue(typeof b.requestId==='string'&&/^[a-f\d-]{36}$/i.test(b.requestId),400,'promise_fields');
      const previous=Object.values(rows).find(r=>r.requestId===b.requestId);
      const intent=JSON.stringify([b.payer,b.amountMinor,b.currency,b.date,...(hasAccount?[b.accountId]:[])]);
      if(previous){requireValue(previous.intent===intent,409,'promise_changed');return {status:200,result:{id:previous.id}}}
      requireValue(Object.keys(rows).length<100,409,'promise_limit');
      const row={...terms,id:randomUUID(),status:'open',version:1,requestId:b.requestId,intent};rows[row.id]=row;
      return {status:201,result:{id:row.id}};
    }
  }
  return {status:200,result:{id}};
}
