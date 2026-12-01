import {writeFileSync} from 'node:fs'
const object=(properties)=>({type:'object',required:Object.keys(properties),properties})
const str={type:'string'}, amount={type:'integer',minimum:1,maximum:1000000000}
const approval=object({approval:object({expires:{type:'integer',description:'Unix milliseconds; up to five minutes ahead'},signature:str})})
const payment=object({accountId:{enum:['main','reserve','usd']},payeeId:str,currency:{enum:['BYN','USD']},amountMinor:amount})
const replacement={...payment,additionalProperties:false}
const paths={}
for(const [method,path,summary,input] of [
 ['post','sessions','Create session with service bearer'],
 ['get','accounts','Read separate balances by account and currency'],['get','transactions','Read newest-first history'],['get','payees','Read synthetic counterparties'],
 ['get','pending-drafts','List active unexpired drafts for the authenticated bank session'],
 ['post','drafts','Create immutable payment terms',payment],['get','drafts/{id}','Read draft'],
 ['post','drafts/{id}/replace','Replace a pending draft using the session proposal bearer',replacement],
 ['post','drafts/{id}/confirm','Confirm and return receipt',approval],['post','drafts/{id}/cancel','Cancel pending draft'],
 ['get','receipts/{id}','Read receipt'],['post','demo/incoming','Generate an explicitly approved synthetic deposit',approval]
]){
 const parameters=[]
 if(path.includes('{id}'))parameters.push({name:'id',in:'path',required:true,schema:str})
 if(input===approval || input===payment)parameters.push({name:'Idempotency-Key',in:'header',required:input===approval,schema:{type:'string',pattern:'^[A-Za-z0-9_-]{8,100}$'}})
 if(path==='transactions')for(const [name,schema] of [['direction',{enum:['incoming','outgoing']}],['payeeId',str],['accountId',str]])parameters.push({name,in:'query',schema})
 const op={summary,parameters,responses:{[method==='post' && ['sessions','drafts'].includes(path)?201:200]:{description:summary},default:{description:'JSON error code'}}}
 if(input===payment)op.responses[200]={description:'Replay of the existing draft for the same optional Idempotency-Key'}
 if(input===replacement)op.responses={200:{description:'Same replacement replay'},201:{description:'New pending draft'},409:{description:'Draft unavailable, replacement conflict or session draft limit'},default:{description:'JSON error code'}}
 if(input)op.requestBody={required:true,content:{'application/json':{schema:input}}}
 paths['/v1/'+path]={[method]:op}
}
const date={type:'string',format:'date'}
const closeMinor={type:['integer','null']}, flowMinor={...closeMinor,minimum:0}
const cashflowDay=object({date,actualIncomingMinor:flowMinor,actualOutgoingMinor:flowMinor,actualCloseMinor:closeMinor,
 expectedIncomingMinor:flowMinor,estimatedOutgoingMinor:flowMinor,taxDueMinor:flowMinor,projectedCloseMinor:closeMinor})
const cashflowCurrency=object({currency:str,currentBalanceMinor:{type:'integer'},taxKnown:{type:'boolean'},days:{type:'array',minItems:28,maxItems:31,items:cashflowDay}})
const cashflowAccount=object({accountId:str,accountName:str,...cashflowCurrency.properties})
const array=items=>({type:'array',items})
const nullableId={type:['string','null']}
const unassignedFlow=object({currency:str,expectedIncomingMinor:{type:'integer'},days:array(object({date,expectedIncomingMinor:{type:'integer'}}))})
paths['/v1/monthly-cashflow']={get:{summary:'Read actual and projected daily cash flow per open account for the current Minsk month',
 description:'Amounts are minor units. taxAccountId is the main BYN account. Only its projection carries tax. Each account includes its own posted transactions, estimated expenses and assigned promises. Unassigned promises are reported by currency and date; compatibility currency projections include them once. Unknown tax is null.',
 responses:{200:{description:'Every local calendar day, including today in both the actual and projected series.',content:{'application/json':{schema:object({month:{type:'string',pattern:'^[0-9]{4}-[0-9]{2}$'},start:date,endInclusive:date,today:date,zone:{const:'Europe/Minsk'},method:str,taxAccountId:nullableId,accounts:array(cashflowAccount),unassigned:array(unassignedFlow),currencies:array(cashflowCurrency)})}}},401:{description:'Session credential required'}}}}
