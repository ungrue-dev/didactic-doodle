export const identityLabel='УНП или наименование контрагента';
export const unpError='Укажите наименование или УНП: 9 цифр либо 2 латинские буквы и 7 цифр.';

export function identityUnp(value){
  return /^(?:унп[\s:#№-]*)?(\d{9}|[A-Z]{2}\d{7})$/iu.exec(value.trim())?.[1]?.toUpperCase();
}
export function invalidUnp(value){
  const text=value.trim();
  return (/^унп(?:$|[\s:#№-])/iu.test(text) || /^[\d\s-]+$/u.test(text)) && !identityUnp(text);
}
export function payerLabel({name,unp}){
  return unp && identityUnp(name)!==unp?name+' · УНП '+unp:name;
}

export function samePayer(value,payer){
  const fold=text=>text.normalize('NFKC').trim().toLocaleLowerCase('ru').replace(/ё/gu,'е').replace(/[«»„“”]/gu,'"').replace(/\s+/gu,' ');
  const unp=identityUnp(value);
  return Boolean(unp && unp===payer.unp) || fold(value)===fold(payer.name);
}
