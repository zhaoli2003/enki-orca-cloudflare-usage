import { sources, errorText } from './cloudflare.mjs'
import { windows } from './windows.mjs'

function classifyRequestAggregate(sample) {
  if (!sample) return { state: 'missing', value: null, at: null, code: null }
  if (!sample.code && Number.isFinite(sample.data) && Number.isFinite(sample.at)) {
    return {
      state: sample.data === 0 ? 'zero' : 'positive',
      value: sample.data,
      at: sample.at,
      code: null,
      explicitZero: sample.data === 0,
    }
  }
  if (sample.code === 'empty' && sample.confirmedEmpty === true && Number.isFinite(sample.checkedAt)) {
    return { state: 'zero', value: 0, at: sample.checkedAt, code: 'empty', confirmedEmpty: true }
  }
  if (sample.code === 'empty') {
    return { state: 'unconfirmed_empty', value: null, at: null, code: 'empty' }
  }
  return {
    state: 'failed',
    value: null,
    at: Number.isFinite(sample.at) ? sample.at : null,
    code: sample.code ?? 'contract',
  }
}

function breakdownHasPositive(sample) {
  return Boolean(sample && !sample.code && Array.isArray(sample.data?.items) &&
    sample.data.items.some((item) => Number.isFinite(item?.value) && item.value > 0))
}

export function mergeReadings(previous, readings) {
  const cache = {}
  const samples = {}
  const reads = Object.values(readings)
  const allFailed = reads.length > 0 && reads.every((reading) => reading.code) &&
    reads.some((reading) => reading.code !== 'empty')

  for (const [id, result] of Object.entries(readings)) {
    const prior = previous[id]?.key === result.key ? previous[id] : null
    if (!result.code) {
      cache[id] = result
      samples[id] = result
      continue
    }
    if (result.code === 'empty' && result.confirmedEmpty) {
      if (prior && !prior.code && Number.isFinite(prior.at)) {
        cache[id] = prior
        samples[id] = { ...prior, code: result.code }
      } else {
        cache[id] = result
        samples[id] = result
      }
      continue
    }
    if (prior && !prior.code && Number.isFinite(prior.at)) {
      cache[id] = prior
      samples[id] = { ...prior, code: result.code }
    } else {
      if (prior?.confirmedEmpty && result.code !== 'empty') {
        cache[id] = prior
      }
      samples[id] = { key: result.key, code: result.code }
    }
  }
  const shared = sharedRequests(readings)
  if (shared) {
    cache.sharedRequests = shared
    samples.sharedRequests = shared
  } else {
    const w = classifyRequestAggregate(readings.workers)
    const p = classifyRequestAggregate(readings.pages)
    const required = w.state === 'positive' && p.state === 'positive'
      ? ['workers', 'pages', 'workerScripts', 'pageScripts'].map((id) => readings[id])
      : ['workers', 'pages'].map((id) => readings[id])
    const failed = required.find((reading) => reading?.code && reading.code !== 'empty')
    const old = previous.sharedRequests
    if (failed && old && required.every((reading) => reading?.key === old.key)) {
      cache.sharedRequests = old
      samples.sharedRequests = { ...old, code: failed.code }
    }
  }
  if (allFailed && previous) {
    for (const [id, entry] of Object.entries(previous)) {
      if (!(id in cache)) cache[id] = entry
    }
  }
  return { cache, samples }
}

function breakdownRows(sample, key, until, items = sample?.data?.items ?? []) {
  return items.map((item, index) => ({ ...item, id: item.id ?? `${key}-${index}`,
    stale: !!sample?.code, observedAt: item.observedAt ?? sample?.data?.observedAt ?? sample?.at ?? null,
    until }))
}

