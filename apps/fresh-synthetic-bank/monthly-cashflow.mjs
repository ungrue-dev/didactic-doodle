import {resolvePromiseAccount, taxPaymentAccount} from './forecast-accounts.mjs'
import {cashFlowTax, taxSnapshot} from './taxes.mjs'

const zone = 'Europe/Minsk'
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit'})
const dayMs = 86_400_000
const dayNumber = iso => Date.parse(iso + 'T00:00:00Z') / dayMs
const dateString = day => new Date(day * dayMs).toISOString().slice(0, 10)
const method = 'Поступления в прогнозе взяты из открытых обещаний на дату оплаты. Расходы оценены по повторяющимся проведённым платежам за последние 180 дней. Налог по регистру учитывается на основном счёте BYN в дату срока уплаты. Суммы обещаний без определённого счёта показаны отдельно.'

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

// A month-end payment can fall on the 28th, 29th, 30th or 31st.
function monthlyStep(days) {
  const dates = days.map(day => new Date(day * dayMs))
  const months = dates.map(date => date.getUTCFullYear() * 12 + date.getUTCMonth())
  const anchor = Math.max(...dates.map(date => date.getUTCDate()))
  function scheduled(month) {
    const year = Math.floor(month / 12), index = month % 12
    const last = new Date(Date.UTC(year, index + 1, 0)).getUTCDate()
    return Date.UTC(year, index, Math.min(last, anchor)) / dayMs
  }
  if (!days.every((day, i) => months[i] === months[0] + i && scheduled(months[i]) === day)) return null
  return steps => scheduled(months.at(-1) + steps)
}

function estimatePayments(history, today, end, rows, first) {
  for (const dates of history.values()) {
    const paid = [...dates.keys()].sort((a, b) => a - b).slice(-7)
    if (paid.length < 3) continue
    const gaps = paid.slice(1).map((day, i) => day - paid[i])
    const cadence = Math.round(median(gaps))
    const tolerance = Math.max(1, Math.min(3, Math.round(cadence * 0.15)))
    const monthly = monthlyStep(paid)
    if (!monthly && (cadence < 3 || cadence > 62 || gaps.some(gap => Math.abs(gap - cadence) > tolerance))) continue
    const next = monthly || (step => paid.at(-1) + cadence * step)
    if (next(1) < today - tolerance) continue
    const estimate = Math.round(median(paid.map(day => dates.get(day))))
    for (let step = 1, date = next(step); date <= end; date = next(++step)) {
      if (date >= today) rows[date - first].estimatedOutgoingMinor += estimate
    }
  }
}

