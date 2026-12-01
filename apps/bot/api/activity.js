import {boundedJson,codec} from '../guards.js';
import {chatHistory} from '../chat-history.js';
import {sessionStore} from '../sessions.js';

export function makeActivity(env=process.env, request=fetch) {
  return async (req,res) => {
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Content-Type','application/json; charset=utf-8');
    const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data))};
    const view=new URL(req.url,'http://localhost').searchParams.get('view');
    if(req.method!=='GET'||!['transactions','receipts','pending'].includes(view)) return send(400,{error:'Неизвестный запрос.'});
    const cookies=(req.headers.cookie||'').split(';').map(part=>part.trim());
    const cookie=cookies.find(part=>part.startsWith('vsession='));
    if(!cookie) return send(200,{[view]:[]});
    let sid;
    try { sid=codec(env.SESSION_SECRET).open(cookie.slice(9),'session').sid }
    catch { return send(401,{error:'Срок сессии истёк.'}) }
    try {
      const session=await (await sessionStore(env)).get(sid);
      if(!session) return send(401,{error:'Срок сессии истёк.'});
      const base=new URL(env.BANK_URL);
      const hosted=['preview','production'].includes(env.VERCEL_ENV);
      if(base.protocol!=='https:' && (hosted || base.protocol!=='http:' || base.hostname!=='127.0.0.1')) throw Error();
      const headers={Authorization:'Bearer '+session.sessionToken};
      if(hosted) {
        const identity=req.headers['x-vercel-oidc-token'];
        if(typeof identity!=='string'||!identity) throw Error();
        headers['x-vercel-trusted-oidc-idp-token']=identity;
      }
      const read=async path=>boundedJson(await request(new URL('/v1/'+path,base),{headers,redirect:'error',signal:AbortSignal.timeout(8000)}),512000);
      if(view==='pending'){
        const data=await read('pending-drafts');
        if(!Array.isArray(data.pending))throw Error();
        const ownedChats=new Set();
        const archive=cookies.find(part=>part.startsWith('varchive='));
        if(archive && data.pending.some(row=>row.chatId)){
          try{
            const {sid:owner}=codec(env.SESSION_SECRET).open(archive.slice(9),'archive');
            const {chats}=await chatHistory(env,request,owner).list(0,100);
            for(const chat of chats)ownedChats.add(chat.id);
          }catch{ /* The bank list remains available when chat links cannot be verified. */ }
        }
        const pending=data.pending.map(({id,payeeName,amountMinor,currency,accountName,at,chatId})=>
          ({id,payeeName,amountMinor,currency,accountName,at,...(ownedChats.has(chatId)?{chatId}:{})}));
        return send(200,{pending,refreshAfterMs:data.refreshAfterMs});
      }
      const data=await read(view);
      if(view==='transactions'){
        const {payees}=await read('payees');
        const names=new Map(payees.map(p=>[p.id,p.name]));
        for(const tx of data.transactions) tx.payeeName=names.get(tx.payeeId);
      }
      return send(200,{[view]:data[view]});
    } catch {return send(503,{error:'Не удалось загрузить данные. Попробуйте ещё раз.'})}
  };
}
export default makeActivity();