function sharedRequests(samples) {
  const { workers, pages, workerScripts, pageScripts } = samples
  const w = classifyRequestAggregate(workers)
  const p = classifyRequestAggregate(pages)
  if (!['positive', 'zero'].includes(w.state) || !['positive', 'zero'].includes(p.state)) return null
  if (!workers?.key || workers.key !== pages?.key || w.at !== p.at) return null

  if (w.confirmedEmpty && breakdownHasPositive(workerScripts) && workerScripts.key === workers.key && workerScripts.at === w.at) {
    return null
  }
  if (p.confirmedEmpty && breakdownHasPositive(pageScripts) && pageScripts.key === pages.key && pageScripts.at === p.at) {
    return null
  }

  if (w.state === 'zero' || p.state === 'zero') {
    const mode = w.state === 'zero' && p.state === 'zero'
      ? 'both_zero'
      : p.state === 'zero'
        ? 'workers_pages_zero'
        : 'pages_workers_zero'
    return { key: workers.key, data: w.value + p.value, at: w.at, mode }
  }

  const ws = workerScripts
  const ps = pageScripts
  if (!ws || ws.code || !ps || ps.code) return null
  if (ws.key !== workers.key || ps.key !== pages.key || ws.at !== w.at || ps.at !== p.at) return null
  if (!ws.data || !ps.data || ws.data.truncated || ps.data.truncated) return null
  if (!Array.isArray(ws.data.scriptIds) || ws.data.scriptIds.length !== ws.data.items?.length) return null
  if (!Array.isArray(ps.data.scriptIds) || ps.data.scriptIds.length !== ps.data.items?.length) return null

  const ids = [...ws.data.scriptIds, ...ps.data.scriptIds]
  if (new Set(ids).size !== ids.length) return null
  return { key: workers.key, data: w.value + p.value, at: w.at, mode: 'both_disjoint' }
}

function diagnoseWorkersPartial(samples, selectedId) {
  const w = classifyRequestAggregate(samples.workers)
  const p = classifyRequestAggregate(samples.pages)
  const otherId = selectedId === 'workers' ? 'pages' : 'workers'
  const other = otherId === 'pages' ? p : w
  const otherLabel = otherId === 'pages' ? 'Pages' : 'Workers'
  const selectedLabel = selectedId === 'workers' ? 'Workers' : 'Pages Functions'

  if (w.state === 'positive' && p.state === 'positive') {
    if (samples.workers?.key !== samples.pages?.key || w.at !== p.at) {
      return {
        reason: 'window_mismatch',
        note: `仅显示 ${selectedLabel} 观测值。两路采样窗口未对齐，未跨源相加。`,
      }
    }
    const ws = samples.workerScripts
    const ps = samples.pageScripts
    if (ws && !ws.code && ps && !ps.code && Array.isArray(ws.data?.scriptIds) && Array.isArray(ps.data?.scriptIds)) {
      const ids = [...ws.data.scriptIds, ...ps.data.scriptIds]
      if (new Set(ids).size !== ids.length) {
        return {
          reason: 'overlap',
          note: `仅显示 ${selectedLabel} 观测值。Workers 与 Pages 存在同名脚本，未跨源相加。`,
        }
      }
    }
    return {
      reason: 'unverified_overlap',
      note: `仅显示 ${selectedLabel} 观测值。脚本明细缺失或达上限，无法排除两路重叠，未跨源相加。`,
    }
  }

  if (other.state === 'failed') {
    return {
      reason: otherId === 'pages' ? 'pages_failed' : 'workers_failed',
      otherCode: other.code,
      note: `仅显示 ${selectedLabel} 观测值。${otherLabel} 读取失败（${shortError(other.code)}），暂无法合计共享总量。`,
    }
  }
  if (other.state === 'unconfirmed_empty' || other.state === 'missing') {
    return {
      reason: otherId === 'pages' ? 'pages_unconfirmed' : 'workers_unconfirmed',
      note: `仅显示 ${selectedLabel} 观测值。${otherLabel} 当前窗口尚未确认，暂不按 0 合计。`,
    }
  }
  return {
    reason: 'unreconciled',
    note: `仅显示 ${selectedLabel} 观测值。两路无法核对合计。`,
  }
}

