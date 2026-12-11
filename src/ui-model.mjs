import { DAY, windows } from './windows.mjs'

const GB = 1e9
const number = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 7 })
const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const taipei = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

export const timeLabel = (time) => Number.isFinite(time) ? taipei.format(time) : '待确认'
export const formatValue = (value, unit) => {
  if (!Number.isFinite(value)) return '—'
  if (unit === 'GB' && value > 0 && value < 0.01 * GB) {
    return (value < 1e4 ? number.format(value) + ' B' : decimal.format(value / 1e6) + ' MB')
  }
  return unit === 'GB' ? decimal.format(value / GB) + ' GB' :
    unit === 'GB-month' ? decimal.format(value) + ' GB-month' : number.format(value) + ' ' + unit
}

export function formatCompactValue(value, unit) {
  if (!Number.isFinite(value)) return '—'
  if (unit === 'GB-month') return decimal.format(value) + ' GB·月'
  if (unit === 'GB' || value < 10000) return formatValue(value, unit)
  const scale = value >= 100000000 ? 100000000 : 10000
  return decimal.format(value / scale) + (scale === 10000 ? ' 万' : ' 亿') + unit
}

export const groups = [
  { id: 'workers', title: 'Workers + Pages Functions', primary: ['workers.requests'] },
  { id: 'd1', title: 'D1', primary: ['d1.read', 'd1.write', 'd1.storageIncluded', 'd1.storage'] },
  { id: 'kv', title: 'Workers KV', primary: ['kv.read', 'kv.write', 'kv.delete', 'kv.list', 'kv.storageIncluded', 'kv.storage'] },
  { id: 'r2', title: 'R2', primary: ['r2.standardStorage', 'r2.classA', 'r2.classB', 'r2.current'] },
]

const hard = 'hard'
const included = 'included'
const usage = 'usage'
const current = 'current'
const paidMonth = 'paid'
const r2Month = 'r2'
const billingRule = '月度包含量按账单期的 GB-month 比较，超出后按量计费。'

function usageEntries(paid) {
  const prefix = paid ? '超出包含量后按量计费。' : '对应操作达到上限时可能失败，下一 UTC 日恢复。'
  const limit = (freeValue, paidValue) => paid ? paidValue : freeValue
  const kind = paid ? included : hard
  return [
    ['workers', 'workers.requests', '共享请求', '次', limit(100000, 10000000), kind, usage,
      paid ? prefix : '耗尽共享日额时，动态请求可能被拒；Pages 可能依项目的失败行为提供静态响应。'],
    ['d1', 'd1.read', '读取行数', '行', limit(5000000, 25000000000), kind, usage, prefix],
    ['d1', 'd1.write', '写入行数', '行', limit(100000, 50000000), kind, usage, prefix],
    ['kv', 'kv.read', '读取键', '键', limit(100000, 10000000), kind, usage, prefix],
    ['kv', 'kv.write', '写入键', '键', limit(1000, 1000000), kind, usage, prefix],
    ['kv', 'kv.delete', '删除键', '键', limit(1000, 1000000), kind, usage, prefix],
    ['kv', 'kv.list', '列出请求', '次', limit(1000, 1000000), kind, usage, prefix],
  ]
}

