// This vocabulary is the source of outbound words. Never forward an unmatched token.
const words = text => new Set(text.trim().split(/\s+/u));
const vocabulary = words(`
  я мы мне нам меня мой моя мои моих моего своей им вы ты он они его кому какой какие какая какое какого
  сколько кто что когда где как зачем почему покажи покажите покажешь найди найдите найти открой открыть откройте
  да нет не или и а с со из в во на к по от до за для при без после между у про о через вместо только если пусть
  будет тогда уже снова другой другая другую еще опять сначала пожалуйста можно нужно надо хочу
  основной основного основном основным основы резервный резервного резервном резервным валютный валютного валютном валютным
  счет счета счете счетом счету счетов счетам счетах средства средств деньги денег остаток остатка остатки остатках
  доступно доступный доступные доступных есть хватит недостаточно хватает комиссию комиссия комиссии списания списание списать
  переведи переведите перевести перевод перевода переводов переводы переводом оплати оплатите оплатить оплата оплаты
  заплати заплатить платеж платежа платежей платежи платежку платежка платежное поручение поручения подготовь подготовьте
  подготовить сделай сделайте оформи оформите оформить создай создайте создать собери собрать один два две несколько оба
  каждый каждому одинаковую первый первая второй вторая третий третья последний последнюю предыдущий предыдущую общую вместе
  сумму сумма суммы сумме суммой суммах отдельно уточни уточните уточнить исправь исправить измени изменить поменяй
  получатель получателю получателя получатели получателей плательщик плательщику плательщика плательщиков контрагент
  контрагента контрагенту контрагенты контрагентов выбери выбираю выбрать выбранный выбранного существующего нового новый
  имя имени название названию наименование наименованию справочник справочника справочнике список списка списке поиск
  проверка проверки проверку проверить проверь условия условие статус карточка карточку черновик черновика черновики
  подтверждение подтверждения подтвердить подтверди отменить отмени повтор повтори повторить реквизиты реквизитам
  добавь добавить зарегистрируй запланируй запланировать запланировано запланированный план план-поступление план-поступления
  поступление поступления поступлений поступит поступило приход приходы ожидаемые ожидается ожидаю обещал обещала обещали
  пообещали обещание заплатят должны выплатить должен должна обещано сверить сверь клиент клиента клиентах ждать ждем
  фактический фактически прогноз график наглядно сегодня завтра послезавтра вчера позавчера месяц месяца месяцем
  неделя неделю недели недель текущую текущий следующий следующую период даты дата срок срока числу включительно валюта валюте валюту валютой
  история истории операций операцию операция операции выписка выписку доход расходы расход оплачено
  входящие исходящие баланс баланса показать документы документ документа подписать подпиши отправь отправить
  подпись подписи версию квитанция квитанцию чек чека последней договора договор накладная накладную
  установить порог порога минимальный настройка настройку предупреждение подтвержден подтверждено отменен
  чаты чат историю диалога помощник обзор действия агента помоги доступен доступна доступны помощь сведения
  подготовлен готова готов правильно неверно неясно нету неизвестен указан указанного сейчас позже рублевый долларовый
  перечисли перечислите перечислить прочитай прочтите прочитать назови назовите укажи укажите дай опиши
  названия номера номером условиями детали подробнее все всех всего моем моему включая последних
  банковский банковская банковские банковских банке доступного доступной сохраненные сохраненный
  настроенные включенные выключенные пороги порогов остатков счетами установи поставь
  документов документу документом документе документам квитанции квитанций квитанциям квитанцией
  смета смету сметы накладной подписью подписанию подписанный подписанные неподписанный
  подтверждении подтвержденные неподтвержденные проведенным проведенных проведенные переводам переводах
  чатов чатах форма форме форму формы демопоступление демопоступления сроку сроки датой дату
  последняя последнее последнего последнем предыдущие раннюю позднюю первую
  входящая входящую входящих исходящая исходящую исходящих последним
  операциям операциях контрагентом контрагенте контрагентам контрагентами плательщикам
  фактические ожидаемый прогнозируемый прогнозный остатке день дня конец копейками копеек графику
  завтрашний оплате платежам получателе получателям статусы статусу
  просто объясни объясните расскажи расскажите означает значит такое термин зачисления никакой готовить
`);
const currencies = new Map();
for (const [canonical, names] of [
  ['BYN', 'byn бун буна бунов буны бунах'],
  ['USD', 'usd доллар доллара долларов доллары долларах бакс бакса баксов'],
  ['EUR', 'eur евро'], ['RUB', 'rub'], ['рублей', 'руб р рубль рубля рублей рубли рублях']
]) for (const word of names.split(' ')) currencies.set(word, canonical);
const months = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const financialContext = words(`переведи переведите перевести перевод перевода переводы оплати оплатите оплатить заплати
  заплатить платеж платежа платежей платежку платежка поручение сумма сумму суммы суммой добавь запланируй поступление
  план-поступление обещали обещал пообещали заплатят выплатить обещание срок прогноз операции операций выписку
  график период баланс остаток остатке порог порога пороги порогов оплате платежам`);
