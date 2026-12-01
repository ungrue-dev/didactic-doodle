// Final assistant prose sees the bank's formatted amounts. Tool-input integers
// belong to the authoring step and can be 100 times the display amount.
export function draftSummaryMessages(messages,cards,serverResult) {
  const reviewedDrafts=cards.map(({draft})=>({
    recipient:draft.payeeName,sourceAccount:draft.accountName,
    amount:(draft.amountMinor/100).toFixed(2)+' '+draft.currency,status:draft.status
  }));
  if(serverResult)return [messages[0],messages.findLast(m=>m.role==='user'),{role:'system',content:JSON.stringify({
    verifiedBankResult:serverResult,reviewedDrafts,confirmation:'explicit_user_click_on_each_card'
  })}];
  const assistant=messages.findLast(m=>m.role==='assistant' && m.tool_calls?.length);
  if(!assistant)return messages;
  const ids=new Set(assistant.tool_calls.map(c=>c.id));
  const results=messages.filter(m=>m.role==='tool' && ids.has(m.tool_call_id)).slice(-ids.size);
  return [messages[0], messages.findLast(m=>m.role==='user'),
    {...assistant,content:null,tool_calls:assistant.tool_calls.map(c=>({...c,function:{...c.function,arguments:'{}'}}))},
    ...results.map(m=>({...m,content:JSON.stringify({...JSON.parse(m.content),reviewedDrafts,confirmation:'explicit_user_click_on_each_card',
      displayInstructions:'Переноси готовую сумму с валютой из reviewedDrafts без пересчёта. Пользователь сам подтверждает каждый черновик отдельной кнопкой.'})}))];
}

export function matchesDraftAmounts(text,cards,deniedFunds=[]){
  const amounts=new Set(cards.map(({draft})=>draft.amountMinor));
  const prices=new Set(cards.map(({draft})=>draft.amountMinor+'|'+draft.currency));
  for(const item of deniedFunds){
    for(const key of ['amountMinor','balanceMinor','feeMinor','totalMinor','shortfallMinor']){
      if(!Number.isSafeInteger(item[key]))continue;
      amounts.add(item[key]);prices.add(item[key]+'|'+item.currency);
    }
  }
  const number=String.raw`([+−-]?\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d{1,2})?)`;
  const unit=String.raw`(BYN|USD|белорусских рублей|рублей|рубля|рубль|руб\.?|доллар(?:ов|а)?)`;
  const scale=String.raw`(тыс(?:яч[аиу]?)?\.?|млн\.?)?`;
  const after=new RegExp(String.raw`(?<![\p{L}\d.,])${number}\s*${scale}\s*${unit}(?![\p{L}\d])`,'giu');
  const before=new RegExp(String.raw`(?<![\p{L}\d])${unit}\s+${number}\s*${scale}(?![\d.,])`,'giu');
  const label=new RegExp(String.raw`(?:сумма|на сумму)\s*[:—–]?\s*${number}\s*${scale}(?![\d.,])`,'giu');
  const clean=text.replace(/\*|_/gu,'');
  function matches(value,multiplier,currency){
    const decimal=value.replace(/\s/gu,'').replace(',','.').replace('−','-');
    const minor=Math.round(Number(decimal)*100)*(multiplier?/^млн/iu.test(multiplier)?1000000:1000:1);
    return currency?prices.has(minor+'|'+(/^(?:usd|доллар)/iu.test(currency)?'USD':'BYN')):amounts.has(minor);
  }
  for(const [,value,multiplier,currency] of clean.matchAll(after))if(!matches(value,multiplier,currency))return false;
  for(const [,currency,value,multiplier] of clean.matchAll(before))if(!matches(value,multiplier,currency))return false;
  for(const [,value,multiplier] of clean.matchAll(label))if(!matches(value,multiplier))return false;
  return true;
}
