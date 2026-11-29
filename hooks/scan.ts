// Reads Claude Code's own transcripts (~/.claude/projects/**/*.jsonl) for the
// usage the API reported on every request, so history covers sessions from
// before this mod was installed. A transcript only grows, so a changed file is
// read from where the last read ended, and one of any size is read in pieces.

import type { Bucket, History, HistoryRow } from '../types'
import { basename, dayKey, dayLabel, daysBefore, dirname, hash, monthKey, monthLabel, weekKey, windowMs } from './fmt'
import { costOf, modelLabel, ratesFor } from './pricing'
import type { Rates } from './pricing'

/** Usage by hour and model: rows of [hour, model, req, in, out, read, write5m, write1h, usd x 1e6]. */
export type Rows = { models: string[]; rows: number[][] }

/** One file's usage, and how far the file has been read. */
export type FileAgg = Rows & {
  size: number
  mtimeMs: number
  sessionId: string
  cwd: string
  last: number
  /** The byte just past the last whole line read. Absent: read the file from its start. */
  at?: number
  /** The latest responses counted, so one written across two reads counts once. */
  ids?: string[]
  /** A hash of the bytes just before `at`: differs when the file was cut back and written anew. */
  end?: string
}

export type ScanCache = {
  v: 2
  files: Record<string, FileAgg>
  /**
   * Transcripts still on disk whose usage was folded into an archive to save
   * room, by hashed path: the bytes of each already counted.
   */
  gone?: Record<string, number>
}

/** Reads `length` bytes of a file from `offset`, as text. */
export type Reader = (offset: number, length: number) => Promise<string>

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The store holds 4 MiB per plugin; the log, the handoffs and the settings need the rest. */
const STORE_LIMIT = 2_400_000
/** One read of a transcript: under the 4 MiB a single `$.fs.read` may answer. */
export const CHUNK = 2 * 1024 * 1024
const KEEP_IDS = 48
/** How many bytes before a file's read mark are hashed to tell a rewritten file from a grown one. */
const PROBE = 256
const ARCHIVE = '@archive:'
const COLUMNS = 9

export const SCAN_KEY = 'scan-v1'

export const isArchive = (path: string): boolean => path.startsWith(ARCHIVE)

// ------------------------------------------------------------ rows

/** Adds rows together by hour and model name, whatever order each side lists its models in. */
export function merger(into: Rows = { models: [], rows: [] }) {
  const index = new Map(into.rows.map(r => [`${r[0]}:${r[1]}`, r]))

  return {
    rows: into,
    add(from: Rows, fromHour = -Infinity): void {
      const map = from.models.map(model => {
        const at = into.models.indexOf(model)

        return at < 0 ? into.models.push(model) - 1 : at
      })
      for (const r of from.rows) {
        const hour = r[0] ?? 0
        if (hour < fromHour) continue
        const mi = map[r[1] ?? 0] ?? 0
        const key = `${hour}:${mi}`
        const row = index.get(key)
        if (row) {
          for (let i = 2; i < COLUMNS; i++) row[i] = (row[i] ?? 0) + (r[i] ?? 0)
        } else {
          const copy = [hour, mi, ...r.slice(2, COLUMNS)]
          into.rows.push(copy)
          index.set(key, copy)
        }
      }
    },
  }
}

/** Every file's usage as one set of rows: what this device used, by hour and model. */
export function foldAll(cache: ScanCache): Rows {
  const all = merger()
  for (const agg of Object.values(cache.files)) all.add(agg)

  return all.rows
}

// ------------------------------------------------------------ one transcript

type Usage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }
  speed?: string
}

type Line = {
  type?: string
  timestamp?: string
  requestId?: string
  sessionId?: string
  cwd?: string
  message?: { id?: string; model?: string; usage?: Usage }
}

type Work = { agg: FileAgg; byKey: Map<string, number[]>; seen: Set<string> }

function begin(was?: FileAgg): Work {
  const agg: FileAgg = was
    ? { ...was, models: [...was.models], rows: was.rows.map(r => [...r]) }
    : { size: 0, mtimeMs: 0, sessionId: '', cwd: '', last: 0, models: [], rows: [] }

  return { agg, byKey: new Map(agg.rows.map(r => [`${r[0]}:${r[1]}`, r])), seen: new Set(was?.ids ?? []) }
}

