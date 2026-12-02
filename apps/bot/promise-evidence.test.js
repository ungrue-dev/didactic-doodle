import test from 'node:test';
import {promiseDateChange,correctedPromiseDate} from './promise-evidence.js';
import assert from 'node:assert/strict';
import {promiseEvidence as evidence,verifiedPromise} from './promised-incoming.js';
const today='2026-12-01';
const full={payer:'Ромашка',amountMinor:10000,currency:'BYN',date:'12 декабря'};
test('collects separately named payer, Belarusian currency, amount and Minsk calendar date',()=>{
  for(const amount of ['100 бун','100 БУН','100бун','100 BYN','100 в бунах','100 белорусских рублей']){
    const inputs=['Создай обещание на '+amount+' 12 декабря','Ромашка'];
    assert.deepEqual(evidence(inputs,today),{terms:full,ambiguous:[],missing:[],complete:true});
    assert.deepEqual(verifiedPromise({...full,date:'2026-12-12'},inputs,today),full);
    assert.equal(verifiedPromise({...full,date:'2026-11-12'},inputs,today),null);
  }
  assert.deepEqual(evidence(['Мне обещали 100','в бунах','12 декабря','Ромашка'],today).terms,full);
  assert.deepEqual(evidence(['ООО «12 декабря» обещало 100 BYN'],today).missing,['date']);
  assert.equal(evidence(['Ромашка обещала 100 BYN завтра','Посоветуй книги к 13 декабря'],today),null);
  const quotes=['Создай обещание на 100 бун 12 декабря','ООО „Лён“'];
  assert.equal(evidence(quotes,today).terms.payer,'ООО „Лён“');
  for(const payer of ['ООО «Лён»','ООО "Лён"','Лён'])assert.equal(verifiedPromise({...full,payer},quotes,today).payer,'ООО „Лён“');
  assert.deepEqual(evidence(['Мне обещал Сергей 100 BYN 12 декабря'],today).terms,{...full,payer:'Сергей'});
  assert.deepEqual(evidence(['Обещали 100 бун 12 декабря','ООО «Север»'],today).terms,{...full,payer:'ООО «Север»'});
});
test('later explicit corrections replace a slot and lose any authority for the old value',()=>{
  const trail=['Ромашка обещала 100 BYN завтра','Нет, 150,50 бун','Поправка: 19 декабря'];
  const terms={...full,amountMinor:15050,date:'19 декабря'};
  assert.deepEqual(evidence(trail,today).terms,terms);
  assert.equal(verifiedPromise({...terms,date:'завтра'},trail,today),null);
  assert.equal(verifiedPromise({...terms,amountMinor:10000},trail,today),null);
  assert.deepEqual(verifiedPromise({...terms,date:'2026-12-19'},trail,today),terms);
  assert.equal(evidence([...trail,'не 150, а 125 BYN'],today).terms.amountMinor,12500);
  assert.equal(evidence([...trail,'исправь плательщика на Вектор'],today).terms.payer,'Вектор');
  assert.deepEqual(evidence([...trail,'Клиент Мост обещал оплатить'],today).terms,{payer:'Мост'});
});
test('invalid, alternative, unrelated and unverified terms never produce a complete proposal',()=>{
  const first='Обещали 100 бун 12 декабря';
  assert.deepEqual(evidence([first],today).missing,['payer']);
  for(const text of ['да','Как дела?','Оплати 200 BYN','Какие документы ждут подписи?','Покажи операции','привет','отмена','спасибо','покажи счета']){
    assert.equal(evidence([first,text],today),null,text);
  }
  for(const [text,field] of [['-100 BYN','amountMinor'],['0 BYN','amountMinor'],['100,001 BYN','amountMinor'],['100 или 200 BYN','amountMinor'],
    ['100 EUR','currency'],['100 BYN или USD','currency'],['31 февраля','date'],['12 декабря 26','date'],['12 декабря или 15 декабря','date']]){
    const state=evidence(['Ромашка обещала 100 BYN завтра',text],today);
    assert.equal(state.complete,false,text);assert.ok(state.ambiguous.includes(field),text);
  }
  assert.equal(verifiedPromise({...full,payer:'машк'},['Ромашка обещала 100 BYN 12 декабря'],today),null);
  assert.equal(evidence(['Клиент обещал оплатить 100 BYN завтра'],today).terms.payer,undefined);
});
test('day and month follow the next matching Minsk date, with explicit leap-year checks',()=>{
  const trail=['Ромашка обещала 100 BYN 12 декабря'];
  assert.ok(verifiedPromise({...full,date:'2027-12-12'},trail,'2026-12-13'));
  assert.ok(verifiedPromise({...full,date:'2026-12-12'},trail,'2026-12-12'));
  assert.equal(evidence(['Ромашка обещала 100 BYN 29 февраля'],'2025-12-31').complete,false);
  assert.ok(verifiedPromise({...full,date:'2028-02-29'},['Ромашка обещала 100 BYN 29 февраля 2028 года'],today));
});