export function makeSnapshot(config, samples, now) {
  const { usage, paid, r2, daily } = windows(config, now)
  const metrics = {}
  const details = {}
  const notes = {}
  const add = (id, source, value, unit, quality, note, window = null, observedAt = null) => {
    const sample = samples[source]
    const failure = sample?.code ? errorText(sample.code) : ''
    metrics[id] = {
      source: sources[source === 'd1Inventory' && sample?.data?.fromAnalytics ? 'd1Storage' : source],
      value: value ?? null, unit, quality, at: sample?.at ?? null,
      stale: !!(sample?.code && sample.at !== undefined),
      noRecords: sample?.code === 'empty' && !sample.data,
      confirmedEmpty: Boolean(sample?.code === 'empty' && sample.confirmedEmpty === true && !sample.data),
      errorCode: sample?.code && sample.code !== 'empty' ? sample.code : null,
      windowStart: window?.start ?? null, windowEnd: window?.end ?? null,
      note: [note, failure].filter(Boolean).join(' '), observedAt,
    }
  }
  const addCapacity = (id, source, value, quality, note) => {
    const data = samples[source]?.data
    add(id, source, value, 'GB', quality, note, null, data?.observedAt)
    if (data) {
      // Older cache entries can still describe the timestamps in their visible rows.
      const visibleTimes = (data.items ?? []).map((item) => item.observedAt).filter(Number.isFinite)
      if (visibleTimes.length) {
        metrics[id].observedFrom = data.observedFrom ?? Math.min(...visibleTimes)
        metrics[id].observedTo = data.observedTo ?? Math.max(...visibleTimes)
      }
    }
  }
  const usageNote = config.plan === 'paid' ? '请先确认当前 Paid 账期。' : '请先确认 Free 或 Paid 套餐。'
  const monthNote = r2 ? '' : 'R2 账期待确认。'
  if (usage) {
    const worker = samples.workers
    const pages = samples.pages
    const options = [['workers', worker], ['pages', pages]]
    const ranked = options.filter(([, sample]) => Number.isFinite(sample?.data)).sort((a, b) => b[1].data - a[1].data)
    const selected = ranked.find(([, sample]) => !sample.code) ?? ranked[0] ?? options[0]
    const shared = samples.sharedRequests ?? sharedRequests(samples)
    if (shared) {
      const sharedNote = shared.mode === 'both_zero'
        ? '同一时间窗，Workers 与 Pages 均已确认无调用（0 次）。'
        : shared.mode === 'workers_pages_zero'
          ? '同一时间窗，Workers 账户汇总与 Pages 确认 0 次合计。'
          : shared.mode === 'pages_workers_zero'
            ? '同一时间窗，Pages 账户汇总与 Workers 确认 0 次合计。'
            : '同一时间窗，两路脚本无同名，按各自账户汇总合计。'
      add('workers.requests', 'sharedRequests', shared.data, '次', 'estimate', sharedNote, usage)
      metrics['workers.requests'].at = shared.at
      if (shared.mode) metrics['workers.requests'].sharedMode = shared.mode
    } else {
      const diag = diagnoseWorkersPartial(samples, selected[0])
      add('workers.requests', selected[0], selected[1]?.data, '次', 'partial', diag.note, usage)
      metrics['workers.requests'].partialReason = diag.reason
      if (diag.otherCode) metrics['workers.requests'].partialOtherCode = diag.otherCode
    }
    details.workers = [['workers', worker], ['pages', pages]].map(([id, sample]) => {
      const confirmedZero = sample?.code === 'empty' && sample.confirmedEmpty === true
      return {
        label: sources[id],
        value: confirmedZero ? 0 : (sample?.data ?? null),
        unit: '次',
        note: confirmedZero
          ? '当前窗口无调用记录（按 0 计入共享）'
          : (sample?.code ? errorText(sample.code) : '采样调用数'),
        stale: !!(sample?.code && sample.at !== undefined),
        observedAt: confirmedZero ? (sample.checkedAt ?? null) : (sample?.at ?? null),
        until: usage.end,
      }
    })
    if (samples.workerScripts?.data?.truncated || samples.pageScripts?.data?.truncated) {
      notes.workers = '脚本列表按用量排序，查询已达返回条数上限。'
    }
  } else {
    add('workers.requests', 'workers', null, '次', 'unknown', usageNote)
  }

  for (const action of ['read', 'write']) {
    add('d1.' + action, 'd1', samples.d1?.data?.[action], '行', 'estimate',
      usage ? '采样行数。独立账单口径有待核对，保留期 31 天。' : usageNote, usage)
  }
  const inventory = samples.d1Inventory?.data
  const d1Quality = inventory?.complete && !inventory.fromAnalytics && inventory.synchronized !== false ? 'inventory' : 'partial'
  const d1Note = inventory?.fromAnalytics ? '各数据库最近的容量观测，账户覆盖及同步时刻待核实。' +
    (inventory.truncated ? ' 查询已达返回条数上限。' : '') :
    d1Quality === 'inventory' ? '完整数据库清单的文件大小。' :
    inventory?.complete ? '分页采集的文件大小，时点可能不同。' :
    '仅统计已采集且有文件大小的数据库，完整性待核实。'
  addCapacity('d1.storage', 'd1Inventory', inventory?.totalBytes, d1Quality, d1Note)
  addCapacity('d1.largest', 'd1Inventory', inventory?.largest, d1Quality, d1Note)
  details.d1 = (inventory?.items ?? []).map((item) => ({
    ...item, note: inventory.fromAnalytics ? '数据库容量观测' : 'D1 数据库清单',
    observedAt: item.observedAt ?? samples.d1Inventory.at, stale: !!samples.d1Inventory.code,
    until: daily.end,
  }))
  const isReliableDbName = (item, fromAnalytics) =>
    item?.labelKind === 'name' ||
    (!item?.labelKind && !fromAnalytics && typeof item?.label === 'string' &&
      item.label !== '' && item.label !== '未命名' && !/^数据库 [0-9a-f]{8}$/i.test(item.label))
  const databaseNames = new Map(
    (inventory?.items ?? [])
      .filter((item) => isReliableDbName(item, inventory?.fromAnalytics))
      .map((item) => [item.id, item.label]),
  )
  const databaseItems = samples.d1Databases?.data?.items ?? []
  const databaseRows = (key) => databaseItems.map((item) => {
    const knownName = databaseNames.get(item.id)
    return {
      id: item.id,
      label: knownName ?? item.label,
      labelKind: knownName ? 'name' : (item.labelKind ?? (item.label === '未命名' ? 'unnamed' : 'id')),
      value: item[key],
      unit: '行',
    }
  }).sort((a, b) => b.value - a.value)
  notes.d1 = [inventory ? `已列出 ${details.d1.length} 个数据库容量读数。` : '',
    samples.d1Databases?.data?.truncated ? '数据库读写查询已达返回条数上限。' : ''].filter(Boolean).join(' ')

  const kv = samples.kv?.data
  const kvRequests = []
  for (const action of ['read', 'write', 'delete', 'list']) {
    const perKey = action !== 'list'
    const observed = kv?.counts?.[action]
    const comparable = perKey ? null : observed
    add('kv.' + action, 'kv', comparable, perKey ? '键' : '次', kv?.uncertain ? 'partial' : 'estimate',
      !usage ? usageNote : perKey ? '按键计费；Analytics 的请求数无法核实批量操作的键数。' :
        '采样列出请求。' + (kv?.uncertain ? '存在其他类型或结果截断。' : ''), usage)
    if (kv && !samples.kv?.code && !Number.isFinite(observed)) {
      metrics['kv.' + action].noRecords = true
      metrics['kv.' + action].confirmedEmpty = !kv.uncertain
    }
    if (perKey && Number.isFinite(observed)) {
      metrics['kv.' + action].observation = { value: observed, unit: '次' }
      kvRequests.push({ label: { read: '读请求', write: '写请求', delete: '删请求' }[action],
        value: observed, unit: '次', note: 'Analytics 请求数 · 键数待核实',
        stale: !!samples.kv.code, observedAt: samples.kv.at, until: usage.end })
    }
  }
  const kvStorage = samples.kvStorage?.data
  addCapacity('kv.storage', 'kvStorage', kvStorage?.bytes, 'partial',
    '最新 UTC 日内各命名空间的峰值之和。覆盖和同步时刻待核实。' +
      (kvStorage?.truncated ? ' 查询已达返回条数上限。' : ''))
  details.kv = [...kvRequests, ...(kvStorage?.items ?? []).map((item) => ({
    ...item, note: '命名空间 · UTC 日内峰值', observedAt: kvStorage.observedAt, stale: !!samples.kvStorage.code,
    until: daily.end,
  }))]

  if (config.plan === 'paid') {
    for (const id of ['d1.storageIncluded', 'kv.storageIncluded']) {
      add(id, 'billing', null, 'GB-month', 'unknown', '缺少可验证且与账期一致的 GB-month 读数。', paid)
    }
  }
  for (const id of ['r2.standardStorage', 'r2.iaStorage']) {
    add(id, 'billing', null, 'GB-month', 'unknown', monthNote + '缺少按类别的可验证日峰值或账单计量。', r2)
  }
  const r2Ops = samples.r2Ops?.data
  const r2IncompleteParts = []
  if (r2Ops && !r2Ops.complete) {
    if (r2Ops.truncated) r2IncompleteParts.push('返回条数达上限')
    if (r2Ops.byClass === false) r2IncompleteParts.push('缺少存储类字段')
    else if (r2Ops.hasUnknownClass) r2IncompleteParts.push('存在未确认存储类')
    if (Array.isArray(r2Ops.unclassifiedActions) && r2Ops.unclassifiedActions.length) {
      r2IncompleteParts.push('含未归类操作（' + r2Ops.unclassifiedActions.slice(0, 3).join('、') + '）')
    }
    if (r2Ops.hasNonSuccess) r2IncompleteParts.push('含非成功状态请求')
  }
  const r2IncompleteReason = r2IncompleteParts.join('；')
  const classRows = { 'r2.classA': 'StandardA', 'r2.classB': 'StandardB', 'r2.iaA': 'IAA', 'r2.iaB': 'IAB' }
  for (const [id, key] of Object.entries(classRows)) {
    const value = r2 && r2Ops?.complete ? r2Ops.classified[key] ?? 0 : null
    const observedClass = r2Ops?.classified && Number.isFinite(r2Ops.classified[key]) ? r2Ops.classified[key] : null
    const note = !r2 ? monthNote : r2Ops?.complete ?
      '按明确存储类和操作名映射的成功操作估算；实际计费以账单为准。' :
      r2IncompleteReason
        ? '分类未完整覆盖（' + r2IncompleteReason + '），不作完整账期占比。'
        : '返回项的存储类、操作类型或计费状态未能完整核实。'
    add(id, 'r2Ops', value, '次', value === null || value === undefined ? 'unknown' : 'estimate', note, r2)
    if (r2 && !r2Ops?.complete && observedClass !== null) {
      metrics[id].observation = { value: observedClass, unit: '次' }
      if (r2IncompleteReason) metrics[id].incompleteReason = r2IncompleteReason
    }
  }
  const storage = samples.r2Storage?.data
  addCapacity('r2.current', 'r2Storage', storage?.observedBytes, 'partial', storage ?
    '已采集的桶快照之和，各桶时点可能不同。' +
    (storage.truncated ? ' 查询已达返回条数上限。' : '') : '按桶显示最近的 Analytics 快照。')
  add('r2.operations', 'r2Ops', r2Ops?.observedRequests, '次', r2Ops?.truncated ? 'partial' : 'estimate',
    'Analytics 返回的操作次数。' + (r2Ops?.truncated ? ' 查询已达返回条数上限。' : ''), r2 ?? daily)
  if (r2Ops) {
    metrics['r2.operations'].classified = r2Ops.classified ?? null
    metrics['r2.operations'].classificationComplete = r2Ops.complete === true
    if (r2IncompleteReason) metrics['r2.operations'].incompleteReason = r2IncompleteReason
    if (Array.isArray(r2Ops.unclassifiedActions) && r2Ops.unclassifiedActions.length) {
      metrics['r2.operations'].unclassifiedActions = r2Ops.unclassifiedActions
    }
  }
  details.r2 = [
    ...(storage?.items ?? []).map((item) => ({ ...item, note: '桶快照', stale: !!samples.r2Storage.code, until: daily.end })),
    ...(r2Ops?.items ?? []).map((item) => ({
      ...item, note: r2 ? '账期操作观测' : '当前 UTC 日操作观测', stale: !!samples.r2Ops.code,
      observedAt: samples.r2Ops.at, until: (r2 ?? daily).end,
    })),
  ]

  const breakdown = {
    'workers.requests': [
      ...breakdownRows(samples.workerScripts, 'workers', usage?.end),
      ...breakdownRows(samples.pageScripts, 'pages', usage?.end),
    ].sort((a, b) => b.value - a.value),
    'd1.read': breakdownRows(samples.d1Databases, 'd1', usage?.end, databaseRows('read')),
    'd1.write': breakdownRows(samples.d1Databases, 'd1', usage?.end, databaseRows('write')),
    'd1.storage': breakdownRows(samples.d1Inventory, 'd1', daily.end),
    'kv.storage': breakdownRows(samples.kvStorage, 'kv', daily.end),
    'r2.current': breakdownRows(samples.r2Storage, 'r2', daily.end),
  }
  const times = Object.values(samples).flatMap((sample) => Number.isFinite(sample.at) ? [sample.at] :
    (sample?.confirmedEmpty && Number.isFinite(sample.checkedAt) ? [sample.checkedAt] : []))
  return { at: times.length ? Math.max(...times) : null, attemptedAt: now, periods: { usage, r2 },
    metrics, details, notes, breakdown,
    inventory: { d1: inventory ? { count: inventory.count ?? inventory.items?.length ?? null,
      complete: inventory.complete === true && !samples.d1Inventory.code } : null } }
}

