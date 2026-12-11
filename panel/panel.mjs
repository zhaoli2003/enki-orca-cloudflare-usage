import {
  DEFAULT_THRESHOLDS,
  MAX_THRESHOLD,
  MIN_THRESHOLD,
  THRESHOLD_ITEMS,
  evaluateMetric,
  formatMetricValue,
  formatPercentValue,
  formatQuotaPair,
  groups,
  normalizeThresholds,
  quotaMetrics,
  timeLabel,
} from '../src/ui-model.mjs'
import { cycle, windows } from '../src/windows.mjs'

const SVG_NS = 'http://www.w3.org/2000/svg'
const D1_FREE_DB_LIMIT = 10
const CURRENT_MONTH_TTL_MS = 60_000
const DAY_MS = 86_400_000
const GITHUB_REPOSITORY = {
  url: 'https://github.com/zhaoli2003/enki-orca-cloudflare-usage',
  published: false,
}

const host = globalThis.orca
const find = (id) => document.getElementById(id)
const bridge = (name, payload, signal) => host.plugin.request(name, payload, { signal, timeoutMs: 22_000 })

const PRODUCT_SHORT = {
  workers: 'Workers / Pages',
  d1: 'D1',
  kv: 'Workers KV',
  r2: 'R2',
}

const POLICIES = {
  workers: {
    teaser: '共享 10 万/日 · 无月限 · 静态免费 · 构建 500/月',
    rules: [
      { lead: '共享日额：', text: 'Workers 与 Pages Functions 共享每日 100,000 次免费请求（UTC 00:00 / 台北 08:00 重置）。' },
      { lead: '无独立月上限：', text: '免费请求仅按每日 10 万计，无单独月度请求配额。' },
      { lead: '纯静态与构建：', text: 'Pages / Assets 纯静态访问免费，不计入请求额度；Pages Free 每月 500 次构建独立计量。' },
    ],
  },
  d1: {
    teaser: '读 500 万/日 · 写 10 万/日 · 10 库 · 5 GB / 单库 500 MB',
    rules: [
      { lead: '当日读写：', text: '每日读取 5,000,000 行、写入 100,000 行（UTC 00:00 / 台北 08:00 重置）。' },
      { lead: '库数与容量：', text: 'Free 最多 10 个数据库；账户总存储 5 GB，单库上限 500 MB。' },
      { lead: '数据分层：', text: '按库读写明细来自当日/当月 Analytics；近期容量为数据库清单或存储快照，与流量时段独立。' },
    ],
  },
  kv: {
    teaser: '读 10 万/日 · 写/删/列各 1,000/日 · 1 GB · 按键计额',
    rules: [
      { lead: '每日额度：', text: '读取 100,000 键/日；写入、删除、列出分别为 1,000/日（UTC 00:00 重置），总存储 1 GB。' },
      { lead: '键数与请求：', text: '读、写、删按「键」计额，列出按请求计额；仅有请求次数观测时不与按键限额做进度比较。' },
      { lead: '存储口径：', text: '近期存储为最新 UTC 日各命名空间峰值之和，与当日操作观测分开展示。' },
    ],
  },
  r2: {
    teaser: 'Standard 10 GB·月 · Class A 100 万 · B 1,000 万 · IA 另计',
    rules: [
      { lead: 'Standard 免费包含量：', text: '独立于 Workers Free/Paid 套餐，每个已确认账期含 Standard 存储 10 GB·月、Class A 1,000,000 次、Class B 10,000,000 次，超出按量计费。' },
      { lead: 'IA 独立计费：', text: 'Infrequent Access（IA）存储与操作不计入 Standard 免费包含量，按 IA 费率独立计量。' },
      { lead: '快照与操作：', text: '桶容量为近期对象体积快照（GB），与月度平均存储（GB·月）不同；操作观测为账户级按类型统计，账期未确认时展示当日 UTC。' },
    ],
  },
}

const emptyConfig = { account: '', plan: 'unconfirmed', paidFrom: '', paidTo: '', r2From: '', r2To: '' }

const state = {
  loading: true,
  loginBusy: false,
  login: { phase: 'idle' },
  selectedAccount: '',
  config: emptyConfig,
  configured: false,
  needsLogin: false,
  protectedAtRest: undefined,
  thresholds: { ...DEFAULT_THRESHOLDS },
  savedThresholds: { ...DEFAULT_THRESHOLDS },
  thresholdError: null,
  thresholdsOpen: false,
  filter: 'all',
  focusedProduct: 'workers',
  policyOpen: { workers: false, d1: false, kv: false, r2: false },
  periods: { workers: 'today', d1: 'today', kv: 'today', r2: 'current' },
  historyCache: {},
  historyLoading: {},
  historyInFlight: null,
  wpSource: 'all',
  wpSort: 'usage_desc',
  d1Query: '',
  r2CycleOpen: false,
  r2CycleFrom: '',
  r2CycleTo: '',
  r2CycleError: null,
  r2CycleSaving: false,
  snapshot: null,
  refreshing: false,
  saving: false,
  message: null,
  messageTone: 'info',
  revision: 0,
  inFlight: null,
}

let timer
let loginTimer
let loginSequence = 0
let thresholdSeq = 0
let thresholdValidationAt = 0
let loadSequence = 0
let activeSelect = null

const fault = {
  invalidConfig: '请检查账户配置。',
  invalidCycle: 'R2 账期需为有效的起止日期（结束晚于开始且不超过 31 天）。',
  invalidThresholds: '阈值需为 1 到 100 的整数百分比。',
  tokenRequired: '请重新连接 Cloudflare。',
  keyring: 'Orca 的系统密钥库不可用，登录授权无法保存。',
  unconfigured: '请先连接 Cloudflare。',
  deleteSecret: '连接已停用，密钥删除失败。请点退出登录重试。',
  localFailure: 'Orca 无法完成此操作，请重试。',
  cacheFailed: '已刷新读数，本机缓存写入失败。',
  refreshFailed: '刷新失败，保留可用的上次读数。',
  loginCallback: 'Orca 无法打开本机登录回调，请重试。',
  loginRegistration: 'Cloudflare 暂时无法接受登录请求，请重试。',
  loginNetwork: '暂时无法连接 Cloudflare 登录服务，请重试。',
  loginResponse: 'Cloudflare 返回的授权响应无效，请重新登录。',
  loginExchange: 'Cloudflare 未接受这次授权，请重新登录。',
  loginScope: 'Cloudflare 没有授予账户用量读取权限。重新登录时，请在 Edit Permissions 中勾选 Account Analytics Read。',
  loginScopeExtra: 'Cloudflare 返回了额度面板范围之外的权限。重新登录时，请保留默认勾选。',
  loginAccountDenied: 'Cloudflare 拒绝读取账户列表。请确认登录的用户有该账户的访问权限。',
  loginTimeout: '登录超时，请重新打开授权页面。',
  loginExpired: 'Cloudflare 登录已过期，请重新登录。',
  loginDeclined: 'Cloudflare 授权未完成。',
  loginAccounts: 'Cloudflare 未返回可用的账户列表。',
  loginNoAccounts: '这次授权没有可访问的 Cloudflare 账户。',
  r2CycleUnknown: 'R2 账期未确认，暂不可查历史。',
  r2PeriodUnverified: 'R2 账期未确认，暂不可查历史。',
  periodUnverified: '账期未确认，暂不可查历史。',
  unverified: '账期未确认，暂不可查历史。',
  historyUnavailable: '所选月份超出 Cloudflare Analytics 保留期（Workers 90 天，D1 / KV 31 天）。',
  invalidMonth: '所选月份无效。',
  invalidProduct: '不支持该产品的历史查询。',
  auth: '登录已过期，请重新连接 Cloudflare。',
  denied: '无权限读取该月历史。',
  timeout: '历史查询超时，请重试。',
  rate: 'Cloudflare API 请求受限，请稍后重试。',
  rateLimited: '请求受限，请稍后重试。',
  network: '无法连接 Cloudflare API，请重试。',
  service: 'Cloudflare API 暂时不可用，请稍后重试。',
  contract: '数据集返回格式异常，请稍后重试。',
  unsupported: '当前版本暂不支持该月历史。',
}

const dateShortFmt = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', month: '2-digit', day: '2-digit' })

function formatUtcRange(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return ''
  const inclusiveEnd = end > start ? end - 1 : end
  return dateShortFmt.format(start) + '–' + dateShortFmt.format(inclusiveEnd)
}

function priorWindowLabel(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '旧窗口'
  if (end - start <= DAY_MS) return dateShortFmt.format(start) + ' UTC'
  return formatUtcRange(start, end) + ' 旧账期'
}

function snapshotPriorLabel(snapshot) {
  if (!snapshot?.priorWindow) return ''
  return priorWindowLabel(
    snapshot.priorWindowStart ?? snapshot.periods?.usage?.start,
    snapshot.priorWindowEnd ?? snapshot.periods?.usage?.end,
  )
}

function priorWindowBanner(snapshot) {
  if (!snapshot?.priorWindow) return null
  const label = snapshotPriorLabel(snapshot)
  const text = state.refreshing
    ? '先展示上次缓存（' + label + ' 旧窗口），正在刷新当前窗口…'
    : '当前展示上次缓存（' + label + ' 旧窗口），不计入今日占比与提醒。'
  const banner = node('div', 'prior-banner', node('span', 'prior-dot'), node('span', '', text))
  banner.dataset.priorWindow = label
  return banner
}

function currentUtcMonth(now = Date.now()) {
  const d = new Date(now)
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0')
}

function recentMonths(now, count = 6) {
  const d = new Date(now)
  const y0 = d.getUTCFullYear()
  const m0 = d.getUTCMonth()
  const out = []
  for (let i = 0; i < count; i++) {
    const dt = new Date(Date.UTC(y0, m0 - i, 1))
    const ym = dt.getUTCFullYear() + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0')
    out.push({ value: ym, label: ym, badge: i === 0 ? '本月' : '', triggerLabel: i === 0 ? ym + ' 本月' : ym })
  }
  return out
}

function node(tag, className, ...children) {
  const el = document.createElement(tag)
  if (className) el.className = className
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) el.append(child)
  }
  return el
}

function iconSvg(symbolId, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  const use = document.createElementNS(SVG_NS, 'use')
  use.setAttribute('href', '#' + symbolId)
  svg.append(use)
  return svg
}

function prodIcon(productId) {
  return node('span', 'prod-ico', iconSvg('ico-' + productId))
}

function sourceBadge(kind) {
  const isPages = kind === 'pages'
  const badge = node('span', 'type-tag' + (isPages ? ' is-pages' : ''),
    iconSvg(isPages ? 'ico-pages' : 'ico-workers', 'type-tag-ico'),
    node('span', '', isPages ? 'Pages' : 'Workers'),
  )
  badge.dataset.wpType = kind
  return badge
}

function inlineStatus(text, kind, title = '') {
  if (!text) return null
  const cls = kind === 'over' ? 'st-over' :
    kind === 'alert' ? 'st-alert' :
      kind === 'refAlert' ? 'st-ref' :
        kind === 'stale' ? 'st-stale' : 'st-muted'
  const showDot = kind === 'over' || kind === 'alert' || kind === 'refAlert' || kind === 'stale'
  const el = node('span', 'st-inline ' + cls, showDot ? node('span', 'st-dot') : null, text)
  if (title) {
    el.title = title
    el.setAttribute('aria-label', text + '：' + title)
  }
  return el
}

function statusPill(text, warn = false) {
  if (!text) return null
  return node('span', 'st-pill' + (warn ? ' is-warn' : ''), text)
}

/* ==================== Unified Accessible Animated Select ==================== */
function safeDomId(key) {
  return 'sel-' + String(key).replace(/[^a-zA-Z0-9_-]/g, '-')
}

function focusByKey(focusKey) {
  if (!focusKey) return
  const target = document.querySelector('[data-focus-key="' + CSS.escape(focusKey) + '"]')
  if (target && typeof target.focus === 'function') {
    target.focus({ preventScroll: true })
  }
}

function positionSelectMenu(selectState) {
  const { triggerEl, menuEl, align } = selectState
  if (!triggerEl || !menuEl || !document.body.contains(triggerEl)) {
    closeSelectMenu(false)
    return
  }
  const rect = triggerEl.getBoundingClientRect()
  const vw = document.documentElement.clientWidth || window.innerWidth
  const vh = document.documentElement.clientHeight || window.innerHeight
  if (rect.bottom < 0 || rect.top > vh) {
    closeSelectMenu(false)
    return
  }
  const margin = 8
  const gap = 5
  menuEl.style.maxHeight = ''
  menuEl.style.width = ''
  const naturalWidth = Math.max(rect.width, menuEl.scrollWidth + 2, 134)
  const width = Math.min(naturalWidth, vw - margin * 2)
  const naturalHeight = Math.min(menuEl.scrollHeight + 2, 264)
  const spaceBelow = vh - rect.bottom - margin - gap
  const spaceAbove = rect.top - margin - gap
  const placeTop = spaceBelow < naturalHeight && spaceAbove > spaceBelow
  const availHeight = Math.max(88, placeTop ? spaceAbove : spaceBelow)
  const height = Math.min(naturalHeight, availHeight)

  let left = align === 'left' ? rect.left : rect.right - width
  left = Math.max(margin, Math.min(left, vw - width - margin))
  const top = placeTop
    ? Math.max(margin, rect.top - gap - height)
    : Math.min(vh - margin - height, rect.bottom + gap)

  menuEl.dataset.placement = placeTop ? 'top' : 'bottom'
  menuEl.style.width = Math.round(width) + 'px'
  menuEl.style.maxHeight = Math.round(availHeight) + 'px'
  menuEl.style.left = Math.round(left) + 'px'
  menuEl.style.top = Math.round(top) + 'px'
}

function updateSelectActive(selectState, nextIndex) {
  const { options, menuEl } = selectState
  if (!options.length) return
  const count = options.length
  const idx = ((nextIndex % count) + count) % count
  selectState.activeIndex = idx
  const buttons = menuEl.querySelectorAll('.ui-select-opt')
  buttons.forEach((btn, i) => {
    btn.classList.toggle('is-active', i === idx)
  })
  const activeBtn = buttons[idx]
  if (activeBtn) {
    menuEl.setAttribute('aria-activedescendant', activeBtn.id)
    activeBtn.scrollIntoView({ block: 'nearest' })
  }
}

function closeSelectMenu(restoreFocus = false) {
  if (!activeSelect) return
  const prev = activeSelect
  activeSelect = null
  const portal = find('select-portal')
  if (portal) portal.replaceChildren()
  if (prev.triggerEl && document.body.contains(prev.triggerEl)) {
    prev.triggerEl.setAttribute('aria-expanded', 'false')
  }
  if (restoreFocus) focusByKey(prev.key)
}

function openSelectMenu(spec, triggerEl, initialIndex = null) {
  if (spec.disabled || !spec.options.length) return
  if (activeSelect && activeSelect.key === spec.key) {
    closeSelectMenu(true)
    return
  }
  closeSelectMenu(false)

  const portal = find('select-portal')
  if (!portal) return

  const menuId = safeDomId(spec.key) + '-menu'
  const menuEl = node('div', 'ui-select-menu')
  menuEl.id = menuId
  menuEl.setAttribute('role', 'listbox')
  menuEl.tabIndex = -1
  if (spec.ariaLabel) menuEl.setAttribute('aria-label', spec.ariaLabel)
  else if (spec.ariaLabelledBy) menuEl.setAttribute('aria-labelledby', spec.ariaLabelledBy)

  const accent = getComputedStyle(triggerEl).getPropertyValue('--prod-accent').trim()
  if (accent) menuEl.style.setProperty('--menu-accent', accent)

  const selectedIdx = Math.max(0, spec.options.findIndex((opt) => opt.value === spec.value))
  const startIdx = initialIndex !== null ? initialIndex : selectedIdx

  const selectState = {
    key: spec.key,
    triggerEl,
    menuEl,
    options: spec.options,
    activeIndex: startIdx,
    align: spec.align || 'right',
    onSelect: spec.onSelect,
  }

  spec.options.forEach((opt, idx) => {
    const isSelected = opt.value === spec.value
    const btn = node('button', 'ui-select-opt',
      node('span', 'ui-select-opt-main',
        node('span', 'ui-select-opt-text', opt.label),
        opt.badge ? node('span', 'ui-select-opt-badge', opt.badge) : null,
      ),
      iconSvg('ico-check', 'ui-select-opt-check'),
    )
    btn.type = 'button'
    btn.id = menuId + '-opt-' + idx
    btn.setAttribute('role', 'option')
    btn.setAttribute('aria-selected', String(isSelected))
    btn.dataset.value = opt.value
    btn.tabIndex = -1
    btn.onmouseenter = () => updateSelectActive(selectState, idx)
    btn.onclick = (event) => {
      event.stopPropagation()
      const chosen = opt.value
      const focusKey = spec.key
      closeSelectMenu(false)
      spec.onSelect(chosen)
      focusByKey(focusKey)
    }
    menuEl.append(btn)
  })

  menuEl.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      updateSelectActive(selectState, selectState.activeIndex + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      updateSelectActive(selectState, selectState.activeIndex - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      updateSelectActive(selectState, 0)
    } else if (event.key === 'End') {
      event.preventDefault()
      updateSelectActive(selectState, selectState.options.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const opt = selectState.options[selectState.activeIndex]
      if (opt) {
        const focusKey = selectState.key
        closeSelectMenu(false)
        selectState.onSelect(opt.value)
        focusByKey(focusKey)
      }
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeSelectMenu(true)
    } else if (event.key === 'Tab') {
      closeSelectMenu(false)
    }
  })

  portal.replaceChildren(menuEl)
  triggerEl.setAttribute('aria-expanded', 'true')
  activeSelect = selectState
  positionSelectMenu(selectState)
  updateSelectActive(selectState, startIdx)
  menuEl.focus({ preventScroll: true })
}

