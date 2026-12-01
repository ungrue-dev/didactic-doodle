import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

// An explicit run uses the deployed model and its configured OpenRouter budget.
const origin = process.env.DEMO_APP_ORIGIN
assert.ok(origin, 'Set DEMO_APP_ORIGIN to the deployed demo.')
const cookies = new Map()

async function request(path, body) {
  const headers = { origin, 'content-type': 'application/json' }
  if (cookies.size) headers.cookie = [...cookies].map(([key, value]) => key + '=' + value).join('; ')
  const response = await fetch(new URL(path, origin), {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(40_000),
  })
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';')[0], separator = pair.indexOf('=')
    cookies.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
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
  assert.ok(mentionsMoney('Платёж за квартал — 1 350,00 BYN.', 135000))
  assert.ok(mentionsMoney('Остаток составит **−756,75 BYN**.', -75675))
  assert.ok(mentionsMoney('Прогноз составит **– 498,86 BYN**.', -49886))
  assert.ok(mentionsMoney('Ожидается минус 398,82 BYN.', -39882))
  assert.ok(!mentionsMoney('Ожидается минус 398,82 BYN.', 39882))
})

test('Live assistant reads the synthetic bank and preserves financial state', async t => {
  const overview = await action('getOverview')
  const docs = (await action('listDocuments')).documents
  const draftList = await activity('pending'), receiptList = await activity('receipts')
  const transactions = await activity('transactions')
  const doc = docs.find(row => row.status === 'pending')
  assert.ok(doc)

  await t.test('Daily projection agrees with the dashboard down to the kopeck', async () => {
    const series = overview.monthlyCashflow.currencies.find(row => row.currency === 'BYN')
    const last = series.days.at(-1)
    const reply = await ask(await newChat(),
      `Какой ожидаемый остаток в BYN по всем счетам на конец дня ${last.date}? Назови сумму с копейками по графику.`, 'monthly_cashflow_read')
    assert.ok(mentionsMoney(reply, last.projectedCloseMinor), 'Projected close absent from the model answer')
  })
  await t.test('Tax due agrees with the register', async () => {
    const tax = await action('getTaxes')
    const reply = await ask(await newChat(), 'По моему налоговому регистру какой платёж за квартал? Назови сумму к сроку уплаты и ставку.', 'tax_estimate_read')
    if (tax.supported) assert.ok(mentionsMoney(reply, tax.dueMinor), 'Tax due absent from the model answer')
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
  const overview = await action('getOverview'), floors = await action('getFloors'), taxes = await action('getTaxes')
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
  await t.test('Prepares only the requested tax field', async () => {
    const value = taxes.inputs.expensesMinor === 50000 ? 600 : 500
    const preview = await prepare(`Обнови в налоговом профиле расходы на ${value} BYN.`, 'taxUpdate', await newChat())
    assert.deepEqual(preview.changes.map(c => c.field), ['expensesMinor'])
    assert.equal(preview.inputs.expensesMinor, value * 100)
    assert.deepEqual((await action('getTaxes')).inputs, taxes.inputs)
  })
  await t.test('Selects the current act for the user to sign and the exact day on the chart', async () => {
    const doc = documents.find(row => row.id === 'act')
    const preview = await prepare('Дай акт на подпись.', 'document', await newChat())
    assert.equal(preview.id, doc.id)
    const day = overview.monthlyCashflow.endInclusive
    const point = await prepare(`Открой график в USD на ${day}.`, 'cashflow', await newChat())
    assert.equal(point.currency, 'USD')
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
