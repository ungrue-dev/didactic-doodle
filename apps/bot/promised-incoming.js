const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const actions=['listPromises','addPromise','editPromise','cancelPromise','matchPromise'];
export const promiseAction=name=>actions.includes(name);
const keys=(o,...names)=>names.length===Object.keys(o).length&&names.every(k=>Object.hasOwn(o,k));
export function promiseRequest(body){
  const {action,id,version,requestId,terms,transactionId}=body;
  if(action==='listPromises'&&keys(body,'action'))return ['promises'];
  if(action!=='addPromise'&&(!uuid.test(id)||!Number.isSafeInteger(version)||version<1))return null;
  if(action==='cancelPromise'&&keys(body,'action','id','version'))return ['promises/'+id+'/cancel',{version}];
  if(action==='matchPromise'&&keys(body,'action','id','version','transactionId')&&typeof transactionId==='string')return ['promises/'+id+'/match',{version,transactionId}];
  if(!terms||!keys(terms,'payer','amountMinor','currency','date'))return null;
  if(action==='addPromise'&&keys(body,'action','requestId','terms')&&uuid.test(requestId))return ['promises',{...terms,requestId}];
  if(action==='editPromise'&&keys(body,'action','id','version','terms'))return ['promises/'+id+'/edit',{...terms,version}];
  return null;
}
const prompt='Для обещанного поступления';
const intent=/обеща(?:л[аи]?|ет|ют|нное поступление|нный плат[её]ж)/iu;
function slots(text){
  const result={};
  const payer=/(?:«([^»]{1,80})»|"([^"]{1,80})")/u.exec(text)||/(?:^|[,;\n])\s*(?:клиент|плательщик|кто)\s*[:—-]?\s+([\p{L}\d][\p{L}\d -]{0,64}?)(?=\s+обещ|\s*[,;\n]|\s+\d|$)/iu.exec(text);
  if(payer){const name=(payer[1]||payer[2]).trim();if(!/^(?:обещ|оплат|заплат|через|сегодня|завтра)/iu.test(name))result.payer=name;}
  const money=[...text.matchAll(/(?<![\d.,-])(\d{1,3}(?:[ \u00a0]\d{3})+|\d{1,8})(?:[.,](\d{1,2}))?\s*(BYN|USD|доллар(?:ов|а)?|белорусских рублей)(?![\p{L}\d])/giu)];
  if(money.length===1){const m=money[0];result.amountMinor=Number(m[1].replace(/\s/g,''))*100+Number((m[2]||'').padEnd(2,'0'));result.currency=/USD|доллар/iu.test(m[3])?'USD':'BYN'}
  const dates=[...text.matchAll(/\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4}|послезавтра|завтра|сегодня|через\s+(?:две недели|неделю|\d{1,3}\s+(?:дней|дня|день|недели|недель|неделю))/giu)];
  if(dates.length===1)result.date=dates[0][0].toLowerCase().replace(/\s+/g,' ');
  return result;
}
export function promiseIntent(message,history=[]){
  const continuing=history.at(-1)?.role==='assistant'&&history.at(-1).content?.startsWith(prompt);
  if(!intent.test(message)&&!continuing)return null;
  if(/(?:^|\s)(?:не|отмени|отмена|откажись|если)(?:\s|$)|\?/iu.test(message))return {message:'Обещание не добавлено. Записи можно проверить в разделе «Обещания».'};
  const messages=[message];
  if(continuing && !intent.test(message)){
    for(let i=history.length-1;i>=1&&history[i].role==='assistant'&&history[i].content.startsWith(prompt);i-=2){
      if(history[i-1].role!=='user')break;
      messages.unshift(history[i-1].content);
    }
  }
  const terms=Object.assign({},...messages.map(slots));
  const missing=[!terms.payer&&'название плательщика в кавычках',!terms.amountMinor&&'сумму и валюту (BYN или USD)',!terms.date&&'дату оплаты'].filter(Boolean);
  return missing.length?{message:prompt+' укажите '+missing.join(', ')+'.'}:{terms};
}
// The provider sees presence flags only. The server resolves the opaque tool argument to user-supplied terms.
export async function promiseModel(complete){
  const tool={type:'function',function:{name:'register_promised_incoming',description:'Записать проверенное обещание поступления без зачисления денег.',parameters:{type:'object',properties:{terms:{type:'string',enum:['validated_user_fields']}},required:['terms'],additionalProperties:false}}};
  const result=await complete({messages:[{role:'user',content:'Register one promised incoming payment. Payer, amount, currency and due date were explicitly provided. Use the validated fields reference.'}],tools:[tool],tool_choice:{type:'function',function:{name:tool.function.name}}});
  const calls=result?.choices?.[0]?.message?.tool_calls;
  if(calls?.length!==1||calls[0].function?.name!==tool.function.name)return false;
  try{const args=JSON.parse(calls[0].function.arguments);return keys(args,'terms')&&args.terms==='validated_user_fields'}catch{return false}
}
