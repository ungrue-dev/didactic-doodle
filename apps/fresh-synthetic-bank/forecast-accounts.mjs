export const accountCatalog = [
  {id:'main',name:'Основной',currency:'BYN',status:'open'},
  {id:'reserve',name:'Резервный',currency:'BYN',status:'open'},
  {id:'usd',name:'Валютный',currency:'USD',status:'open'},
  {id:'archive',name:'Архивный',currency:'BYN',status:'closed'}
]

export function resolvePromiseAccount(promise, accounts) {
  const eligible = accounts.filter(account => account.status === 'open' && account.currency === promise.currency)
  if (promise.accountId != null) return eligible.find(account => account.id === promise.accountId)?.id ?? null
  return (eligible.find(account => account.id === 'main') ?? eligible[0])?.id ?? null
}
