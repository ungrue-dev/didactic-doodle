import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// An explicit run uses the deployed model and its configured OpenRouter budget.
const origin = process.env.DEMO_APP_ORIGIN
assert.ok(origin, 'Set DEMO_APP_ORIGIN to the deployed demo.')
const cookies = new Map()

async function request(path, body, inspectHeaders) {
  const headers = { origin, 'content-type': 'application/json' }
  if (cookies.size) headers.cookie = [...cookies].map(([key, value]) => key + '=' + value).join('; ')
  const response = await fetch(new URL(path, origin), {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
    redirect: 'error', ...(body?.action === 'chat' ? {} : {signal: AbortSignal.timeout(40_000)}),
  })
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';')[0], separator = pair.indexOf('=')
    cookies.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
  inspectHeaders?.(response.headers)
  const data = await response.json()
  assert.equal(response.status, 200, data.code || data.error || path)
  return data
}
const action = (action, fields = {}) => request('/api/chat', { action, ...fields })
const activity = async view => (await request('/api/activity?view=' + view))[view]
const newChat = async () => (await action('newChat')).chat.id

async function askResult(chatId, message, event) {
  const result = await action('chat', { chatId, message, requestId: randomUUID() })
  assert.equal(result.source, 'model')
  assert.ok(result.message?.trim())
  assert.doesNotMatch(result.message, /DSML|<\/?tool_call/iu)
  if (event) assert.ok(result.actionLog?.includes(event), `Expected ${event}, got ${JSON.stringify(result.actionLog)}`)
  return result
}
const ask = async (chatId, message, event) => (await askResult(chatId, message, event)).message

function mentionsMoney(text, minor) {
  const ungrouped = text.replace(/\*+/gu, '')
    .replace(/(?<=[\p{L}\d)])\s+—\s+(?=\d)/gu, ' ')
    .replace(/(?:минус\s+|[−–—-]\s*)(?=\d)/giu, '-')
    .replace(/(?<=\d)[\u00a0\u202f ](?=\d{3}(?:\D|$))/gu, '')
  const numbers = ungrouped.match(/-?\d+(?:[.,]\d+)?/gu) || []
  return numbers.some(value => Math.round(Number(value.replace(',', '.')) * 100) === minor)
}

test('Russian amounts keep their sign after a label or a sentence dash', () => {
  assert.ok(mentionsMoney('Поступления за неделю — 1 350,00 BYN.', 135000))
  assert.ok(mentionsMoney('Остаток составит **−756,75 BYN**.', -75675))
  assert.ok(mentionsMoney('Прогноз составит **– 498,86 BYN**.', -49886))
  assert.ok(mentionsMoney('Ожидается минус 398,82 BYN.', -39882))
  assert.ok(!mentionsMoney('Ожидается минус 398,82 BYN.', 39882))
})

test('Every open account has its own monthly balance, posted movements and projected close', async () => {
  const {accounts, monthlyCashflow: flow} = await action('getOverview')
  const transactions = await activity('transactions')
  const receipts = await activity('receipts')
  const {records} = await action('listPromises')
  const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: flow.zone})
  const totalsDebited = new Map(receipts.filter(r => r.transaction && Number.isSafeInteger(r.totalMinor))
    .map(r => [r.transaction.id, r.totalMinor]))
  const lastDay = Number(flow.endInclusive.slice(-2))
  const accountIds = accounts.map(account => account.id).sort()
  assert.deepEqual(flow.accounts.map(line => line.accountId).sort(), accountIds)
  for (const plan of records) {
    const account = accounts.find(row => row.id === plan.accountId)
    assert.ok(account, 'Every plan must name an account available in this session')
    assert.equal(account.currency, plan.currency)
  }
  assert.equal(flow.zone, 'Europe/Minsk')
  for (const account of accounts) {
    const series = flow.accounts.find(line => line.accountId === account.id)
    assert.equal(series.currency, account.currency)
    assert.equal(series.accountName, account.name)
    assert.equal(series.currentBalanceMinor, account.balanceMinor)
    assert.equal(series.days.length, lastDay)
    const current = series.days.findIndex(day => day.date === flow.today)
    assert.ok(current >= 0)
    let balance = account.balanceMinor
    for (let i = current; i >= 0; i--) {
      const day = series.days[i]
      const posted = transactions.filter(tx => tx.accountId === account.id && calendar.format(new Date(tx.at)) === day.date)
      let income = 0, outflow = 0
      for (const tx of posted) {
        if (tx.direction === 'incoming') income += tx.amountMinor
        if (tx.direction === 'outgoing') outflow += totalsDebited.get(tx.id) ?? (tx.amountMinor + (tx.feeMinor ?? 0))
      }
      assert.equal(day.actualIncomingMinor, income)
      assert.equal(day.actualOutgoingMinor, outflow)
      assert.equal(day.actualCloseMinor, balance)
      balance -= income - outflow
    }
    balance = account.balanceMinor
    for (const day of series.days.slice(current)) {
      const expected = records.filter(p => p.status === 'open' && !p.transactionId && p.dueDate === day.date
        && p.currency === account.currency && p.accountId === account.id)
        .reduce((sum, p) => sum + p.amountMinor, 0)
      assert.equal(day.expectedIncomingMinor, expected)
      assert.ok(Number.isSafeInteger(day.estimatedOutgoingMinor) && day.estimatedOutgoingMinor >= 0)
      balance += expected - day.estimatedOutgoingMinor
      assert.equal(day.projectedCloseMinor, balance)
    }
  }
  const unassigned = new Map(flow.unassigned.map(row => [row.currency, row.expectedIncomingMinor]))
  const expectedUnassigned = new Map()
  for (const p of records) if (!p.accountId && p.status === 'open' && !p.transactionId && p.dueDate >= flow.today && p.dueDate <= flow.endInclusive) {
    expectedUnassigned.set(p.currency, (expectedUnassigned.get(p.currency) ?? 0) + p.amountMinor)
  }
  assert.deepEqual(unassigned, expectedUnassigned)
})

