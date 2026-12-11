import { randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.mjs'
import { collect, jobsFor } from './cloudflare.mjs'
import { makeSnapshot } from './snapshot.mjs'
import { demoModel, evaluateMetric, formatCompactValue, MAX_THRESHOLD, MIN_THRESHOLD, normalizeThresholds, percent, quotaMetrics, timeLabel } from './ui-model.mjs'
import { ACCOUNT_ID, cycle, windows } from './windows.mjs'

const account = 'a'.repeat(32)
const otherAccount = 'b'.repeat(32)
const free = { account, plan: 'free', paidFrom: '', paidTo: '', r2From: '', r2To: '' }
const noCredential = () => 'fixture-only-' + randomUUID()
const at = Date.parse('2026-12-09T04:00:00Z')
const month = { r2From: '2026-12-03', r2To: '2027-01-03' }
const response = (body, status = 200) => Response.json(body, { status })

function fakeRequests({ accountId = account, token = noCredential(), fail = {}, calls = [], observed = at } = {}) {
  const action = (actionType, requests, more = {}) => ({ dimensions: { actionType, ...more }, sum: { requests } })
  const snapshots = (payloadSize, storageClass, offset) => ({
    dimensions: { bucketName: 'bucket-test', storageClass, datetime: new Date(observed - offset).toISOString() },
    max: { payloadSize },
  })
  const tables = {
    Workers: ['workersInvocationsAdaptive', [{ sum: { requests: 97000 } }]],
    Pages: ['pagesFunctionsInvocationsAdaptiveGroups', [{ sum: { requests: 8000 } }]],
    D1Rows: ['d1AnalyticsAdaptiveGroups', [{ sum: { rowsRead: 3120000, rowsWritten: 46500 } }]],
    WorkerScripts: ['workersInvocationsAdaptive', [
      { dimensions: { scriptName: 'edge-api' }, sum: { requests: 96000 } },
      { dimensions: { scriptName: token }, sum: { requests: 1000 } },
    ]],
    PageScripts: ['pagesFunctionsInvocationsAdaptiveGroups', [
      { dimensions: { scriptName: 'pages-script' }, sum: { requests: 8000 } },
    ]],
    D1Databases: ['d1AnalyticsAdaptiveGroups', [
      { dimensions: { databaseId: 'test-id-1' }, sum: { rowsRead: 3020000, rowsWritten: 6500 } },
      { dimensions: { databaseId: 'test-id-2' }, sum: { rowsRead: 100000, rowsWritten: 40000 } },
    ]],
    KvOperations: ['kvOperationsAdaptiveGroups',
      [action('read', 40000), action('write', 700), action('delete', 80), action('list', 125)]],
    KvStorage: ['kvStorageAdaptiveGroups', [{
      dimensions: { namespaceId: 'namespace-test', date: new Date(observed).toISOString().slice(0, 10) },
      max: { byteCount: 450000000 },
    }]],
    R2StorageByClass: ['r2StorageAdaptiveGroups',
      [snapshots(750000000, 'Standard', 120000), snapshots(120000000, 'InfrequentAccess', 190000)]],
    R2BucketStorage: ['r2StorageAdaptiveGroups', [snapshots(900000000, null, 120000)]],
    R2OperationsByClass: ['r2OperationsAdaptiveGroups', [
      action('PutObject', 2100, { storageClass: 'Standard', actionStatus: 'success' }),
      action('GetObject', 4500, { storageClass: 'InfrequentAccess', actionStatus: 'success' }),
    ]],
    R2Operations: ['r2OperationsAdaptiveGroups', [action('PutObject', 2100), action('GetObject', 4500)]],
  }
  return async (url, init) => {
    assert.equal(init.headers.Authorization === 'Bearer ' + token, true, 'Only the generated test credential is accepted')
    assert.equal(init.redirect, 'error')
    const parsed = new URL(url)
    assert.equal(parsed.origin, 'https://api.cloudflare.com')
    assert.equal(JSON.stringify({ url, body: init.body }).includes(token), false)
    if (init.method === 'GET') {
      assert.equal(parsed.pathname === '/client/v4/accounts/' + accountId + '/d1/database', true)
      const page = Number(parsed.searchParams.get('page'))
      calls.push({ name: 'inventory', page })
      if (fail.inventory) return fail.inventory()
      return response({ success: true, errors: [], result_info: { page, per_page: 1000, total_count: 2 },
        result: [{ uuid: 'test-id-' + page, name: page === 1 ? '<b>fixture</b>' : token,
          file_size: page === 1 ? 425000000 : 100000000 }] })
    }
    assert.equal(init.method, 'POST')
    assert.equal(parsed.pathname, '/client/v4/graphql')
    const { query, variables } = JSON.parse(init.body)
    assert.equal(variables.account, accountId)
    assert.doesNotMatch(query, /mutation|accountTag: "[^"]*"/)
    const name = /^query (\w+)/.exec(query)[1]
    calls.push({ name, variables, query })
    if (fail[name]) return fail[name]()
    const [key, rows] = tables[name]
    return response({ data: { viewer: { accounts: [{ [key]: rows }] } }, errors: null })
  }
}

async function sandbox({ token, accountId = account, fail = {}, calls = [], config = free, now = () => at } = {}) {
  let fake = fakeRequests({ token, accountId, fail, calls, observed: now() })
  const host = mockHost({ capabilities: ['storage:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker({ default: (orca) => main.setupWorker(orca, {
    clock: now, fetcher: (...args) => fake(...args),
  }) }, { host })
  return { worker, host,
    configure: () => worker.request('quota.configure', { ...config, token }, { panel: 'quota' }),
    refresh: (input) => worker.request('quota.refresh', input, { panel: 'quota' }),
    replaceFetch: (next) => { fake = next },
  }
}

test('UTC daily boundary is 08:00 Taipei and a confirmed month is end-exclusive', () => {
  const before = Date.parse('2026-12-09T23:59:59Z')
  const after = before + 1000
  const prior = windows(free, before)
  const next = windows(free, after)
  assert.equal(prior.daily.end, next.daily.start)
  assert.match(timeLabel(prior.daily.end), /08:00/)
  const paid = { ...free, plan: 'paid', paidFrom: '2026-12-01', paidTo: '2027-01-01' }
  assert.equal(windows(paid, after).usage.start, Date.parse(paid.paidFrom))
  assert.equal(windows(paid, Date.parse(paid.paidTo)).usage, null)
  assert.equal(cycle('2026-02-30', '2026-03-26'), null)
  assert.equal(cycle('2026-01-10', '2026-03-10'), null)
})

test('Free and Paid Demo use independent quota types and preserve overage', () => {
  const freeDemo = demoModel('free', at)
  const freeRows = quotaMetrics(freeDemo.config, freeDemo.snapshot, at)
  const worker = freeRows.find((row) => row.id === 'workers.requests')
  assert.equal(percent(worker), '96.2%')
  assert.equal(worker.remainder, 3760)
  assert.equal(freeRows.find((row) => row.id === 'kv.write').limit, 1000)
  assert.equal(freeRows.find((row) => row.id === 'd1.largest').limit, 500000000)
  assert.equal(freeRows.find((row) => row.id === 'r2.standardStorage').unit, 'GB-month')
  const paidDemo = demoModel('paid', at)
  const paidRows = quotaMetrics(paidDemo.config, paidDemo.snapshot, at)
  const paidRequest = paidRows.find((row) => row.id === 'workers.requests')
  assert.equal(percent(paidRequest), '103.4%')
  assert.equal(paidRequest.over, 340000)
  assert.equal(paidRequest.kind, 'included')
  assert.equal(paidRows.find((row) => row.id === 'd1.storage').limit, 1e12)
  assert.equal(paidRows.find((row) => row.id === 'd1.storageIncluded').limit, 5)
  assert.equal(percent(paidRows.find((row) => row.id === 'd1.storageIncluded')), '87%')
  assert.equal(paidRows.find((row) => row.id === 'kv.storage').ratio, null)
  assert.equal(percent(paidRows.find((row) => row.id === 'kv.storageIncluded')), '76%')
})

test('unconfirmed plans show Free reference quotas and distinguish zero use from unavailable data', () => {
  const config = { ...free, plan: 'unconfirmed' }
  const snapshot = makeSnapshot(config, {
    workers: { at, data: 0 }, pages: { at, data: 101000 }, d1: { at, data: { read: 0, write: 14000 } },
    kv: { at, data: { counts: { read: 40 } } }, r2Storage: { code: 'empty' }, r2Ops: { code: 'denied' },
  }, at)
  const metrics = quotaMetrics(config, snapshot, at)
  const metric = (id) => metrics.find((row) => row.id === id)
  const worker = metric('workers.requests')
  assert.equal(worker.label, 'Pages Functions 请求')
  assert.equal(worker.limit, 100000)
  assert.equal(worker.limitLabel, 'Free 参考')
  assert.equal(worker.value, 101000)
  assert.equal(worker.over, null)
  assert.equal(worker.status.text, '仅 Pages')
  const d1 = metric('d1.read')
  assert.equal(d1.value, 0)
  assert.equal(d1.status.text, '未使用')
  assert.equal(d1.remainder, null)
  const kv = metric('kv.read')
  assert.equal(kv.value, null)
  assert.equal(kv.ratio, null)
  assert.deepEqual(kv.sample.observation, { value: 40, unit: '次' })
  assert.equal(metric('r2.current').status.text, '暂无记录')
  assert.equal(metric('r2.classA').status.text, '暂无读数')
  assert.equal(metric('r2.classA').limit, 1000000)
  assert.equal(formatCompactValue(metric('r2.standardStorage').limit, 'GB-month'), '10 GB·月')
})

