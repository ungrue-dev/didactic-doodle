import {displayPlanTerms} from './plan-terminology.js';
export function archiveText(value,role){
 const formatted=String(value||'').replace(/\r\n?/g,'\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,' ').trim();
 const text=formatted.replace(/[\n\t]/g,' ');
 if(/парол|секрет|токен|password|secret|bearer|api[_ -]?key|ticket|vsession|https?:\/\/|[a-zA-Z0-9_+=/.\-]{24,}|\d{8,}/iu.test(text))return 'Сообщение скрыто.';
 if(/баланс|остаток|квитанци|реквизит|balanceMinor|receipt/i.test(text) && /\d/.test(text))return 'Сведения о счёте скрыты.';
 return formatted.slice(0,role==='user'?1200:2400);
}

export function conversationMessages(turns,requestId,query=''){
  const messages=turns.filter(turn=>turn.id!==requestId).flatMap(turn=>[
    {role:'user',content:archiveText(turn.user,'user')},
    ...(turn.source==='system'?[]:[{role:'assistant',content:displayPlanTerms(archiveText(turn.assistant,'assistant'))}])
  ]);
  let bytes=messages.reduce((sum,m)=>sum+Buffer.byteLength(m.content),0);
  const budget=950000;
  if(bytes<=budget)return messages;
  // Preserve every user instruction. In exceptionally byte-heavy archives,
  // prioritize assistant replies sharing query words, then more recent replies.
  const words=new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)||[]);
  const ranked=messages.map((m,i)=>({m,i})).filter(({m})=>m.role==='assistant')
    .map(({m,i})=>({m,i,hits:new Set((m.content.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)||[]).filter(word=>words.has(word))).size}))
    .sort((a,b)=>a.hits-b.hits||a.i-b.i);
  const omitted='[Ответ пропущен из-за размера контекста.]';
  for(const {m} of ranked){
    if(bytes<=budget)break;
    const saved=Buffer.byteLength(m.content)-Buffer.byteLength(omitted);
    if(saved>0){m.content=omitted;bytes-=saved}
  }
  return messages;
}
