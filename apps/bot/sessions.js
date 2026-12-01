import {namespace,redisCredentials} from './redis-config.js';
import {boundedJson} from './guards.js';
import {DatabaseSync} from 'node:sqlite';

// The browser holds an opaque signed id. Bank bearers stay in this private store.
const stores = new WeakMap();
export function sessionStore(env) {
  if (!stores.has(env)) stores.set(env, openStore(env).catch(error => { stores.delete(env); throw error }));
  return stores.get(env);
}
async function openStore(env) {

  if (env.SESSION_DATABASE_URL) {
    const {postgresSessions}=await import('./postgres-sessions.js');
    return postgresSessions(env);
  }
  const [redisUrl, token] = redisCredentials(env);
  if (env.SESSION_REDIS_URL || (env.VERCEL && redisUrl)) {
    const url = new URL(redisUrl);
    if (url.protocol !== 'https:' || !token) throw Error('Invalid session store');
    async function command(args) {
      const response = await fetch(url, {method:'POST', redirect:'error', signal:AbortSignal.timeout(3000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}, body:JSON.stringify(args)});
      const data = await boundedJson(response,8192);
      if (data.error) throw Error('Session store unavailable');
      return data.result;
    }
    return {
      async get(id){const data=await command(['GET',namespace(env)+':chat:'+id]);return data && JSON.parse(data)},
      async remember(id,data,revision){
        const script="local s=redis.call('GET',KEYS[1]); if not s or (cjson.decode(s).revision or '')~=ARGV[1] then return 0 end; redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL'); return 1";
        if(await command(['EVAL',script,1,namespace(env)+':chat:'+id,revision,JSON.stringify(data)])!==1)throw Error('Session changed');
      },
      async put(id,data){await command(['SET',namespace(env)+':chat:'+id,JSON.stringify(data),'EX',86400])}
    };
  }
  if (!env.SESSION_DB || env.VERCEL) throw Error('Private session store required');
  const db=new DatabaseSync(env.SESSION_DB);
  db.exec('CREATE TABLE IF NOT EXISTS chat_sessions(id TEXT PRIMARY KEY,data TEXT NOT NULL,expires INTEGER NOT NULL)');
  return {
    get(id){const row=db.prepare('SELECT data FROM chat_sessions WHERE id=? AND expires>?').get(id,Date.now());return row && JSON.parse(row.data)},
    remember(id,data,revision){if(!db.prepare("UPDATE chat_sessions SET data=? WHERE id=? AND expires>? AND COALESCE(json_extract(data,'$.revision'),'')=?").run(JSON.stringify(data),id,Date.now(),revision).changes)throw Error('Session expired')},
    put(id,data){
      db.prepare('DELETE FROM chat_sessions WHERE expires<=?').run(Date.now());
      db.prepare('INSERT INTO chat_sessions VALUES (?,?,?)').run(id,JSON.stringify(data),Date.now()+86400000)
    }
  };
}