test('directory queries preserve an active missing payer but never become a payer or replace other banking requests',()=>{
  const text='мне пообещали 100 руб 20 декабря';
  for(const request of ['покажи список','список','Пожалуйста, покажите варианты плательщиков!']){
    assert.deepEqual(evidence([text,request],today),evidence([text],today));
    assert.equal(evidence([request],today),null);
  }
  for(const request of ['Покажи список обещаний','Покажи список документов'])assert.equal(evidence([text,request],today),null);
  const terms={...full,date:'20 декабря',payer:'ООО «Авто 100» и К'};
  assert.deepEqual(evidence([text,'покажи список','Плательщик: '+terms.payer],today).terms,terms);
  for(const suffix of ['российских рублей','руб. РФ','RUB','₽','рос. руб.']){
    const candidate=evidence(['мне пообещали 100 '+suffix+' 20 декабря'],today);
    assert.ok(candidate.missing.includes('currency'),suffix);
    assert.ok(!candidate.terms.currency,suffix);
  }
});

test('incoming debt survives the observed typos, and a malformed month cannot consume the amount',()=>{
  const noisy='Добвь обещние, мне должны выплотить 120 бун 12 декабяр';
  const known={amountMinor:12000,currency:'BYN'};
  assert.deepEqual(evidence([noisy],today),{terms:known,missing:['payer','date'],ambiguous:['date'],complete:false});
  assert.deepEqual(evidence(['Добавь обещние, мне должны выплатить 120 BYN 12 декабря.'],today),
    {terms:{...known,date:'12 декабря'},missing:['payer'],ambiguous:[],complete:false});
  assert.deepEqual(evidence(['Добвь обещние мне должны выплотить 120 бун 12 декабря'],today).missing,['payer']);
  const clear='Добавь обещание. Ромашка обещала выплатить 120 BYN 12 декабря.';
  assert.deepEqual(evidence([noisy,clear],today).terms,{...known,date:'12 декабря',payer:'Ромашка'});
  assert.deepEqual(evidence(['Добавь обещание: Галерея «Штрих» обещает выплатить 120 BYN 12 декабря.'],today).terms,
    {...known,date:'12 декабря',payer:'Галерея «Штрих»'});
  for(const other of ['Оплати 120 BYN 12 декабря','Я должен выплатить 120 BYN 12 декабря','Сколько мне должны выплатить 12 декабря?','Не добавляй обещание: мне должны выплатить 120 BYN'])
    assert.equal(evidence([other],today),null);
});

