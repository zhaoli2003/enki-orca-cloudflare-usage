import { RESOURCE } from './browser-login.mjs'
import { ACCOUNT_ID } from './windows.mjs'

const PROTOCOL = '2025-11-25'
const SUPPORTED = new Set([PROTOCOL, '2025-06-18', '2025-03-26', '2026-07-28'])
const RESPONSE_LIMIT = 2 * 1024 * 1024
const API_ORIGIN = 'https://api.cloudflare.com'
const BASE_PATH = '/client/v4'
const STATUS = { auth: 401, denied: 403, rate: 429, service: 502, contract: 422 }

class ReadError extends Error {
  constructor(code) {
    super(code)
  }
}

function classify(status, message = '') {
  if (status === 401 || /\bHTTP 401\b|invalid_token/i.test(message)) return 'auth'
  if (status === 403 || /\bHTTP 403\b|insufficient_scope|authorization denied|not authorized|permission/i.test(message)) {
    return 'denied'
  }
  if (status === 429 || /\bHTTP 429\b|rate limit/i.test(message)) return 'rate'
  if (status >= 500 || /\bHTTP 5\d\d\b/.test(message)) return 'service'
  return 'contract'
}

async function sseReply(response, id) {
  if (!response.body) throw new ReadError('contract')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let read = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      read += part.value.length
      if (read > RESPONSE_LIMIT) throw new ReadError('contract')
      buffer += part.value
      let boundary
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const lines = buffer.slice(0, boundary.index).split(/\r?\n/)
        buffer = buffer.slice(boundary.index + boundary[0].length)
        const message = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart())
        if (!message.length) continue
        const json = JSON.parse(message.join('\n'))
        if (json.id === id) return json
      }
    }
    throw new ReadError('contract')
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export function cloudflareMcp(fetcher, token) {
  let sequence = 0
  let sessionId
  let protocol = PROTOCOL
  let connection

  async function request(method, params, outer, notification = false) {
    const id = notification ? undefined : ++sequence
    const headers = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': protocol,
    }
    if (sessionId) headers['Mcp-Session-Id'] = sessionId
    const timeout = AbortSignal.timeout(8000)
    const signal = outer ? AbortSignal.any([timeout, outer]) : timeout
    let res
    try {
      res = await fetcher(RESOURCE, {
        method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'error', cache: 'no-store', signal,
      })
    } catch {
      throw new ReadError(signal.aborted ? 'timeout' : 'network')
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      throw new ReadError(classify(res.status))
    }
    if (notification) {
      void res.body?.cancel().catch(() => {})
      return null
    }
    if (method === 'initialize') sessionId = res.headers.get('Mcp-Session-Id') || undefined
    let json
    try {
      json = res.headers.get('content-type')?.includes('text/event-stream') ?
        await sseReply(res, id) : await res.json()
    } catch (error) {
      if (error instanceof ReadError) throw error
      throw new ReadError(signal.aborted ? 'timeout' : 'contract')
    }
    if (json?.id !== id || json.jsonrpc !== '2.0' || json.error || !json.result) {
      throw new ReadError(classify(0, json?.error?.message ?? ''))
    }
    return json.result
  }

  async function initialized(signal) {
    const hello = await request('initialize', {
      protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'ENKI Orca Cloudflare Usage', version: '0.5.12' },
    }, signal)
    if (!SUPPORTED.has(hello.protocolVersion)) throw new ReadError('contract')
    protocol = hello.protocolVersion
    await request('notifications/initialized', undefined, signal, true)
  }

  async function execute(operation, account, signal) {
    if (!connection) {
      connection = initialized(signal).catch((error) => {
        connection = undefined
        sessionId = undefined
        throw error
      })
    }
    await connection
    const response = await request('tools/call', {
      name: 'execute',
      arguments: { code: 'async () => cloudflare.request(' + JSON.stringify(operation) + ')',
        truncate: false,
        ...(account ? { account_id: account } : {}) },
    }, signal)
    const blocks = Array.isArray(response.content) ? response.content : []
    if (response.isError) {
      const message = blocks.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
      throw new ReadError(classify(0, message))
    }
    if (response.structuredContent) return response.structuredContent
    const first = blocks.find((part) => part.type === 'text' && typeof part.text === 'string')
    if (!first || first.text.length > RESPONSE_LIMIT) throw new ReadError('contract')
    try {
      return JSON.parse(first.text)
    } catch {
      throw new ReadError('contract')
    }
  }

  return {
    async accounts() {
      const visible = new Map()
      for (let page = 1; page <= 10; page++) {
        const envelope = await execute({ method: 'GET', path: '/accounts', query: { page, per_page: 50 } })
        if (envelope.success !== true || !Array.isArray(envelope.result)) throw new ReadError('contract')
        for (const row of envelope.result) {
          if (typeof row?.id !== 'string' || !ACCOUNT_ID.test(row.id)) throw new ReadError('contract')
          const name = typeof row.name === 'string' && !row.name.includes(token) ?
            row.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, 100) : ''
          visible.set(row.id, { id: row.id, name: name || '账户 ' + row.id.slice(0, 8) })
        }
        const pages = envelope.result_info?.total_pages
        if (!envelope.result.length || (Number.isSafeInteger(pages) ? page >= pages : envelope.result.length < 50)) break
        if (page === 10) throw new ReadError('contract')
      }
      return [...visible.values()]
    },

    dataFetcher(account) {
      return async (input, init) => {
        const url = new URL(input)
        if (url.origin !== API_ORIGIN || !ACCOUNT_ID.test(account)) throw new ReadError('contract')
        let operation
        if (init.method === 'POST' && url.pathname === BASE_PATH + '/graphql' && !url.search) {
          const body = JSON.parse(init.body)
          if (body?.variables?.account !== account || !/^query\s/.test(body.query)) throw new ReadError('contract')
          operation = { method: 'POST', path: '/graphql', body }
        } else if (init.method === 'GET' && url.pathname === BASE_PATH + '/accounts/' + account + '/d1/database') {
          operation = { method: 'GET', path: url.pathname.slice(BASE_PATH.length), query: Object.fromEntries(url.searchParams) }
        } else throw new ReadError('contract')
        try {
          return Response.json(await execute(operation, account, init.signal))
        } catch (error) {
          if (error instanceof ReadError && STATUS[error.message]) {
            return Response.json(null, { status: STATUS[error.message] })
          }
          throw error
        }
      }
    },
  }
}