const identityLabels = words(`унп инн телефон телефона тел мобильный мобильного паспорт паспорта адрес адресу адреса
  улица улицы ул проспект проспекта просп дом квартира квартира кв офис индекс бик swift bic iban email e-mail
  почта почты почту пароль токен ключ ключа пин pin снилс рождения родился родилась номер номера номеру код кода
  договору серия серии фамилия отчество фио логин уид uuid id secret token адресе идентификатор`);
const legalForms = words('ооо оао зао уп чуп ип руп кфх одо пао llc ltd inc');
const subjectLabels = words('получателю получатель получателя плательщику плательщик плательщика контрагенту контрагент контрагента клиент клиенту');
const paymentVerbs = words('оплати оплатите оплатить переведи переведите перевести заплати заплатите заплатить перечисли перечислите перечислить');
const prepareVerbs = words('оформи оформите создай создайте сделай сделайте подготовь подготовьте отправь отправьте');
const paymentNouns = words('платеж платежи платежку перевод переводы поручение оплату');
const nameBoundaries = words('с со из на к за в во по для от до без если или через сегодня завтра послезавтра');
const accountTypes = words('основной основного основном основным основы резервный резервного резервном резервным валютный валютного валютном валютным');
const accountNouns = words('счет счета счету счете счетом');
const recordAttributes = words('номер номера и его ее их сумму дату условия статус версию');
const punctuation = new Set([',','.','!', '?',':',';']);
const quotes = new Map([['«','»'],['“','”'],['„','“'],['‘','’'],['"','"'],["'","'"],['`','`'],['[',']'],['(',')'],['{','}']]);
const closeQuotes = new Set(quotes.values());
const norm = value => value.normalize('NFC').toLowerCase().replaceAll('ё','е');

function tokenize(text) {
  const result = [];
  const add = (start,end,kind) => result.push({start,end,kind,key:norm(text.slice(start,end))});
  for (let pos=0; pos<text.length;) {
    if (/\s/u.test(text[pos])) { pos++; continue; }
    const start=pos;
    if (quotes.has(text[pos])) {
      const stack=[quotes.get(text[pos++])];
      while (pos<text.length && stack.length) {
        const char=text[pos++];
        if (char==='\\' && pos<text.length) pos++;
        else if (stack.at(-1)===char) stack.pop();
        else if (quotes.has(char)) stack.push(quotes.get(char));
      }
      add(start,pos,'private'); continue;
    }
    if (closeQuotes.has(text[pos])) { add(pos,pos+1,'private'); pos++; continue; }
    while (pos<text.length && !/\s/u.test(text[pos]) && !quotes.has(text[pos]) && !closeQuotes.has(text[pos])) pos++;
    let end=pos;
    while (end>start && punctuation.has(text[end-1])) end--;
    if (end>start) add(start,end,'word');
    for (let p=end;p<pos;p++) add(p,p+1,'punct');
  }
  return result;
}

