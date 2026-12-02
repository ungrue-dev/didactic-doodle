import {get,put} from '@vercel/blob'
import {handler} from './core.mjs'
import {blobSqliteStore} from './blob-sqlite.mjs'

const sqliteSnapshot = /^synthetic-bank\/v1\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.sqlite$/

function sharedPreviewPath(path) {
  if (!sqliteSnapshot.test(path)) throw Error('Unexpected SQLite snapshot path')
  return 'protected-preview/v1/' + path
}

export function bankRuntime(env, blobs={get,put}) {
  // The bank is an independent Vercel project with its own deployment root.
  const contour=env.VERCEL_GIT_COMMIT_REF==='preview/protected-contour' || env.CONTOUR_ENABLED==='true'
  if(!contour)return handler({store:blobSqliteStore(blobs),serviceKey:env.BANK_SERVICE_KEY,approvalKey:env.BANK_APPROVAL_KEY})

  const dedicatedToken=env.CONTOUR_BLOB_READ_WRITE_TOKEN
  const token=dedicatedToken ?? env.BLOB_READ_WRITE_TOKEN
  // The Blob SDK uses segment four of a read/write token as its store locator.
  const storeId=value=>/^vercel_blob_rw_([A-Za-z0-9]+)_[!-~]+$/.exec(value ?? '')?.[1]?.toLowerCase()
  const target=storeId(token)
  const ambiguousDedicatedStore=dedicatedToken!==undefined && (target===storeId(env.BLOB_READ_WRITE_TOKEN) ||
    target===env.BLOB_STORE_ID?.replace(/^store_/, '').toLowerCase())
  if(env.VERCEL_ENV!=='preview' || !target || ambiguousDedicatedStore ||
     env.VERCEL_BLOB_API_URL || env.NEXT_PUBLIC_VERCEL_BLOB_API_URL)
    throw Error('Invalid isolated Preview storage configuration')
  const sharedKeys=[env.BANK_SERVICE_KEY,env.BANK_APPROVAL_KEY].filter(Boolean)
  const serviceKey=env.CONTOUR_BANK_SERVICE_KEY, approvalKey=env.CONTOUR_BANK_APPROVAL_KEY
  if(sharedKeys.includes(serviceKey) || sharedKeys.includes(approvalKey))throw Error('Bank keys must be isolated')
  // A dedicated bucket keeps its original layout. Shared-store reads, creates and
  // ETag-conditional updates all address the same Preview-only object.
  const pathname=dedicatedToken===undefined ? sharedPreviewPath : path=>path
  const store=blobSqliteStore({
    get:(path,options)=>blobs.get(pathname(path),{...options,token}),
    put:(path,bytes,options)=>blobs.put(pathname(path),bytes,{...options,token}),
  })
  return handler({store,serviceKey,approvalKey})
}
