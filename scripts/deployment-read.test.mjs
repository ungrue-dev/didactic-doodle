import assert from 'node:assert/strict'
import {test} from 'node:test'

const app = process.env.DEMO_APP_ORIGIN
const bank = process.env.DEMO_BANK_ORIGIN
assert.ok(app && bank, 'Set DEMO_APP_ORIGIN and DEMO_BANK_ORIGIN to the two deployment URLs.')

function check(title, origin, path, status, verify, options = {}) {
  test(title, async () => {
    const response = await fetch(new URL(path, origin), {
      ...options, redirect:'error', signal:AbortSignal.timeout(20000),
    })
    assert.equal(response.status, status)
    if (path.startsWith('/api/') || origin === bank) {
      assert.match(response.headers.get('cache-control') || '', /no-store/i)
    }
    await verify(response)
  })
}

check('The dashboard opens directly and disallows embedding on its main URL', app, '/', 200, async response => {
  assert.match(await response.text(), /<title>VADAROD/)
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/)
})
check('The embedded dashboard allows its own origin', app, '/embed', 200, async response => {
  assert.match(await response.text(), /<title>VADAROD/)
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'self'/)
})
check('The dashboard JavaScript loads', app, '/app.js', 200, async response => {
  assert.match(response.headers.get('content-type'), /javascript/i)
  assert.ok((await response.text()).length > 0)
})
async function expectError(response) {
  assert.equal(typeof (await response.json()).error, 'string')
}
check('The chat route declines a GET', app, '/api/chat', 403, expectError)
check('The chat route declines a browser POST without an origin', app, '/api/chat', 403, expectError, {
  method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action:'getOverview'}),
})
check('An unsupported activity view returns a client error', app, '/api/activity?view=absent', 400, expectError)
check('A fresh browser has an empty list of pending transfers', app, '/api/activity?view=pending', 200, async response => {
  assert.deepEqual((await response.json()).pending, [])
})
check('The bank requires a session to return account data', bank, '/v1/accounts', 401, expectError)