const SHORT_ERRORS = {
  auth: '登录已过期',
  denied: '权限不足',
  rate: '请求受限',
  timeout: '请求超时',
  network: '网络异常',
  service: '服务暂不可用',
  contract: '返回格式异常',
}

function shortError(code) {
  return SHORT_ERRORS[code] ?? '读取失败'
}

function inspectWorkersSource(aggSample, bdSample) {
  const aggOk = Boolean(aggSample && !aggSample.code && Number.isFinite(aggSample.data))
  const aggVal = aggOk ? aggSample.data : null
  const aggEmpty = aggSample?.code === 'empty'
  const aggErr = aggSample?.code && aggSample.code !== 'empty' ? aggSample.code : null

  const bdItems = bdSample && !bdSample.code && Array.isArray(bdSample.data?.items) ? bdSample.data.items : []
  const bdOk = Boolean(bdSample && !bdSample.code && bdItems.length > 0)
  const bdIds = bdOk && Array.isArray(bdSample.data.scriptIds) ? bdSample.data.scriptIds : []
  const bdTruncated = Boolean(bdOk && bdSample.data.truncated)
  const bdEmpty = bdSample?.code === 'empty' || (bdSample && !bdSample.code && bdItems.length === 0)
  const bdErr = bdSample?.code && bdSample.code !== 'empty' ? bdSample.code : null
  const bdSum = bdOk ? bdItems.reduce((sum, item) => sum + item.value, 0) : null

  const hasData = aggOk || bdOk
  const isEmpty = !hasData && !aggErr && !bdErr && (aggEmpty || bdEmpty)
  const isFailed = !hasData && Boolean(aggErr || bdErr)
  const failCode = aggErr || bdErr
  const reconciled = aggOk && (
    (aggVal === 0 && (bdEmpty || (bdOk && !bdTruncated && bdSum === 0))) ||
    (bdOk && !bdTruncated && bdIds.length === bdItems.length && bdSum === aggVal)
  )

  return {
    aggOk, aggVal, aggEmpty, aggErr,
    bdOk, bdItems, bdIds, bdTruncated, bdEmpty, bdErr, bdSum,
    hasData, isEmpty, isFailed, failCode, reconciled,
  }
}

