const supportedAccounts = ['main','reserve','usd'];
const regimes = ['income-tax','single-tax','other'];
const amountKeys = ['incomeMinor','thresholdIncomeMinor','expensesMinor','deductionsMinor','priorAccruedMinor','paidMinor'];
const taxAmount = {type:'integer',minimum:0,maximum:1_000_000_000_000};
const taxFields = {regime:{type:'string',enum:regimes},year:{type:'integer',minimum:2000,maximum:2100},quarter:{type:'integer',minimum:1,maximum:4},
  ...Object.fromEntries(amountKeys.map(key=>[key,taxAmount]))};
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false});
const floorFields = {accountId:{type:'string',enum:supportedAccounts},currency:{type:'string',enum:['BYN','USD']},
  floorMinor:{type:['integer','null'],minimum:0,maximum:Number.MAX_SAFE_INTEGER,description:'Новый абсолютный порог в сотых долях валюты. null — явно отключить.'}};
export const settingsProposalTools = [
  {type:'function',function:{name:'prepareBalanceFloor',description:'По явной просьбе пользователя подготовить изменение порога отдельного счёта или его отключение. Изменение требует отдельного нажатия кнопки.',parameters:object(floorFields,Object.keys(floorFields))}},
  {type:'function',function:{name:'prepareTaxUpdate',description:'По явному распоряжению подготовить изменения отдельных полей действующего налогового регистра. В changes укажи только явно названные поля. Денежные значения в копейках BYN. Год, квартал и режим меняются только по прямому указанию. Применяет человек.',parameters:object({changes:{...object(taxFields,[]),minProperties:1}},['changes'])}},
];

