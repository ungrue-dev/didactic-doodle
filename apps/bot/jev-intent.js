import {isContour} from './contour.js';
import {boundedJson} from './guards.js';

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

export const isJevIntent=value=>typeof value==='string' && Object.hasOwn(criteria,value);

export async function classifyIntent({env,request,key,message,context,signal,timing}){
  const started=performance.now();
  function result(status,intent='other'){
    timing?.recordJev(performance.now()-started,status,intent);
    return {status,intent};
  }
  if(isContour(env))return result('skipped');
  const enabled=env.JEV_ENABLED===undefined
    ?(env.VERCEL_ENV==='production' || !env.VERCEL_ENV && env.NODE_ENV==='production')
    :env.JEV_ENABLED==='true';
  if(!enabled || !key || typeof message!=='string' || !message.trim() || signal?.aborted)return result('skipped');
  const budget=AbortSignal.timeout(2500);
  try{
    const response=await request('https://openrouter.ai/api/alpha/decisions',{
      method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      signal:signal?AbortSignal.any([signal,budget]):budget,
      body:JSON.stringify({model:'typesafe/jev-1.14',state:{message:message.slice(0,1200),context:contexts.has(context)?context:'none'},
        questions:{intent:{type:'choice',instructions:'Определи главную цель реплики пользователя. context — вид незавершённой формы, он помогает понять краткое уточнение. При смене темы учитывай новое поручение. При неопределённости выбери other.',criteria}}}),
    });
    const data=await boundedJson(response,16*1024);
    const answer=data?.answers?.intent;
    if(answer?.type==='choice' && isJevIntent(answer.choice))return result('ok',answer.choice);
  }catch{ /* DeepSeek can handle the turn without the optional topic. */ }
  return result('degraded');
}
