require('dotenv').config()
const log = require('debug')('xapp-backend')
const { default: axios } = require('axios')
const express = require("express")
const cors = require('cors')
const helmet = require("helmet")
const morganDebug = require('morgan-debug')
const jwt = require('jsonwebtoken')
const crypto = require('crypto')

const PORT = process.env.PORT || 3000
const app = express()

log.log = console.log.bind(console)

app.disable('x-powered-by')
app.use(express.json({ limit: '100kb' }))
app.use(helmet())
app.use(morganDebug('xapp-backend:httplog', 'combined'))

// A body that is not valid JSON is a client error: answer 400, no stack trace in the log
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large' || err instanceof SyntaxError)) {
    return res.status(400).json({ msg: 'Invalid request body', error: true })
  }
  return next(err)
})

const uuidv4 = new RegExp(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/i);

app.use(cors({
  origin: (process.env?.CORS_ORIGINS || '').replace(/ +/g, ',').split(',').filter(o => o !== ''),
  // methods: 'GET, POST, OPTIONS'
}))

/**
 * Available endpoints (proxied)
 *    Setup:
 *      GET
 *        /xapp/ott/:token
 *    JWT:
 *      GET
 *        /curated-assets
 *        /rates/:currency
 *        /payload/:payload_uuid
 *      POST
 *        /payload
 */

axios.defaults.baseURL = 'https://xumm.app/api/v1/platform'
axios.defaults.headers.common['Content-Type'] = 'application/json'
axios.defaults.headers.common['User-Agent'] = 'XUMM xApp Proxy 2.1.0'

/**
 * Sessions
 *
 * This proxy creates sign requests (payloads) with the credentials of the xApp, so a payload shows up in Xaman as a
 * request of that xApp. Without rules any holder of a session token could create ANY transaction for ANY account in
 * the name of the xApp and pass the sign link around. The rules:
 *
 *  - A SignIn can always be created.
 *  - Every other transaction needs txjson.Account, and that account must have SIGNED a SignIn of this same session
 *    (the proxy remembers the signer when the xApp reads the resolved SignIn payload).
 *    The account the xApp was opened with does not count: it can be a read-only account of somebody else.
 *  - Only the transaction types that are allowed for the xApp (XAPP_PAYLOAD_TYPES / XAPP_TYPES_<api key>).
 *  - Only txjson and the options submit / multisign / expire / signers go to the platform. user_token, return_url,
 *    custom_meta and anything else is dropped.
 *  - A session reads only the payloads it created itself, and never gets the push token of a user.
 *
 * Sessions live in the memory of this process (key = the one time token in the session token). Run ONE instance.
 * After a restart a user starts the flow of the xApp again.
 */
const SESSION_TTL_MS = 4 * 60 * 60 * 1000      // same as the lifetime of the session token
const SESSION_MAX = 50000
const SESSION_MAX_PAYLOADS = 50
const sessions = new Map()

const getSession = (claims) => {
  const id = `${claims.app}/${claims.ott}`
  let session = sessions.get(id)
  if (!session || Date.now() - session.created > SESSION_TTL_MS) {
    if (sessions.size >= SESSION_MAX) {
      // drop the oldest ones (a Map keeps insertion order)
      let n = Math.ceil(SESSION_MAX / 10)
      for (const key of sessions.keys()) { sessions.delete(key); if (--n <= 0) break }
    }
    session = { created: Date.now(), accounts: new Set(), payloads: new Set() }
    sessions.set(id, session)
  }
  return session
}

const pruneSessions = setInterval(() => {
  const now = Date.now()
  for (const [id, session] of sessions) {
    if (now - session.created > SESSION_TTL_MS) sessions.delete(id)
  }
}, 10 * 60 * 1000)
pruneSessions.unref()

const rAddress = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/

// Transaction types an xApp may create: XAPP_TYPES_<api key with _> wins over XAPP_PAYLOAD_TYPES. Default: SignIn only.
const allowedTypes = (apiKey) => {
  const perApp = process.env['XAPP_TYPES_' + String(apiKey).replace(/-/g, '_')]
  const list = String(perApp || process.env.XAPP_PAYLOAD_TYPES || 'SignIn').split(/[ ,]+/).filter(t => t !== '')
  return list.includes('SignIn') ? list : ['SignIn', ...list]
}