function foldLine(w: Work, raw: string): void {
  const agg = w.agg
  if (!agg.cwd && raw.includes('"cwd"')) {
    try {
      const line = JSON.parse(raw) as Line
      agg.cwd = line.cwd ?? ''
      agg.sessionId = agg.sessionId || (line.sessionId ?? '')
    } catch {
      // a torn last line while the session writes it
    }
  }
  if (!raw.includes('"usage"') || !raw.includes('"assistant"')) return
  let line: Line
  try {
    line = JSON.parse(raw) as Line
  } catch {
    return
  }
  const message = line.message
  const usage = message?.usage
  const model = message?.model
  if (line.type !== 'assistant' || !usage || !model || model === '<synthetic>') return
  // One response is written as several lines, one per content block.
  if (message.id || line.requestId) {
    const id = hash(`${message.id ?? ''}:${line.requestId ?? ''}`)
    if (w.seen.has(id)) return
    w.seen.add(id)
  }
  const t = Date.parse(line.timestamp ?? '')
  if (!Number.isFinite(t)) return
  agg.sessionId = agg.sessionId || (line.sessionId ?? '')
  agg.last = Math.max(agg.last, t)

  const input = usage.input_tokens ?? 0
  const output = usage.output_tokens ?? 0
  const read = usage.cache_read_input_tokens ?? 0
  const written = usage.cache_creation_input_tokens ?? 0
  const write1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  const write5m = usage.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, written - write1h)
  const cost = costOf(
    {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: written,
      write5m,
      write1h,
      speed: usage.speed,
    },
    model,
  )

  let mi = agg.models.indexOf(model)
  if (mi < 0) mi = agg.models.push(model) - 1
  const hour = Math.floor(t / HOUR)
  const key = `${hour}:${mi}`
  let row = w.byKey.get(key)
  if (!row) {
    row = [hour, mi, 0, 0, 0, 0, 0, 0, 0]
    w.byKey.set(key, row)
  }
  row[2] = (row[2] ?? 0) + 1
  row[3] = (row[3] ?? 0) + input
  row[4] = (row[4] ?? 0) + output
  row[5] = (row[5] ?? 0) + read
  row[6] = (row[6] ?? 0) + write5m
  row[7] = (row[7] ?? 0) + write1h
  row[8] = (row[8] ?? 0) + Math.round(cost * 1e6)
}

function finish(w: Work, size: number, mtimeMs: number, at: number | undefined, end?: string): FileAgg {
  return { ...w.agg, size, mtimeMs, at, end, rows: [...w.byKey.values()], ids: [...w.seen].slice(-KEEP_IDS) }
}

/** A file counted up to byte `at` whose rows are kept elsewhere: read on from there. */
export function countedTo(at: number): FileAgg {
  return { size: at, mtimeMs: 0, sessionId: '', cwd: '', last: 0, models: [], rows: [], at }
}

async function endOf(read: Reader, at: number): Promise<string> {
  return at > 0 ? hash(await read(Math.max(0, at - PROBE), Math.min(PROBE, at))) : ''
}

/** Folds a whole transcript held as text. */
export function parseTranscript(text: string, size: number, mtimeMs: number): FileAgg {
  const w = begin()
  for (const raw of text.split('\n')) foldLine(w, raw)

  return finish(w, size, mtimeMs, undefined)
}

/**
 * Reads a transcript of any size piece by piece. With `was`, the file's last
 * reading, only what was appended since is read and added to it.
 */
export async function readTranscript(read: Reader, size: number, mtimeMs: number, was?: FileAgg): Promise<FileAgg> {
  let from = was?.at !== undefined && was.at <= size ? was.at : undefined
  // Nothing was appended: there is nothing to read.
  if (was && from === size) return { ...was, size, mtimeMs }
  // A file cut back and written anew no longer ends the old part the same way: read it whole.
  if (was && from !== undefined && was.end !== undefined && (await endOf(read, from)) !== was.end) from = undefined
  const w = begin(from === undefined ? undefined : was)
  let offset = from ?? 0
  let carry = ''
  while (offset < size) {
    const length = Math.min(CHUNK, size - offset)
    const text = await read(offset, length)
    if (text === '') break
    offset += length
    const lines = (carry + text).split('\n')
    carry = lines.pop() ?? ''
    for (const raw of lines) foldLine(w, raw)
  }
  // An unfinished last line is read again next time, from its first byte. A piece
  // that cut a character there leaves that byte count unknown: start over then.
  const at = carry.includes('\uFFFD') ? undefined : Math.max(0, offset - new TextEncoder().encode(carry).length)

  return finish(w, size, mtimeMs, at, at === undefined ? undefined : await endOf(read, at))
}

