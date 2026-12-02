import test from 'node:test';
import assert from 'node:assert/strict';
import {agentActions,exactNamedStatement,exactNamedStatementList,scopedAccountStatement,statementSearch,readTool,singleStatementRow,singleStatementReply} from './agent-actions.js';

test('named latest statement preserves the full bank name, direction and optional period',()=>{
  const message='Покажи последнюю исходящую операцию по контрагенту Мастерская «Демо-818». Назови сумму и дату.';
  assert.deepEqual(exactNamedStatement(message),{payeeName:'Мастерская «Демо-818»',order:'newest',direction:'outgoing'});
  assert.deepEqual(statementSearch('Покажи операции по контрагенту Мастерская «Демо-818».'),{payeeName:'Мастерская «Демо-818»'});
  assert.deepEqual(exactNamedStatement('Найди первую входящую операцию с контрагентом ИП Иванов с 2026-11-15 по 2026-12-01.'),{
    payeeName:'ИП Иванов',order:'oldest',direction:'incoming',from:'2026-11-15',to:'2026-12-01',
  });
  for(const text of ['Покажи последнюю исходящую операцию','Покажи последнюю исходящую операцию по контрагенту Студия за неделю.',
    'Покажи последнюю операцию по контрагенту Мастерская «Демо-818» и повтори её.'])assert.equal(exactNamedStatement(text),undefined);
});

test('a read renders the actual amount and Minsk date of the matching operation only',async()=>{
  const args=exactNamedStatement('Покажи последнюю исходящую операцию по контрагенту Мастерская «Демо-818». Назови сумму и дату.');
  const payees=[{id:'p1',name:'Мастерская «Демо-818»'},{id:'p2',name:'Мастерская «Демо-819»'}];
  const tx={accountId:'main',direction:'outgoing',status:'posted',payeeId:'p1',currency:'BYN'};
  const transactions=[
    {...tx,id:'old',amountMinor:880,at:'2026-11-30T12:00:00Z'},
    {...tx,id:'matching',amountMinor:123454,at:'2026-12-01T22:00:00Z'},
    {...tx,id:'other',payeeId:'p2',amountMinor:96883,at:'2026-12-02T00:00:00Z'},
  ];
  const paths=[];
  const log=agentActions();
  const result=await readTool(log,'transactions',args,async(path,...writes)=>{
    assert.deepEqual(writes,[]);paths.push(path);
    if(path==='payees')return {payees};
    assert.equal(path,'transactions?direction=outgoing');return {transactions};
  });
  assert.deepEqual(paths,['transactions?direction=outgoing','payees']);
  assert.deepEqual(log.events,['transactions_read']);
  const row=singleStatementRow(result.transactions,args.order);
  assert.deepEqual([row.id,row.payeeName,row.amount,row.date],['matching',payees[0].name,'1234.54 BYN','2026-12-02']);
  assert.equal(singleStatementReply(row,'newest').replaceAll('\u00a0',' '),'Последняя исходящая операция по контрагенту '+payees[0].name+'\n\nСумма — 1 234,54 BYN\n\nДата — 02.12.2026');
  assert.equal(singleStatementRow(result.transactions,'oldest').id,'old');
  const incoming={...row,amountMinor:9,currency:'USD',direction:'incoming'};
  assert.match(singleStatementReply(incoming,'oldest'),/Первая входящая .*\n\nСумма — 0,09 USD\n\nДата — 02.12.2026/u);
  for(const bad of [{at:'invalid'},{currency:'unknown'},{amountMinor:null},{payeeName:''}]){
    assert.equal(singleStatementRow([row,{...row,...bad}],'newest'),undefined);
  }
});

test('complete named lists bind the whole counterparty and preserve all qualifiers',()=>{
  const name='ООО «Тестовая Луна Семнадцать»';
  assert.deepEqual(exactNamedStatementList('Покажи операции по контрагенту '+name+'.'),{payeeName:name});
  assert.deepEqual(exactNamedStatementList('Найди исходящие транзакции с контрагентом '+name+' с 2026-12-01 по 2026-12-02.'),
    {payeeName:name,direction:'outgoing',from:'2026-12-01',to:'2026-12-02'});
  for(const text of ['Покажи операции по контрагенту '+name+' за неделю','Покажи операции по контрагенту '+name+' и повтори перевод',
    'Покажи последнюю операцию по контрагенту '+name,'Покажи операции по контрагенту Лён свыше 100 BYN']){
    assert.equal(exactNamedStatementList(text),undefined);
  }
});


test('account statement binds the bank account and filters yesterday at both Minsk midnight boundaries',async()=>{
  const now=new Date('2026-12-01T22:00:00Z'); // December 2 in Minsk.
  const args=scopedAccountStatement('Покажи историю операций по основному счёту за вчера',now);
  assert.deepEqual(args,{accountId:'main',from:'2026-12-01',to:'2026-12-01'});
  const log=agentActions();
  const times=['2026-11-30T20:59:59Z','2026-11-30T21:00:00Z','2026-12-01T20:59:59Z','2026-12-01T21:00:00Z'];
  const result=await readTool(log,'transactions',args,async(path)=>{
    assert.equal(path,'transactions?accountId=main');
    return {transactions:times.map((at,i)=>({id:String(i),at,amountMinor:100+i}))};
  });
  assert.deepEqual(result.transactions.map(row=>row.at),times.slice(1,3));
  assert.deepEqual(log.events,['transactions_read']);
  assert.deepEqual(scopedAccountStatement('Покажи операции за сегодня по резервному счету.',now),
    {accountId:'reserve',from:'2026-12-02',to:'2026-12-02'});
  assert.deepEqual(scopedAccountStatement('Выписка по валютному счёту с 2026-11-25 по 2026-11-28',now),
    {accountId:'usd',from:'2026-11-25',to:'2026-11-28'});
  for(const text of ['Покажи операции по основному счёту и повтори платёж','Покажи операции по двум счетам за вчера',
    'Покажи операции за 2026-02-31','Посмотри операции по резервному счёту по контрагенту Маяк',
    'Покажи операции с 2026-12-04 по 2026-12-01'])assert.equal(scopedAccountStatement(text,now),undefined,text);
});
