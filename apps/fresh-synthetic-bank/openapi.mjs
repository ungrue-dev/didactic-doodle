import {writeFileSync} from 'node:fs'
const object=(properties)=>({type:'object',required:Object.keys(properties),properties})
const str={type:'string'}, amount={type:'integer',minimum:1,maximum:1000000000}
const approval=object({approval:object({expires:{type:'integer',description:'Unix milliseconds; up to five minutes ahead'},signature:str})})
const payment=object({accountId:{enum:['main']},payeeId:str,currency:{enum:['BYN']},amountMinor:amount})
const paths={}
for(const [method,path,summary,input] of [
 ['post','sessions','Create session with service bearer'],
 ['get','accounts','Read customer and BYN balance'],['get','transactions','Read newest-first history'],['get','payees','Read synthetic counterparties'],
 ['post','drafts','Create immutable payment terms',payment],['get','drafts/{id}','Read draft'],
 ['post','drafts/{id}/confirm','Confirm and return receipt',approval],['post','drafts/{id}/cancel','Cancel pending draft'],
 ['get','receipts/{id}','Read receipt'],['post','demo/incoming','Generate an explicitly approved synthetic deposit',approval]
]){
 const parameters=[]
 if(path.includes('{id}'))parameters.push({name:'id',in:'path',required:true,schema:str})
 if(input===approval)parameters.push({name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',pattern:'^[A-Za-z0-9_-]{8,100}$'}})
 if(path==='transactions')for(const [name,schema] of [['direction',{enum:['incoming','outgoing']}],['payeeId',str]])parameters.push({name,in:'query',schema})
 const op={summary,parameters,responses:{[method==='post' && ['sessions','drafts'].includes(path)?201:200]:{description:summary},default:{description:'JSON error code'}}}
 if(input)op.requestBody={required:true,content:{'application/json':{schema:input}}}
 paths['/v1/'+path]={[method]:op}
}
writeFileSync('openapi.json',JSON.stringify({openapi:'3.1.0',info:{title:'Synthetic ИП bank',version:'1.0.0'},components:{securitySchemes:{bearer:{type:'http',scheme:'bearer'}}},security:[{bearer:[]}],paths},null,2)+'\n')