test('Free view combines reconciled disjoint requests and lists applications and databases', async () => {
  const token = noCredential()
  const calls = []
  const config = { ...free, plan: 'paid', paidFrom: '2026-12-01', paidTo: '2027-01-01' }
  const { configure, refresh, host, replaceFetch } = await sandbox({ token, calls, config })
  await configure()
  const { snapshot } = await refresh({ view: 'free' })
  assert.equal(snapshot.periods.usage.start, Date.parse('2026-12-09'))
  assert.equal(snapshot.metrics['workers.requests'].value, 105000)
  assert.equal(snapshot.metrics['workers.requests'].source, 'Workers + Pages Analytics')
  assert.deepEqual(snapshot.breakdown['workers.requests'].map(({ kind, label, value }) => [kind, label, value]), [
    ['workers', 'edge-api', 96000], ['pages', 'pages-script', 8000], ['workers', '未命名', 1000],
  ])
  const read = snapshot.breakdown['d1.read'][0]
  assert.equal(read.label, '<b>fixture</b>')
  assert.equal(read.value, 3020000)
  assert.equal(read.until, windows(free, at).daily.end)
  assert.equal(snapshot.breakdown['d1.storage'][0].id, read.id)
  assert.equal(snapshot.breakdown['d1.write'][0].value, 40000)
  assert.deepEqual(snapshot.inventory.d1, { count: 2, complete: true })
  assert.ok(snapshot.breakdown['kv.storage'].length)
  assert.ok(snapshot.breakdown['r2.current'].length)
  assert.equal(JSON.stringify(snapshot).includes(token), false)
  assert.equal(JSON.stringify(host.data().storage).includes(token), false)
  assert.equal(calls.find((call) => call.name === 'D1Databases').variables.start, '2026-12-09')
  assert.match(calls.find((call) => call.name === 'PageScripts').query, /dimensions \{ scriptName \}/)

  replaceFetch(fakeRequests({ token, fail: { WorkerScripts: () => response({}, 403), D1Databases: () => response({}, 403) } }))
  const retry = (await refresh({ view: 'free' })).snapshot
  assert.equal(retry.metrics['workers.requests'].value, 105000)
  assert.equal(retry.metrics['workers.requests'].stale, true)
  assert.equal(retry.breakdown['workers.requests'].find((row) => row.kind === 'workers').stale, true)
  assert.equal(retry.breakdown['workers.requests'].find((row) => row.kind === 'pages').stale, false)
  assert.equal(retry.breakdown['d1.write'][0].stale, true)
})

test('R2 without a billing period keeps recent storage and UTC-day operations separate', async () => {
  const { configure, refresh } = await sandbox({ token: noCredential() })
  await configure()
  const { snapshot } = await refresh({ view: 'free' })
  const metric = (id) => evaluateMetric(quotaMetrics(free, snapshot, at).find((row) => row.id === id))
  assert.equal(metric('r2.current').value, 870000000)
  const operations = metric('r2.operations')
  assert.equal(operations.value, 6600)
  assert.equal(operations.sample.windowStart, windows(free, at).daily.start)
  assert.equal(operations.pct, null)
  assert.equal(operations.triggers, false)
  assert.equal(metric('r2.classA').value, null)
  assert.equal(metric('r2.classB').reset, null)
  assert.equal(metric('r2.standardStorage').triggers, false)
})

test('Workers and Pages cannot be combined when identities overlap or breakdown is truncated, but minor sampling variance on disjoint scripts still combines', async () => {
  const token = noCredential()
  const { configure, refresh, replaceFetch } = await sandbox({ token })
  await configure()
  const pages = (rows) => response({ data: { viewer: { accounts: [{ pagesFunctionsInvocationsAdaptiveGroups: rows }] } } })

  // Overlapping scriptName across Workers and Pages -> partial ('脚本重名'), never summed
  replaceFetch(fakeRequests({ token, fail: { PageScripts: () => pages([{ dimensions: { scriptName: 'edge-api' }, sum: { requests: 8000 } }]) } }))
  const overlapped = (await refresh({ view: 'free' })).snapshot
  assert.equal(overlapped.metrics['workers.requests'].value, 97000)
  assert.equal(overlapped.metrics['workers.requests'].quality, 'partial')
  assert.equal(overlapped.metrics['workers.requests'].partialReason, 'overlap')

  // Truncated PageScripts (>=100 items) while both sources are active -> cannot rule out overlap
  const hundredPages = Array.from({ length: 100 }, (_, i) => ({ dimensions: { scriptName: 'page-' + i }, sum: { requests: 80 } }))
  replaceFetch(fakeRequests({ token, fail: { PageScripts: () => pages(hundredPages) } }))
  const truncated = (await refresh({ view: 'free' })).snapshot
  assert.equal(truncated.metrics['workers.requests'].value, 97000)
  assert.equal(truncated.metrics['workers.requests'].quality, 'partial')
  assert.equal(truncated.metrics['workers.requests'].partialReason, 'unverified_overlap')

  // Complete non-truncated disjoint script lists with independent sampling variance (7999 vs 8000) -> reliable account aggregates combine
  replaceFetch(fakeRequests({ token, fail: { PageScripts: () => pages([{ dimensions: { scriptName: 'separate' }, sum: { requests: 7999 } }]) } }))
  const sampled = (await refresh({ view: 'free' })).snapshot
  assert.equal(sampled.metrics['workers.requests'].value, 105000)
  assert.equal(sampled.metrics['workers.requests'].quality, 'estimate')
  assert.equal(sampled.metrics['workers.requests'].source, 'Workers + Pages Analytics')
})

test('month history uses account data, respects retention and preserves the day cache', async () => {
  const token = noCredential()
  const calls = []
  const { configure, refresh, worker, host } = await sandbox({ token, calls })
  const history = (product, month) => worker.request('quota.history', { product, month }, { panel: 'quota' })
  assert.equal((await history('d1', '2026-12')).code, 'unconfigured')
  await configure()
  await refresh({ view: 'free' })
  const storageBefore = JSON.stringify(host.data().storage)

  const db = (await history('d1', '2026-11')).history
  assert.equal(db.start, Date.parse('2026-11-09'))
  assert.equal(db.end, Date.parse('2026-12-01'))
  assert.equal(db.coverage, 'partial')
  assert.equal(db.rows[0].label, '<b>fixture</b>')
  assert.deepEqual(db.totals, { read: 3120000, write: 46500 })
  const dbQuery = calls.findLast((call) => call.name === 'D1Rows')
  assert.equal(dbQuery.variables.start, '2026-11-09')
  assert.equal(dbQuery.variables.end, '2026-11-30')

  const workers = (await history('workers', '2026-12')).history
  assert.equal(workers.totals.requests, 105000)
  assert.equal(workers.end, at)
  assert.equal(workers.coverage, 'complete')
  assert.equal((await history('kv', '2026-12')).history.totals.write, 700)
  assert.equal((await history('kv', '2026-10')).code, 'historyUnavailable')
  assert.equal((await history('r2', '2026-12')).code, 'r2CycleUnknown')
  assert.equal((await history('constructor', '2026-12')).code, 'invalidMonth')
  assert.equal(JSON.stringify(host.data().storage), storageBefore)
})

test('monthly history reconciles official totals, honest breakdown fallbacks, zeros, truncation, overlap, and empty months', async () => {
  const token = noCredential()
  const { configure, refresh, worker, host, replaceFetch } = await sandbox({ token })
  const history = (product, month) => worker.request('quota.history', { product, month }, { panel: 'quota' })
  await configure()
  await refresh({ view: 'free' })
  const storageBefore = JSON.stringify(host.data().storage)

  const gql = (key, rows) => response({ data: { viewer: { accounts: [{ [key]: rows }] } }, errors: null })

  // 1. Official single-source Workers total when Pages has no invocations (empty)
  replaceFetch(fakeRequests({ token, fail: {
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const workersOnly = (await history('workers', '2026-12')).history
  assert.equal(workersOnly.totals.requests, 97000)
  assert.equal(workersOnly.coverage, 'complete')
  assert.equal(workersOnly.summary.mode, 'official')
  assert.equal(workersOnly.summary.scope, 'workers')
  assert.equal(workersOnly.summary.partial, false)

  // 2. Account aggregate missing (rate limited) while WorkerScripts breakdown succeeded -> breakdown sum
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => response({}, 429),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const fallbackWorkers = (await history('workers', '2026-12')).history
  assert.equal(fallbackWorkers.totals.requests, 97000)
  assert.equal(fallbackWorkers.coverage, 'partial')
  assert.equal(fallbackWorkers.summary.mode, 'breakdown')
  assert.equal(fallbackWorkers.summary.scope, 'workers')
  assert.equal(fallbackWorkers.summary.partial, true)
  assert.equal(fallbackWorkers.summary.truncated, false)

  // 3. Account aggregate missing AND breakdown truncated at 100 scripts -> scoped partial breakdown sum
  const hundredScripts = Array.from({ length: 100 }, (_, i) => ({
    dimensions: { scriptName: 'worker-' + i }, sum: { requests: 10 },
  }))
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => response({}, 503),
    WorkerScripts: () => gql('workersInvocationsAdaptive', hundredScripts),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const truncatedFallback = (await history('workers', '2026-12')).history
  assert.equal(truncatedFallback.totals.requests, 1000)
  assert.equal(truncatedFallback.coverage, 'partial')
  assert.equal(truncatedFallback.summary.mode, 'breakdown')
  assert.equal(truncatedFallback.summary.truncated, true)
  assert.equal(truncatedFallback.summary.partial, true)
  assert.match(truncatedFallback.summary.reason, /前 100 项/)

  // 4. Both sources have disjoint breakdowns while Workers aggregate failed -> sums both breakdowns without double counting
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => response({}, 429),
  } }))
  const disjointFallback = (await history('workers', '2026-12')).history
  assert.equal(disjointFallback.totals.requests, 105000)
  assert.equal(disjointFallback.coverage, 'partial')
  assert.equal(disjointFallback.summary.mode, 'breakdown')
  assert.equal(disjointFallback.summary.scope, 'both')

  // 5. Overlapping scriptName across Workers and Pages -> never adds them together
  replaceFetch(fakeRequests({ token, fail: {
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', [
      { dimensions: { scriptName: 'edge-api' }, sum: { requests: 8000 } },
    ]),
  } }))
  const overlapped = (await history('workers', '2026-12')).history
  assert.equal(overlapped.totals.requests, null)
  assert.equal(overlapped.coverage, 'partial')
  assert.equal(overlapped.summary.mode, 'overlap')
  assert.deepEqual(overlapped.summary.bySource, { workers: 97000, pages: 8000 })

  // 6. Workers official total succeeded while Pages failed (403) -> single_source partial, never full account total
  replaceFetch(fakeRequests({ token, fail: {
    Pages: () => response({}, 403),
    PageScripts: () => response({}, 403),
  } }))
  const singleSource = (await history('workers', '2026-12')).history
  assert.equal(singleSource.totals.requests, 97000)
  assert.equal(singleSource.coverage, 'partial')
  assert.equal(singleSource.summary.mode, 'single_source')
  assert.equal(singleSource.summary.partial, true)
  assert.equal(singleSource.summary.otherSource, 'denied')

  // 7. Valid zero usage is preserved as 0 (not null or empty)
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => gql('workersInvocationsAdaptive', [{ sum: { requests: 0 } }]),
    WorkerScripts: () => gql('workersInvocationsAdaptive', []),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const zeroMonth = (await history('workers', '2026-12')).history
  assert.equal(zeroMonth.totals.requests, 0)
  assert.equal(zeroMonth.coverage, 'complete')
  assert.equal(zeroMonth.summary.mode, 'official')

  // 8. Completely empty month (all empty) -> coverage 'none', mode 'empty'
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => gql('workersInvocationsAdaptive', []),
    WorkerScripts: () => gql('workersInvocationsAdaptive', []),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const emptyMonth = (await history('workers', '2026-12')).history
  assert.equal(emptyMonth.totals.requests, null)
  assert.equal(emptyMonth.rows.length, 0)
  assert.equal(emptyMonth.coverage, 'none')
  assert.equal(emptyMonth.summary.mode, 'empty')

  // 9. All queries rate-limited -> returns error code
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => response({}, 429),
    WorkerScripts: () => response({}, 429),
    Pages: () => response({}, 429),
    PageScripts: () => response({}, 429),
  } }))
  assert.deepEqual(await history('workers', '2026-12'), { code: 'rate' })

  // 10. D1 aggregate missing while D1Databases breakdown succeeded -> breakdown sum
  replaceFetch(fakeRequests({ token, fail: {
    D1Rows: () => response({}, 429),
  } }))
  const d1Fallback = (await history('d1', '2026-12')).history
  assert.deepEqual(d1Fallback.totals, { read: 3120000, write: 46500 })
  assert.equal(d1Fallback.coverage, 'partial')
  assert.equal(d1Fallback.summary.mode, 'breakdown')
  assert.equal(d1Fallback.summary.partial, true)

  // Day cache remains completely untouched by history queries
  assert.equal(JSON.stringify(host.data().storage), storageBefore)
})