function reconcileWorkersHistory(samples) {
  const w = inspectWorkersSource(samples.workers, samples.workerScripts)
  const p = inspectWorkersSource(samples.pages, samples.pageScripts)
  const rows = [...w.bdItems, ...p.bdItems].sort((a, b) => b.value - a.value)

  if (!w.hasData && !p.hasData) {
    return {
      totals: { requests: null },
      rows,
      complete: false,
      summary: { mode: 'empty', scope: 'none', partial: false, truncated: false, reason: '该月暂无 Workers / Pages 调用记录' },
    }
  }

  if (w.hasData && p.hasData) {
    const bothHaveBd = w.bdOk && p.bdOk
    const overlap = bothHaveBd && new Set([...w.bdIds, ...p.bdIds]).size !== (w.bdIds.length + p.bdIds.length)
    const truncated = w.bdTruncated || p.bdTruncated
    const bySource = {
      workers: w.aggOk ? w.aggVal : w.bdSum,
      pages: p.aggOk ? p.aggVal : p.bdSum,
    }

    if (w.aggOk && p.aggOk && bothHaveBd && !truncated && !overlap &&
      w.bdIds.length === w.bdItems.length && p.bdIds.length === p.bdItems.length) {
      return {
        totals: { requests: w.aggVal + p.aggVal },
        rows,
        complete: true,
        summary: { mode: 'official', scope: 'both', partial: false, truncated: false, bySource, reason: '' },
      }
    }

    if (overlap) {
      return {
        totals: { requests: null },
        rows,
        complete: false,
        summary: {
          mode: 'overlap', scope: 'both', partial: true, truncated, bySource,
          reason: 'Workers 与 Pages 存在同名脚本，为避免重复计数未跨源相加',
        },
      }
    }

    if (bothHaveBd) {
      const reason = w.aggErr || p.aggErr
        ? '部分账户汇总未读到，已按同月无重叠明细合计' + (truncated ? '（明细已达前 100 项上限）' : '')
        : truncated
          ? '明细已达前 100 项上限，仅展示可见明细合计'
          : '账户汇总与脚本明细存在采样差异，已按无重叠明细合计'
      return {
        totals: { requests: w.bdSum + p.bdSum },
        rows,
        complete: false,
        summary: { mode: 'breakdown', scope: 'both', partial: true, truncated, bySource, reason },
      }
    }

    return {
      totals: { requests: null },
      rows,
      complete: false,
      summary: {
        mode: 'unreconciled', scope: 'both', partial: true, truncated, bySource,
        reason: '缺少完整脚本明细，无法核对 Workers 与 Pages 是否重叠，未跨源相加',
      },
    }
  }

  const activeName = w.hasData ? 'workers' : 'pages'
  const active = w.hasData ? w : p
  const other = w.hasData ? p : w
  const activeLabel = activeName === 'workers' ? 'Workers' : 'Pages'
  const otherLabel = activeName === 'workers' ? 'Pages' : 'Workers'

  if (active.aggOk) {
    const bySource = {
      workers: activeName === 'workers' ? active.aggVal : (other.isEmpty ? 0 : null),
      pages: activeName === 'pages' ? active.aggVal : (other.isEmpty ? 0 : null),
    }
    if (other.isEmpty) {
      const reason = active.bdTruncated
        ? `${activeLabel} 官方月汇总（${otherLabel} 本月无记录；明细仅前 100 项）`
        : `${activeLabel} 官方月汇总（${otherLabel} 本月无调用记录）`
      return {
        totals: { requests: active.aggVal },
        rows,
        complete: true,
        summary: {
          mode: 'official', scope: activeName, partial: false,
          truncated: active.bdTruncated, otherSource: 'empty', bySource, reason,
        },
      }
    }
    const reason = `${otherLabel} 读取失败（${shortError(other.failCode)}），仅展示 ${activeLabel} 月汇总` +
      (active.bdTruncated ? '；明细仅前 100 项' : '')
    return {
      totals: { requests: active.aggVal },
      rows,
      complete: false,
      summary: {
        mode: 'single_source', scope: activeName, partial: true,
        truncated: active.bdTruncated, otherSource: other.failCode, bySource, reason,
      },
    }
  }

  const bySource = {
    workers: activeName === 'workers' ? active.bdSum : (other.isEmpty ? 0 : null),
    pages: activeName === 'pages' ? active.bdSum : (other.isEmpty ? 0 : null),
  }
  const lead = active.aggErr
    ? `${activeLabel} 账户汇总读取失败（${shortError(active.aggErr)}），已按当月明细合计`
    : `${activeLabel} 账户汇总未返回，已按当月明细合计`
  const tail = [
    active.bdTruncated ? '明细已达前 100 项上限' : '',
    other.isFailed ? `${otherLabel} 读取失败（${shortError(other.failCode)}）未计入` : `${otherLabel} 本月无记录`,
  ].filter(Boolean).join('；')
  return {
    totals: { requests: active.bdSum },
    rows,
    complete: false,
    summary: {
      mode: 'breakdown', scope: activeName, partial: true,
      truncated: active.bdTruncated, otherSource: other.isFailed ? other.failCode : 'empty',
      bySource, reason: tail ? `${lead}（${tail}）` : lead,
    },
  }
}

