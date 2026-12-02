import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeContourText} from './contour-privacy-text.js';

// Deterministic stand-in for the per-request reference map in contour-privacy.js.
function references() {
  const values = new Map();
  function alias(raw) {
    if (!values.has(raw)) values.set(raw,'[REF_0123456789abcdef01234567_'+(values.size+1)+']');
    return values.get(raw);
  }
  return {values,encode:text=>encodeContourText(text,alias)};
}

test('private free text and unknown identifiers are replaced before leaving the process', () => {
  const {encode}=references();
  for (const [input,...privateParts] of [
    ['Переведи 38 BYN с основного счёта получателю ООО «Клиент и Партнёры»','Клиент','Партн','ООО'],
    ['Оплати на номер +375 (00) 000-00-10','375','000-00','10'],
    ['Выписка на адрес Тестовый проспект, дом 101.','Тестовый','101'],
    ['Паспорт AA 3166012 код 1234 USD','3166012','1234','USD'],
    ['Переведи 123456789 BYN по УНП 190452234','123456789','190452234'],
    ['Переведи 38 BYN сотруднику Клиентов Пётр Тестович','Клиентов','Пётр','Тестович'],
    ['Почта test@client.invalid, IBAN BY00TEST00000000000000000000','client.invalid','BY00TEST'],
    ['Переведи 92 BYN в { "назначение": "sample@recipient.invalid" }','назначение','sample@'],
    ['Компания «вложенные «если» данные» на 42 BYN','вложенные','если','данные'],
    ['Оплати 15 BYN «не закрыты секрет токен','закрыты','секрет','токен'],
    ['Переведи [REF_ffffffffffffffffffffffff_7] 200 BYN','ffffffff'],
    ['Переведи 18 BYN (пример １２３４５) [fixture1]','１２３４５','fixture1'],
    ['код 84912 BYN, 7.02.2026','84912','2026'],
    ['дата рождения 12 декабря 2007','12','2007'],
    ['500','500'],['010101','010101'],['DEMO_REF_500USD','DEMO','500'],
    ['отправь 999999 рублей','999999'],
    ['переведи на https://example.invalid/внутренний/99','внутренний','99','https'],
    ['переведи 120 BYN на 29.02.2025','29.02.2025','февраля','2025'],
  ]) {
    const encoded=encode(input).replace(/\[REF_[a-f0-9]{24}_\d+\]/gu,'').toLowerCase();
    for (const value of privateParts) assert.ok(!encoded.includes(value.toLowerCase()),input);
  }
});

test('known payment commands keep their meaning, including typed amounts, valid dates and corrections', () => {
  const {encode}=references();
  for (const [input,...parts] of [
    ['Переведи 38 BYN с основного счёта','переведи 38 BYN с основного счета'],
    ['100 бун','100 BYN'],
    ['Нет, в долларах с валютного счёта','в USD с валютного счета'],
    ['к 12 декабря 2026 нужно оплатить 10,51 BYN','12 декабря 2026','10.51 BYN'],
    ['оплати -5 USD','-5 USD'],
    ['переведи 52 рубля 14 копеек','52.14 рублей'],
    ['покажи историю операций за 2000-01-01','1 января 2000'],
    ['Переведи получателю Кружок «Точка» 20 BYN с основного','20 BYN','с основного'],
    ['Открой график резервного счёта на завтра','открой график резервного счета на завтра'],
  ]) {
    const encoded=encode(input);
    for (const part of parts) assert.ok(encoded.includes(part),input);
  }
});

test('private literals and multiword names remain a single reversible reference', () => {
  const {values,encode}=references();
  const name='ООО «Два Слова»';
  const encoded=encode('Переведи 25 BYN получателю '+name);
  assert.equal(values.size,1);
  assert.equal(encoded,'переведи 25 BYN получателю '+values.get(name));
  const unregistered='Незнакомое Полное Название';
  assert.equal(encode(unregistered),values.get(unregistered));
  const long='Тестовая строка '.repeat(1100);
  assert.equal(encode(long),values.get(long));
  assert.throws(()=>encodeContourText(null,()=>''),TypeError);
});

test('public banking words in the recipient position are kept as one private name',()=>{
  for(const [message,name,expected] of [
    ['Оплати 17 BYN Первый Платёж','Первый Платёж','оплати 17 BYN NAME'],
    ['Переведи контрагенту Первый Платёж 19 BYN с Основного счёта','Первый Платёж','переведи контрагенту NAME 19 BYN с основного счета'],
    ['Переведи получателю первый платёж 17 BYN из Резервного','первый платёж','переведи получателю NAME 17 BYN из резервного'],
    ['Переведи получателю: первый платёж 17 BYN из Резервного','первый платёж','переведи получателю : NAME 17 BYN из резервного'],
    ['Переведи Первый платёж 17 BYN с основного','Первый платёж','переведи NAME 17 BYN с основного'],
    ['Оплати первый платёж 17 BYN','первый платёж','оплати NAME 17 BYN'],
    ['Сделай перевод 17 BYN первый платёж на завтра','первый платёж','сделай перевод 17 BYN NAME на завтра'],
    ['Отправь платёж 17 BYN Первый Платёж','Первый Платёж','отправь платеж 17 BYN NAME'],
  ]){
    const {encode,values}=references();
    const actual=encode(message);
    assert.ok(values.has(name),message);
    assert.equal(actual.replace(values.get(name),'NAME'),expected,message);
  }
  const {encode}=references();
  assert.equal(encode('Оплати 17 BYN завтра с Резервного счёта'),'оплати 17 BYN завтра с резервного счета');
});

test('read-only requests keep the document, receipt, approval and floor vocabulary observed on Preview', () => {
  const {encode}=references();
  for(const [request,expected] of [
    ['Покажи список документов','покажи список документов'],
    ['Перечисли названия доступных банковских документов.','перечисли названия доступных банковских документов .'],
    ['Назови его номер и условия.','назови его номер и условия .'],
    ['Покажи сохранённые пороги остатков по счетам, включая выключенные.','покажи сохраненные пороги остатков по счетам , включая выключенные .'],
    ['Какие платежи из всех моих чатов сейчас на подтверждении?','какие платежи из всех моих чатов сейчас на подтверждении ?'],
    ['Какие квитанции по проведённым переводам доступны в моём банке?','какие квитанции по проведенным переводам доступны в моем банке ?'],
    ['Открой форму демопоступления.','открой форму демопоступления .'],
    ['Поставь порог для основного счёта в 500 BYN.','поставь порог для основного счета в 500 BYN .'],
  ]) assert.equal(encode(request),expected);
  assert.doesNotMatch(encode('Укажи его номер 78193 BYN.'),/78193|BYN/u);
  assert.doesNotMatch(encode('Прочитай документ «Личные Условия» и назови его номер.'),/Личные|Условия/iu);
});