test('R2 history uses a confirmed billing period and cancels when the account disconnects', async () => {
  const token = noCredential()
  const calls = []
  const { configure, worker, replaceFetch } = await sandbox({ token, calls, config: { ...free, ...month } })
  const history = () => worker.request('quota.history', { product: 'r2', month: '2026-12' }, { panel: 'quota' })
  await configure()
  const { history: ledger } = await history()
  assert.equal(ledger.start, Date.parse(month.r2From))
  assert.equal(ledger.end, at)
  assert.equal(ledger.coverage, 'partial')
  assert.deepEqual(ledger.totals, { classA: 2100, classB: 0, standardStorage: null })
  assert.equal(calls.find((call) => call.name === 'R2OperationsByClass').variables.start, '2026-12-03T00:00:00.000Z')

  let started
  let observed
  const entered = new Promise((resolve) => { started = resolve })
  replaceFetch(async (_url, { signal }) => {
    observed = signal
    started()
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const pending = history()
  await entered
  await worker.request('quota.disconnect')
  assert.equal(observed.aborted, true)
  assert.equal((await pending).code, 'superseded')
})

test('reminder thresholds are bounded (1-100), persistent, preserve legacy 10-100 values and stay independent of connection settings', async () => {
  const token = noCredential()
  const { configure, host, worker } = await sandbox({ token })
  await configure()
  const initial = await worker.request('quota.state')
  assert.deepEqual(Object.values(initial.thresholds), [80, 80, 80, 80, 80, 80])

  // Reject out-of-range, non-integer, string, and missing threshold payloads
  for (const bad of [
    { ...initial.thresholds, kvOps: 0 },
    { ...initial.thresholds, kvOps: -1 },
    { ...initial.thresholds, kvOps: 101 },
    { ...initial.thresholds, workers: 1.5 },
    { ...initial.thresholds, d1Ops: '1' },
    { ...initial.thresholds, r2: null },
    { workers: 1 },
  ]) {
    assert.deepEqual(await worker.request('quota.setThresholds', bad), { code: 'invalidThresholds' })
  }
  assert.deepEqual((await worker.request('quota.state')).thresholds, initial.thresholds)

  // Support 1%-100% integers including 1%, 5%, 100%, and legacy 10%-100% values
  const next = { workers: 1, d1Ops: 5, d1Storage: 10, kvOps: 100, kvStorage: 95, r2: 40 }
  assert.deepEqual(await worker.request('quota.setThresholds', next), { thresholds: next })
  assert.deepEqual((await worker.request('quota.state')).config, initial.config)
  assert.deepEqual((await worker.request('quota.state')).thresholds, next)
  assert.deepEqual(host.data().storage['quota.thresholds'], next)

  // Restart / remount worker with the same storage preserves both 1% and legacy 10-100 thresholds
  const restarted = await mountWorker({ default: (orca) => main.setupWorker(orca, { clock: () => at }) }, { host })
  assert.deepEqual((await restarted.request('quota.state')).thresholds, next)
  await restarted.deactivate()

  await worker.request('quota.disconnect')
  assert.deepEqual((await worker.request('quota.state')).thresholds, next)
})

test('1% threshold triggers attention only on comparable current readings above 1% without becoming an overage', () => {
  assert.equal(MIN_THRESHOLD, 1)
  assert.equal(MAX_THRESHOLD, 100)
  assert.deepEqual(normalizeThresholds({ workers: 1, d1Ops: 0, d1Storage: 105, kvOps: '', kvStorage: null, r2: 10 }), {
    workers: 1, d1Ops: 1, d1Storage: 100, kvOps: 80, kvStorage: 80, r2: 10,
  })

  const makeEval = (samples, plan = 'free', thresholds = { workers: 1, d1Ops: 1, d1Storage: 1, kvOps: 1, kvStorage: 1, r2: 1 }) => {
    const snap = makeSnapshot(free, samples, at)
    return (id) => evaluateMetric(quotaMetrics({ ...free, plan }, snap, at, { freeView: true }).find((r) => r.id === id), thresholds)
  }

  // Exact 1% and >1% trigger alert (NOT 'over'), while <1% and 0% stay normal
  const freeEval = makeEval({
    sharedRequests: { at, data: 1000 }, // exact 1.0% of 100,000
    d1: { at, data: { read: 49999, write: 1500 } }, // read 0.99998% (<1%), write 1.5% (>1%)
    kv: { at, data: { counts: { read: 50000, list: 0 } } }, // read is request-only obs; list is 0%
    d1Inventory: { at, data: { totalBytes: 100e6, largest: 100e6, complete: true, synchronized: false, items: [] } }, // partial capacity
  })
  const w = freeEval('workers.requests')
  assert.equal(w.triggers, true)
  assert.equal(w.code, 'alert')
  assert.equal(w.tag, '需关注')

  const d1Read = freeEval('d1.read')
  assert.equal(d1Read.triggers, false)
  assert.equal(d1Read.code, 'ok')

  const d1Write = freeEval('d1.write')
  assert.equal(d1Write.triggers, true)
  assert.equal(d1Write.code, 'alert')
  assert.equal(d1Write.tag, '需关注')

  assert.equal(freeEval('kv.read').triggers, false)
  assert.equal(freeEval('kv.list').triggers, false)
  assert.equal(freeEval('d1.storage').triggers, false)
  assert.equal(freeEval('d1.storage').code, 'partial')

  // Unconfirmed / Paid reference readings >=1% enter attention as refAlert (NOT 'over'), while <1% stay reference
  for (const plan of ['unconfirmed', 'paid']) {
    const exactOne = makeEval({ sharedRequests: { at, data: 1000 } }, plan)
    assert.equal(exactOne('workers.requests').triggers, true)
    assert.equal(exactOne('workers.requests').code, 'refAlert')
    assert.equal(exactOne('workers.requests').tag, '参考提醒')
    assert.equal(exactOne('workers.requests').threshold, 1)

    const aboveOne = makeEval({
      sharedRequests: { at, data: 1200 }, // 1.2%
      d1: { at, data: { read: 45000, write: 1200 } }, // read 0.9% (<1%), write 1.2% (>=1%)
      kv: { at, data: { counts: { read: 50000, list: 5 } } }, // read is request-only obs; list is 0.5% (<1%)
      d1Inventory: { at, data: { totalBytes: 100e6, largest: 100e6, complete: true, synchronized: false, items: [] } }, // partial capacity
    }, plan)
    const refW = aboveOne('workers.requests')
    assert.equal(refW.triggers, true)
    assert.equal(refW.code, 'refAlert')
    assert.equal(refW.tag, '参考提醒')
    assert.equal(aboveOne('d1.read').triggers, false)
    assert.equal(aboveOne('d1.read').code, 'reference')
    assert.equal(aboveOne('d1.read').tag, '')
    assert.equal(aboveOne('d1.write').triggers, true)
    assert.equal(aboveOne('d1.write').code, 'refAlert')
    assert.equal(aboveOne('d1.write').tag, '参考提醒')
    assert.equal(aboveOne('kv.read').triggers, false)
    assert.equal(aboveOne('kv.list').triggers, false)
    assert.equal(aboveOne('d1.storage').triggers, false)
    assert.equal(aboveOne('d1.storage').code, 'partial')

    const belowOne = makeEval({ sharedRequests: { at, data: 900 } }, plan) // 0.9%
    assert.equal(belowOne('workers.requests').triggers, false)
    assert.equal(belowOne('workers.requests').code, 'reference')
    assert.equal(belowOne('workers.requests').tag, '')

    // Floating-point exact boundary (29,000 / 100,000 = 28.999999999999996%) still triggers at 29%
    const exact29 = makeEval({ sharedRequests: { at, data: 29000 } }, plan, { workers: 29 })
    assert.equal(exact29('workers.requests').triggers, true)
    assert.equal(exact29('workers.requests').code, 'refAlert')
  }
})

test('reference alerts respect priority below confirmed Free/R2 alerts and exclude cached, stale, partial, missing and KV request-only data', () => {
  const thresholds = { workers: 1, d1Ops: 1, d1Storage: 1, kvOps: 1, kvStorage: 1, r2: 1 }
  const evalPlan = (config, samples, opts = {}) => {
    const snap = makeSnapshot({ ...free, ...config, plan: 'free' }, samples, at)
    if (opts.cached) snap.cached = true
    if (opts.staleId) snap.metrics[opts.staleId].stale = true
    const metrics = quotaMetrics({ ...free, ...config }, snap, opts.now ?? at, { freeView: true })
    return (id) => evaluateMetric(metrics.find((row) => row.id === id), opts.thresholds ?? thresholds)
  }

  // Reference 100% ('达参考') and >100% ('超参考') still trigger refAlert, NEVER 'over'
  for (const plan of ['unconfirmed', 'paid']) {
    const atRef100 = evalPlan({ plan }, { sharedRequests: { at, data: 100000 } })('workers.requests')
    assert.equal(atRef100.triggers, true)
    assert.equal(atRef100.code, 'refAlert')
    assert.equal(atRef100.tag, '达参考')

    const overRef = evalPlan({ plan }, { sharedRequests: { at, data: 105000 } })('workers.requests')
    assert.equal(overRef.triggers, true)
    assert.equal(overRef.code, 'refAlert')
    assert.equal(overRef.tag, '超参考')

    // Cached reference snapshot must NOT trigger attention
    const cachedRef = evalPlan({ plan }, { sharedRequests: { at, data: 5000 } }, { cached: true })('workers.requests')
    assert.equal(cachedRef.triggers, false)
    assert.equal(cachedRef.code, 'reference')
    assert.equal(cachedRef.threshold, null)

    // Stale, next-day, partial, missing, and KV request-only must NOT trigger attention
    const staleRef = evalPlan({ plan }, { sharedRequests: { at, data: 5000 } }, { staleId: 'workers.requests' })('workers.requests')
    assert.equal(staleRef.triggers, false)
    assert.equal(staleRef.code, 'stale')

    const rolledOver = evalPlan({ plan }, { sharedRequests: { at, data: 5000 } }, { now: windows(free, at).daily.end + 1000 })('workers.requests')
    assert.equal(rolledOver.triggers, false)

    const partialWorkers = evalPlan({ plan }, { workers: { at, data: 5000 }, pages: { code: 'denied' } })('workers.requests')
    assert.equal(partialWorkers.triggers, false)
    assert.equal(partialWorkers.code, 'partial')

    const noData = evalPlan({ plan }, { workers: { code: 'empty' }, pages: { code: 'empty' }, kv: { at, data: { counts: { read: 95000 } } } })
    assert.equal(noData('workers.requests').triggers, false)
    assert.equal(noData('kv.read').triggers, false)
    assert.equal(noData('r2.classA').triggers, false)
  }

  // Multi-metric priority: Free hard over (rank 5) > confirmed Free/R2 alert (rank 4) > refAlert (rank 3) > ok (rank 2) > stale (rank 1) > reference below threshold (rank 0)
  const freeOver = evalPlan({ plan: 'free' }, {
    d1Inventory: { at, data: { totalBytes: 6e9, largest: 600e6, complete: true, synchronized: true } },
    sharedRequests: { at, data: 1200 },
    d1: { at, data: { read: 45000, write: 0 } },
  })
  const mixedUnconfirmed = evalPlan({ plan: 'unconfirmed', ...month }, {
    sharedRequests: { at, data: 105000 }, // refAlert ('超参考')
    d1: { at, data: { read: 45000, write: 1200 } }, // read 0.9% reference, write 1.2% refAlert
    r2Ops: { at, data: { complete: true, classified: { StandardA: 20000 }, items: [] } }, // confirmed R2 2% -> alert
  })
  const overM = freeOver('d1.storage')
  const freeAlertM = freeOver('workers.requests')
  const r2AlertM = mixedUnconfirmed('r2.classA')
  const refOverM = mixedUnconfirmed('workers.requests')
  const refAlertM = mixedUnconfirmed('d1.write')
  const okM = freeOver('d1.read')
  const refBelowM = mixedUnconfirmed('d1.read')

  assert.equal(overM.code, 'over')
  assert.equal(freeAlertM.code, 'alert')
  assert.equal(r2AlertM.code, 'alert')
  assert.equal(refOverM.code, 'refAlert')
  assert.equal(refAlertM.code, 'refAlert')
  assert.equal(okM.code, 'ok')
  assert.equal(refBelowM.code, 'reference')
  assert.ok(overM.rank > freeAlertM.rank)
  assert.equal(freeAlertM.rank, r2AlertM.rank)
  assert.ok(r2AlertM.rank > refOverM.rank)
  assert.equal(refOverM.rank, refAlertM.rank)
  assert.ok(refAlertM.rank > okM.rank)
  assert.ok(okM.rank > refBelowM.rank)
})

test('D1 rows preserve honest labelKind distinguishing inventory names from Analytics database IDs', async () => {
  const token = noCredential()
  const { configure, refresh } = await sandbox({ token })
  await configure()
  const { snapshot } = await refresh({ view: 'free' })
  assert.equal(snapshot.breakdown['d1.read'][0].labelKind, 'name')
  assert.equal(snapshot.breakdown['d1.storage'][0].labelKind, 'name')
  // Second DB in fakeRequests had its name redacted to '未命名' (token match)
  const unnamedStorage = snapshot.breakdown['d1.storage'].find((row) => row.label === '未命名')
  assert.equal(unnamedStorage.labelKind, 'unnamed')

  // Analytics-only D1 storage (browser OAuth) keeps labelKind: 'id'
  const uuid = '12345678-1234-1234-1234-1234567890ab'
  const readings = await collect(jobsFor(free, at, { breakdown: true }), {
    account, token, now: at, signal: new AbortController().signal, analyticsStorage: true,
    fetcher: async (url, init) => {
      const { query } = JSON.parse(init.body)
      const qName = /^query (\w+)/.exec(query)[1]
      const dataset = /\{ ([A-Za-z0-9]+)\(limit:/.exec(query)[1]
      const rows = qName === 'D1Storage'
        ? [{ dimensions: { databaseId: uuid, datetime: new Date(at - 60000).toISOString() }, max: { databaseSizeBytes: 50e6 } }]
        : qName === 'D1Databases'
          ? [{ dimensions: { databaseId: uuid }, sum: { rowsRead: 1200, rowsWritten: 30 } }]
          : []
      return response({ data: { viewer: { accounts: [{ [dataset]: rows }] } }, errors: null })
    },
  })
  const analyticsSnap = makeSnapshot(free, readings, at)
  assert.equal(analyticsSnap.breakdown['d1.storage'][0].label, '数据库 12345678')
  assert.equal(analyticsSnap.breakdown['d1.storage'][0].labelKind, 'id')
  assert.equal(analyticsSnap.breakdown['d1.read'][0].label, '数据库 12345678')
  assert.equal(analyticsSnap.breakdown['d1.read'][0].labelKind, 'id')
})

test('reminders require a matching, current, non-stale quota reading', () => {
  const snapshot = makeSnapshot(free, {
    sharedRequests: { at, data: 87500 }, d1: { at, data: { read: 4000000, write: 0 } },
    kv: { at, data: { counts: { read: 104000 } } }, r2Storage: { at, data: { observedBytes: 20e9, items: [] } },
  }, at)
  const evaluate = (id, thresholds, currentTime = at) => evaluateMetric(
    quotaMetrics(free, snapshot, currentTime).find((row) => row.id === id), thresholds)
  assert.equal(evaluate('workers.requests', { workers: 80 }).triggers, true)
  assert.equal(evaluate('workers.requests', { workers: 90 }).triggers, false)
  assert.equal(evaluate('d1.read', { d1Ops: 80 }).triggers, true)
  assert.equal(evaluate('d1.write', { d1Ops: 10 }).triggers, false)
  assert.equal(evaluate('kv.read', { kvOps: 10 }).triggers, false)
  assert.equal(evaluate('r2.standardStorage', { r2: 10 }).triggers, false)
  const nextDay = windows(free, at).daily.end + 1000
  assert.equal(evaluate('workers.requests', { workers: 80 }, nextDay).triggers, false)
  snapshot.metrics['workers.requests'].stale = true
  assert.equal(evaluate('workers.requests', { workers: 80 }).triggers, false)
})

test('daily plan references and partial or stale capacity never masquerade as overages', () => {
  const samples = {
    sharedRequests: { at, data: 105000 },
    d1Inventory: { at, data: { totalBytes: 6e9, largest: 600e6, complete: true, synchronized: true } },
    kvStorage: { at, data: { bytes: 2e9, observedAt: at - 60000, items: [] } },
    r2Storage: { at, data: { observedBytes: 20e9, items: [
      { value: 20e9, unit: 'GB', observedAt: at - 300000 },
      { value: 0, unit: 'GB', observedAt: at - 60000 },
    ] } },
  }
  const snapshot = makeSnapshot(free, samples, at)
  const metric = (id, plan = 'free', snap = snapshot, now = at) => evaluateMetric(
    quotaMetrics({ ...free, plan }, snap, now, { freeView: true }).find((row) => row.id === id))
  assert.equal(metric('workers.requests').tag, '估算越线')
  assert.equal(metric('workers.requests').triggers, true)
  assert.equal(metric('d1.storage').code, 'over')
  for (const plan of ['unconfirmed', 'paid']) {
    assert.equal(metric('workers.requests', plan).tag, '超参考')
    assert.equal(metric('workers.requests', plan).pct, 105)
    assert.equal(metric('workers.requests', plan).triggers, true)
    assert.equal(metric('workers.requests', plan).code, 'refAlert')
    assert.equal(metric('d1.storage', plan).tag, '超参考')
    assert.equal(metric('d1.storage', plan).code, 'refAlert')
  }
  samples.d1Inventory.data.synchronized = false
  samples.d1Inventory.data.items = [
    { value: 600e6, unit: 'GB', observedAt: at - 180000 },
    { value: 560e6, unit: 'GB', observedAt: at - 60000 },
  ]
  const partial = makeSnapshot(free, samples, at)
  for (const [id, value] of [['d1.storage', 6e9], ['d1.largest', 600e6], ['kv.storage', 2e9], ['r2.current', 20e9]]) {
    const row = metric(id, 'free', partial)
    assert.equal(row.value, value)
    assert.equal(row.pct, null)
    assert.equal(row.code, 'partial')
    assert.equal(row.triggers, false)
  }
  assert.equal(metric('d1.storage', 'free', partial).sample.observedFrom, at - 180000)
  assert.equal(metric('r2.current', 'free', partial).sample.observedTo, at - 60000)
  const rollover = metric('d1.storage', 'free', partial, windows(free, at).daily.end)
  assert.equal(rollover.value, 6e9)
  assert.equal(rollover.code, 'stale')
  assert.equal(rollover.triggers, false)
})

test('Paid GB observations never drive monthly storage, which requires verified GB-month for the full cycle', () => {
  const config = { ...free, ...month, plan: 'paid', paidFrom: '2026-12-01', paidTo: '2027-01-01' }
  const periods = windows(config, at)
  const samples = {
    d1Inventory: { at, data: { totalBytes: 6.23e9, largest: 3.4e9, complete: true, items: [], count: 2 } },
    kvStorage: { at, data: { bytes: 1.45e9, items: [] } },
    workers: { at, data: 10_340_000 },
    d1: { at, data: { read: 5e9, write: 1e7 } },
    kv: { at, data: { counts: { list: 1e5 } } },
    r2Ops: { at, data: { complete: true, classified: { StandardA: 1e5 }, items: [] } },
  }
  const snapshot = makeSnapshot(config, samples, at)
  const metric = (id, state = config) => quotaMetrics(state, snapshot, at).find((row) => row.id === id)
  assert.equal(metric('d1.storage').unit, 'GB')
  assert.equal(metric('d1.storage').value, 6.23e9)
  assert.equal(metric('d1.storage').ratio, 0.00623)
  assert.equal(metric('d1.largest').limit, 10e9)
  assert.equal(metric('kv.storage').value, 1.45e9)
  assert.equal(metric('kv.storage').limit, null)
  assert.equal(metric('kv.storage').ratio, null)
  assert.equal(metric('kv.storage', free).limit, 1e9)
  assert.equal(metric('kv.storage', free).kind, 'hard')
  assert.equal(metric('workers.requests').unit, '次')
  assert.equal(metric('workers.requests').value, 10_340_000)
  assert.equal(metric('workers.requests').over, null)
  assert.equal(metric('d1.read').unit, '行')
  assert.equal(metric('d1.read').ratio, 0.2)
  assert.equal(metric('kv.list').unit, '次')
  assert.equal(metric('kv.list').ratio, 0.1)
  assert.equal(metric('r2.classA').unit, '次')
  assert.equal(metric('r2.classA').ratio, 0.1)

  for (const [id, period, included] of [
    ['d1.storageIncluded', periods.paid, 5], ['kv.storageIncluded', periods.paid, 1],
    ['r2.standardStorage', periods.r2, 10],
  ]) {
    const expected = { unit: 'GB-month', limit: included, ratio: null, over: null,
      remainder: null, status: { level: 'unknown', text: '暂无读数', rank: 0 } }
    const summarize = ({ unit, limit, ratio, over, remainder, status }) => ({ unit, limit, ratio, over, remainder, status })
    assert.deepEqual(summarize(metric(id)), expected)
    const matching = { value: included + 2, quality: 'billing', unit: 'GB-month',
      windowStart: period.start, windowEnd: period.end }
    const bad = [
      { unit: 'GB', value: 6.23e9 }, { quality: 'estimate' },
      { windowStart: period.start + 86_400_000 }, { windowEnd: period.end + 86_400_000 },
      { windowStart: null, windowEnd: null },
    ]
    for (const mismatch of bad) {
      snapshot.metrics[id] = { ...matching, ...mismatch }
      assert.deepEqual(summarize(metric(id)), expected)
    }
    snapshot.metrics[id] = matching
    assert.equal(metric(id).over, 2)
    assert.equal(metric(id).status.text, '超出包含量')
  }
})

test('unconfigured real request stays empty and does not call Cloudflare', async () => {
  const calls = []
  const { worker, refresh, host } = await sandbox({ token: noCredential(), calls })
  assert.equal((await worker.request('quota.state')).configured, false)
  assert.deepEqual(await refresh(), { code: 'unconfigured' })
  assert.equal(calls.length, 0)
  assert.deepEqual(host.data().storage, {})
  assert.deepEqual(worker.logs, [])
})

test('real reads use fixed account-scoped operations and redact all returned and cached labels', async () => {
  const token = noCredential()
  const calls = []
  const { worker, host, configure, refresh } = await sandbox({ token, calls, config: { ...free, ...month } })
  assert.equal((await configure()).configured, true)
  const { snapshot } = await refresh()
  assert.equal(host.data().secrets.connection.includes(token), true)
  assert.equal(JSON.stringify(host.data().storage).includes(token), false)
  assert.equal(JSON.stringify(snapshot).includes(token), false)
  assert.equal(JSON.stringify(await worker.request('quota.state')).includes(token), false)
  assert.deepEqual(worker.logs, [])
  assert.deepEqual(worker.refusals, [])
  assert.equal(snapshot.metrics['workers.requests'].value, 97000)
  assert.equal(snapshot.metrics['workers.requests'].quality, 'partial')
  assert.equal(snapshot.details.workers[1].value, 8000)
  assert.equal(snapshot.metrics['d1.read'].value, 3120000)
  assert.equal(snapshot.metrics['d1.storage'].value, 525000000)
  assert.equal(snapshot.metrics['d1.largest'].value, 425000000)
  assert.equal(snapshot.metrics['kv.read'].value, null)
  assert.equal(snapshot.metrics['kv.list'].value, 125)
  assert.equal(snapshot.metrics['kv.storage'].value, 450000000)
  assert.equal(snapshot.metrics['r2.standardStorage'].value, null)
  assert.equal(snapshot.metrics['r2.current'].value, 870000000)
  assert.equal(snapshot.metrics['r2.classA'].value, 2100)
  assert.equal(snapshot.metrics['r2.iaB'].value, 4500)
  assert.equal(snapshot.details.r2.some((item) => item.label.endsWith(' · IA')), true)
  assert.equal(calls.find((call) => call.name === 'D1Rows').variables.start, '2026-12-09')
  assert.equal(calls.find((call) => call.name === 'R2OperationsByClass').variables.start, '2026-12-03T00:00:00.000Z')
  assert.equal(calls.find((call) => call.name === 'Workers').variables.end, '2026-12-09T04:00:00.000Z')
  assert.ok(calls.find((call) => call.name === 'Workers').query.includes('datetime_lt'))
  assert.equal(calls.filter((call) => call.name === 'inventory').length, 2)
})

test('403, malformed decimals, empty groups and R2 class fallback remain isolated', async () => {
  const token = noCredential()
  const { configure, refresh } = await sandbox({ token, fail: {
    Pages: () => response({}, 403),
    D1Rows: () => response({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [{ sum: {
      rowsRead: '4', rowsWritten: 0,
    } }] }] } } }),
    KvOperations: () => response({ data: { viewer: { accounts: [{ kvOperationsAdaptiveGroups: [] }] } } }),
    R2StorageByClass: () => response({ errors: [{ message: 'Cannot query field storageClass ' + token }] }),
    R2OperationsByClass: () => response({ errors: [{ message: 'Cannot query field storageClass' }] }),
  } })
  await configure()
  const { snapshot } = await refresh()
  assert.equal(snapshot.metrics['workers.requests'].value, 97000)
  assert.equal(snapshot.details.workers[1].value, null)
  assert.match(snapshot.details.workers[1].note, /权限/)
  assert.equal(snapshot.metrics['d1.read'].value, null)
  assert.equal(snapshot.metrics['kv.list'].value, null)
  assert.equal(snapshot.metrics['r2.classA'].value, null)
  assert.ok(snapshot.details.r2.some((item) => item.label.endsWith(' · 类别未确认')))
  assert.ok(snapshot.details.r2.some((item) => item.label === 'PutObject'))
  assert.equal(JSON.stringify(snapshot).includes(token), false)
})