function quotaRows(plan) {
  const paid = plan === 'paid'
  return [
    ...usageEntries(paid),
    ['d1', 'd1.storage', '账户存储', 'GB', paid ? 1000 * GB : 5 * GB, hard, current, '达到平台容量上限后，扩容写入可能失败。'],
    ['d1', 'd1.largest', '最大单库容量', 'GB', paid ? 10 * GB : 0.5 * GB, hard, current, '单库上限独立计算，达到后扩容写入可能失败。'],
    ...(paid ? [['d1', 'd1.storageIncluded', '月度计费存储', 'GB-month', 5, included, paidMonth, billingRule]] : []),
    ['kv', 'kv.storage', '当前存储', 'GB', paid ? null : GB, paid ? 'observed' : hard, current,
      paid ? 'Paid 常规 KV 的账户和单命名空间存储容量不限。' : 'Free 的账户和单命名空间容量上限均为 1 GB。'],
    ...(paid ? [['kv', 'kv.storageIncluded', '月度计费存储', 'GB-month', 1, included, paidMonth, billingRule]] : []),
    ['r2', 'r2.standardStorage', 'Standard 存储', 'GB-month', 10, included, r2Month, '超过月包含量后按量计费。'],
    ['r2', 'r2.classA', 'Standard Class A', '次', 1000000, included, r2Month, '超过月包含量后按量计费。'],
    ['r2', 'r2.classB', 'Standard Class B', '次', 10000000, included, r2Month, '超过月包含量后按量计费。'],
    ['r2', 'r2.iaStorage', 'IA 计费存储', 'GB-month', null, 'metered', r2Month, '按量计费，最短计费存储期 30 天。'],
    ['r2', 'r2.iaA', 'IA Class A', '次', null, 'metered', r2Month, '按 IA 费率独立计费。'],
    ['r2', 'r2.iaB', 'IA Class B', '次', null, 'metered', r2Month, '按 IA 费率独立计费，另有检索费用。'],
    ['r2', 'r2.current', '近期对象体积', 'GB', null, 'observed', current, '最近的桶观测，供查看对象体积。'],
    ['r2', 'r2.operations', '操作观测', '次', null, 'observed', 'r2Activity', 'Analytics 返回的操作次数。'],
  ]
}

export function quotaMetrics(config, snapshot, now, { freeView = false } = {}) {
  const plan = freeView ? 'free' : config.plan
  const periods = windows({ ...config, plan }, now)
  return quotaRows(plan).map(([group, id, label, unit, limit, kind, scope, impact]) => {
    const period = scope === 'r2Activity' ? periods.r2 ?? periods.daily : periods[scope]
    const reset = period?.end ?? null
    const reading = snapshot?.metrics[id]
    const sameWindow = scope === current || (reading?.windowStart === (period?.start ?? null) && reading?.windowEnd === reset)
    const priorWindowReading = Boolean(
      snapshot?.priorWindow &&
      !sameWindow &&
      scope !== current &&
      reading?.unit === unit &&
      Number.isFinite(reading?.windowStart) &&
      Number.isFinite(reading?.windowEnd) &&
      (Number.isFinite(reading?.value) || reading?.observation),
    )
    const expiredCapacity = scope === current && (snapshot?.attemptedAt ?? snapshot?.at) < periods.daily.start
    const sample = (sameWindow || priorWindowReading) && reading?.unit === unit ? {
      ...reading,
      stale: reading.stale || expiredCapacity || priorWindowReading,
      cached: snapshot.cached === true,
      priorWindow: priorWindowReading || (scope === current && Boolean(snapshot?.priorWindow && expiredCapacity)),
    } : null
    const metricLabel = id === 'workers.requests' && sample?.quality === 'partial' ?
      (sample.source === 'Pages Functions Analytics' ? 'Pages Functions 请求' : 'Workers 请求') : label
    const comparable = unit !== 'GB-month' ||
      (period && (sample?.quality === 'billing' || sample?.quality === 'demo'))
    const value = comparable && Number.isFinite(sample?.value) ? sample.value : null
    const ratio = value !== null && limit && !sample.stale && sample.quality !== 'partial' ? value / limit : null
    const reference = (freeView || plan === 'unconfirmed') && config.plan !== 'free' && group !== 'r2' && limit !== null
    const status = metricStatus(ratio, value, sample, kind, reference, id)
    const limitLabel = limit === null ? '' : scope === r2Month ? 'Standard 免费参考' :
      plan !== 'paid' ? 'Free 参考' : kind === included ? '月包含量' : '容量上限'
    const periodNote = scope === current ? '近期观测' :
      scope === usage && config.plan === 'unconfirmed' ? '今日 UTC 用量 · 套餐待确认' :
      reset ? timeLabel(reset) + ' 台北' : scope === r2Month ? 'R2 账期待确认' :
        config.plan === 'paid' ? 'Paid 月期待确认' : '套餐待确认'
    return {
      group, id, label: metricLabel, unit, limit, limitLabel, value, ratio, kind, reference, sample, status, reset, periodNote,
      impact: reference ? '以 Free 额度作参考。' + impact : impact,
      remainder: ratio === null || reference ? null : Math.max(0, limit - value),
      over: ratio === null || reference ? null : Math.max(0, value - limit),
    }
  })
}

