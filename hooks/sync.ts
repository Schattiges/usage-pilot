// Cross-device tracking. Every device publishes one small file of its own
// usage (token counts, costs, model ids, the device's name: no prompts, paths
// or project names) to a place all of them reach: a folder a cloud drive
// keeps in sync, or a private GitHub gist. Each device writes only its own
// file and reads the others, so nothing is ever merged or overwritten twice.

import type { EngineInterface } from 'claude-code'

import type { Bucket, DeviceDoc, DeviceInfo, DeviceRow, Devices, SyncPart } from '../types'
import { dayKey, daysBefore, hash, usd } from './fmt'
import { ratesFor } from './pricing'
import { addBucket, addRow, emptyBucket, merger, windowStarts } from './scan'
import type { FileAgg, Rows, ScanCache, Windows } from './scan'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** A gist file over 1 MB comes back cut, and every device's file is read in one answer: each stays small. */
const PART_LIMIT = 300_000
/** The most a whole device file holds, the folded rows of a shared one included. */
const DOC_LIMIT = 700_000
/** A cloud session that has not published for this long is over: its finished hours are folded. */
const QUIET = 2 * DAY
/** After this long without a word, the hour a session last published in is taken as finished too. */
const SETTLED = 30 * DAY
const PREFIX = 'usage-pilot-'
const MARKER = 'usage-pilot-sync.md'
const API = 'https://api.github.com'

export const GIST_NOTE = `# Usage Pilot device sync

The Usage Pilot plugin for Claude Code keeps one file per device here, so each
of your devices can show what the others used. The files hold token counts,
costs, model ids and device names: no prompts, paths or project names.

Do not edit the files by hand. Deleting this gist stops the sync; the devices
make a new one at their next session.
`

export type Target = { kind: 'folder'; folder: string } | { kind: 'gist'; token: string } | { kind: 'off' }

/** What a session remembers of the gist between syncs. */
export type GistState = {
  id?: string
  etag?: string
  docs: DeviceDoc[]
  unread?: string[]
  /** How often to look again for an older gist, after this session made one: another device may have made its own at the same moment. */
  recheck?: number
}

/** The files read from the shared place, and the ids of device files that are there but could not be read. */
export type Pulled = { docs: DeviceDoc[]; unread: string[] }

type Files = Pick<EngineInterface, 'fs'>
type Net = Pick<EngineInterface, 'http'>

// ------------------------------------------------------------ this device

/** A device file that several writers share, a part each: cloud sessions, and Cowork's machines. */
export const isSharedKind = (kind: string): boolean => kind !== 'device'

export function osLabel(platform: string | undefined, isCloud: boolean, isCowork = false): string {
  if (isCloud) return 'Cloud'
  if (isCowork) return 'Cowork'
  if (platform === 'windows') return 'Windows'
  if (platform === 'macos') return 'macOS'
  if (platform === 'wsl') return 'WSL'
  if (platform === 'linux') return 'Linux'

  return 'Unknown'
}

