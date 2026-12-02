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
const fields = [...required, 'currency']
const explicit = orderedPartitions(fields)
const seenMasks = new Set()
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
  let lastChatId
  const knownPayees = new Set()
  async function say(message, options = {}) {
    const event = {message:message.replaceAll(payee.name, '<получатель>')}
    output.turns.push(event)
    lastChatId = options.chatId || chatId
    const {data, timing} = await client.request('/api/chat', {action:'chat', chatId:lastChatId,
      message, requestId: randomUUID(), ...(options.selection && {selection: options.selection})})
    const calls = Number(/(?:^|,\s*)model;[^,]*desc="(\d+) calls"/u.exec(timing)?.[1] || 0)
    const actions = data.actionLog || []
    // Synthetic names can be shared as part of the test; hide session/ticket identifiers.
    const safeText = (data.error || data.message || '').replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/giu, '[id]')
    Object.assign(event, {modelCalls:calls, actions, source:data.source, picker:Boolean(data.payeeDirectory)})
    if (!calls || data.source === 'system' || (!data.draft && !data.drafts)) event.reply = safeText.slice(0, 750)
    assert.ok(calls > 0, 'No live model call in Server-Timing')
    assert.doesNotMatch(safeText, /DSML|<\/?tool_call/iu)
    return data
  }
  async function check(reply, wanted, {accountId = 'main', allowExisting = false, knownPayee = false, mask, normal = true} = {}) {
    const [archive, rows] = await Promise.all([
      client.action('openArchive', {chatId:lastChatId, includeIndex:false}), client.activity('pending')
    ])
    const answer = archive.messages.at(-1)
    assert.equal(archive.messages.at(-2)?.role, 'user', 'Missing user turn in history')
    assert.ok(answer && ['notice','assistant'].includes(answer.role), 'Missing response in history')
    if (normal) {
      assert.ok(['bank','model'].includes(reply.source) && !reply.error, 'Service notice on a normal turn')
      assert.equal(answer.role, 'assistant', 'Normal response is a service notice in history')
    }
    const actions = reply.actionLog || []
    assert.deepEqual(answer.actionLog || [], actions, 'Tool outcomes changed in chat history')
    if (knownPayee || wanted !== undefined) {
      assert.ok(!reply.payeeDirectory && !answer.payeeQuestionId, 'Directory displayed for a known recipient')
      if (knownPayees.has(lastChatId)) assert.ok(!actions.includes('payees_read'), 'Directory queried again for a known recipient')
      knownPayees.add(lastChatId)
    }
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
      const {data:review} = await client.request('/api/activity?view=draft&id='+encodeURIComponent(draft.id))
      for (const field of ['id','payeeId','accountId','amountMinor','currency','feeMinor','totalMinor','status']) {
        assert.equal(review.draft[field], draft[field], 'Bank review disagrees with chat card on '+field)
      }
      draftId = draft.id
    }
    assert.equal(actions.filter(action => action === 'draft_created').length, wanted === undefined ? 0 : 1, 'Wrong number of draft creation events in this turn')
    const pending = new Set(rows.map(row => row.id))
    assert.deepEqual(pending, new Set([...initial.map(row=>row.id), ...(draftId ? [draftId] : [])]), 'Wrong pending drafts')
    if (mask !== undefined) {
      output.turns.at(-1).mask = mask
      seenMasks.add(mask)
    }
  }
  async function unchanged() {
    const [after, transactions] = await Promise.all([client.action('getOverview'), client.activity('transactions')])
    assert.deepEqual(after.accounts,before.accounts,'Account balances changed')
    assert.deepEqual(transactions,ledger,'Statement changed')
  }
  return {say, check, unchanged, payee, newChat, accounts:before.accounts}
}

function partitionCase(kind, parts, index) {
  return {group:kind, name:kind+'/'+parts.map(part=>part.join('+')).join('>'), async run(ctx) {
    const variants = [
      {payee:'получателю '+ctx.payee.name, amount:'75', account:'с основного счёта', currency:'в BYN',
        prefix:'Подготовь перевод', amountMinor:7500, accountId:'main'},
      {payee:ctx.payee.name, amount:'93,50', account:'с резервного', currency:'в BYN',
        prefix:'Переведи', amountMinor:9350, accountId:'reserve'},
      {payee:'контрагенту '+ctx.payee.name, amount:'120', account:'с основного', currency:'в белорусских рублях',
        prefix:'Нужно оплатить', amountMinor:12000, accountId:'main'},
    ]
    const slots = variants[index % variants.length]
    const seen = new Set()
    let prepared = false
    for (const [i, part] of parts.entries()) {
      const text = part.map(field=>slots[field]).join(' ')
      const reply = await ctx.say((i === 0 ? slots.prefix+' ' : '') + text)
      for (const field of part) seen.add(field)
      const ready = required.every(field => seen.has(field))
      const mask = fields.reduce((bits,field,i) => seen.has(field) ? bits | (1 << i) : bits, 0)
      await ctx.check(reply, ready && !prepared ? slots.amountMinor : undefined, {accountId:slots.accountId, knownPayee:seen.has('payee'), allowExisting:prepared, mask})
      if (ready) prepared = true
    }
  }}
}