const PARTIAL_ERROR_SHORT = {
  auth: '登录过期',
  denied: '无权限',
  rate: '请求受限',
  timeout: '超时',
  network: '网络异常',
  service: '服务异常',
  contract: '返回异常',
}

function workersPartialInfo(sample) {
  const reason = sample?.partialReason
  const otherErr = sample?.partialOtherCode ? (PARTIAL_ERROR_SHORT[sample.partialOtherCode] ?? '失败') : ''
  if (reason === 'pages_failed') {
    return { tag: '仅 Workers', hint: otherErr ? `Pages 暂缺（${otherErr}）` : 'Pages 暂缺' }
  }
  if (reason === 'workers_failed') {
    return { tag: '仅 Pages', hint: otherErr ? `Workers 暂缺（${otherErr}）` : 'Workers 暂缺' }
  }
  if (reason === 'overlap') {
    return { tag: '脚本重名', hint: '存在同名脚本，未跨源相加' }
  }
  if (reason === 'unverified_overlap') {
    return { tag: '未核重叠', hint: '明细不完整，无法排除重叠' }
  }
  if (reason === 'window_mismatch') {
    return { tag: '窗口未对齐', hint: 'Workers 与 Pages 采样窗口未对齐' }
  }
  if (reason === 'pages_unconfirmed') {
    return { tag: '仅 Workers', hint: 'Pages 暂未确认，不按 0 合计' }
  }
  if (reason === 'workers_unconfirmed') {
    return { tag: '仅 Pages', hint: 'Workers 暂未确认，不按 0 合计' }
  }
  if (sample?.source === 'Pages Functions Analytics') {
    return { tag: '仅 Pages', hint: '仅读取到 Pages Functions 观测值' }
  }
  return { tag: '仅 Workers', hint: '仅读取到 Workers 观测值' }
}

function metricStatus(ratio, value, sample, kind, reference, metricId = '') {
  if (sample?.priorWindow) return { level: 'stale', text: '旧窗口', rank: 1 }
  if (sample?.stale) return { level: 'stale', text: '已过期', rank: 2 }
  if (value !== null && sample?.quality === 'partial') {
    const text = metricId === 'workers.requests' ? workersPartialInfo(sample).tag :
      metricId === 'kv.storage' ? '已观测' : '部分观测'
    return { level: 'neutral', text, rank: 0 }
  }
  if (ratio !== null && ratio >= 1) {
    if (reference) return { level: 'info', text: ratio > 1 ? '超过 Free 参考' : '达到 Free 参考', rank: 0 }
    if (kind === included) {
      const approximate = sample.quality === 'estimate'
      const exceeded = ratio > 1 ? '超出包含量' : '用完包含量'
      return { level: 'warn', text: approximate ? '读数' + exceeded : exceeded, rank: 4 }
    }
    if (sample.quality === 'estimate') return { level: 'warn', text: '估算达线', rank: 4 }
    return { level: 'critical', text: ratio > 1 ? '超限' : '用满', rank: 5 }
  }
  if (ratio !== null && ratio >= 0.8) return { level: 'warn', text: reference ? '接近免费额度参考' : '接近额度', rank: 3 }
  if (value === null) return { level: 'unknown', text: sample?.noRecords ? '暂无记录' : '暂无读数', rank: 0 }
  return { level: value === 0 || ratio === null ? 'neutral' : 'info', text: value === 0 ? '未使用' : '', rank: 0 }
}

export const percent = (metric) => metric.ratio === null ? '—' :
  new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 }).format(metric.ratio)

export function priority(a, b) {
  return b.status.rank - a.status.rank || (b.ratio ?? -1) - (a.ratio ?? -1)
}

export const MIN_THRESHOLD = 1
export const MAX_THRESHOLD = 100

export const DEFAULT_THRESHOLDS = Object.freeze({
  workers: 80,
  d1Ops: 80,
  d1Storage: 80,
  kvOps: 80,
  kvStorage: 80,
  r2: 80,
})

