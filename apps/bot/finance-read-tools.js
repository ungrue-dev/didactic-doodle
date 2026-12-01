const currencies = ['BYN','USD'];
const accountIds = ['main','reserve','usd','archive'];
const relativeDates = ['today','tomorrow','monthEnd'];
const isoPattern = '^\\d{4}-\\d{2}-\\d{2}$';
const calendarDate = {type:'string',pattern:isoPattern};

function tool(name,description,properties) {
  return {type:'function',function:{name,description,parameters:{type:'object',properties,required:[],additionalProperties:false}}};
}

export const financeReadTools = [
  tool('monthlyCashflow','Прочитать банковский график остатков и движений за текущий календарный месяц в Минске. Есть фактическое закрытие, обещанные поступления, оценка повторных расходов, налог и прогноз закрытия по каждой валюте. Можно указать одну date ИЛИ период from/to включительно. Без дат вернётся весь месяц.',{
    currency:{type:'string',enum:currencies},
    date:{type:'string',pattern:'^(?:\\d{4}-\\d{2}-\\d{2}|today|tomorrow|monthEnd)$',description:'Дата YYYY-MM-DD либо today, tomorrow, monthEnd по календарю банка.'},
    from:calendarDate,to:calendarDate,
  }),
  tool('taxEstimate','Прочитать полный расчёт подоходного налога ИП из действующего банковского регистра: режим, период, доходы и расходы, начисления и оплаты, резерв, срок и сумму платежа, допущения и официальные источники. Для неподдерживаемого режима или года банк вернёт причину.',{}),
  tool('balanceFloors','Прочитать настроенный порог предупреждения по конкретному открытому счёту либо пороги всех открытых счетов.',{
    accountId:{type:'string',enum:accountIds},
  }),
];

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value;
}

export function validateFinanceTool(name,args) {
  const spec = financeReadTools.find(tool => tool.function.name === name);
  if (!spec || !args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(spec.function.parameters.properties,key))) throw Error('invalid');
  if (Object.hasOwn(args,'accountId') && !accountIds.includes(args.accountId) ||
      Object.hasOwn(args,'currency') && !currencies.includes(args.currency)) throw Error('invalid');
  if (Object.hasOwn(args,'date') && (!isDate(args.date) && !relativeDates.includes(args.date) || 'from' in args || 'to' in args)) throw Error('invalid');
  if (Object.hasOwn(args,'from') && !isDate(args.from) || Object.hasOwn(args,'to') && !isDate(args.to) ||
      args.from && args.to && args.from > args.to) throw Error('invalid');
}

// Convert signed integer minor units directly to a decimal string, including the
// full safe-integer range. Never use floating point for rounding or tax arithmetic.
function money(value) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value)) throw Error('invalid_bank_finance_data');
  const digits = String(Math.abs(value)).padStart(3,'0');
  return (value < 0 ? '-' : '') + digits.slice(0,-2) + '.' + digits.slice(-2);
}
const units = 'Суммы указаны в единицах валюты с двумя знаками после запятой.';
const movements = ['actualIncoming','actualOutgoing','actualClose','expectedIncoming','estimatedOutgoing','taxDue','projectedClose'];

function monthly(snapshot,args) {
  const {month,today,zone,start,endInclusive,method} = snapshot;
  if (!isDate(today) || !isDate(start) || !isDate(endInclusive) || !Array.isArray(snapshot.currencies)) throw Error('invalid_bank_finance_data');
  let date = args.date;
  if (date === 'today') date = today;
  if (date === 'tomorrow') date = new Date(Date.parse(today + 'T00:00:00Z') + 86400000).toISOString().slice(0,10);
  if (date === 'monthEnd') date = endInclusive;
  const from = date ?? args.from ?? start, to = date ?? args.to ?? endInclusive;
  const result = {month,today,zone,start,endInclusive,requested:{from:date ?? args.from ?? null,to:date ?? args.to ?? null},units,method};
  if (from > endInclusive || to < start) return {...result,status:'outside_month',currencies:[]};
  const series = snapshot.currencies.filter(line => !args.currency || args.currency === line.currency);
  if (args.currency && !series.length) return {...result,status:'currency_unavailable',currencies:[]};
  return {...result,status:from < start || to > endInclusive ? 'partial_range' : 'ok',
    columns:['date',...movements],
    interpretation:'Сегодня actualClose — текущий остаток, projectedClose учитывает также ещё ожидаемые сегодня движения. Нулевые суммы известны; null обозначает неизвестное или неприменимое значение. При taxKnown=false прогноз дан до неизвестного налога.',
    currencies:series.map(line => {
      if (!Array.isArray(line.days) || typeof line.taxKnown !== 'boolean') throw Error('invalid_bank_finance_data');
      return {currency:line.currency,currentBalance:money(line.currentBalanceMinor),taxKnown:line.taxKnown,
        days:line.days.filter(day => day.date >= from && day.date <= to)
          .map(day => [day.date,...movements.map(key => money(day[key + 'Minor']))])};
    }),
  };
}

const inputAmounts = ['income','thresholdIncome','expenses','deductions','priorAccrued','paid'];
const taxAmounts = ['taxBase','accrued','remaining','reserve','periodAdjustment','priorOutstanding','due','overdue','credit'];
function tax(snapshot) {
  const {inputs,supported,source,currency,basis,asOf,ratePercent,priorDueDate,dueDate,filingDate,reason,sources,assumptions} = snapshot;
  if (typeof supported !== 'boolean' || !inputs || !Array.isArray(sources) || !Array.isArray(assumptions)) throw Error('invalid_bank_finance_data');
  const amounts = (data,keys) => Object.fromEntries(keys.map(key => [key,money(data[key + 'Minor'])]));
  return {status:supported ? 'supported' : 'unsupported',source,currency,units,basis,asOf,reason,
    inputs:{regime:inputs.regime,year:inputs.year,quarter:inputs.quarter,...amounts(inputs,inputAmounts)},
    ratePercent,...amounts(snapshot,taxAmounts),priorDueDate,dueDate,filingDate,sources,assumptions};
}

export async function readFinanceTool(name,args,bank) {
  validateFinanceTool(name,args);
  if (name === 'monthlyCashflow') return monthly(await bank('monthly-cashflow'),args);
  if (name === 'taxEstimate') return tax(await bank('taxes'));
  const {accounts} = await bank('balance-floors');
  if (!Array.isArray(accounts)) throw Error('invalid_bank_finance_data');
  const selected = accounts.filter(account => !args.accountId || account.id === args.accountId);
  return {status:args.accountId && !selected.length ? 'account_unavailable' : 'ok',units,
    accounts:selected.map(({id,name,currency,floorMinor}) => ({id,name,currency,floor:money(floorMinor),enabled:floorMinor !== null}))};
}
