import {get,put} from '@vercel/blob'
import {handler} from './core.mjs'
import {blobSqliteStore} from './blob-sqlite.mjs'

export function bankRuntime(env, blobs={get,put}) {
  // The bank is an independent Vercel project with its own deployment root.
  const contour=env.VERCEL_GIT_COMMIT_REF==='preview/protected-contour' || env.CONTOUR_ENABLED==='true'
  if(!contour)return handler({store:blobSqliteStore(blobs),serviceKey:env.BANK_SERVICE_KEY,approvalKey:env.BANK_APPROVAL_KEY})

  const token=env.CONTOUR_BLOB_READ_WRITE_TOKEN
  // The Blob SDK uses segment four of a read/write token as its store locator.
  const storeId=value=>/^vercel_blob_rw_([A-Za-z0-9]+)_[!-~]+$/.exec(value ?? '')?.[1]?.toLowerCase()
  const dedicatedStore=storeId(token)
  if(env.VERCEL_ENV!=='preview' || !dedicatedStore || dedicatedStore===storeId(env.BLOB_READ_WRITE_TOKEN) ||
     dedicatedStore===env.BLOB_STORE_ID?.replace(/^store_/, '').toLowerCase() ||
     env.VERCEL_BLOB_API_URL || env.NEXT_PUBLIC_VERCEL_BLOB_API_URL)
    throw Error('Invalid isolated Preview storage configuration')
  const sharedKeys=[env.BANK_SERVICE_KEY,env.BANK_APPROVAL_KEY].filter(Boolean)
  const serviceKey=env.CONTOUR_BANK_SERVICE_KEY, approvalKey=env.CONTOUR_BANK_APPROVAL_KEY
  if(sharedKeys.includes(serviceKey) || sharedKeys.includes(approvalKey))throw Error('Bank keys must be isolated')
  const store=blobSqliteStore({
    get:(path,options)=>blobs.get(path,{...options,token}),
    put:(path,bytes,options)=>blobs.put(path,bytes,{...options,token}),
  })
  return handler({store,serviceKey,approvalKey})
}
