import { createHash } from 'node:crypto'
import { ACCOUNT_ID, DAY, windowKey, windows } from './windows.mjs'

const API = 'https://api.cloudflare.com/client/v4'
const MAX_ROWS = 1000
const ACTION_LIMIT = 100
const RESOURCE_LIMIT = 100
const iso = (time) => new Date(time).toISOString()
const day = (time) => iso(time).slice(0, 10)
const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
const date = (value) => typeof value === 'string' ? Date.parse(value) : NaN
const filter = 'datetime_geq: $start, datetime_lt: $end'
const byDay = 'date_geq: $start, date_leq: $end'

function query(name, fields, timeType = 'Time') {
  return `query ${name}($account: string!, $start: ${timeType}!, $end: ${timeType}!) {
    viewer { accounts(filter: { accountTag: $account }) { ${fields} } }
  }`
}

const queries = {
  workers: query('Workers', `workersInvocationsAdaptive(limit: 1, filter: {${filter}}) { sum { requests } }`),
  pages: query('Pages', `pagesFunctionsInvocationsAdaptiveGroups(limit: 1, filter: {${filter}}) { sum { requests } }`),
  d1: query('D1Rows', `d1AnalyticsAdaptiveGroups(limit: 1, filter: {${byDay}}) { sum { rowsRead rowsWritten } }`, 'Date'),
  workerScripts: query('WorkerScripts', `workersInvocationsAdaptive(limit: ${RESOURCE_LIMIT}, filter: {${filter}}, orderBy: [sum_requests_DESC]) {
    dimensions { scriptName } sum { requests }
  }`),
  pageScripts: query('PageScripts', `pagesFunctionsInvocationsAdaptiveGroups(limit: ${RESOURCE_LIMIT}, filter: {${filter}}, orderBy: [sum_requests_DESC]) {
    dimensions { scriptName } sum { requests }
  }`),
  d1Databases: query('D1Databases', `d1AnalyticsAdaptiveGroups(limit: ${RESOURCE_LIMIT}, filter: {${byDay}}, orderBy: [sum_rowsRead_DESC]) {
    dimensions { databaseId } sum { rowsRead rowsWritten }
  }`, 'Date'),
  d1Storage: query('D1Storage', `d1StorageAdaptiveGroups(limit: ${MAX_ROWS}, filter: {${filter}}, orderBy: [datetime_DESC]) {
    dimensions { databaseId datetime } max { databaseSizeBytes }
  }`),
  kv: query('KvOperations', `kvOperationsAdaptiveGroups(limit: ${ACTION_LIMIT}, filter: {${byDay}}) {
    dimensions { actionType } sum { requests }
  }`, 'Date'),
  kvStorage: query('KvStorage', `kvStorageAdaptiveGroups(limit: ${MAX_ROWS}, filter: {${byDay}}, orderBy: [date_DESC]) {
    dimensions { date namespaceId } max { byteCount }
  }`, 'Date'),
  r2Storage: query('R2StorageByClass', `r2StorageAdaptiveGroups(limit: ${MAX_ROWS}, filter: {${filter}}, orderBy: [datetime_DESC]) {
    dimensions { datetime bucketName storageClass } max { payloadSize }
  }`),
  r2StorageBase: query('R2BucketStorage', `r2StorageAdaptiveGroups(limit: ${MAX_ROWS}, filter: {${filter}}, orderBy: [datetime_DESC]) {
    dimensions { datetime bucketName } max { payloadSize }
  }`),
  r2Ops: query('R2OperationsByClass', `r2OperationsAdaptiveGroups(limit: ${ACTION_LIMIT}, filter: {${filter}}) {
    dimensions { actionType storageClass actionStatus } sum { requests }
  }`),
  r2OpsBase: query('R2Operations', `r2OperationsAdaptiveGroups(limit: ${ACTION_LIMIT}, filter: {${filter}}) {
    dimensions { actionType } sum { requests }
  }`),
}

export const sources = {
  sharedRequests: 'Workers + Pages Analytics',
  workers: 'Workers Analytics',
  pages: 'Pages Functions Analytics',
  d1: 'D1 Analytics',
  workerScripts: 'Workers 脚本用量',
  pageScripts: 'Pages 脚本用量',
  d1Databases: 'D1 各库用量',
  d1Inventory: 'D1 数据库清单',
  d1Storage: 'D1 Storage Analytics',
  kv: 'KV Operations Analytics',
  kvStorage: 'KV Storage Analytics',
  r2Storage: 'R2 Storage Analytics',
  r2Ops: 'R2 Operations Analytics',
  billing: 'Cloudflare 账单',
}