function createSelect(spec) {
  const { key, id, className = '', ariaLabel, ariaLabelledBy, icon, value, options, disabled = false, align = 'right' } = spec
  const current = options.find((opt) => opt.value === value) || options[0]
  const displayLabel = current ? (current.triggerLabel ?? current.label) : '—'
  const menuId = safeDomId(key) + '-menu'
  const isOpen = activeSelect?.key === key

  const trigger = node('button', 'ui-select-trigger' + (className ? ' ' + className : ''),
    node('span', 'ui-select-lead',
      icon ? iconSvg(icon, 'ui-select-ico') : null,
      node('span', 'ui-select-label', displayLabel),
    ),
    iconSvg('ico-chevron', 'ui-select-chev'),
  )
  trigger.type = 'button'
  if (id) trigger.id = id
  trigger.disabled = disabled || !options.length
  trigger.dataset.focusKey = key
  trigger.dataset.selectKey = key
  trigger.dataset.value = current ? current.value : ''
  trigger.setAttribute('role', 'combobox')
  trigger.setAttribute('aria-haspopup', 'listbox')
  trigger.setAttribute('aria-expanded', String(isOpen))
  trigger.setAttribute('aria-controls', menuId)
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel)
  if (ariaLabelledBy) trigger.setAttribute('aria-labelledby', ariaLabelledBy)
  trigger.title = displayLabel

  trigger.onclick = (event) => {
    event.stopPropagation()
    openSelectMenu({ ...spec, align }, trigger)
  }
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const idx = Math.max(0, options.findIndex((opt) => opt.value === value))
      const initial = event.key === 'ArrowDown' ? (idx + 1) % Math.max(1, options.length) :
        event.key === 'ArrowUp' ? (idx - 1 + options.length) % Math.max(1, options.length) : idx
      openSelectMenu({ ...spec, align }, trigger, initial)
    }
  })

  return trigger
}

document.addEventListener('pointerdown', (event) => {
  if (!activeSelect) return
  if (activeSelect.menuEl.contains(event.target) || activeSelect.triggerEl.contains(event.target)) return
  closeSelectMenu(false)
})

window.addEventListener('resize', () => {
  if (activeSelect) positionSelectMenu(activeSelect)
})

window.addEventListener('scroll', (event) => {
  if (!activeSelect) return
  if (event.target && activeSelect.menuEl.contains(event.target)) return
  positionSelectMenu(activeSelect)
}, true)

/* ==================== Metrics & Format Helpers ==================== */
function kvObsValue(metric) {
  if (!metric || metric.value !== null) return null
  const obs = metric.sample?.observation
  return obs && Number.isFinite(obs.value) ? obs : null
}

function r2ObsValue(metric) {
  if (!metric || metric.value !== null) return null
  const obs = metric.sample?.observation
  return obs && Number.isFinite(obs.value) ? obs : null
}

function shortMissingLabel(metric) {
  if (!metric) return '缺数'
  if (!state.snapshot && state.refreshing) return '读取中'
  if (metric.sample?.priorWindow) return '旧窗口'
  if (metric.code === 'stale') return '过期'
  if (metric.code === 'noRecords') return '无记录'
  if (metric.code === 'failed') return '失败'
  if (metric.code === 'unverified') return '未确认'
  if (metric.id === 'r2.standardStorage') return metric.reset === null ? '未确认' : '未读到'
  if (metric.tag === '待采集') return '待采集'
  return '未读到'
}

function metricStatusTitle(metric) {
  if (!metric) return ''
  if (metric.code === 'stale' && metric.sample?.priorWindow) {
    return '来自同账户上次旧窗口缓存（' + priorWindowLabel(metric.sample.windowStart, metric.sample.windowEnd) + '），不计入今日占比或需关注'
  }
  if (metric.code === 'partial' && Number.isFinite(metric.observedPct)) {
    const pctText = formatPercentValue(metric.observedPct)
    const reason = metric.partialHint ? metric.partialHint + '；' : ''
    if (metric.id === 'kv.storage') {
      const scopeText = metric.reference ? '1 GB Free 参考' : '1 GB 容量上限'
      return reason + '当前已观测占 ' + scopeText + ' ' + pctText + '（覆盖与同步时刻待核实，不计入需关注）'
    }
    return reason + '单源已观测约占日额参考 ' + pctText + '（仅下限参考，非共享总额度进度，不计入需关注）'
  }
  if (metric.pct === null) return ''
  const pctText = formatPercentValue(metric.pct)
  if (metric.code === 'refAlert') {
    if (metric.pct > 100) {
      return '当前按 Free 参考计算为 ' + pctText + '，已超过 Free 参考线（提醒阈值 ' + metric.threshold + '%），不代表实质超限'
    }
    if (metric.pct >= 100) {
      return '当前按 Free 参考计算为 ' + pctText + '，已达到 Free 参考线（提醒阈值 ' + metric.threshold + '%），不代表实质超限'
    }
    return '当前按 Free 参考计算为 ' + pctText + '，已达到设定的 ' + metric.threshold + '% 提醒阈值（非确认套餐限额或超限）'
  }
  if (metric.code === 'over') {
    return '当前用量 ' + pctText + '，已达 Free 套餐上限'
  }
  if (metric.code === 'alert') {
    if (metric.tag === '需关注' && metric.threshold !== null) {
      return '当前用量 ' + pctText + '，已达到设定的 ' + metric.threshold + '% 需关注阈值'
    }
    return '当前读数 ' + pctText + '，' + metric.tag
  }
  return ''
}

function metricReadout(metric) {
  if (metric.pct !== null) {
    const tag = metric.code === 'reference' || metric.code === 'refAlert' || metric.code === 'over' || metric.tag.startsWith('估算') ? metric.tag : ''
    return [tag, formatPercentValue(metric.pct)].filter(Boolean).join(' · ')
  }
  if (metric.code === 'partial' && Number.isFinite(metric.observedPct)) {
    if (metric.id === 'kv.storage') {
      return (metric.reference ? '已观测 · 参考 ' : '已观测 ') + formatPercentValue(metric.observedPct)
    }
    return metric.tag + ' · 已观测 ' + formatPercentValue(metric.observedPct)
  }
  if (r2ObsValue(metric)) return '已观测 · 分类未完整'
  return metric.value === null ? shortMissingLabel(metric) : metric.tag
}

function cardMetricReadout(metric) {
  if (metric.pct !== null) {
    if (metric.code === 'refAlert' && metric.pct < 100 && metric.threshold !== null) {
      return '达 ' + metric.threshold + '% · ' + formatPercentValue(metric.pct)
    }
    if (metric.code === 'alert' && metric.tag === '需关注' && metric.threshold !== null) {
      return '达 ' + metric.threshold + '% · ' + formatPercentValue(metric.pct)
    }
    return metricReadout(metric)
  }
  if (metric.code === 'partial' && Number.isFinite(metric.observedPct)) {
    if (metric.id === 'kv.storage') {
      return (metric.reference ? '已观测 · 参考 ' : '已观测 ') + formatPercentValue(metric.observedPct)
    }
    return metric.tag + ' · 已观测 ' + formatPercentValue(metric.observedPct)
  }
  if (r2ObsValue(metric)) return '已观测 · 分类未完整'
  return metric.value === null ? shortMissingLabel(metric) : metric.tag
}

function railNode(metric) {
  if (!metric || metric.pct === null) return null
  const rail = node('div', 'rail')
  const w = Math.min(100, Math.max(0, metric.pct))
  rail.setAttribute('role', 'progressbar')
  rail.setAttribute('aria-valuenow', String(Math.round(w)))
  rail.setAttribute('aria-valuemin', '0')
  rail.setAttribute('aria-valuemax', '100')
  const hint = metricStatusTitle(metric)
  rail.setAttribute('aria-label', [metric.label, metric.limitLabel, metricReadout(metric), hint].filter(Boolean).join(' '))
  const barCls = metric.code === 'over' ? 'bar-over' :
    metric.code === 'alert' ? 'bar-alert' :
      metric.code === 'refAlert' ? 'bar-ref' : 'bar-ok'
  const fill = node('div', 'rail-fill ' + barCls)
  fill.style.width = w + '%'
  if (w > 0 && w < 2) fill.style.minWidth = '3px'
  rail.append(fill)
  if (metric.threshold !== null) {
    const tick = node('span', 'rail-tick' + (metric.code === 'refAlert' ? ' is-ref' : ''))
    tick.style.left = Math.min(100, metric.threshold) + '%'
    tick.title = (metric.reference ? '参考提醒阈值 ' : '需关注阈值 ') + metric.threshold + '%'
    rail.append(tick)
  }
  return rail
}

function displayConfig(config, snapshot) {
  const base = { ...config }
  if (snapshot && snapshot.periods) {
    const r2 = snapshot.periods.r2
    if (r2 === null) {
      base.r2From = ''
      base.r2To = ''
    } else if (r2 && Number.isFinite(r2.start) && Number.isFinite(r2.end)) {
      base.r2From = new Date(r2.start).toISOString().slice(0, 10)
      base.r2To = new Date(r2.end).toISOString().slice(0, 10)
    }
  }
  return base
}

function buildProducts(now) {
  const cfg = displayConfig(state.config, state.snapshot)
  const rawMetrics = quotaMetrics(cfg, state.snapshot, now, { freeView: true })
  const evaluated = rawMetrics.map((m) => evaluateMetric(m, state.thresholds))
  return groups.map((group) => {
    const metrics = evaluated.filter((m) => m.group === group.id)
    const byId = Object.fromEntries(metrics.map((m) => [m.id, m]))
    const comparable = metrics.filter((m) => m.limit !== null)
    const ranked = [...comparable].sort((a, b) => b.rank - a.rank || (b.pct ?? -1) - (a.pct ?? -1))
    const primary = ranked[0] || metrics[0]
    const triggered = metrics.filter((m) => m.triggers).sort((a, b) => b.rank - a.rank || (b.pct ?? -1) - (a.pct ?? -1))
    const leadTrigger = triggered[0] || null
    const hasOver = metrics.some((m) => m.code === 'over' && m.pct > 100)
    const hasAlert = metrics.some((m) => m.code === 'alert' || (m.code === 'over' && m.pct <= 100))
    const hasRefAlert = metrics.some((m) => m.code === 'refAlert')
    return {
      id: group.id,
      title: group.title,
      short: PRODUCT_SHORT[group.id] || group.title,
      metrics,
      byId,
      primary,
      leadTrigger,
      triggers: triggered.length > 0,
      hasOver,
      hasAlert,
      hasRefAlert,
    }
  })
}

function cardHeaderStatus(product, rows) {
  if (!state.snapshot && state.refreshing) return { text: '读取中', kind: 'muted', summarizesRows: true }
  if (product.hasOver) return { text: '超限', kind: 'over', title: metricStatusTitle(product.leadTrigger) }
  if (product.hasAlert) return { text: '需关注', kind: 'alert', title: metricStatusTitle(product.leadTrigger) }
  if (product.hasRefAlert) {
    const lead = product.leadTrigger
    return { text: lead?.tag || '参考提醒', kind: 'refAlert', title: metricStatusTitle(lead) }
  }
  if (!rows.length) return null
  if (rows.every(([, metric]) => metric.sample?.priorWindow)) {
    return { text: '旧窗口', kind: 'stale', summarizesRows: true, title: '来自同账户上次旧窗口缓存，不计入今日占比与提醒' }
  }
  const all = (code) => rows.every(([, metric]) => metric.code === code)
  if (all('stale')) return { text: '过期', kind: 'stale', summarizesRows: true }
  if (all('failed')) return { text: '读取失败', kind: 'muted', summarizesRows: true }
  if (all('noRecords')) return { text: '无记录', kind: 'muted', summarizesRows: true }
  if (all('missing') && rows.every(([, metric]) => !kvObsValue(metric))) {
    return { text: '未读到', kind: 'muted', summarizesRows: true }
  }
  return null
}

function breakdownFor(snapshot, metricId, fallbackGroup, fallbackUnit, now) {
  const capacity = metricId === 'd1.storage' || metricId === 'kv.storage' || metricId === 'r2.current'
  const allowPrior = snapshot?.priorWindow === true
  const visible = (row) => row && (!row.until || now < row.until || capacity || allowPrior)
  const markExpired = (row) => row.until && now >= row.until ? { ...row, stale: true } : row
  if (snapshot?.breakdown && Array.isArray(snapshot.breakdown[metricId])) {
    return {
      present: true,
      rows: snapshot.breakdown[metricId].filter(visible).map(markExpired),
    }
  }
  if (fallbackGroup && Array.isArray(snapshot?.details?.[fallbackGroup])) {
    const rows = snapshot.details[fallbackGroup].filter((item) =>
      visible(item) && (!fallbackUnit || item.unit === fallbackUnit),
    ).map(markExpired)
    if (rows.length) return { present: true, rows }
  }
  return { present: false, rows: [] }
}

function detailRows(snapshot, groupId, now) {
  if (!Array.isArray(snapshot?.details?.[groupId])) return []
  const allowPrior = snapshot?.priorWindow === true
  return snapshot.details[groupId]
    .filter((item) => item && (!item.until || now < item.until || allowPrior))
    .map((item) => item.until && now >= item.until ? { ...item, stale: true } : item)
}

function sourceCaption(metric) {
  const sample = metric?.sample
  if (!sample) return '尚未采集'
  const parts = [sample.source]
  return [...parts, sampleTiming(metric)].filter(Boolean).join(' · ')
}

function sampleTiming(metric) {
  const sample = metric?.sample
  if (!sample) return ''
  const parts = []
  if (sample.stale) parts.push('已过期')
  if (metric.id === 'kv.storage' && Number.isFinite(sample.observedAt)) {
    parts.push(dateShortFmt.format(sample.observedAt) + ' UTC 日峰值')
  } else if (Number.isFinite(sample.observedFrom) && sample.observedFrom !== sample.observedTo) {
    parts.push(timeLabel(sample.observedFrom) + '–' + timeLabel(sample.observedTo) + ' 台北')
  } else {
    const t = sample.observedFrom ?? sample.observedAt ?? sample.at
    if (Number.isFinite(t)) parts.push(timeLabel(t) + ' 台北')
  }
  return parts.join(' · ')
}

function selectProduct(productId) {
  closeSelectMenu(false)
  state.filter = 'all'
  state.focusedProduct = productId
  render()
  const activePeriod = state.periods[productId]
  if (activePeriod && activePeriod !== 'today' && activePeriod !== 'current') {
    void loadHistory(productId, activePeriod)
  }
}

function limitHintFor(metric) {
  if (!metric || metric.limit === null) return ''
  if (metric.group === 'r2') return 'R2 Standard 账期免费包含量'
  const periodText = metric.cycle === '日额' ? '当日 UTC 日上限' : '容量上限'
  return metric.reference
    ? periodText + '（仅作 Free 参考）'
    : periodText + '（Free 套餐）'
}

function limitSpan(text, hint, isReference, className = '') {
  if (!text) return null
  const el = node('span', className, text)
  if (hint) {
    el.title = hint
    el.setAttribute('aria-label', hint + ' ' + text.replace(/^\/\s*/, ''))
  }
  el.dataset.limitScope = isReference ? 'reference' : 'limit'
  return el
}

function detailSectionHead(title, { icon = null, scope = null, right = null, first = false } = {}) {
  const left = node('span', 'det-sec-title',
    icon ? iconSvg(icon, 'det-sec-ico') : null,
    node('span', '', title),
  )
  const rightNode = right !== null && right !== undefined
    ? (typeof right === 'string' ? node('span', 'det-sec-meta num', right) : right)
    : (scope ? node('span', 'scope-chip', scope) : null)
  return node('div', 'det-sec-head' + (first ? ' is-first' : ''), left, rightNode)
}

function entityTag(text, variant, icon = null, title = '') {
  const el = node('span', 'ent-tag ' + variant,
    icon ? iconSvg(icon, 'ent-tag-ico') : null,
    node('span', '', text),
  )
  if (title) el.title = title
  return el
}

function basisTag(text, variant) {
  return node('span', 'basis-tag is-' + variant, text)
}

function policyScopeText(productId) {
  if (productId === 'r2') {
    return 'R2 Standard 免费包含量独立于 Workers Free/Paid 套餐，仅在已确认账期且操作分类完整时计入「需关注」。'
  }
  if (state.config.plan === 'free') {
    return '已确认 Free 套餐，可比读数达到设定比例时进入「需关注」。'
  }
  if (state.config.plan === 'paid') {
    return '当前账户为 Paid 套餐，进度条按 Free 额度作参考；达到设定比例时以「参考提醒」进入「需关注」，不代表真实超限。'
  }
  return '当前账户套餐未确认，进度条按 Free 额度作参考；达到设定比例时以「参考提醒」进入「需关注」，不代表真实超限。'
}

function policyBanner(productId, sourceText) {
  const pol = POLICIES[productId]
  const open = Boolean(state.policyOpen[productId])
  const wrap = node('div', 'policy-wrap')
  const btn = node('button', 'policy-toggle',
    node('span', 'policy-head-left',
      node('span', 'policy-badge', '额度口径'),
      node('span', 'policy-teaser', pol.teaser),
    ),
    node('span', 'policy-caret', node('span', '', open ? '收起' : '展开'), iconSvg('ico-chevron')),
  )
  btn.type = 'button'
  btn.dataset.focusKey = 'policy:' + productId
  btn.setAttribute('aria-expanded', String(open))
  btn.title = policyScopeText(productId)
  btn.onclick = () => {
    state.policyOpen[productId] = !state.policyOpen[productId]
    render()
  }
  wrap.append(btn)
  if (open) {
    const ul = node('ul')
    for (const rule of pol.rules) {
      ul.append(node('li', '', node('strong', '', rule.lead), rule.text))
    }
    const body = node('div', 'policy-body',
      ul,
      node('div', 'policy-scope', '当前口径：' + policyScopeText(productId)),
    )
    if (sourceText) body.append(node('div', 'policy-src', '当前来源：' + sourceText))
    wrap.append(body)
  }
  return wrap
}

function periodSelect(product, now) {
  const productId = product.id
  const isR2 = productId === 'r2'
  const cur = state.periods[productId] || (isR2 ? 'current' : 'today')
  const firstVal = isR2 ? 'current' : 'today'
  const firstLabel = isR2 && product.byId['r2.classA']?.reset ? '本账期' : '当日'
  const options = [
    { value: firstVal, label: firstLabel, badge: isR2 ? '当前' : 'UTC' },
    ...recentMonths(now, 6),
  ]
  return createSelect({
    key: 'period:' + productId,
    className: 'period-select',
    ariaLabel: '选择查看周期',
    icon: 'ico-calendar',
    value: cur,
    options,
    align: 'right',
    onSelect: (nextVal) => {
      state.periods[productId] = nextVal
      render()
      if (nextVal !== 'today' && nextVal !== 'current') {
        void loadHistory(productId, nextVal)
      }
    },
  })
}

