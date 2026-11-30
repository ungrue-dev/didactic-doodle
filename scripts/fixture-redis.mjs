import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
export function fixtureRedis(){
 const cache=new Map(),keys=new Set();
 const url='https://fixture-redis.invalid';
 const env={UPSTASH_REDIS_REST_URL:url,UPSTASH_REDIS_REST_TOKEN:'fixture'};
 const command=async args=>JSON.parse((await exec('redis-cli',['-h','127.0.0.1','-p',process.env.TEST_REDIS_PORT,'--json',...args.map(String)])).stdout);
 async function request(options){
   const args=JSON.parse(options.body),key=args[0]==='GET'?args[1]:args[3];
   keys.add(key);
   if(process.env.TEST_REDIS_PORT){
     const result=await command(args);
     if(args[0]==='EVAL' && result===1){
       const ttl=await command(['TTL',key]);
       if(ttl<=0 || ttl>120)throw Error('Missing TTL');
     }
     return Response.json({result});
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
   if(!process.env.TEST_REDIS_PORT)return expire();
   await Promise.all([...keys].map(key=>command(['EXPIRE',key,1])));
   await new Promise(done=>setTimeout(done,1200));
 }
 return {env,url,request,expire,elapse};
}
