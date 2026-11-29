export function fixtureModel(url, options) {
  const path = new URL(url).pathname
  if (path.endsWith('/key')) return Response.json({data:{limit:1,limit_remaining:1,limit_reset:null,include_byok_in_limit:true}})
  if (path.endsWith('/decisions')) return Response.json({answers:{intent:{type:'choice',choice:'other'}}})
  if (!path.endsWith('/chat/completions')) throw Error('Unexpected model request')
  const last = JSON.parse(options.body).messages.at(-1)
  if (last.role === 'tool') return Response.json({choices:[{message:{content:last.content}}]})
  const name = /баланс/i.test(last.content) ? 'accounts' : /истори/i.test(last.content) ? 'transactions' : 'propose'
  const args = name === 'propose' ? {accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:7500} : {}
  return Response.json({choices:[{message:{tool_calls:[{id:'fixture',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]})
}
