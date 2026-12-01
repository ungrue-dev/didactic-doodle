import {boundedJson,codec} from '../guards.js';
import {chatHistory,threadId} from '../chat-history.js';
import {sessionStore} from '../sessions.js';

export function makeActivity(env=process.env, request=fetch) {
  return async (req,res) => {
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Content-Type','application/json; charset=utf-8');
    const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data))};
    const query=new URL(req.url,'http://localhost').searchParams;
    const view=query.get('view');
    if(req.method!=='GET'||!['transactions','receipts','pending','draft'].includes(view)) return send(400,{error:'Неизвестный запрос.'});
    const draftId=query.get('id');
    if(view==='draft' && !threadId(draftId))return send(400,{error:'Неверный номер черновика.'});
    const cookies=(req.headers.cookie||'').split(';').map(part=>part.trim());
    const cookie=cookies.find(part=>part.startsWith('vsession='));
    if(!cookie) return view==='draft' ? send(401,{error:'Откройте черновик в своей банковской сессии.'}) : send(200,{[view]:[]});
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
      const fetchBank=path=>request(new URL('/v1/'+path,base),{headers,redirect:'error',signal:AbortSignal.timeout(8000)});
      const read=async path=>boundedJson(await fetchBank(path),512000);
      if(view==='draft'){
        const response=await fetchBank('drafts/'+draftId);
        if(response.status===404){await response.body?.cancel();return send(404,{error:'Черновик недоступен в этой сессии.'})}
        const draft=await boundedJson(response,64000);
        const now=Date.now();
        const until=Math.min(draft.expiresAt??now+300000,now+300000);
        if(draft.id!==draftId || draft.status!=='pending' || !Number.isSafeInteger(until) || until<=now){
          return send(409,{error:'Черновик уже закрыт или истёк. Обновите список переводов.'});
        }
        const [{accounts},{payees}]=await Promise.all([read('accounts'),read('payees')]);
        const account=accounts.find(a=>a.id===draft.accountId && a.currency===draft.currency && a.status==='open');
        const payee=payees.find(p=>p.id===draft.payeeId);
        if(!account || !payee)return send(409,{error:'Банк не подтвердил реквизиты этого черновика.'});
        const ticket=codec(env.SESSION_SECRET).seal({sid,kind:'draft',key:draftId,draftId,until});
        return send(200,{draft:{...draft,accountName:account.name,payeeName:payee.name},ticket});
      }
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