export const THRESHOLD_ITEMS = Object.freeze([
  { key: 'workers', label: 'Workers + Pages 日额' },
  { key: 'd1Ops', label: 'D1 日读写行数' },
  { key: 'd1Storage', label: 'D1 存储容量' },
  { key: 'kvOps', label: 'KV 每日操作' },
  { key: 'kvStorage', label: 'KV 存储容量' },
  { key: 'r2', label: 'R2 账期估算' },
])

const METRIC_THRESHOLD_KEY = {
  'workers.requests': 'workers',
  'd1.read': 'd1Ops',
  'd1.write': 'd1Ops',
  'd1.storage': 'd1Storage',
  'd1.largest': 'd1Storage',
  'kv.read': 'kvOps',
  'kv.write': 'kvOps',
  'kv.delete': 'kvOps',
  'kv.list': 'kvOps',
  'kv.storage': 'kvStorage',
  'r2.standardStorage': 'r2',
  'r2.classA': 'r2',
  'r2.classB': 'r2',
}

const METRIC_META = {
  'workers.requests': { shortLabel: '共享', cycle: '日额' },
  'd1.read': { shortLabel: '读取', cycle: '日额' },
  'd1.write': { shortLabel: '写入', cycle: '日额' },
  'd1.storage': { shortLabel: '存储', cycle: '容量' },
  'd1.largest': { shortLabel: '单库', cycle: '容量' },
  'kv.read': { shortLabel: '读取', cycle: '日额' },
  'kv.write': { shortLabel: '写入', cycle: '日额' },
  'kv.delete': { shortLabel: '删除', cycle: '日额' },
  'kv.list': { shortLabel: '列出', cycle: '日额' },
  'kv.storage': { shortLabel: '存储', cycle: '容量' },
  'r2.standardStorage': { shortLabel: '月存储', cycle: '月额' },
  'r2.classA': { shortLabel: 'Class A', cycle: '月额' },
  'r2.classB': { shortLabel: 'Class B', cycle: '月额' },
  'r2.iaStorage': { shortLabel: 'IA 存储', cycle: '月额' },
  'r2.iaA': { shortLabel: 'IA Class A', cycle: '月额' },
  'r2.iaB': { shortLabel: 'IA Class B', cycle: '月额' },
  'r2.current': { shortLabel: '当前', cycle: '快照' },
}

export function normalizeThresholds(input) {
  const result = { ...DEFAULT_THRESHOLDS }
  if (!input || typeof input !== 'object') return result
  for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
    const val = input[key]
    if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) continue
    const raw = Number(val)
    if (Number.isFinite(raw)) {
      result[key] = Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, Math.round(raw)))
    }
  }
  return result
}

export function thresholdKeyFor(metricId) {
  return METRIC_THRESHOLD_KEY[metricId] ?? null
}

const intFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const decFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const pctFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })

export function formatPercentValue(pct) {
  if (pct > 0 && pct < 0.1) return '<0.1%'
  return Number.isFinite(pct) ? pctFmt.format(pct) + '%' : '—'
}

export function formatBytes(value) {
  if (!Number.isFinite(value)) return '—'
  if (value === 0) return '0 GB'
  if (value > 0 && value < 0.01 * GB) {
    return value < 1e4 ? intFmt.format(Math.round(value)) + ' B' : decFmt.format(value / 1e6) + ' MB'
  }
  return decFmt.format(value / GB) + ' GB'
}

export function formatMetricValue(value, unit) {
  if (!Number.isFinite(value)) return '—'
  if (unit === 'GB') return formatBytes(value)
  if (unit === 'GB-month') return decFmt.format(value) + ' GB·月'
  return intFmt.format(Math.round(value)) + (unit ? ' ' + unit : '')
}

