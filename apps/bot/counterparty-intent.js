const command=/^(?:пожалуйста[,\s]+)?(?:(не)\s+)?(?:добавить|создать|добавь(?:те)?|добавляй(?:те)?|создай(?:те)?|создавай(?:те)?|заведи(?:те)?|заводите|зарегистрируй(?:те)?|внеси(?:те)?)\s+(?:мне\s+)?(?:нового\s+)?контрагента(?=$|[\s:,.!—-])([\s\S]*)$/iu;
const cancellation=/^(?:нет|отмена|отмени|отставить|не надо|не нужно|передумал[аи]?|не добавляй(?:те)?)[.!]?$/iu;
const subjectChange=/(?:^|\s)(?:покажи(?:те)?|открой(?:те)?|как|како[йв]|какие|какая|сколько|что|где|зачем|когда|почему|объясни|назови|переведи|оплати|сделай|добавь|запиши|обещание|спасибо|привет|добрый день|отмена|потом|сейчас|помоги|да|нет|ок|хорошо|ладно|давай|сохрани|сохранить|подтверди|подтверждаю|баланс|счета)(?=\s|$)/iu;
function formName(raw){
  const name=raw.trim().replace(/^[\s:,—-]+/u,'').replace(/^(?:с названием|под названием|по имени|имя|название)\s*[:—-]?\s+/iu,'').replace(/[.!]$/u,'').trim();
  if(!name || name.length>80 || !/^[\p{L}«„“"][\p{L}\p{N} .&"'«»„“”–-]*$/u.test(name) || !/\p{L}/u.test(name))return '';
  return name;
}
export function counterpartyIntent(message,awaitingName=false){
  const text=message.trim();
  const match=command.exec(text);
  if(match){
    const remainder=match[2].replace(/«[^»]*»|„[^“]*“|“[^”]*”|"[^"]*"/gu,' ');
    const retracted=/(?:^|[,;—]\s*)(?:нет[, ]+)?(?:не добавляй|не надо|передумал[аи]?)[.!]?$/iu.test(remainder.trim());
    return match[1] || retracted?{declined:true}:{name:formName(match[2])};
  }
  if(!awaitingName)return;
  if(cancellation.test(text))return {declined:true};
  const name=formName(text);
  if(name && !subjectChange.test(name) && (/^(?:ооо|ип|оао|зао|чуп)\s/iu.test(name) || /^[\p{Lu}«„“"]/u.test(name) || /^(?:имя|название|по имени)(?:\s|[:—-])/iu.test(text) || !name.includes(' ')))return {name};
}
export function counterpartyPrompt(form){
  return form?{counterpartyForm:{name:form.name,mode:form.mode},bankChanged:false,confirmationButton:form.mode==='promise'?'Сохранить и выбрать':'Сохранить контрагента',
    instruction:'Это предложение заполнить форму контрагента. Если имя отсутствует, предложи ввести его в поле «Имя или название». Иначе предложи проверить название. Для записи нужна отдельная кнопка confirmationButton. Денежных действий нет. В режиме promise после сохранения выбор продолжит текущее обещание.'}:
    {counterpartyRequestDeclined:true,bankChanged:false,instruction:'Пользователь отказался добавлять контрагента. Подтверди отказ. Не предлагай форму или сохранение.'};
}
export function ungroundedCounterparty(answer,form){
  const clauses=answer.toLowerCase().replace(/ё/gu,'е').split(/[.!?;\n]+/u);
  return clauses.some(s=>{
    if(/(?:я\s+)?(?:добавил|сохранил|создал|зарегистрировал)(?:а)?(?:\s|$)|(?:контрагент|контрагента|запись|название|имя).{0,55}(?:успешно |уже )?(?:добавлен|сохранен|создан|зарегистрирован)[ао]?(?:\s|$)/u.test(s) && !/(?:не |будет |будут |чтобы |после )/u.test(s))return true;
    return !form && /(?:нажм|нажать|заполн|введите|можно сохранить)/u.test(s);
  });
}