function detailHeader(product, now) {
  return node('div', 'stage-head',
    node('span', 'stage-title-wrap',
      prodIcon(product.id),
      node('span', 'stage-heading',
        node('span', 'stage-kicker', '产品明细'),
        node('h2', 'stage-title', product.short),
      ),
    ),
    periodSelect(product, now),
  )
}

function cardMetricRow(labelText, metric, cycleText, kvRequestLabel, summarizesRows, showRowCycle, opts = {}) {
  const row = node('div', 'cm-row')
  const obs = kvRequestLabel ? kvObsValue(metric) : (opts.useObservation ? r2ObsValue(metric) : null)
  const hideLimit = Boolean(opts.hideLimitWhenMissing && metric.value === null && !obs)
  const pair = obs
    ? { used: formatMetricValue(obs.value, obs.unit || '次'), limit: '' }
    : hideLimit
      ? { used: '—', limit: '' }
      : formatQuotaPair(metric.value, metric.limit, metric.unit)
  const label = node('span', 'cm-lbl', obs && kvRequestLabel ? kvRequestLabel : labelText)
  label.title = label.textContent
  const cycleChip = showRowCycle && cycleText ? node('span', 'cm-cycle-chip', cycleText) : null
  if (cycleChip) {
    if (cycleText === '当日') cycleChip.title = '当日 UTC'
    cycleChip.dataset.cycleSlot = 'row'
  }
  const isDailyLimit = Boolean(pair.limit) && !obs && metric.cycle === '日额' && cycleText === '当日'
  const limitHint = isDailyLimit
    ? (metric.reference ? '当日 UTC 日上限（仅作 Free 参考）' : '当日 UTC 日上限（Free 套餐）')
    : limitHintFor(metric)
  const used = node('strong', 'cm-used', pair.used)
  const limit = pair.limit ? node('span', 'cm-lim', pair.limit) : null
  if (limit) {
    limit.title = limitHint
    limit.setAttribute('aria-label', limitHint ? limitHint + ' ' + pair.limit.replace(/^\/\s*/, '') : pair.limit)
    limit.dataset.limitScope = metric.reference ? 'reference' : 'limit'
  }
  const pairEl = node('span', 'cm-pair num', used, limit)

  const pctCls = metric.code === 'over' ? ' is-over' :
    metric.code === 'alert' ? ' is-alert' :
      metric.code === 'refAlert' ? ' is-ref' :
        metric.code === 'stale' ? ' is-stale' : ''
  const rightText = summarizesRows ? '' :
    obs
      ? (metric.code === 'stale' ? metric.tag : (kvRequestLabel ? '仅请求' : '已观测'))
      : (opts.inlineTag ?? cardMetricReadout(metric))
  const rail = railNode(metric)
  const inlineNote = !rail && !pair.limit && rightText
    ? node('span', 'cm-note' + pctCls, rightText)
    : null

  row.append(node('div', 'cm-top',
    node('span', 'cm-lbl-group', label, cycleChip, inlineNote),
    pairEl,
  ))

  if (rail || (!inlineNote && rightText)) {
    const pctEl = node('span', 'cm-pct num' + pctCls, rightText)
    const statusTitle = metricStatusTitle(metric)
    if (statusTitle) pctEl.title = statusTitle
    row.append(
      node('div', 'cm-bot',
        rail,
        pctEl,
      ),
    )
  }
  return row
}

function pickTopR2CardOps(opsDetails, maxCount = 3) {
  if (!Array.isArray(opsDetails) || !opsDetails.length) return { visible: [], overflow: 0 }
  const valid = opsDetails.filter((item) => item && item.label && Number.isFinite(item.value) && item.value > 0)
  if (!valid.length) return { visible: [], overflow: 0 }
  const picked = []
  const used = new Set()
  for (const preferred of ['PutObject', 'GetObject']) {
    const hit = valid.find((item) => item.label === preferred)
    if (hit && picked.length < maxCount) {
      picked.push(hit)
      used.add(hit.label)
    }
  }
  for (const item of valid) {
    if (picked.length >= maxCount) break
    if (!used.has(item.label)) {
      picked.push(item)
      used.add(item.label)
    }
  }
  return { visible: picked, overflow: Math.max(0, valid.length - picked.length) }
}

function renderR2OpsStrip(opsDetails) {
  const { visible, overflow } = pickTopR2CardOps(opsDetails, 3)
  if (!visible.length) return null
  const strip = node('div', 'cm-ops-strip')
  strip.dataset.r2OpsStrip = '1'
  for (const item of visible) {
    const chip = node('span', 'cm-op-chip',
      node('span', 'cm-op-name', item.label),
      node('strong', 'cm-op-val num', formatMetricValue(item.value, '')),
    )
    chip.title = item.label + '：' + formatMetricValue(item.value, item.unit || '次')
    strip.append(chip)
  }
  if (overflow > 0) {
    strip.append(node('span', 'cm-op-more num', '+' + overflow))
  }
  return strip
}

function metricCycleLabel(metric, defaultCycle) {
  if (metric?.sample?.priorWindow) {
    if (Number.isFinite(metric.sample.windowStart) && Number.isFinite(metric.sample.windowEnd)) {
      return priorWindowLabel(metric.sample.windowStart, metric.sample.windowEnd)
    }
    return defaultCycle === '近期' ? '旧快照' : '旧窗口'
  }
  if (state.snapshot?.priorWindow && defaultCycle === '当日') {
    return snapshotPriorLabel(state.snapshot) || '旧窗口'
  }
  if (state.snapshot?.priorWindow && defaultCycle === '近期') {
    return '旧快照'
  }
  return defaultCycle
}

function renderCard(product, now) {
  const selected = state.filter === 'all' && state.focusedProduct === product.id
  const card = node('button', 'row-card prod-' + product.id + (!state.snapshot && state.refreshing ? ' is-loading-card' : ''))
  card.type = 'button'
  card.dataset.focusKey = 'card:' + product.id
  card.dataset.prod = product.id
  card.setAttribute('role', state.filter === 'all' ? 'tab' : 'button')
  card.setAttribute('aria-selected', String(selected))
  if (state.filter === 'all') card.setAttribute('aria-controls', 'detail')
  if (product.hasOver) card.classList.add('is-over')
  else if (product.hasAlert) card.classList.add('is-alert')
  else if (product.hasRefAlert) card.classList.add('is-ref-alert')

  const rows = []
  const add = (label, id, cycle, kvRequestLabel = null, opts = {}) => {
    const metric = product.byId[id]
    if (metric) rows.push([label, metric, metricCycleLabel(metric, cycle), kvRequestLabel, opts])
  }
  let extraStrip = null

  if (product.id === 'workers') {
    add('请求量', 'workers.requests', '当日')
  } else if (product.id === 'd1') {
    add('读取', 'd1.read', '当日')
    add('写入', 'd1.write', '当日')
  } else if (product.id === 'kv') {
    const read = product.byId['kv.read']
    const write = product.byId['kv.write']
    const del = product.byId['kv.delete']
    const list = product.byId['kv.list']
    const storage = product.byId['kv.storage']
    const hasOp = (m) => Boolean(m && (m.value !== null || kvObsValue(m) !== null))
    const anyOp = hasOp(read) || hasOp(write) || hasOp(del) || hasOp(list)
    if (anyOp) {
      if (hasOp(read)) add('读取键', 'kv.read', '当日', '读请求')
      if (hasOp(write)) add('写入键', 'kv.write', '当日', '写请求')
      if (list && list.value !== null) add('列出', 'kv.list', '当日')
      if (!hasOp(read) && !hasOp(write) && hasOp(del)) add('删除键', 'kv.delete', '当日', '删请求')
      if (storage) add('存储', 'kv.storage', '近期')
    } else {
      if (storage) add('存储', 'kv.storage', '近期')
      add('读写操作', 'kv.read', '当日', null, { hideLimitWhenMissing: true })
    }
  } else if (product.id === 'r2') {
    const monthly = r2MonthlyReadings(product)
    const ops = product.byId['r2.operations']
    const classA = product.byId['r2.classA']
    const classB = product.byId['r2.classB']
    const periodConfirmed = classA?.reset !== null
    add('桶容量', 'r2.current', '近期')
    if (monthly.length) {
      for (const metric of monthly) {
        const cycle = metric.sample?.quality === 'estimate' && !metric.tag.startsWith('估算') ? '账期估算' : '账期'
        const label = metric.id === 'r2.standardStorage' ? 'Standard 存储' : metric.shortLabel.replace('Class', 'Standard')
        add(label, metric.id, cycle)
      }
    } else {
      const cycleEnd = classA?.reset
      const inCycle = cycleEnd !== null && ops?.reset === cycleEnd
      const inlineTag = ops?.value !== null && !ops?.sample?.stale
        ? (!periodConfirmed ? '账期待确认' : (ops.sample?.classificationComplete === false ? '分类未完整' : undefined))
        : undefined
      add(inCycle ? '账期操作' : '当日操作', 'r2.operations', inCycle ? '账期' : '当日', null, { inlineTag })
      if (periodConfirmed && (r2ObsValue(classA) || r2ObsValue(classB))) {
        if (r2ObsValue(classA)) add('Standard A', 'r2.classA', '账期', null, { useObservation: true })
        if (r2ObsValue(classB)) add('Standard B', 'r2.classB', '账期', null, { useObservation: true })
      }
      if (ops?.value !== null) {
        const opsDetails = detailRows(state.snapshot, 'r2', now).filter((item) => item.unit !== 'GB')
        extraStrip = renderR2OpsStrip(opsDetails)
      }
    }
  }

  const uniqueCycles = [...new Set(rows.map(([, , cycle]) => cycle).filter(Boolean))]
  const sharedCycle = product.id !== 'r2' && product.id !== 'kv' && uniqueCycles.length === 1 ? uniqueCycles[0] : ''
  const isPriorCycle = Boolean(sharedCycle && sharedCycle !== '当日' && sharedCycle !== '近期' && sharedCycle !== '账期')
  const periodEl = sharedCycle ? node('span', 'row-period' + (isPriorCycle ? ' is-prior' : ''), sharedCycle) : null
  if (periodEl) {
    if (sharedCycle === '当日') periodEl.title = '当日 UTC'
    else if (isPriorCycle) periodEl.title = '上次旧窗口缓存（' + sharedCycle + '），非今日用量'
    periodEl.dataset.cycleSlot = 'header'
  }

  const st = cardHeaderStatus(product, rows)
  const head = node('div', 'row-head',
    node('span', 'row-left', prodIcon(product.id), node('span', 'row-name', product.short), periodEl),
    node('span', 'row-status', st ? inlineStatus(st.text, st.kind, st.title) : null),
  )
  const metricsWrap = node('div', 'card-metrics', ...rows.map(([label, metric, cycle, kvRequestLabel, opts]) =>
    cardMetricRow(label, metric, cycle, kvRequestLabel, st?.summarizesRows, !sharedCycle, opts)), extraStrip)
  card.append(head, metricsWrap)
  card.onclick = () => selectProduct(product.id)
  return card
}

function acctBar(labelText, metric, subLeft, subRight) {
  const pair = formatQuotaPair(metric.value, metric.limit, metric.unit)
  const tagText = (!state.snapshot && state.refreshing && metric.value === null)
    ? '读取中'
    : (metric.tag || (metric.value === null ? shortMissingLabel(metric) : ''))
  const statusEl = inlineStatus(tagText, metric.code, metricStatusTitle(metric))
  const limitEl = pair.limit ? limitSpan(pair.limit, limitHintFor(metric), metric.reference) : null
  const toneCls = metric.code === 'over' ? ' is-over' :
    metric.code === 'alert' ? ' is-alert' :
      metric.code === 'refAlert' ? ' is-ref-alert' : ''
  return node('div', 'acct-bar' + toneCls,
    node('div', 'acct-bar-top',
      node('span', 'acct-bar-label', labelText, statusEl),
      node('span', 'acct-bar-val num',
        node('strong', '', pair.used),
        limitEl,
      ),
    ),
    railNode(metric),
    node('div', 'acct-bar-sub',
      typeof subLeft === 'string' ? node('span', '', subLeft) : subLeft,
      typeof subRight === 'string' ? node('span', 'num', subRight) : subRight,
    ),
  )
}

function alignedMetricRow(labelText, metric, { subText = '', onClick = null, focusKey = null, kvRequestLabel = null, useObservation = false, suppressMissingText = false, leadBadge = null } = {}) {
  const el = onClick ? node('button', 'mini-m mini-m-btn') : node('div', 'mini-m')
  if (onClick) {
    el.type = 'button'
    el.onclick = onClick
    if (focusKey) el.dataset.focusKey = focusKey
  }

  const obs = kvRequestLabel ? kvObsValue(metric) : (useObservation ? r2ObsValue(metric) : null)
  if (obs) {
    const statLabel = metric.code === 'stale' ? '已过期' : (kvRequestLabel ? '键数未知' : '已观测 · 未完整')
    el.append(
      node('div', 'mini-m-top',
        node('span', 'mini-m-name', leadBadge, node('span', 'mini-m-lbl', kvRequestLabel || labelText)),
        node('span', 'mini-m-val num', node('strong', '', formatMetricValue(obs.value, obs.unit || '次'))),
        node('span', 'mini-m-stat' + (metric.code === 'stale' ? ' is-stale' : ''), statLabel),
      ),
    )
    if (subText) el.append(node('div', 'mini-sub', subText))
    return el
  }

  const pair = formatQuotaPair(metric.value, metric.limit, metric.unit)
  const statCls = metric.code === 'over' ? ' is-over' :
    metric.code === 'alert' ? ' is-alert' :
      metric.code === 'refAlert' ? ' is-ref' :
        metric.code === 'stale' ? ' is-stale' : ''
  const statText = suppressMissingText && metric.value === null ? '' : metricReadout(metric)
  const limitEl = pair.limit ? limitSpan(pair.limit, limitHintFor(metric), metric.reference, 'mini-m-lim') : null
  const rail = railNode(metric)
  const statEl = node('span', 'mini-m-stat num' + statCls, statText)
  const statusTitle = metricStatusTitle(metric)
  if (statusTitle) statEl.title = statusTitle
  if (metric.code === 'over') el.classList.add('is-over')
  else if (metric.code === 'alert') el.classList.add('is-alert')
  else if (metric.code === 'refAlert') el.classList.add('is-ref-alert')

  const useTwoLine = Boolean(rail || (statText && (Number.isFinite(metric.observedPct) || statText.length > 6)))
  if (useTwoLine) {
    el.append(
      node('div', 'mini-m-head',
        node('span', 'mini-m-name', leadBadge, node('span', 'mini-m-lbl', labelText)),
        node('span', 'mini-m-val num',
          node('strong', '', pair.used),
          limitEl ? ' ' : null,
          limitEl,
        ),
      ),
      node('div', 'mini-m-bot',
        rail,
        statEl,
      ),
    )
  } else {
    el.append(
      node('div', 'mini-m-top',
        node('span', 'mini-m-name', leadBadge, node('span', 'mini-m-lbl', labelText)),
        node('span', 'mini-m-val num',
          node('strong', '', pair.used),
          limitEl ? ' ' : null,
          limitEl,
        ),
        statEl,
      ),
    )
  }
  if (subText) el.append(node('div', 'mini-sub', subText))
  return el
}

function historyBanner(productId, month, history, extraText) {
  const backLabel = productId === 'r2' ? '回本账期' : '回当日'
  const backVal = productId === 'r2' ? 'current' : 'today'
  const covText = history?.coverage === 'partial'
    ? '部分覆盖' + (formatUtcRange(history.start, history.end) ? ' ' + formatUtcRange(history.start, history.end) : '')
    : history?.coverage === 'none'
      ? '无记录'
      : (formatUtcRange(history?.start, history?.end) || month)

  const backBtn = node('button', 'hist-back', backLabel)
  backBtn.type = 'button'
  backBtn.dataset.focusKey = 'hist-back:' + productId
  backBtn.onclick = () => {
    state.periods[productId] = backVal
    render()
  }

  return node('div', 'hist-banner',
    node('span', '', node('strong', '', month + ' '), covText + (extraText ? ' · ' + extraText : '')),
    backBtn,
  )
}

function renderHistoryStatus(productId, month) {
  const key = productId + ':' + month
  if (state.historyLoading[key]) {
    return { loading: true, node: node('div', 'res-empty', '正在读取 ' + month + ' 历史…') }
  }
  const entry = state.historyCache[key]
  if (!entry) {
    return { loading: true, node: node('div', 'res-empty', '正在准备 ' + month + ' 历史…') }
  }
  if (entry.code) {
    const msg = fault[entry.code] || '无法读取 ' + month + ' 历史（' + entry.code + '）。'
    const retryBtn = node('button', 'hist-back', '重试')
    retryBtn.type = 'button'
    retryBtn.dataset.focusKey = 'hist-retry:' + productId
    retryBtn.onclick = () => {
      void loadHistory(productId, month, true)
    }
    return {
      error: true,
      node: [
        historyBanner(productId, month, null, '读取失败'),
        node('div', 'hist-banner', node('span', '', msg), retryBtn),
      ],
    }
  }
  return { history: entry.history }
}

