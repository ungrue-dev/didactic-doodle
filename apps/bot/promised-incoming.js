const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const actions=['listPromises','listPromisePayers','addPromise','editPromise','cancelPromise','matchPromise'];
export const promiseAction=name=>actions.includes(name);
const keys=(o,...names)=>names.length===Object.keys(o).length&&names.every(k=>Object.hasOwn(o,k));
export function promiseRequest(body){
  const {action,id,version,requestId,terms,transactionId}=body;
  if(action==='listPromisePayers'&&keys(body,'action'))return ['promise-payers'];
  if(action==='listPromises'&&keys(body,'action'))return ['promises'];
  if(action!=='addPromise'&&(!uuid.test(id)||!Number.isSafeInteger(version)||version<1))return null;
  if(action==='cancelPromise'&&keys(body,'action','id','version'))return ['promises/'+id+'/cancel',{version}];
  if(action==='matchPromise'){
    const hasAccount=Object.hasOwn(body,'accountId');
    if(!keys(body,'action','id','version','transactionId',...(hasAccount?['accountId']:[])) || typeof transactionId!=='string' ||
       (hasAccount && body.accountId!==null && !['main','reserve','usd'].includes(body.accountId)))return null;
    return ['promises/'+id+'/match',{version,transactionId,...(hasAccount?{accountId:body.accountId}:{})}];
  }
  if(!terms || !keys(terms,'payer','amountMinor','currency','date',...(Object.hasOwn(terms,'accountId')?['accountId']:[])))return null;
  if(Object.hasOwn(terms,'accountId') && terms.accountId!==null && !['main','reserve','usd'].includes(terms.accountId))return null;
  if(action==='addPromise'&&keys(body,'action','requestId','terms')&&uuid.test(requestId))return ['promises',{...terms,requestId}];
  if(action==='editPromise'&&keys(body,'action','id','version','terms'))return ['promises/'+id+'/edit',{...terms,version}];
  return null;
}
export {promiseEvidence,verifiedPromise} from './promise-evidence.js';
function money(minor,currency){
  return Number.isSafeInteger(minor)?(minor/100).toFixed(2)+' '+currency:null;
}
export function promiseRead(snapshot,kind){
  if(kind==='incomeForecast'){
    return {today:snapshot.today,timezone:snapshot.zone,
      periods:snapshot.periods.map(p=>({kind:p.kind,start:p.start,endInclusive:p.endInclusive,
        accounts:(p.accounts??[]).map(c=>({accountId:c.accountId,accountName:c.accountName,currency:c.currency,
          received:money(c.actualMinor,c.currency),promised:money(c.promisedMinor,c.currency),expectedTotal:money(c.totalMinor,c.currency)})),
        unassigned:(p.unassigned??[]).map(c=>({currency:c.currency,promised:money(c.promisedMinor,c.currency)}))
      })),
      assumption:'Прогноз поступлений по каждому счёту предполагает своевременную оплату открытых план-поступлений. Не распределённые по счетам суммы показаны отдельно. Просроченные, отменённые и сверенные план-поступления исключены.'};
  }
  return {today:snapshot.today,timezone:snapshot.zone,records:snapshot.records.map(r=>({
    payer:r.payer,amount:money(r.amountMinor,r.currency),dueDate:r.dueDate,status:r.status,accountId:r.accountId??null
  }))};
}
