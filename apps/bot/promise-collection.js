// The model narrates a clarification. Only user-grounded fields determine which
// information is missing and whether the preview tool is available.
const names={payer:'плательщика',amountMinor:'сумму',currency:'валюту',date:'дату оплаты',accountId:'счёт зачисления'};
export function collectionPrompt(collection){
 const {terms,missing,ambiguous,complete}=collection;
 const amount=Number.isSafeInteger(terms.amountMinor) && terms.currency?(terms.amountMinor/100).toFixed(2)+' '+terms.currency:undefined;
 return {promiseCollection:{terms,amount,missing,ambiguous,complete,registered:false,
   instruction:complete?'Вызови registerPromise с проверенными полями terms. Карточка позволяет человеку проверить условия и принять решение.':
     'Своими словами кратко спроси только о недостающих или неоднозначных данных. Для payer спроси, кто должен заплатить. Имеющиеся поля повторно не спрашивай. Карточка ещё не подготовлена. Запрос оплаты и действия с переводами здесь не требуются.'}};
}

export function clarificationQuestion(collection){
 const fields=[...new Set([...collection.missing,...collection.ambiguous])].map(k=>names[k]).filter(Boolean);
 if(fields.length===1 && fields[0]===names.payer)return 'Кто должен вам заплатить? Укажите имя или название плательщика.';
 return 'Уточните '+(fields.join(', ')||'условия обещанного поступления')+'.';
}

// Repeatedly inventing a registration or asking for a known field is not a
// provider outage. A verified clarification is still available in that case.
export function inaccurateClarification(text,collection){
 if(/(?:обещание|карточк[ауи]|поступление)\s+(?:успешно\s+)?(?:зарегистрирован|записан|сохранен|сохранён|создан|готов)|(?:записал|зарегистрировал|сохранил|создал)\w*\s+(?:ваше\s+)?(?:обещание|карточку)|нажмите\s+[«"„“]?(?:записать обещание|подтвердить)/iu.test(text))return true;
 if(collection.missing.length===1 && !collection.ambiguous.length && collection.missing[0]==='payer'){
   const questions=text.split(/[.!?;\n]+/u);
   return !/(?:кто|кого|кем|плательщик|названи|компани|клиент|контрагент|должник|имя|фамили)/iu.test(text) ||
     questions.some(part=>/(?:какую сумму|сколько|в какой валюте|укажите (?:сумму|дату|валюту)|когда (?:ожида|долж|оплат))/iu.test(part));
 }
 return false;
}