test('a negative amount can never authorize a positive incoming promise, including later corrections',()=>{
  const positive={...full,amountMinor:1000};
  for(const sign of ['минус ','МИНУС ','минус: ','минус ровно ','-','−','–','—','‐','- ','− ','-\u00a0']){
    for(const text of ['Запиши обещание: плательщик Ромашка, '+sign+'10 BYN 12 декабря.',
      'Добавь обещание: '+sign+'10 BYN 12 декабря от Ромашка.']){
      const invalid=evidence([text],today);
      assert.equal(invalid.complete,false,text);assert.ok(invalid.ambiguous.includes('amountMinor'),text);
      assert.equal(verifiedPromise(positive,[text],today),null,text);
    }
    const change=['Ромашка обещала 10 BYN 12 декабря','Поправка: '+sign+'10 BYN'];
    assert.equal(verifiedPromise(positive,change,today),null);
    assert.deepEqual(evidence([...change,'Сумма 12,30 BYN'],today).terms,{...positive,amountMinor:1230});
  }
});

test('ambiguous dates and amounts give the model and its fallback the same human-facing question',async()=>{
  const {collectionPrompt,clarificationQuestion,inaccurateClarification}=await import('./promise-collection.js');
  const date=evidence(['Добвь обещние, мне должны выплотить 120 бун 12 декабяр'],today);
  const amount=evidence(['Запиши обещание: плательщик Ромашка, минус 10 BYN 12 декабря'],today);
  assert.match(clarificationQuestion(date),/день и месяц/u);
  assert.match(clarificationQuestion(amount),/положительную сумму в BYN/u);
  for(const collection of [date,amount]){
    const question=clarificationQuestion(collection);
    assert.equal(collectionPrompt(collection).promiseCollection.clarification,question);
    assert.equal(inaccurateClarification(question,collection),false);
  }
  for(const reply of ['Кто должен заплатить? Укажите год для 12 декабря. Сумма 120.00 BYN уже учтена.',
      'Запишите день и месяц. Вы имеете в виду декабрь?', 'Укажите дату и год.']){
    assert.ok(inaccurateClarification(reply,date),reply);
  }
  assert.equal(inaccurateClarification('Сумму 120.00 BYN учёл. Кто должен заплатить? Напишите число и месяц оплаты.',date),false);
  for(const reply of ['Уточните, пожалуйста, сумму в копейках — чтобы подготовить карточку обещания.',
    'Какую положительную сумму BYN указать в копейках?', 'Назовите положительную сумму в долларах.']){
    assert.ok(inaccurateClarification(reply,amount),reply);
  }
  assert.equal(inaccurateClarification('Введите сумму больше нуля в белорусских рублях.',amount),false);
  const usd=evidence(['Запиши обещание: плательщик Ромашка, минус 10 USD 12 декабря'],today);
  assert.match(clarificationQuestion(usd),/положительную сумму в USD/u);
  assert.ok(inaccurateClarification('Введите положительную сумму в рублях.',usd));
});

test('payer identifiers in the menu and chat never change the quoted amount',()=>{
  const text='Создай обещание на 100 BYN 12 декабря';
  for(const [input,unp] of [['001234567','001234567'],['УНП AB1234567','AB1234567'],['унп №ab1234567','AB1234567']]){
    const name='УНП '+unp;
    for(const reply of [input,'Плательщик: '+input]){
      assert.deepEqual(evidence([text,reply],today).terms,{...full,payer:name});
    }
    assert.deepEqual(evidence([text+' от УНП '+unp],today).terms,{...full,payer:name});
  }
  for(const reply of ['Плательщик: УНП 1234','Плательщик: УНП АВ1234567','УНП ABC1234','УНП 1234 или УНП 5678']){
    const result=evidence([text,reply],today);
    assert.deepEqual(result.terms,{amountMinor:10000,date:'12 декабря',currency:'BYN'});
    assert.equal(result.complete,false);
  }
  assert.equal(evidence(['ООО «УНП 123456789» обещало 100 BYN завтра'],today).terms.payer,'ООО «УНП 123456789»');
});