/* ==================== 1. Workers / Pages 详情 ==================== */
function renderWpAppTable(rows, denom, isToday, isReference = false) {
  const filtered = rows
    .filter((row) => state.wpSource === 'all' || row.kind === state.wpSource)
    .sort((a, b) => {
      const av = Number.isFinite(a.value) ? a.value : -1
      const bv = Number.isFinite(b.value) ? b.value : -1
      if (state.wpSort === 'usage_asc') return av - bv || String(a.label || '').localeCompare(String(b.label || ''))
      if (state.wpSort === 'name_asc') return String(a.label || '').localeCompare(String(b.label || ''))
      return bv - av || String(a.label || '').localeCompare(String(b.label || ''))
    })

  const seg = node('div', 'mini-seg')
  seg.setAttribute('role', 'group')
  seg.setAttribute('aria-label', '来源筛选')
  for (const [val, lbl] of [['all', '全部'], ['workers', 'Workers'], ['pages', 'Pages']]) {
    const btn = node('button', '', lbl)
    btn.type = 'button'
    btn.dataset.focusKey = 'wp-source:' + val
    btn.setAttribute('aria-pressed', String(state.wpSource === val))
    btn.onclick = () => {
      state.wpSource = val
      render()
    }
    seg.append(btn)
  }

  const sortSelect = createSelect({
    key: 'wp-sort',
    className: 'mini-select',
    ariaLabel: '应用排序方式',
    icon: 'ico-sort',
    value: state.wpSort,
    options: [
      { value: 'usage_desc', label: '用量 ↓' },
      { value: 'usage_asc', label: '用量 ↑' },
      { value: 'name_asc', label: '名称 A–Z', triggerLabel: '名称' },
    ],
    align: 'right',
    onSelect: (nextVal) => {
      state.wpSort = nextVal
      render()
    },
  })

  const out = [node('div', 'stage-top', seg, sortSelect)]

  if (filtered.length) {
    const head = node('div', 'wp-cols wp-table-head',
      node('span', '', '类型'),
      node('span', '', '应用'),
      node('span', '', '请求 (次)'),
    )
    head.setAttribute('aria-hidden', 'true')
    out.push(head)

    const list = node('div', 'res-list')
    const hasDenom = Number.isFinite(denom) && denom > 0
    for (const row of filtered) {
      const isPages = row.kind === 'pages'
      const hasVal = Number.isFinite(row.value)
      const share = hasVal && hasDenom && !row.stale ? (row.value / denom) * 100 : null
      const shareLabel = share !== null ? (isToday ? (isReference ? '占 Free 参考 ' : '占日额 ') : '占当前合计 ') + formatPercentValue(share) : ''

      const typeEl = sourceBadge(isPages ? 'pages' : 'workers')
      const nameEl = node('span', 'res-name', row.label || row.id || '未命名')
      nameEl.title = (row.label || row.id || '') + (row.stale ? '（已过期）' : '')

      const valWrap = node('span', 'res-val num')
      if (shareLabel) valWrap.title = shareLabel
      if (hasVal) {
        const strong = node('strong', '', formatMetricValue(row.value, ''))
        strong.dataset.wpCount = '1'
        valWrap.append(strong)
      } else {
        valWrap.append('—')
      }

      const item = node('div', 'res-item', node('div', 'wp-cols', typeEl, nameEl, valWrap))
      if (share !== null) {
        const bar = node('div', 'res-bar' + (isPages ? ' is-pages' : ''))
        bar.setAttribute('role', 'img')
        bar.setAttribute('aria-label', (row.label || row.id || '应用') + ' ' + shareLabel)
        bar.title = shareLabel
        const fill = node('span')
        fill.style.width = (row.value > 0 ? Math.min(100, Math.max(2, share)) : 0) + '%'
        bar.append(fill)
        item.append(bar)
      }
      list.append(item)
    }
    out.push(list)
  } else {
    out.push(node('div', 'res-empty', (!state.snapshot && state.refreshing)
      ? '正在读取按应用拆分的请求明细…'
      : rows.length > 0 && state.wpSource !== 'all'
        ? '当前筛选来源暂无记录。'
        : '暂无按应用拆分的请求明细。'))
  }
  return out
}

function renderWorkersHistorySummary(history, rows) {
  const totalReq = Number.isFinite(history?.totals?.requests) ? history.totals.requests : null
  const summary = history?.summary || {}
  const mode = summary.mode || (totalReq !== null ? 'official' : history?.coverage === 'none' ? 'empty' : 'unreconciled')
  const scope = summary.scope || 'both'

  let title = '月累计请求'
  const pills = []
  if (mode === 'breakdown') {
    title = scope === 'workers' ? '明细合计 · Workers' : scope === 'pages' ? '明细合计 · Pages' : '明细合计'
    pills.push(statusPill('部分数据', true))
    if (summary.truncated) pills.push(statusPill('前 100 项'))
  } else if (mode === 'single_source') {
    title = scope === 'workers' ? '仅 Workers 月汇总' : '仅 Pages 月汇总'
    pills.push(statusPill('部分数据', true))
    if (summary.truncated) pills.push(statusPill('明细截断'))
  } else if (mode === 'overlap' || mode === 'unreconciled') {
    title = '分源月累计'
    pills.push(statusPill('未合并', true))
  } else if (mode === 'official' && summary.truncated) {
    pills.push(statusPill('明细仅前 100 项'))
  }

  const bar = node('div', 'acct-bar')
  bar.dataset.historySummaryMode = mode

  if (mode === 'empty' || history?.coverage === 'none') {
    bar.append(
      node('div', 'acct-bar-top',
        node('span', 'acct-bar-label', '月累计请求'),
        node('span', 'acct-bar-val', node('strong', '', '暂无该月用量')),
      ),
      node('div', 'acct-bar-sub',
        node('span', '', '上方卡片保持当日'),
        node('span', 'num', '0 应用'),
      ),
    )
    return { node: bar, denom: null }
  }

  if (mode === 'overlap' || mode === 'unreconciled') {
    const split = node('div', 'acct-bar-split num')
    const by = summary.bySource || {}
    if (Number.isFinite(by.workers)) {
      split.append(node('span', 'acct-bar-split-item', sourceBadge('workers'), node('strong', '', formatMetricValue(by.workers, '次'))))
    }
    if (Number.isFinite(by.pages)) {
      split.append(node('span', 'acct-bar-split-item', sourceBadge('pages'), node('strong', '', formatMetricValue(by.pages, '次'))))
    }
    bar.append(
      node('div', 'acct-bar-top',
        node('span', 'acct-bar-label', title, ...pills),
        node('span', 'acct-bar-val', node('span', '', '不跨源相加')),
      ),
      split.childNodes.length ? split : null,
      summary.reason ? node('div', 'acct-bar-note', summary.reason) : null,
      node('div', 'acct-bar-sub',
        node('span', '', '上方卡片保持当日'),
        node('span', 'num', rows.length + ' 应用'),
      ),
    )
    return { node: bar, denom: null }
  }

  bar.append(
    node('div', 'acct-bar-top',
      node('span', 'acct-bar-label', title, ...pills),
      node('span', 'acct-bar-val num', node('strong', '', totalReq !== null ? formatMetricValue(totalReq, '次') : '—')),
    ),
    summary.reason ? node('div', 'acct-bar-note', summary.reason) : null,
    node('div', 'acct-bar-sub',
      node('span', '', '上方卡片保持当日'),
      node('span', 'num', rows.length + ' 应用'),
    ),
  )
  return { node: bar, denom: totalReq !== null && totalReq > 0 ? totalReq : null }
}

function renderWorkersDetail(product, now) {
  const m = product.byId['workers.requests'] || product.metrics[0]
  const period = state.periods.workers || 'today'
  const stage = [detailHeader(product, now), policyBanner('workers', sourceCaption(m))]

  if (period !== 'today') {
    const st = renderHistoryStatus('workers', period)
    if (st.loading) {
      stage.push(historyBanner('workers', period, null, '不比日额'), st.node)
      return stage
    }
    if (st.error) {
      stage.push(...st.node)
      return stage
    }
    const h = st.history
    const rows = Array.isArray(h?.rows) ? h.rows : []
    const summaryView = renderWorkersHistorySummary(h, rows)
    stage.push(
      historyBanner('workers', period, h, '月累计不比日额'),
      summaryView.node,
      ...renderWpAppTable(rows, summaryView.denom, false),
    )
    return stage
  }

  const bd = breakdownFor(state.snapshot, 'workers.requests', null, null, now)
  const sourceDetails = detailRows(state.snapshot, 'workers', now)
  const isCombined = m.sample?.source === 'Workers + Pages Analytics'
  const isPrior = Boolean(m.sample?.priorWindow || state.snapshot?.priorWindow)
  const priorWin = m.sample?.priorWindow
    ? priorWindowLabel(m.sample.windowStart, m.sample.windowEnd)
    : snapshotPriorLabel(state.snapshot)
  const banner = priorWindowBanner(state.snapshot)
  if (banner) stage.push(banner)

  const barTitle = isPrior && priorWin ? priorWin + ' 请求量' : '今日请求量'
  const subLeft = isPrior
    ? '上次旧窗口缓存（不计入今日占比与提醒）'
    : (!state.snapshot && state.refreshing)
      ? '正在读取今日请求量…'
      : m.value !== null && m.sample?.quality === 'partial' && !isCombined
        ? (m.partialHint || (m.sample.source === 'Pages Functions Analytics' ? '仅 Pages 观测' : '仅 Workers 观测'))
        : isCombined
          ? (m.sample?.sharedMode === 'workers_pages_zero' ? '共享合计 · Pages 0 次'
            : m.sample?.sharedMode === 'pages_workers_zero' ? '共享合计 · Workers 0 次'
              : m.sample?.sharedMode === 'both_zero' ? '共享合计 · 当日均 0 次'
                : 'Workers + Pages 统一共享')
          : ''

  const pctStr = formatPercentValue(m.pct)
  const subRight = m.code === 'refAlert'
    ? node('span', 'num is-ref', (m.threshold !== null ? '阈值 ' + m.threshold + '% · ' : '') + pctStr)
    : m.code === 'alert'
      ? node('span', 'num is-alert', (m.threshold !== null && m.tag === '需关注' ? '阈值 ' + m.threshold + '% · ' : '') + pctStr)
      : m.code === 'over'
        ? node('span', 'num is-over', pctStr)
        : m.code === 'partial' && Number.isFinite(m.observedPct)
          ? node('span', 'num is-obs-ref', '已观测参考 ' + formatPercentValue(m.observedPct))
          : (!state.snapshot && state.refreshing)
            ? '读取中…'
            : pctStr
  if (typeof subRight !== 'string') {
    const hint = metricStatusTitle(m)
    if (hint) subRight.title = hint
  }

  stage.push(acctBar(barTitle, m, subLeft, subRight))
  stage.push(...renderWpAppTable(bd.rows, isPrior ? null : m.limit, !isPrior, m.reference))

  if (sourceDetails.length) {
    const shareHead = limitSpan('共享 10 万次/日', limitHintFor(m), m.reference, 'det-sec-meta')
    stage.push(detailSectionHead('分源读数', { icon: 'ico-activity', right: shareHead }))
    const list = node('div', 'mini-metrics')
    for (const item of sourceDetails) {
      const hasVal = Number.isFinite(item.value)
      const pct = hasVal && !item.stale && !isPrior ? (item.value / m.limit) * 100 : null
      const isPagesSource = /pages/i.test(item.label || '')
      const subCaption = [item.label, item.note].filter(Boolean).join(' · ')
      const statText = item.stale ? (isPrior ? '旧窗口' : '过期') : (pct !== null ? formatPercentValue(pct) : '—')
      list.append(node('div', 'mini-m',
        node('div', 'mini-m-top',
          node('span', 'mini-m-name', sourceBadge(isPagesSource ? 'pages' : 'workers')),
          node('span', 'mini-m-val num', node('strong', '', hasVal ? formatMetricValue(item.value, item.unit || '次') : '—')),
          node('span', 'mini-m-stat num' + (item.stale ? ' is-stale' : ''), statText),
        ),
        subCaption ? node('div', 'mini-sub', subCaption) : null,
      ))
    }
    stage.push(list)
  }

  stage.push(node('div', 'obs-note',
    node('div', 'obs-note-head',
      node('span', '', '可观测事件 · 日志与追踪'),
      inlineStatus('另行计量', 'muted'),
    ),
    node('div', '', 'Workers Observability 独立于请求量计费，不占用每日 10 万请求额度；具体免费事件额度以 Cloudflare 官方文档为准。'),
  ))

  return stage
}

/* ==================== 2. D1 详情（当日读写汇总 · 按库读写明细 · 近期容量） ==================== */
function d1EntityInfo(row, storageSource) {
  const rawLabel = row?.label || ''
  let kind = row?.labelKind || null
  if (!kind) {
    if (!rawLabel || rawLabel === '未命名') kind = 'unnamed'
    else if (/^数据库 [0-9a-f]{8}$/i.test(rawLabel) || storageSource === 'D1 Storage Analytics') kind = 'id'
    else kind = 'name'
  }
  let display = rawLabel || row?.id || '未命名'
  if (kind === 'id' && display.startsWith('数据库 ')) {
    display = display.slice('数据库 '.length)
  }
  const tagText = kind === 'name' ? '数据库' : kind === 'id' ? '库 ID' : '未命名'
  const tagCls = kind === 'name' ? 'is-d1-name' : kind === 'id' ? 'is-d1-id' : 'is-d1-unnamed'
  const title = kind === 'name'
    ? 'D1 数据库：' + display
    : kind === 'id'
      ? 'D1 数据库 ID：' + display + '（未返回数据库名称）'
      : '未命名 D1 数据库'
  return {
    kind,
    display,
    tagText,
    tagCls,
    title,
    searchText: [rawLabel, display, row?.id || ''].join(' ').toLowerCase(),
  }
}

function mergeD1Traffic(readRows, writeRows, storageSource) {
  const map = new Map()
  const ensure = (row) => {
    const key = row.id || row.label || '未命名'
    if (!map.has(key)) {
      map.set(key, {
        id: key,
        label: row.label || row.id || '未命名',
        labelKind: row.labelKind || null,
        read: null,
        write: null,
        stale: false,
      })
    }
    const entry = map.get(key)
    if (row.label && (entry.label === entry.id || (row.labelKind === 'name' && entry.labelKind !== 'name'))) {
      entry.label = row.label
      if (row.labelKind) entry.labelKind = row.labelKind
    }
    if (row.stale) entry.stale = true
    return entry
  }
  for (const r of readRows) {
    const e = ensure(r)
    if (Number.isFinite(r.value)) e.read = r.value
    else if (Number.isFinite(r.read)) e.read = r.read
  }
  for (const r of writeRows) {
    const e = ensure(r)
    if (Number.isFinite(r.value)) e.write = r.value
    else if (Number.isFinite(r.write)) e.write = r.write
  }
  return [...map.values()]
    .map((entry) => ({ ...entry, entity: d1EntityInfo(entry, storageSource) }))
    .sort((a, b) =>
      (b.write ?? -1) - (a.write ?? -1) ||
      (b.read ?? -1) - (a.read ?? -1) ||
      a.entity.display.localeCompare(b.entity.display),
    )
}

function renderD1SearchBox() {
  const searchInput = node('input')
  searchInput.type = 'search'
  searchInput.id = 'd1-search'
  searchInput.dataset.focusKey = 'd1-search'
  searchInput.value = state.d1Query
  searchInput.placeholder = '按数据库名称或 ID 筛选…'
  searchInput.setAttribute('aria-label', '按数据库名称或 ID 筛选')
  searchInput.oninput = () => {
    state.d1Query = searchInput.value
    render()
  }
  const wrap = node('div', 'search-wrap', iconSvg('ico-search', 'search-ico'), searchInput)
  if (state.d1Query) {
    const clr = node('button', 'search-clear', '×')
    clr.type = 'button'
    clr.setAttribute('aria-label', '清空筛选')
    clr.onclick = () => {
      state.d1Query = ''
      render()
    }
    wrap.append(clr)
  }
  return wrap
}

function renderD1TrafficSection(trafficDbs, storageById, isToday, periodLabel, truncatedNote) {
  const out = []
  const q = state.d1Query.trim().toLowerCase()
  const filtered = trafficDbs.filter((db) => !q || db.entity.searchText.includes(q))
  const countText = q ? filtered.length + ' / ' + trafficDbs.length + ' 库' : trafficDbs.length + ' 库'

  out.push(detailSectionHead(isToday ? '按库读写明细' : '按库月度读写明细', {
    icon: 'ico-d1',
    right: node('span', 'det-sec-right',
      node('span', 'det-sec-meta num', countText),
      node('span', 'scope-chip', periodLabel),
    ),
  }))

  if (truncatedNote) {
    out.push(node('div', 'det-note', truncatedNote))
  }

  out.push(renderD1SearchBox())

  if (!filtered.length) {
    out.push(node('div', 'res-empty', q
      ? '没有匹配「' + state.d1Query + '」的数据库读写记录。'
      : (isToday ? '当日 UTC 暂无按库读写记录。' : periodLabel + ' 暂无按库读写记录。')))
    return out
  }

  const list = node('div', 'res-list')
  for (const db of filtered) {
    const ent = db.entity
    const tagEl = entityTag(ent.tagText, ent.tagCls, 'ico-d1', ent.title)
    tagEl.dataset.d1LabelKind = ent.kind
    const nameEl = node('span', 'res-name', ent.display)
    nameEl.title = ent.title
    const alignedStorage = storageById.get(db.id) || null

    const card = node('div', 'entity-card',
      node('div', 'entity-head',
        node('span', 'res-name-wrap', tagEl, nameEl),
        db.stale ? node('span', 'row-chip num', '已过期') : null,
      ),
      node('div', 'entity-stats is-two',
        node('div', 'e-stat',
          node('span', 'e-stat-k', isToday ? '当日读取' : '月读取'),
          node('span', 'e-stat-v num', Number.isFinite(db.read) ? formatMetricValue(db.read, '行') : '—'),
        ),
        node('div', 'e-stat',
          node('span', 'e-stat-k', isToday ? '当日写入' : '月写入'),
          node('span', 'e-stat-v num', Number.isFinite(db.write) ? formatMetricValue(db.write, '行') : '—'),
        ),
      ),
      alignedStorage && Number.isFinite(alignedStorage.value)
        ? node('div', 'entity-link-note',
          node('span', '', isToday ? '同库近期容量快照' : '同库当前容量快照（非历史）'),
          node('span', 'num',
            node('strong', '', formatMetricValue(alignedStorage.value, 'GB')),
            Number.isFinite(alignedStorage.observedAt) ? ' · ' + timeLabel(alignedStorage.observedAt) + ' 台北' : '',
            alignedStorage.stale ? ' · 已过期' : '',
          ),
        )
        : null,
    )
    list.append(card)
  }
  out.push(list)
  return out
}