function textContext(tokens) {
  const has=words=>tokens.some(t=>t.kind==='word' && words.has(t.key));
  return {financial:has(financialContext), payment:has(paymentVerbs) || (has(prepareVerbs) && has(paymentNouns))};
}

// A known bank name can split a sentence into several plain text fragments.
// Keep their context so a following amount is still recognized as an amount.
export const contourTextContext=text=>textContext(tokenize(text));

const moneyNumber = /^(-?)(0|[1-9]\d{0,4})(?:[.,](\d{1,2}))?$/u;
function amountAt(tokens,i) {
  const word=tokens[i]?.key, joined=/^(-?\d+(?:[.,]\d+)?)([a-zа-я]+)$/u.exec(word);
  const money=moneyNumber.exec(joined?.[1] ?? word);
  const unit=currencies.get(joined?.[2] ?? tokens[i+1]?.key);
  if (!money || !unit) return;
  let end=i+(joined?1:2), fraction=money[3];
  if (fraction===undefined && unit==='рублей' && /^\d{1,2}$/u.test(tokens[end]?.key) &&
      /^(?:коп|копейка|копейки|копеек)$/u.test(tokens[end+1]?.key)) {
    fraction=tokens[end].key.padStart(2,'0'); end+=2;
  }
  return {end,safe:money[1]+money[2]+(fraction===undefined?'':'.'+fraction)+' '+unit};
}

function dateAt(tokens,i) {
  const word=tokens[i].key;
  const iso=/^(20\d\d)-(\d\d)-(\d\d)$/u.exec(word), local=/^(\d{1,2})\.(\d{1,2})\.(20\d\d)$/u.exec(word);
  let year, month, day, end=i+1;
  if (iso) [,year,month,day]=iso;
  else if (local) [,day,month,year]=local;
  else {
    month=months.indexOf(tokens[i+1]?.key)+1;
    if (!month || !/^\d{1,2}$/u.test(word)) return;
    day=word; end++;
    if (/^20\d\d$/u.test(tokens[end]?.key)) year=tokens[end++].key;
  }
  const date=new Date(Date.UTC(Number(year??2000), Number(month)-1, Number(day)));
  if (date.getUTCMonth()!==Number(month)-1 || date.getUTCDate()!==Number(day)) return;
  return {end,safe:Number(day)+' '+months[Number(month)-1]+(year?' '+year:'')};
}

function accountPhrase(tokens,i) {
  const current=tokens[i].key,previous=tokens[i-1]?.key;
  return accountTypes.has(current) && (nameBoundaries.has(previous) || accountNouns.has(tokens[i+1]?.key)) ||
    accountNouns.has(current) && (nameBoundaries.has(previous) || accountTypes.has(previous));
}

function nameEnd(tokens,start) {
  let end=start+1;
  while(end<tokens.length && tokens[end].kind!=='punct' && !nameBoundaries.has(tokens[end].key) &&
        !amountAt(tokens,end) && !dateAt(tokens,end) && !accountPhrase(tokens,end))end++;
  return end;
}

