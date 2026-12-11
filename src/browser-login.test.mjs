import { createHash, randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { beginLogin, browserToken, ORIGIN, RESOURCE } from './browser-login.mjs'
import { setupWorker } from './worker.mjs'

const first = 'a'.repeat(32)
const second = 'b'.repeat(32)
const now = Date.parse('2026-12-09T07:00:00Z')
const ok = (body) => Response.json(body)

function provider(ids = [first]) {
  const state = {
    token: 'test-user:test-grant:' + randomUUID(),
    renewal: 'test-user:test-grant:' + randomUUID(),
    refresh: 'test-user:test-grant:' + randomUUID(),
    reg: null, calls: [], exchanges: 0, renews: 0,
  }
  async function fetcher(input, init) {
    const url = new URL(input)
    assert.equal(url.origin, ORIGIN)
    assert.equal(init.redirect, 'error')
    if (url.pathname === '/register') {
      const body = JSON.parse(init.body)
      state.reg = body
      assert.equal(body.token_endpoint_auth_method, 'none')
      assert.match(body.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/oauth\/cloudflare\/callback$/)
      assert.doesNotMatch(body.scope, /write|billing|d1[.]read/)
      return ok({ client_id: 'test-only-public-client', redirect_uris: body.redirect_uris,
        token_endpoint_auth_method: 'none' })
    }
    if (url.pathname === '/token') {
      assert.equal(init.body.get('resource'), RESOURCE)
      assert.equal(init.body.get('client_id'), 'test-only-public-client')
      assert.equal(init.body.get('scope'), state.reg.scope)
      if (init.body.get('grant_type') === 'refresh_token') {
        assert.equal(init.body.get('refresh_token') === state.refresh, true)
        state.renews++
        return ok({ access_token: state.renewal, refresh_token: state.refresh, token_type: 'Bearer',
          expires_in: 3600, scope: state.reg.scope })
      }
      assert.equal(init.body.get('redirect_uri'), state.reg.redirect_uris[0])
      assert.equal(init.body.get('code'), 'mock-code')
      assert.equal(createHash('sha256').update(init.body.get('code_verifier')).digest('base64url'), state.challenge)
      state.exchanges++
      return ok({ access_token: state.token, refresh_token: state.refresh, token_type: 'Bearer',
        expires_in: 120, scope: state.grantedScopes ?? state.reg.scope })
    }
    assert.equal(url.pathname, '/mcp')
    const expected = state.renews ? state.renewal : state.token
    assert.equal(init.headers.Authorization === 'Bearer ' + expected, true)
    const rpc = JSON.parse(init.body)
    if (rpc.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: rpc.id,
      result: { protocolVersion: '2025-11-25', capabilities: {} } }, { headers: { 'Mcp-Session-Id': 'test-session' } })
    assert.equal(init.headers['Mcp-Session-Id'], 'test-session')
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
    assert.equal(rpc.method, 'tools/call')
    assert.equal(rpc.params.name, 'execute')
    assert.equal(rpc.params.arguments.truncate, false)
    const prefix = 'async () => cloudflare.request('
    assert.equal(rpc.params.arguments.code.startsWith(prefix), true)
    const incoming = JSON.parse(rpc.params.arguments.code.slice(prefix.length, -1))
    assert.equal(JSON.stringify(incoming).includes(expected), false)
    state.calls.push(incoming.path)
    let result
    if (incoming.path === '/accounts') {
      assert.equal(incoming.method, 'GET')
      result = { success: true, result: ids.map((id, index) => ({ id, name: 'Workspace ' + index })) }
    } else {
      assert.equal(incoming.method, 'POST')
      assert.equal(incoming.path, '/graphql')
      assert.ok(ids.includes(rpc.params.arguments.account_id))
      assert.equal(incoming.body.variables.account, rpc.params.arguments.account_id)
      assert.doesNotMatch(incoming.body.query, /^mutation/)
      const pattern = /\{ ([A-Za-z0-9]+)\(limit:/
      const dataset = pattern.exec(incoming.body.query)[1]
      const rows = {
        workersInvocationsAdaptive: [{ dimensions: { scriptName: 'worker-example' }, sum: { requests: 125 } }],
        pagesFunctionsInvocationsAdaptiveGroups: [{ dimensions: { scriptName: 'pages-example' }, sum: { requests: 50 } }],
        d1AnalyticsAdaptiveGroups: [{ dimensions: { databaseId: 'synthetic-db' }, sum: { rowsRead: 92, rowsWritten: 17 } }],
        d1StorageAdaptiveGroups: [{ dimensions: { databaseId: 'synthetic-db', datetime: '2026-12-09T06:59:00Z' },
          max: { databaseSizeBytes: 100000000 } }],
      }
      result = { data: { viewer: { accounts: [{ [dataset]: rows[dataset] ?? [] }] } }, errors: null }
    }
    const envelope = { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }
    return new Response('event: message\r\ndata: ' + JSON.stringify(envelope) + '\r\n\r\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  }
  return { fetcher, state }
}

async function openAndConfirm(reply, fake) {
  const authorize = new URL(reply.url)
  assert.equal(authorize.origin, ORIGIN)
  assert.equal(authorize.pathname, '/authorize')
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(authorize.searchParams.get('resource'), RESOURCE)
  fake.challenge = authorize.searchParams.get('code_challenge')
  const callback = new URL(authorize.searchParams.get('redirect_uri'))
  callback.search = new URLSearchParams({ code: 'mock-code', state: 'wrong-state' })
  assert.equal((await fetch(callback)).status, 400)
  assert.equal(fake.exchanges, 0)
  callback.searchParams.set('state', authorize.searchParams.get('state'))
  assert.equal((await fetch(callback)).status, 200)
}

async function settled(worker, phase) {
  for (let i = 0; i < 30; i++) {
    const status = await worker.request('quota.login.status')
    if (status.phase === phase) return status
    if (status.phase === 'error') throw new Error('Login test failed at: ' + status.code)
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('The OAuth callback did not settle')
}

async function mountLogin(fake, clock) {
  const host = mockHost({ capabilities: ['storage:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'os-keyring' } } })
  let dispose
  const worker = await mountWorker({ default: (orca) => { dispose = setupWorker(orca, { fetcher: fake.fetcher, clock }) },
    deactivate: () => dispose?.() }, { host })
  return { worker, host }
}

test('browser OAuth uses loopback PKCE, stores the grant and refreshes data through standalone MCP', async () => {
  const fake = provider()
  let clock = now
  const { worker, host } = await mountLogin(fake, () => clock)
  try {
    const start = await worker.request('quota.login.start')
    assert.equal(start.phase, 'waiting')
    await openAndConfirm(start, fake.state)
    await settled(worker, 'connected')
    assert.equal(fake.state.exchanges, 1)
    const connection = await worker.request('quota.state')
    assert.equal(connection.configured, true)
    assert.equal(connection.config.accountName, 'Workspace 0')
    assert.equal(connection.config.plan, 'unconfirmed')
    const { snapshot } = await worker.request('quota.refresh', { view: 'free' })
    assert.equal(snapshot.metrics['workers.requests'].value, 175)
    assert.equal(snapshot.metrics['d1.storage'].value, 100000000)
    assert.equal(snapshot.metrics['d1.storage'].quality, 'partial')
    assert.deepEqual(snapshot.breakdown['workers.requests'].map(({ kind, value }) => [kind, value]), [['workers', 125], ['pages', 50]])
    assert.equal(snapshot.breakdown['d1.storage'][0].id, snapshot.breakdown['d1.read'][0].id)
    assert.equal(snapshot.breakdown['d1.write'][0].value, 17)
    assert.equal(JSON.stringify({ connection, snapshot, data: host.data().storage }).includes(fake.state.token), false)
    assert.equal(JSON.stringify(host.data().secrets).includes(fake.state.token), true)
    assert.equal(fake.state.calls.includes('/accounts'), true)
    assert.equal(fake.state.calls.every((path) => path === '/accounts' || path === '/graphql'), true)

    clock += 121_000
    const fresh = await worker.request('quota.refresh')
    assert.equal(fresh.snapshot.metrics['workers.requests'].value, 125)
    assert.equal(fake.state.renews, 1)
    assert.equal(JSON.stringify(host.data().secrets).includes(fake.state.renewal), true)
    await worker.request('quota.disconnect')
    assert.equal((await worker.request('quota.state')).configured, false)
    assert.deepEqual(host.data().secrets, {})
  } finally {
    await worker.deactivate()
  }
})

test('multi-account authorization requires selection from the authorized accounts', async () => {
  const fake = provider([first, second])
  const { worker, host } = await mountLogin(fake, () => now)
  try {
    const start = await worker.request('quota.login.start')
    await openAndConfirm(start, fake.state)
    const chosen = await settled(worker, 'choose')
    assert.equal(chosen.accounts.length, 2)
    assert.equal(Object.keys(host.data().secrets).length, 0)
    assert.deepEqual(await worker.request('quota.login.choose', { id: chosen.id, account: 'c'.repeat(32) }),
      { code: 'invalidConfig' })
    const reply = await worker.request('quota.login.choose', { id: chosen.id, account: second })
    assert.equal(reply.phase, 'connected')
    assert.equal((await worker.request('quota.state')).config.account, second)
  } finally {
    await worker.deactivate()
  }
})

test('a cancelled authorization releases its local callback without using a code', async () => {
  const fake = provider()
  const login = await beginLogin(fake.fetcher)
  login.close()
  assert.deepEqual(await login.response, { error: 'loginCancelled' })
  assert.equal(fake.state.exchanges, 0)
})

test('OAuth tokens accept Cloudflare separators and reject whitespace in headers', () => {
  const token = 'test-user:test-grant:' + randomUUID()
  assert.equal(browserToken(token), true)
  assert.equal(browserToken(token + '\r\n'), false)
  assert.equal(browserToken(token + ' '), false)
})

test('missing or unexpected OAuth scopes surface separately without saving a credential', async () => {
  for (const [grantedScopes, code] of [
    ['user:read account:read offline_access', 'loginScope'],
    ['user:read account:read account-analytics.read offline_access workers.write', 'loginScopeExtra'],
    ['user:read account-analytics.read offline_access', 'loginAccountDenied'],
  ]) {
    const fake = provider()
    fake.state.grantedScopes = grantedScopes
    const { worker, host } = await mountLogin(fake, () => now)
    try {
      const start = await worker.request('quota.login.start')
      await openAndConfirm(start, fake.state)
      assert.equal((await settled(worker, 'error')).code, code)
      assert.equal((await worker.request('quota.state')).configured, false)
      assert.deepEqual(host.data().secrets, {})
      assert.deepEqual(fake.state.calls, [])
    } finally {
      await worker.deactivate()
    }
  }
})