export function formatQuotaPair(value, limit, unit) {
  const hasValue = Number.isFinite(value)
  const hasLimit = Number.isFinite(limit)
  if (!hasLimit) {
    return { used: hasValue ? formatMetricValue(value, unit) : '—', limit: '' }
  }
  if (unit === 'GB') {
    const limitText = '/ ' + formatBytes(limit)
    if (!hasValue) return { used: '—', limit: limitText }
    if (value === 0) return { used: '0', limit: limitText }
    if (value > 0 && value < 0.01 * GB) return { used: formatBytes(value), limit: limitText }
    return { used: decFmt.format(value / GB), limit: limitText }
  }
  if (unit === 'GB-month') {
    const limitText = '/ ' + decFmt.format(limit) + ' GB·月'
    return { used: hasValue ? decFmt.format(value) : '—', limit: limitText }
  }
  const limitText = '/ ' + intFmt.format(Math.round(limit)) + (unit ? ' ' + unit : '')
  return { used: hasValue ? intFmt.format(Math.round(value)) : '—', limit: limitText }
}

export function evaluateMetric(metric, thresholds = DEFAULT_THRESHOLDS) {
  const meta = METRIC_META[metric.id] ?? { shortLabel: metric.label, cycle: '' }
  const category = thresholdKeyFor(metric.id)
  const sample = metric.sample
  const partial = sample?.quality === 'partial'
  const threshold = category && !sample?.cached && !sample?.stale && !partial ?
    (thresholds[category] ?? DEFAULT_THRESHOLDS[category]) : null
  let shortLabel = meta.shortLabel
  if (metric.id === 'workers.requests' && sample?.quality === 'partial' && metric.value !== null) {
    shortLabel = sample.source === 'Pages Functions Analytics' ? 'Pages' : 'Workers'
  }

  if (sample?.priorWindow) {
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold: null, pct: null, observedPct: null, triggers: false, code: 'stale', tag: '旧窗口', rank: 1 }
  }
  if (sample?.stale) {
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, observedPct: null, triggers: false, code: 'stale', tag: '已过期', rank: 1 }
  }
  if (partial && metric.value !== null) {
    const isWorkers = metric.id === 'workers.requests'
    const isKvStorage = metric.id === 'kv.storage'
    const info = isWorkers ? workersPartialInfo(sample) :
      isKvStorage ? { tag: '已观测', hint: '最新 UTC 日各命名空间峰值之和（覆盖与同步时刻待核实）' } :
        { tag: '部分观测', hint: '' }
    const observedPct = (isWorkers || isKvStorage) && metric.limit && !sample.stale
      ? (metric.value / metric.limit) * 100
      : null
    return {
      ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null,
      observedPct, partialHint: info.hint, triggers: false, code: 'partial', tag: info.tag, rank: 0,
    }
  }
  if (metric.limit === null) {
    if (metric.value === null) {
      if (sample?.noRecords) {
        return { ...metric, shortLabel, cycle: meta.cycle, category, threshold: null, pct: null, triggers: false, code: 'noRecords', tag: '无记录', rank: 0 }
      }
      if (sample && sample.at === null) {
        return { ...metric, shortLabel, cycle: meta.cycle, category, threshold: null, pct: null, triggers: false, code: 'failed', tag: '读取失败', rank: 0 }
      }
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold: null, pct: null, triggers: false, code: 'missing', tag: sample ? '缺数' : '待采集', rank: 0 }
    }
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold: null, pct: null, triggers: false, code: 'obs', tag: '', rank: 0 }
  }

  const isR2Monthly = metric.id === 'r2.standardStorage' || metric.id === 'r2.classA' || metric.id === 'r2.classB'
  const inCurrentPeriod = isR2Monthly ? metric.reset !== null : true

  if (!inCurrentPeriod || metric.value === null || metric.ratio === null) {
    if (!sample) {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'missing', tag: '待采集', rank: 0 }
    }
    if (sample.noRecords) {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'noRecords', tag: '无记录', rank: 0 }
    }
    if (metric.id === 'r2.standardStorage') {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'missing', tag: metric.reset === null ? '账期未确认' : '无账单读数', rank: 0 }
    }
    if (isR2Monthly) {
      if (sample.at === null) {
        return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'failed', tag: '读取失败', rank: 0 }
      }
      if (metric.reset === null) {
        return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'unverified', tag: '账期未确认', rank: 0 }
      }
      if (sample.observation && Number.isFinite(sample.observation.value)) {
        return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'partial', tag: '已观测 · 分类未完整', rank: 0 }
      }
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'missing', tag: '缺数', rank: 0 }
    }
    if (metric.id.startsWith('kv.') && sample.observation) {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'missing', tag: '键数待核实', rank: 0 }
    }
    if (sample.at === null) {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'failed', tag: '读取失败', rank: 0 }
    }
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct: null, triggers: false, code: 'missing', tag: '缺数', rank: 0 }
  }

  const pct = metric.ratio * 100
  const atLimit = metric.value >= metric.limit
  const overLimit = metric.value > metric.limit
  const hitsThreshold = threshold !== null && pct >= threshold - 1e-9

  if (sample?.cached) {
    const tag = metric.reference && atLimit ? (overLimit ? '超参考' : '达参考') : ''
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold: null, pct, triggers: false, code: 'reference', tag, rank: 0 }
  }
  if (metric.reference) {
    if (atLimit) {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: true, code: 'refAlert', tag: overLimit ? '超参考' : '达参考', rank: 3 }
    }
    if (hitsThreshold) {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: true, code: 'refAlert', tag: '参考提醒', rank: 3 }
    }
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: false, code: 'reference', tag: '', rank: 0 }
  }
  if (atLimit) {
    if (sample?.quality === 'estimate') {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: true, code: 'alert', tag: overLimit ? '估算越线' : '估算达线', rank: 4 }
    }
    if (metric.kind === included) {
      return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: true, code: 'alert', tag: overLimit ? '超包含量' : '用满包含量', rank: 4 }
    }
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: true, code: 'over', tag: overLimit ? '超限' : '用满', rank: 5 }
  }
  if (hitsThreshold) {
    return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: true, code: 'alert', tag: '需关注', rank: 4 }
  }
  return { ...metric, shortLabel, cycle: meta.cycle, category, threshold, pct, triggers: false, code: metric.value === 0 ? 'zero' : 'ok', tag: '', rank: 2 }
}

