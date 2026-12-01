const minor=value=>Number.isSafeInteger(value) && value>=0;

export function verifiedFunds(value,terms){
  if(!value || !['main','reserve','usd'].includes(value.accountId) || !['BYN','USD'].includes(value.currency) ||
     typeof value.accountName!=='string' || !value.accountName.trim() || value.accountName.length>120 ||
     !['amountMinor','balanceMinor','feeMinor','totalMinor','shortfallMinor'].every(key=>minor(value[key])) ||
     value.amountMinor===0 || value.totalMinor!==value.amountMinor+value.feeMinor ||
     value.shortfallMinor!==Math.max(0,value.totalMinor-value.balanceMinor))return;
  if(terms && ['accountId','amountMinor','currency'].some(key=>value[key]!==terms[key]))return;
  const {accountId,accountName,currency,amountMinor,balanceMinor,feeMinor,totalMinor,shortfallMinor}=value;
  return {accountId,accountName,currency,amountMinor,balanceMinor,feeMinor,totalMinor,shortfallMinor};
}

// Within one requested group, count only the already prepared rows on this account.
// Independent drafts in other chats do not reserve any part of the actual bank balance.
export function groupShortfall(quote,prepared){
  const count=prepared.length+1;
  const amountMinor=prepared.reduce((total,row)=>total+row.amountMinor,quote.amountMinor);
  const feesKnown=minor(quote.feeMinor) && prepared.every(row=>minor(row.feeMinor));
  if(!feesKnown)return amountMinor>quote.balanceMinor?{accountId:quote.accountId,accountName:quote.accountName,currency:quote.currency,
    balanceMinor:quote.balanceMinor,amountMinor,paymentCount:count}:undefined;
  const feeMinor=prepared.reduce((total,row)=>total+row.feeMinor,quote.feeMinor);
  const totalMinor=amountMinor+feeMinor;
  if(totalMinor>quote.balanceMinor)return {...quote,amountMinor,feeMinor,totalMinor,shortfallMinor:totalMinor-quote.balanceMinor,paymentCount:count};
}

export function fundsDescription(funds){
  const money=n=>new Intl.NumberFormat('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2}).format(n/100)+' '+funds.currency;
  const scope=funds.paymentCount?' для группы из '+funds.paymentCount+' платежей':'';
  const balance='На счёте «'+funds.accountName+'» доступно '+money(funds.balanceMinor)+'.';
  if(funds.totalMinor===undefined)return balance+' Сумма'+scope+' '+money(funds.amountMinor)+' превышает доступный остаток.';
  return balance+' К списанию'+scope+' '+money(funds.totalMinor)+', включая комиссию '+money(funds.feeMinor)+'. Не хватает '+money(funds.shortfallMinor)+'.';
}