/** A device's name as plain words: nothing a table or Markdown reads as markup, 40 characters at most. */
export function plainName(name: string): string {
  return name
    .replace(/[\u0000-\u001f|`*_~<>[\]()\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 40)
    .trim()
}

function defaultName(os: string): string {
  if (os === 'Cloud') return 'Cloud sessions'
  if (os === 'Cowork') return 'Cowork'
  if (os === 'Windows') return 'Windows PC'
  if (os === 'macOS') return 'Mac'
  if (os === 'Linux' || os === 'WSL') return `${os} PC`

  return 'This device'
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6))

  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
}

type Stored = { id?: string; name?: string; nameFor?: string; writer?: string }

/**
 * The person's home folder on the computer Cowork runs on, where the folders
 * it was given say so: `C:\Users\ann\Documents` and `/Users/ann/work` both
 * name one. Lower-cased, with forward slashes; empty where none is named.
 */
export function hostHome(paths: string): string {
  const found = /(?:[A-Za-z]:)?[\\/]+(?:Users|home)[\\/]+[^\\/"',;:\]\s]+/.exec(paths)

  return found ? found[0].replace(/\\+/g, '/').replace(/\/+/g, '/').toLowerCase() : ''
}

/**
 * Names this device. Its id comes from what the machine calls itself (its
 * machine id on Linux, else its name) and the home folder, so a reinstall keeps
 * it; where the machine says neither, an id is drawn once and kept.
 *
 * Cloud sessions run on machines that last one session, so they all share one
 * device, each writing its own part of the file: a part is named after the
 * session, so a session that continues on a new machine keeps its part.
 *
 * Cowork runs in a machine of its own inside the computer, which says nothing
 * of that computer: every Cowork machine would look like the same Linux PC, or
 * like a new one each time. So Cowork is a device of its own beside the
 * computer's, told apart per computer by the home folder of the folders it
 * was given, and shared like the cloud's. Its part is named after this
 * plugin's store, since the usage it publishes is what that store has kept:
 * a store that lasts keeps one part, a new store starts a new one.
 */
export async function identify(
  $: Pick<EngineInterface, 'env' | 'fs' | 'session' | 'store'>,
  optionName: string,
): Promise<{ me: DeviceInfo; writer: string }> {
  const stored = ((await $.store.get('device')) ?? {}) as Stored
  const isCloud = (await $.env.get('CLAUDE_CODE_REMOTE')) === 'true'
  const isCowork =
    !isCloud &&
    ((await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'local-agent' ||
      /^(1|true|yes|on)$/i.test((await $.env.get('CLAUDE_CODE_USE_COWORK_PLUGINS')) ?? ''))
  const info = await $.session.info().catch(() => undefined)
  const os = osLabel(info?.platform, isCloud, isCowork)
  const host = ((await $.env.get('COMPUTERNAME')) ?? (await $.env.get('HOSTNAME')) ?? '').trim()
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  let id = isCloud ? 'cloud' : stored.id
  if (isCowork) {
    const on = hostHome((await $.env.get('CLAUDE_CODE_WORKSPACE_HOST_PATHS')) ?? '')
    id = on ? `cowork-${hash(on)}` : 'cowork'
  }
  if (!id) {
    // Two machines may share a name and a user; a Linux machine id is its own.
    const machine = os === 'Linux' || os === 'WSL' ? (await $.fs.read('/etc/machine-id').catch(() => '')).trim() : ''
    id = machine || host ? hash(`${machine || host}|${home}|${os}`) : randomId()
  }
  const session = (await $.env.get('CLAUDE_CODE_REMOTE_SESSION_ID')) ?? (await $.env.get('CLAUDE_CODE_SESSION_ID')) ?? ''
  const writer = isCowork
    ? (stored.writer ?? `w-${randomId()}`)
    : !isCloud
      ? id
      : session
        ? `s-${hash(session)}`
        : (stored.writer ?? `s-${randomId()}`)
  // A name given with /devices name stands until the setting itself changes.
  const picked = stored.name && stored.nameFor === optionName ? stored.name : optionName.trim()
  // A Cowork machine's own name says nothing of the computer it runs on.
  const name = plainName(picked) || plainName(isCloud || isCowork ? '' : host) || defaultName(os)
  if (stored.id !== id || stored.writer !== writer) await $.store.set('device', { ...stored, id, writer })

  return { me: { id, name, kind: isCloud ? 'cloud' : isCowork ? 'cowork' : 'device', os }, writer }
}

export async function rename($: Pick<EngineInterface, 'store'>, name: string, optionName: string): Promise<void> {
  const stored = ((await $.store.get('device')) ?? {}) as Stored
  await $.store.set('device', { ...stored, name: plainName(name), nameFor: optionName })
}

// ------------------------------------------------------------ a device's file

/** The newest of `rows` that fit `limit` characters of JSON, and none older than 400 days. */
function newestWithin(rows: readonly number[][], limit: number, now: number): number[][] {
  const cutoff = Math.floor((now - 400 * DAY) / HOUR)
  const newestFirst = rows.filter(r => (r[0] ?? 0) >= cutoff).sort((a, b) => (b[0] ?? 0) - (a[0] ?? 0))
  let size = 2
  let keep = 0
  for (const r of newestFirst) {
    size += JSON.stringify(r).length + 1
    if (size > limit) break
    keep += 1
  }

  return newestFirst.slice(0, keep)
}

/** A device's rows, cut to what one file holds: the last 400 days, the oldest dropped first. */
export function fitPart(local: Rows, now: number): SyncPart {
  return { at: now, models: local.models, rows: newestWithin(local.rows, PART_LIMIT, now) }
}

/** The part a writer publishes: its rows but the hours a shared file has folded away already. */
function ownPart(part: SyncPart, foldedUpTo: number | undefined): SyncPart {
  return foldedUpTo === undefined ? part : { ...part, rows: part.rows.filter(r => (r[0] ?? 0) > foldedUpTo) }
}

/** Tells two readings of a part apart without comparing every row. */
export function signature(part: Rows): string {
  let req = 0
  let out = 0
  let micros = 0
  for (const r of part.rows) {
    req += r[2] ?? 0
    out += r[4] ?? 0
    micros += r[8] ?? 0
  }

  return `${part.rows.length}:${req}:${out}:${micros}`
}

/** Everything a device file holds, as one set of rows. */
export function docRows(doc: DeviceDoc): Rows {
  const all = merger()
  if (doc.base) all.add(doc.base)
  for (const part of Object.values(doc.parts)) all.add(part)

  return all.rows
}

/**
 * The file this writer publishes next: `prev` with its own part replaced. Other
 * writers of the same file (cloud sessions share one) that have gone quiet are
 * folded into `base`, and `folded` remembers up to which hour, so a writer that
 * comes back adds only what is newer.
 *
 * An hour that had ended when a part was last published cannot change, so it
 * is folded after two quiet days. The hour the part was published in may have
 * grown since: it stays a part of its own until the writer is long gone.
 */
export function nextDoc(
  prev: DeviceDoc | undefined,
  me: DeviceInfo,
  writer: string,
  part: SyncPart,
  now: number,
  app: string,
): DeviceDoc {
  const parts: Record<string, SyncPart> = { ...(prev?.parts ?? {}) }
  const folded: Record<string, number> = { ...(prev?.folded ?? {}) }
  parts[writer] = ownPart(part, folded[writer])

  const base = merger(prev?.base ? { models: [...prev.base.models], rows: prev.base.rows.map(r => [...r]) } : undefined)
  for (const [other, theirs] of Object.entries(parts)) {
    const quiet = now - theirs.at
    if (other === writer || quiet < QUIET) continue
    const finishedBefore = quiet >= SETTLED ? Infinity : Math.floor(theirs.at / HOUR)
    const done = theirs.rows.filter(r => (r[0] ?? 0) < finishedBefore)
    if (done.length === 0) continue
    base.add({ models: theirs.models, rows: done })
    folded[other] = done.reduce((max, r) => Math.max(max, r[0] ?? 0), folded[other] ?? 0)
    const open = theirs.rows.filter(r => (r[0] ?? 0) >= finishedBefore)
    if (open.length) parts[other] = { ...theirs, rows: open }
    else delete parts[other]
  }
  // A writer whose rows are older than any file keeps cannot come back with them.
  const oldest = Math.floor((now - 400 * DAY) / HOUR)
  for (const [other, hour] of Object.entries(folded)) {
    if (hour < oldest && other !== writer) delete folded[other]
  }
  const room = Math.max(0, DOC_LIMIT - JSON.stringify(parts).length)
  const kept = newestWithin(base.rows.rows, room, now)

  return {
    v: 1,
    ...me,
    app,
    at: now,
    parts,
    ...(kept.length ? { base: { models: base.rows.models, rows: kept } } : {}),
    ...(Object.keys(folded).length ? { folded } : {}),
  }
}

/** Reads a device file, or nothing where the text is not one. */
export function asDoc(text: string): DeviceDoc | undefined {
  let doc: Partial<DeviceDoc>
  try {
    doc = JSON.parse(text) as Partial<DeviceDoc>
  } catch {
    return undefined
  }
  if (doc?.v !== 1 || typeof doc.id !== 'string' || !doc.id || typeof doc.parts !== 'object' || !doc.parts) return undefined
  // The file comes from outside this session: keep only what has the shape of usage.
  const asRows = (x: unknown): Rows | undefined => {
    const r = x as Partial<Rows> | null
    if (typeof r !== 'object' || r === null || !Array.isArray(r.models) || !Array.isArray(r.rows)) return undefined

    return {
      models: r.models.map(m => String(m).slice(0, 80)),
      rows: r.rows.filter(row => Array.isArray(row) && row.length >= 9 && row.every(n => typeof n === 'number' && Number.isFinite(n))),
    }
  }
  const parts: Record<string, SyncPart> = {}
  for (const [writer, part] of Object.entries(doc.parts)) {
    const rows = asRows(part)
    if (rows) parts[writer] = { at: Number((part as SyncPart).at) || 0, ...rows }
  }
  const base = asRows(doc.base)
  const folded: Record<string, number> = {}
  for (const [writer, hour] of Object.entries(doc.folded ?? {})) {
    if (typeof hour === 'number' && Number.isFinite(hour)) folded[writer] = hour
  }

  return {
    v: 1,
    id: doc.id.slice(0, 40),
    name: plainName(typeof doc.name === 'string' ? doc.name : '') || doc.id.slice(0, 40),
    kind: doc.kind === 'cloud' || doc.kind === 'cowork' ? doc.kind : 'device',
    os: plainName(typeof doc.os === 'string' ? doc.os : '').slice(0, 12),
    app: typeof doc.app === 'string' ? doc.app.slice(0, 20) : '',
    at: Number(doc.at) || 0,
    parts,
    ...(base ? { base } : {}),
    ...(Object.keys(folded).length ? { folded } : {}),
    ...(doc.gone === true ? { gone: true } : {}),
  }
}

/** A device removed with /devices forget: its file stays, empty, so no other device brings it back. */
export function tombstone(doc: DeviceDoc, now: number): DeviceDoc {
  return { v: 1, id: doc.id, name: doc.name, kind: doc.kind, os: doc.os, app: doc.app, at: now, parts: {}, gone: true }
}

// ------------------------------------------------------------ a folder

const fileOf = (id: string) => `${PREFIX}${id}.json`

/** The device a file in the shared place belongs to, by its name. */
const idOf = (name: string) => name.slice(PREFIX.length, -'.json'.length)

export async function pullFolder($: Files, folder: string): Promise<Pulled> {
  let entries
  try {
    entries = await $.fs.list(folder)
  } catch {
    // Not there yet: the first publish makes it.
    if (!(await $.fs.exists(folder).catch(() => true))) return { docs: [], unread: [] }
    throw new Error(`cannot read the sync folder ${folder}`)
  }
  const byId = new Map<string, DeviceDoc>()
  const unread: string[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.startsWith(PREFIX) || !entry.name.endsWith('.json')) continue
    let doc
    try {
      doc = entry.size > 4_000_000 ? undefined : asDoc(await $.fs.read(`${folder}/${entry.name}`))
    } catch {
      doc = undefined
    }
    if (!doc) {
      unread.push(idOf(entry.name))
      continue
    }
    // A cloud drive's "conflicted copy" of a file loses to the newer one.
    const had = byId.get(doc.id)
    if (!had || doc.at > had.at) byId.set(doc.id, doc)
  }

  return { docs: [...byId.values()], unread: unread.filter(id => !byId.has(id)) }
}

export async function pushFolder($: Files, folder: string, doc: DeviceDoc): Promise<void> {
  await $.fs.write(`${folder}/${fileOf(doc.id)}`, JSON.stringify(doc))
}

// ------------------------------------------------------------ a gist

function explain(status: number): string {
  if (status === 401) return 'GitHub did not accept the token (401): check it, or make a new one'
  if (status === 403 || status === 429) {
    return `GitHub refused the request (${status}): the token needs the Gists permission, or its rate limit is used up`
  }
  if (status === 404) return 'GitHub did not find the gist (404): the token may not reach it'

  return `GitHub answered ${status}`
}

async function github($: Net, token: string, method: string, path: string, body?: unknown, etag?: string) {
  let r
  try {
    r = await $.http.fetch(`${API}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'usage-pilot-plugin',
        ...(etag ? { 'if-none-match': etag } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    throw new Error('GitHub is not reachable from here')
  }

  return r
}

type Gist = { id?: string; created_at?: string; files?: Record<string, { content?: string; truncated?: boolean } | null> }

/** The account's sync gist: the oldest one that holds the marker file, made where there is none. */
async function findGist($: Net, token: string, mayMake = true, onMade?: () => void): Promise<string> {
  let oldest: { id: string; created: string } | undefined
  for (let page = 1; page <= 5; page++) {
    const r = await github($, token, 'GET', `/gists?per_page=100&page=${page}`)
    if (!r.ok) throw new Error(explain(r.status))
    const list = JSON.parse(r.text) as Gist[]
    for (const g of list) {
      const created = g.created_at ?? ''
      if (g.id && g.files && MARKER in g.files && (!oldest || created < oldest.created)) oldest = { id: g.id, created }
    }
    if (list.length < 100) break
  }
  if (oldest) return oldest.id
  if (!mayMake) throw new Error('GitHub lists no sync gist any more')
  const made = await github($, token, 'POST', '/gists', {
    description: 'Usage Pilot device sync',
    public: false,
    files: { [MARKER]: { content: GIST_NOTE } },
  })
  if (!made.ok) throw new Error(explain(made.status))
  const id = (JSON.parse(made.text) as Gist).id
  if (!id) throw new Error('GitHub made no gist')
  onMade?.()

  return id
}

/** The gist to use, found or made; a session that made it looks a few more times for an older one. */
async function gistOf($: Net, token: string, state: GistState, isPull: boolean): Promise<string> {
  if (!state.id) {
    state.id = await findGist($, token, true, () => {
      state.recheck = 4
    })
  } else if (isPull && (state.recheck ?? 0) > 0) {
    state.recheck = (state.recheck ?? 0) - 1
    // Two devices that start at once each make a gist: all of them settle on the older.
    const oldest = await findGist($, token, false).catch(() => state.id)
    if (oldest && oldest !== state.id) {
      state.id = oldest
      state.etag = undefined
      state.docs = []
      state.unread = []
      state.recheck = 0
    }
  }

  return state.id as string
}

export async function pullGist($: Net, token: string, state: GistState): Promise<Pulled> {
  await gistOf($, token, state, true)
  const r = await github($, token, 'GET', `/gists/${state.id}`, undefined, state.etag)
  if (r.status === 304) return { docs: state.docs, unread: state.unread ?? [] }
  if (r.status === 404) {
    // Deleted on GitHub: look it up, or make it, again at the next sync.
    state.id = undefined
    state.etag = undefined
    throw new Error('the sync gist is gone: the next sync makes a new one')
  }
  if (!r.ok) throw new Error(explain(r.status))
  const docs: DeviceDoc[] = []
  const unread: string[] = []
  for (const [name, file] of Object.entries((JSON.parse(r.text) as Gist).files ?? {})) {
    if (!file || !name.startsWith(PREFIX) || !name.endsWith('.json')) continue
    // GitHub cuts a file over 1 MB short: what is left is no file to read.
    const doc = file.truncated ? undefined : asDoc(file.content ?? '')
    if (doc) docs.push(doc)
    else unread.push(idOf(name))
  }
  state.etag = r.headers.etag
  state.docs = docs
  state.unread = unread

  return { docs, unread }
}

export async function pushGist($: Net, token: string, state: GistState, doc: DeviceDoc): Promise<void> {
  await gistOf($, token, state, false)
  const r = await github($, token, 'PATCH', `/gists/${state.id}`, {
    files: { [fileOf(doc.id)]: { content: JSON.stringify(doc) } },
  })
  if (!r.ok) throw new Error(explain(r.status))
  state.etag = undefined
  state.docs = [...state.docs.filter(d => d.id !== doc.id), doc]
}

// ------------------------------------------------------------ one sync

export async function pull($: Files & Net, target: Target, gist: GistState): Promise<Pulled> {
  if (target.kind === 'folder') return pullFolder($, target.folder)
  if (target.kind === 'gist') return pullGist($, target.token, gist)

  return { docs: [], unread: [] }
}

export async function push($: Files & Net, target: Target, gist: GistState, doc: DeviceDoc): Promise<void> {
  if (target.kind === 'folder') await pushFolder($, target.folder, doc)
  if (target.kind === 'gist') await pushGist($, target.token, gist, doc)
}

/**
 * Reads every device's file and publishes this one's where it changed.
 * Resolves the files as they stand afterwards, this device's included.
 */
export async function syncOnce(
  $: Files & Net,
  target: Target,
  gist: GistState,
  me: DeviceInfo,
  writer: string,
  local: Rows,
  now: number,
  app: string,
): Promise<DeviceDoc[]> {
  const { docs: pulled, unread } = await pull($, target, gist)
  const found = pulled.find(d => d.id === me.id)
  // A file other sessions share is not written over while it cannot be read: it holds their usage too.
  if (!found && isSharedKind(me.kind) && unread.includes(me.id)) {
    throw new Error(`the file the ${me.kind === 'cowork' ? 'Cowork' : 'cloud'} sessions share cannot be read (too large or damaged), so it is left as it is`)
  }
  // A device that was forgotten and is used again starts its file anew.
  const mine = found?.gone ? undefined : found
  const own = ownPart(fitPart(local, now), mine?.folded?.[writer])
  const theirs = mine?.parts[writer]
  const isCurrent = mine !== undefined && mine.name === me.name && theirs !== undefined && signature(theirs) === signature(own)
  // A session with nothing to add leaves a shared file alone.
  const hasNothing = isSharedKind(me.kind) && theirs === undefined && own.rows.length === 0
  if (isCurrent || hasNothing) return pulled
  const doc = nextDoc(mine, me, writer, own, now, app)
  await push($, target, gist, doc)

  return [...pulled.filter(d => d.id !== me.id), doc]
}

// ------------------------------------------------------------ the views

export type DeviceUsage = { info: DeviceInfo; seen: number; rows: Rows }

/** The devices to show: every synced file but this device's own, which is read from here, fresh. */
export function devicesOf(docs: readonly DeviceDoc[], me: DeviceInfo, writer: string, local: Rows, now: number): DeviceUsage[] {
  const others = docs
    .filter(d => d.id !== me.id && !d.gone)
    .map(d => ({ info: { id: d.id, name: d.name, kind: d.kind, os: d.os }, seen: d.at, rows: docRows(d) }))
  const mine = docs.find(d => d.id === me.id && !d.gone)
  // Other sessions of a shared (cloud) device: all of its file but this writer's own part.
  const shared = merger()
  if (mine) {
    if (mine.base) shared.add(mine.base)
    for (const [other, part] of Object.entries(mine.parts)) if (other !== writer) shared.add(part)
  }
  shared.add(local, (mine?.folded?.[writer] ?? -1) + 1)

  return [{ info: me, seen: now, rows: shared.rows }, ...others]
}

/** Per device: today, the last 7 and 30 days, all time, and its part of each limit window. */
export function summarizeDevices(
  list: readonly DeviceUsage[],
  thisId: string,
  now: number,
  windows: Windows,
): Pick<Devices, 'rows' | 'all'> {
  const starts = windowStarts(windows, now)
  const perWindow = (): Record<string, Bucket> => Object.fromEntries(Object.keys(starts).map(k => [k, emptyBucket()]))
  const todayKey = dayKey(now)
  const dayAt = new Map<string, number>()
  for (let i = 0; i < 14; i++) dayAt.set(dayKey(daysBefore(now, 13 - i)), i)
  const all = { today: emptyBucket(), week: emptyBucket(), month: emptyBucket(), total: emptyBucket(), windows: perWindow() }
  const names = new Map<string, number>()
  for (const d of list) names.set(d.info.name, (names.get(d.info.name) ?? 0) + 1)

  const rows = list.map(({ info, seen, rows: usage }): DeviceRow => {
    const out: DeviceRow = {
      ...info,
      // Two devices of one name are told apart by their ids.
      name: (names.get(info.name) ?? 0) > 1 ? `${info.name} (${info.id.slice(0, 4)})` : info.name,
      isThis: info.id === thisId,
      last: 0,
      seen,
      today: emptyBucket(),
      week: emptyBucket(),
      month: emptyBucket(),
      total: emptyBucket(),
      windows: perWindow(),
      days: Array.from({ length: 14 }, () => 0),
    }
    const rates = usage.models.map(m => ratesFor(m).rates)
    const fallback = ratesFor('').rates
    for (const r of usage.rows) {
      const hour = r[0] ?? 0
      const t = hour * HOUR + HOUR / 2
      const rate = rates[r[1] ?? 0] ?? fallback
      addRow(out.total, r, rate)
      if (t > now - 30 * DAY) addRow(out.month, r, rate)
      if (t > now - 7 * DAY) addRow(out.week, r, rate)
      const dk = dayKey(t)
      if (dk === todayKey) addRow(out.today, r, rate)
      const at = dayAt.get(dk)
      if (at !== undefined) out.days[at] = (out.days[at] ?? 0) + (r[8] ?? 0) / 1e6
      for (const [kind, start] of Object.entries(starts)) {
        const b = out.windows[kind]
        if (b && (hour + 1) * HOUR > start) addRow(b, r, rate)
      }
      if ((r[2] ?? 0) > 0) out.last = Math.max(out.last, Math.min(now, (hour + 1) * HOUR))
    }
    addBucket(all.today, out.today)
    addBucket(all.week, out.week)
    addBucket(all.month, out.month)
    addBucket(all.total, out.total)
    for (const [kind, b] of Object.entries(out.windows)) {
      const into = all.windows[kind]
      if (into) addBucket(into, b)
    }

    return out
  })

  return { rows: rows.sort((a, b) => b.month.usd - a.month.usd || Number(b.isThis) - Number(a.isThis)), all }
}

/** Every device as a file of its own, so the history views fold all of them like transcripts. */
export function devicesCache(list: readonly DeviceUsage[]): ScanCache {
  const files: Record<string, FileAgg> = {}
  for (const { info, seen, rows } of list) {
    files[`device:${info.id}`] = { size: 0, mtimeMs: 0, sessionId: info.id, cwd: info.name, last: seen, ...rows }
  }

  return { v: 2, files }
}

/** The devices in one line, as /devices answers. */
export function devicesLine(d: Devices | null): string {
  if (!d || d.target === 'off') {
    return d?.status === 'error'
      ? `Device sync failed: ${d.error ?? 'unknown'}.`
      : 'Device sync is off. To see every device here, open the Devices tab (/devices) and paste a GitHub token there, or set a sync folder or the token in the plugin settings.'
  }
  const each = d.rows.map(r => `${r.name}${r.isThis ? ' (this)' : ''} ${usd(r.today.usd)}`).join(' · ')
  const state = d.status === 'error' ? ` Device sync failed: ${d.error ?? 'unknown'}.` : ''

  return `${d.rows.length} device${d.rows.length === 1 ? '' : 's'} today: ${each} · all ${usd(d.all.today.usd)} (30 days ${usd(d.all.month.usd)}).${state}`
}

// ------------------------------------------------------------ export

const cell = (text: string) => (/[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text)

/** Usage per day, device and model as CSV, for a spreadsheet. */
export function exportCsv(list: readonly DeviceUsage[]): string {
  const days = new Map<string, number[]>()
  for (const { info, rows } of list) {
    for (const r of rows.rows) {
      const model = rows.models[r[1] ?? 0] ?? 'unknown'
      const key = `${dayKey((r[0] ?? 0) * HOUR + HOUR / 2)},${cell(info.name)},${cell(info.id)},${cell(model)}`
      const sum = days.get(key) ?? [0, 0, 0, 0, 0, 0, 0]
      for (let i = 0; i < 7; i++) sum[i] = (sum[i] ?? 0) + (r[i + 2] ?? 0)
      days.set(key, sum)
    }
  }
  const lines = [...days.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, s]) => `${key},${s.slice(0, 6).join(',')},${((s[6] ?? 0) / 1e6).toFixed(4)}`)

  return (
    [
      'date,device,device_id,model,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_usd',
      ...lines,
    ].join('\n') + '\n'
  )
}