export function demoModel(plan, now) {
  const date = new Date(now)
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString().slice(0, 10)
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
  const config = { plan, paidFrom: start, paidTo: end, r2From: start, r2To: end }
  const periods = windows(config, now)
  const paid = plan === 'paid'
  const examples = {
    'workers.requests': paid ? 10340000 : 96240,
    'd1.read': paid ? 18800000000 : 3125000,
    'd1.write': paid ? 21400000 : 43800,
    'd1.storage': paid ? 6.23 * GB : 3.81 * GB,
    'd1.largest': paid ? 3.4 * GB : 0.42 * GB,
    'd1.storageIncluded': 4.35,
    'kv.read': paid ? 7200000 : 68170,
    'kv.write': paid ? 610400 : 845,
    'kv.delete': paid ? 470000 : 98,
    'kv.list': paid ? 320500 : 154,
    'kv.storage': (paid ? 1.45 : 0.62) * GB,
    'kv.storageIncluded': 0.76,
    'r2.standardStorage': 7.3,
    'r2.classA': 481200,
    'r2.classB': 3226000,
    'r2.iaStorage': 1.46,
    'r2.iaA': 1800,
    'r2.iaB': 93650,
    'r2.current': 8.95 * GB,
  }
  return {
    config,
    snapshot: {
      at: now - Math.min(41_000, now % DAY), attemptedAt: now,
      metrics: Object.fromEntries(quotaRows(plan).map(([, id,, unit,,, scope]) => [
        id, { value: examples[id], unit, at: now, quality: 'demo', source: '示例数据', note: '',
          windowStart: periods[scope]?.start ?? null, windowEnd: periods[scope]?.end ?? null },
      ])),
      details: {
        workers: [{ label: 'Workers', value: paid ? 9240000 : 87340, unit: '次' },
          { label: 'Pages Functions', value: paid ? 1100000 : 8900, unit: '次' }],
        d1: [{ label: 'app-data · 单库容量', value: examples['d1.largest'], unit: 'GB' }],
        r2: [{ label: 'assets · Standard', value: 7.25 * GB, unit: 'GB' },
          { label: 'archive · IA', value: 1.7 * GB, unit: 'GB' }],
      },
    },
  }
}
