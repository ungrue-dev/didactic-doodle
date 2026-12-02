import {isContour} from './contour.js';
import {boundedJson} from './guards.js';
import {encodeContourText} from './contour-privacy-text.js';

const criteria=Object.freeze({
  payment_create:'Подготовить новый исходящий платёж, несколько платежей или дополнить активное платёжное поручение.',
  payment_repeat:'Повторить или посмотреть условия повтора ранее проведённого исходящего платежа.',
  payment_status:'Статус, список или просмотр ожидающих подтверждения платёжных черновиков, действия с таким черновиком.',
  promise_create:'Создать план-поступление по ожидаемой оплате от клиента или дополнить сведения для такой записи.',
  promise_manage:'Перенести, изменить, отменить существующее план-поступление либо сверить его с фактическим поступлением.',
  promises_list:'Посмотреть план-поступления от клиентов, кто должен заплатить, сколько и к какому сроку.',
  incoming_demo:'Подготовить учебное зачисление денег на счёт для проверки работы демобанка.',
  accounts:'Список банковских счетов, их валюты и текущие остатки.',
  transactions:'История фактических банковских операций, поступлений и списаний.',
  payees:'Посмотреть справочник получателей или выбрать ранее показанного получателя платежа.',
  income_forecast:'Сколько поступило или ещё ожидается за календарную неделю или месяц.',
  monthly_cashflow:'График по счёту: остаток на дату, ожидаемые приходы и списания, прогноз до конца месяца.',
  balance_floors:'Проверить или изменить заданный порог минимального остатка на счёте.',
  documents:'Список, чтение или открытие деловых документов, актов, смет и накладных.',
  document_sign:'Проверить документ перед подписанием, открыть его для подписи или узнать статус подписи.',
  receipts:'Квитанции и чеки по проведённым переводам.',
  navigation:'Навигация по разделам интерфейса, журналу и истории чатов.',
  help:'Вопрос о возможностях помощника или о том, как работать в приложении.',
  other:'Цель неясна, одинаково подходят разные темы или запрос вне перечисленных возможностей.',
});
const contexts=new Set(['promise','payment','both']);

// JeV needs the topic of this turn, never bank identifiers or parameter values.
// Each output phrase comes from this finite vocabulary. Its order and frequency
// do not depend on the original text. The classifier still selects the intent.
const topicCues=[
  [/^(?:добав|созда|подготов|запланир|зарегистр|оформ|сдела|собер)/u,'хочет подготовить или добавить'],
  [/^(?:покаж|найд|посмот|показ|список|выписк)/u,'запрашивает сведения'],
  [/^(?:откр|перей|выбер|выбира)/u,'открывает или выбирает'],
  [/^(?:измен|помен|исправ|перенес)/u,'запрашивает изменение'],
  [/^(?:отмен|откл)/u,'запрашивает отмену'],
  [/^(?:свер|сопоста)/u,'сопоставляет с поступлением'],
  [/^(?:обещ|пообещ|заплатят|выплат|должны|план-поступлен)/u,'план-поступление от клиента'],
  [/^(?:перевод|оплат[ауы]|платеж|поручен)/u,'упоминает перевод или оплату'],
  [/^(?:переведи(?:те)?|оплати(?:те)?|заплати(?:те)?)$/u,'обращается с поручением перевести деньги получателю'],
  [/^не$/u,'в реплике есть отрицание'],
  [/^(?:повтор|предыдущ)/u,'интересуется повтором'],
  [/^(?:истори|операц|выписк|транзакц)/u,'банковские операции или история'],
  [/^(?:чернов|подтвержд|карточк|статус)/u,'черновик или его статус'],
  [/^(?:счет|остат|баланс|средств)/u,'счета и остатки'],
  [/^(?:получат|контрагент|плательщи|справочник)/u,'участник платежа или справочник'],
  [/^(?:график|прогноз|ожидаем|месяц|недел|период)/u,'прогноз или период'],
  [/^(?:входящ|приход|поступ)/u,'входящие средства'],
  [/^(?:списан|исходящ|расход)/u,'расходы или списания'],
  [/^(?:порог|минимал)/u,'порог счета'],
  [/^(?:демо|учебн)/u,'учебная операция'],
  [/^(?:документ|договор|накладн)/u,'деловой документ'],
  [/^(?:подпис|подпиш)/u,'подпись документа'],
  [/^(?:квитанц|чек)/u,'квитанция по операции'],
  [/^(?:обзор|чат|навигац|журнал)/u,'раздел интерфейса'],
  [/^(?:помощ|помог|возможн)/u,'возможности помощника'],
  [/^(?:сумм|byn|usd|рублей|долларов)$/u,'упоминает сумму или валюту'],
  [/^(?:дат[ауы]|сегодня|завтра|срок|января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)$/u,'упоминает срок'],
];
function contourTopic(message){
  const safe=encodeContourText(message,()=> '').toLowerCase().split(/\s+/u);
  const cues=topicCues.filter(([match])=>safe.some(word=>match.test(word))).map(([,phrase])=>phrase);
  const asksToRead=safe.some(word=>/^(покаж|показ|перечислите$|список$|какие$)/u.test(word));
  if(asksToRead && safe.some(word=>/^(?:план-поступления|план-поступлений|обещания|обещаний)$/u.test(word)) &&
      !safe.some(word=>/^(?:созда|добав|отмен|измен|перенес)/u.test(word))){
    cues.push('просит перечислить ранее зарегистрированные план-поступления');
  }
  if(safe.some((word,i)=>['нужно','надо','хочу'].includes(word) && safe[i-1]!=='не' &&
      ['перевести','оплатить','заплатить'].includes(safe[i+1]))){
    cues.push('говорит о необходимости исходящего платежа');
  }
  return cues.length?cues.join('. '):'нет распознанных признаков темы';
}

