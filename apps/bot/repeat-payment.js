import {createHash} from 'node:crypto';

const identifier = /^[a-zA-Z0-9_-]{1,80}$/;
const names = {
  мастерская:['мастерская','мастерскую','мастерской'],
  типография:['типография','типографию','типографии'],
  студия:['студия','студию','студии']
};
const accounts = {main:'основного', reserve:'резервного', usd:'валютного', archive:'архивного'};
const months = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const booked = new Set(['posted', 'booked', 'settled', 'completed', 'success', 'successful', 'succeeded']);

// Cancelling a repeat choice ends only the lookup. It never mutates a bank draft.
export function declinesRepeat(message,awaitingChoice){
  const text=message.trim().toLowerCase().replace(/ё/gu,'е').replace(/[.,!…]+/gu,' ').replace(/(?:^|\s)пожалуйста(?=\s|$)/gu,' ').replace(/\s+/gu,' ').trim();
  return /^(?:(?:нет|передумал[аи]?) )?(?:не повторяй(?:те)?|не надо повторять|не нужно повторять)(?: (?:этот|последний|выбранный))?(?: (?:платеж|перевод))?$/u.test(text) ||
    awaitingChoice && /^(?:нет|отмена|отмени(?:те)? повтор|передумал[аи]?|ничего не повторяй(?:те)?)$/u.test(text);
}

export function misstatesRepeatRefusal(answer){
  const text=answer.toLowerCase().replace(/ё/gu,'е');
  return /(?:укажите|назовите|выберите|уточните|нужны)[^.!?\n]{0,65}(?:получател|сумм|счет|валют)|(?:отменил[аи]?|удалил[аи]?)\s+(?:этот\s+)?(?:черновик|перевод|платеж)|(?:черновик|перевод|платеж)\s+(?:отменен|удален|подтвержден)/u.test(text);
}

// The bank's v1 ledger stores posted movements without a status. Drafts and
// expected income live outside that ledger. Treat unknown explicit states as ineligible.
export function postedOutgoing(tx) {
  return tx?.direction === 'outgoing' && (!Object.hasOwn(tx, 'status') || booked.has(tx.status)) &&
    typeof tx.at === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(tx.at) &&
    Number.isFinite(Date.parse(tx.at)) && typeof tx.id === 'string' && identifier.test(tx.id);
}

