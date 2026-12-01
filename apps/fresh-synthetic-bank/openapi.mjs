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
 if(path==='pending-drafts')parameters.push(
   {name:'key',in:'query',explode:true,schema:{type:'array',maxItems:8,items:{type:'string',pattern:'^[a-f0-9]{64}$'}},description:'Exact draft idempotency keys originally issued by the bot. Requires chatId. Returns matched count and live review cards in key order.'},
   {name:'chatId',in:'query',schema:{type:'string',format:'uuid'},description:'Source chat scope for key lookup, within the authenticated bank session.'})
 const op={summary,parameters,responses:{[method==='post' && ['sessions','drafts'].includes(path)?201:200]:{description:summary},default:{description:'JSON error code'}}}
 if(input===payment)op.responses[200]={description:'Replay of the existing draft for the same optional Idempotency-Key'}
 if(input===replacement)op.responses={200:{description:'Same replacement replay'},201:{description:'New pending draft'},409:{description:'Draft unavailable, replacement conflict or session draft limit'},default:{description:'JSON error code'}}
 if(input)op.requestBody={required:true,content:{'application/json':{schema:input}}}
 paths['/v1/'+path]={[method]:op}
}
const date={type:'string',format:'date'}
const closeMinor={type:['integer','null']}, flowMinor={...closeMinor,minimum:0}
const cashflowDay=object({date,actualIncomingMinor:flowMinor,actualOutgoingMinor:flowMinor,actualCloseMinor:closeMinor,
 expectedIncomingMinor:flowMinor,estimatedOutgoingMinor:flowMinor,projectedCloseMinor:closeMinor})
const cashflowCurrency=object({currency:str,currentBalanceMinor:{type:'integer'},days:{type:'array',minItems:28,maxItems:31,items:cashflowDay}})
const cashflowAccount=object({accountId:str,accountName:str,...cashflowCurrency.properties})
const array=items=>({type:'array',items})
const nullableId={type:['string','null']}
const unassignedFlow=object({currency:str,expectedIncomingMinor:{type:'integer'},days:array(object({date,expectedIncomingMinor:{type:'integer'}}))})
paths['/v1/monthly-cashflow']={get:{summary:'Read actual and projected daily cash flow per open account for the current Minsk month',
 description:'Amounts are minor units. Each account includes its own posted transactions, estimated expenses and assigned planned inflows. Planned inflows with no prior assignment use the main open account of their currency or its first open account.',
 responses:{200:{description:'Every local calendar day, including today in both the actual and projected series.',content:{'application/json':{schema:object({month:{type:'string',pattern:'^[0-9]{4}-[0-9]{2}$'},start:date,endInclusive:date,today:date,zone:{const:'Europe/Minsk'},method:str,accounts:array(cashflowAccount),unassigned:array(unassignedFlow),currencies:array(cashflowCurrency)})}}},401:{description:'Session credential required'}}}}
const inflows=object({currency:str,actualMinor:{type:'integer'},promisedMinor:{type:'integer'},totalMinor:{type:'integer'}})
const period=object({kind:{enum:['week','month']},start:date,endInclusive:date,accounts:array(object({accountId:str,accountName:str,...inflows.properties})),
 unassigned:array(object({currency:str,promisedMinor:{type:'integer'}})),currencies:array(inflows)})
const promiseRecord=object({id:str,payer:str,dueDate:date,amountMinor:amount,currency:str,accountId:nullableId,version:{type:'integer'},status:{enum:['open','matched','overdue','cancelled']}})
promiseRecord.properties.transactionId=str
const payerInfo=object({name:str})
payerInfo.properties.unp={type:'string',pattern:'^(?:[0-9]{9}|[A-Z]{2}[0-9]{7})$'}
paths['/v1/promise-payers']={get:{summary:'Suggest payer names saved by this session, previously received in posted income or used in recorded planned inflows',responses:{200:{description:'Known payer names',content:{'application/json':{schema:object({payers:{type:'array',items:payerInfo}})}}}}}}
paths['/v1/promises']??={}
paths['/v1/promises'].get={summary:'Read planned inflows and calendar week/month income totals from this session',
 description:'Per-account totals include posted income and outstanding assigned planned inflows. Legacy currency totals sum the assigned accounts. receivedToday contains all posted income on the current Minsk date, by account ID.',
 responses:{200:{description:'Per-account cash receipts in minor units; both period endpoints are inclusive.',content:{'application/json':{schema:object({today:date,zone:{const:'Europe/Minsk'},receivedToday:{type:'object',additionalProperties:{type:'integer'}},records:array(promiseRecord),periods:array(period),incoming:array(object({id:str,at:{type:'string',format:'date-time'},accountId:nullableId,currency:str,amountMinor:amount}))})}}}}}