const inflows=object({currency:str,actualMinor:{type:'integer'},promisedMinor:{type:'integer'},totalMinor:{type:'integer'},taxDueMinor:flowMinor,netMinor:closeMinor})
const period=object({kind:{enum:['week','month']},start:date,endInclusive:date,accounts:array(object({accountId:str,accountName:str,...inflows.properties})),
 unassigned:array(object({currency:str,promisedMinor:{type:'integer'}})),currencies:array(inflows)})
const promiseRecord=object({id:str,payer:str,dueDate:date,amountMinor:amount,currency:str,accountId:nullableId,version:{type:'integer'},status:{enum:['open','matched','overdue','cancelled']}})
promiseRecord.properties.transactionId=str
paths['/v1/promises']??={}
paths['/v1/promises'].get={summary:'Read promises and calendar week/month income totals from this session',
 description:'Per-account totals include posted income and outstanding assigned promises. Unallocated promises are shown separately. The tax is deducted once from taxAccountId. Legacy currency totals include unallocated promises.',
 responses:{200:{description:'Per-account cash receipts in minor units; both period endpoints are inclusive.',content:{'application/json':{schema:object({today:date,zone:{const:'Europe/Minsk'},taxAccountId:nullableId,records:array(promiseRecord),periods:array(period),incoming:array(object({id:str,at:{type:'string',format:'date-time'},accountId:nullableId,currency:str,amountMinor:amount}))})}}}}}
const promiseTerms=object({payer:str,amountMinor:amount,currency:{enum:['BYN','USD']},date:{type:'string',format:'date'}})
const promiseAccount={type:['string','null'],enum:['main','reserve','usd',null],description:'Target open account in the promise currency. Null explicitly leaves the promise unassigned.'}
promiseTerms.properties.accountId=promiseAccount
paths['/v1/promise-reviews']={get:{summary:'Resolve a proposed due date to a fixed Minsk calendar date without saving a record',parameters:[{name:'date',in:'query',required:true,schema:str}],responses:{200:{description:'ISO date or null when invalid'}}}}
for(const decision of ['accept','decline']){
 paths['/v1/promise-reviews/{id}/'+decision]={post:{summary:'Explicit human decision on reviewed immutable promise terms',
  parameters:[{name:'id',in:'path',required:true,schema:{type:'string',format:'uuid'}},{name:'Idempotency-Key',in:'header',required:true,schema:str}],
  requestBody:{required:true,content:{'application/json':{schema:object({terms:promiseTerms,approval:approval.properties.approval})}}},
  responses:{200:{description:'Decision saved or replayed'},403:{description:'Human approval required'},409:{description:'Another decision was already recorded'}}}}
}
paths['/v1/promises']??={}
function promiseWrite(shape,summary){
 return {summary,requestBody:{required:true,content:{'application/json':{schema:shape}}},responses:{200:{description:'Existing record updated or request replayed'},400:{description:'Invalid terms or incompatible account'},409:{description:'Record or matching transaction has changed'}}}
}
const writePromiseFields={...promiseTerms.properties,date:{type:'string',description:'ISO or supported relative Minsk date'}}
const promiseCreate={...object({...writePromiseFields,requestId:{type:'string',format:'uuid'}}),required:[...promiseTerms.required,'requestId']}
paths['/v1/promises'].post=promiseWrite(promiseCreate,'Register a promise with optional account assignment')
paths['/v1/promises'].post.responses[201]={description:'Promise created'}
for(const [action,shape,summary] of [
 ['edit',{...object({...writePromiseFields,version:{type:'integer'}}),required:[...promiseTerms.required,'version']},'Edit terms; omitted accountId preserves the previous assignment'],
 ['match',{...object({version:{type:'integer'},transactionId:str,accountId:promiseAccount}),required:['version','transactionId']},'Match one booked income with the same currency, amount and any explicit account'],
 ['cancel',object({version:{type:'integer'}}),'Cancel an outstanding promise']
]){
 paths['/v1/promises/{id}/'+action]={post:{...promiseWrite(shape,summary),parameters:[{name:'id',in:'path',required:true,schema:{type:'string',format:'uuid'}}]}}
}
const floorMinor={type:['integer','null'],minimum:0,maximum:Number.MAX_SAFE_INTEGER,description:'Minor units in the account currency. Null disables the warning.'}
const floorList=object({accounts:{type:'array',items:object({id:str,name:str,currency:str,floorMinor})}})
const floorResponse={description:'Current session account thresholds',content:{'application/json':{schema:floorList}}}
paths['/v1/balance-floors']={
 get:{summary:'Read thresholds for open accounts',responses:{200:floorResponse}},
 post:{summary:'Set or clear a threshold. An optional expectedFloorMinor compares the reviewed value in the same transaction.',requestBody:{required:true,content:{'application/json':{schema:{...object({accountId:str,currency:str,floorMinor,expectedFloorMinor:floorMinor}),required:['accountId','currency','floorMinor'],additionalProperties:false}}}},responses:{200:floorResponse,409:{description:'Reviewed threshold has changed'},default:{description:'JSON error code'}}}
}
paths['/v1/drafts'].post.parameters.push({name:'X-Check-Draft-Funds',in:'header',required:false,schema:{type:'string',enum:['1']},
 description:'For a new draft require current available balance to cover the amount and fee. No funds are reserved. An idempotent replay retrieves the original draft.'})