export function monthlyCashflow(state, accounts, now) {
  const today = calendar.format(now), current = dayNumber(today), month = today.slice(0, 7)
  const start = month + '-01', first = dayNumber(start)
  const [year, monthNumber] = month.split('-').map(Number)
  const end = Date.UTC(year, monthNumber, 1) / dayMs - 1
  const tax = taxSnapshot(state, now)
  const open = accounts.filter(account => account.status === 'open')
  const taxAccountId = taxPaymentAccount(open, tax.currency)
  function series(currency, currentBalanceMinor, paysTax) {
    const days = Array.from({length: end - first + 1}, (_, index) => {
      const day = first + index, date = dateString(day)
      return {date, actualIncomingMinor: day <= current ? 0 : null, actualOutgoingMinor: day <= current ? 0 : null,
        actualCloseMinor: null, expectedIncomingMinor: day >= current ? 0 : null, estimatedOutgoingMinor: day >= current ? 0 : null,
        taxDueMinor: day < current ? null : paysTax ? cashFlowTax(tax, currency, date, dateString(day + 1)) : 0, projectedCloseMinor: null}
    })
    return {currency, currentBalanceMinor, taxKnown: !paysTax || tax.supported, days}
  }
  const byAccount = new Map(), byCurrency = new Map(), histories = new Map()
  for (const account of open) {
    const {id, currency} = account
    byAccount.set(id, {accountId:id, accountName:account.name ?? id, ...series(currency, account.balanceMinor, id === taxAccountId)})
    histories.set(id, new Map())
    if (!byCurrency.has(currency)) byCurrency.set(currency, series(currency, 0, currency === tax.currency))
    byCurrency.get(currency).currentBalanceMinor += account.balanceMinor
  }
  const debited = new Map(Object.values(state.receipts || {}).filter(r => r.transaction?.id && Number.isSafeInteger(r.totalMinor))
    .map(r => [r.transaction.id, r.totalMinor]))
  for (const tx of state.tx || []) {
    const series = byAccount.get(tx.accountId)
    const at = Date.parse(tx.at)
    if (!series || tx.currency !== series.currency || !Number.isFinite(at) || at > Number(now)) continue
    const day = dayNumber(calendar.format(at)), outgoing = tx.direction === 'outgoing'
    if ((!outgoing && tx.direction !== 'incoming') || day < current - 179) continue
    const amount = outgoing ? debited.get(tx.id) ?? (tx.amountMinor + (tx.feeMinor ?? 0)) : tx.amountMinor
    if (day >= first) {
      const row = series.days[day - first]
      if (outgoing) row.actualOutgoingMinor += amount
      else row.actualIncomingMinor += amount
    }
    if (outgoing && tx.payeeId) {
      const history = histories.get(tx.accountId)
      const key = JSON.stringify([tx.payeeId, tx.purpose ?? ''])
      if (!history.has(key)) history.set(key, new Map())
      const amounts = history.get(key)
      amounts.set(day, (amounts.get(day) || 0) + amount)
    }
  }
  const unassignedByCurrency = new Map()
  for (const promise of Object.values(state.promises || {})) {
    if (promise.status !== 'open' || promise.transactionId) continue
    const day = dayNumber(promise.dueDate)
    if (!(day >= current && day <= end)) continue
    const account = byAccount.get(resolvePromiseAccount(promise, open))
    if (account) account.days[day - first].expectedIncomingMinor += promise.amountMinor
    else {
      if (!unassignedByCurrency.has(promise.currency)) unassignedByCurrency.set(promise.currency, new Map())
      const dates = unassignedByCurrency.get(promise.currency)
      dates.set(promise.dueDate, (dates.get(promise.dueDate) ?? 0) + promise.amountMinor)
      const aggregate = byCurrency.get(promise.currency)
      if (aggregate) aggregate.days[day - first].expectedIncomingMinor += promise.amountMinor
    }
  }
  // Currency compatibility totals pool the account movements and include any
  // outstanding unassigned income. Only the account series power new forecasts.
  for (const account of byAccount.values()) {
    estimatePayments(histories.get(account.accountId), current, end, account.days, first)
    const aggregate = byCurrency.get(account.currency)
    for (const [index,row] of account.days.entries()) {
      for (const key of ['actualIncomingMinor','actualOutgoingMinor','expectedIncomingMinor','estimatedOutgoingMinor']) {
        if (row[key] !== null) aggregate.days[index][key] += row[key]
      }
    }
  }
  for (const {currentBalanceMinor, days} of [...byAccount.values(), ...byCurrency.values()]) {
    let close = currentBalanceMinor
    for (let i = current - first; i >= 0; i--) {
      days[i].actualCloseMinor = close
      close -= days[i].actualIncomingMinor - days[i].actualOutgoingMinor
    }
    let projected = currentBalanceMinor
    for (let i = current - first; i < days.length; i++) {
      const row = days[i]
      projected += row.expectedIncomingMinor - row.estimatedOutgoingMinor - (row.taxDueMinor ?? 0)
      row.projectedCloseMinor = projected
    }
  }
  const unassigned = [...unassignedByCurrency].map(([currency, dates]) => ({currency,
    expectedIncomingMinor:[...dates.values()].reduce((sum,value) => sum + value, 0),
    days:[...dates.keys()].sort().map(date => ({date, expectedIncomingMinor:dates.get(date)}))}))
  return {month, start, endInclusive: dateString(end), today, zone, method, taxAccountId,
    accounts:[...byAccount.values()], unassigned, currencies:[...byCurrency.values()]}
}
