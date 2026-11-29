import http from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {handler} from './core.mjs'
export {signature,fixtures} from './core.mjs'
export function httpServer(handle) {
  return http.createServer(async(req,res)=>{
    const response=await handle({url:req.url,method:req.method,headers:new Headers(req.headers),body:req})
    res.writeHead(response.status,Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
}
export function bank({filename,...options}){
  const db=new DatabaseSync(filename)
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, token TEXT UNIQUE, proposal TEXT UNIQUE, expires INTEGER, state TEXT)')
  const store={
    create(id,token,proposal,now,state){
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(id,token,proposal,now+86400000,JSON.stringify(state))
    },
    access(token,now,write,apply){
      db.exec('BEGIN IMMEDIATE')
      try{
        const row=db.prepare('SELECT * FROM sessions WHERE (token=? OR proposal=?) AND expires>?').get(token,token,now)
        if(row)row.state=JSON.parse(row.state)
        const outcome=apply(row)
        if(write)db.prepare('UPDATE sessions SET state=? WHERE id=?').run(JSON.stringify(row.state),row.id)
        db.exec('COMMIT')
        return outcome
      }catch(error){db.exec('ROLLBACK');throw error}
    }
  }
  const server=httpServer(handler({...options,store}))
  server.on('close',()=>db.close())
  return server
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  bank({filename:process.env.BANK_DB||'demo.sqlite',serviceKey:process.env.BANK_SERVICE_KEY,approvalKey:process.env.BANK_APPROVAL_KEY})
    .listen(Number(process.env.PORT||3000),process.env.HOST||'127.0.0.1')
}
