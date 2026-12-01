const supportedAccounts = ['main','reserve','usd'];
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false});
const floorFields = {accountId:{type:'string',enum:supportedAccounts},currency:{type:'string',enum:['BYN','USD']},
  floorMinor:{type:['integer','null'],minimum:0,maximum:Number.MAX_SAFE_INTEGER,description:'Новый абсолютный порог в сотых долях валюты. null — явно отключить.'}};
export const settingsProposalTools = [
  {type:'function',function:{name:'prepareBalanceFloor',description:'По явной просьбе пользователя подготовить изменение порога отдельного счёта или его отключение. Изменение требует отдельного нажатия кнопки.',parameters:object(floorFields,Object.keys(floorFields))}},
];

const plain = v=>v!==null && typeof v==='object' && !Array.isArray(v);
const minor = (value,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(value) && value>=0 && value<=max;
export function validateSettingsTool(name,args) {
  if (!plain(args)) throw Error('invalid');
  if (name==='prepareBalanceFloor' && Object.keys(args).length===3 && Object.keys(floorFields).every(k=>Object.hasOwn(args,k)) &&
      supportedAccounts.includes(args.accountId) && ['BYN','USD'].includes(args.currency) && (args.floorMinor===null || minor(args.floorMinor))) return;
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
  const text=normalized.replace(/(?:[.!]\s*|,\s*)не сохраняй(?:те)? без моего (?:нажатия|подтверждения)[.!]?$/u,'').replace(/(?<!\p{L})пожалуйста(?!\p{L})/gu,' ').replace(/[.!]$/u,'').trim();
  const marker=/(?<!\p{L})(?:подготовь(?:те)?\s+(?:изменение|установку)|хочу\s+(?:держать|установить|изменить|обновить|поменять|отключить)|установи(?:те)?|поставь(?:те)?|измени(?:те)?|обнови(?:те)?|настрой(?:те)?|задай(?:те)?|поменяй(?:те)?|укажи(?:те)?|запиши(?:те)?|сделай(?:те)?|отключи(?:те)?|выключи(?:те)?|убери(?:те)?|сними(?:те)?)(?!\p{L})/u;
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
  if (!order || order.disable!==(args.floorMinor===null) || !/(?:порог(?:а)?|минимум)(?!\p{L})/u.test(order.text)) return false;
  const account=accountWords[args.accountId];
  if ([...order.text.matchAll(account)].length!==1) return false;
  let rest=order.text.replace(/,(?!\d)/gu,' ').replace(account,' ').replace(/(?<!\p{L})(?:порог(?:а)?|минимум|предупреждени[яей]|остатк[ауе]|счет(?:а|у|е)?)(?!\p{L})/gu,' ');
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

export function requestedSettingTool(message){
  const order=instruction(message);
  if(!order || /(?:^|\s)(?:не|если|как|почему|ли|поясни|объясни|приведи|фразу|скажи)(?=\s|$)/u.test(order.text))return;
  if(/(?:^|\s)(?:порог(?:а)?|минимум)(?:\s|$)/u.test(order.text))return 'prepareBalanceFloor';
}

// Validate the signed amount before asking for a tool whose schema only accepts nonnegative values.
export function invalidFloorAmount(message){
  const order=instruction(message);
  return Boolean(order && /(?:порог|минимум)/u.test(order.text) &&
    /(?:минус\s+|[-−]\s*)\d/u.test(order.text));
}

export async function prepareSettingsProposal(name,args,userMessage,bankGet) {
  validateSettingsTool(name,args);
  const order=instruction(userMessage);
  if (!groundedFloor(args,order)) return clarify('Назовите счёт, новый абсолютный порог или явно попросите отключить его.');
  const {accounts}=await bankGet('balance-floors');
  const account=accounts.find(a=>a.id===args.accountId && a.currency===args.currency);
  if (!account || !(account.floorMinor===null || minor(account.floorMinor))) return clarify('Этот открытый счёт и его валюта не подтверждены банком.');
  if (account.floorMinor===args.floorMinor) return {status:'unchanged',reason:'Этот порог уже установлен.'};
  return {status:'review',preview:{kind:'balanceFloor',accountId:account.id,accountName:account.name,currency:account.currency,
    previousMinor:account.floorMinor,floorMinor:args.floorMinor}};
}
