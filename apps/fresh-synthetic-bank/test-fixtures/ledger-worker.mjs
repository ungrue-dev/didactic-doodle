import {parentPort,workerData} from 'node:worker_threads'
import {handler} from '../core.mjs'
import {sqliteStore} from '../sqlite-store.mjs'

const store=sqliteStore(workerData.filename)
parentPort.on('message',async ({url,init,now,port})=>{
  try {
    const handle=handler({...workerData,store,clock:()=>now,seed:()=>workerData.seedValue})
    const response=await handle(new Request(url,init))
    port.postMessage([response.status,await response.json()])
  } finally { port.close() }
})
parentPort.postMessage('ready')
