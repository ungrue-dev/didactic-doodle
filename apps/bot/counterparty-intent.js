import {identityLabel,identityUnp,invalidUnp} from './public/counterparty-identity.js';
import {claimsPromiseSaved} from './promise-collection.js';

const command=/^(?:пожалуйста[,\s]+)?(?:(не)\s+)?(?:добавить|создать|добавь(?:те)?|добавляй(?:те)?|создай(?:те)?|создавай(?:те)?|заведи(?:те)?|заводите|зарегистрируй(?:те)?|внеси(?:те)?)\s+(?:мне\s+)?(?:нового\s+)?контрагента(?=$|[\s:,.!—-])([\s\S]*)$/iu;
const cancellation=/^(?:нет|отмена|отмени|отставить|не надо|не нужно|передумал[аи]?|не добавляй(?:те)?)[.!]?$/iu;
const subjectChange=/(?:^|\s)(?:покажи(?:те)?|открой(?:те)?|как|како[йв]|какие|какая|сколько|что|где|зачем|когда|почему|объясни|назови|переведи|оплати|сделай|добавь|запиши|(?:обещание|план-поступление)|спасибо|привет|добрый день|отмена|потом|сейчас|помоги|да|нет|ок|хорошо|ладно|давай|сохрани|сохранить|подтверди|подтверждаю|баланс|счета)(?=\s|$)/iu;
function formName(raw){
  const name=raw.trim().replace(/^[\s:,—-]+/u,'').replace(/^(?:с названием|под названием|по имени|имя|название)\s*[:—-]?\s+/iu,'').replace(/[.!]$/u,'').trim();
  const unp=identityUnp(name);
  if(unp)return 'УНП '+unp;
  if(invalidUnp(name) || !name || name.length>80 || !/^[\p{L}«„“"][\p{L}\p{N} .&"'«»„“”–-]*$/u.test(name) || !/\p{L}/u.test(name))return '';
  return name;
}
function submittedIdentity(raw){
  const text=raw.trim().replace(/^[\s:,—-]+/u,'').replace(/[.!]$/u,'');
  const trailing=/^(.+?)(?:\s*[,;]\s*|\s+(?=унп))((?:унп[\s:#№-]*)?(?:\d{9}|[A-Z]{2}\d{7}))$/iu.exec(text);
  const leading=/^((?:унп[\s:#№-]*)?(?:\d{9}|[A-Z]{2}\d{7}))\s*[,;]\s*(.+)$/iu.exec(text);
  if(trailing || leading){
    const name=formName(trailing?trailing[1]:leading[2]);
    const unp=identityUnp(trailing?trailing[2]:leading[1]);
    if(name && !identityUnp(name) && unp)return {name:'',identityChoices:{name,unp}};
  }
  return {name:formName(raw)};
}
export function counterpartyIntent(message,awaitingName=false){
  const text=message.trim();
  const match=command.exec(text);
  if(match){
    const remainder=match[2].replace(/«[^»]*»|„[^“]*“|“[^”]*”|"[^"]*"/gu,' ');
    const retracted=/(?:^|[,;—]\s*)(?:нет[, ]+)?(?:не добавляй|не надо|передумал[аи]?)[.!]?$/iu.test(remainder.trim());
    return match[1] || retracted?{declined:true}:submittedIdentity(match[2]);
  }
  if(!awaitingName)return;
  if(cancellation.test(text))return {declined:true};
  if(typeof awaitingName==='object'){
    if(/^(?:(?:по|используй)\s+)?унп[.!]?$/iu.test(text))return {name:'УНП '+awaitingName.unp};
    if(/^(?:(?:по|используй)\s+)?(?:названи[ею]|наименовани[ею]|имени|имя)[.!]?$/iu.test(text))return {name:awaitingName.name};
  }
  const {name,identityChoices}=submittedIdentity(text);
  if(identityChoices && !subjectChange.test(text))return {name,identityChoices};
  if(name && !subjectChange.test(name) && (/^(?:ооо|ип|оао|зао|чуп)\s/iu.test(name) || /^[\p{Lu}«„“"]/u.test(name) || /^(?:имя|название|по имени)(?:\s|[:—-])/iu.test(text) || identityUnp(name) || !name.includes(' ')))return {name};
}
export function counterpartyPrompt(form){
  const facts={bankChanged:false,counterpartySavedByThisRequest:false,promiseRegisteredByThisRequest:false,promiseReviewAvailable:false};
  if(form?.identityChoices)return {...facts,counterpartyForm:{mode:form.mode,selectionRequired:true},
    instruction:'Попроси выбрать наименование или УНП в форме. Сохранится только выбранный реквизит, после отдельного действия человека. Пока контрагент не сохранён.'};
  return form?{...facts,counterpartyForm:{name:form.name,mode:form.mode},editableNameField:identityLabel,
    confirmationButton:form.mode==='promise'?'Сохранить и выбрать':'Сохранить контрагента',
    instruction:'В этой реплике доступна форма нового контрагента с полем «УНП или наименование контрагента». Предложи проверить или ввести эти данные и нажать указанную кнопку. Пока ничего не сохранено. Не сообщай о записи, выборе или подтверждении от имени пользователя. В режиме promise кнопка сохраняет только контрагента и подставляет имя в незавершённое план-поступление. Для самого план-поступления впоследствии нужна своя отдельная карточка и отдельное решение человека. Сейчас не описывай долг, сумму и дату как результат.'}:
    {...facts,counterpartyRequestDeclined:true,instruction:'Пользователь отказался добавлять контрагента. Подтверди отказ. Не предлагай форму или сохранение.'};
}
export function counterpartyStatus(form){
  if(!form)return 'Добавление контрагента отменено.';
  if(form.identityChoices)return 'Выберите, что сохранить — наименование или УНП.';
  const edit=form.name?'Данные контрагента можно проверить или изменить в форме. ':'Введите УНП или наименование контрагента в форме. ';
  return edit+(form.mode==='promise'?'«Сохранить и выбрать» сохранит контрагента и подставит его имя в текущее план-поступление. План-поступление ещё не записано.':
    'Для записи нажмите «Сохранить контрагента».');
}
export function ungroundedCounterparty(answer,form){
  if(claimsPromiseSaved(answer))return true;
  const plain=answer.toLowerCase().replace(/ё/gu,'е').replace(/[*_`]/gu,'');
  if(form?.identityChoices){
    const joint=/(?:оба (?:реквизита|значения)|(?:наименование|название) и унп|унп и (?:наименование|название))/u;
    if(plain.split(/[.!?;\n]/u).some(clause=>joint.test(clause) && /сохран|зарегистрир/u.test(clause) &&
      !/(?:только один|только выбранн|выберите один|не сохраня)/u.test(clause)))return true;
  }
  const decision=/(?:(?:обещание|план-поступление)|платеж|поступление|контрагент|плательщик)\s+(?:(?:уже|успешно|было?)\s+)*(?:подтвержден|принят|выбран|назначен)[ао]?(?!\p{L})|(?:^|[^\p{L}])(?:подтвердил[аи]?|принял[аи]?|выбрал[аи]?|назначил[аи]?)\s+(?:(?:ваше|новое|этого)\s+)?(?:(?:обещание|план-поступление)|контрагента|плательщика)/u;
  if(decision.test(plain.replace(/(?:^|\s)не\s+(?:подтвердил[аи]?|принял[аи]?|выбрал[аи]?|назначил[аи]?)\s/gu,' ')))return true;
  if(/(?:готова|подготовлена|сформирована)\s+карточка\s+(?:обещания|план-поступления)|карточка\s+(?:обещания|план-поступления)\s+(?:готова|подготовлена|сформирована)|(?:нажм(?:ите|и)|выберите)\s+(?:кнопку\s+)?[«„“"]*записать (?:обещание|план-поступление)/u.test(plain))return true;
  if(form && /(?:пол[ея]|форм[аы]|ввод имени).{0,35}(?:недоступн|отсутству|не предусмотрен)|(?:нельзя|невозможно)\s+(?:ввести|изменить|указать)\s+(?:имя|название)/u.test(plain))return true;
  if(form?.mode==='promise' && /(?:сохранить и выбрать|эта кнопка|после нажатия).{0,60}(?:запишет|подтвердит|зарегистрирует)\s+(?:обещание|план-поступление)|(?:обещание|план-поступление)\s+(?:автоматически\s+)?(?:запишется|сохранится|зарегистрируется)/u.test(plain))return true;
  const clauses=plain.split(/[.!?;\n]+/u);
  return clauses.some(s=>{
    if(/(?:я\s+)?(?:добавил|сохранил|создал|зарегистрировал)(?:а)?(?:\s|$)|(?:контрагент|контрагента|запись|название|имя).{0,55}(?:успешно |уже )?(?:добавлен|сохранен|создан|зарегистрирован)[ао]?(?:\s|$)/u.test(s) && !/(?:не |будет |будут |чтобы |после )/u.test(s))return true;
    return !form && /(?:нажм|нажать|заполн|введите|можно сохранить)/u.test(s);
  });
}