/** The cache lifetime a transcript's latest write used, if it made one. */
export function latestTtl(agg: Rows): '1h' | '5m' | undefined {
  let at = -1
  let out: '1h' | '5m' | undefined
  for (const r of agg.rows) {
    const w5 = r[6] ?? 0
    const w1 = r[7] ?? 0
    if (w5 + w1 === 0 || (r[0] ?? 0) < at) continue
    at = r[0] ?? 0
    out = w1 > 0 ? '1h' : '5m'
  }

  return out
}

// ------------------------------------------------------------ the cache of all files

export function asCache(stored: unknown): ScanCache {
  const c = stored as { v?: number; files?: Record<string, FileAgg>; gone?: unknown } | undefined
  // A cache of version 1 holds the same files, read whole: each is read again when it changes.
  if ((c?.v !== 1 && c?.v !== 2) || !c.files) return { v: 2, files: {}, gone: {} }
  const gone = typeof c.gone === 'object' && c.gone !== null && !Array.isArray(c.gone) ? (c.gone as Record<string, number>) : {}

  return { v: 2, files: c.files, gone }
}

/** How many bytes of this transcript an archive already holds, where it was folded to save room. */
export function countedUpTo(cache: ScanCache, path: string): number | undefined {
  return cache.gone?.[hash(path)]
}

/** Folds files into the archive of their working folder, one archive per folder. */
function archiver(cache: ScanCache) {
  const open = new Map<string, ReturnType<typeof merger>>()

  return (agg: FileAgg, path: string): void => {
    const cwd = agg.cwd || dirname(path)
    const key = isArchive(path) ? path : ARCHIVE + cwd
    let into = open.get(key)
    if (!into) {
      const held = cache.files[key] ?? { size: 0, mtimeMs: 0, sessionId: '', cwd, last: 0, models: [], rows: [] }
      cache.files[key] = held
      into = merger(held)
      open.set(key, into)
    }
    into.add(agg)
    const held = cache.files[key]
    if (held) held.last = Math.max(held.last, agg.last)
  }
}

/**
 * Carries over what `old` knew and `next` (the files read from disk now) lacks.
 * Claude Code deletes old transcripts: a file that is gone has its usage folded
 * into its folder's archive, so history outlives the files. Where part of the
 * folder could not be listed, a missing file is kept as it was instead.
 * `onDisk` names every transcript found, read or not.
 */
export function carryOver(old: ScanCache, next: ScanCache, isWalkWhole: boolean, onDisk: ReadonlySet<string>): void {
  const archive = archiver(next)
  // Archives first, so a file archived below adds to what its folder already holds.
  for (const [path, agg] of Object.entries(old.files)) {
    if (isArchive(path)) archive(agg, path)
  }
  for (const [path, agg] of Object.entries(old.files)) {
    if (isArchive(path) || path in next.files) continue
    if (isWalkWhole) archive(agg, path)
    else next.files[path] = agg
  }
  // A file folded to save room is remembered while it stays on disk and has not been read again.
  const here = new Set([...onDisk].map(hash))
  const read = new Set(Object.keys(next.files).map(hash))
  const gone: Record<string, number> = {}
  for (const [key, at] of Object.entries(old.gone ?? {})) {
    if (!read.has(key) && (!isWalkWhole || here.has(key))) gone[key] = at
  }
  next.gone = gone
}

/**
 * Makes the cache fit the store. A settled file first drops what only a growing
 * one needs; then the oldest settled files are folded into their folders'
 * archives (their usage stays, their own rows go); then the oldest hours go.
 */
