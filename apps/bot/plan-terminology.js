// Display migration only. User turns, quotations, source code and legal names stay verbatim.
const protectedSpans=/```[\s\S]*?(?:```|$)|`[^`\n]*`|^>[^\n]*|«[^»\n]*»|„[^“”\n]*[“”]|“[^”\n]*”|"[^"\n]*"|(?<!\p{L})(?:ООО|ИП|ОАО|ЗАО|ЧУП|УП)\s+(?:[А-ЯЁ][\p{L}\d-]*\s+){0,4}Обещани[\p{L}]*(?!\p{L})/gmu;
const legacyNoun=/(?<![\p{L}-])обещани(ями|ям|ях|ем|ю|я|е|и|й)(?!\p{L})/giu;
function rename(text){
  return text.replace(legacyNoun,(word,ending)=>(word[0]==='О'?'План':'план')+'-поступлени'+ending.toLowerCase());
}
export function displayPlanTerms(text){
  if(typeof text!=='string' || !/обещани/iu.test(text))return text;
  let result='',offset=0;
  for(const match of text.matchAll(protectedSpans)){
    const before=text.slice(offset,match.index);
    const exposedControl=/(?:нажмите|нажми|выберите|кнопк[а-я]*|раздел[а-я]*)\s*[:—]?\s*(?:\*\*)?$/iu.test(before) &&
      /^(?:«|„|“|")(?:Записать обещание|Проверить обещание|Новое обещание|Обещания)(?:»|“|”|")$/iu.test(match[0]);
    result+=rename(before)+(exposedControl?rename(match[0]):match[0]);
    offset=match.index+match[0].length;
  }
  return result+rename(text.slice(offset));
}