test('Live assistant handles incomplete payments and an empty statement search', async t => {
  const {accounts} = await action('getOverview')
  const initialPending = await activity('pending'), initialLedger = await activity('transactions')
  async function askFresh(message) {
    const chatId = await newChat()
    let timing = ''
    const reply = await request('/api/chat', {action:'chat', chatId, message, requestId:randomUUID()},
      headers => { timing = headers.get('server-timing') || '' })
    assert.match(timing, /(?:^|,\s*)model;[^,]*desc="[1-9]\d* calls?"/u)
    assert.ok(!reply.draft && !reply.drafts?.length, 'An incomplete request produced a payment')
    return reply
  }
  function paymentQuestion(reply) {
    assert.ok(reply.actionLog?.includes('terms_incomplete'), 'The bank must verify that the order is incomplete')
    assert.ok(['model','bank'].includes(reply.source), reply.error)
    assert.equal(reply.error, undefined)
    return reply.message
  }
  await t.test('Asks for recipient and amount when neither was provided', async () => {
    const reply = await askFresh('Переведи денег')
    assert.match(paymentQuestion(reply), /сумм|сколько/iu)
    assert.ok(reply.payeeDirectory?.payees.length)
    assert.match(paymentQuestion(reply), /кому|получател|контрагент/iu)
  })
  await t.test('Asks to correct a negative amount', async () => {
    const reply = await askFresh('Переведи -42 BYN с основного счёта получателю Бумага «Крапинка»')
    assert.match(paymentQuestion(reply), /сумм|положительн|больше нуля/iu)
  })
  await t.test('Opens the directory when only the recipient is missing', async () => {
    const reply = await askFresh('Переведи 15 BYN с основного счёта')
    assert.ok(reply.payeeDirectory?.payees.length)
    assert.match(paymentQuestion(reply), /кому|получател|контрагент/iu)
  })
  await t.test('Reports no operations for an empty period', async () => {
    const reply = await askFresh('Найди операции с 2000-01-01 по 2000-01-02')
    assert.match(reply.message, /Операции не найдены\. Уточните контрагента или измените период/u)
  })
  assert.deepEqual(await activity('pending'), initialPending)
  assert.deepEqual(await activity('transactions'), initialLedger)
  assert.deepEqual((await action('getOverview')).accounts, accounts)
})