paths['/v1/drafts'].post.description='A pending draft may include balanceWarning with currency, feeMinor, projectedMinor and floorMinor when strictly below the threshold. Replacement and draft reads use the same calculation.'
const documentPath = {name:'id',in:'path',required:true,schema:str}
paths['/v1/documents']={get:{summary:'List business documents for the authenticated session',responses:{200:{description:'Document summaries and signing status'}}}}
paths['/v1/documents/{id}']={get:{summary:'Read a business document and its revision or existing signature receipt',parameters:[documentPath],responses:{200:{description:'Full reviewed document'}}}}
paths['/v1/documents/{id}/sign']={post:{summary:'Sign the displayed revision using a human approval and proposal bearer',parameters:[documentPath,{name:'Idempotency-Key',in:'header',required:true,schema:str}],requestBody:{required:true,content:{'application/json':{schema:object({revision:str,approval:approval.properties.approval})}}},responses:{200:{description:'Signed snapshot and durable receipt'},403:{description:'Missing approval for this revision'},409:{description:'Version or signature conflict'}}}}
const taxAmount={type:'integer',minimum:0,maximum:1_000_000_000_000,description:'Cumulative for the selected tax year, in BYN minor units'}
const taxInputs={...object({
  regime:{enum:['income-tax','single-tax','other']},year:{type:'integer',minimum:2000,maximum:2100},quarter:{type:'integer',minimum:1,maximum:4},
  incomeMinor:taxAmount,thresholdIncomeMinor:taxAmount,expensesMinor:taxAmount,deductionsMinor:taxAmount,
  paidMinor:taxAmount,priorAccruedMinor:taxAmount,
}),additionalProperties:false}
paths['/v1/taxes']={
  get:{summary:'Read Belarus sole-proprietor tax estimate, personal register, deadlines, sources and assumptions',
    responses:{200:{description:'Calculation in BYN minor units. Unsupported tax regimes or years return supported=false and null tax amounts.'}}},
  post:{summary:'Save the tax register for this bank session using the proposal credential',
    requestBody:{required:true,content:{'application/json':{schema:{...object({version:{type:'integer',minimum:0},inputs:taxInputs}),additionalProperties:false}}}},
    responses:{200:{description:'Saved register and updated estimate'},400:{description:'Invalid tax inputs'},409:{description:'A newer version of the register exists'}}}
}
writeFileSync('openapi.json',JSON.stringify({openapi:'3.1.0',info:{title:'Synthetic ИП bank',version:'1.0.0'},components:{securitySchemes:{bearer:{type:'http',scheme:'bearer'}}},security:[{bearer:[]}],paths},null,2)+'\n')