// The callback owns a request-local reversible map. It receives original text only locally.
export function encodeContourText(text,pseudonym,context) {
  if (typeof text!=='string' || typeof pseudonym!=='function') throw new TypeError('Invalid private text encoder input');
  if (text.length>16000) return pseudonym(text,'text');
  const tokens=tokenize(text), output=[];
  const {financial:contextual,payment}=context??textContext(tokens);
  let afterAmount=-1;
  let pending=null;
  const flush=()=>{
    if (pending) output.push(pseudonym(text.slice(pending.start,pending.end),pending.kind));
    pending=null;
  };
  const hide=(first,last,kind='text')=>{
    if (pending) pending.end=last.end;
    else pending={start:first.start,end:last.end,kind};
  };
  for(let i=0;i<tokens.length;) {
    const t=tokens[i], next=tokens[i+1];
    if (t.kind==='punct') {
      flush();
      if (output.at(-1)!==t.key) output.push(t.key);
      i++;continue;
    }
    if (t.kind==='word' && (identityLabels.has(t.key) || legalForms.has(t.key) || t.key==='№')) {
      // A request for a document's number carries no identifier value. Only
      // allow this grammatical use when the whole remaining suffix is public.
      if (['номер','номера'].includes(t.key) &&
          ['назови','укажи','его','ее','их'].includes(tokens[i-1]?.key) &&
          tokens.slice(i+1).every(x=>x.kind==='punct' || x.kind==='word' && recordAttributes.has(x.key))) {
        flush();output.push(t.key);i++;continue;
      }
      // After an explicit identifier label an otherwise ordinary number/word can itself be secret.
      let j=i+1;
      if (legalForms.has(t.key) && next?.kind==='private') j++;
      else while (j<tokens.length && tokens[j].key!==';' && !/[\r\n]/u.test(text.slice(tokens[j-1].end,tokens[j].start))) j++;
      hide(t,tokens[j-1],'identity');i=j;continue;
    }
    if (t.kind==='word' && subjectLabels.has(t.key)) {
      const start=next?.key===':'?i+2:i+1;
      const subject=tokens[start];
      if(subject && subject.kind!=='punct' && !nameBoundaries.has(subject.key) &&
         !amountAt(tokens,start) && !dateAt(tokens,start) &&
         (payment || subject.kind==='private' || !vocabulary.has(subject.key) || /^\p{Lu}/u.test(text[subject.start]))){
        flush();output.push(t.key);
        if(start===i+2)output.push(':');
        const end=nameEnd(tokens,start);
        hide(subject,tokens[end-1],'name');i=end;continue;
      }
    }
    const amount=t.kind==='word' && amountAt(tokens,i);
    const knownValue=amount || (t.kind==='word' && dateAt(tokens,i));
    // Bare identifiers are never amounts. Terse, explicitly denominated answers are accepted.
    const terse=knownValue && i===0 && tokens.slice(knownValue.end).every(x=>x.kind==='punct');
    const previous=tokens[i-1];
    const looksLikeIdTail=previous && /[\d@_+\/]/u.test(previous.key);
    if (knownValue && (contextual || terse) && !looksLikeIdTail) {
      if(amount)afterAmount=knownValue.end;
      flush();output.push(knownValue.safe);i=knownValue.end;continue;
    }
    const namedCurrency=t.kind==='word' && currencies.get(t.key);
    if (namedCurrency && (['в','валюта','валюте'].includes(previous?.key) || tokens.length===1)) {
      flush();output.push(namedCurrency);i++;continue;
    }
    // A new counterparty can be named entirely with public banking words.
    // Reserve names in a payment's recipient position before vocabulary lookup.
    if(payment && t.kind==='word' && i>0 && !nameBoundaries.has(t.key) && !accountPhrase(tokens,i) &&
       !currencies.has(t.key) && !paymentVerbs.has(t.key) && !subjectLabels.has(t.key) &&
       (i===afterAmount || /^\p{Lu}/u.test(text[t.start]) ||
        paymentVerbs.has(previous.key) && amountAt(tokens,nameEnd(tokens,i)))){
      const end=nameEnd(tokens,i);
      hide(t,tokens[end-1],'name');i=end;continue;
    }
    // A capitalized bank noun can also be part of an unregistered multiword name.
    const nameContinuation=pending && /^\p{Lu}/u.test(text[t.start]) && !financialContext.has(t.key);
    if (t.kind==='word' && vocabulary.has(t.key) && !nameContinuation) {
      flush();output.push(t.key);i++;continue;
    }
    hide(t,t,t.kind==='private'?'literal':'text');i++;
  }
  flush();
  return output.join(' ');
}