test('monthly and UTC daily caches keep only matches and reset after account or plan changes', async () => {
  let clock = at
  const token = noCredential()
  const { worker, configure, refresh, host, replaceFetch } = await sandbox({
    token, config: { ...free, ...month }, now: () => clock,
  })
  await configure()
  await refresh()
  clock += 1000
  replaceFetch(async () => response({}, 429))
  let snapshot = (await refresh()).snapshot
  assert.equal(snapshot.metrics['d1.read'].value, 3120000)
  assert.equal(snapshot.metrics['d1.read'].stale, true)
  assert.match(snapshot.metrics['d1.read'].note, /受限/)
  assert.equal(snapshot.metrics['r2.classA'].stale, true)

  clock = Date.parse('2026-12-10T00:00:01Z')
  snapshot = (await refresh()).snapshot
  assert.equal(snapshot.metrics['d1.read'].value, null)
  assert.equal(snapshot.metrics['r2.classA'].value, 2100)
  assert.equal(snapshot.metrics['r2.classA'].stale, true)

  assert.deepEqual(await worker.request('quota.configure', { ...free, account: otherAccount, token: '' }),
    { code: 'tokenRequired' })
  assert.equal((await worker.request('quota.configure', { ...free, plan: 'paid', token: '' })).configured, true)
  const reply = await refresh()
  assert.equal(reply.snapshot.metrics['workers.requests'].value, null)
  assert.match(reply.snapshot.metrics['workers.requests'].note, /Paid 账期/)
  assert.equal(reply.snapshot.metrics['r2.classA'].value, null)
  assert.equal((await worker.request('quota.configure', { ...free, account: otherAccount, token })).configured, true)
  assert.equal((await refresh()).snapshot.metrics['d1.read'].value, null)
  assert.equal((await worker.request('quota.disconnect')).configured, false)
  assert.equal(await host.data().secrets.connection, undefined)
  assert.equal((await refresh()).code, 'unconfigured')
  assert.deepEqual(host.data().storage, {})
})

