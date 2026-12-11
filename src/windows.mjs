export const DAY = 86_400_000
export const ACCOUNT_ID = /^[0-9a-f]{32}$/
export const PLANS = ['unconfirmed', 'free', 'paid']

export function parseDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const time = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : null
}

export function cycle(start, end) {
  const from = parseDay(start)
  const to = parseDay(end)
  if (from === null || to === null || to <= from || to - from > 31 * DAY) return null
  return { start: from, end: to }
}

export function windows(config, now) {
  const start = Math.floor(now / DAY) * DAY
  const daily = { start, end: start + DAY }
  const activeCycle = (from, to) => {
    const period = cycle(from, to)
    return period && period.start <= now && now < period.end ? period : null
  }
  const paid = config.plan === 'paid' ? activeCycle(config.paidFrom, config.paidTo) : null
  const r2 = activeCycle(config.r2From, config.r2To)
  return { daily, paid, r2, usage: config.plan === 'paid' ? paid : daily }
}

export function windowKey(period) {
  return period ? period.start + '/' + period.end : null
}

export function historyWindow(config, product, month, now) {
  const requested = typeof month === 'string' ? parseDay(month + '-01') : null
  if (requested === null || requested >= now) return { code: 'invalidMonth' }

  if (product === 'r2') {
    const billing = cycle(config.r2From, config.r2To)
    if (!billing || billing.start >= now || new Date(billing.start).toISOString().slice(0, 7) !== month) {
      return { code: 'r2CycleUnknown' }
    }
    return { start: billing.start, end: Math.min(billing.end, now), partial: false }
  }

  const next = new Date(requested)
  next.setUTCMonth(next.getUTCMonth() + 1)
  const end = Math.min(next.getTime(), now)
  const today = Math.floor(now / DAY) * DAY
  const oldest = today - (product === 'workers' ? 89 : 30) * DAY
  const start = Math.max(requested, oldest)
  if (end <= start) return { code: 'historyUnavailable' }
  return { start, end, partial: start !== requested }
}