export function fitCache(cache: ScanCache, now: number): ScanCache {
  const settledBefore = now - 2 * DAY
  // Only a file still being written can have a response split across two reads.
  for (const agg of Object.values(cache.files)) {
    if (agg.ids && agg.mtimeMs < settledBefore) delete agg.ids
  }
  const sizeOf = (value: unknown) => JSON.stringify(value).length
  let total = sizeOf(cache)
  if (total > STORE_LIMIT) {
    const archive = archiver(cache)
    const gone = cache.gone ?? {}
    cache.gone = gone
    const oldestFirst = Object.entries(cache.files)
      .filter(([path, agg]) => !isArchive(path) && agg.mtimeMs < settledBefore)
      .sort(([, a], [, b]) => a.mtimeMs - b.mtimeMs)
    for (const [path, agg] of oldestFirst) {
      // Down to four fifths, so the next scans have room before this runs again.
      if (total <= STORE_LIMIT * 0.8) break
      total -= sizeOf(agg) + path.length
      archive(agg, path)
      gone[hash(path)] = agg.at ?? agg.size
      delete cache.files[path]
    }
  }
  let keepDays = 400
  while (sizeOf(cache) > STORE_LIMIT && keepDays > 14) {
    const cutoff = Math.floor((now - keepDays * DAY) / HOUR)
    for (const agg of Object.values(cache.files)) {
      agg.rows = agg.rows.filter(r => (r[0] ?? 0) >= cutoff)
    }
    keepDays = Math.floor(keepDays / 2)
  }

  return cache
}

// ------------------------------------------------------------ the views

export const emptyBucket = (): Bucket => ({
  req: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  write5m: 0,
  write1h: 0,
  usd: 0,
  saved: 0,
})

export function addRow(b: Bucket, r: number[], rates: Rates): void {
  b.req += r[2] ?? 0
  b.input += r[3] ?? 0
  b.output += r[4] ?? 0
  b.cacheRead += r[5] ?? 0
  b.write5m += r[6] ?? 0
  b.write1h += r[7] ?? 0
  b.usd += (r[8] ?? 0) / 1e6
  b.saved += ((r[5] ?? 0) * (rates.input - rates.read)) / 1e6
}

export function addBucket(into: Bucket, b: Bucket): void {
  into.req += b.req
  into.input += b.input
  into.output += b.output
  into.cacheRead += b.cacheRead
  into.write5m += b.write5m
  into.write1h += b.write1h
  into.usd += b.usd
  into.saved += b.saved
}

export type Windows = readonly { kind: string; resetsAt?: string }[]

