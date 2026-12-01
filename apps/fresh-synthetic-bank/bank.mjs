import http from 'node:http'
import {sqliteStore} from './sqlite-store.mjs'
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
  const store=sqliteStore(filename)
  const server=httpServer(handler({...options,store}))
  server.on('close',()=>store.close())
  return server
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  bank({filename:process.env.BANK_DB||'demo.sqlite',serviceKey:process.env.BANK_SERVICE_KEY,approvalKey:process.env.BANK_APPROVAL_KEY})
    .listen(Number(process.env.PORT||3000),process.env.HOST||'127.0.0.1')
}
