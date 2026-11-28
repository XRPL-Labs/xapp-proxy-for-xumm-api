// Run: npm test (Node >= 22). The XUMM platform API is replaced by a local fake, nothing leaves the machine.
const test = require('node:test')
const assert = require('node:assert/strict')

const MERGE = '11111111-2222-4333-8444-555555555555'     // an xApp that may create AccountDelete
const WORTH = '66666666-7777-4888-9999-000000000000'     // an xApp with the default (SignIn only)
const key = k => 'XAPP_' + k.replace(/-/g, '_')
process.env.XAPP_SECRET = 'test-secret-not-a-real-one'
process.env[key(MERGE)] = 'secret-a'
process.env[key(WORTH)] = 'secret-b'
process.env['XAPP_TYPES_' + MERGE.replace(/-/g, '_')] = 'SignIn,AccountDelete'
process.env.CORS_ORIGINS = 'https://example.test'

const jwt = require('jsonwebtoken')
const axios = require('axios').default || require('axios')
const { app, sessions } = require('../index')
const request = require('supertest')(app)

const A = 'rPEPPER7kfTD9w2To4CQk6UCfuHM9c6GDY'     // account the user signs in with
const B = 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn'     // second account of the same user
const VICTIM = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh' // an account of somebody else
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

// ---- fake platform
const platform = { payloads: new Map(), created: [], next: 100 }
axios.get = async (url, config) => {
  let m
  if ((m = /^\/xapp\/ott\/([0-9a-f-]+)/i.exec(url))) return { data: { account: VICTIM, nodetype: 'MAINNET', user_token: { user_token: 'push-token-of-the-user' } } }
  if ((m = /^\/payload\/(.+)$/.exec(url)) && platform.payloads.has(m[1])) return { data: platform.payloads.get(m[1]) }
  if (url === '/curated-assets') return { data: { currencies: [] } }
  if (/^\/rates\//.test(url)) return { data: { USD: 1 } }
  throw new Error('Request failed with status code 404')
}
axios.post = async (url, body, config) => {
  if (url !== '/payload') throw new Error('unexpected call in test: ' + url)
  const id = uuid(platform.next++)
  platform.created.push({ id, body, app: config.headers['X-API-Key'] })
  platform.payloads.set(id, { meta: { resolved: false, signed: false }, application: { uuidv4: config.headers['X-API-Key'], issued_user_token: 'push-token-of-the-user' }, payload: { tx_type: body.txjson.TransactionType, request_json: body.txjson }, response: { account: null } })
  return { data: { uuid: id, next: { always: 'https://xumm.app/sign/' + id } } }
}
const sign = (id, account) => { const p = platform.payloads.get(id); p.meta = { resolved: true, signed: true }; p.response = { account } }

const open = async (apiKey, n) => {
  const res = await request.get('/xapp/ott/' + uuid(n)).set('x-api-key', apiKey)
  assert.equal(res.status, 200)
  return { Authorization: res.body.token }
}
const signIn = async (auth, account) => {
  const created = await request.post('/payload').set(auth).send({ user_token: 'whatever-the-front-end-sends', txjson: { TransactionType: 'SignIn' } })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  if (account) sign(created.body.uuid, account)
  const read = await request.get('/payload/' + created.body.uuid).set(auth)
  assert.equal(read.status, 200)
  return read.body
}

test('one time token gives a session token; the answer is not logged or changed', async () => {
  const res = await request.get('/xapp/ott/' + uuid(1)).set('x-api-key', MERGE)
  assert.equal(res.status, 200)
  const claims = jwt.verify(res.body.token, process.env.XAPP_SECRET)
  assert.equal(claims.app, MERGE)
  assert.equal(claims.ott, uuid(1))
  assert.ok(claims.exp - claims.iat <= 4 * 3600)
  assert.equal((await request.get('/xapp/ott/' + uuid(1)).set('x-api-key', uuid(999))).status, 403)
})

test('SignIn: only txjson goes to the platform (user_token, return_url, custom_meta are dropped)', async () => {
  const auth = await open(MERGE, 2)
  platform.created.length = 0
  const res = await request.post('/payload').set(auth).send({ user_token: 'push-token-of-somebody-else', txjson: { TransactionType: 'SignIn', Account: VICTIM }, options: { submit: false, return_url: { web: 'https://evil.test' } }, custom_meta: { instruction: 'x' } })
  assert.equal(res.status, 200)
  assert.deepEqual(platform.created[0].body, { txjson: { TransactionType: 'SignIn' }, options: { submit: false } })
})

test('a transaction before any sign in is refused, also for the account the xApp was opened with', async () => {
  const auth = await open(MERGE, 3)
  platform.created.length = 0
  for (const account of [VICTIM, A]) {
    const res = await request.post('/payload').set(auth).send({ txjson: { TransactionType: 'AccountDelete', Account: account, Destination: B, Fee: '200000' } })
    assert.equal(res.status, 400)
  }
  const noAccount = await request.post('/payload').set(auth).send({ txjson: { TransactionType: 'AccountDelete', Destination: B } })
  assert.equal(noAccount.status, 400)
  assert.equal(platform.created.length, 0)
})

test('after a signed SignIn the transaction for THAT account passes, for another account not', async () => {
  const auth = await open(MERGE, 4)
  const first = await signIn(auth, A)
  assert.equal(first.response.account, A)
  assert.equal(JSON.stringify(first).includes('push-token-of-the-user'), false)
  await signIn(auth, B)
  platform.created.length = 0
  const ok = await request.post('/payload').set(auth).send({ user_token: 'x', txjson: { TransactionType: 'AccountDelete', Account: A, Destination: B, Fee: '200000' } })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.deepEqual(platform.created[0].body, { txjson: { TransactionType: 'AccountDelete', Account: A, Destination: B, Fee: '200000' } })
  const other = await request.post('/payload').set(auth).send({ txjson: { TransactionType: 'AccountDelete', Account: VICTIM, Destination: A, Fee: '200000' } })
  assert.equal(other.status, 400)
  assert.equal(platform.created.length, 1)
})

test('a SignIn that was not signed does not count', async () => {
  const auth = await open(MERGE, 5)
  await signIn(auth, null)
  const res = await request.post('/payload').set(auth).send({ txjson: { TransactionType: 'AccountDelete', Account: A, Destination: B } })
  assert.equal(res.status, 400)
})

test('a sign in of one session does not count in another session', async () => {
  const one = await open(MERGE, 6)
  await signIn(one, A)
  const two = await open(MERGE, 7)
  const res = await request.post('/payload').set(two).send({ txjson: { TransactionType: 'AccountDelete', Account: A, Destination: B } })
  assert.equal(res.status, 400)
})

test('only the transaction types of the xApp', async () => {
  const merge = await open(MERGE, 8)
  await signIn(merge, A)
  assert.equal((await request.post('/payload').set(merge).send({ txjson: { TransactionType: 'SetRegularKey', Account: A, RegularKey: B } })).status, 400)
  assert.equal((await request.post('/payload').set(merge).send({ txjson: { TransactionType: 'Payment', Account: A, Destination: B, Amount: '1' } })).status, 400)
  const worth = await open(WORTH, 9)
  await signIn(worth, A)
  assert.equal((await request.post('/payload').set(worth).send({ txjson: { TransactionType: 'AccountDelete', Account: A, Destination: B } })).status, 400)
})

test('a session reads only its own sign requests', async () => {
  const one = await open(MERGE, 10)
  const created = await request.post('/payload').set(one).send({ txjson: { TransactionType: 'SignIn' } })
  const two = await open(MERGE, 11)
  assert.equal((await request.get('/payload/' + created.body.uuid).set(two)).status, 403)
  assert.equal((await request.get('/payload/' + created.body.uuid).set(one)).status, 200)
  assert.equal((await request.get('/payload/not-a-uuid').set(one)).status, 400)
  // reading somebody else's signed SignIn must not add an account either
  sign(created.body.uuid, A)
  await request.get('/payload/' + created.body.uuid).set(two)
  assert.equal((await request.post('/payload').set(two).send({ txjson: { TransactionType: 'AccountDelete', Account: A, Destination: B } })).status, 400)
})

test('session tokens: missing, foreign, without expiry or without the one time token are refused', async () => {
  assert.equal((await request.post('/payload').send({ txjson: { TransactionType: 'SignIn' } })).status, 403)
  const foreign = jwt.sign({ app: MERGE, ott: uuid(20) }, 'another-secret', { expiresIn: '1h' })
  assert.equal((await request.post('/payload').set({ Authorization: foreign }).send({ txjson: { TransactionType: 'SignIn' } })).status, 403)
  const noExpiry = jwt.sign({ app: MERGE, ott: uuid(20) }, process.env.XAPP_SECRET)
  assert.equal((await request.post('/payload').set({ Authorization: noExpiry }).send({ txjson: { TransactionType: 'SignIn' } })).status, 403)
  const otherService = jwt.sign({ app: MERGE, account: A, access: 'full' }, process.env.XAPP_SECRET, { expiresIn: '1h' })
  assert.equal((await request.post('/payload').set({ Authorization: otherService }).send({ txjson: { TransactionType: 'SignIn' } })).status, 403)
  const bearer = jwt.sign({ app: MERGE, ott: uuid(21) }, process.env.XAPP_SECRET, { expiresIn: '1h' })
  assert.equal((await request.post('/payload').set({ Authorization: 'Bearer ' + bearer }).send({ txjson: { TransactionType: 'SignIn' } })).status, 200)
})

test('read-only endpoints and bad input', async () => {
  const auth = await open(WORTH, 30)
  assert.equal((await request.get('/curated-assets').set(auth)).status, 200)
  assert.equal((await request.get('/rates/USD').set(auth)).status, 200)
  assert.equal((await request.get('/rates/..%2Fpayload').set(auth)).status, 400)
  assert.equal((await request.get('/status')).status, 200)
  assert.equal((await request.post('/payload').set(auth).set('Content-Type', 'application/json').send('{not json')).status, 400)
  assert.ok(sessions.size > 0)
})