/** When each rate-limit window began: from its reset time where the API gave one, else rolling. */
export function windowStarts(windows: Windows, now: number): Record<string, number> {
  const starts: Record<string, number> = {}
  for (const w of windows) {
    const length = windowMs(w.kind)
    if (length === undefined) continue
    const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN
    starts[w.kind] = Number.isFinite(resets) ? resets - length : now - length
  }

  return starts
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

/** Folds the per-file rows into the views the stats pane draws. */
export function summarize(cache: ScanCache, now: number, windows: Windows, read: number): History {
  const row = (key: string, label: string): HistoryRow => ({ ...emptyBucket(), key, label })
  const days = new Map<string, HistoryRow>()
  const weeks = new Map<string, HistoryRow>()
  const months = new Map<string, HistoryRow>()
  const models = new Map<string, HistoryRow>()
  const projects = new Map<string, HistoryRow>()
  const sessions = new Map<string, HistoryRow>()
  const hours = new Map<string, HistoryRow>()
  const weekdays = WEEKDAYS.map((label, i) => row(String(i), label))
  const dayHours = Array.from({ length: 24 }, (_, h) => row(String(h), `${h}h`))
  const total = emptyBucket()
  const today = emptyBucket()
  const week = emptyBucket()
  const lastWeek = emptyBucket()
  const month = emptyBucket()
  const todayKey = dayKey(now)
  const thisWeek = weekKey(now)
  const weekBefore = weekKey(Date.parse(thisWeek + 'T12:00:00') - 7 * DAY)
  const thisMonth = monthKey(now)
  const recent = now - 30 * DAY
  let w5 = 0
  let w1 = 0

  const starts = windowStarts(windows, now)
  const windowBuckets: Record<string, Bucket> = {}
  for (const kind of Object.keys(starts)) windowBuckets[kind] = emptyBucket()

  // Seed the last 14 days, 8 weeks and 6 months so empty ones still show.
  for (let i = 0; i < 14; i++) {
    const t = daysBefore(now, i)
    days.set(dayKey(t), row(dayKey(t), dayLabel(t)))
  }
  for (let i = 0; i < 8; i++) {
    const k = weekKey(Date.parse(thisWeek + 'T12:00:00') - i * 7 * DAY)
    weeks.set(k, row(k, `Week of ${dayLabel(Date.parse(k + 'T12:00:00'))}`))
  }
  for (let i = 0; i < 6; i++) {
    const d = new Date(now)
    const t = new Date(d.getFullYear(), d.getMonth() - i, 15).getTime()
    months.set(monthKey(t), row(monthKey(t), monthLabel(t)))
  }
  for (let i = 0; i < 24; i++) {
    const h = Math.floor(now / HOUR) - i
    hours.set(String(h), row(String(h), String(new Date(h * HOUR).getHours())))
  }

  // The cache lifetime the main chat uses now: its latest hour with a cache write.
  // Subagents write 5m caches even on a 1h plan, so they are left out.
  let ttlAt = -1
  let ttlRecent: '1h' | '5m' | undefined
  for (const [path, agg] of Object.entries(cache.files)) {
    if (/[\/]subagents[\/]/.test(path) || isArchive(path)) continue
    for (const r of agg.rows) {
      const w5r = r[6] ?? 0
      const w1r = r[7] ?? 0
      if (w5r + w1r === 0 || (r[0] ?? 0) < ttlAt) continue
      ttlAt = r[0] ?? 0
      ttlRecent = w1r > 0 ? '1h' : '5m'
    }
  }

  for (const [path, agg] of Object.entries(cache.files)) {
    const project = agg.cwd ? basename(agg.cwd) : basename(path.replace(/\/[^/]*$/, ''))
    const rates = agg.models.map(m => ratesFor(m).rates)
    const fallback = ratesFor('').rates
    for (const r of agg.rows) {
      const hour = r[0] ?? 0
      const t = hour * HOUR + HOUR / 2
      const model = agg.models[r[1] ?? 0] ?? 'unknown'
      const rate = rates[r[1] ?? 0] ?? fallback
      const add = (b: Bucket | undefined) => {
        if (b) addRow(b, r, rate)
      }
      add(total)
      const dk = dayKey(t)
      const wk = weekKey(t)
      add(days.get(dk))
      add(weeks.get(wk))
      add(months.get(monthKey(t)))
      add(hours.get(String(hour)))
      if (dk === todayKey) add(today)
      if (wk === thisWeek) add(week)
      if (wk === weekBefore) add(lastWeek)
      if (monthKey(t) === thisMonth) add(month)
      for (const [kind, start] of Object.entries(starts)) {
        if ((hour + 1) * HOUR > start) add(windowBuckets[kind])
      }
      if (t < recent) continue
      const at = new Date(t)
      add(weekdays[(at.getDay() + 6) % 7])
      add(dayHours[at.getHours()])
      const label = modelLabel(model)
      const m = models.get(label) ?? row(label, label)
      add(m)
      models.set(label, m)
      const p = projects.get(project) ?? row(project, project)
      add(p)
      projects.set(project, p)
      if (isArchive(path)) continue
      const sk = agg.sessionId || path
      const s = sessions.get(sk) ?? { ...row(sk, `${project} · ${sk.slice(0, 8)}`), last: agg.last }
      add(s)
      sessions.set(sk, s)
      if (t > now - 7 * DAY) {
        w5 += r[6] ?? 0
        w1 += r[7] ?? 0
      }
    }
  }

  const byKeyDesc = (a: HistoryRow, b: HistoryRow) => (a.key < b.key ? 1 : -1)
  const byUsd = (a: HistoryRow, b: HistoryRow) => b.usd - a.usd

  return {
    scannedAt: now,
    files: Object.keys(cache.files).filter(path => !isArchive(path)).length,
    readFiles: read,
    days: [...days.values()].sort(byKeyDesc),
    weeks: [...weeks.values()].sort(byKeyDesc),
    months: [...months.values()].sort(byKeyDesc),
    models: [...models.values()].sort(byUsd),
    projects: [...projects.values()].sort(byUsd).slice(0, 12),
    sessions: [...sessions.values()].sort(byUsd).slice(0, 12),
    hours: [...hours.values()].sort((a, b) => Number(a.key) - Number(b.key)),
    weekdays,
    dayHours,
    today,
    week,
    lastWeek,
    month,
    total,
    windows: windowBuckets,
    ttl1hShare: w5 + w1 > 0 ? w1 / (w5 + w1) : 0,
    ttlRecent,
  }
}