const errors = {
  auth: 'Token 无效或已过期。',
  denied: '权限或当前套餐未开放此数据。',
  rate: 'Cloudflare API 请求受限，等待下次刷新。',
  timeout: 'Cloudflare API 请求超时。',
  network: '无法连接 Cloudflare API。',
  service: 'Cloudflare API 暂时不可用。',
  contract: '数据集拒绝查询或返回格式不符合预期。',
  empty: '当前窗口无可用记录。',
}

export const errorText = (code) => errors[code] ?? errors.contract
const fail = (code) => { throw new Error(code) }
const empty = () => fail('empty')
const confirmedEmpty = () => {
  const error = new Error('empty')
  error.confirmedEmpty = true
  throw error
}

function requireNumber(value) {
  if (!finite(value)) fail('contract')
  return value
}

function safeLabel(value, token) {
  if (typeof value !== 'string' || !value || value.includes(token)) return '未命名'
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, 100) || '未命名'
}

function resource(kind, value, token) {
  const label = safeLabel(value, token)
  const compactId = kind === 'd1' ? value.replaceAll('-', '').toLowerCase() : ''
  const identity = ACCOUNT_ID.test(compactId) ? compactId : value
  const id = createHash('sha256').update(JSON.stringify([kind, identity])).digest('hex').slice(0, 20)
  return { id: kind + '-' + id, label }
}

function databaseLabel(label) {
  const compactId = label.replaceAll('-', '').toLowerCase()
  return ACCOUNT_ID.test(compactId) ? '数据库 ' + compactId.slice(0, 8) : label
}

async function getJson(fetcher, url, token, signal, text) {
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
  if (text) headers['Content-Type'] = 'application/json'
  let result
  try {
    result = await fetcher(url, {
      method: text ? 'POST' : 'GET', headers, body: text, signal, redirect: 'error', cache: 'no-store',
    })
  } catch {
    fail(signal.aborted ? 'timeout' : 'network')
  }
  if (result.status === 401) fail('auth')
  if (result.status === 403) fail('denied')
  if (result.status === 429) fail('rate')
  if (result.status >= 500) fail('service')
  if (!result.ok) fail('contract')
  try {
    return await result.json()
  } catch {
    fail(signal.aborted ? 'timeout' : 'contract')
  }
}

async function graphql(ctx, key, node, bounds, granularity) {
  const end = Math.min(bounds.end, ctx.now)
  if (end <= bounds.start) empty()
  const useDay = granularity === 'day'
  const document = await getJson(ctx.fetcher, API + '/graphql', ctx.token, ctx.signal, JSON.stringify({
    query: queries[key],
    variables: { account: ctx.account, start: useDay ? day(bounds.start) : iso(bounds.start),
      end: useDay ? day(end - 1) : iso(end) },
  }))
  if (document?.errors?.length) {
    // Error strings are used only for classification and never leave this function.
    const code = document.errors.some(({ message }) =>
      typeof message === 'string' && /not authori[sz]ed|access to the path|permission/i.test(message)) ? 'denied' :
      document.errors.every(({ message }) =>
        typeof message === 'string' && /storageClass/i.test(message) &&
        /field|unknown|cannot query|selection/i.test(message)) ? 'classUnsupported' : 'contract'
    fail(code)
  }
  const accounts = document?.data?.viewer?.accounts
  if (!Array.isArray(accounts) || accounts.length !== 1 || !Array.isArray(accounts[0]?.[node])) fail('contract')
  if (accounts[0][node].length === 0) confirmedEmpty()
  return accounts[0][node]
}

