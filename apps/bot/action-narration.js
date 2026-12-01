// Expose only capabilities and public UI labels to the model. Tickets stay in the response to the browser.
export function actionFacts({directory,selectedPayee,promiseReview,cards,decision,active}){
 if(decision)return decision;
 if(promiseReview)return {kind:'promiseReview',status:'awaiting_human_decision',moreFields:[],
   actions:['Записать обещание','Отказаться'],credited:false,registered:false};
 if(cards.length)return {kind:'paymentReview',status:'pending_human_review',moreFields:[],
   actions:['Подтвердить','Отклонить'],location:'На подтверждении'};
 const remainingPaymentFields=[['amountMinor','сумма'],['currency','валюта'],['accountId','счёт списания']]
   .filter(([key])=>active?.[key]===undefined).map(([,label])=>label);
 if(selectedPayee)return {kind:'recipientSelected',recipient:selectedPayee.name,
   remainingPaymentFields,next:'подготовить черновик'};
 if(directory)return {kind:'directory',next:'выбрать получателя из показанного списка',
   remainingPaymentFields,submitsPayment:false};
 return null;
}

export const narrationRules='В UI-фактах перечислены реальные действия и поля. Объясни следующий шаг своими словами. '+
 'Для платежа нужны только получатель из справочника, сумма, валюта и открытый счёт списания. Проси лишь недостающие поля. '+
 'Договор, назначение, номер счёта и реквизиты здесь не заполняются. В чате можно подготовить черновик. Перевод подтверждает человек кнопкой «Подтвердить» в карточке. '+
 'Обещание в карточке уже заполнено: запись происходит только по кнопке «Записать обещание», кнопка «Отказаться» отменяет запись. Словесное согласие ничего не записывает.';

export function unsupportedActionClaim(answer,facts){
 if(!facts)return false;
 const sentences=answer.toLowerCase().replace(/ё/g,'е').split(/[.!?;\n]+/u);
 return sentences.some(part=>{
   if(/(?:не\s+(?:нуж|треб|надо|обязател|выполн|подтверж|провед|отправ|зарегистр)|не\s+могу|без\s+(?:договор|реквизит|назначен))/u.test(part))return false;
   if(/(?:выполню|проведу|отправлю|подтвержу|осуществлю|совершу)\s+(?:эт\S*\s+)?(?:операци|платеж|перевод|оплат)/u.test(part))return true;
   if(/(?:платеж|перевод|оплат[ау])\s+(?:успешно\s+)?(?:подтвержден|проведен|списан|выполнен|отправлен)/u.test(part))return true;
   if(/(?:напиш|ответь|пришли|сообщи)(?:ите|те)?\s+[«"„“]?(?:да|подтверждаю|подтверди|записать обещание)(?![а-я])/u.test(part))return true;
   if(['promiseReview','promiseDecision'].includes(facts.kind) && /(?:(?:зарегистрирую|запишу|сохраню)\s+(?:ваше\s+)?обещание|обещание\s+(?:успешно\s+)?(?:зарегистрировано|записано|сохранено)|(?:зарегистрировал|записал|сохранил)[аи]?\s+(?:ваше\s+)?обещание)/u.test(part))return true;
   const unsupported=/(?:договор|назначени[еяю]|реквизит|(?:номер|iban)\s+(?:вашего\s+)?счета|счет[- ]фактур|номер\s+счета)/u.test(part);
   const request=/(?:уточни|укажи|пришли|сообщи|предостав|добавь|заполн|введи|понадоб|необход|нуж|требу|обязател|подтвердить реквизиты)/u.test(part);
   return unsupported && (request || /^\s*[-*\d.\s]*(?:\*\*)?(?:номер договора|назначение|реквизиты)/u.test(part));
 });
}