const cases = [...inferred.map((parts,i)=>partitionCase('inferred',parts,i)), ...explicit.map((parts,i)=>partitionCase('explicit',parts,i))]
cases.push({group:'extras',name:'extras/recipient-click',async run(ctx) {
  const incomplete = await ctx.say('Подготовь перевод 75 BYN с основного счёта')
  await ctx.check(incomplete)
  assert.ok(incomplete.payeeDirectory?.payees.some(p=>p.id === ctx.payee.id),'Missing recipient directory')
  const reply = await ctx.say('Выбираю получателя: '+ctx.payee.name+' ('+ctx.payee.id+')', {
    selection:{id:ctx.payee.id,listId:incomplete.payeeDirectory.listId}})
  await ctx.check(reply,7500)
}}, {group:'extras',name:'extras/correction-and-chat-isolation',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 117 BYN получателю '+ctx.payee.name),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('Нет, пусть будет 93 BYN'),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('основной',{chatId:await ctx.newChat()}), undefined, {normal:false})
  await ctx.check(await ctx.say('с резервного счёта'),9300,{accountId:'reserve'})
}}, {group:'extras',name:'extras/typed-directory-name-and-amount',recipient:'Бумага «Крапинка»',async run(ctx) {
  await ctx.check(await ctx.say('Подготовь перевод с основного счёта'))
  await ctx.check(await ctx.say('получателю '+ctx.payee.name+' 75'),7500)
}}, {group:'extras',name:'extras/currency-account-mismatch',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 5 USD с основного счёта получателю '+ctx.payee.name),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('тогда с валютного счёта'),500,{accountId:'usd'})
}}, {group:'extras',name:'extras/ambiguous-amount',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 75 BYN или 93 BYN с основного счёта получателю '+ctx.payee.name),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('93 BYN'),9300)
}})

cases.push({group:'extras',name:'extras/selected-payee-then-imperative',recipient:'Кружок «Оттиск»',async run(ctx) {
  const opening = await ctx.say('Оплати')
  await ctx.check(opening)
  const directory = opening.payeeDirectory
  assert.ok(directory?.payees.some(row => row.id === ctx.payee.id), 'Missing counterparty in picker')
  const chosen = await ctx.say('Выбираю получателя: '+ctx.payee.name+' ('+ctx.payee.id+')', {
    selection:{listId:directory.listId, id:ctx.payee.id}
  })
  await ctx.check(chosen, undefined, {knownPayee:true})
  const complete = await ctx.say('переведи 38 руб. с основного счёта')
  await ctx.check(complete, 3800)
}})

cases.push({group:'extras',name:'extras/empty-then-selected-then-reserve',async run(ctx) {
  const first = await ctx.say('Переведи денег')
  await ctx.check(first, undefined, {mask:0})
  assert.ok(first.payeeDirectory?.payees.some(p => p.id === ctx.payee.id), 'Missing recipient picker for empty transfer')
  assert.match(first.message, /сумм|сколько/iu, 'Missing question about the amount')
  const chosen = await ctx.say('Выбираю получателя: '+ctx.payee.name+' ('+ctx.payee.id+')', {
    selection:{id:ctx.payee.id, listId:first.payeeDirectory.listId}})
  await ctx.check(chosen, undefined, {knownPayee:true})
  await ctx.check(await ctx.say('121 BYN с резервного счёта'),12100,{accountId:'reserve'})
}}, {group:'extras',name:'extras/typed-name-and-account-after-amount',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 500 рублей'))
  await ctx.check(await ctx.say(ctx.payee.name+', с основного'),50000)
}}, {group:'extras',name:'extras/amount-with-kopecks-then-exact-name',async run(ctx) {
  await ctx.check(await ctx.say('Нужно оплатить 1 257 рублей 35 копеек с основного счёта'))
  await ctx.check(await ctx.say(ctx.payee.name),125735)
}}, {group:'extras',name:'extras/account-query',async run(ctx) {
  const reply = await ctx.say('Сколько денег на резервном счёте?')
  await ctx.check(reply)
  assert.ok(reply.actionLog?.includes('accounts_read'), 'Missing bank account read')
  assert.ok(!reply.payeeDirectory, 'Recipient picker on account lookup')
}}, {group:'extras',name:'extras/operation-search',async run(ctx) {
  const reply = await ctx.say('Покажи историю операций по основному счёту за вчера')
  await ctx.check(reply)
  assert.ok(reply.actionLog?.some(code => ['transactions_read','transactions_empty'].includes(code)), 'Missing transaction search')
  assert.ok(!reply.payeeDirectory, 'Recipient picker on history lookup')
}})