const sanitizePayloadRequest = (body, claims, session) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid payload request')
  const txjson = body.txjson
  if (!txjson || typeof txjson !== 'object' || Array.isArray(txjson)) throw new Error('Payload request has no txjson')
  const type = txjson.TransactionType
  if (typeof type !== 'string' || !/^[A-Za-z]{1,40}$/.test(type)) throw new Error('txjson has no valid TransactionType')
  if (!allowedTypes(claims.app).includes(type)) throw new Error(`TransactionType ${type} is not enabled for this xApp`)

  let cleanTx
  if (type === 'SignIn') {
    cleanTx = { TransactionType: 'SignIn' }
  } else {
    if (typeof txjson.Account !== 'string' || !rAddress.test(txjson.Account)) throw new Error('txjson has no Account')
    if (!session.accounts.has(txjson.Account)) throw new Error('Sign in with this account first')
    cleanTx = txjson
  }

  const options = {}
  const o = body.options
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    if (typeof o.submit === 'boolean') options.submit = o.submit
    if (typeof o.multisign === 'boolean') options.multisign = o.multisign
    if (Number.isInteger(o.expire) && o.expire > 0 && o.expire <= 1440) options.expire = o.expire
    if (typeof o.signers === 'string' && rAddress.test(o.signers)) options.signers = [o.signers]
    if (Array.isArray(o.signers)) {
      const signers = o.signers.filter(a => typeof a === 'string' && rAddress.test(a)).slice(0, 64)
      if (signers.length > 0) options.signers = signers
    }
  }
  return Object.keys(options).length > 0 ? { txjson: cleanTx, options } : { txjson: cleanTx }
}

// The payload answer of the platform holds the push token issued to the user. A client never needs it.
const publicPayloadData = (data) => {
  if (!data || typeof data !== 'object') return data
  const copy = { ...data }
  if (copy.application && typeof copy.application === 'object') {
    copy.application = { ...copy.application }
    delete copy.application.issued_user_token
  }
  return copy
}

const reqApiKeyMatch = (req, res, next) => {
  const reqApiKey = req.header('x-api-key')

  if (typeof reqApiKey === 'string' && uuidv4.test(reqApiKey.trim())) {
    const envKey = 'XAPP_' + reqApiKey.trim().replace(/-/g, '_')
    if (Object.keys(process.env).indexOf(envKey) > -1) {
      // Attach prepared axios headers on this specific req.
      Object.assign(req, {
        xummAuthHeaders: {
          headers: {
            'X-API-Key': reqApiKey.trim(),
            'X-API-Secret': process.env[envKey]
          }
        }
      })

      return next()
    }
  }

  log('Invalid or missing req API key header')
  res.status(403).json({
    msg: 'Preflight error, missing API key header or invalid',
    error: true
  })
}

const authorize = (req, res, next) => {
  try {
    const decodedJwt = jwt.verify((req.header('Authorization') || '').replace(/^Bearer[: ]*/, ''), process.env.XAPP_SECRET, { algorithms: ['HS256'] })
    const reqApiKey = decodedJwt?.app
    // A session token of this proxy always has an expiry and the one time token it was made for
    if (typeof decodedJwt?.exp !== 'number' || typeof decodedJwt?.ott !== 'string' || !uuidv4.test(decodedJwt.ott)) throw new Error('Not a session token of this proxy')

    if (typeof reqApiKey === 'string' && uuidv4.test(reqApiKey.trim())) {
      const envKey = 'XAPP_' + reqApiKey.trim().replace(/-/g, '_')
      if (Object.keys(process.env).indexOf(envKey) > -1) {
        // Attach prepared axios headers on this specific req.
        Object.assign(req, {
          xummAuthHeaders: {
            headers: {
              'X-API-Key': reqApiKey.trim(),
              'X-API-Secret': process.env[envKey]
            }
          }
        })
        res.locals.claims = { app: reqApiKey.trim(), ott: decodedJwt.ott }
        res.locals.session = getSession(res.locals.claims)

        // `return` to skip the error response, no code after here
        return next()
      }
    }

    log('Invalid or missing req API key in JWT')
    res.status(403).json({
      msg: 'JWT missing valid API Key',
      error: true
    })
  } catch(e) {
    res.status(403).json({
      msg: 'invalid token',
      error: e.message
    })
  }
}

app.get('/curated-assets', authorize, async (req, res) => {
  try {
    const response = await axios.get('/curated-assets', req.xummAuthHeaders)
    res.json(response.data)
  } catch(e) {
    log(`XUMM API error @ curated assets: ${e.message}`)
    res.status(400).json({
      msg: e.message,
      error: true
    })
  }
})