test('the official plan terminology works in isolation, fully specified declarations and read-only questions',()=>{
  const base=evidence(['Новое план-поступление']);
  assert(base && !base.complete && base.missing.includes('payer'));
  for(const cmd of ['Добавь план-поступление','Создай план-поступление','Новое план-поступление']){
    const result=evidence([cmd+' от клиента Мост: 18 BYN завтра'],'2026-12-01');
    assert(result.complete);
    assert.deepEqual(result.terms,{payer:'Мост',amountMinor:1800,currency:'BYN',date:'завтра'});
  }
  assert.equal(evidence(['Покажи список план-поступлений']),null);
  assert.equal(evidence(['Не добавляй план-поступление']),null);
});

test('historic assistant wording migrates for display while preserving a user’s quotes and company names',async()=>{
  const {displayPlanTerms}=await import('./plan-terminology.js');
  const {conversationMessages}=await import('./conversation-text.js');
  const text='Обещание от ООО «Обещание», ИП Обещание. Нажмите «Записать обещание». В письме сказано: «Обещание принято».';
  const display='План-поступление от ООО «Обещание», ИП Обещание. Нажмите «Записать план-поступление». В письме сказано: «Обещание принято».';
  assert.equal(displayPlanTerms(text),display);
  assert.equal(displayPlanTerms(display),display);
  assert.equal(displayPlanTerms('Мне обещали оплатить.'),'Мне обещали оплатить.');
  const turns=[{id:'one',user:text,assistant:text}];
  const result=conversationMessages(turns,'two','');
  assert.equal(result[0].content,text);assert.equal(result[1].content,display);
  assert.equal(turns[0].assistant,text);
});


test('changing a pending plan date requires an unambiguous date and matching prior date if negated',()=>{
  const previous='2026-12-12';
  for(const [text,expected] of [['Нет, не 12 декабря, а 19 декабря.','19 декабря'],['Лучше на завтра','завтра'],['Перенеси на 2026-12-21','2026-12-21']])
    assert.equal(correctedPromiseDate(promiseDateChange(text),previous,today),expected);
  for(const text of ['На 12 или 19 декабря','На 12 декабря и 19 декабря','Если завтра?','Нет, не 13 декабря, а 19 декабря',
    '12 декабря кому-то ещё','Не на завтра','Лучше на 31 февраля','Перенеси платёж на завтра']){
    const change=promiseDateChange(text);
    assert.equal(change && correctedPromiseDate(change,previous,today),undefined,text);
  }
});

test('spoken incoming orders keep payers, corrections in kopecks, and their destination accounts',()=>{
  const usd='Запланируй поступление 47,25 USD от ООО «Тест Искра» 21 декабря на валютный счёт.';
  assert.deepEqual(evidence([usd],today)?.terms,{payer:'ООО «Тест Искра»',accountId:'usd',amountMinor:4725,currency:'USD',date:'21 декабря'});
  const incoming='Запиши, что 19 декабря ждём 75 BYN. Кто платит — сейчас скажу.';
  assert.deepEqual(evidence([incoming],today)?.missing,['payer']);
  const before='Добавь план-поступление на 100 BYN 18 декабря.';
  const edit='Поправка: 120 рублей 50 копеек, 19 декабря, зачислить на резервный.';
  assert.deepEqual(evidence([before,edit,'Плательщик: ООО «Тест Лён»'],today)?.terms,
    {payer:'ООО «Тест Лён»',accountId:'reserve',amountMinor:12050,currency:'BYN',date:'19 декабря'});
  assert.equal(evidence(['Запиши план-поступление 51,25 BYN от ООО «Тест Штрих» на 22 декабря на резервный счёт.'],today)?.terms.payer,'ООО «Тест Штрих»');
  for(const amount of ['−120 рублей 50 копеек','120 рублей 110 копеек','120 рублей 50 копеек или 70 рублей'])
    assert.ok(evidence([before,'Поправка: '+amount],today)?.missing.includes('amountMinor'),amount);
  for(const text of ['Покажи поступления на декабрь','Запиши, что ждём поставку на 75 BYN.',
    'Запланируй исходящий платёж на 47 USD','Не записывай, что ждём 75 BYN.','Запланируй поступление или переведи 75 BYN.'])
    assert.equal(evidence([text],today),null,text);
});
