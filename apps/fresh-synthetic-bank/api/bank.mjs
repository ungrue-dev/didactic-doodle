import {handler} from '../core.mjs'
import {blobSqliteStore} from '../blob-sqlite.mjs'

let handle
export default {
  async fetch(request) {
    handle ??= handler({
      store:blobSqliteStore(),
      serviceKey:process.env.BANK_SERVICE_KEY,
      approvalKey:process.env.BANK_APPROVAL_KEY,
    })
    return handle(request)
  },
}
