const p2 = (n: number) => String(n).padStart(2, '0')

export function usd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '–'
  if (n < 0) return '-' + usd(-n)
  if (n === 0) return '$0'
  if (n < 0.01) return '<$0.01'
  // The steps sit where the rounded figure changes its width, so $9.999 reads $10.0, not $10.00.
  if (n < 9.995) return '$' + n.toFixed(2)
  if (n < 999.95) return '$' + n.toFixed(1)

  return '$' + (n / 1000).toFixed(1) + 'k'
}

export function tok(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '–'
  if (n < 999.5) return String(Math.max(0, Math.round(n)))
  if (n < 999_500) return (n / 1e3).toFixed(n < 9_950 ? 1 : 0) + 'k'

  return (n / 1e6).toFixed(n < 9_995_000 ? 2 : 1) + 'M'
}

export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${p2(s % 60)}s`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${p2(m % 60)}m`

  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export function shortDur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h${p2(m % 60)}`

  return `${Math.floor(h / 24)}d${h % 24}h`
}

/** How long the cache has been cold: minutes up to 3 hours, then hours, then days from 2 days on. */
export function coldDur(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000))
  if (m < 1) return 'just now'
  if (m < 180) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h`

  return `${Math.floor(h / 24)}d`
}

export function clock(t: number): string {
  const d = new Date(t)

  return `${p2(d.getHours())}:${p2(d.getMinutes())}`
}

export function dayKey(t: number): string {
  const d = new Date(t)

  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
}

export function weekKey(t: number): string {
  const d = new Date(t)
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7))

  return dayKey(monday.getTime())
}

export function monthKey(t: number): string {
  const d = new Date(t)

  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}`
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function dayLabel(t: number): string {
  const d = new Date(t)

  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`
}

export function monthLabel(t: number): string {
  const d = new Date(t)

  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export function pct(n: number | undefined): string {
  return n === undefined || !Number.isFinite(n) ? '–' : `${Math.round(n)}%`
}

export function windowName(kind: string): string {
  if (kind === 'five_hour') return '5-hour limit'
  if (kind === 'seven_day') return 'Weekly limit'
  if (kind === 'spend_limit') return 'Spend limit'

  return kind.replace(/_/g, ' ')
}

export function windowShort(kind: string): string {
  if (kind === 'five_hour') return '5h'
  if (kind === 'seven_day') return '7d'
  if (kind === 'spend_limit') return '$'

  return kind.replace(/_/g, ' ').slice(0, 10)
}

export function windowMs(kind: string): number | undefined {
  if (kind === 'five_hour') return 5 * 3_600_000
  if (kind.startsWith('seven_day')) return 7 * 24 * 3_600_000

  return undefined
}

export function basename(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)

  return parts[parts.length - 1] ?? path
}

export function dirname(path: string): string {
  const flat = path.replace(/\\/g, '/')
  const cut = flat.lastIndexOf('/')

  return cut > 0 ? flat.slice(0, cut) : flat
}

/** How long ago, in one word: "now", "12m ago", "3h ago", "5d ago". */
export function ago(ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (m < 2) return 'now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ago`

  return `${Math.floor(h / 24)}d ago`
}

/** How many days the month `t` falls in has, and which of them `t` is (1 on the first), with the part of today gone. */
export function monthProgress(t: number): { days: number; elapsed: number } {
  const d = new Date(t)
  const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  const start = new Date(d.getFullYear(), d.getMonth(), 1).getTime()

  return { days, elapsed: Math.min(days, Math.max(0, (t - start) / 86_400_000)) }
}

/** A text cut to `max` characters on one line, an ellipsis where it was cut. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()

  return flat.length > max ? flat.slice(0, Math.max(0, max - 1)).trimEnd() + '…' : flat
}

/** A short stable id for a text (two FNV-1a passes): names files and devices, guards nothing. */
export function hash(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x85ebca6b) + a
  }

  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0').slice(0, 4)
}

/** A change against a baseline, as "▲ 35%" or "▼ 12%"; empty when there is no baseline. */
export function change(value: number, base: number): string {
  if (!(base > 0)) return ''
  const delta = (value - base) / base
  if (Math.abs(delta) < 0.03) return '≈ same'

  return `${delta > 0 ? '▲' : '▼'} ${Math.round(Math.abs(delta) * 100)}%`
}

/** The home folder for a leading `~`, slashes forward, no trailing slash. */
export function cleanPath(path: string, home: string): string {
  const flat = path.trim().replace(/\\/g, '/')
  const full = flat === '~' ? home : flat.startsWith('~/') ? `${home}${flat.slice(1)}` : flat

  return full.length > 1 ? full.replace(/\/+$/, '') : full
}

const WEEKDAY_NAMES: Record<string, string> = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Wed: 'Wednesday',
  Thu: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
}

/** A weekday's full name from its three letters. */
export function weekdayName(short: string): string {
  return WEEKDAY_NAMES[short] ?? short
}

/** Noon of the calendar day `days` before the one `t` falls on: steps by date, so a 23-hour day is not skipped. */
export function daysBefore(t: number, days: number): number {
  const d = new Date(t)

  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days, 12).getTime()
}
