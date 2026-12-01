import pg from 'pg';

export function postgresSessions(env){
  const url=new URL(env.SESSION_DATABASE_URL);
  const local=env.NODE_ENV==='test' && !env.VERCEL && url.hostname==='127.0.0.1' &&
    env.SESSION_TEST_LOOPBACK_URL===env.SESSION_DATABASE_URL && !url.search;
  if(!['postgres:','postgresql:'].includes(url.protocol)||!url.username||!url.password||
    !url.hostname||url.pathname.length<2||url.hash||(!local&&url.search!=='?sslmode=verify-full'))
    throw Error('Session database requires sslmode=verify-full');
  const pool=new pg.Pool({host:url.hostname,port:Number(url.port||5432),database:decodeURIComponent(url.pathname.slice(1)),
    user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),
    ssl:local?false:{rejectUnauthorized:true,servername:url.hostname},max:2,allowExitOnIdle:true,
    connectionTimeoutMillis:2000,idleTimeoutMillis:5000,statement_timeout:2000,lock_timeout:750,
    idle_in_transaction_session_timeout:3000,query_timeout:3000});
  pool.on('error',()=>console.error('Session database connection closed'));
  return {
    async reserve(id){
      const c=await pool.connect();
      let discard=false;
      try{
        await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await c.query('SELECT pg_advisory_xact_lock(1447314258,1)');
        await c.query('DELETE FROM vadarod_chat.sessions WHERE expires<=now()');
        const result=await c.query(`INSERT INTO vadarod_chat.sessions(id)
          SELECT $1::uuid FROM vadarod_chat.sessions
          HAVING count(*)<128 AND count(*) FILTER (WHERE created>now()-interval '1 minute')<12
              AND count(*) FILTER (WHERE data IS NULL)<4`,[id]);
        if(!result.rowCount)throw Error('Session admission limit');
        await c.query('COMMIT');
      }catch(error){
        try{await c.query('ROLLBACK')}catch{discard=true}
        throw error;
      }finally{c.release(discard)}
    },
    async put(id,data){
      const row=await pool.query(`UPDATE vadarod_chat.sessions SET data=$2,expires=created+interval '24 hours'
        WHERE id=$1 AND data IS NULL AND expires>now()`,[id,data]);
      if(!row.rowCount)throw Error('Session reservation expired');
    },
    async remember(id,data,revision){
      const r=await pool.query("UPDATE vadarod_chat.sessions SET data=$2 WHERE id=$1 AND expires>now() AND COALESCE(data->>'revision','')=$3 AND data IS NOT NULL",[id,data,revision]);
      if(!r.rowCount)throw Error('Session expired');
    },
    async get(id){
      const result=await pool.query('SELECT data FROM vadarod_chat.sessions WHERE id=$1 AND expires>now() AND data IS NOT NULL',[id]);
      return result.rows[0]?.data;
    },
    close:()=>pool.end()
  };
}
