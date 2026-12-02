import {bankRuntime} from '../bank-runtime.mjs'

let handle
export default {
  async fetch(request) {
    try { handle ??= bankRuntime(process.env) }
    catch {
      return Response.json({error:'bank_configuration_unavailable'}, {status:503,headers:{'Cache-Control':'no-store'}})
    }
    return handle(request)
  },
}