export function makeHistory(product, month, window, samples, inventory = []) {
  const { start, end, partial } = window
  const allFailed = Object.values(samples).every((sample) => sample.code)
  if (allFailed && Object.values(samples).some((sample) => sample.code !== 'empty')) {
    return { code: Object.values(samples).find((sample) => sample.code !== 'empty').code }
  }

  const from = (id) => samples[id]?.data
  const breakdown = (id) => from(id)?.items ?? []
  let totals
  let rows = []
  let complete = false
  let summary = null
  if (product === 'workers') {
    const res = reconcileWorkersHistory(samples)
    totals = res.totals
    rows = res.rows
    complete = res.complete
    summary = res.summary
  } else if (product === 'd1') {
    const names = new Map(
      inventory
        .filter((item) => item?.labelKind === 'name' ||
          (!item?.labelKind && typeof item?.label === 'string' &&
            item.label !== '' && item.label !== '未命名' && !/^数据库 [0-9a-f]{8}$/i.test(item.label)))
        .map(({ id, label }) => [id, label]),
    )
    const d1Agg = from('d1')
    const d1Bd = from('d1Databases')
    rows = breakdown('d1Databases').map((row) => {
      const knownName = names.get(row.id)
      return {
        ...row,
        label: knownName ?? row.label,
        labelKind: knownName ? 'name' : (row.labelKind ?? (row.label === '未命名' ? 'unnamed' : 'id')),
      }
    })
    if (d1Agg) {
      totals = { read: d1Agg.read, write: d1Agg.write }
      const zeroEmpty = d1Agg.read === 0 && d1Agg.write === 0 && samples.d1Databases?.code === 'empty'
      complete = Boolean((d1Bd && !d1Bd.truncated) || zeroEmpty)
      summary = {
        mode: 'official', scope: 'd1', partial: Boolean(d1Bd?.truncated), truncated: Boolean(d1Bd?.truncated),
        reason: d1Bd?.truncated ? 'D1 官方月汇总（数据库明细仅前 100 项）' : '',
      }
    } else if (rows.length > 0) {
      totals = {
        read: rows.reduce((sum, row) => sum + row.read, 0),
        write: rows.reduce((sum, row) => sum + row.write, 0),
      }
      complete = false
      const aggErr = samples.d1?.code && samples.d1.code !== 'empty' ? shortError(samples.d1.code) : ''
      const truncated = Boolean(d1Bd?.truncated)
      summary = {
        mode: 'breakdown', scope: 'd1', partial: true, truncated,
        reason: (aggErr ? `D1 账户汇总读取失败（${aggErr}），已按数据库明细合计` : 'D1 账户汇总未返回，已按数据库明细合计') +
          (truncated ? '（仅前 100 库）' : ''),
      }
    } else {
      totals = { read: null, write: null }
      summary = { mode: 'empty', scope: 'none', partial: false, truncated: false, reason: '该月暂无 D1 读写记录' }
    }
  } else if (product === 'kv') {
    const ops = from('kv')
    totals = Object.fromEntries(['read', 'write', 'delete', 'list'].map((id) => [id, ops?.counts[id] ?? null]))
    complete = !!ops && !ops.uncertain
    summary = ops
      ? {
          mode: 'official', scope: 'kv', partial: !!ops.uncertain, truncated: !!ops.uncertain,
          reason: ops.uncertain ? '存在其他操作类型或结果已达返回上限' : '',
        }
      : { mode: 'empty', scope: 'none', partial: false, truncated: false, reason: '该月暂无 KV 操作记录' }
  } else {
    const ops = from('r2Ops')
    totals = { classA: ops?.complete ? ops.classified.StandardA ?? 0 : null,
      classB: ops?.complete ? ops.classified.StandardB ?? 0 : null, standardStorage: null }
    summary = !ops
      ? { mode: 'empty', scope: 'none', partial: false, truncated: false, reason: '该账期暂无 R2 操作记录' }
      : ops.complete
        ? { mode: 'official', scope: 'r2', partial: false, truncated: false, reason: '' }
        : {
            mode: 'partial', scope: 'r2', partial: true, truncated: !!ops.truncated,
            reason: ops.truncated ? 'R2 操作明细已达上限，无法完整分类 Class A/B' : '部分操作缺少存储类或状态信息，无法完整分类 Class A/B',
          }
  }
  const available = rows.length > 0 || Object.values(totals).some(Number.isFinite)
  const coverage = !available ? 'none' : complete && !partial ? 'complete' : 'partial'
  return { history: { product, month, start, end, totals, rows, coverage, summary } }
}
