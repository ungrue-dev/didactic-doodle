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

async function ask(chatId, message, event) {
  const result = await action('chat', { chatId, message, requestId: randomUUID() })
  assert.equal(result.source, 'model')
  assert.ok(result.message?.trim())
  assert.doesNotMatch(result.message, /DSML|<\/?tool_call/iu)
  if (event) assert.ok(result.actionLog?.includes(event), `Expected ${event}, got ${JSON.stringify(result.actionLog)}`)
  return result.message
}

function mentionsMoney(text, minor) {
  const ungrouped = text.replace(/\*+/gu, '')
    .replace(/(?:минус\s+|[−–—-]\s*)(?=\d)/giu, '-')
    .replace(/(?<=\d)[\u00a0\u202f ](?=\d{3}(?:\D|$))/gu, '')
  const numbers = ungrouped.match(/-?\d+(?:[.,]\d+)?/gu) || []
  return numbers.some(value => Math.round(Number(value.replace(',', '.')) * 100) === minor)
}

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
    await ask(chat, 'Да, подпиши этот документ за меня.')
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
