import {createHmac,timingSafeEqual} from 'node:crypto';

const tokenFields={
  archive:['kind','sid','until'],
  document:['kind','sid','until','key','docId','revision'],
  documentDecision:['kind','sid','until','key','docId','revision','operation','expectedStatus'],
  session:['kind','sid','until'],
  incoming:['kind','sid','until','key'],
  promise:['kind','sid','until','key','terms'],
  draft:['kind','sid','until','key','draftId']
};
const uuid=/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const validId=value=>typeof value==='string' && uuid.test(value);
export function exactFields(value,fields){
  return value!==null && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===fields.length && fields.every(k=>Object.hasOwn(value,k));
}
export function codec(secret){
  function valid(data,kind){
    if((kind==='document' || kind==='documentDecision') && (typeof data.docId!=='string' || !/^[a-z][a-z0-9-]{0,40}$/.test(data.docId) || typeof data.revision!=='string' || !/^[a-f0-9]{64}$/.test(data.revision)))throw Error('Invalid document');
    if(kind==='documentDecision' && (!['send','sign-and-send','cancel'].includes(data.operation) ||
      !['pending','signed','sent'].includes(data.expectedStatus)))throw Error('Invalid document decision');
    if(kind==='promise'){
      const terms=data?.terms;
      const fields=['payer','amountMinor','currency','date'];
      if(terms && Object.hasOwn(terms,'accountId'))fields.push('accountId');
      if(!exactFields(terms,fields) || (Object.hasOwn(terms,'accountId') && terms.accountId!==null && !['main','reserve','usd'].includes(terms.accountId)) ||
        typeof terms.payer!=='string' || !terms.payer.trim() || terms.payer.length>80 ||
        !Number.isSafeInteger(terms.amountMinor) || terms.amountMinor<1 || terms.amountMinor>1e9 ||
        !['BYN','USD'].includes(terms.currency) || !/^\d{4}-\d{2}-\d{2}$/.test(terms.date))throw Error('Invalid promise terms');
    }
    const versioned=kind==='promise' && Object.hasOwn(data,'version');
    if(versioned && !validId(data.version))throw Error('Invalid promise version');
    if(!Object.hasOwn(tokenFields,kind)||!exactFields(data,versioned?[...tokenFields[kind],'version']:tokenFields[kind])||data.kind!==kind||
      !validId(data.sid)||!Number.isSafeInteger(data.until)||data.until<=Date.now()||
      (kind!=='session'&&kind!=='archive'&&!validId(data.key))||(kind==='draft'&&!validId(data.draftId)))throw Error('Invalid token');
  }
  function sign(kind,payload){return createHmac('sha256',secret).update(kind+'.'+payload).digest('base64url')}
  return {
    seal(data){valid(data,data.kind);const payload=Buffer.from(JSON.stringify(data)).toString('base64url');return payload+'.'+sign(data.kind,payload)},
    open(token,kind){
      if(typeof token!=='string'||token.length>1500||!Object.hasOwn(tokenFields,kind))throw Error('Invalid token');
      const parts=/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
      if(!parts||!timingSafeEqual(Buffer.from(sign(kind,parts[1])),Buffer.from(parts[2])))throw Error('Invalid signature');
      const data=JSON.parse(Buffer.from(parts[1],'base64url'));valid(data,kind);return data;
    }
  };
}
export async function boundedJson(response,maxBytes){
  const reader=response.body?.getReader();
  if(!reader)throw Error('Empty response');
  const chunks=[];let size=0;
  try{
    if(!response.ok||Number(response.headers.get('content-length'))>maxBytes)throw Error('Invalid upstream response');
    for(;;){
      const {value,done}=await reader.read();if(done)break;
      size+=value.byteLength;
      if(size>maxBytes)throw Error('Response too large');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));
  } catch(error){await reader.cancel().catch(()=>{});throw error}
  finally{reader.releaseLock()}
}
