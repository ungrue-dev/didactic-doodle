// All synthetic transfers currently have a zero fee. Review and posting use the same calculation.
export function paymentCost(amountMinor) {
  const feeMinor=0
  return {feeMinor,totalMinor:amountMinor+feeMinor}
}
const preferenceKey=account=>account.id+':'+account.currency

export function listFloors(state,accounts) {
  return {accounts:accounts.filter(a=>a.status==='open').map(account=>({
    id:account.id,name:account.name,currency:account.currency,
    floorMinor:state.balanceFloors?.[preferenceKey(account)]??null
  }))}
}
export function setFloor(state,account,amount) {
  const key=preferenceKey(account)
  state.balanceFloors??={}
  if(amount===null)delete state.balanceFloors[key]
  else state.balanceFloors[key]=amount
}
export function reviewFloor(state,accounts,draft) {
  if(draft.status!=='pending')return draft
  const account=accounts.find(a=>a.id===draft.accountId && a.currency===draft.currency)
  if(!account)return draft
  const floorMinor=state.balanceFloors?.[preferenceKey(account)]
  if(floorMinor==null)return draft
  const {feeMinor,totalMinor}=paymentCost(draft.amountMinor)
  const projectedMinor=account.balanceMinor-totalMinor
  return projectedMinor<floorMinor?{...draft,balanceWarning:{currency:account.currency,feeMinor,projectedMinor,floorMinor}}:draft
}
