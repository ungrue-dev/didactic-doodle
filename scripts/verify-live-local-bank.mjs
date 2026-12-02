// Run explicitly from a Preview build or a local checkout. Nothing is deployed by this script.
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {makeActivity} from '../apps/bot/api/activity.js'
import {makeHandler} from '../apps/bot/api/chat.js'
import {boundedJson} from '../apps/bot/guards.js'
import {bank} from '../apps/fresh-synthetic-bank/bank.mjs'
import {fixtureRedis} from './fixture-redis.mjs'

const usage = 'node scripts/verify-live-local-bank.mjs --check | --live [--case extras/replace-source-before-amount | --group inferred|explicit|extras] [--concurrency 1..6]'
const options = {check:{type:'boolean'},live:{type:'boolean'},help:{type:'boolean'},case:{type:'string'},group:{type:'string'},concurrency:{type:'string'}}
const secret = () => randomBytes(32).toString('hex')
const allowedModelUrls = new Set(['https://openrouter.ai/api/alpha/decisions','https://openrouter.ai/api/v1/chat/completions'])
const caseId = /^(?:inferred|explicit|extras)\/[a-z][a-z+>\-]{0,100}$/u

async function listen(server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return 'http://127.0.0.1:'+server.address().port
}

async function runMatrix(origin, options) {
  // The HTTP client never needs build credentials. Its detailed transcript stays in this pipe.
  const child = spawn(process.execPath,[fileURLToPath(new URL('./deployment-transfer-matrix.mjs',import.meta.url))],{
    env:{DEMO_APP_ORIGIN:origin,MATRIX_CONCURRENCY:options.concurrency || '4',MATRIX_GROUP:options.group || 'all',MATRIX_CASE:options.case || ''},
    stdio:['ignore','pipe','ignore'],
  })
  const done = once(child,'close')
  let passed=0, failed=0, summary
  try {
    for await(const line of createInterface({input:child.stdout,crlfDelay:Infinity})) {
      const record=JSON.parse(line)
      if(record.case && caseId.test(record.case) && typeof record.ok==='boolean' && Array.isArray(record.turns)) {
        let modelCalls=0, actions=0, cards=0
        for(const turn of record.turns) {
          modelCalls+=Number.isSafeInteger(turn.modelCalls)?turn.modelCalls:0
          actions+=turn.actions?.length || 0
          cards+=turn.actions?.filter(action=>action==='draft_created').length || 0
        }
        if(record.ok)passed++;else failed++
        console.log(JSON.stringify({id:record.case,ok:record.ok,turns:record.turns.length,modelCalls,actions,bankVerifiedCards:record.ok?cards:null}))
      } else if(Number.isSafeInteger(record.total)) {
        summary=record
      } else {
        throw Error('Invalid matrix output')
      }
    }
  } finally {
    if(!child.stdout.readableEnded)child.kill()
  }
  const [code]=await done
  return {ok:code===0 && passed>0 && failed===0 && summary?.passed===passed && summary?.total===passed,passed,failed}
}

async function main() {
  let args
  try { args=parseArgs({options}).values } catch { console.error(usage);return false }
  if(args.help){console.log(usage);return true}
  if(args.live===args.check || (args.check && (args.case || args.group || args.concurrency)) ||
    (args.case && (!caseId.test(args.case) || args.group)) || (args.group && !['inferred','explicit','extras'].includes(args.group)) ||
    (args.concurrency && !/^[1-6]$/u.test(args.concurrency))){console.error(usage);return false}
  if(process.env.TEST_REDIS_PORT){console.error('Unset TEST_REDIS_PORT to use the in-memory history fixture.');return false}
  if(args.live && process.env.VERCEL_ENV && process.env.VERCEL_ENV!=='preview'){
    console.error('Use a Preview build or a local checkout for this command.');return false
  }
  const key=args.live && (process.env.OPENROUTER_API_KEY?.trim() || process.env.OPEN_ROUTER_API_KEY?.trim())
  if(args.live && !key){console.error('OpenRouter key missing for live verification.');return false}
  const redis=fixtureRedis()
  const env={...redis.env,SESSION_DB:':memory:',SESSION_SECRET:secret(),BANK_SERVICE_KEY:secret(),BANK_APPROVAL_KEY:secret(),NODE_ENV:'production',OPENROUTER_API_KEY:key || ''}
  const ledger=bank({filename:':memory:',serviceKey:env.BANK_SERVICE_KEY,approvalKey:env.BANK_APPROVAL_KEY})
  const jev={ok:0,degraded:0,skipped:0}
  const toolsObserved=Object.fromEntries(['propose','proposeBatch','collect','payees'].map(name=>
    [name,{required:0,matched:0,otherReply:0,upstreamError:0}]))
  const request=async(input,init)=>{
    const url=new URL(input)
    if(url.href===redis.url+'/')return redis.request(init)
    if(url.origin!==env.BANK_URL && !(args.live && allowedModelUrls.has(url.href)))throw Error('Unexpected request destination')
    const response=await fetch(url,{...init,redirect:'error'})
    if(url.href==='https://openrouter.ai/api/v1/chat/completions'){
      const name=JSON.parse(init.body).tool_choice?.function?.name
      if(Object.hasOwn(toolsObserved,name)){
        const counts=toolsObserved[name]
        counts.required++
        if(response.ok){
          const completion=await boundedJson(response.clone(),64000).catch(()=>null)
          const calls=completion?.choices?.[0]?.message?.tool_calls
          if(calls?.length===1 && calls[0]?.function?.name===name)counts.matched++
          else counts.otherReply++
        }else counts.upstreamError++
      }
    }
    return response
  }
  const chat=makeHandler(env,request),activity=makeActivity(env,request)
  const server=createServer((req,res)=>{
    res.once('finish',()=>{
      const status=/\bjev;[^,]*desc="(ok|degraded|skipped)\b/u.exec(res.getHeader('server-timing') || '')?.[1]
      if(status)jev[status]++
    })
    if(req.url==='/api/chat')return chat(req,res)
    if(req.url.startsWith('/api/activity?'))return activity(req,res)
    res.writeHead(404).end()
  })
  try {
    env.BANK_URL=await listen(ledger)
    env.APP_ORIGIN=await listen(server)
    if(args.check){
      const action=async action=>{
        const response=await fetch(env.APP_ORIGIN+'/api/chat',{method:'POST',headers:{origin:env.APP_ORIGIN,'content-type':'application/json'},body:JSON.stringify({action})})
        if(!response.ok)throw Error('Local service check failed')
        return response.json()
      }
      const [overview,history]=await Promise.all([action('getOverview'),action('newChat')])
      const ok=Array.isArray(overview.accounts) && overview.accounts.length>0 && Boolean(history.chat?.id)
      console.log(JSON.stringify({id:'local-bank-and-history',ok,modelCalls:0}));return ok
    }
    const matrix=await runMatrix(env.APP_ORIGIN,args)
    const ok=matrix.ok && jev.ok>0 && jev.skipped===0
    console.log(JSON.stringify({id:'live-matrix',...matrix,ok,jev,toolsObserved}));return ok
  } finally {
    await Promise.all([server,ledger].filter(s=>s.listening).map(s=>new Promise(done=>s.close(done))))
    await redis.expire()
  }
}

try {if(!await main())process.exitCode=1} catch {console.error('Local verification failed to run.');process.exitCode=1}
