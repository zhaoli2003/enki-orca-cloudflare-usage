import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

export const ORIGIN = 'https://mcp.cloudflare.com'
export const RESOURCE = ORIGIN + '/mcp'
export const APP_NAME = 'enki-orca-cloudflare-usage'
const CALLBACK = '/oauth/cloudflare/callback'
const LOOPBACK = '127.0.0.1'
const WAIT_MS = 180_000
const IO_MS = 8000
const SCOPES = ['user:read', 'account:read', 'account-analytics.read', 'offline_access']
const SCOPE = SCOPES.join(' ')

function nonce() {
  return randomBytes(32).toString('base64url')
}

export function browserToken(value) {
  // Cloudflare's OAuth provider separates the user, grant, and secret with colons.
  return typeof value === 'string' && value.length >= 16 && value.length <= 8192 &&
    !/[^A-Za-z0-9_.~+/:=-]/.test(value)
}

function clientId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.~-]{1,256}$/.test(value)
}

async function post(fetcher, path, parameters) {
  try {
    const form = parameters instanceof URLSearchParams
    const response = await fetcher(ORIGIN + path, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(IO_MS),
      headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        Accept: 'application/json' },
      body: form ? parameters : JSON.stringify(parameters),
    })
    return { status: response.status, ok: response.ok, body: await response.json().catch(() => null) }
  } catch {
    throw new Error('loginNetwork')
  }
}

export async function beginLogin(fetcher, { port = 0, waitMs = WAIT_MS } = {}) {
  const verifier = nonce()
  const state = nonce()
  let host
  let expiry
  let finished = false
  let resolveResponse
  const response = new Promise((resolve) => { resolveResponse = resolve })
  function finish(result) {
    if (finished) return
    finished = true
    clearTimeout(expiry)
    server.close()
    resolveResponse(result)
  }
  const server = createServer({ keepAliveTimeout: 1000, requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    function reply(status, message) {
      res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        Connection: 'close',
      })
      res.end(message)
    }
    if (req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith(CALLBACK + '?')) {
      reply(404, `此地址用于 ${APP_NAME} 的 Cloudflare 登录回调。`)
      return
    }
    const params = new URLSearchParams(req.url.slice(CALLBACK.length + 1))
    if (finished || params.getAll('state').length !== 1 || params.get('state') !== state ||
      (params.has('iss') && (params.getAll('iss').length !== 1 || params.get('iss') !== ORIGIN))) {
      reply(400, '无法验证这次登录回调。')
      return
    }
    if (params.has('error')) {
      reply(200, `授权未完成。请返回 Orca 中的 ${APP_NAME}。`)
      finish({ error: 'loginDeclined' })
      return
    }
    const code = params.get('code')
    if (params.getAll('code').length !== 1 || !code || code.length > 4096 || /[\u0000-\u001f\u007f]/.test(code)) {
      reply(400, `授权响应无效。请返回 Orca 中的 ${APP_NAME}。`)
      finish({ error: 'loginResponse' })
      return
    }
    reply(200, `授权响应已收到。请返回 Orca 中的 ${APP_NAME} 查看连接状态。`)
    finish({ code })
  })

  try {
    await new Promise((resolve, reject) => {
      const failed = (error) => reject(error)
      server.once('error', failed)
      server.listen({ port, host: LOOPBACK, exclusive: true }, () => {
        server.off('error', failed)
        resolve()
      })
    })
  } catch {
    throw new Error('loginCallback')
  }
  server.on('error', () => finish({ error: 'loginCallback' }))
  host = LOOPBACK + ':' + server.address().port
  const redirect = 'http://' + host + CALLBACK
  expiry = setTimeout(() => finish({ error: 'loginTimeout' }), waitMs)

  try {
    const registered = await post(fetcher, '/register', {
      client_name: APP_NAME,
      redirect_uris: [redirect],
      response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    })
    const metadata = registered.body
    if (!registered.ok || !clientId(metadata?.client_id) || metadata.token_endpoint_auth_method !== 'none' ||
      !Array.isArray(metadata.redirect_uris) || !metadata.redirect_uris.includes(redirect)) throw new Error('loginRegistration')
    if (finished) throw new Error('loginTimeout')
    const authorize = new URL('/authorize', ORIGIN)
    authorize.search = new URLSearchParams({
      client_id: metadata.client_id,
      redirect_uri: redirect,
      response_type: 'code',
      resource: RESOURCE,
      scope: SCOPE,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    return { url: authorize.href, clientId: metadata.client_id, redirect, verifier, response,
      close: () => finish({ error: 'loginCancelled' }) }
  } catch (error) {
    finish({ error: 'loginRegistration' })
    throw error
  }
}

async function exchange(fetcher, clock, fields, prior) {
  const { ok, body, status } = await post(fetcher, '/token',
    new URLSearchParams({ ...fields, resource: RESOURCE, scope: SCOPE }))
  if (!ok) {
    if (prior && (body?.error === 'invalid_grant' || status === 401)) throw new Error('loginExpired')
    if (body?.error === 'invalid_scope') throw new Error('loginScope')
    throw new Error(status >= 500 || status === 429 ? 'loginNetwork' : 'loginExchange')
  }
  const seconds = Number(body?.expires_in)
  if (!browserToken(body?.access_token) || typeof body?.token_type !== 'string' ||
    body.token_type.toLowerCase() !== 'bearer' || !Number.isSafeInteger(seconds) || seconds < 1 ||
    seconds > 7 * 86400 || (body.refresh_token !== undefined && !browserToken(body.refresh_token))) {
    throw new Error('loginResponse')
  }
  if (typeof body.scope === 'string') {
    const grants = body.scope.split(/\s+/).filter(Boolean)
    if (grants.some((scope) => !SCOPES.includes(scope))) throw new Error('loginScopeExtra')
    if (!grants.includes('account-analytics.read')) throw new Error('loginScope')
    if (!grants.includes('account:read')) throw new Error('loginAccountDenied')
  }
  return { token: body.access_token,
    oauth: { clientId: fields.client_id, expiresAt: clock() + seconds * 1000,
      refreshToken: body.refresh_token ?? prior?.oauth.refreshToken ?? null } }
}

export function exchangeLogin(fetcher, clock, login, code) {
  return exchange(fetcher, clock, {
    grant_type: 'authorization_code', client_id: login.clientId, code,
    code_verifier: login.verifier, redirect_uri: login.redirect,
  })
}

export function renewLogin(fetcher, clock, prior) {
  if (!clientId(prior.oauth.clientId) || !browserToken(prior.oauth.refreshToken)) throw new Error('loginExpired')
  return exchange(fetcher, clock, {
    grant_type: 'refresh_token', client_id: prior.oauth.clientId, refresh_token: prior.oauth.refreshToken,
  }, prior)
}
