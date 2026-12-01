import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {fixtureRedis} from './fixture-redis.mjs'
const secret = () => randomBytes(32).toString('hex')
function entry(directory, relative) {
  return directory ? pathToFileURL(resolve(directory, relative)) : null
}
export async function start(port = 0, {model, seed, redis=fixtureRedis()} = {}) {
  const bankDir = process.env.LOCAL_BANK_DIR
  const botDir = process.env.LOCAL_BOT_DIR
  const {bank} = await import(entry(bankDir, 'bank.mjs') ?? '../apps/fresh-synthetic-bank/bank.mjs')
  const {app} = await import(entry(botDir, 'server.js') ?? '../apps/bot/server.js')
  const {makeHandler} = await import(entry(botDir, 'api/chat.js') ?? '../apps/bot/api/chat.js')
  const {makeVoice} = await import(entry(botDir,'api/voice.js') ?? '../apps/bot/api/voice.js')
  const {makeActivity} = await import(entry(botDir,'api/activity.js') ?? '../apps/bot/api/activity.js')
  const serviceKey = secret()
  const approvalKey = secret()
  const banking = bank({filename: ':memory:', serviceKey, approvalKey, seed})
  const env = {SESSION_DB:":memory:", BANK_SERVICE_KEY:serviceKey, BANK_APPROVAL_KEY:approvalKey, SESSION_SECRET:secret()}
  Object.assign(env,redis.env)
  if (model) Object.assign(env, {OPENROUTER_API_KEY:'local-fixture', ALLOWED_KEY_CAP_USD:'1'})
  const request = (url, options) => {
    if (url===redis.url)return redis.request(options)
    if (new URL(url).origin === env.BANK_URL) return fetch(url,options)
    if (model && new URL(url).origin === 'https://openrouter.ai') return model(url,options)
    throw Error('External calls disabled in local runner')
  }
  const bot = app(makeHandler(env, request),makeActivity(env, request),makeVoice(env, request))
  const close = () => Promise.all([bot, banking].filter(s => s.listening).map(s => new Promise(r => s.close(r))))
  async function listen(server, port) {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port
  }
  try {
    env.BANK_URL = await listen(banking, 0)
    env.APP_ORIGIN = await listen(bot, port)
    return {url:env.APP_ORIGIN, close}
  } catch (error) {
    await close()
    throw error
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const demo = await start(Number(process.env.PORT ?? 3000))
  console.log(demo.url)
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, demo.close)
}