const plain = v=>v!==null && typeof v==='object' && !Array.isArray(v);
const minor = (value,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(value) && value>=0 && value<=max;
function validTaxValue(key,value) {
  if (key==='regime') return regimes.includes(value);
  const spec=taxFields[key];
  return Object.hasOwn(taxFields,key) && Number.isSafeInteger(value) && value>=spec.minimum && value<=spec.maximum;
}
export function validateSettingsTool(name,args) {
  if (!plain(args)) throw Error('invalid');
  if (name==='prepareBalanceFloor' && Object.keys(args).length===3 && Object.keys(floorFields).every(k=>Object.hasOwn(args,k)) &&
      supportedAccounts.includes(args.accountId) && ['BYN','USD'].includes(args.currency) && (args.floorMinor===null || minor(args.floorMinor))) return;
  if (name==='prepareTaxUpdate' && Object.keys(args).length===1 && Object.hasOwn(args,'changes') && plain(args.changes) &&
      Object.keys(args.changes).length && Object.entries(args.changes).every(([key,v])=>validTaxValue(key,v))) return;
  throw Error('invalid');
}

// Parse only a standalone user instruction to set absolute values. Every
// meaningful word must be consumed. Questions, quoted orders, relative changes,
// unrelated clauses and ambiguous field/value assignments yield clarification.
function instruction(message) {
  if (typeof message!=='string' || message.length>1200) return null;
  const normalized=message.normalize('NFKC').toLowerCase().replace(/ё/g,'е').trim();
  if (/[?«»"'<>]/u.test(normalized)) return null;
  // Removing the request marker in place accepts either order (account first or
  // action first). The field-specific evidence below must explain the rest.
  const text=normalized.replace(/(?<!\p{L})пожалуйста(?!\p{L})/gu,' ').replace(/[.!]$/u,'').trim();
  const marker=/(?<!\p{L})(?:хочу\s+(?:держать|установить|изменить|обновить|поменять|отключить)|установи(?:те)?|поставь(?:те)?|измени(?:те)?|обнови(?:те)?|настрой(?:те)?|задай(?:те)?|поменяй(?:те)?|укажи(?:те)?|запиши(?:те)?|сделай(?:те)?|отключи(?:те)?|выключи(?:те)?|убери(?:те)?|сними(?:те)?)(?!\p{L})/u;
  const match=marker.exec(text);
  if (!match) return null;
  return {disable:/отключ|выключ|убер|сними/u.test(match[0]),text:text.replace(marker,' ').replace(/^[,\s]+|[,\s]+$/gu,'')};
}
const decimal=/(?<![\p{L}\d.,+\-])(?:\d{1,3}(?:[ \u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?(?![\p{L}\d.,])/gu;
const currencyToken=/(?<!\p{L})(?:byn|usd|белорусск(?:их|ие|ий|ого)\s+рубл(?:ей|я|ь|и)|рублей|рубля|рубли|рубль|руб\.?|доллар(?:а|ов|ы)?)(?!\p{L})/gu;
const currencyOf=word=>word==='usd' || word.startsWith('доллар')?'USD':'BYN';
function amountAndCurrency(text,expectedCurrency) {
  const codes=[...text.matchAll(currencyToken)];
  if (codes.length>1 || codes.some(([code])=>currencyOf(code)!==expectedCurrency)) return null;
  const numbers=[...text.matchAll(decimal)];
  if (numbers.length!==1) return null;
  const [whole,fraction='']=numbers[0][0].replace(/\s/g,'').replace(',','.').split('.');
  const value=Number(whole+fraction.padEnd(2,'0'));
  return minor(value)?{value,rest:text.replace(decimal,' ').replace(currencyToken,' ')}:null;
}
const accountWords = {main:/основн(?:ой|ого|ому|ом|ый)|main/gu,reserve:/резервн(?:ый|ого|ому|ом|ой)|reserve/gu,usd:/валютн(?:ый|ого|ому|ом|ой)/gu};
const clearGlue=text=>text.replace(/(?<!\p{L})(?:для|на|по|мне|моем|моего|новый|новое|сумм[аеуы]|равн(?:ым|ой)|до|в|размере|значение|значением)(?!\p{L})|[\s:=]/gu,'');
const clarify=reason=>({status:'clarify',reason});
function groundedFloor(args,order) {
  if (!order || order.disable!==(args.floorMinor===null) || !/(?:порог|минимум)(?!\p{L})/u.test(order.text)) return false;
  const account=accountWords[args.accountId];
  if ([...order.text.matchAll(account)].length!==1) return false;
  let rest=order.text.replace(/,(?!\d)/gu,' ').replace(account,' ').replace(/(?<!\p{L})(?:порог|минимум|предупреждени[яей]|остатк[ауе]|счет(?:а|у|е)?)(?!\p{L})/gu,' ');
  if (order.disable) {
    // An optional stated currency must still agree with the selected bank account.
    const codes=[...rest.matchAll(currencyToken)];
    if (codes.length>1 || codes.length && currencyOf(codes[0][0])!==args.currency) return false;
    rest=rest.replace(currencyToken,' ');
  } else {
    const parsed=amountAndCurrency(rest,args.currency);
    if (!parsed || parsed.value!==args.floorMinor) return false;
    rest=parsed.rest;
  }
  return !clearGlue(rest);
}

const context=/(?<!\p{L})(?:(?:в|для)\s+)?(?:налогов(?:ом|ого|ый)\s+(?:профил[ьея]|регистр[ае]?)|налоговы[ех]\s+(?:данны[ех]|показател[ия])|профил[ьея]\s+налога)(?:\s+ип)?(?!\p{L})/gu;
// More specific expressions precede the general income/amount labels.
const labels=[
  ['thresholdIncomeMinor',/доход[ыа]?\s+(?:от\s+предпринимательской\s+деятельности\s+)?для\s+проверки\s+(?:ставки|порога)|доход[ыа]?\s+для\s+порога/u],
  ['incomeMinor',/(?:налогооблагаем(?:ые|ый|ого)\s+доход[аы]?|доход[аы]?\s+для\s+расчета\s+налога|доход[аы]?)/u],
  ['expensesMinor',/(?:документально\s+подтвержденн(?:ые|ых)\s+)?расход(?:ы|ов)?/u],
  ['deductionsMinor',/(?:подтвержденн(?:ые|ых)\s+)?(?:налогов(?:ые|ых)\s+)?вычет(?:ы|ов)?/u],
  ['priorAccruedMinor',/(?:ранее\s+начисленн(?:ый|ого)\s+налог[а]?|начислено\s+за\s+предыдущие\s+кварталы(?:\s+этого\s+года)?)/u],
  ['paidMinor',/(?:уже\s+)?(?:уплаченн(?:ый|ого)\s+налог[а]?|уплачено(?:\s+по\s+этому\s+налогу)?(?:\s+с\s+начала\s+года)?|уплаченн(?:ые|ых)\s+авансы)/u],
  ['regime',/режим(?:\s+налогообложения)?/u],['quarter',/(?:отчетный\s+)?квартал/u],['year',/(?:налоговый\s+)?год/u],
];
const regimeText={'income-tax':/подоходный(?:\s+налог)?|общий\s+порядок/u,'single-tax':/единый\s+налог/u,other:/другой\s+режим/u};
function groundedTaxes(changes,order) {
  if (!order || order.disable || !/(?:налог|налогооблагаем)/u.test(order.text)) return false;
  const parts=order.text.replace(context,' ').split(/\s*(?:;|\n|,(?!\d)|\s+и\s+)\s*/u).map(part=>part.trim()).filter(Boolean);
  if (parts.length!==Object.keys(changes).length) return false;
  const seen=new Set();
  for (const part of parts) {
    const label=labels.find(([,pattern])=>pattern.test(part));
    if (!label) return false;
    const [key,pattern]=label;
    if (!Object.hasOwn(changes,key) || seen.has(key)) return false;
    seen.add(key);
    let rest=part.replace(pattern,' ').trim();
    if (key==='regime') {
      const target=regimeText[changes.regime];
      if (!target.test(rest)) return false;
      rest=rest.replace(target,' ');
    } else if (key==='quarter' || key==='year') {
      if (!rest.match(/\d+/u) || Number(rest.match(/\d+/u)[0])!==changes[key]) return false;
      rest=rest.replace(/\d+/u,' ');
    } else {
      const parsed=amountAndCurrency(rest,'BYN');
      if (!parsed || parsed.value!==changes[key]) return false;
      rest=parsed.rest;
    }
    if (clearGlue(rest)) return false;
  }
  return true;
}

export function requestedSettingTool(message){
  const order=instruction(message);
  if(!order || /(?:^|\s)(?:не|если|как|почему|ли|поясни|объясни|приведи|фразу|скажи)(?=\s|$)/u.test(order.text))return;
  if(/(?:^|\s)(?:порог|минимум)(?:\s|$)/u.test(order.text) && !/налог/u.test(order.text))return 'prepareBalanceFloor';
  if(/налог|режим налогообложения/u.test(order.text) && labels.some(([,pattern])=>pattern.test(order.text)))return 'prepareTaxUpdate';
}

export async function prepareSettingsProposal(name,args,userMessage,bankGet) {
  validateSettingsTool(name,args);
  const order=instruction(userMessage);
  if (name==='prepareBalanceFloor') {
    if (!groundedFloor(args,order)) return clarify('Назовите счёт, новый абсолютный порог или явно попросите отключить его.');
    const {accounts}=await bankGet('balance-floors');
    const account=accounts.find(a=>a.id===args.accountId && a.currency===args.currency);
    if (!account || !(account.floorMinor===null || minor(account.floorMinor))) return clarify('Этот открытый счёт и его валюта не подтверждены банком.');
    if (account.floorMinor===args.floorMinor) return {status:'unchanged',reason:'Этот порог уже установлен.'};
    return {status:'review',preview:{kind:'balanceFloor',accountId:account.id,accountName:account.name,currency:account.currency,
      previousMinor:account.floorMinor,floorMinor:args.floorMinor}};
  }
  if (!groundedTaxes(args.changes,order)) return clarify('Назовите изменяемые поля налогового профиля и их новые значения.');
  const snapshot=await bankGet('taxes');
  if (!Number.isSafeInteger(snapshot.version) || snapshot.version<0 || snapshot.currency!=='BYN' || !plain(snapshot.inputs) ||
      !Object.keys(taxFields).every(key=>validTaxValue(key,snapshot.inputs[key]))) throw Error('invalid_bank_tax_profile');
  const inputs=Object.fromEntries(Object.keys(taxFields).map(key=>[key,args.changes[key]??snapshot.inputs[key]]));
  if (inputs.thresholdIncomeMinor<inputs.incomeMinor || inputs.quarter===1 && inputs.priorAccruedMinor!==0) {
    return clarify('Проверьте доход для ставки и ранее начисленный налог за выбранный период.');
  }
  const changes=Object.keys(taxFields).filter(key=>inputs[key]!==snapshot.inputs[key]).map(field=>({field,before:snapshot.inputs[field],after:inputs[field]}));
  if (!changes.length) return {status:'unchanged',reason:'Такие показатели уже сохранены.'};
  return {status:'review',preview:{kind:'taxUpdate',currency:snapshot.currency,version:snapshot.version,inputs,changes}};
}
