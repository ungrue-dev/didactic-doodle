import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'

// Opt-in integration test. Each case opens its own demo bank session and sends real model requests.
const origin = process.env.DEMO_APP_ORIGIN
assert.ok(origin, 'Set DEMO_APP_ORIGIN to the deployed demo')
const group = process.env.MATRIX_GROUP || 'all'
assert.ok(['all', 'inferred', 'explicit', 'extras'].includes(group), 'Unknown MATRIX_GROUP')
const filter = process.env.MATRIX_CASE
const concurrency = Number(process.env.MATRIX_CONCURRENCY || 4)
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 6, 'Set concurrency between 1 and 6')

function orderedPartitions(fields) {
  if (!fields.length) return [[]]
  const partitions = []
  for (let mask = 1; mask < 2 ** fields.length; mask++) {
    const current = fields.filter((_, i) => mask & (1 << i))
    const remaining = fields.filter((_, i) => !(mask & (1 << i)))
    for (const rest of orderedPartitions(remaining)) partitions.push([current, ...rest])
  }
  return partitions
}
const required = ['payee', 'amount', 'account']
const inferred = orderedPartitions(required)
const explicit = orderedPartitions([...required, 'currency'])
assert.equal(inferred.length, 13)
assert.equal(explicit.length, 75)

function session() {
  const cookies = new Map()
  async function request(path, data) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(new URL(path, origin), {
        method: data ? 'POST' : 'GET', redirect: 'error',
        headers: {origin, 'content-type': 'application/json', cookie: [...cookies].map(([k, v]) => k+'='+v).join('; ')},
        body: JSON.stringify(data),
      })
      for (const header of response.headers.getSetCookie()) {
        const pair = header.split(';')[0], separator = pair.indexOf('=')
        cookies.set(pair.slice(0, separator), pair.slice(separator+1))
      }
      if (response.status === 429 && attempt < 2) {
        const secs = Number(response.headers.get('retry-after')) || 5 * (attempt+1)
        if (secs <= 120) {
          await response.arrayBuffer()
          await delay(1000 * secs)
          continue
        }
      }
      if (!response.ok) {
        const problem = await response.json().catch(() => ({}))
        const code = typeof problem.code === 'string' && /^[a-z_]{1,60}$/u.test(problem.code) ? ' ('+problem.code+')' : ''
        const failure = new Error('HTTP '+response.status+code+' for '+(data?.action || path))
        failure.diagnostics = {request:response.headers.get('x-vercel-id'),timing:response.headers.get('server-timing')}
        throw failure
      }
      return {data: await response.json(), timing: response.headers.get('server-timing') || ''}
    }
  }
  const action = async (action, fields) => (await request('/api/chat', {action, ...fields})).data
  const activity = async view => (await request('/api/activity?view='+view)).data[view]
  return {request, action, activity}
}

async function begin(output, recipientName) {
  const client = session()
  const before = await client.action('getOverview')
  const [initial, ledger] = await Promise.all([client.activity('pending'), client.activity('transactions')])
  const payeeTx = ledger.find(t => recipientName ? t.payeeName === recipientName : t.payeeName?.startsWith('Типография «Демо-'))
  assert.ok(payeeTx, 'Expected recipient missing from the bank statement')
  const payee = {id: payeeTx.payeeId, name: payeeTx.payeeName}
  const newChat = async () => (await client.action('newChat')).chat.id
  const chatId = await newChat()
  let draftId
  async function say(message, options = {}) {
    const event = {message:message.replaceAll(payee.name, '<получатель>')}
    output.turns.push(event)
    const {data, timing} = await client.request('/api/chat', {action:'chat', chatId: options.chatId || chatId,
      message, requestId: randomUUID(), ...(options.selection && {selection: options.selection})})
    const calls = Number(/(?:^|,\s*)model;[^,]*desc="(\d+) calls"/u.exec(timing)?.[1] || 0)
    const actions = data.actionLog || []
    // Synthetic names can be shared as part of the test; hide session/ticket identifiers.
    const safeText = (data.error || data.message || '').replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/giu, '[id]')
    Object.assign(event, {modelCalls:calls, actions, source:data.source})
    if (!calls || data.source === 'system' || (!data.draft && !data.drafts)) event.reply = safeText.slice(0, 750)
    assert.ok(calls > 0, 'No live model call in Server-Timing')
    assert.doesNotMatch(safeText, /DSML|<\/?tool_call/iu)
    return data
  }
  async function check(reply, wanted, accountId = 'main', allowExisting = false) {
    const cards = reply.draft ? [reply] : reply.drafts || []
    if (wanted === undefined) {
      if (allowExisting && cards.length) {
        assert.equal(cards.length, 1, 'Multiple cards after transfer was already complete')
        assert.equal(cards[0].draft.id, draftId, 'Duplicate card after transfer was already complete')
      } else {
        assert.equal(cards.length, 0, 'Unexpected card before terms were complete')
      }
    } else {
      assert.equal(cards.length, 1, 'Expected one bank-backed card')
      const {draft, ticket} = cards[0]
      const text = (reply.message || reply.error || '').replaceAll('*','')
      assert.doesNotMatch(text, /(?:какую сумму (?:перевести|указать)|в какой валюте (?:перевести|нужно|сделать)|с какого сч[её]та (?:списать|перевести)|кому (?:перевести|отправить))[^.!?]{0,80}\?/iu,
        'The answer asks again for a known field alongside the bank card')
      const account = before.accounts.find(row=>row.id === accountId)
      assert.ok(account, 'Expected source account missing from the bank')
      assert.deepEqual([draft.payeeId, draft.accountId, draft.amountMinor, draft.currency, draft.status],
        [payee.id, accountId, wanted, account.currency, 'pending'], 'Incorrect bank draft')
      assert.ok(ticket && reply.actionLog?.includes('draft_created'), 'Missing ticket or draft creation tool event')
      draftId = draft.id
    }
    const pending = new Set((await client.activity('pending')).map(row => row.id))
    assert.deepEqual(pending, new Set([...initial.map(row=>row.id), ...(draftId ? [draftId] : [])]), 'Wrong pending drafts')
  }
  async function unchanged() {
    const [after, transactions] = await Promise.all([client.action('getOverview'), client.activity('transactions')])
    assert.deepEqual(after.accounts,before.accounts,'Account balances changed')
    assert.deepEqual(transactions,ledger,'Statement changed')
  }
  return {say, check, unchanged, payee, newChat}
}