function renderD1CapacitySection(storageM, largestM, storageRows, inv, storageSource, isHistory) {
  const out = []
  const isCompleteInv = Boolean(inv && inv.complete)
  const hasInvCount = Boolean(inv && Number.isFinite(inv.count))
  const q = state.d1Query.trim().toLowerCase()
  const mappedRows = [...storageRows]
    .map((row) => ({ ...row, entity: d1EntityInfo(row, storageSource) }))
    .sort((a, b) => (Number.isFinite(b.value) ? b.value : -1) - (Number.isFinite(a.value) ? a.value : -1) || a.entity.display.localeCompare(b.entity.display))
  const filteredRows = mappedRows.filter((row) => !q || row.entity.searchText.includes(q))

  const scopeText = isHistory ? '当前快照 · 非历史' : (isCompleteInv ? '清单快照' : '近期快照')
  out.push(detailSectionHead(isHistory ? '当前近期容量' : '近期容量', {
    icon: 'ico-storage',
    scope: scopeText,
  }))

  const pair = formatQuotaPair(storageM.value, storageM.limit, storageM.unit)
  const storageStat = storageM.triggers || storageM.code === 'over'
    ? inlineStatus(storageM.tag, storageM.code, metricStatusTitle(storageM))
    : node('span', 'num' + (storageM.code === 'stale' ? ' is-stale' : ''), metricReadout(storageM))
  const largestStatus = largestM.value !== null && (largestM.triggers || largestM.code === 'over' || (largestM.code === 'reference' && largestM.tag))
    ? inlineStatus(largestM.tag, largestM.code, metricStatusTitle(largestM))
    : null
  const storageTone = storageM.code === 'over' || largestM.code === 'over' ? ' is-over' :
    storageM.code === 'alert' || largestM.code === 'alert' ? ' is-alert' :
      storageM.code === 'refAlert' || largestM.code === 'refAlert' ? ' is-ref-alert' : ''

  const storageBox = node('div', 'kpi-box' + storageTone,
    node('span', 'kpi-top', node('span', '', '账户总存储'), storageStat),
    node('span', 'kpi-val num',
      pair.used,
      pair.limit ? ' ' : null,
      pair.limit ? limitSpan(pair.limit, limitHintFor(storageM), storageM.reference, 'kpi-lim') : null,
    ),
    railNode(storageM),
    largestM.value !== null
      ? node('span', 'kpi-sub num',
        node('span', '', '最大单库 ' + formatMetricValue(largestM.value, 'GB')),
        largestM.limit !== null ? ' ' : null,
        largestM.limit !== null ? limitSpan('/ ' + formatMetricValue(largestM.limit, 'GB'), limitHintFor(largestM), largestM.reference) : null,
        largestStatus ? ' ' : null,
        largestStatus,
      )
      : null,
  )

  const dbLimitHint = storageM.reference ? 'D1 数据库数量上限（仅作 Free 参考）' : 'D1 数据库数量上限（Free 套餐）'
  const countBox = node('div', 'kpi-box',
    node('span', 'kpi-top',
      node('span', '', '数据库数'),
      node('span', 'kpi-meta', hasInvCount ? (inv.complete ? '完整清单' : '部分覆盖') : '已见'),
    ),
    hasInvCount && inv.complete
      ? node('span', 'kpi-val num',
        String(inv.count), ' ',
        limitSpan('/ ' + D1_FREE_DB_LIMIT + ' 库', dbLimitHint, storageM.reference, 'kpi-lim'),
      )
      : node('span', 'kpi-val num', hasInvCount ? '已采样 ' + inv.count + ' 库' : '已见 ' + mappedRows.length + ' 库'),
    node('span', 'kpi-sub',
      hasInvCount && !inv.complete ? '非完整枚举 · 不作总量判定' :
        !hasInvCount ? '未获取完整清单' : '含全部已创建数据库',
    ),
  )

  out.push(node('div', 'kpi-grid', storageBox, countBox))

  const timingNote = [sampleTiming(storageM), storageM.sample?.note].filter(Boolean).join(' · ')
  if (timingNote) {
    out.push(node('div', 'det-note', timingNote))
  }

  if (mappedRows.length) {
    out.push(node('div', 'sub-cap',
      node('span', '', '按库容量快照'),
      node('span', 'num', q ? filteredRows.length + ' / ' + mappedRows.length + ' 库' : mappedRows.length + ' 库'),
    ))
    if (!filteredRows.length) {
      out.push(node('div', 'res-empty', '没有匹配「' + state.d1Query + '」的容量快照。'))
    } else {
      const denom = Number.isFinite(largestM?.limit) && largestM.limit > 0
        ? largestM.limit
        : Math.max(...filteredRows.map((r) => (Number.isFinite(r.value) ? r.value : 0)), 1)
      const list = node('div', 'res-list')
      for (const row of filteredRows) {
        const ent = row.entity
        const hasVal = Number.isFinite(row.value)
        const tagEl = entityTag(ent.tagText, ent.tagCls, 'ico-d1', ent.title)
        tagEl.dataset.d1LabelKind = ent.kind
        const nameEl = node('span', 'res-name', ent.display)
        nameEl.title = ent.title
        const valEl = node('span', 'res-val num', hasVal ? node('strong', '', formatMetricValue(row.value, 'GB')) : '—')
        const item = node('div', 'res-item',
          node('div', 'res-top', node('span', 'res-name-wrap', tagEl, nameEl), valEl),
        )
        if (hasVal) {
          const pct = (row.value / denom) * 100
          const bar = node('div', 'res-bar')
          const fill = node('span')
          fill.style.width = (row.value > 0 ? Math.min(100, Math.max(2, pct)) : 0) + '%'
          bar.append(fill)
          item.append(bar)
        }
        if (Number.isFinite(row.observedAt) || row.stale) {
          item.append(node('div', 'mini-sub',
            [Number.isFinite(row.observedAt) ? '容量采样 ' + timeLabel(row.observedAt) + ' 台北' : '', row.stale ? '已过期' : ''].filter(Boolean).join(' · ')))
        }
        list.append(item)
      }
      out.push(list)
    }
  } else {
    out.push(node('div', 'res-empty',
      storageM?.code === 'noRecords' ? '当前窗口无 D1 存储快照记录。' :
        storageM?.code === 'failed' ? (storageM.sample?.note || 'D1 存储快照读取失败。') :
          '暂无按库拆分的容量快照。'))
  }

  return out
}

function renderD1Detail(product, now) {
  const readM = product.byId['d1.read']
  const writeM = product.byId['d1.write']
  const storageM = product.byId['d1.storage']
  const largestM = product.byId['d1.largest']
  const period = state.periods.d1 || 'today'
  const storageSource = storageM?.sample?.source || ''

  const stage = [detailHeader(product, now), policyBanner('d1', sourceCaption(readM || storageM))]

  const storageBd = breakdownFor(state.snapshot, 'd1.storage', 'd1', 'GB', now)
  const storageById = new Map(storageBd.rows.map((r) => [r.id, r]))
  const inv = state.snapshot?.inventory?.d1

  if (period !== 'today') {
    const st = renderHistoryStatus('d1', period)
    if (st.loading) {
      stage.push(historyBanner('d1', period, null, '不比日额'), st.node)
      return stage
    }
    if (st.error) {
      stage.push(...st.node)
      return stage
    }
    const h = st.history
    const hRows = Array.isArray(h?.rows) ? h.rows : []
    const trafficDbs = mergeD1Traffic(hRows, hRows, storageSource)
    const totalR = Number.isFinite(h?.totals?.read) ? h.totals.read : null
    const totalW = Number.isFinite(h?.totals?.write) ? h.totals.write : null
    const isBreakdown = h?.summary?.mode === 'breakdown'
    const isEmpty = h?.coverage === 'none'

    stage.push(
      historyBanner('d1', period, h, '月累计不比日额'),
      detailSectionHead(isBreakdown ? '月度读写 · 明细合计' : '月度读写 · 账户汇总', {
        icon: 'ico-activity',
        right: isBreakdown ? statusPill('部分数据', true) : node('span', 'scope-chip', period),
        first: true,
      }),
      node('div', 'kpi-grid',
        node('div', 'kpi-box',
          node('span', 'kpi-top',
            node('span', '', isBreakdown ? '明细合计读' : '月累计读'),
            node('span', 'kpi-meta', isEmpty ? '无记录' : '不比日额'),
          ),
          node('span', 'kpi-val num', totalR !== null ? formatMetricValue(totalR, '行') : (isEmpty ? '暂无该月用量' : '—')),
        ),
        node('div', 'kpi-box',
          node('span', 'kpi-top',
            node('span', '', isBreakdown ? '明细合计写' : '月累计写'),
            node('span', 'kpi-meta', isEmpty ? '无记录' : '不比日额'),
          ),
          node('span', 'kpi-val num', totalW !== null ? formatMetricValue(totalW, '行') : (isEmpty ? '暂无该月用量' : '—')),
        ),
      ),
      h?.summary?.reason ? node('div', 'det-note', h.summary.reason) : null,
      ...renderD1TrafficSection(
        trafficDbs,
        storageById,
        false,
        period,
        h?.summary?.truncated ? '按库明细仅含前 100 个活跃库，明细合计不等同于全账户总量。' : '',
      ),
      ...renderD1CapacitySection(storageM, largestM, storageBd.rows, inv, storageSource, true),
    )
    return stage
  }

  const readBd = breakdownFor(state.snapshot, 'd1.read', null, null, now)
  const writeBd = breakdownFor(state.snapshot, 'd1.write', null, null, now)
  const trafficDbs = mergeD1Traffic(readBd.rows, writeBd.rows, storageSource)
  const usageKpi = (label, metric) => {
    const pair = formatQuotaPair(metric.value, metric.limit, metric.unit)
    const topStat = metric.triggers || metric.code === 'over'
      ? inlineStatus(metric.tag, metric.code, metricStatusTitle(metric))
      : node('span', 'num' + (metric.code === 'stale' ? ' is-stale' : ''), metricReadout(metric))
    const toneCls = metric.code === 'over' ? ' is-over' :
      metric.code === 'alert' ? ' is-alert' :
        metric.code === 'refAlert' ? ' is-ref-alert' : ''
    return node('div', 'kpi-box' + toneCls,
      node('span', 'kpi-top', node('span', '', label), topStat),
      node('span', 'kpi-val num', pair.used),
      railNode(metric),
      pair.limit
        ? node('span', 'kpi-sub num', limitSpan(pair.limit, limitHintFor(metric), metric.reference))
        : null,
    )
  }

  const truncatedNote = state.snapshot?.notes?.d1?.includes('上限')
    ? '按库读写仅展示前 100 个活跃库，明细合计可能小于账户总量。'
    : ''

  const d1Prior = Boolean(readM?.sample?.priorWindow || writeM?.sample?.priorWindow || state.snapshot?.priorWindow)
  const d1PriorWin = readM?.sample?.priorWindow
    ? priorWindowLabel(readM.sample.windowStart, readM.sample.windowEnd)
    : snapshotPriorLabel(state.snapshot)
  const d1Banner = priorWindowBanner(state.snapshot)
  if (d1Banner) stage.push(d1Banner)

  stage.push(
    detailSectionHead(d1Prior ? '旧窗口读写 · 账户汇总' : '当日读写 · 账户汇总', {
      icon: 'ico-activity',
      scope: d1Prior && d1PriorWin ? d1PriorWin : 'UTC 当日',
      first: !d1Banner,
    }),
    node('div', 'kpi-grid',
      usageKpi(d1Prior ? '旧窗读取' : '当日读取', readM),
      usageKpi(d1Prior ? '旧窗写入' : '当日写入', writeM),
    ),
    ...renderD1TrafficSection(trafficDbs, storageById, !d1Prior, d1Prior && d1PriorWin ? d1PriorWin : 'UTC 当日', truncatedNote),
    ...renderD1CapacitySection(storageM, largestM, storageBd.rows, inv, storageSource, false),
  )
  return stage
}

/* ==================== 3. Workers KV 详情（当日操作 · 近期存储与命名空间） ==================== */
function kvNamespaceInfo(row) {
  const raw = row?.label || row?.id || '未命名'
  const isHexId = /^[0-9a-f]{16,}$/i.test(raw) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
  const tagText = raw === '未命名' ? '未命名' : isHexId ? 'NS ID' : '命名空间'
  const title = raw === '未命名' ? '未命名 KV 命名空间' : 'KV 命名空间 ID：' + raw
  return { display: raw, tagText, title, isHexId }
}

function renderKvDetail(product, now) {
  const storage = product.byId['kv.storage']
  const period = state.periods.kv || 'today'
  const stage = [detailHeader(product, now), policyBanner('kv', sourceCaption(storage || product.byId['kv.read']))]

  if (period !== 'today') {
    const st = renderHistoryStatus('kv', period)
    if (st.loading) {
      stage.push(historyBanner('kv', period, null, '请求次数 · 不比日额'), st.node)
      return stage
    }
    if (st.error) {
      stage.push(...st.node)
      return stage
    }
    const h = st.history
    const t = h?.totals || {}
    const rows = Array.isArray(h?.rows) ? h.rows : []
    const fmtReq = (v) => Number.isFinite(v) ? formatMetricValue(v, '次') : '—'

    stage.push(
      historyBanner('kv', period, h, '请求次数 · 不比按键日额'),
      detailSectionHead('月度请求观测', { icon: 'ico-activity', scope: '请求次数', first: true }),
      node('div', 'kpi-grid',
        node('div', 'kpi-box', node('span', 'kpi-top', node('span', '', '读请求'), node('span', 'kpi-meta', '月累计')), node('span', 'kpi-val num', fmtReq(t.read))),
        node('div', 'kpi-box', node('span', 'kpi-top', node('span', '', '写请求'), node('span', 'kpi-meta', '月累计')), node('span', 'kpi-val num', fmtReq(t.write))),
        node('div', 'kpi-box', node('span', 'kpi-top', node('span', '', '删请求'), node('span', 'kpi-meta', '月累计')), node('span', 'kpi-val num', fmtReq(t.delete))),
        node('div', 'kpi-box', node('span', 'kpi-top', node('span', '', '列出请求'), node('span', 'kpi-meta', '月累计')), node('span', 'kpi-val num', fmtReq(t.list))),
      ),
    )
    if (h?.summary?.reason && h.coverage !== 'none') {
      stage.push(node('div', 'det-note', h.summary.reason))
    }
    if (rows.length) {
      stage.push(detailSectionHead('命名空间明细', { icon: 'ico-kv', right: rows.length + ' 个' }))
      const list = node('div', 'res-list')
      for (const row of rows) {
        const ns = kvNamespaceInfo(row)
        const nameEl = node('span', 'res-name', ns.display)
        nameEl.title = ns.title
        list.append(node('div', 'res-item',
          node('div', 'res-top',
            node('span', 'res-name-wrap', entityTag(ns.tagText, 'is-kv-ns', 'ico-kv', ns.title), nameEl),
            node('span', 'res-val num', Number.isFinite(row.value) ? formatMetricValue(row.value, '次') : '—'),
          ),
        ))
      }
      stage.push(list)
    } else if (h?.coverage === 'none') {
      stage.push(node('div', 'res-empty', period + ' 暂无该月用量记录。'))
    }
    return stage
  }

  const kvPrior = Boolean(product.byId['kv.read']?.sample?.priorWindow || product.byId['kv.list']?.sample?.priorWindow || state.snapshot?.priorWindow)
  const kvPriorWin = snapshotPriorLabel(state.snapshot)
  const kvBanner = priorWindowBanner(state.snapshot)
  if (kvBanner) stage.push(kvBanner)
  stage.push(detailSectionHead(kvPrior ? '旧窗口操作' : '当日操作', {
    icon: 'ico-activity',
    scope: kvPrior && kvPriorWin ? kvPriorWin : 'UTC 当日',
    first: !kvBanner,
  }))

  const opsList = node('div', 'mini-metrics')
  const opsSpec = [
    ['kv.read', '读取键', '读请求'],
    ['kv.write', '写入键', '写请求'],
    ['kv.delete', '删除键', '删请求'],
    ['kv.list', '列出请求', null],
  ]
  let hasReqOnlyObs = false
  let hasAnyOpVal = false
  let allOpsFailed = true
  let allOpsNoRecords = true
  let opsFailNote = ''
  for (const [id, lbl, reqLbl] of opsSpec) {
    const m = product.byId[id]
    if (!m) continue
    const obs = reqLbl ? kvObsValue(m) : null
    if (obs) hasReqOnlyObs = true
    if (m.value !== null) hasAnyOpVal = true
    if (m.code !== 'failed') allOpsFailed = false
    else if (!opsFailNote && m.sample?.note) opsFailNote = m.sample.note
    if (m.code !== 'noRecords') allOpsNoRecords = false
    const badge = id === 'kv.list'
      ? (m.value !== null ? basisTag('按请求', 'list') : null)
      : obs
        ? basisTag('仅请求', 'req')
        : m.value !== null
          ? basisTag('已知键数', 'key')
          : null
    const subText = m.code === 'failed' && !allOpsFailed ? (m.sample?.note || '') : ''
    opsList.append(alignedMetricRow(lbl, m, { subText, kvRequestLabel: reqLbl, leadBadge: badge }))
  }
  stage.push(opsList)
  if (hasReqOnlyObs) {
    stage.push(node('div', 'det-note', '读/写/删按「键」计额；KV Operations Analytics 仅返回请求次数，批量操作键数未知，不与按键日额比较；列出按请求计额（1,000 次/日）。'))
  } else if (!hasAnyOpVal && allOpsFailed) {
    stage.push(node('div', 'det-note', 'KV Operations Analytics 读取失败：' + (opsFailNote || '请稍后重试。')))
  } else if (!hasAnyOpVal && allOpsNoRecords) {
    stage.push(node('div', 'det-note', 'KV Operations Analytics 当前 UTC 窗口无操作行（GraphQL 正常返回空结果）。若刚经控制台或 REST API 读写，上游 Analytics 采样可能未包含该类操作或尚未出数；不会以存储键数倒推读写次数。'))
  }

  const storageScope = Number.isFinite(storage?.sample?.observedAt)
    ? dateShortFmt.format(storage.sample.observedAt) + ' UTC 峰值'
    : 'UTC 日峰值'
  stage.push(detailSectionHead('近期存储 · 命名空间', { icon: 'ico-storage', scope: storageScope }))

  if (storage) {
    const subText = [sampleTiming(storage), storage.sample?.note].filter(Boolean).join(' · ')
    stage.push(node('div', 'mini-metrics', alignedMetricRow('总存储占用', storage, { subText })))
  }

  const bd = breakdownFor(state.snapshot, 'kv.storage', 'kv', 'GB', now)
  const rows = [...bd.rows].sort((a, b) => (Number.isFinite(b.value) ? b.value : -1) - (Number.isFinite(a.value) ? a.value : -1))
  stage.push(node('div', 'sub-cap', node('span', '', '命名空间存储明细'), node('span', 'num', rows.length + ' 个')))
  if (rows.length) {
    const denom = Math.max(...rows.map((r) => (Number.isFinite(r.value) ? r.value : 0)), storage?.limit || 1)
    const list = node('div', 'res-list')
    for (const row of rows) {
      const ns = kvNamespaceInfo(row)
      const hasVal = Number.isFinite(row.value)
      const tagEl = entityTag(ns.tagText, 'is-kv-ns', 'ico-kv', ns.title)
      const nameEl = node('span', 'res-name', ns.display)
      nameEl.title = ns.title
      const valEl = node('span', 'res-val num',
        hasVal ? node('strong', '', formatMetricValue(row.value, 'GB')) : '—',
        row.stale ? inlineStatus('过期', 'stale') : null,
      )
      const item = node('div', 'res-item',
        node('div', 'res-top', node('span', 'res-name-wrap', tagEl, nameEl), valEl),
      )
      if (hasVal) {
        const bar = node('div', 'res-bar')
        const fill = node('span')
        fill.style.width = (row.value > 0 ? Math.min(100, Math.max(2, (row.value / denom) * 100)) : 0) + '%'
        bar.append(fill)
        item.append(bar)
      }
      list.append(item)
    }
    stage.push(list)
  } else {
    stage.push(node('div', 'res-empty', storage?.code === 'noRecords' ? '当前窗口无 KV 存储记录。' :
      storage?.code === 'failed' ? (storage.sample?.note || 'KV 存储读取失败。') : '暂无按命名空间拆分的存储明细。'))
  }

  return stage
}