async function inventory(ctx) {
  const items = []
  const ids = new Set()
  let total = null
  let complete = false
  let synchronized = false
  for (let page = 1; page <= 8; page++) {
    if (ctx.signal.aborted) fail('timeout')
    const url = API + '/accounts/' + ctx.account + '/d1/database?page=' + page + '&per_page=1000'
    const body = await getJson(ctx.fetcher, url, ctx.token, ctx.signal)
    if (body?.success !== true || !Array.isArray(body.result) || body.errors?.length) fail('contract')
    const info = body.result_info
    if (Number.isSafeInteger(info?.total_count) && info.total_count >= 0 && info.page === page) {
      if (total !== null && total !== info.total_count) fail('contract')
      total = info.total_count
    } else if (page > 1) {
      fail('contract')
    }
    for (const row of body.result) {
      if (typeof row?.uuid !== 'string' || !row.uuid || ids.has(row.uuid)) fail('contract')
      ids.add(row.uuid)
      if (!finite(row.file_size)) continue
      const name = safeLabel(row.name, ctx.token)
      items.push({ ...resource('d1', row.uuid, ctx.token), label: name,
        labelKind: name === '未命名' ? 'unnamed' : 'name', value: row.file_size, unit: 'GB' })
    }
    if (total === null || ids.size >= total || body.result.length === 0) {
      complete = total === ids.size && items.length === ids.size
      synchronized = page === 1
      break
    }
  }
  items.sort((a, b) => b.value - a.value)
  return { totalBytes: items.length || complete ? items.reduce((sum, item) => sum + item.value, 0) : null,
    largest: items[0]?.value ?? null, items: items.slice(0, 8), count: ids.size, complete, synchronized }
}

function observationRange(items) {
  const times = items.map((item) => item.observedAt)
  return { observedFrom: Math.min(...times), observedTo: Math.max(...times) }
}

async function d1Storage(ctx, bounds) {
  const rows = await graphql(ctx, 'd1Storage', 'd1StorageAdaptiveGroups', bounds)
  const latest = new Map()
  for (const row of rows) {
    const id = row?.dimensions?.databaseId
    const observedAt = date(row?.dimensions?.datetime)
    if (typeof id !== 'string' || !id || !Number.isFinite(observedAt) || observedAt < bounds.start ||
      observedAt > ctx.now || (latest.get(id)?.observedAt ?? -Infinity) >= observedAt) continue
    const entry = resource('d1', id, ctx.token)
    latest.set(id, { ...entry, label: databaseLabel(entry.label), labelKind: 'id', observedAt,
      value: requireNumber(row.max?.databaseSizeBytes), unit: 'GB' })
  }
  if (!latest.size) empty()
  const ordered = [...latest.values()].sort((a, b) => b.value - a.value)
  return { totalBytes: ordered.reduce((sum, item) => sum + item.value, 0), largest: ordered[0].value,
    items: ordered.slice(0, 8), count: ordered.length, complete: false, fromAnalytics: true,
    truncated: rows.length >= MAX_ROWS, ...observationRange(ordered) }
}

function distinctResources(rows, dimension, kind, token) {
  const seen = new Set()
  return rows.map((row) => {
    const name = row?.dimensions?.[dimension]
    if (typeof name !== 'string' || !name || seen.has(name)) fail('contract')
    seen.add(name)
    return { ...resource(kind, name, token), sum: row.sum }
  })
}

async function scriptUsage(ctx, bounds, kind, key, node) {
  const rows = await graphql(ctx, key, node, bounds)
  const scripts = distinctResources(rows, 'scriptName', 'script', ctx.token)
  const items = scripts.map(({ id, label, sum }) =>
    ({ id: `${kind}-${id}`, label, value: requireNumber(sum?.requests), unit: '次', kind }))
  return { items, scriptIds: scripts.map(({ id }) => id), truncated: rows.length >= RESOURCE_LIMIT }
}

async function databaseUsage(ctx, bounds) {
  const rows = await graphql(ctx, 'd1Databases', 'd1AnalyticsAdaptiveGroups', bounds, 'day')
  const items = distinctResources(rows, 'databaseId', 'd1', ctx.token).map(({ id, label, sum }) =>
    ({ id, label: databaseLabel(label), labelKind: 'id', read: requireNumber(sum?.rowsRead), write: requireNumber(sum?.rowsWritten) }))
  return { items, truncated: rows.length >= RESOURCE_LIMIT }
}

function groupCounts(rows, normalize) {
  const counts = new Map()
  for (const row of rows) {
    const name = normalize(row?.dimensions?.actionType)
    if (!name) fail('contract')
    const count = requireNumber(row?.sum?.requests)
    counts.set(name, (counts.get(name) ?? 0) + count)
  }
  return Object.fromEntries(counts)
}

function className(value) {
  if (typeof value !== 'string') return null
  const key = value.toLowerCase().replace(/[-_ ]/g, '')
  return key === 'standard' ? 'Standard' : key === 'infrequentaccess' ? 'IA' : null
}