test('simultaneous refreshes share a batch and cannot repopulate after disconnect', async () => {
  const token = noCredential()
  const { worker, configure, refresh, host, replaceFetch } = await sandbox({ token })
  await configure()
  let release
  let started
  const wait = new Promise((resolve) => { release = resolve })
  const firstCall = new Promise((resolve) => { started = resolve })
  const calls = []
  const fetcher = fakeRequests({ calls, token })
  replaceFetch(async (...args) => {
    started()
    await wait
    return fetcher(...args)
  })
  const one = refresh()
  const two = refresh()
  await firstCall
  release()
  assert.deepEqual(await one, await two)
  assert.equal(calls.filter((call) => call.name === 'Workers').length, 1)

  const pending = refresh()
  await worker.request('quota.disconnect')
  assert.ok(['superseded', 'unconfigured'].includes((await pending).code))
  assert.deepEqual(host.data().storage, {})
})

test('state exposes compatible cached reads before refresh and after failure, scoped to the selected account and window', async () => {
  const token = noCredential()
  let clock = at
  const { configure, worker, refresh, replaceFetch } = await sandbox({ token, now: () => clock })
  const view = { view: 'free' }
  const state = () => worker.request('quota.state', view)
  await configure()
  assert.equal((await state()).snapshot, null)
  const first = (await refresh(view)).snapshot
  const metric = (snapshot) => snapshot.metrics['d1.read']

  clock += 60_000
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const next = fakeRequests({ token, observed: clock, fail: { D1Rows: () => response({
    data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 3300000, rowsWritten: 47000 } }] }] } },
  }) } })
  replaceFetch(async (...args) => {
    entered.resolve()
    await release.promise
    return next(...args)
  })
  const pending = refresh({ ...view, account })
  await entered.promise
  try {
    const cached = (await state()).snapshot
    assert.equal(cached.cached, true)
    assert.equal(cached.at, first.at)
    assert.equal(metric(cached).value, 3120000)
    assert.equal(evaluateMetric(quotaMetrics(free, cached, clock).find((row) => row.id === 'workers.requests')).triggers, false)
  } finally {
    release.resolve()
  }
  const updated = (await pending).snapshot
  assert.equal(updated.at, clock)
  assert.equal(metric(updated).value, 3300000)

  replaceFetch(() => response({}, 503))
  const failed = await refresh(view)
  assert.equal(failed.code, 'refreshFailed')
  assert.equal(failed.snapshot.at, updated.at)
  assert.equal(metric(failed.snapshot).value, 3300000)
  assert.equal(metric(failed.snapshot).stale, true)
  clock = windows(free, clock).daily.end
  const rolledCached = (await state()).snapshot
  assert.equal(rolledCached.cached, true)
  assert.equal(rolledCached.priorWindow, true)
  assert.equal(metric(rolledCached).value, 3300000)
  const rolledMetric = evaluateMetric(quotaMetrics(free, rolledCached, clock, { freeView: true }).find((row) => row.id === 'workers.requests'), { workers: 1 })
  assert.equal(rolledMetric.pct, null)
  assert.equal(rolledMetric.triggers, false)
  assert.equal(rolledMetric.tag, '旧窗口')

  // Total refresh failure on the new UTC day preserves yesterday's fallback cache in storage
  const failedNewDay = await refresh(view)
  assert.equal(failedNewDay.code, 'refreshFailed')
  assert.equal((await state()).snapshot.priorWindow, true)
  assert.equal(metric((await state()).snapshot).value, 3300000)

  clock = at
  assert.equal(metric((await state()).snapshot).value, 3300000)
  await worker.request('quota.configure', { ...free, account: otherAccount, token: noCredential() })
  assert.equal((await state()).config.account, otherAccount)
  assert.equal((await state()).snapshot, null)
  assert.equal((await refresh({ ...view, account })).code, 'superseded')
  await worker.request('quota.disconnect')
  assert.equal((await state()).snapshot, null)
})