function normalize(text) {
  return text.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е')
    .replace(/[«»„“”"#№]/gu, ' ').trim().replace(/\s+/gu, ' ');
}

// Consume the complete description. An ID with a conflicting amount, or
// an unknown qualifier, must never silently become permission to repeat.
function describes(text, tx, payee) {
  const name = normalize(payee?.name || '');
  const brand = normalize(/«([^»]+)»/u.exec(payee?.name || '')?.[1] || '');
  const date = tx.at.slice(0, 10);
  const [year, month, day] = date.split('-');
  const forms = names[name.split(' ')[0]] || [];
  const suffix = /^демо-(\d{3})$/u.exec(brand)?.[1];
  const price = String(tx.amountMinor / 100);
  const aliases = [
    name, ...forms.flatMap(form => [form, form+' '+brand, suffix && form+' '+suffix]), brand, tx.id.toLowerCase(), String(tx.payeeId || '').toLowerCase(),
    date, [day,month,year].join('.'), [Number(day),months[Number(month)-1],year].join(' '),
    [Number(day),months[Number(month)-1]].join(' '), tx.accountId, accounts[tx.accountId],
    price, (tx.amountMinor / 100).toFixed(2), String(tx.currency || '').toLowerCase(),
    ...(tx.currency==='BYN'?['рублей','рубля','рубль']:tx.currency==='USD'?['долларов','доллара','доллар']:[])
  ].filter(Boolean).sort((a,b)=>b.length-a.length);
  let rest = ' ' + text.replace(/(\d),(\d)/gu, '$1.$2').replace(/,\s*/gu, ' ') + ' ';
  let matched = false;
  for (const alias of new Set(aliases)) {
    const needle = ' ' + alias + ' ';
    if (rest.includes(needle)) {
      rest = rest.replace(needle, ' ');
      matched = true;
    }
  }
  return matched && rest.trim().split(/\s+/u).every(w =>
    ['', 'id', 'платеж', 'перевод', 'списание', 'операцию', 'операция', 'от', 'за', 'на',
      'сумму', 'получателю', 'в', 'для', 'по', 'с', 'со', 'счета', 'счету'].includes(w));
}

function select(rows, selector, payees) {
  let text = normalize(selector).replace(/[.!?]$/u, '').trim();
  const latest = !text || /^(?:последний|последнюю|последнее)(?:\s|$)/u.test(text);
  if (latest) text = text.replace(/^(?:последний|последнюю|последнее)\s*(?:платеж|перевод|списание|операцию)?\s*/u, '');
  const matches = text ? rows.filter(tx => describes(text, tx, payees.get(tx.payeeId))) : rows;
  if (!latest || !matches.length) return matches;
  const when = Math.max(...matches.map(tx => Date.parse(tx.at)));
  return matches.filter(tx => Date.parse(tx.at) === when);
}

// A repeat searches the complete ledger. Once the bank resolves one row, later
// tool calls may refer only to that row and its checked payment terms.
export function boundPaymentTool(tool, transaction, terms) {
  const name=tool.function.name;
  let fields={};
  if(name==='transactionReference')fields={accountId:transaction.accountId,transactionId:transaction.id,mode:'repeat'};
  if(name==='propose')fields={accountId:terms.accountId,payeeId:terms.payeeId,amountMinor:terms.amountMinor,currency:terms.currency};
  const properties=Object.fromEntries(Object.entries(fields).map(([field,value])=>
    [field,{...tool.function.parameters.properties[field],enum:[value]}]));
  return {...tool,function:{...tool.function,parameters:{...tool.function.parameters,properties,required:Object.keys(fields)}}};
}

export function repeatChoicesText(result, accounts) {
  const names=new Map(accounts.map(account=>[account.id,account.name]));
  const lines=result.options.map((tx,index)=>{
    const amount=(tx.amountMinor/100).toLocaleString('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2});
    const date=tx.at.slice(0,10).split('-').reverse().join('.');
    return `${index+1}. ${tx.recipientName} · ${amount} ${tx.currency} · ${names.get(tx.accountId)||tx.accountId} · ${date} · № ${tx.id}`;
  });
  const more=result.omitted>0?`\n\nЕщё операций по этому запросу: ${result.omitted}. Уточните дату или номер платежа, чтобы выбрать другую.`:'';
  return 'Какой из этих платежей повторить?\n\n'+lines.join('\n')+more;
}

export function repeatSelection(transactions, directory, selector, choice, answer) {
  const payees = new Map(directory.map(p => [p.id,p]));
  const rows = transactions.filter(postedOutgoing);
  let matches = select(rows, selector, payees).sort((a,b) =>
    Date.parse(b.at)-Date.parse(a.at) || a.id.localeCompare(b.id) || String(a.accountId).localeCompare(String(b.accountId)));
  // Fingerprint the offered operations so a later reply cannot select new or changed data.
  const signature = createHash('sha256').update(JSON.stringify(matches.map(t =>
    JSON.stringify([t.id,t.accountId,t.payeeId,t.amountMinor,t.currency,t.at,payees.get(t.payeeId)?.name])))).digest('hex');
  if (choice) {
    if (choice.signature !== signature) return {status:'history_changed'};
    const ordinals = ['первый','второй','третий','четвертый','пятый','шестой','седьмой','восьмой'];
    const reply = normalize(answer);
    const ordinal = /^(?:вариант\s+)?([1-8])$/u.exec(reply);
    const index = ordinal ? Number(ordinal[1])-1 : ordinals.indexOf(reply);
    matches = index<0 ? select(matches, answer, payees) : matches.slice(index,index+1);
  }
  const options = matches.slice(0,8).map(({id,accountId,payeeId,amountMinor,currency,at}) =>
    ({id,accountId,payeeId,amountMinor,currency,at,recipientName:payees.get(payeeId)?.name}));
  if (!matches.length) return {status:'no_matching_payment'};
  if (matches.length === 1) {
    const tx = options[0];
    if (!['main','reserve','usd','archive'].includes(tx.accountId) || !payees.has(tx.payeeId) ||
        !['BYN','USD'].includes(tx.currency) || !Number.isSafeInteger(tx.amountMinor) || tx.amountMinor < 1 || tx.amountMinor > 1000000000)
      return {status:'reference_unavailable'};
    return {status:'selected', transaction:tx};
  }
  return {status:choice?'unresolved':'clarify_once', options, omitted:matches.length-options.length, signature};
}
