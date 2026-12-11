import { randomUUID } from 'node:crypto'
import { beginLogin, browserToken, exchangeLogin, renewLogin } from './browser-login.mjs'
import { cloudflareMcp } from './mcp-client.mjs'
import { ACCOUNT_ID, PLANS, cycle, historyWindow } from './windows.mjs'
import { collect, historyProducts, jobsFor, jobsForHistory } from './cloudflare.mjs'
import { makeHistory, makeSnapshot, mergeReadings } from './snapshot.mjs'

const DATA_KEY = 'quota.v1'
const THRESHOLDS_KEY = 'quota.thresholds'
const SECRET_KEYS = ['connection', 'connection-next']
const DEADLINE = 10_000
const MAX_TOKEN = 256
const defaultConfig = { account: '', plan: 'unconfirmed', paidFrom: '', paidTo: '', r2From: '', r2To: '' }
const defaultThresholds = { workers: 80, d1Ops: 80, d1Storage: 80, kvOps: 80, kvStorage: 80, r2: 80 }
const emptyState = () => ({ config: { ...defaultConfig }, revision: null, cache: {} })
const result = (code) => ({ code })
const validThreshold = (value) => Number.isInteger(value) && value >= 1 && value <= 100
const refreshConfig = (config, freeView) => freeView ? { ...config, plan: 'free' } : config

function entryTime(reading) {
  if (Number.isFinite(reading?.at)) return reading.at
  if (reading?.confirmedEmpty === true && Number.isFinite(reading?.checkedAt)) return reading.checkedAt
  return null
}

function collectCachedSamples(cache, jobs) {
  const samples = {}
  for (const { id, key } of jobs) {
    const reading = cache[id]
    if (reading?.key === key && entryTime(reading) !== null) samples[id] = reading
  }
  const shared = cache.sharedRequests
  if (shared?.key === jobs.find((job) => job.id === 'workers')?.key && Number.isFinite(shared?.at)) {
    samples.sharedRequests = shared
  }
  return samples
}

function cachedSnapshot(state, now) {
  if (state.cacheAccount && state.cacheAccount !== state.config.account) return null
  const config = refreshConfig(state.config, true)
  const cache = state.cache ?? {}
  const jobs = jobsFor(config, now, { breakdown: true })
  const samples = collectCachedSamples(cache, jobs)
  const hasCurrentDaily = Object.keys(samples).some((id) => id !== 'r2Ops')
  if (hasCurrentDaily) {
    return { ...makeSnapshot(config, samples, now), cached: true }
  }

  let priorNow = null
  for (const reading of Object.values(cache)) {
    const t = entryTime(reading)
    if (t !== null && t < now && (priorNow === null || t > priorNow)) priorNow = t
  }
  if (priorNow !== null) {
    const priorJobs = jobsFor(config, priorNow, { breakdown: true })
    const priorSamples = collectCachedSamples(cache, priorJobs)
    if (Object.keys(priorSamples).length) {
      const snap = makeSnapshot(config, priorSamples, priorNow)
      const priorWindow = snap.periods?.usage ?? { start: Math.floor(priorNow / 86_400_000) * 86_400_000, end: Math.floor(priorNow / 86_400_000) * 86_400_000 + 86_400_000 }
      return {
        ...snap,
        cached: true,
        priorWindow: true,
        priorWindowStart: priorWindow.start,
        priorWindowEnd: priorWindow.end,
      }
    }
  }

  if (!Object.keys(samples).length) return null
  return { ...makeSnapshot(config, samples, now), cached: true }
}

function connectionInput(input) {
  const account = typeof input?.account === 'string' ? input.account.trim().toLowerCase() : ''
  if (!ACCOUNT_ID.test(account) || !PLANS.includes(input?.plan)) return null
  const config = { ...defaultConfig, account, plan: input.plan }
  for (const prefix of ['paid', 'r2']) {
    if (prefix === 'paid' && config.plan !== 'paid') continue
    const from = input[prefix + 'From'] ?? ''
    const to = input[prefix + 'To'] ?? ''
    if ((from !== '' || to !== '') && !cycle(from, to)) return null
    config[prefix + 'From'] = from
    config[prefix + 'To'] = to
  }
  return config
}