const promiseTerms=object({payer:str,amountMinor:amount,currency:{enum:['BYN','USD']},date:{type:'string',format:'date'}})
const promiseAccount={type:['string','null'],enum:['main','reserve','usd',null],description:'Target open account in the planned inflow currency. When omitted or null, the bank chooses the main account in the currency or the first open account in it.'}
promiseTerms.properties.accountId=promiseAccount
paths['/v1/promise-reviews']={get:{summary:'Resolve the Minsk calendar date and destination account for a planned inflow',parameters:[{name:'date',in:'query',required:true,schema:str},{name:'currency',in:'query',schema:str},{name:'accountId',in:'query',schema:str}],responses:{200:{description:'ISO date or null when invalid. With currency, also returns the resolved account (id/name), or null when unavailable.'}}}}
for(const decision of ['accept','decline']){
 paths['/v1/promise-reviews/{id}/'+decision]={post:{summary:'Explicit human decision on reviewed immutable planned inflow terms',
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
paths['/v1/promises'].post=promiseWrite(promiseCreate,'Register a planned inflow on a compatible open account')
paths['/v1/promises'].post.responses[201]={description:'Planned inflow created'}
for(const [action,shape,summary] of [
 ['edit',{...object({...writePromiseFields,version:{type:'integer'}}),required:[...promiseTerms.required,'version']},'Edit terms; omitting accountId preserves the account in the same currency or selects a compatible account in the new currency'],
 ['match',{...object({version:{type:'integer'},transactionId:str,accountId:promiseAccount}),required:['version','transactionId']},'Match one booked income with the same currency, amount and any explicit account'],
 ['cancel',object({version:{type:'integer'}}),'Cancel an outstanding planned inflow']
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
const minor={type:'integer',minimum:0}
const funds=object({accountId:str,accountName:str,currency:str,balanceMinor:minor,amountMinor:amount,feeMinor:minor,totalMinor:minor,shortfallMinor:minor})
const fundsRef={$ref:'#/components/schemas/PaymentFunds'}
paths['/v1/payment-funds']={get:{
 summary:'Read current funds and the full cost of a proposed payment on one open account',
 parameters:['accountId','currency','amountMinor'].map(name=>({name,in:'query',required:true,schema:payment.properties[name]})),
 responses:{200:{description:'Snapshot in account currency. A positive shortfall is the amount missing. No funds are reserved.',content:{'application/json':{schema:object({funds:fundsRef})}}},
  400:{description:'Invalid account, amount or currency mismatch'},409:{description:'Account closed'}}
}}
for(const path of ['/v1/drafts','/v1/drafts/{id}/replace']){
 paths[path].post.parameters.push({name:'X-Check-Draft-Funds',in:'header',required:false,schema:{type:'string',enum:['1']},
  description:'For a new draft require current available balance to cover the amount and fee. No funds are reserved. An idempotent replay retrieves the existing draft.'})
}
for(const path of ['/v1/drafts','/v1/drafts/{id}/replace','/v1/drafts/{id}/confirm']){
 paths[path].post.responses[409]={description:'State conflict. An insufficient_funds error includes the balance, cost and shortfall at the time of the request.',
  content:{'application/json':{schema:{type:'object',required:['error'],properties:{error:str,funds:fundsRef}}}}}
}
paths['/v1/drafts'].post.description='A pending draft may include balanceWarning with currency, feeMinor, projectedMinor and floorMinor when strictly below the threshold. Replacement and draft reads use the same calculation.'
const documentPath = {name:'id',in:'path',required:true,schema:str}
paths['/v1/documents']={get:{summary:'List business documents for the authenticated session',description:'New sessions start with the catalogue print estimate (estimate) and materials delivery note (delivery). User-created documents also appear here.',responses:{200:{description:'Document summaries with status pending, signed, sent or cancelled. A withdrawal after dispatch also includes withdrawn: true.'}}}}
const pdfUpload=object({name:{type:'string',minLength:1,maxLength:120},contentBase64:{type:'string',contentEncoding:'base64',contentMediaType:'application/pdf',maxLength:2796204}})
const newDocument=object({title:{type:'string',minLength:1,maxLength:160},number:{type:'string',minLength:1,maxLength:80},date,body:{type:'string',maxLength:10000},...approval.properties})
newDocument.properties.attachment=pdfUpload
newDocument.anyOf=[{properties:{body:{minLength:1}}},{required:['attachment']}]
paths['/v1/documents'].post={
 summary:'Add a pending business document after a separate human decision',
 description:'The approval target is create-document: followed by the lowercase hex SHA-256 of JSON.stringify([title,number,date,body,fileName,fileDigest]). fileDigest is the SHA-256 hex of the decoded PDF. Use null for both file fields for text-only documents. Each session can hold 50 user documents and 4 MiB of PDF bytes in total.',
 parameters:[{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',format:'uuid'}}],
 requestBody:{required:true,content:{'application/json':{schema:newDocument}}},
 responses:{201:{description:'Pending document and its revision'},200:{description:'Idempotent replay'},
  400:{description:'Invalid document fields or PDF'},403:{description:'Session proposal credential and human approval required'},
  409:{description:'Idempotency conflict or session quota'},413:{description:'Upload too large'}}
}
paths['/v1/documents/{id}']={get:{summary:'Read a business document, its revision and any signature, dispatch and cancellation receipts',parameters:[documentPath],responses:{200:{description:'Full reviewed document'}}}}
paths['/v1/documents/{id}/attachment']={get:{
 summary:'Download the original PDF of a document in the authenticated session',parameters:[documentPath],
 responses:{200:{description:'Attachment with a digest of its original bytes',content:{'application/json':{schema:object({...pdfUpload.properties,contentType:{const:'application/pdf'},size:{type:'integer',maximum:2097152},sha256:{type:'string',pattern:'^[a-f0-9]{64}$'}})}}},
  404:{description:'Document or attachment not found in this session'}}
}}
paths['/v1/documents/{id}/sign']={post:{summary:'Sign the displayed revision using a human approval and proposal bearer',parameters:[documentPath,{name:'Idempotency-Key',in:'header',required:true,schema:str}],requestBody:{required:true,content:{'application/json':{schema:object({revision:str,approval:approval.properties.approval})}}},responses:{200:{description:'Signed snapshot and durable receipt'},403:{description:'Missing approval for this revision'},409:{description:'Version or signature conflict'}}}}
for (const [action,summary,statuses] of [
 ['send','Send the signed revision to the demo bank queue',['signed']],
 ['sign-and-send','Sign and send in one transaction, retaining any existing signature',['pending','signed']],
 ['cancel','Cancel the document and withdraw it if queued',['pending','signed','sent']]
]) {
 paths['/v1/documents/{id}/'+action]={post:{
  summary,
  description:'Requires the proposal bearer and a human HMAC approval for '+action+'-document:{id}:{revision}:{expectedStatus}. The displayed status and revision must still match. Replaying a successful request with its original key and valid approval returns the current document.',
  parameters:[documentPath,{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',pattern:'^[A-Za-z0-9_-]{8,100}$'}}],
  requestBody:{required:true,content:{'application/json':{schema:object({revision:str,expectedStatus:{type:'string',enum:statuses},...approval.properties})}}},
  responses:{200:{description:'Full document with current status and durable facts: receipt (signature), sendReceipt (sentAt, sender, recipient and action), cancelReceipt (cancelledAt, cancelledBy, previousStatus and withdrawn). Each fact has its own id, documentId, revision and request key.'},
   400:{description:'Invalid expected status or key'},403:{description:'Missing proposal credential or matching human approval'},
   404:{description:'Document not found in this session'},409:{description:'Revision, reviewed status or idempotency key conflict'}}
 }}
}
paths['/v1/promise-payers'].post={
 summary:'Save a counterparty by name or UNP, optionally also as a payment recipient, after a human decision',
 description:'The default payer-only approval target uses promise-payer:create:. Setting purpose to payee requires payment-payee:create: and makes the saved recipient available in /v1/payees and /v1/drafts. Append the lowercase hex SHA-256 digest of the submitted UTF-8 name to either prefix. Equivalent names or identifiers return the saved identity. The name field accepts a name or UNP, optionally prefixed by УНП. This action creates no draft, payment or planned inflow.',
 parameters:[{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',pattern:'^[A-Za-z0-9_-]{8,100}$'}}],
 requestBody:{required:true,content:{'application/json':{schema:{...object({name:str,...approval.properties,purpose:{const:'payee'}}),required:['name','approval'],additionalProperties:false}}}},
 responses:{200:{description:'Saved counterparty, including idempotent and equivalent-name replays',content:{'application/json':{schema:{...object({payer:payerInfo,payee:{...object({id:{type:'string',pattern:'^p[0-9]+$'},...payerInfo.properties}),required:['id','name']}}),required:['payer']}}}},
   400:{description:'Invalid name, identifier or missing idempotency key'},403:{description:'Proposal credential and explicit human approval required'},409:{description:'Key already used for a different action'}}
}
writeFileSync('openapi.json',JSON.stringify({openapi:'3.1.0',info:{title:'Synthetic ИП bank',version:'1.0.0'},components:{schemas:{PaymentFunds:funds},securitySchemes:{bearer:{type:'http',scheme:'bearer'}}},security:[{bearer:[]}],paths},null,2)+'\n')