test('failed configuration storage write preserves the legacy secret, account and refresh', async () => {
  const firstToken = noCredential()
  const nextToken = noCredential()
  const revision = randomUUID()
  const host = mockHost({ capabilities: ['storage:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'os-keyring' } },
    storage: { 'quota.v1': { config: free, revision, cache: {} } },
    secrets: { connection: JSON.stringify({ account, token: firstToken, revision }) },
  })
  let failSave = true
  let fake = fakeRequests({ token: firstToken })
  const worker = await mountWorker({ default: (orca) => main.setupWorker({
    ...orca,
    storage: { ...orca.storage, async set(key, value) {
      if (failSave) throw new Error('fixture storage failure')
      return orca.storage.set(key, value)
    } },
  }, { clock: () => at, fetcher: (...args) => fake(...args) }) }, { host })
  const nextConfig = { ...free, account: otherAccount, token: nextToken }
  assert.deepEqual(await worker.request('quota.configure', nextConfig), { code: 'localFailure' })
  assert.equal(host.callsOf('secrets.set').length, 1)
  assert.equal(Object.keys(host.data().secrets).length, 1)
  const { config: activeConfig, configured, protectedAtRest } = await worker.request('quota.state')
  assert.deepEqual({ config: activeConfig, configured, protectedAtRest }, { config: free, configured: true, protectedAtRest: true })
  failSave = false
  assert.equal((await worker.request('quota.refresh')).snapshot.metrics['d1.read'].value, 3120000)

  assert.equal((await worker.request('quota.configure', nextConfig)).configured, true)
  assert.equal(host.data().secrets.connection, undefined)
  assert.equal(Object.keys(host.data().secrets).length, 1)
  fake = fakeRequests({ accountId: otherAccount, token: nextToken })
  assert.equal((await worker.request('quota.refresh')).snapshot.metrics['d1.read'].value, 3120000)
  assert.equal((await worker.request('quota.disconnect')).configured, false)
  assert.deepEqual(Object.keys(host.data().secrets), [])
})

test('a blocked keyring rejects token recording and an aborted request has a sanitized error', async () => {
  const token = noCredential()
  const host = mockHost({ capabilities: ['storage:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'unavailable' } } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('quota.configure', { ...free, token }), { code: 'keyring' })
  assert.equal(Object.keys(host.data().secrets).length, 0)
  const jobs = jobsFor(free, at)
  const readings = await collect(jobs, {
    account, token, now: at, signal: AbortSignal.abort(),
    fetcher: async () => { throw new Error(token) },
  })
  assert.ok(Object.values(readings).every(({ code }) => code === 'timeout'))
  assert.equal(JSON.stringify(readings).includes(token), false)
  const snapshot = makeSnapshot(free, readings, at)
  assert.equal(quotaMetrics(free, snapshot, at).find((row) => row.id === 'd1.read').status.text, '暂无读数')
  assert.equal(ACCOUNT_ID.test('../accounts/'), false)
})

test('the Worker deadline aborts all outstanding requests and permits the next refresh', async () => {
  const token = noCredential()
  const host = mockHost({ capabilities: ['storage:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'os-keyring' } } })
  let hanging = true
  let aborted = 0
  const fixtures = fakeRequests({ token })
  const worker = await mountWorker({ default: (orca) => main.setupWorker(orca, {
    deadlineMs: 25, clock: () => at, fetcher: (url, init) => {
      if (!hanging) return fixtures(url, init)
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => {
        aborted += 1
        reject(new Error('fixture aborted'))
      }, { once: true }))
    },
  }) }, { host })
  await worker.request('quota.configure', { ...free, token })
  const failed = await worker.request('quota.refresh')
  assert.equal(aborted, 8)
  assert.equal(failed.snapshot.metrics['d1.read'].value, null)
  assert.match(failed.snapshot.metrics['d1.read'].note, /超时/)
  hanging = false
  const retried = await worker.request('quota.refresh')
  assert.equal(retried.snapshot.metrics['d1.read'].value, 3120000)
})

test('Workers + Pages merges confirmed 0 / empty same-window queries without degrading reliable totals, while keeping failures and overlaps partial', async () => {
  const token = noCredential()
  const config = { ...free, plan: 'unconfirmed' }
  const { configure, worker, refresh, replaceFetch } = await sandbox({ token, config })
  await configure()
  const gql = (key, rows) => response({ data: { viewer: { accounts: [{ [key]: rows }] } }, errors: null })
  const evalW = (snap, thresholds = { workers: 1 }) =>
    evaluateMetric(quotaMetrics(config, snap, at, { freeView: true }).find((row) => row.id === 'workers.requests'), thresholds)

  // 1. Workers > 0 (1,200), Pages & PageScripts confirmed empty [] -> combined 1,200 (1.2%), enters 1% refAlert
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => gql('workersInvocationsAdaptive', [{ sum: { requests: 1200 } }]),
    WorkerScripts: () => gql('workersInvocationsAdaptive', [{ dimensions: { scriptName: 'edge-api' }, sum: { requests: 1200 } }]),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const pagesEmptySnap = (await refresh({ view: 'free' })).snapshot
  assert.equal(pagesEmptySnap.metrics['workers.requests'].value, 1200)
  assert.equal(pagesEmptySnap.metrics['workers.requests'].quality, 'estimate')
  assert.equal(pagesEmptySnap.metrics['workers.requests'].source, 'Workers + Pages Analytics')
  assert.equal(pagesEmptySnap.details.workers[1].value, 0)
  assert.match(pagesEmptySnap.details.workers[1].note, /按 0 计入共享/)
  const w1 = evalW(pagesEmptySnap)
  assert.equal(w1.pct, 1.2)
  assert.equal(w1.triggers, true)
  assert.equal(w1.code, 'refAlert')
  assert.equal(w1.tag, '参考提醒')

  // Cached reload immediately preserves the merged shared total (without triggering attention while cached)
  const cachedAfter = (await worker.request('quota.state', { view: 'free' })).snapshot
  assert.equal(cachedAfter.cached, true)
  assert.equal(cachedAfter.metrics['workers.requests'].value, 1200)
  assert.equal(cachedAfter.metrics['workers.requests'].quality, 'estimate')
  assert.equal(evalW(cachedAfter).triggers, false)
  assert.equal(evalW(cachedAfter).pct, 1.2)

  // 2. Reliable single-source Workers total + Pages confirmed empty [] is NOT degraded by truncated/failed/sampled WorkerScripts
  const hundredWorkers = Array.from({ length: 100 }, (_, i) => ({ dimensions: { scriptName: 'w-' + i }, sum: { requests: 10 } }))
  for (const wsFail of [
    () => gql('workersInvocationsAdaptive', hundredWorkers),
    () => response({}, 429),
    () => gql('workersInvocationsAdaptive', [{ dimensions: { scriptName: 'edge-api' }, sum: { requests: 1185 } }]),
  ]) {
    replaceFetch(fakeRequests({ token, fail: {
      Workers: () => gql('workersInvocationsAdaptive', [{ sum: { requests: 1200 } }]),
      WorkerScripts: wsFail,
      Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
      PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    } }))
    const s = (await refresh({ view: 'free' })).snapshot
    assert.equal(s.metrics['workers.requests'].value, 1200)
    assert.equal(s.metrics['workers.requests'].quality, 'estimate')
    assert.equal(evalW(s).pct, 1.2)
  }

  // 3. Explicit 0 on Pages (or confirmed empty on Workers + positive Pages) -> combined cleanly
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => gql('workersInvocationsAdaptive', []),
    WorkerScripts: () => gql('workersInvocationsAdaptive', []),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', [{ sum: { requests: 2500 } }]),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', [{ dimensions: { scriptName: 'docs' }, sum: { requests: 2500 } }]),
  } }))
  const pagesOnlySnap = (await refresh({ view: 'free' })).snapshot
  assert.equal(pagesOnlySnap.metrics['workers.requests'].value, 2500)
  assert.equal(pagesOnlySnap.metrics['workers.requests'].quality, 'estimate')
  assert.equal(evalW(pagesOnlySnap).pct, 2.5)

  // 4. Both Workers & Pages confirmed empty [] -> 0 / 100,000 (0%), no alert
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => gql('workersInvocationsAdaptive', []),
    WorkerScripts: () => gql('workersInvocationsAdaptive', []),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const zeroBoth = (await refresh({ view: 'free' })).snapshot
  assert.equal(zeroBoth.metrics['workers.requests'].value, 0)
  assert.equal(zeroBoth.metrics['workers.requests'].quality, 'estimate')
  assert.equal(evalW(zeroBoth).pct, 0)
  assert.equal(evalW(zeroBoth).triggers, false)

  // 5. Pages aggregate failure (403 denied / 429 rate / missing requests field) even when PageScripts is [] -> NEVER treated as 0!
  for (const [pagesFail, expectedHint] of [
    [() => response({}, 403), /无权限/],
    [() => response({}, 429), /请求受限/],
    [() => gql('pagesFunctionsInvocationsAdaptiveGroups', [{ sum: {} }]), /返回异常/],
  ]) {
    // Fresh worker state without prior sharedRequests so we test direct partial evaluation
    const fresh = await sandbox({ token, config })
    await fresh.configure()
    fresh.replaceFetch(fakeRequests({ token, fail: {
      Workers: () => gql('workersInvocationsAdaptive', [{ sum: { requests: 5000 } }]),
      WorkerScripts: () => gql('workersInvocationsAdaptive', [{ dimensions: { scriptName: 'edge-api' }, sum: { requests: 5000 } }]),
      Pages: pagesFail,
      PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    } }))
    const failedPagesSnap = (await fresh.refresh({ view: 'free' })).snapshot
    assert.equal(failedPagesSnap.metrics['workers.requests'].quality, 'partial')
    assert.equal(failedPagesSnap.metrics['workers.requests'].partialReason, 'pages_failed')
    const evaluated = evalW(failedPagesSnap)
    assert.equal(evaluated.code, 'partial')
    assert.equal(evaluated.tag, '仅 Workers')
    assert.match(evaluated.partialHint, expectedHint)
    assert.equal(evaluated.pct, null)
    assert.equal(evaluated.observedPct, 5)
    assert.equal(evaluated.triggers, false)
  }

  // 6. Unconfirmed empty (e.g. without confirmedEmpty marker) must NOT auto-merge as 0
  const unconfirmedSnap = makeSnapshot(free, {
    workers: { key: 'k', at, data: 5000 },
    pages: { key: 'k', code: 'empty' },
  }, at)
  const unconfirmedEval = evalW(unconfirmedSnap)
  assert.equal(unconfirmedEval.code, 'partial')
  assert.equal(unconfirmedEval.tag, '仅 Workers')
  assert.equal(unconfirmedEval.pct, null)
  assert.equal(unconfirmedEval.observedPct, 5)
  assert.equal(unconfirmedEval.triggers, false)

  // 7. Monthly history: single active source with truncated scripts + empty Pages stays complete
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => gql('workersInvocationsAdaptive', [{ sum: { requests: 12000 } }]),
    WorkerScripts: () => gql('workersInvocationsAdaptive', hundredWorkers),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
  } }))
  const hist = (await worker.request('quota.history', { product: 'workers', month: '2026-12' }, { panel: 'quota' })).history
  assert.equal(hist.totals.requests, 12000)
  assert.equal(hist.coverage, 'complete')
  assert.equal(hist.summary.partial, false)
  assert.equal(hist.summary.truncated, true)
})