function usableToken(token) {
  return typeof token === 'string' && token.length >= 16 && token.length <= MAX_TOKEN && /^[\w-]+$/.test(token)
}

const LOGIN_ERRORS = new Set([
  'loginCallback', 'loginRegistration', 'loginExchange', 'loginScope', 'loginScopeExtra',
  'loginAccountDenied', 'loginNetwork', 'loginResponse', 'loginExpired',
])

export function setupWorker(orca, { clock = Date.now, fetcher = fetch, deadlineMs = DEADLINE,
  startBrowserLogin = beginLogin } = {}) {
  let sequence = Promise.resolve()
  let flight = null
  let login = null
  let renewal = null
  let mcp = null
  const historyReads = new Set()
  const serial = (fn) => {
    const next = sequence.then(fn)
    sequence = next.catch(() => undefined)
    return next
  }
  const load = async () => (await orca.storage.get(DATA_KEY)) ?? emptyState()
  const protection = async () => (await orca.host.call('secrets.protection', {})).status === 'os-keyring'

  async function loadThresholds() {
    const stored = await orca.storage.get(THRESHOLDS_KEY)
    return Object.fromEntries(Object.entries(defaultThresholds).map(([key, fallback]) =>
      [key, validThreshold(stored?.[key]) ? stored[key] : fallback]))
  }

  async function setThresholds(input) {
    const fields = Object.keys(defaultThresholds)
    if (!input || !fields.every((key) => validThreshold(input[key]))) return result('invalidThresholds')
    const thresholds = Object.fromEntries(fields.map((key) => [key, input[key]]))
    await orca.storage.set(THRESHOLDS_KEY, thresholds)
    return { thresholds }
  }

  function credentialSlot(state) {
    return state.credentialSlot === 1 ? 1 : 0
  }

  async function getCredential(state) {
    if (!state.revision) return null
    if (renewal?.revision === state.revision) return renewal
    const value = await orca.secrets.get(SECRET_KEYS[credentialSlot(state)])
    if (!value) return null
    try {
      const parsed = JSON.parse(value)
      if (parsed?.account !== state.config.account || parsed.revision !== state.revision) return null
      const valid = parsed.oauth ? browserToken(parsed.token) && Number.isFinite(parsed.oauth.expiresAt) :
        usableToken(parsed.token)
      return valid ? parsed : null
    } catch {
      return null
    }
  }

  async function currentAccess(state) {
    let record = await getCredential(state)
    if (!record?.oauth) return record ? { token: record.token, network: fetcher } : null
    if (record.oauth.expiresAt - 30_000 <= clock()) {
      const next = await renewLogin(fetcher, clock, record)
      record = { ...record, ...next }
      renewal = record
    }
    if (renewal?.revision === record.revision) {
      try {
        await orca.secrets.set(SECRET_KEYS[credentialSlot(state)], JSON.stringify(renewal))
        renewal = null
      } catch {
        // Keep a rotated refresh token in the Worker until encrypted storage is available again.
      }
    }
    if (mcp?.token !== record.token) mcp = { token: record.token, client: cloudflareMcp(fetcher, record.token) }
    return { token: record.token, network: mcp.client.dataFetcher(state.config.account), browser: true }
  }

  async function status(input, retry = true) {
    const [state, protectedAtRest, thresholds] = await Promise.all([load(), protection(), loadThresholds()])
    const configured = protectedAtRest && !!(await getCredential(state))
    const latest = await load()
    if (latest.revision !== state.revision || latest.config.account !== state.config.account) {
      return retry ? status(input, false) : result('superseded')
    }
    const info = { config: latest.config, configured, protectedAtRest, thresholds }
    if (input?.view === 'free') info.snapshot = configured ? cachedSnapshot(latest, clock()) : null
    return info
  }

  function invalidate(previous = flight) {
    if (previous) previous.controller.abort()
    if (previous === flight) flight = null
  }

  function invalidateHistory() {
    for (const controller of historyReads) controller.abort()
    historyReads.clear()
  }

  function notifyConnectionChanged() {
    try { orca.panels.post('quota.connectionChanged', null) } catch { /* A frame can close during delivery. */ }
  }

  async function deleteCredential(slot) {
    try {
      await orca.secrets.delete(SECRET_KEYS[slot])
      return true
    } catch {
      return false
    }
  }

  async function configure(input) {
    const config = connectionInput(input)
    const token = typeof input?.token === 'string' ? input.token.trim() : ''
    if (!config || typeof input?.token !== 'string') return result('invalidConfig')
    if (token && !usableToken(token)) return result('invalidToken')
    if (token && Object.values(config).some((value) => value.includes(token))) return result('invalidConfig')
    if (!(await protection())) return result('keyring')
    const state = await load()
    if (!token && (config.account !== state.config.account || !(await getCredential(state)))) {
      return result('tokenRequired')
    }
    if (config.account === state.config.account && state.config.accountName) config.accountName = state.config.accountName
    cancelLogin()
    return saveConnection(state, config, token ? { token } : null)
  }

  async function saveConnection(state, config, credential) {
    const oldSlot = credentialSlot(state)
    const nextSlot = credential && state.revision ? 1 - oldSlot : oldSlot
    const revision = credential ? randomUUID() : state.revision
    if (credential) {
      // Publish the new slot only after the encrypted write succeeds. The active secret stays intact.
      await orca.secrets.set(SECRET_KEYS[nextSlot], JSON.stringify({ account: config.account, revision, ...credential }))
    }
    invalidate()
    invalidateHistory()
    try {
      await orca.storage.set(DATA_KEY, { config, revision, credentialSlot: nextSlot, cacheAccount: config.account, cache: {} })
    } catch {
      // If the host could not confirm the commit, only delete staging when the old revision is still selected.
      const current = await load().catch(() => null)
      if (credential && current?.revision === state.revision) await deleteCredential(nextSlot)
      return result('localFailure')
    }
    if (credential) {
      renewal = null
      mcp = null
      await deleteCredential(1 - nextSlot)
    }
    notifyConnectionChanged()
    return { config, configured: true, protectedAtRest: true }
  }

  async function setR2Cycle(input) {
    const r2From = typeof input?.r2From === 'string' ? input.r2From.trim() : ''
    const r2To = typeof input?.r2To === 'string' ? input.r2To.trim() : ''
    if ((r2From !== '' || r2To !== '') && !cycle(r2From, r2To)) return result('invalidCycle')
    if (!(await protection())) return result('keyring')
    const state = await load()
    if (!state.revision || !(await getCredential(state))) return result('unconfigured')
    const config = { ...state.config, r2From, r2To }
    const nextCache = { ...(state.cache ?? {}) }
    delete nextCache.r2Ops
    invalidate()
    invalidateHistory()
    try {
      await orca.storage.set(DATA_KEY, { ...state, config, cacheAccount: config.account, cache: nextCache })
    } catch {
      return result('localFailure')
    }
    return { config, configured: true }
  }

  async function disconnect() {
    cancelLogin()
    invalidate()
    invalidateHistory()
    await orca.storage.delete(DATA_KEY)
    renewal = null
    mcp = null
    notifyConnectionChanged()
    const first = await deleteCredential(0)
    const second = await deleteCredential(1)
    return first && second ? emptyStatePublic() : { ...emptyStatePublic(), code: 'deleteSecret' }
  }

  function cancelLogin() {
    if (!login) return
    login.browser.close()
    clearTimeout(login.expiry)
    login.credential = null
    login = null
  }

  function loginStatus() {
    if (!login) return { phase: 'idle' }
    const { id, phase, code, accounts, browser } = login
    return { id, phase, ...(code ? { code } : {}),
      ...(phase === 'waiting' ? { url: browser.url } : {}),
      ...(phase === 'choose' ? { accounts } : {}) }
  }

  function failLogin(attempt, code) {
    clearTimeout(attempt.expiry)
    attempt.credential = null
    attempt.phase = 'error'
    attempt.code = code
  }

  async function completeLogin(attempt, account) {
    const state = await load()
    const config = account.id === state.config.account ? { ...state.config } : { ...defaultConfig, account: account.id }
    config.accountName = account.name
    const reply = await saveConnection(state, config, attempt.credential)
    if (reply.code) failLogin(attempt, reply.code)
    else {
      clearTimeout(attempt.expiry)
      attempt.credential = null
      attempt.phase = 'connected'
    }
    return loginStatus()
  }

  async function finishBrowserLogin(attempt) {
    try {
      const callback = await attempt.browser.response
      if (login !== attempt) return
      if (callback.error) {
        failLogin(attempt, callback.error)
        return
      }
      attempt.phase = 'loading'
      const credential = await exchangeLogin(fetcher, clock, attempt.browser, callback.code)
      if (login !== attempt) return
      const accounts = await cloudflareMcp(fetcher, credential.token).accounts()
      await serial(async () => {
        if (login !== attempt) return
        if (!accounts.length) {
          failLogin(attempt, 'loginNoAccounts')
          return
        }
        attempt.credential = credential
        if (accounts.length === 1) await completeLogin(attempt, accounts[0])
        else {
          attempt.accounts = accounts
          attempt.phase = 'choose'
          attempt.expiry = setTimeout(() => {
            if (attempt.phase === 'choose') failLogin(attempt, 'loginTimeout')
          }, 180_000)
        }
      })
    } catch (error) {
      if (login === attempt) failLogin(attempt, LOGIN_ERRORS.has(error?.message) ? error.message :
        error?.message === 'denied' ? 'loginAccountDenied' : 'loginAccounts')
    }
  }

  async function startLogin() {
    if (!(await protection())) return result('keyring')
    if (login && ['waiting', 'loading', 'choose'].includes(login.phase)) return loginStatus()
    cancelLogin()
    try {
      const browser = await startBrowserLogin(fetcher)
      const attempt = { id: randomUUID(), phase: 'waiting', browser }
      login = attempt
      void finishBrowserLogin(attempt)
      return loginStatus()
    } catch (error) {
      return result(LOGIN_ERRORS.has(error?.message) ? error.message : 'localFailure')
    }
  }

  async function chooseAccount({ id, account } = {}) {
    const attempt = login
    if (!attempt || attempt.id !== id || attempt.phase !== 'choose') return result('loginExpired')
    const selected = attempt.accounts.find((entry) => entry.id === account)
    if (!selected) return result('invalidConfig')
    attempt.phase = 'loading'
    try {
      return await completeLogin(attempt, selected)
    } catch {
      failLogin(attempt, 'localFailure')
      return loginStatus()
    }
  }

  function emptyStatePublic() {
    return { config: { ...defaultConfig }, configured: false }
  }

  function sameJobs(entry, now) {
    const jobs = jobsFor(entry.config, now, { breakdown: entry.freeView })
    return jobs.length === entry.jobs.length && jobs.every((job, i) => job.key === entry.jobs[i].key)
  }

  async function resolveRefresh(entry, access) {
    const timeout = setTimeout(() => entry.controller.abort(), deadlineMs)
    let readings
    try {
      readings = await collect(entry.jobs, {
        account: entry.state.config.account, now: entry.now, fetcher: access.network, token: access.token,
        signal: entry.controller.signal, analyticsStorage: access.browser,
      })
    } finally {
      clearTimeout(timeout)
    }
    return serial(async () => {
      if (flight !== entry) return result('superseded')
      try {
        const latest = await load()
        if (latest.revision !== entry.state.revision || latest.config.account !== entry.state.config.account) {
          return result('superseded')
        }
        const now = clock()
        if (!sameJobs(entry, now)) return result('periodChanged')
        if (access.browser && Object.values(readings).every((reading) => reading.code === 'auth')) {
          return result('loginExpired')
        }
        const { cache, samples } = mergeReadings(entry.state.cache, readings)
        const snapshot = makeSnapshot(entry.config, samples, now)
        try {
          await orca.storage.set(DATA_KEY, { ...entry.state, cacheAccount: entry.state.config.account, cache })
        } catch {
          return { snapshot, code: 'cacheFailed' }
        }
        const reads = Object.values(readings)
        if (reads.every((reading) => reading.code) && reads.some((reading) => reading.code !== 'empty')) {
          return { snapshot, code: 'refreshFailed' }
        }
        return { snapshot }
      } finally {
        if (flight === entry) flight = null
      }
    })
  }

  async function refresh(input, signal) {
    if (signal?.aborted) return result('superseded')
    const selection = await serial(async () => {
      const state = await load()
      if (input?.account && input.account !== state.config.account) return result('superseded')
      if (!(await protection())) return result('keyring')
      if (signal?.aborted) return result('superseded')
      const now = clock()
      const freeView = input?.view === 'free'
      if (flight?.freeView === freeView && flight.state.config.account === state.config.account &&
        flight.state.revision === state.revision && sameJobs(flight, now)) return { entry: flight }
      invalidate()
      let access
      try {
        access = await currentAccess(state)
      } catch (error) {
        return result(LOGIN_ERRORS.has(error?.message) ? error.message : 'localFailure')
      }
      if (!access) return result('unconfigured')
      if (signal?.aborted) return result('superseded')
      const config = refreshConfig(state.config, freeView)
      const entry = { state, config, freeView, now, jobs: jobsFor(config, now, { breakdown: freeView }),
        controller: new AbortController(), listeners: 0, promise: null }
      flight = entry
      entry.promise = resolveRefresh(entry, access)
      return { entry }
    })
    const { entry } = selection
    if (!entry) return selection
    entry.listeners += 1
    let active = true
    function release() {
      if (!active) return
      active = false
      entry.listeners -= 1
      if (entry.listeners === 0 && flight === entry) invalidate(entry)
    }
    if (signal?.aborted) release()
    else signal?.addEventListener('abort', release, { once: true })
    try {
      return await entry.promise
    } finally {
      release()
      signal?.removeEventListener('abort', release)
    }
  }

  async function history({ product, month } = {}, signal) {
    if (typeof product !== 'string' || !Object.hasOwn(historyProducts, product)) return result('invalidMonth')
    const selection = await serial(async () => {
      if (signal?.aborted) return result('superseded')
      const state = await load()
      if (!(await protection())) return result('keyring')
      if (!state.revision) return result('unconfigured')
      const now = clock()
      const bounds = historyWindow(state.config, product, month, now)
      if (bounds.code) return bounds
      if (historyReads.size >= 3) return result('rate')
      let access
      try {
        access = await currentAccess(state)
      } catch (error) {
        return result(LOGIN_ERRORS.has(error?.message) ? error.message : 'localFailure')
      }
      if (!access) return result('unconfigured')
      if (signal?.aborted) return result('superseded')
      const controller = new AbortController()
      historyReads.add(controller)
      return { state, bounds, access, controller, now }
    })
    if (selection.code) return selection

    const { state, bounds, access, controller, now } = selection
    const deadline = AbortSignal.timeout(deadlineMs)
    const combined = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])])
    try {
      const readings = await collect(jobsForHistory(product, bounds), {
        account: state.config.account, token: access.token, fetcher: access.network, now, signal: combined,
      })
      if (controller.signal.aborted || signal?.aborted) return result('superseded')
      if (access.browser && Object.values(readings).every((reading) => reading.code === 'auth')) return result('loginExpired')
      const inventory = state.cache?.d1Inventory?.data?.items
      return makeHistory(product, month, bounds, readings, inventory)
    } finally {
      historyReads.delete(controller)
    }
  }

  function handle(name, handler) {
    orca.panels.handle(name, async (input, context) => {
      try {
        return await handler(input, context?.signal)
      } catch {
        return result('localFailure')
      }
    })
  }

  handle('quota.state', (input) => status(input))
  handle('quota.configure', (input) => serial(() => configure(input)))
  handle('quota.setR2Cycle', (input) => serial(() => setR2Cycle(input)))
  handle('quota.setThresholds', (input) => serial(() => setThresholds(input)))
  handle('quota.disconnect', () => serial(disconnect))
  handle('quota.refresh', refresh)
  handle('quota.history', history)
  handle('quota.login.start', () => serial(startLogin))
  handle('quota.login.status', () => serial(loginStatus))
  handle('quota.login.choose', (input) => serial(() => chooseAccount(input)))
  handle('quota.login.cancel', () => serial(() => {
    cancelLogin()
    return loginStatus()
  }))
  return () => {
    cancelLogin()
    invalidate()
    invalidateHistory()
  }
}

let dispose

export default function activate(orca) {
  dispose = setupWorker(orca)
}

export function deactivate() {
  dispose?.()
}