function partitionCase(kind, parts) {
  return {group:kind, name:kind+'/'+parts.map(part=>part.join('+')).join('>'), async run(ctx) {
    const slots = {payee:'получателю '+ctx.payee.name, amount:'75', account:'с основного счёта', currency:'в BYN'}
    const seen = new Set()
    let prepared = false
    for (const [i, part] of parts.entries()) {
      const text = part.map(field=>slots[field]).join(' ')
      const reply = await ctx.say((i === 0 ? 'Подготовь перевод ' : '') + text)
      for (const field of part) seen.add(field)
      const ready = required.every(field => seen.has(field))
      await ctx.check(reply, ready && !prepared ? 7500 : undefined, 'main', prepared)
      if (ready) prepared = true
    }
  }}
}

const cases = [...inferred.map(parts=>partitionCase('inferred', parts)), ...explicit.map(parts=>partitionCase('explicit', parts))]
cases.push({group:'extras',name:'extras/recipient-click',async run(ctx) {
  const incomplete = await ctx.say('Подготовь перевод 75 BYN с основного счёта')
  await ctx.check(incomplete)
  assert.ok(incomplete.payeeDirectory?.payees.some(p=>p.id === ctx.payee.id),'Missing recipient directory')
  const reply = await ctx.say('Выбираю получателя: '+ctx.payee.name+' ('+ctx.payee.id+')', {
    selection:{id:ctx.payee.id,listId:incomplete.payeeDirectory.listId}})
  await ctx.check(reply,7500)
}}, {group:'extras',name:'extras/correction-and-chat-isolation',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 117 BYN получателю '+ctx.payee.name))
  await ctx.check(await ctx.say('Нет, пусть будет 93 BYN'))
  await ctx.check(await ctx.say('основной',{chatId:await ctx.newChat()}))
  await ctx.check(await ctx.say('с резервного счёта'),9300,'reserve')
}}, {group:'extras',name:'extras/typed-directory-name-and-amount',recipient:'Бумага «Крапинка»',async run(ctx) {
  await ctx.check(await ctx.say('Подготовь перевод с основного счёта'))
  await ctx.check(await ctx.say('получателю '+ctx.payee.name+' 75'),7500)
}}, {group:'extras',name:'extras/currency-account-mismatch',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 5 USD с основного счёта получателю '+ctx.payee.name))
  await ctx.check(await ctx.say('тогда с валютного счёта'),500,'usd')
}}, {group:'extras',name:'extras/ambiguous-amount',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 75 BYN или 93 BYN с основного счёта получателю '+ctx.payee.name))
  await ctx.check(await ctx.say('93 BYN'),9300)
}})

const selected = cases.filter(spec=>(group === 'all' || group === spec.group) && (!filter || spec.name === filter))
assert.ok(selected.length, 'No cases match the given MATRIX_CASE and MATRIX_GROUP')
let next = 0
let failed = 0
async function worker() {
  while (next < selected.length) {
    const spec = selected[next++]
    const output = {case:spec.name,turns:[]}
    let ctx
    try {
      ctx = await begin(output, spec.recipient)
      await spec.run(ctx)
    } catch (error) {
      output.error = error.message.split('\n')[0]
      if (error.diagnostics) output.diagnostics = error.diagnostics
    }
    if (ctx) {
      try { await ctx.unchanged() } catch (error) { output.stateError = error.message.split('\n')[0] }
    }
    output.ok = !output.error && !output.stateError
    if (!output.ok) failed++
    console.log(JSON.stringify(output))
  }
}
await Promise.all(Array.from({length:Math.min(concurrency,selected.length)},worker))
console.log(JSON.stringify({total:selected.length,passed:selected.length-failed,failed}))
if (failed) process.exitCode = 1
