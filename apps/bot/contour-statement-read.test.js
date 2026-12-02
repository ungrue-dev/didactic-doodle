import test from 'node:test';
import assert from 'node:assert/strict';
import {agentActions,exactNamedStatement,statementSearch,readTool,singleStatementRow} from './agent-actions.js';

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
  assert.equal(singleStatementRow(result.transactions,'oldest').id,'old');
});
