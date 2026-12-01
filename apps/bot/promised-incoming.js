const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const actions=['listPromises','addPromise','editPromise','cancelPromise','matchPromise'];
export const promiseAction=name=>actions.includes(name);
const keys=(o,...names)=>names.length===Object.keys(o).length&&names.every(k=>Object.hasOwn(o,k));
export function promiseRequest(body){
  const {action,id,version,requestId,terms,transactionId}=body;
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
// Ground the terms shown in a preview against the user’s messages. Only the
// separate human decision endpoint can register the reviewed promise.
const declaration=/обеща(?:л[аи]?|ет|ют|нное поступление|нный плат[её]ж)|(?:добавь|запиши|зарегистрируй|внеси).{0,35}обещани/iu;
const readOnly=/(?:^|\s)(?:не|отмени|отмена|если|какие|сколько|покажи|какой|перечисли|прогноз)(?:\s|$)|\?/iu;
const isReadOnly=text=>readOnly.test(text.replace(/сч[её]т\s+не\s+указан/giu,''));
const amountPattern=/(?<![\d.,−-])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,8})(?:[.,](\d{1,2}))?\s*(BYN|USD|доллар(?:ов|а)?|белорусских рублей)(?![\p{L}\d])/giu;
// A single explicit destination in the latest account-bearing fragment wins.
// Unknown or ambiguous destinations require clarification, and a model-supplied
// account cannot fill a slot that the user never mentioned.
function promisedAccount(inputs){
  const names={main:'основн[а-я]*|main',reserve:'резервн[а-я]*|reserve',usd:'валютн[а-я]*|долларов[а-я]*|usd',archive:'архивн[а-я]*|archive'};
  for(const entry of [...inputs].reverse()){
    const text=entry.toLowerCase().replace(/ё/g,'е').replace(/«[^»]+»|"[^"]+"/g,' ');
    const matches=Object.entries(names).filter(([,form])=>{
      const pattern=new RegExp('(?:^|\\s)(?:на(?:\\s+(?:мой|наш|его))?(?:\\s+счет)?\\s+(?:'+form+')|(?:'+form+')\\s+счет|счет\\s+(?:'+form+'))(?=$|[^а-яa-z])','u');
      return pattern.test(text);
    }).map(([id])=>id);
    const clear=/(?:без\s+(?:указания\s+)?счета|счет\s+не\s+указан)/u.test(text);
    if(matches.length>1 || (matches.length && /(?:^|\s)(?:или|либо)(?:\s|$)/u.test(text)) || (clear && matches.length) || /(?:на|по)\s+(?:[а-я]+\s+)?счет(?:у)?(?=$|[^а-я])/u.test(text) && !matches.length && !clear)return {invalid:true};
    if(clear)return {accountId:null};
    if(matches.length)return {accountId:matches[0]};
  }
  return {};
}
export function verifiedPromise(args,messages){
  const latest=messages.at(-1)||'';
  if(isReadOnly(latest))return null;
  let start=messages.findLastIndex(text=>declaration.test(text)&&!isReadOnly(text));
  if(start<0)return null;
  const inputs=messages.slice(start);
  if(inputs.some(isReadOnly))return null;
  const combined=inputs.join(' ').toLocaleLowerCase('ru').replace(/ё/g,'е');
  const present=str=>combined.includes(str.trim().toLocaleLowerCase('ru').replace(/ё/g,'е'));
  const lastMoney=inputs.map(text=>[...text.matchAll(amountPattern)]).findLast(matches=>matches.length);
  if(lastMoney?.length!==1 || !present(args.payer) || !present(args.date))return null;
  const [,integer,fraction='',code]=lastMoney[0];
  const minor=Number(integer.replace(/\s/g,''))*100+Number(fraction.padEnd(2,'0'));
  if(minor!==args.amountMinor || (/USD|доллар/iu.test(code)?'USD':'BYN')!==args.currency)return null;
  const destination=promisedAccount(inputs);
  if(destination.invalid || destination.accountId==='archive' || (args.accountId!==undefined && args.accountId!==destination.accountId))return null;
  return {payer:args.payer,amountMinor:minor,currency:args.currency,date:args.date,...destination};
}
function money(minor,currency){
  return Number.isSafeInteger(minor)?(minor/100).toFixed(2)+' '+currency:null;
}
export function promiseRead(snapshot,kind,taxes){
  if(kind==='incomeForecast'){
    const tax=taxes?{
      supported:taxes.supported,source:taxes.source,regime:taxes.inputs?.regime,
      year:taxes.inputs?.year,quarter:taxes.inputs?.quarter,ratePercent:taxes.ratePercent,
      asOf:taxes.asOf,dueDate:taxes.dueDate,filingDate:taxes.filingDate,basis:taxes.basis,
      assumptions:taxes.assumptions,sources:taxes.sources
    }:{supported:false,reason:'Сведения налогового профиля отсутствуют в этой версии банка.'};
    if(taxes)for(const key of ['taxBase','accrued','remaining','reserve','priorOutstanding','due']){
      tax[key]=money(taxes[key+'Minor'],taxes.currency);
    }
    return {today:snapshot.today,timezone:snapshot.zone,tax,taxAccountId:snapshot.taxAccountId??null,
      periods:snapshot.periods.map(p=>({kind:p.kind,start:p.start,endInclusive:p.endInclusive,
        accounts:(p.accounts??[]).map(c=>({accountId:c.accountId,accountName:c.accountName,currency:c.currency,
          received:money(c.actualMinor,c.currency),promised:money(c.promisedMinor,c.currency),expectedTotal:money(c.totalMinor,c.currency),
          taxDueInPeriod:money(c.taxDueMinor,c.currency),netAfterTax:money(c.netMinor,c.currency)})),
        unassigned:(p.unassigned??[]).map(c=>({currency:c.currency,promised:money(c.promisedMinor,c.currency)}))
      })),
      assumption:'Прогноз поступлений по каждому счёту предполагает своевременную оплату открытых обещаний. Не распределённые по счетам суммы показаны отдельно. Просроченные, отменённые и сверенные обещания исключены. Налог показан у счёта уплаты, null означает отсутствие расчёта.'};
  }
  return {today:snapshot.today,timezone:snapshot.zone,records:snapshot.records.map(r=>({
    payer:r.payer,amount:money(r.amountMinor,r.currency),dueDate:r.dueDate,status:r.status,accountId:r.accountId??null
  }))};
}
