import test from 'node:test';
import assert from 'node:assert/strict';
import {requestedPlanColumns,containsPlanRows,bankPlanTable,incompletePlanCardNarration} from './contour-plan-reads.js';
const records=[
  {payer:'Лавка «Полотно»',amount:'735.12 BYN',dueDate:'2026-12-06'},
  {payer:'ООО «Лён»',amount:'100.00 BYN',dueDate:'2026-12-12'},
];

test('explicit plan columns are bound without capturing payer selection, registration or date-filtered questions',()=>{
  assert.deepEqual(requestedPlanColumns('Покажи мои план-поступления: плательщик, сумма и срок.'),['payer','amount','dueDate']);
  assert.deepEqual(requestedPlanColumns('Покажи список план-поступлений.'),['payer','amount','dueDate']);
  assert.deepEqual(requestedPlanColumns('Перечислите план-поступления: сумму и дату.'),['amount','dueDate']);
  for(const text of ['Покажи список плательщиков', 'Добавь план-поступление', 'Покажи мои план-поступления за год','Покажи план-поступления: плательщик и статус'])
    assert.equal(requestedPlanColumns(text),undefined);
});

test('each displayed row needs the requested payer, amount with currency and its own date',()=>{
  const requested=['payer','amount','dueDate'];
  const correct='ООО «Лён» | 100 BYN | 12 декабря\nЛавка «Полотно» | 735,12 BYN | 06.12.2026';
  assert.ok(containsPlanRows(correct,records,requested));
  assert.ok(containsPlanRows(bankPlanTable(records,requested),records,requested));
  for(const malformed of [correct.replace('ООО «Лён»','Плательщик 1'), correct.replace('735,12','735,13'),
    correct.replace('12 декабря','6 декабря'),correct.replace('06.12.2026','06.12.2027'),correct.replace('12 декабря','12 декабря 2027'),
    correct.replace('100 BYN','100 USD'),correct.replaceAll('\n',' ')])
    assert.equal(containsPlanRows(malformed,records,requested),false);
  assert.equal(containsPlanRows('100 BYN · 12 декабря\n735,12 BYN · 06.12.2026',records,['amount','dueDate']),true);
  assert.ok(!bankPlanTable(records,['amount']).includes('Лён'));
  assert.ok(bankPlanTable([{payer:'А|Б'}],['payer']).includes('А\\|Б'));
});

test('a prepared receipt card needs user-facing review information instead of a model instruction',()=>{
  assert.ok(incompletePlanCardNarration('Только следующие действия. Только подтверждённые факты.'));
  assert.ok(incompletePlanCardNarration('Хорошо.'));
  assert.equal(incompletePlanCardNarration('Проверьте карточку на 100 BYN и нажмите «Записать план-поступление».'),false);
});
