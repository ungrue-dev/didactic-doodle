// Each fresh demo business gets a reproducible 18-cycle statement. The existing
// v1 workshop, printer and studio remain the first three directory entries.
import {dueDate} from './promises.mjs';

const day = 86400000;
const names = [
  'Бумага «Крапинка»', 'Склад «Три полки»', 'Переплёт «Стежок»',
  'Упаковка «Сгиб»', 'Прокат «Верстак»', 'Курьер «Круг»',
  'Гравировка «Точка»', 'Аренда «Мансарда»', 'Снабжение «Кромка»',
  'Сервис «Пружина»', 'Текстиль «Клетка»', 'Доставка «Поворот»',
  'Печать «Пигмент»', 'Фурнитура «Петля»', 'Артель «Шпуля»',
  'Галерея «Штрих»', 'Лавка «Призма»', 'Издательство «Абзац»',
  'Кружок «Оттиск»', 'Салон «Полутон»', 'Керамика «Эскиз»',
  'Ателье «Лоскут»', 'Бюро «Листок»', 'Ярмарка «Лента»',
];
const currencyOf = account => account === 'usd' ? 'USD' : 'BYN';

export function businessData(seed, now, number) {
  const rand = index => number(seed,index);
  const payees = ['Мастерская','Типография','Студия'].map((type,i) => ({
    id:'p'+i, name:type+' «Демо-'+(100+rand(i)%900)+'»',
  }));
  names.forEach(name => payees.push({id:'p'+payees.length,name}));
  const tx = [];
  function post(accountId, payeeIndex, direction, amountMinor, time, purpose) {
    tx.push({id:'t'+tx.length,accountId,payeeId:payees[payeeIndex].id,direction,
      currency:currencyOf(accountId),amountMinor,at:new Date(time).toISOString(),purpose});
  }
  for(let cycle=0;cycle<18;cycle++) {
    const base=now-(18-cycle)*8*day;
    // Incoming invoice proceeds finance materials and contracted work during the cycle.
    // Small margins vary by cycle and account without producing a historical overdraft.
    for(const [group,accountId,debits,min,span] of [
      [0,'main',4,9000,110000],[1,'reserve',2,3500,35000],[2,'usd',2,900,22500],
    ]) {
      const cursor=1000+cycle*40+group*10;
      const amounts=Array.from({length:debits},(_,i)=>min+rand(cursor+i)%span);
      const receipts=amounts.reduce((sum,value)=>sum+value,0)+rand(cursor+6)%601-300;
      const buyer=18+(cycle+group)%9;
      post(accountId,buyer,'incoming',receipts,base+group*3600000,'Оплата заказа');
      amounts.forEach((amount,i)=>{
        const supplier=(cycle*3+group*5+i)%18;
        post(accountId,supplier,'outgoing',amount,base+(i+1)*day+(group+1)*3600000,
          ['Материалы','Подряд','Расходники','Доставка'][i]);
      });
    }
  }
  post('main',0,'outgoing',600000,now-2*3600000,'Работы по заказу');
  post('main',1,'incoming',100+rand(4)%10000,now-3600000,'Оплата заказа');
  tx.sort((a,b)=>b.at.localeCompare(a.at));
  const balance=750000+rand(7)%450000;
  const otherBalances={reserve:20000+rand(8)%100000,usd:10000+rand(9)%50000,archive:0};
  const openingBalances={main:balance,...otherBalances};
  for(const entry of tx) {
    openingBalances[entry.accountId]-=entry.direction==='incoming'?entry.amountMinor:-entry.amountMinor;
  }

  const promises={};
  for(const [i,days,currency,status] of [
    [0,2,'BYN','open'],[1,8,'USD','open'],[2,16,'BYN','open'],
    [3,-4,'BYN','open'],[4,-8,'USD','matched'],[5,-10,'BYN','cancelled'],
  ]) {
    const id='00000000-0000-4000-8000-'+String(i+1).padStart(12,'0');
    const due=dueDate('сегодня',now+days*day);
    const settled=status==='matched'?tx.find(t=>t.direction==='incoming' && t.currency===currency):null;
    const payer=settled?payees.find(p=>p.id===settled.payeeId):payees[18+(i+rand(12)%9)%9];
    promises[id]={id,payer:payer.name,amountMinor:settled?.amountMinor??(8000+rand(3500+i)%82000),
      currency,accountId:settled?.accountId??(currency==='USD'?'usd':i===2||i===5?'reserve':'main'),dueDate:due,status,version:status==='open'?1:2,
      ...(settled?{transactionId:settled.id}:{})};
  }
  return {seed,customer:'ИП Демо-'+(1000+rand(6)%9000),payees,tx,balance,otherBalances,
    openingBalances,seedTransactionCount:tx.length,promises,drafts:{},receipts:{},keys:{}};
}
