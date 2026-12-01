export const accountCatalog = [
  {id:'main',name:'Основной',currency:'BYN',status:'open'},
  {id:'reserve',name:'Резервный',currency:'BYN',status:'open'},
  {id:'usd',name:'Валютный',currency:'USD',status:'open'},
  {id:'archive',name:'Архивный',currency:'BYN',status:'closed'}
]

export function resolvePromiseAccount(promise, accounts) {
  const eligible = accounts.filter(account => account.status === 'open' && account.currency === promise.currency)
  if (Object.hasOwn(promise, 'accountId')) return eligible.find(account => account.id === promise.accountId)?.id ?? null
  return eligible.length === 1 ? eligible[0].id : null
}

export function taxPaymentAccount(accounts, currency) {
  return accounts.find(account => account.status === 'open' && account.id === 'main' && account.currency === currency)?.id ?? null
}