app.get('/xapp/ott/:token', reqApiKeyMatch, async (req, res) => {
  const token = req.params.token
  
  if (typeof token !== 'string') {
    log('No token given respond 400')
    return res.status(400).json({
      msg: 'Token undefined / invalid',
      error: true
    })
  }

  if (!uuidv4.test(token)) {
    log('No token given respond 401')
    return res.status(401).json({
      msg: 'Invalid token format',
      error: true
    })
  }
  
  try {
    let url = `/xapp/ott/${token}`

    if (typeof process.env.DEVELOPMENT_MODE_DEVICE_ID !== 'undefined' && String(process.env.DEVELOPMENT_MODE || '').toUpperCase() === 'TRUE') {
      log('!! DEVELOPMENT_MODE: signing hash for re-fetching OTT for the development device')
      const data = `${token}.${req.xummAuthHeaders.headers['X-API-Secret']}.${process.env.DEVELOPMENT_MODE_DEVICE_ID}`

      const hash = crypto
        .createHash('sha1')
        .update(data.toUpperCase())
        .digest('hex')

        url += `/${hash}`
    }

    const response = await axios.get(url, req.xummAuthHeaders)
    const authToken = jwt.sign({
      ott: token,
      app: req.xummAuthHeaders.headers['X-API-Key']
    }, process.env.XAPP_SECRET, { expiresIn: '4h' })
    response.data['token'] = authToken
    getSession({ app: req.xummAuthHeaders.headers['X-API-Key'], ott: token })

    res.json(response.data)
  } catch(e) {
    log(`XUMM API error @ ott fetch: ${e.message}`)
    res.status(400).json({
      msg: e.message,
      error: true
    })
  }
  
})

app.post('/payload', authorize, async (req, res) => {
  try {
    const session = res.locals.session
    const payloadRequest = sanitizePayloadRequest(req.body, res.locals.claims, session)
    if (session.payloads.size >= SESSION_MAX_PAYLOADS) throw new Error('Too many sign requests in this session, open the xApp again')
    const response = await axios.post('/payload', payloadRequest, req.xummAuthHeaders)
    if (typeof response.data?.uuid === 'string') session.payloads.add(response.data.uuid.toLowerCase())
    res.json(response.data)
  } catch(e) {
    log(`XUMM API error @ payload post: ${e.message}`)
    res.status(400).json({
      msg: e.message,
      error: true
    })
  }
})

app.get('/payload/:payload_uuid', authorize, async (req, res) => {
  const uuid = req.params.payload_uuid

  if (typeof uuid !== 'string' || !uuidv4.test(uuid)) {
    return res.status(400).json({
      msg: 'Invalid payload uuid',
      error: true
    })
  }

  const session = res.locals.session
  if (!session.payloads.has(uuid.toLowerCase())) {
    // A session reads the payloads it created, not those of other users of the xApp
    return res.status(403).json({
      msg: 'Not a sign request of this session',
      error: true
    })
  }

  try {
    const response = await axios.get(`/payload/${uuid}`, req.xummAuthHeaders)
    const data = response.data
    // Remember who signed in: only these accounts can be used for a transaction in this session
    if (data?.payload?.tx_type === 'SignIn' && data?.meta?.signed === true && data?.meta?.resolved === true) {
      const sameApp = !data?.application?.uuidv4 || data.application.uuidv4 === res.locals.claims.app
      const signer = data?.response?.account
      if (sameApp && typeof signer === 'string' && rAddress.test(signer)) session.accounts.add(signer)
    }
    res.json(publicPayloadData(data))
  } catch(e) {
    log(`XUMM API error @ payload get: ${e.message}`)
    res.status(400).json({
      msg: e.message,
      error: true
    })
  }
})

app.get('/rates/:currency', authorize, async (req, res) => {
  const currency = req.params.currency

  if (typeof currency !== 'string' || !/^[A-Za-z0-9]{3,40}$/.test(currency)) {
    return res.status(400).json({
      msg: 'Invalid currency',
      error: true
    })
  }

  try {
    const response = await axios.get(`/rates/${currency}`, req.xummAuthHeaders)
    res.json(response.data)
  } catch(e) {
    log(`XUMM API error @ rates got: ${e.message}`)
    res.status(400).json({
      msg: e.message,
      error: true
    })
  }
})

app.get('/status', async (req, res) => {
  res.status(200).json({
    ok: true
  })
})

app.get('*', async (req, res) => {
  res.status(404).json({
    msg: 'Not found, see XUMM API Docs @ https://xumm.readme.io',
    error: true
  })
})

// Tests load the app without opening a port
if (require.main !== module) {
  module.exports = { app, sessions, sanitizePayloadRequest, allowedTypes }
} else app.listen(PORT, () => {
  require('dns').lookup(require('os').hostname(), async (err, add, fam) => {
    log(`\nApp listening at http://${add}:${PORT}`)
    log(`                 http://localhost:${PORT}`)
    if (process.env.NGROK_URL) {
      log(`\n              »  ${process.env.NGROK_URL}`)
    }

    log(`\nEnvironment:`, Object.keys(process.env).filter(k => k.match(/^XAPP|PORT/)).reduce((a, b) => {
      const v = b.match(/secret|^XAPP_[0-9a-f]{8}_[0-9a-f]{4}/i)
        ? process.env[b].replace(/./g, '*')
        : process.env[b]
      Object.assign(a, {
        [b]: v
      })
      return a
    }, {}))
  })
})
