import {accountCatalog,resolvePromiseAccount} from './forecast-accounts.mjs'
import {monthlyCashflow} from './monthly-cashflow.mjs'
import {businessData} from './demo-data.mjs'
import {listFloors,setFloor,reviewFloor,paymentCost} from './balance-floor.mjs'
import {businessDocuments} from './documents.mjs'
import {createCounterparty} from './counterparties.mjs'
import {dueDate,knownPromisePayers,promiseRoute} from './promises.mjs'
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
function check(ok, status, code) {
  if (!ok) throw Object.assign(new Error(code), { status })
}
const digest = value => createHash('sha256').update(value).digest('hex')
const equal = (a,b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)))
export function signature(secret, sessionId, action, key, expires) {
  return createHmac('sha256', secret).update(JSON.stringify([sessionId, action, key, expires])).digest('hex')
}
function number(seed, index) {
  return parseInt(digest(seed + ':' + index).slice(0,8),16)
}
function accountsFor(state) {
  // Keep the original main balance as its single source of truth during rollout.
  state.otherBalances ??= {reserve:20000+number(state.seed,8)%100000,usd:10000+number(state.seed,9)%50000,archive:0}
  return accountCatalog.map(account=>({...account,balanceMinor:account.id==='main'?state.balance:state.otherBalances[account.id]}))
}
function sourceAccount(accounts, id, currency) {
  const account=accounts.find(a=>a.id===id)
  check(account,400,'invalid_account')
  check(account.status==='open',409,'account_closed')
  check(account.currency===currency,400,'currency_mismatch')
  return account
}
const termFields=['accountId','payeeId','currency','amountMinor']
const validAmount=amount=>Number.isSafeInteger(amount) && amount>0 && amount<=1000000000
function sameTerms(draft,terms) {
  return termFields.every(field=>draft[field]===terms[field])
}
function validateTerms(state,accounts,terms) {
  const account=sourceAccount(accounts,terms.accountId,terms.currency)
  check(state.payees.some(p=>p.id===terms.payeeId) && validAmount(terms.amountMinor),400,'invalid_payment')
  return account
}
function paymentFunds(account,amountMinor) {
  const {feeMinor,totalMinor}=paymentCost(amountMinor)
  return {accountId:account.id,accountName:account.name,currency:account.currency,balanceMinor:account.balanceMinor,
    amountMinor,feeMinor,totalMinor,shortfallMinor:Math.max(0,totalMinor-account.balanceMinor)}
}
function requireFunds(account,amountMinor) {
  const funds=paymentFunds(account,amountMinor)
  if(funds.shortfallMinor)throw Object.assign(new Error('insufficient_funds'),{status:409,funds})
  return funds
}
const draftLifetimeMs=300000
function createDraft(state,{accountId,payeeId,currency,amountMinor},now) {
  check(Object.keys(state.drafts).length<100,409,'session_draft_limit')
  const draft={id:randomUUID(),accountId,payeeId,currency,amountMinor,...paymentCost(amountMinor),status:'pending',expiresAt:now+draftLifetimeMs}
  state.drafts[draft.id]=draft
  return draft
}
export function fixtures(seed, now) {
  return businessData(seed,now,number)
}
export function handler({store,serviceKey,approvalKey,clock=Date.now,seed=()=>randomInt(0x100000000)}) {
  if (![serviceKey,approvalKey].every(x=>typeof x==='string' && /^[!-~]{32,256}$/.test(x)) || serviceKey===approvalKey) throw Error('Configure distinct server keys of at least 32 characters')
  return async function handle({url,method,headers,body}) {
    function send(status,data){return Response.json(data,{status,headers:{'Cache-Control':'no-store'}})}
    try {
      const {pathname,searchParams:q}=new URL(url,'http://demo.invalid')
      const bodyLimit=method==='POST' && pathname==='/v1/documents' ? 3*1024*1024 : 8192
      let raw='', size=0
      for await (const part of body || []) { size+=part.length; check(size<=bodyLimit,413,'body_too_large'); raw+=Buffer.from(part).toString('latin1') }
      let b={}
      if(raw) {try {b=JSON.parse(Buffer.from(raw,'latin1').toString())} catch {check(false,400,'invalid_json')} }
      check(b && typeof b==='object' && !Array.isArray(b),400,'invalid_object')
      const token=/^Bearer ([!-~]+)$/.exec(headers.get('authorization')||'')?.[1]
      if(method==='POST' && pathname==='/v1/sessions'){
        check(equal(token,serviceKey),401,'service_auth_required')
        const id=randomUUID(), now=clock()
        const prefix=store.sessionRouted?id+'.':''
        const sessionToken=prefix+randomBytes(32).toString('hex'), proposalToken=prefix+randomBytes(32).toString('hex')
        const state=fixtures(seed(),now)
        await store.create(id,digest(sessionToken),digest(proposalToken),now,state)
        return send(201,{sessionId:id,sessionToken,proposalToken,customer:state.customer})
      }
      check(typeof token==='string',401,'session_auth_required')
      const write=method==='POST'
      const outcome=await store.access(digest(token),clock(),write,row=>{
        let result,status=200
        check(row,401,'session_auth_required')
        if(method==='POST') check(equal(digest(token),row.proposal),403,'proposal_credential_required')
        const s=row.state
        const accounts=accountsFor(s)
        // Persist historical assignments during the next successful bank write.
        // Read-only snapshots apply the same defaults without writing to storage.
        if(write){
          for(const plan of Object.values(s.promises||{})){
            if(plan.accountId!=null)continue
            const credit=plan.transactionId && s.tx.find(tx=>tx.id===plan.transactionId)
            plan.accountId=credit?.accountId ?? resolvePromiseAccount(plan,accounts)
          }
        }
        const [,version,resource,id,action,...extra]=pathname.split('/')
        check(version==='v1' && !extra.length,404,'route_missing')
        const key=headers.get('idempotency-key')
        function approved(target,replayTarget=target) {
          check(typeof key==='string' && /^[A-Za-z0-9_-]{8,100}$/.test(key),400,'idempotency_key_required')
          const a=b.approval, now=clock()
          check(a && Number.isSafeInteger(a.expires) && a.expires>=now && a.expires<=now+300000 &&
            equal(a.signature,signature(approvalKey,row.id,target,key,a.expires)),403,'human_approval_required')
          check(!Object.hasOwn(s.keys,'k:'+key) || s.keys['k:'+key]===replayTarget,409,'key_conflict')
          s.keys['k:'+key]=replayTarget
        }
        if(pathname==='/v1/promise-payers' && method==='POST')return createCounterparty(s,b,approved)
        if(resource==='documents')return businessDocuments(row,method,id,action,b,approved,key,clock())
        if(pathname==='/v1/monthly-cashflow'){
          check(method==='GET',405,'cashflow_method')
          return {status:200,result:monthlyCashflow(s,accounts,clock())}
        }
        if(resource==='promise-reviews'){
          if(method==='GET' && !id && !action){
            const date=dueDate(q.get('date'),clock());
            if(!q.has('currency'))return {status:200,result:{date}};
            const accountId=resolvePromiseAccount({currency:q.get('currency'),accountId:q.get('accountId')},accounts);
            const account=accounts.find(a=>a.id===accountId);
            return {status:200,result:{date,account:account?{id:account.id,name:account.name}:null}};
          }
          check(method==='POST' && id===key && /^[a-f0-9-]{36}$/i.test(id) && ['accept','decline'].includes(action),400,'invalid_promise_decision');
          const terms=b.terms;
          check(terms && Object.keys(terms).length===(Object.hasOwn(terms,'accountId')?5:4) && ['payer','amountMinor','currency','date'].every(k=>Object.hasOwn(terms,k)),400,'promise_fields');
          const fingerprint=digest(JSON.stringify([terms.payer,terms.amountMinor,terms.currency,terms.date,...(Object.hasOwn(terms,'accountId')?[terms.accountId]:[])]));
          approved('promise-review:'+action+':'+id+':'+fingerprint);
          const decisions=s.promiseReviewDecisions??={};
          if(!Object.hasOwn(decisions,id)){
            const at=new Date(clock()).toISOString();
            if(action==='accept'){
              const saved=promiseRoute(s,'POST',null,null,{...terms,requestId:id},clock(),accounts);
              decisions[id]={decision:'accepted',id:saved.result.id,at,actor:'human'};
            }else decisions[id]={decision:'declined',at,actor:'human'};
          }
          return {status:200,result:decisions[id]};
        }
        if(resource==='promises')return promiseRoute(s,method,id,action,b,clock(),accounts)
        if(method==='GET' && !id && resource==='accounts') result={customer:s.customer,accounts}
        else if(pathname==='/v1/payment-funds' && method==='GET'){
          const account=sourceAccount(accounts,q.get('accountId'),q.get('currency'))
          const rawAmount=q.get('amountMinor'),amountMinor=Number(rawAmount)
          check(rawAmount!==null && /^[0-9]+$/.test(rawAmount) && validAmount(amountMinor),400,'invalid_payment')
          result={funds:paymentFunds(account,amountMinor)}
        }
        else if(pathname==='/v1/balance-floors' && (method==='GET'||method==='POST')){
          if(method==='POST'){
            const account=sourceAccount(accounts,b.accountId,b.currency)
            const compared=Object.hasOwn(b,'expectedFloorMinor')
            const validFloor=value=>value===null || Number.isSafeInteger(value) && value>=0
            check(Object.keys(b).length===(compared?4:3) && validFloor(b.floorMinor) && (!compared || validFloor(b.expectedFloorMinor)),400,'invalid_floor')
            if(compared){
              const current=listFloors(s,[account]).accounts[0].floorMinor
              check(current===b.expectedFloorMinor || current===b.floorMinor,409,'floor_changed')
            }
            setFloor(s,account,b.floorMinor)
          }
          result=listFloors(s,accounts)
        }
        else if(method==='GET' && !id && resource==='promise-payers') result=knownPromisePayers(s,clock())
        else if(method==='GET' && !id && resource==='payees') result={payees:s.payees}
        else if(method==='GET' && !id && resource==='transactions'){
          const direction=q.get('direction')
          check(!direction || ['incoming','outgoing'].includes(direction),400,'invalid_direction')
          const accountId=q.get('accountId')
          check(accountId===null || accounts.some(a=>a.id===accountId),400,'invalid_account')
          result={transactions:s.tx.filter(t=>(accountId===null || t.accountId===accountId) && (!direction || t.direction===direction) && (!q.has('payeeId') || t.payeeId===q.get('payeeId')))}
        } else if(method==='GET' && pathname==='/v1/pending-drafts' && q.has('key')){
          const keys=q.getAll('key'),chatId=q.get('chatId'),now=clock()
          check(keys.length<=8 && keys.every(k=>/^[0-9a-f]{64}$/.test(k)) && /^[a-f0-9-]{36}$/i.test(chatId||''),400,'invalid_draft_lookup')
          const drafts=[]
          let matched=0
          for(const k of new Set(keys)){
            const d=s.drafts[s.draftKeys?.['k:'+k]]
            if(!d || s.draftChats?.[d.id]!==chatId)continue
            matched++
            const expiresAt=Math.min(d.expiresAt??row.expires,Number(row.expires))
            if(d.status!=='pending' || d.replacedBy || expiresAt<=now)continue
            const account=accounts.find(a=>a.id===d.accountId && a.currency===d.currency && a.status==='open')
            const payee=s.payees.find(p=>p.id===d.payeeId)
            if(account && payee)drafts.push({...reviewFloor(s,accounts,d),expiresAt,accountName:account.name,payeeName:payee.name})
          }
          result={matched,drafts}
        } else if(method==='GET' && pathname==='/v1/pending-drafts'){
          const now=clock()
          // Legacy drafts have no per-draft expiration and live until the session expires.
          const deadline=d=>Math.min(d.expiresAt??Number(row.expires),Number(row.expires))
          const active=Object.values(s.drafts).filter(d=>d.status==='pending' && !d.replacedBy && deadline(d)>now)
            .reverse().sort((a,b)=>(b.expiresAt??0)-(a.expiresAt??0))
          const pending=active.map(d=>({
            id:d.id,amountMinor:d.amountMinor,currency:d.currency,
            accountName:accounts.find(a=>a.id===d.accountId)?.name || d.accountId,
            payeeName:s.payees.find(p=>p.id===d.payeeId)?.name || d.payeeId,
            at:Number.isSafeInteger(d.expiresAt)?new Date(d.expiresAt-draftLifetimeMs).toISOString():null,
            ...(s.draftChats?.[d.id] ? {chatId:s.draftChats[d.id]} : {})
          }))
          result={pending,refreshAfterMs:active.length ? Math.min(...active.map(deadline))-now : null}
        } else if(method==='POST' && resource==='drafts' && !id){
          const account=validateTerms(s,accounts,b)
          if(key!==null){
            check(/^[A-Za-z0-9_-]{8,100}$/.test(key),400,'invalid_idempotency_key')
            const existing=s.drafts[s.draftKeys?.['k:'+key]]
            if(existing){
              check(sameTerms(existing,b),409,'key_conflict')
              check(existing.status!=='pending' || existing.expiresAt===undefined || clock()<existing.expiresAt,409,'draft_expired')
              return {status:200,result:reviewFloor(s,accounts,existing)}
            }
          }
          if(headers.get('x-check-draft-funds')==='1')requireFunds(account,b.amountMinor)
          const chatId=headers.get('x-source-chat')
          check(chatId===null || /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(chatId),400,'invalid_source_chat')
          const draft=createDraft(s,b,clock())
          if(chatId){s.draftChats??={};s.draftChats[draft.id]=chatId}
          if(key!==null){
            s.draftKeys??={}
            s.draftKeys['k:'+key]=draft.id
          }
          result=draft; status=201
        } else if(resource==='drafts' && Object.hasOwn(s.drafts,id)){
          const d=s.drafts[id]
          if(method==='GET' && !action) result=d
          else if(method==='POST' && action==='replace'){
            check(Object.keys(b).length===termFields.length && termFields.every(field=>Object.hasOwn(b,field)),400,'invalid_payment')
            const now=clock()
            check(d.expiresAt===undefined || now<d.expiresAt,409,'draft_expired')
            if(d.replacedBy){
              const successor=s.drafts[d.replacedBy]
              check(successor && sameTerms(successor,b),409,'replacement_conflict')
              check(successor.status==='pending' && now<successor.expiresAt,409,'replacement_unavailable')
              return {status:200,result:reviewFloor(s,accounts,successor)}
            }
            check(d.status!=='confirmed',409,'already_confirmed')
            check(d.status==='pending',409,'draft_cancelled')
            const account=validateTerms(s,accounts,b)
            if(headers.get('x-check-draft-funds')==='1')requireFunds(account,b.amountMinor)
            result=createDraft(s,b,now)
            if(s.draftChats?.[id])s.draftChats[result.id]=s.draftChats[id]
            d.status='cancelled'
            d.replacedBy=result.id
            status=201
          } else if(method==='POST' && action==='cancel'){
            check(d.status!=='confirmed',409,'already_confirmed')
            d.status='cancelled'; result=d
          } else if(method==='POST' && action==='confirm'){
            approved('confirm:'+id)
            if(d.status==='confirmed') check(d.key===key,409,'already_confirmed')
            else {
              check(d.status==='pending',409,'draft_cancelled')
              check(d.expiresAt===undefined || clock()<d.expiresAt,409,'draft_expired')
              const source=sourceAccount(accounts,d.accountId,d.currency)
              const {totalMinor,feeMinor}=requireFunds(source,d.amountMinor)
              const balanceAfterMinor=source.balanceMinor-totalMinor
              if(source.id==='main') s.balance=balanceAfterMinor
              else s.otherBalances[source.id]=balanceAfterMinor
              d.status='confirmed'; d.key=key
              const tx={id:randomUUID(),direction:'outgoing',at:new Date(clock()).toISOString(),accountId:d.accountId,payeeId:d.payeeId,currency:d.currency,amountMinor:d.amountMinor}
              s.tx.unshift(tx); d.receiptId=randomUUID()
              s.receipts[d.receiptId]={id:d.receiptId,draftId:id,transaction:tx,balanceAfterMinor,feeMinor,totalMinor}
            }
            result=s.receipts[d.receiptId]
          } else check(false,404,'route_missing')
        } else if(method==='GET' && !id && resource==='receipts') {
          result={receipts:Object.values(s.receipts).reverse().map(r=>({...r,payeeName:s.payees.find(p=>p.id===r.transaction.payeeId)?.name}))}
        } else if(method==='GET' && resource==='receipts' && !action && Object.hasOwn(s.receipts,id)) result=s.receipts[id]
        else if(method==='POST' && resource==='demo' && id==='incoming' && !action){
          approved('incoming')
          result=s.tx.find(t=>t.eventKey===key)
          if(!result){
            check(s.tx.length-(s.seedTransactionCount??2)<248,409,'session_event_limit')
            const n=number(s.seed,s.tx.length+20)
            result={id:randomUUID(),eventKey:key,direction:'incoming',currency:'BYN',accountId:'main',payeeId:s.payees[n%s.payees.length].id,amountMinor:100+n%50000,at:new Date(clock()).toISOString()}
            s.tx.unshift(result); s.balance+=result.amountMinor
          }
        } else check(false,404,'route_missing')
        if(resource==='drafts' && result.status==='pending')result=reviewFloor(s,accounts,result)
        return {status,result}
      }, store.sessionRouted ? token.split('.',1)[0] : undefined)
      return send(outcome.status,outcome.result)
    } catch(error){
      return send(error.status||500,{error:error.status?error.message:'internal_error',...(error.funds?{funds:error.funds}:{})})
    }
  }
}