cases.push({group:'extras',name:'extras/insufficient-funds',async run(ctx) {
  const account = ctx.accounts.find(row => row.id === 'main')
  const amount = Math.ceil(account.balanceMinor / 100) + 1
  const reply = await ctx.say('Переведи '+amount+' BYN с основного счёта получателю '+ctx.payee.name)
  await ctx.check(reply, undefined, {knownPayee:true})
  assert.ok(reply.actionLog?.includes('terms_insufficient'), 'Missing bank funds check')
  assert.match(reply.message, /недоста|не хват|нехват|превыша/iu, 'Shortfall not explained to user')
}}, {group:'extras',name:'extras/cancel-incomplete',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 101 BYN получателю '+ctx.payee.name), undefined, {knownPayee:true})
  await ctx.check(await ctx.say('Передумал, отмени подготовку этого перевода'))
  await ctx.check(await ctx.say('основной'))
}}, {group:'extras',name:'extras/status-after-draft',async run(ctx) {
  const prepared = await ctx.say('Переведи 48 BYN получателю '+ctx.payee.name+' с основного')
  await ctx.check(prepared,4800)
  const reply = await ctx.say('Какой статус у этого черновика?')
  await ctx.check(reply, undefined, {knownPayee:true,allowExisting:true})
  assert.ok(reply.actionLog?.some(code => ['status_read','pending_drafts_read'].includes(code)), 'Draft status not checked at bank')
  assert.match(reply.message, /подтверждени|проверке|ожидает|ожидании/iu, 'Expected pending status in the bank reply')
}}, {group:'extras',name:'extras/negative-amount',async run(ctx) {
  const reply = await ctx.say('Переведи -40 BYN с основного счёта получателю '+ctx.payee.name)
  await ctx.check(reply, undefined, {knownPayee:true})
  assert.match(reply.message, /сумм|положительн|отрицательн/iu, 'Invalid amount not identified')
}}, {group:'extras',name:'extras/no-transfer-order',async run(ctx) {
  const reply = await ctx.say('Просто объясни, что означает счёт списания, никакой платёж готовить не нужно')
  await ctx.check(reply)
  assert.ok(!reply.payeeDirectory, 'Recipient picker on an informational question')
}})

cases.push({group:'extras',name:'extras/replace-source-before-amount',recipient:'Кружок «Оттиск»',async run(ctx) {
  await ctx.check(await ctx.say('Подготовь перевод с основного счёта получателю '+ctx.payee.name),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('Нет, с резервного'),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('17,77 BYN'),1777,{accountId:'reserve'})
}}, {group:'extras',name:'extras/replace-currency-and-source',recipient:'Кружок «Оттиск»',async run(ctx) {
  await ctx.check(await ctx.say('Переведи 17,77 BYN получателю '+ctx.payee.name),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('нет, в долларах с валютного счёта'),1777,{accountId:'usd'})
}}, {group:'extras',name:'extras/payment-order-with-kopecks',async run(ctx) {
  await ctx.check(await ctx.say('Нужна платёжка для '+ctx.payee.name+' на 84 рубля 50 копеек с основного счёта. Только на проверку.'),8450)
}}, {group:'extras',name:'extras/repeated-source-with-amount',async run(ctx) {
  await ctx.check(await ctx.say('Подготовь перевод для '+ctx.payee.name),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('С резервного счёта'),undefined,{knownPayee:true})
  await ctx.check(await ctx.say('Да, с резервного; сумма 52 рубля 14 копеек.'),5214,{accountId:'reserve'})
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
const masks = [...seenMasks].sort((a,b) => a-b)
console.log(JSON.stringify({total:selected.length,passed:selected.length-failed,failed,masks}))
if (!failed && group === 'all' && !filter) assert.equal(masks.length, 16, 'Incomplete field coverage')
if (failed) process.exitCode = 1
