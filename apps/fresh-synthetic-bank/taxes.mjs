import demoRegister from './demo-tax-register.json' with {type:'json'}

// Verified for ordinary resident sole-proprietor income tax in Belarus in 2026.
// Historical and future law are deliberately versioned independently from the bank clock.
const rules = {
  year:2026, thresholdMinor:50_000_000, standardRate:20, higherRate:30,
  // The April 20 workday was moved and April 21 is Radunitsa.
  dates:[
    {filingDate:'2026-04-22',dueDate:'2026-04-22'},
    {filingDate:'2026-07-20',dueDate:'2026-07-22'},
    {filingDate:'2026-10-20',dueDate:'2026-10-22'},
    {filingDate:'2027-01-20',dueDate:'2027-01-22'},
  ],
}
const sources = [
  {title:'МНС Беларуси · периоды и ставки, ст. 207, 214, 217 НК',url:'https://nalog.gov.by/entrepreneurs/taxes/tax_systems/income_tax/'},
  {title:'МНС Беларуси · налоговая база и признание расходов',url:'https://nalog.gov.by/entrepreneurs/taxes/tax_systems/income_tax/income_tax_base/'},
  {title:'МНС Беларуси · применимые налоговые вычеты',url:'https://nalog.gov.by/entrepreneurs/taxes/tax_systems/income_tax/tax_deductions/'},
  {title:'МНС Беларуси · сроки декларации и уплаты',url:'https://nalog.gov.by/entrepreneurs/taxes/tax_systems/income_tax/payment_and_reporting/'},
  {title:'НЦПИ · перенос рабочего дня в апреле 2026, постановление № 397',url:'https://etalonline.by/document/?regnum=C22500397'},
  {title:'МНС Беларуси · форма декларации по подоходному налогу ИП, приложение 6',url:'https://nalog.gov.by/documents/36373/'},
  {title:'НЦПИ · Особенная часть Налогового кодекса',url:'https://etalonline.by/document/?regnum=Hk0900071'},
]
const assumptions = [
  'Учитываются введённые нарастающим итогом данные налогового регистра в BYN. Банковская выписка и обещания клиентов сами по себе не подтверждают налоговый доход.',
  'Общий порядок с документально подтверждёнными расходами. В сумму вычетов включаются только подтверждённые и доступные в выбранном отчётном периоде. Льготы, норматив расходов и особые доходы прошлых лет здесь не рассчитываются.',
  'Оценка относится к обычной деятельности резидента. Зачёт иностранного налога не включён, для валютных операций нужны суммы, правильно пересчитанные в BYN по налоговым правилам.',
  'Уплаченные суммы относятся к этому налогу за выбранный год и сначала покрывают ранее начисленное. Ранее начисленная часть показывается отдельно. Для полугодия известен единственный предыдущий срок. Для 9 месяцев и года разбивка прежних начислений по срокам требует детализации.',
  'Оценка до окончания периода зависит от будущих доходов, расходов и вычетов. Резерв является ориентиром для планирования, деньги на счёте остаются доступными.',
]

const amountFields = ['incomeMinor','thresholdIncomeMinor','expensesMinor','deductionsMinor','paidMinor','priorAccruedMinor']
const inputFields = ['year','quarter','regime',...amountFields]
const currency = 'BYN'
const minsk = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Minsk',year:'numeric',month:'2-digit',day:'2-digit'})
const reject = (status,code) => { throw Object.assign(new Error(code),{status}) }

function demoInputs(today) {
  // During a filing window, show the return whose payment deadline is next.
  let quarter = rules.dates.findIndex(row=>today<=row.dueDate) + 1
  if (today >= '2026-01-01' && quarter > 0) return {regime:demoRegister.regime,year:demoRegister.year,quarter,...demoRegister.quarters[quarter-1]}
  const year=Number(today.slice(0,4))
  quarter=Math.ceil(Number(today.slice(5,7))/3)
  return {regime:'income-tax',year,quarter,...Object.fromEntries(amountFields.map(field=>[field,0]))}
}

function exactKeys(data,keys) {
  return data && typeof data==='object' && !Array.isArray(data) && Object.keys(data).length===keys.length
    && keys.every(key=>Object.hasOwn(data,key))
}

