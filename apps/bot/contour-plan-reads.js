// Bind only explicit, unfiltered reads. A payer selection, a date filter and a
// request to change a plan continue through the normal conversational tools.
const labels={payer:'Плательщик',amount:'Сумма',dueDate:'Срок'};
const fieldNames=new Map([
  ['плательщик','payer'],['плательщика','payer'],['плательщики','payer'],
  ['сумма','amount'],['сумму','amount'],['суммы','amount'],
  ['срок','dueDate'],['сроки','dueDate'],['дату','dueDate'],['даты','dueDate'],
]);
export function requestedPlanColumns(text){
  const normalized=text.toLowerCase().replace(/[‑–]/gu,'-').replace(/\s+/gu,' ').trim();
  const match=/^(?:покажи(?:те)?|перечисли(?:те)?) (?:мне )?(?:(?:мои|все) )?(?:список )?(?:план-поступлени[яй]|обещани[яй]|запланированные поступления)(?:\s*[:—,]\s*(.+?))?[.!?]?$/u.exec(normalized);
  if(!match)return;
  if(!match[1])return Object.keys(labels);
  const fields=match[1].split(/\s*(?:,| и )\s*/u).map(x=>fieldNames.get(x));
  if(fields.includes(undefined))return;
  return [...new Set(fields)];
}

const norm=text=>text.normalize('NFC').toLowerCase().replaceAll('ё','е');
const localized=value=>value.replace('.',',');
function lineHas(line,row,column){
  if(column==='payer')return line.includes(norm(row.payer));
  if(column==='amount'){
    const [number,currency]=row.amount.split(' ');
    const flat=line.replace(/[*`]/gu,'').replace(/(?<=\d)\s+(?=\d{3}(?:\D|$))/gu,'');
    const amounts=flat.matchAll(/(?<![\d.,-])(\d+(?:[.,]\d{1,2})?)\s*(?:\|\s*)?(byn|usd)(?!\p{L})/gu);
    return [...amounts].some(([,value,unit])=>unit===currency.toLowerCase() && Number(value.replace(',','.'))===Number(number));
  }
  const [year,month,day]=row.dueDate.split('-');
  const monthName='января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ')[Number(month)-1];
  const spelled=new RegExp('(?<!\\d)'+Number(day)+'\\s+'+monthName+'(?:\\s+(\\d{4}))?(?!\\p{L})','gu');
  const dotted=new RegExp('(?<!\\d)'+day+'\\.'+month+'(?:\\.(\\d{4}))?(?![\\d.]\\d)','gu');
  return line.includes(row.dueDate) || [...line.matchAll(spelled),...line.matchAll(dotted)].some(([,y])=>!y || y===year);
}
export function containsPlanRows(text,rows,columns){
  if(typeof text!=='string' || !text.trim())return false;
  if(!rows.length)return /(?:пока )?нет|не найдены|пуст/iu.test(text);
  const lines=norm(text).split('\n').filter(Boolean);
  return rows.every(row=>{
    const i=lines.findIndex(line=>columns.every(key=>lineHas(line,row,key)));
    if(i<0)return false;
    lines.splice(i,1);return true;
  });
}
const cell=value=>String(value).replace(/[\r\n]+/gu,' ').replace(/([\\|`*_\[\]<>])/gu,'\\$1');
export function bankPlanTable(rows,columns){
  if(!rows.length)return 'План-поступлений пока нет.';
  const line=values=>'| '+values.map(cell).join(' | ')+' |';
  return [line(columns.map(k=>labels[k])),line(columns.map(()=>'---')),...rows.map(row=>line(columns.map(k=>
    k==='amount'?localized(row.amount):row[k])))].join('\n');
}
export function incompletePlanCardNarration(text){
  if(typeof text!=='string' || !text.trim())return true;
  return mentionsPlanInstructions(text) ||
    !/(?:карточк|проверь|провери|записать план-поступление|подтвердите|подтверждения)/iu.test(text);
}
export function mentionsPlanInstructions(text){
  return /только (?:следующие действия|подтвержд[её]нные факты)|скопируй(?:те)? (?:ссылку|идентификатор) дословно|непрозрачн[а-я]* ссылк/iu.test(text);
}
