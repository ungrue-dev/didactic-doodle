import pg from 'pg'
export function postgresStore(connectionString) {
  if(!connectionString) throw Error('BANK_DATABASE_URL is required')
  const url=new URL(connectionString)
  const localTest=process.env.NODE_ENV==='test' && !process.env.VERCEL &&
    connectionString===process.env.BANK_TEST_LOOPBACK_URL && url.hostname==='127.0.0.1'
  if(!['postgres:','postgresql:'].includes(url.protocol) || !url.hostname ||
    !url.username || !url.password || url.pathname.length<2 ||
    [...url.searchParams.keys()].some(key=>key!=='sslmode') ||
    (!localTest && (url.searchParams.getAll('sslmode').length!==1 || url.searchParams.get('sslmode')!=='verify-full')))
    throw Error('Use a PostgreSQL credential URL with sslmode=verify-full')
  const pool=new pg.Pool({host:url.hostname,port:Number(url.port||5432),user:decodeURIComponent(url.username),
    password:decodeURIComponent(url.password),database:decodeURIComponent(url.pathname.slice(1)),
    ssl:localTest?false:{rejectUnauthorized:true,servername:url.hostname},max:2,connectionTimeoutMillis:3000,idleTimeoutMillis:10000,allowExitOnIdle:true})
  pool.on('error',()=>console.error('Idle bank database connection closed'))
  async function transact(fn){
    const client=await pool.connect()
    let discard=false
    try{
      await client.query("BEGIN; SET LOCAL statement_timeout='2s'; SET LOCAL lock_timeout='750ms'")
      const result=await fn(client)
      await client.query('COMMIT')
      return result
    }catch(error){
      try{await client.query('ROLLBACK')}catch{discard=true}
      throw error
    }finally{client.release(discard)}
  }
  return {
    close:()=>pool.end(),
    create(id,token,proposal,now,state){
      return transact(async client=>{
        await client.query('DELETE FROM vadarod_private.vadarod_demo_sessions WHERE expires <= $1',[now])
        await client.query('INSERT INTO vadarod_private.vadarod_demo_sessions(id,token,proposal,expires,state) VALUES($1,$2,$3,$4,$5)',[id,token,proposal,now+86400000,state])
      })
    },
    access(token,now,write,apply){
      return transact(async client=>{
        const query='SELECT id,proposal,expires,state FROM vadarod_private.vadarod_demo_sessions WHERE (token=$1 OR proposal=$1) AND expires>$2'
        const {rows:[row]}=await client.query(write?query+' FOR UPDATE':query,[token,now])
        if(row){
          row.getDocumentFile=id=>{
            const encoded=row.state.documentFiles?.[id]
            return encoded?Buffer.from(encoded,'base64'):undefined
          }
          if(write)row.putDocumentFile=(id,bytes)=>{
            row.state.documentFiles??={}
            row.state.documentFiles[id]=bytes.toString('base64')
          }
        }
        const result=apply(row)
        if(write)await client.query('UPDATE vadarod_private.vadarod_demo_sessions SET state=$1 WHERE id=$2',[row.state,row.id])
        return result
      })
    }
  }
}