test('legacy v0.5.8 cache loads immediately on cold start and cross-month R2 cache stays isolated and non-triggering', async () => {
  const token = noCredential()
  const revision = randomUUID()
  const legacyDay = Date.parse('2026-12-09T04:00:00Z')
  const legacyKey = windows(free, legacyDay).daily.start + '/' + windows(free, legacyDay).daily.end
  const oldR2Config = { ...free, plan: 'unconfirmed', r2From: '2026-11-03', r2To: '2026-12-03' }
  const oldR2Key = Date.parse('2026-11-03T00:00:00Z') + '/' + Date.parse('2026-12-03T00:00:00Z')
  // Legacy v0.5.8 storage shape: no cacheAccount, no pages/sharedRequests entries
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'os-keyring' } },
    storage: {
      'quota.v1': {
        config: oldR2Config,
        revision,
        credentialSlot: 0,
        cache: {
          workers: { key: legacyKey, data: 1200, at: legacyDay },
          workerScripts: { key: legacyKey, data: { items: [{ id: 'w-1', label: 'api', value: 1200, unit: '次', kind: 'workers' }], scriptIds: ['s-1'], truncated: false }, at: legacyDay },
          d1: { key: legacyKey, data: { read: 5000, write: 120 }, at: legacyDay },
          r2Ops: { key: oldR2Key, data: { complete: true, classified: { StandardA: 500000 }, observedRequests: 500000, truncated: false, items: [] }, at: legacyDay },
        },
      },
    },
    secrets: { connection: JSON.stringify({ account, token, revision }) },
  })
  let now = legacyDay + 30_000
  const worker = await mountWorker({ default: (orca) => main.setupWorker(orca, { clock: () => now }) }, { host })

  // Same UTC day: legacy cache loads immediately before any Cloudflare request
  const sameDay = (await worker.request('quota.state', { view: 'free' })).snapshot
  assert.equal(sameDay.cached, true)
  assert.equal(sameDay.priorWindow, undefined)
  assert.equal(sameDay.metrics['workers.requests'].value, 1200)
  assert.equal(sameDay.metrics['workers.requests'].quality, 'partial')
  assert.equal(sameDay.metrics['d1.read'].value, 5000)

  // Next UTC day (crossed UTC midnight): returns priorWindow snapshot without triggering alerts
  now = Date.parse('2026-12-10T01:00:00Z')
  const nextDay = (await worker.request('quota.state', { view: 'free' })).snapshot
  assert.equal(nextDay.cached, true)
  assert.equal(nextDay.priorWindow, true)
  const evalNext = (id) => evaluateMetric(
    quotaMetrics(oldR2Config, nextDay, now, { freeView: true }).find((r) => r.id === id),
    { workers: 1, d1Ops: 1, r2: 1 },
  )
  assert.equal(evalNext('workers.requests').value, 1200)
  assert.equal(evalNext('workers.requests').pct, null)
  assert.equal(evalNext('workers.requests').triggers, false)
  assert.equal(evalNext('workers.requests').tag, '旧窗口')
  assert.equal(evalNext('d1.read').value, 5000)
  assert.equal(evalNext('d1.read').triggers, false)
  assert.equal(evalNext('r2.classA').triggers, false)
  await worker.deactivate()
})