export const isJevIntent=value=>typeof value==='string' && Object.hasOwn(criteria,value);

export async function classifyIntent({env,request,key,message,context,signal,timing}){
  const started=performance.now();
  function result(status,intent='other'){
    timing?.recordJev(performance.now()-started,status,intent);
    return {status,intent};
  }
  const contour=isContour(env);
  if(contour){
    if(env.VERCEL_ENV!=='preview' || env.CONTOUR_OPENROUTER!=='true' || env.JEV_ENABLED!=='true' ||
       !key || key!==env.OPENROUTER_API_KEY ||
       [env.CONTOUR_MODEL_ORIGIN,env.CONTOUR_MODEL_ID,env.CONTOUR_MODEL_TOKEN].some(value=>value!==undefined))return result('skipped');
  }else if(env.CONTOUR_OPENROUTER!==undefined)return result('skipped');
  const enabled=env.JEV_ENABLED===undefined
    ?(env.VERCEL_ENV==='production' || !env.VERCEL_ENV && env.NODE_ENV==='production')
    :env.JEV_ENABLED==='true';
  if(!enabled || !key || typeof message!=='string' || !message.trim() || signal?.aborted)return result('skipped');
  const budget=AbortSignal.timeout(2500);
  const stateMessage=contour?contourTopic(message.slice(0,1200)):message.slice(0,1200);
  try{
    const response=await request('https://openrouter.ai/api/alpha/decisions',{
      method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      signal:signal?AbortSignal.any([signal,budget]):budget,
      body:JSON.stringify({model:'typesafe/jev-1.14',state:{message:stateMessage,context:contexts.has(context)?context:'none'},
        questions:{intent:{type:'choice',instructions:'Определи главную цель реплики пользователя. context — вид незавершённой формы, он помогает понять краткое уточнение. При смене темы учитывай новое поручение. При неопределённости выбери other.',criteria}}}),
    });
    const data=await boundedJson(response,16*1024);
    const answer=data?.answers?.intent;
    if(answer?.type==='choice' && isJevIntent(answer.choice))return result('ok',answer.choice);
  }catch{ /* DeepSeek can handle the turn without the optional topic. */ }
  return result('degraded');
}
