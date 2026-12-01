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
   keys.add(key);
   if(process.env.TEST_REDIS_PORT){
     const result=await command(args);
     if(args[0]==='EVAL' && result===1 && !key.startsWith('vadarod:history:')){
       const ttl=await command(['TTL',key]);
       if(ttl<=0 || ttl>120)throw Error('Missing TTL');
     }
     if(key.startsWith('vadarod:history:') && args[0]==='EVAL' && result===1 && await command(['TTL',key])!==-1)throw Error('Archive must persist');
     return Response.json({result});
   }
   if(key.startsWith('vadarod:history:')){
     const hash=cache.get(key)||new Map();
     if(args[0]==='HGET')return Response.json({result:hash.get(args[2])??null});
     if(args[0]==='HEXISTS')return Response.json({result:Number(hash.has(args[2]))});
     const index=JSON.parse(hash.get('index')||'[]'),id=args[4];
     if(args[1].includes('local meta=cjson.decode(ARGV[1])')){
       const chat=JSON.parse(id);index.unshift(chat);hash.set(chat.id,'[]');
     }else if(args[1].includes('table.insert(turns')){
       if(!hash.has(id))return Response.json({result:0});
       const turns=JSON.parse(hash.get(id)),turn=JSON.parse(args[5]);
       const previous=turns.find(x=>x.id===turn.id);
       if(previous && turn.workspaceReview && previous.workspaceReview?.id!==turn.workspaceReview.id)return Response.json({result:0});
       if(!previous){
         if(turns.length>=100)return Response.json({result:0});
         turns.push(turn);hash.set(id,JSON.stringify(turns));
         const chat=index.splice(index.findIndex(x=>x.id===id),1)[0];
         if(turns.length===1)chat.title=args[6];chat.updatedAt=args[7];index.unshift(chat);
       }
      }else {
       const offset=Number(args[5]), size=Number(args[6]), page=index.slice(offset,offset+size);
       const meta=index.find(row=>row.id===id);
       return Response.json({result:[JSON.stringify(page),offset+size<index.length?offset+size:-1,meta?JSON.stringify(meta):'',hash.get(id)||'']});
     }
     hash.set('index',JSON.stringify(index));cache.set(key,hash);
     return Response.json({result:1});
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
