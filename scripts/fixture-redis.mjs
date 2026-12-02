import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
export function fixtureRedis(){
 const cache=new Map(),keys=new Set();
 const url='https://fixture-redis.invalid';
 const env={UPSTASH_REDIS_REST_URL:url,UPSTASH_REDIS_REST_TOKEN:'fixture'};
 const command=async args=>JSON.parse((await exec('redis-cli',['-h','127.0.0.1','-p',process.env.TEST_REDIS_PORT,'--json',...args.map(String)])).stdout);
 async function request(options){
   const args=JSON.parse(options.body),key=args[0]==='EVAL'?args[3]:args[1];
   const isHistory=/^[^:{]+:history:v2:/u.test(key);
   keys.add(key);
   if(process.env.TEST_REDIS_PORT){
     const result=await command(args);
     if(args[0]==='EVAL' && result===1 && !isHistory){
       const ttl=await command(['TTL',key]);
       if(ttl<=0 || ttl>120)throw Error('Missing TTL');
     }
     if(isHistory && args[0]==='EVAL' && result===1 && await command(['TTL',key])!==-1)throw Error('Archive must persist');
     return Response.json({result});
   }
   if(key.includes(':voice:') && args[0]==='EVAL'){
     const n=(cache.get(key)||0)+1;cache.set(key,n);return Response.json({result:n});
   }
   if(isHistory){
     const hash=cache.get(key)||new Map();
     if(args[0]==='HGET')return Response.json({result:hash.get(args[2])??null});
     if(args[0]==='HEXISTS')return Response.json({result:Number(hash.has(args[2]))});
     if(args[0]==='HSET'){
       for(let i=2;i<args.length;i+=2)hash.set(args[i],args[i+1]);cache.set(key,hash);return Response.json({result:1});
     }
     const index=JSON.parse(hash.get('index')||'[]'),reservation=args[4],id=args[5];
     if(args[1].includes('table.insert(turns')){
       if(!hash.has(id) && !cache.has(reservation))return Response.json({result:-1});
       const turns=JSON.parse(hash.get(id)||'[]'),turn=JSON.parse(args[6]);
       const last=turns.at(-1)?.id===turn.id?turns.at(-2):turns.at(-1);
       if(args[9] && (last?.id!==args[9] || !last?.payerDirectoryAvailable || last.promiseBinding!==args[10]))return Response.json({result:-3});
       const position=turns.findIndex(x=>x.id===turn.id);
       if(position>=0){
         const previous=turns[position];
         if(previous.user!==turn.user)return Response.json({result:-2});
         const proof=previous.retryProof,draft=turn.draftReplay;
         const recovered=previous.source==='system' && proof && turn.source!=='system' && draft?.ids?.length &&
           proof.requestProof===draft.requestProof && proof.binding===draft.binding;
         if(!turn.pending && (previous.pending || recovered)){turns[position]=turn;hash.set(id,JSON.stringify(turns))}
         else if(!turn.pending && turn.workspaceReview && previous.workspaceReview?.id!==turn.workspaceReview.id)return Response.json({result:0});
         return Response.json({result:args[12]==='snapshot'?hash.get(id):1});
       }
       if(args[11] && (args[11]==='expired' || !last || last.pending || last.id!==args[11] || last.transferContext?.binding!==args[10]))return Response.json({result:-4});
       if(turns.length>=100)return Response.json({result:0});
       turns.push(turn);hash.set(id,JSON.stringify(turns));
       const old=index.findIndex(x=>x.id===id);
       const chat=old>=0?index.splice(old,1)[0]:{id};
       if(turns.length===1)chat.title=args[7];chat.updatedAt=args[8];index.unshift(chat);
       cache.delete(reservation);
     }else {
       const offset=Number(args[6]), size=Number(args[7]);
       const visible=index.filter(row=>(hash.get(row.id)||'').length>2);
       const page=visible.slice(offset,offset+size),meta=index.find(row=>row.id===id);
       return Response.json({result:[JSON.stringify(page),size && offset+size<visible.length?offset+size:-1,
         meta?JSON.stringify(meta):cache.get(reservation)||'',hash.get(id)||(cache.has(reservation)?'[]':'')]});
     }
     hash.set('index',JSON.stringify(index));cache.set(key,hash);
     return Response.json({result:args[12]==='snapshot'?hash.get(id):1});
   }
   if(args[0]==='SET' && args[3]==='EX' && args[5]==='NX'){
     if(cache.has(key))return Response.json({result:null});
     cache.set(key,args[2]);return Response.json({result:'OK'});
   }
   if(args[0]==='GET')return Response.json({result:cache.get(key)??null});
   if(args[0]!=='EVAL' || (cache.get(key)||'')!==args[4])return Response.json({result:0});
   cache.set(key,args[5]);return Response.json({result:1});
 }
 async function expire(){
   if(process.env.TEST_REDIS_PORT && keys.size)await command(['DEL',...keys]);
   cache.clear();
 }
 async function elapse(){
   const pending=[...keys].filter(key=>key.startsWith('vadarod:chat-memory:'));
   if(!process.env.TEST_REDIS_PORT){for(const key of pending)cache.delete(key);return}
   await Promise.all(pending.map(key=>command(['EXPIRE',key,1])));
   await new Promise(done=>setTimeout(done,1200));
 }
 return {env,url,request,expire,elapse};
}
