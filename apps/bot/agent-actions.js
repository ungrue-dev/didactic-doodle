import {matchesTransaction,validStatementPeriod} from './public/transaction-search.js';
/** Request-local outcomes. An interrupted call retains its unconfirmed outcome. */
export function agentActions() {
  /** @type {import('./public/action-log.js').ActionEvent[]} */
  const events = [];
  /** @param {import('./public/action-log.js').ActionEvent} unconfirmed */
  function begin(unconfirmed) {
    const index = events.push(unconfirmed) - 1;
    /** @param {import('./public/action-log.js').ActionEvent} outcome */
    return outcome => { events[index] = outcome };
  }
  return {events, begin};
}

const validRows = {
  accounts: row => typeof row?.id === 'string' && Number.isSafeInteger(row.balanceMinor),
  payees: row => typeof row?.id === 'string' && typeof row.name === 'string',
  transactions: row => typeof row?.id === 'string' && Number.isSafeInteger(row.amountMinor)
};

// Recognize the whole single-record question before binding its filters. A
// different account, date or other qualifier must not be silently discarded.
const singleNamed=/^(?:пожалуйста[, ]+)?(?:найди(?:те)?|покажи(?:те)?|посмотри(?:те)?)\s+(?:мне\s+)?(последнюю|первую)\s+(?:(входящую|исходящую)\s+)?(?:операцию|транзакцию)\s+(?:по контрагенту|с контрагентом|по получателю|по отправителю)\s+(.+?)(?:\s+с\s+(\d{4}-\d{2}-\d{2})\s+по\s+(\d{4}-\d{2}-\d{2}))?[.!?]?(?:\s+(?:назови(?:те)?|укажи(?:те)?) (?:сумму и дату|дату и сумму)[.!?]?)?$/iu;
function exactParty(raw){
  // Spaces and punctuation are legal inside the quoted trading name. Extra
  // conditions following its closing quote make this a general search instead.
  const quoted=/^(?:[\p{L}\p{N}-]+\s+){0,5}[«„“"][^»“”"\r\n]{1,100}[»“”"]$/u.test(raw);
  const plain=/^[\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,5}$/u.test(raw) &&
    !/(?:^|\s)(?:за|на|со?|от|по|до|из|для|в|и|а|но|у|потом|сегодня|вчера|рублей|byn|usd)(?:\s|$)/iu.test(raw);
  return raw.length<=100 && (quoted || plain);
}
export function exactNamedStatement(message){
  const match=singleNamed.exec(message.trim());
  if(!match || !exactParty(match[3]))return;
  const [,ordinal,direction,payeeName,from,to]=match;
  return {payeeName,order:ordinal.toLowerCase()==='первую'?'oldest':'newest',
    ...(direction && {direction:direction.toLowerCase()==='входящую'?'incoming':'outgoing'}),
    ...(from && {from,to})};
}
// A complete literal counterparty search can be bound without asking the model
// to copy a name it has seen only through the private transport's references.
export function exactNamedStatementList(message){
  const match=/^(?:пожалуйста[, ]+)?(?:найди(?:те)?|покажи(?:те)?|посмотри(?:те)?)\s+(?:мне\s+)?(?:все\s+)?(?:(входящие|исходящие)\s+)?(?:операции|транзакции)\s+(?:по контрагенту|с контрагентом|по получателю|по отправителю)\s+(.+?)(?:\s+с\s+(\d{4}-\d{2}-\d{2})\s+по\s+(\d{4}-\d{2}-\d{2}))?[.!?]?$/iu.exec(message.trim());
  if(!match || !exactParty(match[2]))return;
  const [,direction,payeeName,from,to]=match;
  return {payeeName,...(direction && {direction:direction.toLowerCase()==='входящие'?'incoming':'outgoing'}),...(from && {from,to})};
}
const bankDay = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk'});
const accountStems={основн:'main',резервн:'reserve',валютн:'usd',архивн:'archive'};
const statementRequest=/^(?:(?:пожалуйста[, ]+)?(?:покажи(?:те)?|найди(?:те)?|посмотри(?:те)?|выведи(?:те)?)\s+(?:мне\s+)?)?(?:все\s+)?(?:истори(?:ю|я) (?:операций|транзакций)|выписк[ау]|операции|транзакции)\s+(.+?)\s*[.!?]?$/iu;
const sourceScope=/(?:^|\s)(?:по|на|с|со)\s+(основн|резервн|валютн|архивн)(?:ому|ом|ого|ой|ый)\s+сч[её]т[еау]?(?=\s|$)/iu;

// Bind only a complete statement scope. Leave requests with additional criteria
// to the general transaction search so we never quietly broaden the bank query.
export function scopedAccountStatement(message,now=Date.now()){
  const match=statementRequest.exec(message.trim().replace(/\s+/gu,' '));
  if(!match)return;
  const scope=match[1].toLocaleLowerCase('ru');
  const account=sourceScope.exec(scope);
  const args=account?{accountId:accountStems[account[1]]}:{};
  const period=scope.replace(sourceScope,'').trim();
  if(!period)return account?args:undefined;
  const one=/^(?:за|на) (сегодня|вчера|позавчера|\d{4}-\d{2}-\d{2})$/u.exec(period);
  if(one){
    const offset={сегодня:0,вчера:1,позавчера:2}[one[1]];
    const date=offset===undefined?one[1]:new Date(Date.parse(bankDay.format(now)+'T00:00:00Z')-offset*86400000).toISOString().slice(0,10);
    Object.assign(args,{from:date,to:date});
  }else{
    const range=/^с (\d{4}-\d{2}-\d{2}) по (\d{4}-\d{2}-\d{2})$/u.exec(period);
    if(!range)return;
    Object.assign(args,{from:range[1],to:range[2]});
  }
  if(validStatementPeriod(args))return args;
}
export function singleStatementRow(rows,order){
  if(!rows.length)return;
  if(rows.some(row=>typeof row?.id!=='string' || typeof row.at!=='string' || !Number.isFinite(Date.parse(row.at)) ||
    typeof row.payeeName!=='string' || !row.payeeName.trim() || !Number.isSafeInteger(row.amountMinor) ||
    !['incoming','outgoing'].includes(row.direction) || !['BYN','USD'].includes(row.currency)))return;
  const chronological=(a,b)=>Date.parse(a.at)-Date.parse(b.at) || a.id.localeCompare(b.id);
  const row=rows.reduce((chosen,candidate)=>{
    const comparison=chronological(candidate,chosen);
    return (order==='oldest'?comparison<0:comparison>0)?candidate:chosen;
  });
  return {...row,date:bankDay.format(new Date(row.at)),amount:(row.amountMinor/100).toFixed(2)+' '+row.currency};
}
const statementMoney=new Intl.NumberFormat('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2});
export function singleStatementReply(row,order){
  const ordinal=order==='oldest'?'Первая':'Последняя';
  const direction=row.direction==='outgoing'?'исходящая':'входящая';
  const amount=statementMoney.format(row.amountMinor/100)+' '+row.currency;
  return ordinal+' '+direction+' операция по контрагенту '+row.payeeName+
    '\n\nСумма — '+amount+'\n\nДата — '+row.date.split('-').reverse().join('.');
}

// Preserve literal search terms when the user supplies a name or calendar boundary.
export function statementSearch(message){
  const exact=exactNamedStatement(message);
  if(exact)return exact;
  if(!/^(?:пожалуйста[, ]+)?(?:найди(?:те)?|поищи(?:те)?|покажи(?:те)?|посмотри(?:те)?|какие|были ли|есть ли|проверь(?:те)?)\s+(?:мне\s+)?(?:все\s+)?(?:банковские\s+)?(?:операции|выписку|транзакции)(?![а-яё])/iu.test(message.trim()))return;
  const filters={};
  const named=/(?:контрагент[а-яё]*|получател[а-яё]*|отправител[а-яё]*|(?:^|\s)(?:с|по))\s+(?:ООО\s+|ИП\s+)?[«„“"]([^»“”"]{1,100})[»“”"]/iu.exec(message);
  const plainName=/(?:контрагент(?:ом|а|у)?|получател(?:ем|я|ю)|отправител(?:ем|я|ю))\s+([^«„“".!?]{1,100}?)(?=\s+(?:за|с|от|по|до|в период|на сч[её]те)\s+|[.!?]?$)/iu.exec(message.trim());
  const tradingName=/(?:контрагент(?:ом|а|у)?|получател(?:ем|я|ю)|отправител(?:ем|я|ю))\s+((?:[\p{L}\p{N}-]+\s+){1,5}[«„“"][^»“”"\r\n]{1,100}[»“”"])/iu.exec(message);
  const party=named?.[1] ?? tradingName?.[1] ?? plainName?.[1];
  if(party && party.trim().length<=100)filters.payeeName=party.trim();
  const datePattern=/(?:^|\s)(с|от|по|до|за|на)\s+(\d{4}-\d{2}-\d{2})(?![\d-])/giu;
  for(const [,key,date] of message.matchAll(datePattern)){
    if(/^(?:с|от|за|на)$/iu.test(key))filters.from=date;
    if(/^(?:по|до|за|на)$/iu.test(key))filters.to=date;
  }
  return filters;
}

export async function readTool(actions, name, args, bank) {
  const finish = actions.begin(name + '_unknown');
  let path = name === 'status' ? 'drafts/' + args.draftId : name;
  if (name === 'transactions') {
    const query = new URLSearchParams();
    for (const key of ['accountId','payeeId','direction']) {
      if (args[key]) query.set(key, args[key]);
    }
    if (query.size) path += '?' + query;
  }
  const result = await bank(path);
  if (name === 'transactions' && (args.payeeName || args.from || args.to)) {
    if(args.payeeName){
      const {payees}=await bank('payees');
      const names=new Map(payees.map(row=>[row.id,row.name]));
      result.transactions=result.transactions.map(tx=>({...tx,payeeName:names.get(tx.payeeId)}));
    }
    result.transactions=result.transactions.filter(tx=>matchesTransaction(tx,args));
  }
  if (name === 'transactions' && args.order === 'oldest' && Array.isArray(result?.transactions)) {
    result.transactions.sort((a,b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }
  if (name === 'status') {
    if (result?.id === args.draftId && ['pending','confirmed','cancelled'].includes(result.status)) finish('status_read');
  } else {
    const rows = result?.[name];
    if (Array.isArray(rows) && rows.every(validRows[name])) finish(name + (rows.length ? '_read' : '_empty'));
  }
  return result;
}