function validate(inputs) {
  if (!exactKeys(inputs,inputFields)
      || !['income-tax','single-tax','other'].includes(inputs.regime)
      || !Number.isInteger(inputs.year) || inputs.year<2000 || inputs.year>2100
      || !Number.isInteger(inputs.quarter) || inputs.quarter<1 || inputs.quarter>4
      || !amountFields.every(key=>Number.isSafeInteger(inputs[key]) && inputs[key]>=0 && inputs[key]<=1_000_000_000_000)
      || inputs.thresholdIncomeMinor<inputs.incomeMinor
      || (inputs.quarter===1 && inputs.priorAccruedMinor!==0)) reject(400,'invalid_tax_profile')
}

export function createDemoTaxRegister(now) {
  return {version:0,source:'demo',inputs:demoInputs(minsk.format(now))}
}

export function taxSnapshot(state,now) {
  const asOf=minsk.format(now)
  const inputs=state.taxRegister?.inputs ?? demoInputs(asOf)
  const supported=inputs.year===rules.year && inputs.regime==='income-tax'
  const result={
    inputs,version:state.taxRegister?.version??0,source:state.taxRegister?.source??'demo',asOf,
    currency,basis:'documented',supported,sources,assumptions,
    ratePercent:null,taxBaseMinor:null,accruedMinor:null,remainingMinor:null,reserveMinor:null,periodAdjustmentMinor:null,
    priorOutstandingMinor:null,priorDueDate:null,dueMinor:null,overdueMinor:null,creditMinor:null,dueDate:null,filingDate:null,
  }
  if (!supported) return {...result,reason:inputs.year!==rules.year
    ? 'Для этого налогового года правила не подтверждены. Доступен расчёт за 2026 год.'
    : 'В этом режиме требуется отдельный расчёт. Реализован подоходный налог ИП на общем порядке.'}

  // The 30% rate applies to the whole YTD taxable base once gross business income is strictly above the limit.
  const ratePercent=inputs.thresholdIncomeMinor>rules.thresholdMinor ? rules.higherRate : rules.standardRate
  const taxBaseMinor=Math.max(0,inputs.incomeMinor-inputs.expensesMinor-inputs.deductionsMinor)
  const accruedMinor=Math.floor((taxBaseMinor*ratePercent+50)/100)
  const remainingMinor=Math.max(0,accruedMinor-inputs.paidMinor)
  const priorOutstandingMinor=Math.max(0,Math.min(accruedMinor,inputs.priorAccruedMinor)-inputs.paidMinor)
  const dueMinor=remainingMinor-priorOutstandingMinor
  const dates=rules.dates[inputs.quarter-1]
  // In the half-year return all previous accruals necessarily belong to Q1. Later YTD
  // returns can combine several past due dates, so their split cannot be inferred.
  const priorDueDate=inputs.quarter===2 && priorOutstandingMinor>0 ? rules.dates[0].dueDate : null
  const previousDeadline=inputs.quarter>1 ? rules.dates[inputs.quarter-2].dueDate : null
  const previousOverdue=previousDeadline && previousDeadline<asOf ? priorOutstandingMinor : 0
  return {...result,...dates,ratePercent,taxBaseMinor,accruedMinor,remainingMinor,
    priorOutstandingMinor,priorDueDate,dueMinor,reserveMinor:remainingMinor,periodAdjustmentMinor:accruedMinor-inputs.priorAccruedMinor,
    overdueMinor:previousOverdue+(dates.dueDate<asOf ? dueMinor : 0),creditMinor:Math.max(0,inputs.paidMinor-accruedMinor)}
}

export function taxRoute(state,method,body,now) {
  if (method==='POST') {
    if (!exactKeys(body,['version','inputs']) || !Number.isSafeInteger(body.version) || body.version<0) reject(400,'invalid_tax_profile')
    validate(body.inputs)
    const current=state.taxRegister
    const savedVersion=current?.version??0
    // A replay of this exact save, after a network interruption, is idempotent.
    const replay=current && body.version===savedVersion-1 && inputFields.every(f=>body.inputs[f]===current.inputs[f])
    if (!replay) {
      if (body.version!==savedVersion) reject(409,'tax_profile_changed')
      state.taxRegister={version:savedVersion+1,source:'user',inputs:Object.fromEntries(inputFields.map(f=>[f,body.inputs[f]]))}
    }
  } else if (method!=='GET') reject(405,'tax_method')
  return {status:200,result:taxSnapshot(state,now)}
}

export function cashFlowTax(tax,lineCurrency,start,endExclusive) {
  if (lineCurrency!==currency) return 0
  if (!tax.supported) return null
  const inPeriod=date=>date && date>=tax.asOf && date>=start && date<endExclusive
  return (inPeriod(tax.dueDate)?tax.dueMinor:0)+(inPeriod(tax.priorDueDate)?tax.priorOutstandingMinor:0)
}