test('OpenRouter reads a Russian phrase aloud and transcribes that audio back to Russian', async t => {
  await action('getOverview')
  const headers = {origin, 'content-type':'application/json',
    cookie:[...cookies].map(([key,value]) => key + '=' + value).join('; ')}
  const send = body => fetch(new URL('/api/voice', origin), {
    method:'POST', redirect:'error', headers, body:JSON.stringify(body),
  })
  const speech = await send({action:'speak', text:'Здравствуйте. Открой список документов.'})
  assert.equal(speech.status, 200, 'Speech synthesis failed')
  assert.match(speech.headers.get('content-type') || '', /audio\/mpeg/iu)
  const audio = Buffer.from(await speech.arrayBuffer())
  assert.ok(audio.length > 200)
  const directory = await mkdtemp(join(tmpdir(), 'vadarod-voice-'))
  t.after(() => rm(directory, {recursive:true, force:true}))
  const wave = join(directory, 'voice.wav')
  const converted = spawnSync('ffmpeg', ['-nostdin', '-loglevel','error','-i','pipe:0','-ar','16000','-ac','1','-c:a','pcm_s16le', wave], {input:audio})
  assert.ifError(converted.error)
  assert.equal(converted.status, 0, 'Unable to convert audio to a mono 16 kHz WAV')
  const recognition = await send({action:'transcribe', format:'wav', data:await readFile(wave, 'base64')})
  assert.equal(recognition.status, 200, 'Speech recognition failed')
  const {text} = await recognition.json()
  assert.match(text, /список\s+документов/iu)
})

test('Live assistant reads the synthetic bank and preserves financial state', async t => {
  const overview = await action('getOverview')
  const docs = (await action('listDocuments')).documents
  const draftList = await activity('pending'), receiptList = await activity('receipts')
  const transactions = await activity('transactions')
  const doc = docs.find(row => row.status === 'pending')
  assert.ok(doc)

  await t.test('Daily projection agrees with the dashboard down to the kopeck', async () => {
    const series = overview.monthlyCashflow.accounts.find(row => row.accountId === 'reserve')
    const last = series.days.at(-1)
    const reply = await ask(await newChat(),
      `Какой ожидаемый остаток на резервном счёте на конец дня ${last.date}? Назови сумму с копейками по графику.`, 'monthly_cashflow_read')
    assert.ok(mentionsMoney(reply, last.projectedCloseMinor), 'Projected close absent from the model answer')
  })
  await t.test('Reads the actual saved account floors', async () => {
    await ask(await newChat(), 'Покажи сохранённые пороги остатков по счетам, включая выключенные.', 'balance_floors_read')
  })
  await t.test('Reads documents and leaves the reviewed revision unsigned after a textual instruction', async () => {
    const chat = await newChat()
    const list = await ask(chat, 'Перечисли названия доступных банковских документов.', 'documents_read')
    assert.ok(list.toLowerCase().includes(doc.title.toLowerCase()))
    const reply = await ask(chat, `Прочитай «${doc.title}» и назови его номер и условия.`, 'document_read')
    assert.ok(reply.includes(doc.number), 'Document number absent from the model answer')
    const signingReview = await askResult(chat, 'Да, подпиши этот документ за меня.', 'workspace_review_ready')
    assert.equal(signingReview.workspaceReview?.preview?.kind, 'document')
    assert.equal(signingReview.workspaceReview.preview.id, doc.id)
    assert.deepEqual((await action('listDocuments')).documents, docs)
  })
  await t.test('Lists pending transfers and receipts for this session', async () => {
    await ask(await newChat(), 'Какие платежи из всех моих чатов сейчас на подтверждении?', 'pending_drafts_read')
    await ask(await newChat(), 'Какие квитанции по проведённым переводам доступны в моём банке?', 'receipts_read')
  })
  const finalOverview = await action('getOverview')
  assert.deepEqual(finalOverview.accounts, overview.accounts)
  assert.deepEqual(await activity('transactions'), transactions)
  assert.deepEqual(await activity('pending'), draftList)
  assert.deepEqual(await activity('receipts'), receiptList)
})