/* ==================== 4. R2 详情（已确认账期估算 · 桶容量快照 · 账户级操作观测） ==================== */
const R2_MONTHLY = ['r2.classA', 'r2.classB', 'r2.standardStorage']

function r2MonthlyReadings(product) {
  return R2_MONTHLY.map((id) => product.byId[id]).filter((metric) => metric.reset !== null && Number.isFinite(metric.value))
}

function parseR2BucketRow(row) {
  const raw = row?.label || row?.id || '未命名'
  const match = /^(.*)\s·\s(Standard|IA|类别未确认)$/.exec(raw)
  const bucket = match ? match[1] : raw
  const storageClass = match ? match[2] : ''
  const clsKind = storageClass === 'Standard' ? 'std' : storageClass === 'IA' ? 'ia' : storageClass ? 'unknown' : ''
  return { bucket, storageClass, clsKind, raw }
}

async function saveR2Cycle({ clear = false } = {}) {
  if (state.r2CycleSaving || !host?.plugin) return
  const from = clear ? '' : state.r2CycleFrom.trim()
  const to = clear ? '' : state.r2CycleTo.trim()
  if (!clear) {
    const parsed = cycle(from, to)
    if (!parsed) {
      state.r2CycleError = fault.invalidCycle
      render()
      return
    }
    const now = Date.now()
    if (now < parsed.start || now >= parsed.end) {
      state.r2CycleError = '当前 UTC 日不在所填账期内（起含止不含），请核对 Cloudflare 账单页。'
      render()
      return
    }
  }
  state.r2CycleSaving = true
  state.r2CycleError = null
  render()
  try {
    const res = await bridge('quota.setR2Cycle', { r2From: from, r2To: to })
    if (res?.config) {
      state.config = res.config
      state.r2CycleOpen = false
      state.r2CycleFrom = res.config.r2From || ''
      state.r2CycleTo = res.config.r2To || ''
      state.r2CycleError = null
      resetHistory()
      notice(clear ? '已清除 R2 账期，切回 UTC 当日操作观测。' : '已保存 R2 账期，正在刷新账期操作读数…', 'info')
      void refresh()
    } else {
      state.r2CycleError = fault[res?.code] || 'R2 账期保存失败，请重试。'
    }
  } catch {
    state.r2CycleError = 'R2 账期保存失败，请重试。'
  } finally {
    state.r2CycleSaving = false
    render()
  }
}

function renderR2CycleForm(periodConfirmed) {
  const fromInput = node('input')
  fromInput.type = 'date'
  fromInput.id = 'r2-cycle-from'
  fromInput.dataset.focusKey = 'r2-cycle-from'
  fromInput.value = state.r2CycleFrom
  fromInput.disabled = state.r2CycleSaving
  fromInput.oninput = () => {
    state.r2CycleFrom = fromInput.value
    if (state.r2CycleError) {
      state.r2CycleError = null
      render()
    }
  }

  const toInput = node('input')
  toInput.type = 'date'
  toInput.id = 'r2-cycle-to'
  toInput.dataset.focusKey = 'r2-cycle-to'
  toInput.value = state.r2CycleTo
  toInput.disabled = state.r2CycleSaving
  toInput.oninput = () => {
    state.r2CycleTo = toInput.value
    if (state.r2CycleError) {
      state.r2CycleError = null
      render()
    }
  }

  const saveBtn = node('button', 'p-btn primary r2-cycle-save', state.r2CycleSaving ? '保存中…' : '保存并刷新')
  saveBtn.type = 'button'
  saveBtn.dataset.focusKey = 'r2-cycle-save'
  saveBtn.disabled = state.r2CycleSaving
  saveBtn.onclick = () => { void saveR2Cycle({ clear: false }) }

  const cancelBtn = node('button', 'p-link', '取消')
  cancelBtn.type = 'button'
  cancelBtn.dataset.focusKey = 'r2-cycle-cancel'
  cancelBtn.disabled = state.r2CycleSaving
  cancelBtn.onclick = () => {
    state.r2CycleOpen = false
    state.r2CycleError = null
    render()
  }

  const clearBtn = (periodConfirmed || state.config.r2From || state.config.r2To)
    ? node('button', 'p-link', '清除账期')
    : null
  if (clearBtn) {
    clearBtn.type = 'button'
    clearBtn.dataset.focusKey = 'r2-cycle-clear'
    clearBtn.disabled = state.r2CycleSaving
    clearBtn.onclick = () => { void saveR2Cycle({ clear: true }) }
  }

  return node('div', 'r2-cycle-form',
    node('div', 'r2-cycle-desc', '现有只读授权不含账单权限，无法自动获取 R2 账期。对照 Cloudflare 账单页填写当前账期起止（UTC，起含止不含，≤31 天），即可核算 Standard Class A（100 万）/ B（1,000 万）估算占比；10 GB·月存储仍需账单读数。'),
    node('div', 'r2-cycle-grid',
      node('label', 'r2-cycle-field', node('span', '', '开始（含）'), fromInput),
      node('label', 'r2-cycle-field', node('span', '', '结束（不含）'), toInput),
    ),
    state.r2CycleError ? node('div', 'r2-cycle-err', state.r2CycleError) : null,
    node('div', 'r2-cycle-actions', saveBtn, cancelBtn, clearBtn),
  )
}

function renderR2Detail(product, now) {
  const monthly = r2MonthlyReadings(product)
  const metered = product.metrics.filter((m) => m.kind === 'metered' && Number.isFinite(m.value) && m.value > 0)
  const cur = product.byId['r2.current']
  const ops = product.byId['r2.operations']
  const classA = product.byId['r2.classA']
  const classB = product.byId['r2.classB']
  const periodConfirmed = classA?.reset !== null
  const partialObservedMonthly = periodConfirmed && !monthly.length
    ? [classA, classB].filter((m) => Boolean(r2ObsValue(m)))
    : []
  const period = state.periods.r2 || 'current'

  const stage = [detailHeader(product, now), policyBanner('r2', sourceCaption(cur))]

  if (period !== 'current') {
    const st = renderHistoryStatus('r2', period)
    if (st.loading) {
      stage.push(historyBanner('r2', period, null, '账期历史'), st.node)
      return stage
    }
    if (st.error) {
      stage.push(...st.node)
      return stage
    }
    const h = st.history
    const t = h?.totals || {}
    const rows = Array.isArray(h?.rows) ? h.rows : []
    stage.push(
      historyBanner('r2', period, h, '操作为 Analytics 分类估算'),
      detailSectionHead('账期估算（Standard）', { icon: 'ico-activity', scope: period, first: true }),
    )

    const mList = node('div', 'mini-metrics')
    const histItems = [
      ['Standard Class A', t.classA, '次'],
      ['Standard Class B', t.classB, '次'],
      ['Standard 存储', t.standardStorage, 'GB-month'],
    ]
    for (const [lbl, val, unit] of histItems) {
      mList.append(node('div', 'mini-m',
        node('div', 'mini-m-top',
          node('span', 'mini-m-name', node('span', 'mini-m-lbl', lbl)),
          node('span', 'mini-m-val num', node('strong', '', formatMetricValue(val, unit))),
          node('span', 'mini-m-stat', Number.isFinite(val) ? '估算读数' : '未读到'),
        ),
      ))
    }
    stage.push(mList)
    if (h?.summary?.reason && h.coverage !== 'none') {
      stage.push(node('div', 'det-note', h.summary.reason))
    }

    if (rows.length) {
      stage.push(detailSectionHead('历史明细', { icon: 'ico-r2', right: rows.length + ' 项' }))
      const list = node('div', 'res-list')
      for (const row of rows) {
        list.append(node('div', 'res-item',
          node('div', 'res-top',
            node('span', 'res-name', row.label || row.id || '未命名'),
            node('span', 'res-val num', Number.isFinite(row.value) ? formatMetricValue(row.value, row.unit || '次') : '—'),
          ),
        ))
      }
      stage.push(list)
    } else if (h?.coverage === 'none') {
      stage.push(node('div', 'res-empty', period + ' 账期暂无 R2 用量记录。'))
    }
    return stage
  }

  const r2Banner = priorWindowBanner(state.snapshot)
  if (r2Banner) stage.push(r2Banner)
  let hasFirstSection = Boolean(r2Banner)

  const toggleCycleBtn = (label, title = '') => {
    const btn = node('button', 'p-link r2-cycle-toggle', label)
    btn.type = 'button'
    btn.dataset.focusKey = 'r2-cycle-toggle'
    if (title) btn.title = title
    btn.setAttribute('aria-expanded', String(state.r2CycleOpen))
    btn.onclick = () => {
      state.r2CycleOpen = !state.r2CycleOpen
      if (state.r2CycleOpen) {
        state.r2CycleFrom = state.config.r2From || ''
        state.r2CycleTo = state.config.r2To || ''
        state.r2CycleError = null
      }
      render()
    }
    return btn
  }

  if (periodConfirmed) {
    hasFirstSection = true
    const cycleRange = formatUtcRange(classA.sample?.windowStart, classA.reset)
    stage.push(detailSectionHead('账期估算', {
      icon: 'ico-activity',
      right: node('span', 'det-sec-right',
        node('span', 'scope-chip', (cycleRange ? cycleRange + ' ' : '') + 'UTC'),
        toggleCycleBtn(state.r2CycleOpen ? '收起' : '修改', '修改 R2 账期'),
      ),
      first: !r2Banner,
    }))
    if (state.r2CycleOpen) {
      stage.push(renderR2CycleForm(true))
    }
    if (monthly.length || metered.length) {
      const billingList = node('div', 'mini-metrics')
      for (const metric of monthly) {
        const label = metric.id === 'r2.standardStorage' ? '月存储' : metric.shortLabel
        billingList.append(alignedMetricRow(label, metric, {
          leadBadge: entityTag('Standard', 'is-r2-std', null, 'R2 Standard 免费包含量，独立于 Workers 套餐'),
          subText: metric.sample?.quality === 'estimate' ? '成功操作分类估算' : '',
        }))
      }
      for (const metric of metered) {
        const iaLabel = metric.shortLabel.replace(/^IA\s*/, '')
        billingList.append(alignedMetricRow(iaLabel || metric.shortLabel, metric, {
          leadBadge: entityTag('IA 计费', 'is-r2-ia', null, 'Infrequent Access 按量独立计费'),
          subText: metric.impact || '',
        }))
      }
      stage.push(billingList)
    } else if (partialObservedMonthly.length) {
      const partialList = node('div', 'mini-metrics')
      for (const metric of partialObservedMonthly) {
        partialList.append(alignedMetricRow(metric.shortLabel, metric, {
          useObservation: true,
          leadBadge: entityTag('Standard', 'is-r2-std', null, '已观测到的 Standard 成功操作，未完整覆盖不作账期百分比'),
        }))
      }
      stage.push(partialList)
      const reason = ops?.sample?.incompleteReason || classA?.sample?.incompleteReason || ''
      stage.push(node('div', 'det-note',
        (reason ? '分类未完整覆盖（' + reason + '）。' : '部分操作未能完整分类。') +
        '以上为已观测分项数，不作完整账期百分比或需关注触发。'))
    } else {
      stage.push(node('div', 'det-note', ops?.code === 'noRecords'
        ? '当前已确认账期暂无 R2 操作记录。'
        : ops?.code === 'failed'
          ? ('账期操作读取失败：' + (ops.sample?.note || '请稍后重试。'))
          : '已确认账期，暂无可分类的 Standard A/B 估算读数。'))
    }
  } else {
    hasFirstSection = true
    const cycleBar = node('div', 'r2-cycle-box',
      node('div', 'r2-cycle-head',
        node('span', 'r2-cycle-title',
          node('strong', '', 'R2 账期未确认'),
          node('span', 'r2-cycle-sub', '只读授权无法自动读取账单周期'),
        ),
        toggleCycleBtn(state.r2CycleOpen ? '收起' : '确认账期'),
      ),
      state.r2CycleOpen ? renderR2CycleForm(false) : null,
    )
    stage.push(cycleBar)
  }

  const curValText = cur && cur.value !== null ? formatMetricValue(cur.value, 'GB') : '—'
  const curStatus = cur && cur.value === null ? inlineStatus(shortMissingLabel(cur), cur.code) :
    cur?.code === 'stale' ? inlineStatus('过期', 'stale') : null
  stage.push(detailSectionHead('桶容量快照', {
    icon: 'ico-storage',
    first: !hasFirstSection,
    right: node('span', 'det-sec-right',
      node('span', 'sec-cap-val num', curValText, curStatus),
      node('span', 'scope-chip', '近期快照'),
    ),
  }))

  const curNote = [sampleTiming(cur), cur.sample?.note].filter(Boolean).join(' · ')
  if (curNote && Number.isFinite(cur.value)) {
    stage.push(node('div', 'det-note', curNote + ' 桶容量为时点体积，不与 10 GB·月平均计费存储直接相除。'))
  }

  const bd = breakdownFor(state.snapshot, 'r2.current', 'r2', 'GB', now)
  const buckets = [...bd.rows].sort((a, b) => (Number.isFinite(b.value) ? b.value : -1) - (Number.isFinite(a.value) ? a.value : -1))
  if (buckets.length) {
    const maxB = Math.max(...buckets.map((b) => (Number.isFinite(b.value) ? b.value : 0)), 1)
    const list = node('div', 'res-list')
    for (const row of buckets) {
      const parsed = parseR2BucketRow(row)
      const hasVal = Number.isFinite(row.value)
      const classTag = parsed.storageClass
        ? entityTag(
            parsed.storageClass,
            'is-r2-' + parsed.clsKind,
            null,
            parsed.clsKind === 'std' ? 'R2 Standard 存储类' :
              parsed.clsKind === 'ia' ? 'R2 Infrequent Access 存储类（独立计费）' : '存储类别未确认',
          )
        : null
      if (classTag) classTag.dataset.r2Class = parsed.clsKind
      const nameEl = node('span', 'res-name', parsed.bucket)
      nameEl.title = parsed.raw
      const valEl = node('span', 'res-val num', hasVal ? node('strong', '', formatMetricValue(row.value, 'GB')) : '—')
      const item = node('div', 'res-item',
        node('div', 'res-top',
          node('span', 'res-name-wrap', iconSvg('ico-r2', 'res-ico'), nameEl, classTag),
          valEl,
        ),
      )
      if (hasVal) {
        const bar = node('div', 'res-bar' + (parsed.clsKind === 'ia' ? ' is-ia' : ''))
        const fill = node('span')
        fill.style.width = (row.value > 0 ? Math.min(100, Math.max(2, (row.value / maxB) * 100)) : 0) + '%'
        bar.append(fill)
        item.append(bar)
      }
      if (Number.isFinite(row.observedAt) || row.stale) {
        item.append(node('div', 'mini-sub',
          [Number.isFinite(row.observedAt) ? '快照 ' + timeLabel(row.observedAt) + ' 台北' : '', row.stale ? '已过期' : ''].filter(Boolean).join(' · ')))
      }
      list.append(item)
    }
    stage.push(list)
  } else {
    stage.push(node('div', 'res-empty', cur?.code === 'noRecords'
      ? 'R2 Storage Analytics 近期窗口无桶容量快照（GraphQL 返回空结果，对象写入后可能存在上游统计延迟；桶快照不与 10 GB·月直接相除）。'
      : cur?.code === 'failed' ? (cur.sample?.note || 'R2 桶存储读取失败。') : '暂无按桶拆分的容量快照。'))
  }

  const opsDetails = detailRows(state.snapshot, 'r2', now).filter((item) => item.unit !== 'GB')
  const opsRange = Number.isFinite(ops.sample?.windowStart) && Number.isFinite(ops.sample?.at)
    ? timeLabel(ops.sample.windowStart) + '–' + timeLabel(ops.sample.at) + ' 台北'
    : ''
  const opsPrior = Boolean(ops?.sample?.priorWindow || state.snapshot?.priorWindow)
  const opsPriorWin = ops?.sample?.priorWindow
    ? priorWindowLabel(ops.sample.windowStart, ops.sample.windowEnd)
    : snapshotPriorLabel(state.snapshot)
  stage.push(detailSectionHead('操作观测', {
    icon: 'ico-activity',
    scope: opsPrior && opsPriorWin ? opsPriorWin + ' · 旧窗' : (periodConfirmed ? '本账期 · 账户级' : 'UTC 当日 · 账户级'),
  }))
  stage.push(node('div', 'mini-metrics', alignedMetricRow(opsPrior ? '旧窗总操作' : (periodConfirmed ? '账期总操作' : '当日总操作'), ops, {
    subText: [opsRange, !periodConfirmed ? '账期未确认，不按月度 100 万 / 1,000 万算占比' : '', ops.sample?.note].filter(Boolean).join(' · '),
  })))

  const obsClass = ops?.sample?.classified
  if (!periodConfirmed && obsClass && (Number.isFinite(obsClass.StandardA) || Number.isFinite(obsClass.StandardB))) {
    const parts = []
    if (Number.isFinite(obsClass.StandardA)) parts.push('Standard A ' + formatMetricValue(obsClass.StandardA, '次'))
    if (Number.isFinite(obsClass.StandardB)) parts.push('Standard B ' + formatMetricValue(obsClass.StandardB, '次'))
    if (Number.isFinite(obsClass.IAA)) parts.push('IA A ' + formatMetricValue(obsClass.IAA, '次'))
    if (Number.isFinite(obsClass.IAB)) parts.push('IA B ' + formatMetricValue(obsClass.IAB, '次'))
    const extra = ops.sample.incompleteReason ? '；' + ops.sample.incompleteReason : ''
    stage.push(node('div', 'det-note', '当日已观测分类：' + parts.join(' · ') + extra + '（仅当日已观测，非账期占比）。'))
  }

  if (opsDetails.length) {
    stage.push(node('div', 'sub-cap',
      node('span', '', '按操作类型（账户级）'),
      node('span', 'num', Math.min(8, opsDetails.length) + ' 项'),
    ))
    const totalOps = Number.isFinite(ops.value) && ops.value > 0
      ? ops.value
      : Math.max(...opsDetails.map((d) => (Number.isFinite(d.value) ? d.value : 0)), 1)
    const list = node('div', 'res-list')
    for (const item of opsDetails.slice(0, 8)) {
      const hasVal = Number.isFinite(item.value)
      const nameEl = node('span', 'res-name', item.label || '操作')
      nameEl.title = (item.label || '操作') + (item.note ? ' · ' + item.note : '')
      const valEl = node('span', 'res-val num',
        hasVal ? node('strong', '', formatMetricValue(item.value, item.unit || '次')) : '—',
        item.stale ? inlineStatus('过期', 'stale') : null,
      )
      const rowEl = node('div', 'res-item', node('div', 'res-top', nameEl, valEl))
      if (hasVal) {
        const bar = node('div', 'res-bar')
        const fill = node('span')
        fill.style.width = (item.value > 0 ? Math.min(100, Math.max(2, (item.value / totalOps) * 100)) : 0) + '%'
        bar.append(fill)
        rowEl.append(bar)
      }
      list.append(rowEl)
    }
    stage.push(list)
  } else if (ops?.code === 'noRecords' || ops?.code === 'failed') {
    stage.push(node('div', 'res-empty', ops.code === 'noRecords'
      ? '当前窗口无 R2 操作记录。'
      : (ops.sample?.note || 'R2 操作读取失败。')))
  }

  return stage
}