async function r2Rows(ctx, key, base, node, bounds) {
  try {
    return { rows: await graphql(ctx, key, node, bounds), byClass: true }
  } catch (error) {
    if (error.message !== 'classUnsupported') throw error
    return { rows: await graphql(ctx, base, node, bounds), byClass: false }
  }
}

function kvCapacity(rows, token, today) {
  const last = rows.reduce((latest, row) => {
    const at = date(row?.dimensions?.date)
    return Number.isFinite(at) && at <= today ? Math.max(latest, at) : latest
  }, -Infinity)
  if (!Number.isFinite(last)) fail('contract')
  const items = []
  const seen = new Set()
  for (const row of rows) {
    if (date(row?.dimensions?.date) !== last) continue
    const name = row.dimensions.namespaceId
    if (typeof name !== 'string' || !name || seen.has(name)) fail('contract')
    seen.add(name)
    items.push({ ...resource('kv', name, token), value: requireNumber(row?.max?.byteCount), unit: 'GB' })
  }
  return { bytes: items.reduce((sum, item) => sum + item.value, 0), observedAt: last,
    items: items.sort((a, b) => b.value - a.value).slice(0, 8), truncated: rows.length >= MAX_ROWS }
}

function r2Capacity({ rows, byClass }, token, bounds, now) {
  const latest = new Map()
  for (const row of rows) {
    const name = row?.dimensions?.bucketName
    const observedAt = date(row?.dimensions?.datetime)
    if (typeof name !== 'string' || !name || !Number.isFinite(observedAt) ||
      observedAt < bounds.start || observedAt > now) continue
    const kind = className(row.dimensions.storageClass) ?? '类别未确认'
    const key = JSON.stringify([name, kind])
    if (latest.has(key) && latest.get(key).observedAt >= observedAt) continue
    const entry = resource('r2', key, token)
    latest.set(key, {
      id: entry.id, label: safeLabel(name, token) + ' · ' + kind,
      unit: 'GB', value: requireNumber(row?.max?.payloadSize), observedAt,
    })
  }
  if (!latest.size) empty()
  const items = [...latest.values()].sort((a, b) => b.value - a.value)
  return { items: items.slice(0, 12), observedBytes: items.reduce((sum, item) => sum + item.value, 0),
    byClass, truncated: rows.length >= MAX_ROWS, ...observationRange(items) }
}

const a = new Set([
  'listbuckets', 'putbucket', 'listobjects', 'putobject', 'copyobject', 'completemultipartupload',
  'createmultipartupload', 'lifecyclestoragetiertransition', 'listmultipartuploads', 'uploadpart', 'uploadpartcopy',
  'listparts', 'putbucketencryption', 'putbucketcors', 'putbucketlifecycleconfiguration',
])
const b = new Set([
  'headbucket', 'headobject', 'getobject', 'usagesummary', 'getbucketencryption', 'getbucketlocation',
  'getbucketcors', 'getbucketlifecycleconfiguration',
])
const noCharge = new Set(['deleteobject', 'deletebucket', 'abortmultipartupload'])

function r2Operations({ rows, byClass }, token) {
  const normalize = (name) => typeof name === 'string' && /^[\w-]+$/.test(name) ?
    name.toLowerCase().replaceAll('_', '').replaceAll('-', '') : null
  const counts = groupCounts(rows, (name) => normalize(name) && safeLabel(name, token))
  const classified = {}
  const unclassified = new Set()
  let hasNonSuccess = false
  let hasUnknownClass = false
  let complete = byClass && rows.length < ACTION_LIMIT
  for (const row of rows) {
    const action = normalize(row.dimensions.actionType)
    if (noCharge.has(action)) continue
    const operation = a.has(action) ? 'A' : b.has(action) ? 'B' : null
    const kind = className(row.dimensions.storageClass)
    const statusOk = row.dimensions.actionStatus === 'success'
    if (!statusOk) hasNonSuccess = true
    if (!kind) hasUnknownClass = true
    if (!operation) unclassified.add(safeLabel(row.dimensions.actionType, token))
    if (!operation || !kind || !statusOk) {
      complete = false
      continue
    }
    const key = kind + operation
    classified[key] = (classified[key] ?? 0) + row.sum.requests
  }
  return {
    complete, byClass, classified,
    unclassifiedActions: [...unclassified].slice(0, 6),
    hasNonSuccess, hasUnknownClass,
    observedRequests: Object.values(counts).reduce((total, value) => total + value, 0),
    truncated: rows.length >= ACTION_LIMIT,
    items: Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([label, value]) => ({ label, value, unit: '次' })),
  }
}

