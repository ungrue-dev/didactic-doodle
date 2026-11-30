export function fixtureModel(url, options) {
  const path = new URL(url).pathname
  if (path.endsWith('/key')) return Response.json({data:{limit:1,limit_remaining:1,limit_reset:null,include_byok_in_limit:true}})
  if (path.endsWith('/decisions')) return Response.json({answers:{intent:{type:'choice',choice:'other'}}})
  if (!path.endsWith('/chat/completions')) throw Error('Unexpected model request')
  const last = JSON.parse(options.body).messages.at(-1)
  if(/^мастерская \d{3}$/iu.test(last.content))return Response.json({choices:[{message:{tool_calls:[{id:'selected',type:'function',function:{name:'propose',arguments:JSON.stringify({accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:10000})}}]}}]})
  if (last.role === 'tool') return Response.json({choices:[{message:{content:last.content}}]})
  if(last.content==='Два перевода с основного: получателю p0 10 BYN и получателю p1 20 BYN')return Response.json({choices:[{message:{tool_calls:['p0','p1'].map((payeeId,i)=>({
    id:'batch'+i,type:'function',function:{name:'propose',arguments:JSON.stringify({accountId:'main',payeeId,currency:'BYN',amountMinor:(i+1)*1000})}
  }))}}]})
  if(last.content==='Перевод 10 USD получателю p0')return Response.json({choices:[{message:{tool_calls:[{id:'usd',type:'function',function:{name:'propose',arguments:JSON.stringify({accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:1000})}}]}}]})
  if(last.content.includes('Проверка разметки')) return Response.json({choices:[{message:{content:'**Жирный** *курсив*\n- `код`\n1. [Ссылка](https://example.org) [опасная](javascript:void) <img src=x>'}}]})
  const name = /баланс/i.test(last.content) ? 'accounts' : /истори/i.test(last.content) ? 'transactions' : 'propose'
  const args = name === 'propose' ? {accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:7500} : {}
  return Response.json({choices:[{message:{tool_calls:[{id:'fixture',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]})
}
