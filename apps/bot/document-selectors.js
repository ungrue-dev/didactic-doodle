const internalId=/^[a-z][a-z0-9-]{0,40}$/u;
const publicName=/^[\p{L}\p{N}][\p{L}\p{N}\s.,«»„“”"'()№‐‑–—-]{0,79}$/u;
const normalized=s=>s.toLowerCase().replace(/ё/gu,'е').replace(/[‐‑–—]/gu,'-').replace(/[^\p{L}\p{N}-]+/gu,' ').trim();

export const isDocumentId=value=>typeof value==='string' && internalId.test(value);
export const isDocumentSelector=value=>typeof value==='string' && (isDocumentId(value) || publicName.test(value) && /[а-яё]/iu.test(value));
export const sameDocumentSelector=(doc,value)=>[doc.id,doc.number,doc.title].some(field=>typeof field==='string' && normalized(field)===normalized(value));

// A quoted public number is a constraint even when a title in the same request matches.
export function requestedDocumentNumbers(text){
  const words=text.toLowerCase().replace(/[‐‑–—]/gu,'-');
  return [...new Set([...words.matchAll(/(?:№\s*([\p{L}\d]+(?:-\d+)?)|(?<![\p{L}\d-])([а-яёa-z]{2,12}-\d+))(?![\p{L}\d-])/gu)].map(match=>normalized(match[1]||match[2])))];
}