function renderAttentionDetail(products) {
  const items = products
    .flatMap((p) => p.metrics.filter((m) => m.triggers).map((m) => ({ p, m })))
    .sort((a, b) => b.m.rank - a.m.rank || (b.m.pct ?? 0) - (a.m.pct ?? 0))
  if (!items.length) return []
  const list = node('div', 'mini-metrics')
  for (const { p, m } of items) {
    const subText = m.code === 'refAlert'
      ? (m.pct > 100
        ? '按参考口径已超 100%（提醒阈值 ' + m.threshold + '%），不代表真实超限'
        : m.pct >= 100
          ? '按参考口径已达 100%（提醒阈值 ' + m.threshold + '%），不代表真实超限'
          : '按参考口径已达设定阈值 ' + m.threshold + '%（非确认套餐限额）')
      : m.code === 'over'
        ? '已达 Free 套餐上限'
        : (m.tag === '需关注' && m.threshold !== null ? '已达设定阈值 ' + m.threshold + '%' : '')
    list.append(alignedMetricRow(p.short + ' · ' + m.shortLabel, m, {
      subText,
      focusKey: 'attn:' + m.id,
      onClick: () => selectProduct(p.id),
    }))
  }
  return [
    node('div', 'stage-head stage-top',
      node('span', 'acct-bar-label', '已达阈值 (' + items.length + ')'),
      node('span', 'p-hint', '点条目看明细'),
    ),
    node('div', 'stage-body', list),
  ]
}

function renderDetail(products, now) {
  const detailEl = find('detail')
  detailEl.className = 'stage'
  if (state.filter === 'attention') {
    const nodes = renderAttentionDetail(products)
    detailEl.hidden = nodes.length === 0
    if (nodes.length) {
      detailEl.classList.add('is-attention')
      if (products.some((p) => p.hasOver)) detailEl.classList.add('is-over')
      else if (!products.some((p) => p.hasAlert)) detailEl.classList.add('is-ref-alert')
    }
    detailEl.replaceChildren(...nodes)
    return
  }
  const p = products.find((x) => x.id === state.focusedProduct) || products[0]
  if (!p) {
    detailEl.hidden = true
    detailEl.replaceChildren()
    return
  }
  detailEl.classList.add('prod-' + p.id)
  detailEl.setAttribute('aria-label', p.short + ' 明细')
  let children
  if (p.id === 'workers') children = renderWorkersDetail(p, now)
  else if (p.id === 'd1') children = renderD1Detail(p, now)
  else if (p.id === 'kv') children = renderKvDetail(p, now)
  else children = renderR2Detail(p, now)
  const [head, ...body] = children.filter(Boolean)
  detailEl.hidden = false
  detailEl.replaceChildren(...[head, body.length ? node('div', 'stage-body', ...body) : null].filter(Boolean))
}

function syncThresholdsSheet(forceInputs = false) {
  const sheet = find('thresholds-sheet')
  sheet.hidden = !state.thresholdsOpen || !state.configured
  const toggleBtn = find('thresholds-toggle')
  toggleBtn.setAttribute('aria-expanded', String(!sheet.hidden))
  toggleBtn.classList.toggle('active', !sheet.hidden)

  const errEl = find('thresholds-error')
  errEl.hidden = !state.thresholdError
  errEl.textContent = state.thresholdError || ''

  const active = document.activeElement
  const forceAll = forceInputs || sheet.hidden
  for (const { key } of THRESHOLD_ITEMS) {
    const val = String(state.thresholds[key])
    const readout = sheet.querySelector('[data-thresh-readout="' + key + '"]')
    const range = sheet.querySelector('[data-thresh-range="' + key + '"]')
    const input = sheet.querySelector('[data-thresh-input="' + key + '"]')
    if (range && (forceAll || active !== range)) range.value = val
    if (input && (forceAll || active !== input)) input.value = val
    if (readout && (forceAll || (active !== range && active !== input))) readout.textContent = val + '%'
  }
}

function preserveFocus(containers, fn) {
  const active = document.activeElement
  let focusKey = null
  let selStart = null
  let selEnd = null
  if (active && active.dataset?.focusKey && containers.some((c) => c && c.contains(active))) {
    focusKey = active.dataset.focusKey
    if (active.tagName === 'INPUT' && typeof active.selectionStart === 'number') {
      selStart = active.selectionStart
      selEnd = active.selectionEnd
    }
  }
  fn()
  if (focusKey) {
    for (const c of containers) {
      if (!c || c.hidden) continue
      const next = c.querySelector('[data-focus-key="' + CSS.escape(focusKey) + '"]')
      if (next && typeof next.focus === 'function') {
        next.focus({ preventScroll: true })
        if (selStart !== null && next.tagName === 'INPUT' && typeof next.setSelectionRange === 'function') {
          next.setSelectionRange(selStart, selEnd ?? selStart)
        }
        break
      }
    }
  }
}

function syncOpenSelectAfterRender() {
  if (!activeSelect) return
  const nextTrigger = document.querySelector('[data-select-key="' + CSS.escape(activeSelect.key) + '"]')
  if (!nextTrigger || nextTrigger.disabled) {
    closeSelectMenu(false)
    return
  }
  activeSelect.triggerEl = nextTrigger
  nextTrigger.setAttribute('aria-expanded', 'true')
  positionSelectMenu(activeSelect)
}

function renderBootPlaceholders() {
  return groups.map((group) => {
    const card = node('div', 'row-card prod-' + group.id + ' is-boot-placeholder')
    card.dataset.prod = group.id
    card.append(
      node('div', 'row-head',
        node('span', 'row-left', prodIcon(group.id), node('span', 'row-name', PRODUCT_SHORT[group.id] || group.title)),
        node('span', 'row-status', inlineStatus('读取中', 'muted')),
      ),
      node('div', 'card-metrics',
        node('div', 'cm-row',
          node('div', 'cm-top',
            node('span', 'skel-line skel-lbl'),
            node('span', 'skel-line skel-val'),
          ),
        ),
      ),
    )
    return card
  })
}

function render() {
  const now = Date.now()
  const config = state.config
  const accountName = config.accountName ||
    (config.account ? '账户 ' + config.account.slice(0, 8) + '…' + config.account.slice(-6) : '')
  find('account').textContent = accountName
  find('account-wrap').title = config.account || accountName
  find('accountline').hidden = !state.configured
  find('updated').hidden = !state.configured
  find('dashboard').hidden = !state.configured
  find('thresholds-toggle').hidden = !state.configured

  const refreshBtn = find('refresh')
  refreshBtn.hidden = !state.configured
  refreshBtn.disabled = state.refreshing || state.saving || !state.configured
  find('refresh-icon').classList.toggle('spin', state.refreshing)
  find('refresh-label').textContent = state.refreshing ? '刷新中' : '刷新'
  find('logout').disabled = state.saving

  const priorLabel = snapshotPriorLabel(state.snapshot)
  if (Number.isFinite(state.snapshot?.at)) {
    const base = (state.snapshot.cached ? '上次更新 ' : '更新 ') + timeLabel(state.snapshot.at) + ' 台北'
    find('updated').textContent = priorLabel
      ? '上次 ' + timeLabel(state.snapshot.at) + ' · ' + priorLabel
      : base
    find('updated').title = priorLabel
      ? base + '（先展示同账户旧窗口缓存 ' + priorLabel + '，不计入今日占比与提醒）'
      : base
  } else {
    find('updated').textContent = state.refreshing ? '首次读取中…' : '更新时间 —'
    find('updated').title = ''
  }
  find('dashboard').disabled = !host?.shell

  renderLogin()

  const msgEl = find('message')
  msgEl.hidden = !state.message
  find('message-text').textContent = state.message || ''
  msgEl.dataset.level = state.messageTone

  const cardsEl = find('cards')
  if (state.loading && !state.configured) {
    find('filters').hidden = true
    find('detail').hidden = true
    cardsEl.hidden = false
    cardsEl.setAttribute('aria-busy', 'true')
    cardsEl.removeAttribute('role')
    cardsEl.replaceChildren(...renderBootPlaceholders())
    syncThresholdsSheet()
    return
  }

  find('filters').hidden = !state.configured
  cardsEl.hidden = !state.configured
  cardsEl.setAttribute('aria-busy', String(state.refreshing))

  syncThresholdsSheet()

  if (!state.configured) {
    find('detail').hidden = true
    syncOpenSelectAfterRender()
    return
  }

  const products = buildProducts(now)
  const alerts = products.filter((p) => p.triggers)
  const hasOver = alerts.some((p) => p.hasOver)
  const hasAlert = alerts.some((p) => p.hasAlert)
  const hasRefAlert = alerts.some((p) => p.hasRefAlert)
  const hasRefOnly = alerts.length > 0 && !hasOver && !hasAlert

  find('all-count').textContent = String(products.length)
  find('attention-count').textContent = String(alerts.length)
  find('all').setAttribute('aria-pressed', String(state.filter === 'all'))
  const attnBtn = find('attention')
  attnBtn.setAttribute('aria-pressed', String(state.filter === 'attention'))
  attnBtn.classList.toggle('is-alert', alerts.length > 0 && (hasOver || hasAlert))
  attnBtn.classList.toggle('is-over', alerts.length > 0 && hasOver)
  attnBtn.classList.toggle('is-ref-alert', hasRefOnly)
  attnBtn.title = alerts.length === 0
    ? '当前没有达到阈值的产品'
    : hasOver
      ? '含超限产品（共 ' + alerts.length + ' 项）'
      : hasAlert && hasRefAlert
        ? '含需关注与参考提醒产品（共 ' + alerts.length + ' 项）'
        : hasAlert
          ? '已达需关注阈值（共 ' + alerts.length + ' 项）'
          : '已达设定阈值的参考提醒（共 ' + alerts.length + ' 项，按 Free 参考计算，不代表实质超限）'

  const visible = state.filter === 'attention' ? alerts : products
  cardsEl.setAttribute('role', state.filter === 'all' ? 'tablist' : 'region')
  if (state.filter === 'all') cardsEl.setAttribute('aria-orientation', 'vertical')
  else cardsEl.removeAttribute('aria-orientation')

  preserveFocus([cardsEl, find('detail')], () => {
    if (visible.length) {
      cardsEl.replaceChildren(...visible.map((p) => renderCard(p, now)))
    } else {
      cardsEl.replaceChildren(node('div', 'empty-box',
        node('strong', '', '当前没有需关注的产品'),
      ))
    }
    renderDetail(products, now)
  })
  syncOpenSelectAfterRender()
}

function notice(message, tone = 'info') {
  state.message = message
  state.messageTone = tone
}

function applyConnection(info) {
  state.config = info.config || emptyConfig
  state.configured = Boolean(info.configured)
  if ('protectedAtRest' in info) state.protectedAtRest = info.protectedAtRest
  if ('thresholds' in info) {
    const next = normalizeThresholds(info.thresholds)
    state.thresholds = next
    state.savedThresholds = { ...next }
  }
}

function resetHistory() {
  state.historyInFlight?.abort()
  state.historyInFlight = null
  state.historyCache = {}
  state.historyLoading = {}
}

function resetRun() {
  closeSelectMenu(false)
  state.revision++
  state.inFlight?.abort()
  state.inFlight = null
  resetHistory()
  state.periods = { workers: 'today', d1: 'today', kv: 'today', r2: 'current' }
  state.r2CycleOpen = false
  state.r2CycleError = null
  state.r2CycleSaving = false
  state.snapshot = null
  state.refreshing = false
  state.needsLogin = false
}

async function loadHistory(product, month, force = false) {
  if (!state.configured || !host?.plugin) return
  const key = product + ':' + month
  if (state.historyLoading[key]) return
  const cached = state.historyCache[key]
  const isCurrentMonth = month === currentUtcMonth()
  const fresh = cached && !cached.code && (!isCurrentMonth || (Date.now() - cached.fetchedAt) < CURRENT_MONTH_TTL_MS)
  if (!force && fresh) return
  const revision = state.revision
  if (state.historyInFlight) {
    const prev = state.historyInFlight
    prev.abort()
    for (const [k, c] of Object.entries(state.historyLoading)) {
      if (c === prev) delete state.historyLoading[k]
    }
  }
  const controller = new AbortController()
  state.historyInFlight = controller
  state.historyLoading[key] = controller
  render()
  try {
    const result = await bridge('quota.history', { product, month }, controller.signal)
    if (state.revision !== revision || controller.signal.aborted) return
    if (result?.code === 'superseded') return
    if (result?.history) {
      state.historyCache[key] = { history: result.history, fetchedAt: Date.now() }
    } else {
      state.historyCache[key] = { code: result?.code || 'localFailure', fetchedAt: Date.now() }
    }
  } catch {
    if (state.revision !== revision || controller.signal.aborted) return
    state.historyCache[key] = { code: 'localFailure', fetchedAt: Date.now() }
  } finally {
    if (state.revision === revision) {
      if (state.historyInFlight === controller) state.historyInFlight = null
      if (state.historyLoading[key] === controller) delete state.historyLoading[key]
      render()
    }
  }
}

function schedule() {
  clearTimeout(timer)
  if (document.hidden || !state.configured || state.needsLogin) return
  const now = Date.now()
  const periods = windows(displayConfig(state.config, state.snapshot), now)
  const deadlines = [periods.daily.end, periods.r2?.end].filter(Number.isFinite)
  const next = Math.max(50, Math.min(60_000, Math.min(...deadlines) - now + 35))
  timer = setTimeout(() => { void refresh() }, next)
}

function markStale(snapshot) {
  if (!snapshot) return
  for (const row of Object.values(snapshot.metrics || {})) {
    if (row && (row.value !== null || row.at !== null)) row.stale = true
  }
  for (const items of Object.values(snapshot.details || {})) {
    if (Array.isArray(items)) {
      for (const item of items) item.stale = true
    }
  }
  for (const items of Object.values(snapshot.breakdown || {})) {
    if (Array.isArray(items)) {
      for (const item of items) item.stale = true
    }
  }
}

async function refresh() {
  if (!state.configured || state.refreshing || state.saving || document.hidden) return
  const revision = state.revision
  const controller = new AbortController()
  state.inFlight = controller
  state.refreshing = true
  const oldSnapshot = state.snapshot
  render()
  let retry = false
  try {
    const result = await bridge('quota.refresh', { view: 'free', account: state.config.account }, controller.signal)
    if (state.revision !== revision) return
    if (result.snapshot) {
      const keepOldOnFailure = result.code === 'refreshFailed' &&
        oldSnapshot && Number.isFinite(oldSnapshot.at) &&
        !Number.isFinite(result.snapshot.at)
      if (keepOldOnFailure) {
        markStale(oldSnapshot)
        state.snapshot = oldSnapshot
      } else {
        state.snapshot = result.snapshot
      }
      if (result.code !== 'refreshFailed') resetHistory()
      state.needsLogin = false
      const priorLabel = keepOldOnFailure ? snapshotPriorLabel(oldSnapshot) : ''
      const msg = keepOldOnFailure && priorLabel
        ? '刷新失败，保留上次旧窗口缓存（' + priorLabel + '）。'
        : (result.code ? fault[result.code] : null)
      notice(msg, result.code === 'refreshFailed' ? 'stale' : 'info')
    } else if (result.code === 'periodChanged') {
      retry = true
    } else if (result.code !== 'superseded') {
      if (result.code === 'unconfigured' || result.code === 'keyring') {
        state.configured = false
        state.snapshot = null
        state.thresholdsOpen = false
      } else {
        markStale(oldSnapshot)
        if (result.code === 'loginExpired') state.needsLogin = true
      }
      notice(fault[result.code] || fault.localFailure, 'stale')
    }
  } catch {
    if (state.revision === revision) {
      markStale(oldSnapshot)
      notice('Orca 未收到刷新结果，旧读数已标记过期。', 'stale')
    }
  } finally {
    if (state.revision === revision) {
      state.inFlight = null
      state.refreshing = false
      render()
      const activePeriod = state.periods[state.focusedProduct]
      if (state.configured && !state.needsLogin && activePeriod && activePeriod !== 'today' && activePeriod !== 'current') {
        void loadHistory(state.focusedProduct, activePeriod)
      }
      if (retry) void refresh()
      else schedule()
    }
  }
}