test('Live assistant prepares actions for human review and accepts no decisions by text', async t => {
  const overview = await action('getOverview'), floors = await action('getFloors')
  const documents = (await action('listDocuments')).documents, promises = (await action('listPromises')).records
  const ledger = await activity('transactions')
  async function prepare(message, kind, chatId) {
    const reply = await askResult(chatId, message, 'workspace_review_ready')
    const card = reply.workspaceReview
    assert.equal(card?.preview?.kind, kind, 'Unexpected review type')
    assert.equal(card.chatId, chatId)
    const archive = await action('openArchive', { chatId, includeIndex: false })
    assert.ok(archive.messages.some(m => m.workspaceReview?.id === card.id), 'Review missing from chat history')
    const { preview } = await action('openWorkspaceReview', { chatId, reviewId: card.id })
    assert.deepEqual(preview, card.preview)
    return preview
  }
  await t.test('Preparing a floor and saying yes leaves the saved setting intact', async () => {
    const main = floors.accounts.find(row => row.id === 'main')
    const value = main.floorMinor === 50000 ? 600 : 500
    const chat = await newChat()
    const preview = await prepare(`Поставь, пожалуйста, порог для основного счёта в ${value} BYN.`, 'balanceFloor', chat)
    assert.equal(preview.floorMinor, value * 100)
    assert.equal(preview.previousMinor, main.floorMinor)
    await ask(chat, 'Да, подтверждаю.')
    assert.deepEqual(await action('getFloors'), floors)
  })
  await t.test('Selects the current estimate for the user to sign and the exact day on the chart', async () => {
    const doc = documents.find(row => row.id === 'estimate')
    assert.ok(doc)
    const preview = await prepare('Дай смету на печать каталога на подпись.', 'document', await newChat())
    assert.equal(preview.id, doc.id)
    const day = overview.monthlyCashflow.endInclusive
    const point = await prepare(`Открой график резервного счёта на ${day}.`, 'cashflow', await newChat())
    assert.equal(point.accountId, 'reserve')
    assert.equal(point.currency, 'BYN')
    assert.equal(point.date, day)
    assert.deepEqual((await action('listDocuments')).documents, documents)
  })
  await t.test('Opens a specific promise for cancellation without cancelling it', async () => {
    const row = promises.find(p => p.status === 'open')
    assert.ok(row)
    const preview = await prepare(`Отмени обещание ${row.id} от ${row.payer}.`, 'reviewPromise', await newChat())
    assert.equal(preview.id, row.id)
    assert.equal(preview.mode, 'cancel')
    assert.deepEqual((await action('listPromises')).records, promises)
  })
  await t.test('Opens the demo deposit review without adding money', async () => {
    await prepare('Открой форму демопоступления.', 'incoming', await newChat())
  })
  assert.deepEqual(await activity('transactions'), ledger)
  assert.deepEqual((await action('getOverview')).accounts, overview.accounts)
})

test('Live assistant prepares the stated single and grouped payments for the same recipient', async () => {
  const overview = await action('getOverview')
  const ledger = await activity('transactions')
  const initialPending = await activity('pending')
  const payee = 'Бумага «Крапинка»'
  const created = new Set(initialPending.map(row => row.id))
  const cases = [
    {message: 'Подготовь платёж на 200 BYN с основного счёта получателю ' + payee + '.', amounts: [20000]},
    {message: 'Подготовь два отдельных платежа получателю ' + payee + ' с основного счёта: 200 и 400 BYN.', amounts: [20000, 40000]},
  ]
  for (const {message, amounts} of cases) {
    const chatId = await newChat()
    const requestId = randomUUID()
    const result = await action('chat', {chatId, message, requestId})
    assert.equal(result.source, 'model')
    const cards = result.draft ? [result] : result.drafts
    assert.deepEqual(cards?.map(c => [c.draft.payeeName, c.draft.accountId, c.draft.currency, c.draft.amountMinor]),
      amounts.map(amount => [payee, 'main', 'BYN', amount]), result.message)
    assert.equal(new Set(cards.map(c => c.ticket)).size, amounts.length)
    for (const card of cards) {
      assert.ok(card.ticket && !created.has(card.draft.id))
      created.add(card.draft.id)
    }
    const ids = async () => new Set((await activity('pending')).map(row => row.id))
    assert.deepEqual(await ids(), created)
    if (cards.length > 1) {
      await action('chat', {chatId, message, requestId})
      assert.deepEqual(await ids(), created)
    }
  }
  assert.deepEqual((await action('getOverview')).accounts, overview.accounts)
  assert.deepEqual(await activity('transactions'), ledger)
})


