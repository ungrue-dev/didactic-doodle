import {identityUnp,invalidUnp} from './public/counterparty-identity.js';
const months=['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
const boundary='(?<![\\p{L}\\d])';
const end='(?![\\p{L}\\d])';
// Recognize a possible month for clarification; only calendar() validates a date.
const monthWord='(?:янв|фев|мар|апр|июн|июл|авг|сен|окт|ноя|дек)[а-я]{0,8}|ма[яй]';
const dateTokens=new RegExp(boundary+'(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\.\\d{1,2}\\.\\d{4}|\\d{1,2}\\s+(?:'+monthWord+')(?:\\s+\\d{2,4}(?:\\s+года)?)?|послезавтра|завтра|сегодня|через\\s+(?:(?:две|\\d{1,3})\\s+)?(?:неделю|недели|недель|день|дня|дней))'+end,'giu');
const declaration=/(?:обеща(?:л[аои]?|ют|ет)(?!\p{L})|(?:добав(?:ь|ить)|запи(?:ши|сать)|зарегистрируй|созда(?:й|ть)|подготовь|внеси|оформи)(?:те)?[^.!?]{0,40}(?:обеща?ни|план[-‑– ]поступлени)[ея])/iu;
// The debt is explicitly incoming even when the Russian word for "promise" is mistyped.
const incomingDebt=/(?:^|[,;:.!]\s*|(?<!\p{L})(?:обеща?ни|план[-‑– ]поступлени)[ея]\s+)(?:мне|нам)\s+должны\s+(?:выпл[ао]тить|заплатить|перечислить)(?!\p{L})/iu;
const creationPrefix=/^(?:(?:(?:добавь|запиши|зарегистрируй|создай|подготовь|внеси|оформи)(?:те)?|давай(?:те)?\s+добавим|хочу\s+добавить)\s+(?:новое\s+)?|новое\s+)(?:обеща?ни|план[-‑– ]поступлени)[ея](?!\p{L})[,.!;:\s]*/iu;
// An affirmative recording request can name an expected receipt without using the term «план-поступление».
const scheduledReceipt=/^(?:пожалуйста[,\s]+)?(?:запланируй(?:те)?|добавь(?:те)?|запиши(?:те)?|создай(?:те)?|внеси(?:те)?)\s+(?:(?:ожидаемое|плановое)\s+)?поступление(?!\p{L})/iu;
const recordExpectation=/^(?:пожалуйста[,\s]+)?(?:запиши(?:те)?|отметь(?:те)?|зафиксируй(?:те)?)\s*,?\s*что\s+[^.!?;]{0,80}(?<!\p{L})(?:жд[её]м|ожидаем)\s+(?=\d|поступлени[ея]|оплат[уы])/iu;
const rublesAndKopecks=/(?<![\p{L}\d.,])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,8})\s+руб(?:ль|ля|лей|\.?)\s+(\d{1,2})\s+коп(?:ейка|ейки|еек|\.?)(?!\p{L})/giu;
const unpairedKopecks=/(?<!\p{L})коп(?:ейка|ейку|ейки|еек|\.?)(?!\p{L})/giu;
const quotedParty=/«[^»]*»|"[^"]*"|„[^“”]*[“”]|“[^”]*”/gu;
const suppliedUnp=/(?<!\p{L})унп[\s:#№-]+([a-zа-яё\d-]+)(?![\p{L}\d])/giu;
const promisedBy=/^(.+?)\s+обеща(?:л[аои]?|ет|ют)(?=\s|[,.]|$)/iu;
const normalize=text=>text.normalize('NFKC').toLowerCase().replace(/ё/g,'е').trim();
const blocked=/(?:^|\s)(?:не|отмени|отмена|если|какие|сколько|покажи|какой|перечисли|прогноз|почему|объясни|оплати|переведи|подпиши|открой|спасибо|подтверждаю|подтверди|отказываюсь|готово|согласен|согласна|окей|привет|приветствую|пока|баланс|документы|операции|платеж|погода|как дела|отчёт|отчет|расскажи|проверь|забудь|помоги)(?=[\s,.!?]|$)|\?/iu;
const corrections=/^(?:(?:нет|точнее|поправка|исправление)[,:\s]+|(?:исправь|поменяй|замени|смени)\s+(?:(?:сумму|дату|плательщика)\s+)?(?:на\s+)?)/iu;
const moneyToken=/(?<![\p{L}\d.,+−-])((?:(?:минус\s*[:,]?\s*(?:(?:ровно|около|примерно|byn|usd)\s+)?|[+−‐–—-])\s*)?\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d+)?)(?!\d|[.,]\d)/giu;
const ruble='руб(?:л(?:ей|ями|ях|и|я|ь)|\\.)?';
const russianRuble='(?:(?:российск[а-я]*|рос[.]?)\\s+'+ruble+'|'+ruble+'\\s+(?:рф|россии)|rub|rur|₽)';
const currencies=new RegExp('(?<!\\p{L})(?:'+russianRuble+'|byn|бун(?:ах|ами|ов|ы|а)?|белорусск(?:их|ие|ий|ого|ими)\\s+'+ruble+'|usd|доллар(?:ов|ами|ах|а|ы)?|eur|евро|'+ruble+')'+end,'giu');
export function requestsPayerDirectory(input){
  if(typeof input!=='string')return false;
  const text=normalize(input).replace(/[,!.?]+/gu,' ').replace(/(?:^|\s)пожалуйста(?=\s|$)/gu,' ').replace(/\s+/gu,' ').trim();
  return /^(?:(?:покажи(?:те)?|дай(?:те)?|выведи(?:те)?|открой(?:те)?|хочу (?:увидеть|посмотреть)|можно(?: посмотреть)?)\s+)?(?:весь\s+)?(?:список|варианты)(?:\s+(?:известных\s+)?(?:плательщиков|клиентов))?$/u.test(text) ||
    /^(?:кто (?:есть )?в списке|(?:перечисли(?:те)?|покажи(?:те)?) (?:известных )?плательщиков)$/u.test(text);
}
const required=['payer','amountMinor','currency','date'];
const minsk=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk',year:'numeric',month:'2-digit',day:'2-digit'});
const isoDate=(year,month,day)=>{
  const iso=[String(year),String(month).padStart(2,'0'),String(day).padStart(2,'0')].join('-');
  const ms=Date.parse(iso+'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10)===iso?iso:null;
};
function calendar(value,today){
  const text=normalize(value);
  let m=/^(\d{4})-(\d{2})-(\d{2})$/u.exec(text);
  if(m)return isoDate(+m[1],+m[2],+m[3]);
  m=/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/u.exec(text);
  if(m)return isoDate(+m[3],+m[2],+m[1]);
  m=/^(\d{1,2}) ([а-я]+)(?: (\d{4})(?: года)?)?$/u.exec(text);
  if(m && months.includes(m[2])){
    const month=months.indexOf(m[2])+1,day=+m[1],year=+today.slice(0,4);
    if(m[3])return isoDate(+m[3],month,day);
    const later=(month*100+day)<(Number(today.slice(5,7))*100+Number(today.slice(-2)));
    return isoDate(year+Number(later),month,day);
  }
  let offset=({сегодня:0,завтра:1,послезавтра:2,'через неделю':7,'через две недели':14})[text];
  m=/^через (\d{1,3}) (день|дня|дней|неделю|недели|недель)$/u.exec(text);
  if(m)offset=+m[1]*(m[2].startsWith('нед')?7:1);
  if(typeof offset!=='number')return null;
  const ms=Date.parse(today+'T00:00:00Z')+86400000*offset;
  return Number.isFinite(ms)?new Date(ms).toISOString().slice(0,10):null;
}
// This tests the grammar only. A leap-year anchor allows February 29 in a
// yearless expression. The bank still resolves its actual date when checking
// the request. Compare the original alphabet before calendar() normalizes it.
export function isPromiseDateText(value){
  return typeof value==='string' && value.length<=48 && value===value.trim() &&
    /^[а-я0-9. -]+$/u.test(value) && calendar(value,'2000-01-01')!==null;
}
// A single explicit destination in the latest account-bearing fragment wins.
// Unknown or ambiguous destinations require clarification, and a model-supplied
// account cannot fill a slot that the user never mentioned.
function promisedAccount(inputs){
  const names={main:'основн[а-я]*|main',reserve:'резервн[а-я]*|reserve',usd:'валютн[а-я]*|долларов[а-я]*|usd',archive:'архивн[а-я]*|archive'};
  for(const entry of [...inputs].reverse()){
    const text=entry.toLowerCase().replace(/ё/g,'е').replace(/«[^»]+»|"[^"]+"|„[^“”]+[“”]|“[^”]+”/gu,' ');
    const matches=Object.entries(names).filter(([,form])=>{
      const pattern=new RegExp('(?:^|\\s)(?:на(?:\\s+(?:мой|наш|его))?(?:\\s+счет)?\\s+(?:'+form+')|(?:'+form+')\\s+счет|счет\\s+(?:'+form+'))(?=$|[^а-яa-z])','u');
      return pattern.test(text);
    }).map(([id])=>id);
    const clear=/(?:без\s+(?:указания\s+)?счета|счет\s+не\s+указан)/u.test(text);
    if(matches.length>1 || (matches.length && /(?:^|\s)(?:или|либо)(?:\s|$)/u.test(text)) || (clear && matches.length) || /(?:на|по)\s+(?:[а-я]+\s+)?счет(?:у)?(?=$|[^а-я])/u.test(text) && !matches.length && !clear)return {invalid:true};
    if(clear)return {accountId:null};
    if(matches.length)return {accountId:matches[0]};
  }
  return {};
}
function currencyCode(raw){
  if(/^(?:byn|бун|белорусск)/iu.test(raw) || /^(?:руб[.]?|рубл(?:ей|ями|ях|и|я|ь))$/iu.test(raw))return 'BYN';
  if(/^(?:usd|доллар)/iu.test(raw))return 'USD';
  return null;
}
function amount(raw){
  const clean=raw.replace(/\s/gu,'');
  if(!/^\d{1,8}(?:[.,]\d{1,2})?$/u.test(clean))return null;
  const [whole,fraction='']=clean.split(/[.,]/u),minor=Number(whole+fraction.padEnd(2,'0'));
  return minor>0 && minor<=1e9?minor:null;
}
// Recognize named parties in the subject of a declaration, an explicit payer
// field, or a reply consisting just of a name while that field is outstanding.
function payerName(raw){
  let name=raw.trim().replace(/^[\s,:—–-]+|[\s,.:;!?]+$/gu,'')
    .replace(/^(?:(?:мой|наш|этот)\s+)?(?:клиент(?:ка|а)?|плательщик|партн[её]р|компания|организация)\s*/iu,'').trim();
  if(/^(?:«[^»]+»|"[^"]+"|„[^“”]+[“”]|“[^”]+”)$/u.test(name))name=name.slice(1,-1).trim();
  if(!name || /^(?:ооо|оао|зао|ип)$/iu.test(name) || name.length>80 || !/^[\p{L}][\p{L}\d .&"'«»„“”–-]*$/u.test(name) ||
     /(?:^|\s)(?:завтра|сегодня|послезавтра|вернуть|перечислят|оплатить|поступят|заплатить|платить|оплатит|перевести|перечислить|и|или|либо|мне|нам|ему|я|мы|он|они|она|кто-то|клиент|контрагент|должник|(?:обещани|план[-‑– ]поступлени)[ея]|поступлени[ея]|плат[её]ж|создай|добавь|запиши|обещал[аои]?|на|пожалуйста|да|нет|ой|ок|хорошо|хочу|пусть|будет|сумма|дата|деньги)(?=\s|$)/iu.test(name))return;
  return name;
}
function party(text,standalone){
  const named=/^(?:\s*плательщик\s*[:—-]?\s*|\s*от\s+)(.+)$/iu.exec(text);
  if(named)return payerName(named[1].split(/(?:\s*[,:;]\s*|\s+(?=(?:(?:на|до|к)\s+)?\d|на сумму|к дате))/iu)[0]);
  const subject=promisedBy.exec(text);
  if(subject && payerName(subject[1]))return payerName(subject[1]);
  const after=/^(?:мне|нам)\s+обеща(?:л[аои]?|ют|ет)\s+(.+?)(?=\s+(?:\d|оплатить|перечислить|перевести|заплатить|завтра|сегодня)|[,.]|$)/iu.exec(text);
  if(after)return payerName(after[1]);
  const source=/(?:^|[\s,:])(?:от|плательщик)\s*[:—-]?\s+(.+?)\s*[,.!]?$/iu.exec(text);
  if(source)return payerName(source[1].split(/(?:\s*[,:;]\s*|\s+(?=(?:(?:на|до|к)\s+)?\d|на сумму|к дате))/iu)[0]);
  if(standalone && /^[\p{L}«„“"][\p{L}\d .&"'«»„“”–-]{0,79}$/u.test(text))return payerName(text);
}
export function promiseEvidence(messages,today=minsk.format(Date.now())){
  const terms={},errors=new Set();
  let active=false;
  for(const entry of messages){
    if(typeof entry!=='string' || entry.length>1200)return null;
    let text=entry.replace(/(унп\s*)№/giu,'$1').normalize('NFKC').replace(/\s+/gu,' ').trim();
    if(requestsPayerDirectory(text)){
      if(terms.payer)active=false;
      continue;
    }
    const selected=active && !terms.payer && /^плательщик:\s*(.+)$/iu.exec(text);
    if(selected && selected[1].length<=80 && !/[\p{Cc}]/u.test(entry) && !requestsPayerDirectory(selected[1])){
      if(invalidUnp(selected[1])){errors.add('payer');continue}
      const unp=identityUnp(selected[1]);
      terms.payer=unp?'УНП '+unp:selected[1].trim();errors.delete('payer');continue;
    }
    if(active && !terms.payer){
      const unp=identityUnp(text);
      if(unp){terms.payer='УНП '+unp;errors.delete('payer');continue}
    }
    const replacing=corrections.test(text);
    text=text.replace(corrections,'').replace(/^не\s+[^,]+,\s*а\s+/iu,'');
    const declared=creationPrefix.test(text) || declaration.test(text) || incomingDebt.test(text) || scheduledReceipt.test(text) || recordExpectation.test(text);
    if(!text || blocked.test(text.replace(/сч[её]т\s+не\s+указан/giu,''))){active=false;continue}
    if(declared){
      for(const field of Object.keys(terms))delete terms[field];
      errors.clear();active=true;
    }
    if(!active)continue;
    if(declared)text=text.replace(creationPrefix,'');
    let touched=declared;
    function put(key,value){
      touched=true;
      if(value===undefined){errors.add(key);delete terms[key];}
      else{errors.delete(key);terms[key]=value;}
    }
    // A name such as ООО «12 декабря» supplies no payment date or numeric amount.
    const subject=promisedBy.exec(text);
    const ids=Array.from(text.replace(quotedParty,' ').matchAll(suppliedUnp),m=>identityUnp(m[1]));
    const financialDetails=(subject?text.slice(subject[1].length):text).replace(quotedParty,' ').replace(suppliedUnp,' ');
    const dates=Array.from(financialDetails.matchAll(dateTokens),m=>m[0]);
    if(dates.length)put('date',dates.length===1 && calendar(dates[0],today)?dates[0]:undefined);
    const unquoted=financialDetails.replace(dateTokens,' ').replace(rublesAndKopecks,
      (_,whole,minor)=>whole+','+minor.padStart(2,'0')+' BYN');
    const destination=promisedAccount([unquoted]);
    if(destination.invalid || destination.accountId==='archive')put('accountId',undefined);
    else if(Object.hasOwn(destination,'accountId'))put('accountId',destination.accountId);
    const codes=Array.from(unquoted.matchAll(currencies),m=>currencyCode(m[0]));
    const values=Array.from(unquoted.matchAll(moneyToken),m=>amount(m[0]));
    if(codes.length)put('currency',new Set(codes).size===1 && codes[0]?codes[0]:undefined);
    if(values.length)put('amountMinor',values.length===1 && !unquoted.match(unpairedKopecks) && values[0]?values[0]:undefined);
    const bare=!declared && !dates.length && !codes.length && !values.length && !Object.keys(destination).length;
    let name;
    if(ids.length){
      if(ids.length===1 && ids[0])name='УНП '+ids[0];
      else put('payer',undefined);
    }else name=party(text,bare && (!terms.payer || replacing));
    if(!declared && !name && !ids.length && !Object.keys(destination).length && (dates.length || values.length || codes.length)){
      const rest=unquoted.replace(currencies,' ').replace(moneyToken,' ').replace(unpairedKopecks,' ').replace(/[\s,.:;!?—–-]+/gu,' ').trim();
      const fillers=/^(?:в|к|на|до|за|а|и|или|либо|сумма|сумму|срок|дата|дату|валюта|валюте|составит|будет|пусть|жду|ожидаю|ждем|ждём|тогда|лучше|пожалуйста|го)$/iu;
      if(rest && !rest.split(' ').every(word=>fillers.test(word))){active=false;continue}
    }
    if(name)put('payer',name);
    if(!touched)active=false;
  }
  if(!active)return null;
  const ambiguous=[...errors],missing=required.filter(key=>!Object.hasOwn(terms,key));
  if(errors.has('accountId'))missing.push('accountId');
  return {terms,missing,ambiguous,complete:!missing.length && !ambiguous.length};
}
export function verifiedPromise(args,messages,today=minsk.format(Date.now())){
  const found=promiseEvidence(messages,today);
  return found?.complete?verifyPromiseFields(args,found.terms,today):null;
}
export function verifyPromiseFields(args,terms,today){
  if(!args || typeof args.payer!=='string' || typeof args.date!=='string')return null;
  const comparableName=s=>identityUnp(s)??normalize(s).replace(/[«»„“”]/gu,'"');
  const name=comparableName(terms.payer);
  const simplified=name.replace(/^(?:ооо|оао|зао|ип)\s+/u,'').replace(/^[«"]|[»"]$/gu,'');
  if(![name,simplified].includes(comparableName(args.payer)) || terms.amountMinor!==args.amountMinor ||
     terms.currency!==args.currency || calendar(args.date,today)!==calendar(terms.date,today) ||
     (args.accountId!==undefined && args.accountId!==terms.accountId))return null;
  return terms;
}

// Only a standalone date correction can reuse the payer and amount of an existing card.
export function promiseDateChange(message){
  const text=normalize(message).replace(/[.!]+$/u,'').trim();
  const dates=[...text.matchAll(dateTokens)].map(match=>match[0]);
  const pattern=text.replace(dateTokens,'@').replace(/\s+/gu,' ').trim();
  if(dates.length===2 && /^(?:нет[, ]+)?не (?:на )?@,? (?:а )?(?:на )?@$/u.test(pattern))
    return {previous:dates[0],date:dates[1]};
  if(dates.length===1 && /^(?:(?:нет[, ]+|поправка[: ,]+|точнее |лучше |тогда |давай |перенеси(?:те)? |(?:измени|поменяй|исправь) дату )*)(?:на |к )?@$/u.test(pattern))
    return {date:dates[0]};
}
export function correctedPromiseDate(change,previous,today){
  if(change.previous && calendar(change.previous,today)!==previous)return;
  return calendar(change.date,today)?change.date:undefined;
}