const usages = {
  workers: async (ctx, bounds) => requireNumber((await graphql(ctx, 'workers',
    'workersInvocationsAdaptive', bounds))[0]?.sum?.requests),
  pages: async (ctx, bounds) => requireNumber((await graphql(ctx, 'pages',
    'pagesFunctionsInvocationsAdaptiveGroups', bounds))[0]?.sum?.requests),
  d1: async (ctx, bounds) => {
    const rows = (await graphql(ctx, 'd1', 'd1AnalyticsAdaptiveGroups', bounds, 'day'))[0]?.sum
    return { read: requireNumber(rows?.rowsRead), write: requireNumber(rows?.rowsWritten) }
  },
  kv: async (ctx, bounds) => {
    const rows = await graphql(ctx, 'kv', 'kvOperationsAdaptiveGroups', bounds, 'day')
    const counts = groupCounts(rows, (name) => typeof name === 'string' &&
      /^[a-z_]{1,30}$/i.test(name) ? name.toLowerCase() : null)
    return { counts, uncertain: rows.length >= ACTION_LIMIT || Object.keys(counts)
      .some((key) => !['read', 'write', 'delete', 'list'].includes(key)) }
  },
  r2Ops: async (ctx, bounds) => r2Operations(await r2Rows(ctx, 'r2Ops',
    'r2OpsBase', 'r2OperationsAdaptiveGroups', bounds), ctx.token),
  workerScripts: (ctx, bounds) => scriptUsage(ctx, bounds, 'workers', 'workerScripts', 'workersInvocationsAdaptive'),
  pageScripts: (ctx, bounds) => scriptUsage(ctx, bounds, 'pages', 'pageScripts', 'pagesFunctionsInvocationsAdaptiveGroups'),
  d1Databases: databaseUsage,
}

const job = (id, bounds, run = usages[id]) => ({ id, bounds, key: windowKey(bounds), run })

export function jobsFor(config, now, { breakdown = false } = {}) {
  const { daily, usage, r2 } = windows(config, now)
  const recently = { start: daily.start - DAY, end: daily.end }
  const jobs = [
    job('d1Inventory', daily, (ctx) => ctx.analyticsStorage ? d1Storage(ctx, recently) : inventory(ctx)),
    job('kvStorage', daily, async (ctx) => kvCapacity(await graphql(ctx, 'kvStorage',
      'kvStorageAdaptiveGroups', recently, 'day'), ctx.token, daily.start)),
    job('r2Storage', daily, async (ctx) => r2Capacity(await r2Rows(ctx, 'r2Storage', 'r2StorageBase',
      'r2StorageAdaptiveGroups', recently), ctx.token, recently, ctx.now)),
    job('r2Ops', r2 ?? daily),
  ]
  if (usage) {
    const ids = ['workers', 'pages', 'd1', 'kv']
    if (breakdown) ids.push('workerScripts', 'pageScripts', 'd1Databases')
    jobs.push(...ids.map((id) => job(id, usage)))
  }
  return jobs
}

export const historyProducts = Object.freeze({
  workers: ['workers', 'pages', 'workerScripts', 'pageScripts'],
  d1: ['d1', 'd1Databases'],
  kv: ['kv'],
  r2: ['r2Ops'],
})

export function jobsForHistory(product, bounds) {
  return historyProducts[product].map((id) => job(id, bounds))
}

export async function collect(jobs, { account, token, now, fetcher = fetch, signal, analyticsStorage = false }) {
  if (!ACCOUNT_ID.test(account)) fail('contract')
  const ctx = { account, token, now, fetcher, signal, analyticsStorage }
  return Object.fromEntries(await Promise.all(jobs.map(async ({ id, bounds, key, run }) => {
    try {
      const data = await run(ctx, bounds)
      if (signal.aborted) fail('timeout')
      return [id, { key, data, at: now }]
    } catch (error) {
      const code = Object.hasOwn(errors, error?.message) ? error.message : 'contract'
      if (code === 'empty' && error?.confirmedEmpty) {
        return [id, { key, code, checkedAt: now, confirmedEmpty: true }]
      }
      return [id, { key, code }]
    }
  })))
}
