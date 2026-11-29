import {handler} from '../core.mjs'
import {postgresStore} from '../postgres.mjs'
let handle
export default {
  async fetch(request){
    handle??=handler({store:postgresStore(process.env.BANK_DATABASE_URL),
      serviceKey:process.env.BANK_SERVICE_KEY,approvalKey:process.env.BANK_APPROVAL_KEY})
    return handle(request)
  }
}