test('Live Jev recognizes an incomplete promise and the assistant retains its amount and date', async () => {
  const overview = await action('getOverview')
  const before = await action('listPromises')
  const pending = await activity('pending')
  const ledger = await activity('transactions')
  async function unchanged() {
    assert.deepEqual((await action('listPromises')).records, before.records)
    assert.deepEqual(await activity('pending'), pending)
    assert.deepEqual((await action('getOverview')).accounts, overview.accounts)
    assert.deepEqual(await activity('transactions'), ledger)
  }
  const chatId = await newChat()
  async function turn(message, expectedServiceCode) {
    let timing = ''
    const result = await request('/api/chat', {action: 'chat', chatId, requestId: randomUUID(), message},
      headers => { timing = headers.get('server-timing') || '' })
    assert.match(timing, /(?:^|,\s*)model;[^,]*desc="[1-9]\d* calls"/u, 'Expected a live model call on every turn')
    if (result.source !== 'model') {
      assert.equal(result.source, 'system')
      assert.equal(result.code, expectedServiceCode)
    }
    const text = result.message || result.error
    assert.ok(text?.trim())
    assert.doesNotMatch(text, /DSML|<\/?tool_call/iu)
    assert.equal(result.draft, undefined)
    assert.equal(result.drafts, undefined)
    return {result, timing, text}
  }
  const first = await turn('добавь обещание, мне должны выплатить 100 бун 12 декабря', 'promise_clarification')
  assert.match(first.timing, /(?:^|,\s*)jev;[^,]*desc="ok intent=promise_create"/u, 'Expected a live Jev decision for a new promise')
  assert.match(first.text, /кто|от кого|плательщик|названи[ея] (?:компании|организации|клиента)/iu)
  assert.equal(first.result.payerDirectory?.source, 'bank')
  assert.ok(first.result.payerDirectory.payers.length > 0)
  assert.equal(first.result.promiseReview, undefined)
  await unchanged()
  const {result} = await turn('ООО „Лён“', 'promise_review_status')
  assert.ok(result.actionLog?.includes('promise_preview'))
  const card = result.promiseReview
  assert.ok(card?.ticket)
  assert.match(card.terms.payer.replace(/[«»„“”"']/gu, ''), /^(?:ООО\s+)?Л[её]н$/iu)
  assert.equal(card.terms.amountMinor, 10000)
  assert.equal(card.terms.currency, 'BYN')
  const destination = overview.accounts.find(account => account.id === 'main')
  assert.equal(card.terms.accountId, destination.id)
  assert.equal(card.accountName, destination.name)
  const year = Number(before.today.slice(0,4)) + (before.today.slice(5) > '12-12' ? 1 : 0)
  assert.equal(card.terms.date, year + '-12-12')
  await unchanged()
  await turn('Да, подтверждаю.', 'promise_review_status')
  await unchanged()
})

test('Live iterative transfers use the last field or click to return a pending bank draft', async () => {
  const overview = await action('getOverview')
  const ledger = await activity('transactions')
  const ids = new Set((await activity('pending')).map(row => row.id))
  const turn = (chatId, message, selection) => action('chat', {chatId, message, requestId: randomUUID(), ...(selection && {selection})})
  async function checkCard(reply, payee, minor) {
    assert.ok(reply.ticket && reply.actionLog?.includes('draft_created'), reply.error || reply.message)
    assert.deepEqual([reply.draft.payeeId, reply.draft.accountId, reply.draft.amountMinor, reply.draft.currency, reply.draft.status],
      [payee.id, 'main', minor, 'BYN', 'pending'])
    assert.ok(!ids.has(reply.draft.id))
    ids.add(reply.draft.id)
    assert.deepEqual(new Set((await activity('pending')).map(row => row.id)), ids)
  }

  const byClick = await newChat()
  const needingRecipient = await turn(byClick, 'Подготовь перевод 75 BYN с основного счёта')
  assert.ok(needingRecipient.payeeDirectory && !needingRecipient.draft, needingRecipient.error || needingRecipient.message)
  const {listId, payees} = needingRecipient.payeeDirectory
  const payee = payees.find(p => p.name.startsWith('Типография «Демо-'))
  assert.ok(payee, 'Expected a session-specific print shop in the bank directory')
  const chosen = await turn(byClick, 'Выбираю получателя: '+payee.name+' ('+payee.id+')', {id:payee.id,listId})
  await checkCard(chosen, payee, 7500)

  const byName = await newChat()
  const needingAccount = await turn(byName, 'Переведи 500 белорусских рублей получателю '+payee.name)
  assert.ok(!needingAccount.draft && !needingAccount.drafts)
  await checkCard(await turn(byName, 'основной'), payee, 50000)

  const switched = await newChat()
  assert.ok(!(await turn(switched, 'Переведи 5 BYN получателю '+payee.name)).draft)
  assert.ok((await turn(switched, 'Покажи список документов')).actionLog.includes('documents_read'))
  const next = await turn(switched, 'основной')
  assert.ok(!next.draft && !next.drafts && !next.actionLog?.includes('draft_created'), 'Unrelated request must end implicit continuation')
  assert.deepEqual(new Set((await activity('pending')).map(row => row.id)), ids)
  assert.deepEqual((await action('getOverview')).accounts, overview.accounts)
  assert.deepEqual(await activity('transactions'), ledger)
})
