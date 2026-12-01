const months=['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
const boundary='(?<![\\p{L}\\d])';
const end='(?![\\p{L}\\d])';
const dateTokens=new RegExp(boundary+'(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\.\\d{1,2}\\.\\d{4}|\\d{1,2}\\s+(?:'+months.join('|')+')(?:\\s+\\d{2,4}(?:\\s+года)?)?|послезавтра|завтра|сегодня|через\\s+(?:(?:две|\\d{1,3})\\s+)?(?:неделю|недели|недель|день|дня|дней))'+end,'giu');
const declaration=/(?:обеща(?:л[аи]?|ют|ет)(?!\p{L})|(?:добав(?:ь|ить)|запи(?:ши|сать)|зарегистрируй|созда(?:й|ть)|подготовь|внеси|оформи)(?:те)?[^.!?]{0,40}обещани[ея])/iu;
const normalize=text=>text.normalize('NFKC').toLowerCase().replace(/ё/g,'е').trim();
const blocked=/(?:^|\s)(?:не|отмени|отмена|если|какие|сколько|покажи|какой|перечисли|прогноз|почему|объясни|оплати|переведи|подпиши|открой|спасибо|подтверждаю|подтверди|отказываюсь|готово|согласен|согласна|окей|привет|приветствую|пока|баланс|документы|операции|платеж|погода|как дела|отчёт|отчет|расскажи|проверь|забудь|помоги)(?=[\s,.!?]|$)|\?/iu;
const corrections=/^(?:(?:нет|точнее|поправка|исправление)[,:\s]+|(?:исправь|поменяй|замени)\s+(?:(?:сумму|дату|плательщика)\s+)?(?:на\s+)?)/iu;
const moneyToken=/(?<![\p{L}\d.,+−-])([+−-]?\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d+)?)(?!\d|[.,]\d)/gu;
const currencies=new RegExp('(?<!\\p{L})(?:byn|бун(?:ах|ами|ов|ы|а)?|белорусск(?:их|ие|ий|ого|ими)\\s+рубл(?:ей|ями|я|ь|и)|usd|доллар(?:ов|ами|ах|а|ы)?|eur|евро|rub|рубл(?:ей|и|ях|я|ь))'+end,'giu');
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
  if(/^(?:byn|бун|белорусск)/iu.test(raw))return 'BYN';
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
    .replace(/^(?:(?:мой|наш|этот)\s+)?(?:клиент(?:ка)?|плательщик|партн[её]р|компания|организация)\s*/iu,'').trim();
  if(/^(?:«[^»]+»|"[^"]+"|„[^“”]+[“”]|“[^”]+”)$/u.test(name))name=name.slice(1,-1).trim();
  if(!name || /^(?:ооо|оао|зао|ип)$/iu.test(name) || name.length>80 || !/^[\p{L}][\p{L}\d .&"'«»„“”–-]*$/u.test(name) ||
     /(?:^|\s)(?:завтра|сегодня|послезавтра|вернуть|перечислят|оплатить|поступят|заплатить|платить|оплатит|перевести|перечислить|и|или|либо|мне|нам|ему|я|мы|он|они|она|кто-то|клиент|контрагент|должник|обещани[ея]|поступлени[ея]|плат[её]ж|создай|добавь|запиши|обещал[аи]?|на|пожалуйста|да|нет|ой|ок|хорошо|хочу|пусть|будет|сумма|дата|деньги)(?=\s|$)/iu.test(name))return;
  return name;
}
function party(text,standalone){
  const named=/^(?:\s*плательщик\s*[:—-]?\s*|\s*от\s+)(.+)$/iu.exec(text);
  if(named)return payerName(named[1].split(/(?:\s*[,;]\s*|\s+(?=\d|на сумму|к дате))/iu)[0]);
  const subject=/^(.+?)\s+обеща(?:л[аи]?|ет|ют)(?=\s|[,.]|$)/iu.exec(text);
  if(subject && payerName(subject[1]))return payerName(subject[1]);
  const after=/^(?:мне|нам)\s+обеща(?:л[аи]?|ют|ет)\s+(.+?)(?=\s+(?:\d|оплатить|перечислить|перевести|заплатить|завтра|сегодня)|[,.]|$)/iu.exec(text);
  if(after)return payerName(after[1]);
  const source=/(?:^|[\s,:])(?:от|плательщик)\s*[:—-]?\s+(.+?)\s*[,.!]?$/iu.exec(text);
  if(source)return payerName(source[1].split(/(?:\s*[,;]\s*|\s+(?=\d|на сумму|к дате))/iu)[0]);
  if(standalone && /^[\p{L}«„“"][\p{L}\d .&"'«»„“”–-]{0,79}$/u.test(text))return payerName(text);
}
export function promiseEvidence(messages,today=minsk.format(Date.now())){
  const terms={},errors=new Set();
  let active=false;
  for(const entry of messages){
    if(typeof entry!=='string' || entry.length>1200)return null;
    let text=entry.normalize('NFKC').replace(/\s+/gu,' ').trim();
    const replacing=corrections.test(text);
    text=text.replace(corrections,'').replace(/^не\s+[^,]+,\s*а\s+/iu,'');
    const declared=declaration.test(text);
    if(!text || blocked.test(text.replace(/сч[её]т\s+не\s+указан/giu,''))){active=false;continue}
    if(declared){
      for(const field of Object.keys(terms))delete terms[field];
      errors.clear();active=true;
    }
    if(!active)continue;
    let touched=declared;
    function put(key,value){
      touched=true;
      if(value===undefined){errors.add(key);delete terms[key];}
      else{errors.delete(key);terms[key]=value;}
    }
    const dates=Array.from(text.matchAll(dateTokens),m=>m[0]);
    if(dates.length)put('date',dates.length===1 && calendar(dates[0],today)?dates[0]:undefined);
    let remaining=text.replace(dateTokens,' ');
    const destination=promisedAccount([remaining]);
    if(destination.invalid || destination.accountId==='archive')put('accountId',undefined);
    else if(Object.hasOwn(destination,'accountId'))put('accountId',destination.accountId);
    // Exclude the company name before scanning digits or currency words.
    const subject=/^(.+?)\s+обеща(?:л[аи]?|ет|ют)(?=\s|[,.]|$)/iu.exec(remaining);
    if(subject)remaining=remaining.slice(subject[1].length);
    const unquoted=remaining.replace(/«[^»]*»|"[^"]*"|„[^“”]*[“”]|“[^”]*”/gu,' ');
    const codes=Array.from(unquoted.matchAll(currencies),m=>currencyCode(m[0]));
    const values=Array.from(unquoted.matchAll(moneyToken),m=>amount(m[0]));
    if(codes.length)put('currency',new Set(codes).size===1 && codes[0]?codes[0]:undefined);
    if(values.length)put('amountMinor',values.length===1 && values[0]?values[0]:undefined);
    const bare=!declared && !dates.length && !codes.length && !values.length && !Object.keys(destination).length;
    const name=party(text, bare && (!terms.payer || replacing));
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
  if(!found?.complete || !args || typeof args.payer!=='string' || typeof args.date!=='string')return null;
  const {terms}=found;
  const comparableName=s=>normalize(s).replace(/[«»„“”]/gu,'"');
  const name=comparableName(terms.payer);
  const simplified=name.replace(/^(?:ооо|оао|зао|ип)\s+/u,'').replace(/^[«"]|[»"]$/gu,'');
  if(![name,simplified].includes(comparableName(args.payer)) || terms.amountMinor!==args.amountMinor ||
     terms.currency!==args.currency || calendar(args.date,today)!==calendar(terms.date,today) ||
     (args.accountId!==undefined && args.accountId!==terms.accountId))return null;
  return terms;
}