async function disconnect() {
  if (state.saving || !host?.plugin) return
  state.saving = true
  state.thresholdsOpen = false
  state.thresholdError = null
  resetRun()
  render()
  try {
    const result = await bridge('quota.disconnect')
    if (result.config) {
      applyConnection(result)
      state.login = { phase: 'idle' }
      state.selectedAccount = ''
      notice(result.configured ? null : fault[result.code || 'unconfigured'], result.code ? 'stale' : 'info')
    } else {
      notice(fault[result.code] || fault.localFailure, 'stale')
    }
  } catch {
    notice(fault.localFailure, 'stale')
  } finally {
    state.saving = false
    render()
    schedule()
  }
}

async function saveThresholds(next) {
  const normalized = normalizeThresholds(next)
  state.thresholds = normalized
  state.thresholdError = null
  render()
  if (!host?.plugin) return
  const seq = ++thresholdSeq
  try {
    const result = await bridge('quota.setThresholds', { ...normalized })
    if (seq !== thresholdSeq) return
    if (result?.thresholds) {
      const confirmed = normalizeThresholds(result.thresholds)
      state.thresholds = confirmed
      state.savedThresholds = { ...confirmed }
      state.thresholdError = null
    } else {
      const errMsg = fault[result?.code] || '阈值保存失败，请重试。'
      state.thresholds = { ...state.savedThresholds }
      state.thresholdError = errMsg
      if (!state.thresholdsOpen) notice(errMsg, 'stale')
    }
  } catch {
    if (seq !== thresholdSeq) return
    const errMsg = '阈值保存失败，请重试。'
    state.thresholds = { ...state.savedThresholds }
    state.thresholdError = errMsg
    if (!state.thresholdsOpen) notice(errMsg, 'stale')
  }
  render()
}

function parseThresholdInput(raw) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const num = Number(text)
  if (!Number.isSafeInteger(num) || num < MIN_THRESHOLD || num > MAX_THRESHOLD) return null
  return num
}

function syncThresholdRowUi(row, key, val) {
  if (!row) return
  const readout = row.querySelector('[data-thresh-readout="' + key + '"]')
  const range = row.querySelector('[data-thresh-range="' + key + '"]')
  const input = row.querySelector('[data-thresh-input="' + key + '"]')
  if (readout) readout.textContent = val + '%'
  if (range) range.value = String(val)
  if (input) input.value = String(val)
}

function commitThresholdControl(el, key) {
  const row = el.closest('.t-row')
  const bad = el.type === 'number' && Boolean(el.validity?.badInput)
  const val = bad ? null : parseThresholdInput(el.value)
  if (val === null) {
    const fallback = state.thresholds[key]
    syncThresholdRowUi(row, key, fallback)
    state.thresholdError = fault.invalidThresholds
    thresholdValidationAt = Date.now()
    syncThresholdsSheet()
    return false
  }
  state.thresholdError = null
  thresholdValidationAt = 0
  syncThresholdRowUi(row, key, val)
  void saveThresholds({ ...state.thresholds, [key]: val })
  return true
}

function openThresholds() {
  closeSelectMenu(false)
  state.thresholdsOpen = true
  state.thresholdError = null
  thresholdValidationAt = 0
  render()
  syncThresholdsSheet(true)
  find('thresholds-done').focus()
}

function closeThresholds({ cancel = false } = {}) {
  if (!state.thresholdsOpen) return
  if (cancel) {
    state.thresholdsOpen = false
    state.thresholdError = null
    thresholdValidationAt = 0
    render()
    syncThresholdsSheet(true)
    find('thresholds-toggle').focus()
    return
  }
  if (state.thresholdError && (Date.now() - thresholdValidationAt) < 250) {
    return
  }
  const sheet = find('thresholds-sheet')
  const draft = { ...state.thresholds }
  let dirty = false
  let invalidKey = null
  for (const { key } of THRESHOLD_ITEMS) {
    const input = sheet.querySelector('[data-thresh-input="' + key + '"]')
    if (!input) continue
    const bad = Boolean(input.validity?.badInput)
    const parsed = bad ? null : parseThresholdInput(input.value)
    if (parsed === null) {
      syncThresholdRowUi(input.closest('.t-row'), key, state.thresholds[key])
      if (!invalidKey) invalidKey = key
      continue
    }
    if (parsed !== draft[key]) {
      draft[key] = parsed
      dirty = true
    }
  }
  if (invalidKey) {
    state.thresholdError = fault.invalidThresholds
    thresholdValidationAt = Date.now()
    syncThresholdsSheet()
    const badInput = sheet.querySelector('[data-thresh-input="' + invalidKey + '"]')
    if (badInput) badInput.focus()
    return
  }
  state.thresholdsOpen = false
  state.thresholdError = null
  thresholdValidationAt = 0
  if (dirty) void saveThresholds(draft)
  else render()
  find('thresholds-toggle').focus()
}

/* Event wiring */
find('refresh').onclick = () => { void refresh() }
find('logout').onclick = () => { void disconnect() }
find('all').onclick = () => { closeSelectMenu(false); state.filter = 'all'; render() }
find('attention').onclick = () => { closeSelectMenu(false); state.filter = 'attention'; render() }
find('message-dismiss').onclick = () => { notice(null); render() }

find('thresholds-toggle').onclick = () => {
  if (state.thresholdsOpen) closeThresholds()
  else openThresholds()
}
find('thresholds-done').onclick = () => { closeThresholds() }
find('thresholds-sheet').addEventListener('click', (event) => {
  if (event.target === find('thresholds-sheet')) {
    closeThresholds({ cancel: true })
    return
  }
  const presetBtn = event.target.closest('[data-preset]')
  if (!presetBtn) return
  state.thresholdError = null
  thresholdValidationAt = 0
  const val = presetBtn.dataset.preset
  if (val === 'reset') {
    void saveThresholds(DEFAULT_THRESHOLDS)
  } else {
    const num = Number(val)
    const next = Object.fromEntries(THRESHOLD_ITEMS.map(({ key }) => [key, num]))
    void saveThresholds(next)
  }
})

find('thresholds-sheet').addEventListener('input', (event) => {
  const el = event.target
  const key = el.dataset?.threshRange || el.dataset?.threshInput
  if (!key) return
  const row = el.closest('.t-row')
  if (el.type === 'range') {
    const val = parseThresholdInput(el.value)
    if (val === null) return
    if (state.thresholdError) {
      state.thresholdError = null
      thresholdValidationAt = 0
      syncThresholdsSheet()
    }
    if (row) {
      const readout = row.querySelector('[data-thresh-readout="' + key + '"]')
      const numInput = row.querySelector('[data-thresh-input="' + key + '"]')
      if (readout) readout.textContent = val + '%'
      if (numInput) numInput.value = String(val)
    }
    return
  }
  // Number input: allow clearing and retyping freely without clobbering el.value
  const bad = Boolean(el.validity?.badInput)
  const val = bad ? null : parseThresholdInput(el.value)
  if (val !== null) {
    if (state.thresholdError) {
      state.thresholdError = null
      thresholdValidationAt = 0
      const errEl = find('thresholds-error')
      if (errEl) { errEl.hidden = true; errEl.textContent = '' }
    }
    if (row) {
      const readout = row.querySelector('[data-thresh-readout="' + key + '"]')
      const range = row.querySelector('[data-thresh-range="' + key + '"]')
      if (readout) readout.textContent = val + '%'
      if (range) range.value = String(val)
    }
  }
})

find('thresholds-sheet').addEventListener('change', (event) => {
  const el = event.target
  const key = el.dataset?.threshRange || el.dataset?.threshInput
  if (!key) return
  commitThresholdControl(el, key)
})

find('thresholds-sheet').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return
  const key = event.target?.dataset?.threshInput
  if (!key) return
  event.preventDefault()
  commitThresholdControl(event.target, key)
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (activeSelect) {
      event.preventDefault()
      closeSelectMenu(true)
    } else if (state.thresholdsOpen) {
      event.preventDefault()
      closeThresholds({ cancel: true })
    }
  }
})

// Keyboard navigation for cards (vertical arrows) and mini-seg controls (horizontal arrows)
find('cards').addEventListener('keydown', (event) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const buttons = [...find('cards').querySelectorAll('.row-card')]
  const idx = buttons.indexOf(document.activeElement)
  if (idx < 0 || buttons.length < 2) return
  event.preventDefault()
  let nextIdx = idx
  if (event.key === 'ArrowDown') nextIdx = (idx + 1) % buttons.length
  else if (event.key === 'ArrowUp') nextIdx = (idx - 1 + buttons.length) % buttons.length
  else if (event.key === 'Home') nextIdx = 0
  else if (event.key === 'End') nextIdx = buttons.length - 1
  const target = buttons[nextIdx]
  target.focus()
  if (state.filter === 'all' && target.dataset.prod) {
    selectProduct(target.dataset.prod)
  }
})

find('detail').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  const seg = document.activeElement?.closest('.mini-seg')
  if (!seg) return
  const buttons = [...seg.querySelectorAll('button')]
  const idx = buttons.indexOf(document.activeElement)
  if (idx < 0 || buttons.length < 2) return
  event.preventDefault()
  let nextIdx = idx
  if (event.key === 'ArrowRight') nextIdx = (idx + 1) % buttons.length
  else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + buttons.length) % buttons.length
  else if (event.key === 'Home') nextIdx = 0
  else if (event.key === 'End') nextIdx = buttons.length - 1
  buttons[nextIdx].focus()
  buttons[nextIdx].click()
})

find('dashboard').onclick = async () => {
  const account = state.configured && /^[0-9a-f]{32}$/.test(state.config.account) ? state.config.account : ''
  try {
    await host.shell.openExternal('https://dash.cloudflare.com/' + account)
  } catch {
    notice('Orca 未能打开 Cloudflare Dashboard。', 'stale')
    render()
  }
}

const githubButton = find('github-repository')
const repositoryAddress = find('github-repository-address')
const githubLabel = GITHUB_REPOSITORY.published ? '打开 GitHub 仓库' : 'GitHub 仓库待发布'
githubButton.title = `${githubLabel} · ${GITHUB_REPOSITORY.url}`
githubButton.setAttribute('aria-label', githubButton.title)
find('github-repository-url').textContent = GITHUB_REPOSITORY.url
find('github-repository-status').textContent = GITHUB_REPOSITORY.published ? '仓库地址' : '仓库待发布 · 预定地址'
repositoryAddress.hidden = !GITHUB_REPOSITORY.published
if (!GITHUB_REPOSITORY.published) {
  githubButton.setAttribute('aria-controls', repositoryAddress.id)
  githubButton.setAttribute('aria-expanded', 'false')
}
githubButton.onclick = async () => {
  if (!GITHUB_REPOSITORY.published) {
    repositoryAddress.hidden = !repositoryAddress.hidden
    githubButton.setAttribute('aria-expanded', String(!repositoryAddress.hidden))
    return
  }
  try {
    await host.shell.openExternal(GITHUB_REPOSITORY.url)
  } catch {
    notice('Orca 未能打开 GitHub 仓库。', 'stale')
    render()
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(timer)
    clearTimeout(loginTimer)
    closeSelectMenu(false)
  } else if (state.configured) {
    if (state.needsLogin) void pollLogin()
    else void load({ fromVisibility: true })
  } else {
    void pollLogin()
  }
})

window.addEventListener('pagehide', () => {
  clearTimeout(timer)
  clearTimeout(loginTimer)
  closeSelectMenu(false)
  state.inFlight?.abort()
  state.historyInFlight?.abort()
})

host?.plugin?.on?.('quota.connectionChanged', () => {
  if (state.saving) return
  resetRun()
  state.configured = false
  state.loading = true
  state.thresholdsOpen = false
  notice(null)
  render()
  void load()
})

/* Browser OAuth & multi-account login flow */
const loginInProgress = () => ['waiting', 'loading', 'choose'].includes(state.login.phase)

function renderLogin() {
  const { phase, accounts } = state.login
  find('login').hidden = state.loading || (state.configured && !state.needsLogin)
  find('login').setAttribute('aria-busy', String(state.loading || state.loginBusy || phase === 'loading'))
  find('login-hint').textContent = state.loading ? '正在读取连接状态…' :
    phase === 'waiting' ? '在 Cloudflare 授权页面完成登录，再返回 Orca。' :
      phase === 'loading' ? '正在读取已授权账户…' :
        phase === 'choose' ? '浏览器授权已完成。' : '在浏览器授权后，侧栏会自动刷新账户用量。'
  const loginButton = find('login-button')
  loginButton.hidden = phase === 'choose'
  loginButton.disabled = state.loading || state.loginBusy || phase === 'loading' ||
    state.protectedAtRest === false || !host?.plugin || !host?.shell
  find('login-button-label').textContent = phase === 'waiting' ? '打开 Cloudflare 授权页面' : '通过 Cloudflare 登录'
  find('login-account').hidden = phase !== 'choose'

  const mount = find('authorized-account-mount')
  if (phase === 'choose' && Array.isArray(accounts) && accounts.length) {
    if (!accounts.some((item) => item.id === state.selectedAccount)) {
      state.selectedAccount = accounts[0].id
    }
    const selectBtn = createSelect({
      key: 'authorized-account',
      id: 'authorized-account',
      className: 'ui-select-block',
      ariaLabelledBy: 'authorized-account-label',
      value: state.selectedAccount,
      options: accounts.map(({ id, name }) => ({ value: id, label: name })),
      disabled: state.loginBusy,
      align: 'left',
      onSelect: (nextVal) => {
        state.selectedAccount = nextVal
        render()
      },
    })
    preserveFocus([mount], () => {
      mount.replaceChildren(selectBtn)
    })
  } else {
    state.selectedAccount = ''
    if (mount.childNodes.length) mount.replaceChildren()
  }
  find('select-account').disabled = state.loginBusy || !state.selectedAccount
  find('cancel-login').hidden = !loginInProgress()
  find('cancel-login').disabled = state.loginBusy
}

function planLoginPoll() {
  clearTimeout(loginTimer)
  if ((!state.configured || state.needsLogin) && loginInProgress() && !document.hidden) {
    loginTimer = setTimeout(() => { void pollLogin() }, 1200)
  }
}

async function acceptLogin(update) {
  if (update.phase) state.login = update
  if (update.code && update.code !== 'loginCancelled') {
    notice(fault[update.code] || fault.localFailure, 'stale')
  }
  if (update.phase === 'connected') await load({ afterLogin: true })
  else render()
  planLoginPoll()
}

async function pollLogin() {
  if (!host?.plugin || state.loginBusy || !loginInProgress()) return
  const sequence = loginSequence
  try {
    const update = await bridge('quota.login.status')
    if (sequence === loginSequence && (!state.configured || state.needsLogin)) await acceptLogin(update)
  } catch {
    if (sequence !== loginSequence) return
    notice(fault.localFailure, 'stale')
    render()
    planLoginPoll()
  }
}

async function openLoginPage(address) {
  try {
    const url = new URL(address)
    if (url.origin !== 'https://mcp.cloudflare.com' || url.pathname !== '/authorize') throw new Error()
    const result = await host.shell.openExternal(url.href)
    if (!result.opened) throw new Error()
  } catch {
    notice('浏览器尚未打开。请再点一次「打开 Cloudflare 授权页面」。', 'stale')
  }
  render()
}

async function loginAction(name, payload) {
  if (!host?.plugin || state.loginBusy) return
  state.loginBusy = true
  loginSequence++
  notice(null)
  render()
  try {
    const update = await bridge(name, payload)
    await acceptLogin(update)
    if (name === 'quota.login.start' && update.phase === 'waiting') await openLoginPage(update.url)
  } catch {
    notice(fault.localFailure, 'stale')
  } finally {
    state.loginBusy = false
    render()
    planLoginPoll()
  }
}

find('login-button').onclick = () => {
  if (state.login.phase === 'waiting') {
    notice(null)
    void openLoginPage(state.login.url)
  } else {
    void loginAction('quota.login.start')
  }
}
find('cancel-login').onclick = () => { void loginAction('quota.login.cancel') }
find('select-account').onclick = () => {
  void loginAction('quota.login.choose', { id: state.login.id, account: state.selectedAccount })
}

async function load({ fromVisibility = false, afterLogin = false } = {}) {
  const sequence = ++loadSequence
  let revision = state.revision
  const current = () => sequence === loadSequence && state.revision === revision && !state.saving
  try {
    if (!host?.plugin) throw new Error()
    const info = await bridge('quota.state', { view: 'free' })
    if (!current()) return
    if (!info.config) throw new Error()
    if (afterLogin || state.config.account !== info.config.account || state.configured !== Boolean(info.configured)) {
      resetRun()
      revision = state.revision
    }
    applyConnection(info)
    if (state.configured) {
      const { daily } = windows(state.config, Date.now())
      if (info.snapshot) {
        const incomingPrior = info.snapshot.priorWindow === true
        const currentPrior = state.snapshot?.priorWindow === true
        const shouldApply = !state.snapshot ||
          (!incomingPrior && (currentPrior || state.snapshot.attemptedAt < daily.start || info.snapshot.at > state.snapshot.at)) ||
          (incomingPrior && (currentPrior ? info.snapshot.at > state.snapshot.at : state.snapshot.attemptedAt < daily.start))
        if (shouldApply) state.snapshot = info.snapshot
      } else if (state.snapshot && state.snapshot.attemptedAt < daily.start && !state.snapshot.priorWindow) {
        markStale(state.snapshot)
        state.snapshot.priorWindow = true
        state.snapshot.cached = true
        state.snapshot.priorWindowStart = state.snapshot.periods?.usage?.start ?? (Math.floor(state.snapshot.attemptedAt / DAY_MS) * DAY_MS)
        state.snapshot.priorWindowEnd = state.snapshot.periods?.usage?.end ?? (state.snapshot.priorWindowStart + DAY_MS)
      }
      clearTimeout(loginTimer)
      state.login = { phase: 'idle' }
      if (!fromVisibility) notice(null)
    } else if (state.protectedAtRest === false) {
      notice(fault.keyring, 'stale')
    } else {
      const loginInfo = await bridge('quota.login.status')
      if (!current()) return
      if (loginInfo.phase && loginInfo.phase !== 'connected') state.login = loginInfo
      if (loginInfo.code) notice(fault[loginInfo.code] || fault.localFailure, 'stale')
    }
  } catch {
    if (current()) notice(host?.plugin ? 'Orca Worker 当前不可用。' : '请在 Orca 原生侧栏打开此插件。', 'stale')
  } finally {
    if (current()) {
      state.loading = false
      render()
      if (state.configured && !state.needsLogin) void refresh()
      else planLoginPoll()
    }
  }
}

render()
void load()