test('KV small-sample shapes: 2 reads/2 writes request-only, list %, confirmedEmpty vs failed, zero, small capacity observedPct', async () => {
  const token = noCredential()
  const config = { ...free, plan: 'unconfirmed' }
  const { configure, refresh, replaceFetch } = await sandbox({ token, config })
  await configure()
  const gql = (key, rows) => response({ data: { viewer: { accounts: [{ [key]: rows }] } }, errors: null })
  const evalAll = (snap, plan = 'unconfirmed', thresholds = { workers: 1, d1Ops: 1, d1Storage: 1, kvOps: 1, kvStorage: 1, r2: 1 }) => {
    const rows = quotaMetrics({ ...free, plan }, snap, at, { freeView: true })
    return (id) => evaluateMetric(rows.find((r) => r.id === id), thresholds)
  }

  // 1. Real small-sample shape: KV ops 2 reads + 2 writes (no list/delete), storage 1,281 B (hyphenated UUID)
  replaceFetch(fakeRequests({ token, fail: {
    Workers: () => gql('workersInvocationsAdaptive', [{ sum: { requests: 253 } }]),
    WorkerScripts: () => gql('workersInvocationsAdaptive', [{ dimensions: { scriptName: 'qa-worker' }, sum: { requests: 253 } }]),
    Pages: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    PageScripts: () => gql('pagesFunctionsInvocationsAdaptiveGroups', []),
    KvOperations: () => gql('kvOperationsAdaptiveGroups', [
      { dimensions: { actionType: 'read' }, sum: { requests: 2 } },
      { dimensions: { actionType: 'write' }, sum: { requests: 2 } },
    ]),
    KvStorage: () => gql('kvStorageAdaptiveGroups', [{
      dimensions: { namespaceId: '12345678-1234-1234-1234-1234567890ab', date: '2026-12-09' },
      max: { byteCount: 1281 },
    }]),
  } }))
  const s1 = (await refresh({ view: 'free' })).snapshot
  const e1 = evalAll(s1)
  // Workers 253 / 100,000 -> ~0.3% (0.253), Pages 0 merged cleanly
  assert.equal(e1('workers.requests').value, 253)
  assert.equal(e1('workers.requests').pct, 0.253)
  assert.equal(s1.metrics['workers.requests'].sharedMode, 'workers_pages_zero')
  // KV read/write request-only: never masquerade as key counts or trigger alerts
  assert.equal(e1('kv.read').value, null)
  assert.equal(e1('kv.read').pct, null)
  assert.equal(e1('kv.read').triggers, false)
  assert.deepEqual(e1('kv.read').sample.observation, { value: 2, unit: '次' })
  assert.equal(e1('kv.write').value, null)
  assert.deepEqual(e1('kv.write').sample.observation, { value: 2, unit: '次' })
  // Unreturned delete/list in non-uncertain query marked noRecords (not failed/missing)
  assert.equal(e1('kv.delete').code, 'noRecords')
  assert.equal(e1('kv.list').code, 'noRecords')
  // KV storage 1,281 B -> partial with observedPct (<0.1%), pct: null, triggers: false
  const kvStore = e1('kv.storage')
  assert.equal(kvStore.value, 1281)
  assert.equal(kvStore.limit, 1e9)
  assert.equal(kvStore.code, 'partial')
  assert.equal(kvStore.tag, '已观测')
  assert.equal(kvStore.pct, null)
  assert.ok(kvStore.observedPct > 0 && kvStore.observedPct < 0.001)
  assert.equal(kvStore.triggers, false)

  // 2. KV list count (12 / 1,000 = 1.2%) computes real percentage and triggers 1% refAlert on unconfirmed plan
  replaceFetch(fakeRequests({ token, fail: {
    KvOperations: () => gql('kvOperationsAdaptiveGroups', [
      { dimensions: { actionType: 'read' }, sum: { requests: 2 } },
      { dimensions: { actionType: 'write' }, sum: { requests: 2 } },
      { dimensions: { actionType: 'list' }, sum: { requests: 12 } },
    ]),
  } }))
  const s2 = (await refresh({ view: 'free' })).snapshot
  const e2 = evalAll(s2)
  assert.equal(e2('kv.list').value, 12)
  assert.equal(e2('kv.list').pct, 1.2)
  assert.equal(e2('kv.list').code, 'refAlert')
  assert.equal(e2('kv.list').triggers, true)

  // 3. KV confirmed empty ops + non-empty 1,281 B storage, vs failed ops (403), vs explicit 0 storage & 0 list
  const freshEmpty = await sandbox({ token, config })
  await freshEmpty.configure()
  freshEmpty.replaceFetch(fakeRequests({ token, fail: {
    KvOperations: () => gql('kvOperationsAdaptiveGroups', []),
    KvStorage: () => gql('kvStorageAdaptiveGroups', [{
      dimensions: { namespaceId: '12345678-1234-1234-1234-1234567890ab', date: '2026-12-09' },
      max: { byteCount: 1281 },
    }]),
  } }))
  const sEmpty = (await freshEmpty.refresh({ view: 'free' })).snapshot
  const eEmpty = evalAll(sEmpty)
  assert.equal(eEmpty('kv.read').code, 'noRecords')
  assert.equal(eEmpty('kv.read').sample.confirmedEmpty, true)
  assert.equal(eEmpty('kv.storage').value, 1281)
  assert.ok(eEmpty('kv.storage').observedPct > 0)

  const freshFail = await sandbox({ token, config })
  await freshFail.configure()
  freshFail.replaceFetch(fakeRequests({ token, fail: {
    KvOperations: () => response({}, 403),
    KvStorage: () => gql('kvStorageAdaptiveGroups', [{
      dimensions: { namespaceId: '12345678-1234-1234-1234-1234567890ab', date: '2026-12-09' },
      max: { byteCount: 0 },
    }]),
  } }))
  const sFail = (await freshFail.refresh({ view: 'free' })).snapshot
  const eFail = evalAll(sFail)
  assert.equal(eFail('kv.read').code, 'failed')
  assert.equal(eFail('kv.read').sample.errorCode, 'denied')
  assert.equal(eFail('kv.storage').value, 0)
  assert.equal(eFail('kv.storage').observedPct, 0)
})

test('R2 handles 4,096 B snapshot, PutObject/GetObject, unconfirmed vs confirmed billing cycle, partial classification and setR2Cycle', async () => {
  const token = noCredential()
  const config = { ...free, plan: 'unconfirmed' }
  const { configure, worker, refresh, replaceFetch } = await sandbox({ token, config })
  await configure()
  const gql = (key, rows) => response({ data: { viewer: { accounts: [{ [key]: rows }] } }, errors: null })
  const evalAll = (cfg, snap, thresholds = { workers: 1, d1Ops: 1, d1Storage: 1, kvOps: 1, kvStorage: 1, r2: 1 }) => {
    const rows = quotaMetrics(cfg, snap, at, { freeView: true })
    return (id) => evaluateMetric(rows.find((r) => r.id === id), thresholds)
  }

  // 1. No billing cycle, no storage snapshot, UTC-day operations with unclassified action (live account shape)
  replaceFetch(fakeRequests({ token, fail: {
    R2StorageByClass: () => gql('r2StorageAdaptiveGroups', []),
    R2OperationsByClass: () => gql('r2OperationsAdaptiveGroups', [
      { dimensions: { actionType: 'PutObject', storageClass: 'Standard', actionStatus: 'success' }, sum: { requests: 1 } },
      { dimensions: { actionType: 'GetObject', storageClass: 'Standard', actionStatus: 'success' }, sum: { requests: 1 } },
      { dimensions: { actionType: 'ListBuckets', storageClass: 'Standard', actionStatus: 'success' }, sum: { requests: 9 } },
      { dimensions: { actionType: 'GetBucketSippyConfiguration', storageClass: 'Standard', actionStatus: 'success' }, sum: { requests: 2 } },
    ]),
  } }))
  const sNoCycle = (await refresh({ view: 'free' })).snapshot
  const eNoCycle = evalAll(config, sNoCycle)
  assert.equal(eNoCycle('r2.current').code, 'noRecords')
  assert.equal(eNoCycle('r2.operations').value, 13)
  assert.equal(eNoCycle('r2.operations').sample.classified.StandardA, 10)
  assert.equal(eNoCycle('r2.operations').sample.classified.StandardB, 1)
  assert.equal(eNoCycle('r2.operations').sample.classificationComplete, false)
  assert.match(eNoCycle('r2.operations').sample.incompleteReason, /GetBucketSippyConfiguration/)
  assert.equal(eNoCycle('r2.classA').value, null)
  assert.equal(eNoCycle('r2.classA').pct, null)
  assert.equal(eNoCycle('r2.classB').value, null)
  assert.equal(eNoCycle('r2.standardStorage').pct, null)

  // 2. Confirm R2 billing cycle via quota.setR2Cycle -> preserves non-R2 cache, rejects invalid cycle
  assert.deepEqual(await worker.request('quota.setR2Cycle', { r2From: '2026-12-10', r2To: '2026-12-01' }), { code: 'invalidCycle' })
  assert.deepEqual(await worker.request('quota.setR2Cycle', { r2From: '2026-12-01', r2To: '2027-02-01' }), { code: 'invalidCycle' })
  const saved = await worker.request('quota.setR2Cycle', month)
  assert.equal(saved.configured, true)
  assert.equal(saved.config.r2From, month.r2From)
  assert.equal(saved.config.r2To, month.r2To)

  // With confirmed cycle but partial classification (GetBucketSippyConfiguration): exposes observed counts ONLY, pct stays null, triggers false
  const sPartialCycle = (await refresh({ view: 'free' })).snapshot
  const ePartialCycle = evalAll(saved.config, sPartialCycle)
  assert.equal(ePartialCycle('r2.classA').value, null)
  assert.equal(ePartialCycle('r2.classA').pct, null)
  assert.equal(ePartialCycle('r2.classA').code, 'partial')
  assert.equal(ePartialCycle('r2.classA').triggers, false)
  assert.deepEqual(ePartialCycle('r2.classA').sample.observation, { value: 10, unit: '次' })
  assert.deepEqual(ePartialCycle('r2.classB').sample.observation, { value: 1, unit: '次' })

  // 3. Complete classification + 4,096 B Standard snapshot: Class A (1M) & Class B (10M) compute independent percentages; 4,096 B NEVER divided by 10 GB-month
  replaceFetch(fakeRequests({ token, fail: {
    R2StorageByClass: () => gql('r2StorageAdaptiveGroups', [{
      dimensions: { bucketName: 'orca-quota-qa-2cff4a16', storageClass: 'Standard', datetime: new Date(at - 60000).toISOString() },
      max: { payloadSize: 4096 },
    }]),
    R2OperationsByClass: () => gql('r2OperationsAdaptiveGroups', [
      { dimensions: { actionType: 'PutObject', storageClass: 'Standard', actionStatus: 'success' }, sum: { requests: 15000 } }, // 1.5% of 1M
      { dimensions: { actionType: 'GetObject', storageClass: 'Standard', actionStatus: 'success' }, sum: { requests: 50000 } }, // 0.5% of 10M
    ]),
  } }))
  const sCompleteCycle = (await refresh({ view: 'free' })).snapshot
  const eComplete = evalAll(saved.config, sCompleteCycle)
  assert.equal(eComplete('r2.current').value, 4096)
  assert.equal(eComplete('r2.current').limit, null)
  assert.equal(eComplete('r2.current').pct, null)
  assert.equal(eComplete('r2.standardStorage').value, null)
  assert.equal(eComplete('r2.standardStorage').pct, null)
  assert.equal(eComplete('r2.classA').value, 15000)
  assert.equal(eComplete('r2.classA').pct, 1.5)
  assert.equal(eComplete('r2.classA').triggers, true)
  assert.equal(eComplete('r2.classB').value, 50000)
  assert.equal(eComplete('r2.classB').pct, 0.5)
  assert.equal(eComplete('r2.classB').triggers, false)

  // 4. Clearing R2 billing cycle returns cleanly to unconfirmed UTC-day mode
  const cleared = await worker.request('quota.setR2Cycle', { r2From: '', r2To: '' })
  assert.equal(cleared.config.r2From, '')
  assert.equal(cleared.config.r2To, '')
  await worker.deactivate()
})
