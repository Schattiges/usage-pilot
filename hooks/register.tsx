import { atom, read, update } from 'claude-code'
import type { PromptSubmitAttachment, Register, RenderSurface, SessionMessage } from 'claude-code'

import type {
  Bloat,
  CacheMiss,
  DeviceDoc,
  DeviceInfo,
  Devices,
  Handoff,
  History,
  LimitWindow,
  Live,
  Preflight,
  Prefs,
  TurnTag,
} from '../types'
import {
  AUTO_LEVELS,
  cacheLine,
  cacheState,
  effortQuestion,
  measureContext,
  HANDOFF_PROMPT,
  KEEPALIVE_PROMPT,
  parseAnalysis,
  PREFLIGHT_SYSTEM,
  usageReport,
  preflightPrompt,
  ttlOf,
} from './brain'
import { basename, cleanPath, coldDur, dayKey, dur, monthKey, pct, shortDur, tok, usd, windowName, windowShort } from './fmt'
import { contextCost, costOf, EFFORTS, ratesFor, withWrites } from './pricing'
import {
  asCache,
  carryOver,
  countedTo,
  countedUpTo,
  fitCache,
  foldAll,
  latestTtl,
  merger,
  parseTranscript,
  readTranscript,
  SCAN_KEY,
  summarize,
} from './scan'
import type { FileAgg, Rows, ScanCache } from './scan'
import { DEFAULT_PREFS, EMPTY_LIVE } from './state'
import {
  devicesCache,
  devicesLine,
  devicesOf,
  exportCsv,
  identify,
  isSharedKind,
  plainName,
  push,
  rename,
  summarizeDevices,
  syncOnce,
  tombstone,
} from './sync'
import type { GistState, Target } from './sync'
import { bandView, handoffView, preflightView, statsView } from './ui'

// Change a shape tag when that value's fields change: a value stored under an
// older tag then reads as the initial instead of meeting new code.
const liveAtom = atom({ plugin: 'usage-pilot', key: 'live' } as const, EMPTY_LIVE, { shape: 'live-1' })
const historyAtom = atom({ plugin: 'usage-pilot', key: 'history' } as const, null as History | null, {
  shape: 'history-2',
})
/** Every synced device folded together: what the period tabs show under "all devices". */
const allHistoryAtom = atom({ plugin: 'usage-pilot', key: 'allHistory' } as const, null as History | null, {
  shape: 'history-2',
})
const devicesAtom = atom({ plugin: 'usage-pilot', key: 'devices' } as const, null as Devices | null, {
  shape: 'devices-1',
})
const preflightAtom = atom({ plugin: 'usage-pilot', key: 'preflight' } as const, null as Preflight | null, {
  shape: 'preflight-2',
})
const handoffAtom = atom({ plugin: 'usage-pilot', key: 'handoff' } as const, null as Handoff | null, {
  shape: 'handoff-2',
})
const prefsAtom = atom({ plugin: 'usage-pilot', key: 'prefs' } as const, DEFAULT_PREFS, { shape: 'prefs-2' })
const tabAtom = atom({ plugin: 'usage-pilot', key: 'tab' } as const, 'now')
const nowAtom = atom({ plugin: 'usage-pilot', key: 'now' } as const, 0)
const scanningAtom = atom({ plugin: 'usage-pilot', key: 'scanning' } as const, '')
const turnCostsAtom = atom({ plugin: 'usage-pilot', key: 'turnCosts' } as const, [] as TurnTag[], {
  shape: 'turns-1',
})
const bloatAtom = atom({ plugin: 'usage-pilot', key: 'bloat' } as const, null as Bloat | null, { shape: 'bloat-1' })

type Level = (typeof EFFORTS)[number]

const STATS = 'usage-pilot-stats'
const PREFLIGHT = 'usage-pilot-preflight'
const HANDOFF = 'usage-pilot-handoff'
// Prompts a person typed: at the terminal, in the desktop app (an SDK host) or by Remote Control.
const PERSON = new Set(['composer', 'sdk', 'bridge'])
const HOUR = 3_600_000
const MINUTE = 60_000
const LEDGER_KEY = 'ledger-v1'
/** Where a token or folder given in the Devices tab or with /devices link is kept on this device. */
const LINK_KEY = 'sync-link'
/** The tool Claude reads the usage with where a person asks in words, as in Cowork. */
const REPORT_TOOL = 'mcp__usage-pilot__usage_report'
/** The version a device file names where the manifest cannot be read. */
const VERSION = '1.2.0'
/** How much of a resumed chat's transcript is read for its last reply: the end of it. */
const TAIL = 256 * 1024
const CONTINUE = 'Continue this work from the handoff a previous chat wrote:\n\n'

const COMMANDS = [
  {
    name: 'tokens',
    description: 'Usage Pilot: limits, cache timer, usage and cost stats, tips (export writes a CSV)',
    argumentHint: '[export]',
    immediate: true,
  },
  {
    name: 'devices',
    description: 'Usage Pilot: what each of your devices used, and syncing them',
    argumentHint: '[sync | link <token or folder> | unlink | name <name> | forget <name>]',
    immediate: true,
  },
  {
    name: 'preflight',
    description: 'Check a prompt before sending it: effort, plan, cost and an improved version',
    argumentHint: '[prompt]',
  },
  {
    name: 'handoff',
    description: 'Write a handoff and continue in a fresh chat to save tokens',
    argumentHint: '[what to focus on]',
  },
  { name: 'handoff-load', description: "Put this project's latest handoff into the prompt" },
  { name: 'cache', description: 'Usage Pilot: is the prompt cache hot, and what a cold start would cost', immediate: true },
  {
    name: 'keepwarm',
    description: 'Keep the prompt cache warm while idle (on/off)',
    argumentHint: '[on|off]',
    immediate: true,
  },
] as const

type UsageRow = {
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  ephemeral_5m_input_tokens?: number
  ephemeral_1h_input_tokens?: number
}

/** The work that outlives one dispatch, built in `session.start` over the session's engine. */
type Actions = {
  later(fn: () => Promise<unknown>): void
  runScan(): Promise<void>
  scheduleScan(): void
  /** What a session does last: where its machine may not outlive it, read and publish once more. */
  finish(): Promise<void>
  ledgerAdd(usage: UsageRow, t: number): void
  saveLedger(): Promise<void>
  measureContext(): Promise<void>
  tick(): Promise<void>
  startPreflight(text: string, files?: readonly PromptSubmitAttachment[]): Promise<void>
  retryPreflight(): Promise<void>
  /** The person's yes to a preflight check or a handoff that waited for it. */
  confirmPreflight(): Promise<void>
  confirmHandoff(): Promise<void>
  refreshUsage(): Promise<void>
  preflightFromComposer(): Promise<void>
  sendPreflight(which: 'mine' | 'improved'): Promise<void>
  editPreflight(which: 'mine' | 'improved'): Promise<void>
  cancelPreflight(): Promise<void>
  startHandoff(focus?: string, isConfirmed?: boolean): Promise<void>
  continueFresh(surface: RenderSurface): Promise<void>
  copyHandoff(surface: RenderSurface): Promise<void>
  insertHandoff(): Promise<void>
  closeHandoff(): Promise<void>
  loadHandoff(): Promise<string>
  setPrefs(change: (p: Prefs) => Prefs): Promise<Prefs>
  openStats(tab?: string): Promise<boolean>
  sync(): Promise<void>
  devices(args: string): Promise<string>
  link(value: string): Promise<string>
  report(): Promise<string>
  exportCsv(): Promise<string>
}

export const register: Register = (on, options) => {
  const opt = {
    cacheTtl: String(options.cacheTtl ?? 'auto'),
    keepWarm: options.keepWarm === true,
    keepWarmMinutes: Math.max(0, Number(options.keepWarmMinutes ?? 60)),
    preflight: String(options.preflight ?? 'prefix'),
    helperModel: String(options.helperModel ?? 'haiku') || 'haiku',
    confirmCalls: options.confirmCalls !== false,
    expensiveTurnUsd: Number(options.expensiveTurnUsd ?? 1),
    dailyBudgetUsd: Number(options.dailyBudgetUsd ?? 0),
    handoffAtPercent: Number(options.handoffAtPercent ?? 60),
    monthlyBudgetUsd: Number(options.monthlyBudgetUsd ?? 0),
    showBand: options.showBand !== false,
    coolingAlert: options.coolingAlert !== false,
    syncFolder: String(options.syncFolder ?? '').trim(),
    syncToken: String(options.syncToken ?? '').trim(),
    deviceName: String(options.deviceName ?? '').trim(),
  }
  const helperModelId = opt.helperModel === 'haiku' ? 'claude-haiku-5-5' : opt.helperModel
  const prefsSnap = JSON.stringify({ k: opt.keepWarm, p: opt.preflight, b: opt.showBand })

  let act: Actions | undefined
  let lastTtlMs = 5 * 60_000
  /** The lifetime this session's own requests wrote with; beats any history. */
  let seenTtl: '1h' | '5m' | undefined
  /** The cache clock already alerted about, so each idle stretch alerts once. */
  let coolingAlertedFor = 0
  let forks = 0
  let isTurnActive = false
  let bypassOnce = false
  let hasSuggestedHandoff = false
  /** The context a compaction left, held until the next request: the engine's own count is the old one till then. */
  let compacted: { tokens: number } | undefined
  let turn = { usd: 0, steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, startedAt: 0 }
  const alerted = new Set<string>()

  function withUsage(
    l: Live,
    context: { tokens?: number; window: number; percent?: number },
    limits: readonly LimitWindow[],
    sessionUsd: number | undefined,
    t: number,
  ): Live {
    // A reading from before a window's reset says nothing of the new window: the engine
    // only learns the new figure with the next request, so until then it is 0%, not the old 95%.
    const rateLimits = limits.map(w => {
      const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN

      return Number.isFinite(resets) && resets <= t
        ? { kind: w.kind, percentUsed: 0 }
        : { kind: w.kind, percentUsed: w.percentUsed, resetsAt: w.resetsAt }
    })
    const samples = [
      ...l.samples.filter(s => rateLimits.some(w => w.kind === s.kind && (w.resetsAt !== undefined || s.resetsAt === undefined))),
      ...rateLimits.map(w => ({ t, kind: w.kind, pct: w.percentUsed, resetsAt: w.resetsAt })),
    ]
      .filter(s => s.t > t - 3 * HOUR)
      .slice(-150)

    const window = context.window || l.contextWindow
    const held = compacted && window > 0 ? { tokens: compacted.tokens, percent: Math.round((compacted.tokens / window) * 100) } : undefined

    return {
      ...l,
      contextTokens: held?.tokens ?? context.tokens ?? l.contextTokens,
      contextWindow: window,
      contextPercent: held?.percent ?? context.percent ?? l.contextPercent,
      rateLimits,
      samples,
      sessionUsd: sessionUsd ?? l.sessionUsd,
    }
  }

  function ttlFrom(
    share: number | undefined,
    recent?: '1h' | '5m',
    source = 'detected',
  ): Pick<Live, 'ttlMs' | 'ttlLabel' | 'ttlSource'> {
    if (opt.cacheTtl === '5m' || opt.cacheTtl === '1h') {
      return { ttlMs: opt.cacheTtl === '1h' ? HOUR : 5 * 60_000, ttlLabel: opt.cacheTtl, ttlSource: 'from settings' }
    }
    if (seenTtl) {
      return { ttlMs: seenTtl === '1h' ? HOUR : 5 * 60_000, ttlLabel: seenTtl, ttlSource: 'seen in this chat' }
    }
    if (recent) {
      return { ttlMs: recent === '1h' ? HOUR : 5 * 60_000, ttlLabel: recent, ttlSource: source }
    }
    if (share !== undefined && share > 0) {
      const is1h = share >= 0.5

      return { ttlMs: is1h ? HOUR : 5 * 60_000, ttlLabel: is1h ? '1h' : '5m', ttlSource: 'detected' }
    }

    return { ttlMs: 5 * 60_000, ttlLabel: '5m', ttlSource: 'assumed' }
  }

  // ============================================================ session

  on('session.start', async ($, e, next) => {
    for (const command of COMMANDS) await $.command.register(command)

    let isPinging = false
    let isScanning = false
    let isScanQueued = false
    let isScanScheduled = false
    let lastScanAt = 0
    let preflightSeq = 0
    let isLedgerDirty = false
    let budgetToastDay = ''
    let budgetToastMonth = ''
    let isSyncing = false
    /** Set once a scan has finished: before that there is nothing true to publish. */
    let hasScanned = false
    let isStoreFull = false
    let lastSyncAt = 0
    let syncedAt = 0
    let syncError = ''
    /** What this device used, by hour and model: what it publishes. */
    let localRows: Rows = { models: [], rows: [] }
    /** Every device's file as last read from the shared place. */
    let docs: DeviceDoc[] = []
    const gist: GistState = { docs: [] }
    const surface = await $.session.surface()
    // This mod's own log of every request it saw: the history where no transcripts exist (Cowork).
    const storedLedger = (await $.store.get(LEDGER_KEY)) as { models?: string[]; rows?: number[][] } | undefined
    let ledger: Rows = { models: storedLedger?.models ?? [], rows: storedLedger?.rows ?? [] }
    /** What this session added to the log since it last saved it. */
    let unsaved: Rows = { models: [], rows: [] }
    const attachments = new Map<number, readonly PromptSubmitAttachment[]>()

    const later = (fn: () => Promise<unknown>) => {
      $.clock.after(1, () => {
        fn().catch((err: unknown) => {
          $.ui.toast(`Usage Pilot: ${err instanceof Error ? err.message : String(err)}`)
        })
      })
    }

    const home = cleanPath((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '', '')
    const claudeDir = async () => {
      const configured = await $.env.get('CLAUDE_CONFIG_DIR')

      return configured ? cleanPath(configured, home) : `${home}/.claude`
    }

    const identity = await identify($, opt.deviceName)
    const me: DeviceInfo = identity.me
    const writer = identity.writer
    const isCowork = me.kind === 'cowork'

    // Where the devices meet: a synced folder where one is set, else a gist of the token's account.
    // The plugin's settings come first; a token or folder given in the Devices tab or with
    // /devices link is kept in this plugin's store, for where there is no settings screen (Cowork).
    let target: Target = { kind: 'off' }
    let where = ''
    let isLinkedHere = false
    const placeTarget = async (): Promise<void> => {
      const link = ((await $.store.get(LINK_KEY)) ?? {}) as { token?: string; folder?: string }
      const named = opt.syncFolder || (opt.syncToken ? '' : String(link.folder ?? ''))
      const token = opt.syncToken || String(link.token ?? '')
      const folder = cleanPath(named, home)
      // A relative folder would land in whatever project the session is in.
      const isFolderPlaced = /^(\/|[A-Za-z]:\/)/.test(folder)
      // Cowork's machine holds none of the computer's folders but the ones it was given:
      // a folder that is not there is not made, since nothing would carry it to the other devices.
      const isReachable = !named || !isFolderPlaced || !isCowork || (await $.fs.exists(folder).catch(() => false))
      syncError = ''
      if (named && isFolderPlaced && isReachable) target = { kind: 'folder', folder }
      else if (token) target = { kind: 'gist', token }
      else {
        target = { kind: 'off' }
        if (named && !isFolderPlaced) syncError = `the sync folder "${named}" must be a full path, or start with ~`
        else if (named) {
          syncError = `the sync folder "${named}" is on your computer, where Cowork cannot reach it: paste a GitHub token in the Devices tab instead (it can stay beside the folder)`
        }
      }
      where = target.kind === 'folder' ? `the folder ${target.folder}` : 'a private GitHub gist'
      isLinkedHere = !opt.syncFolder && !opt.syncToken && target.kind !== 'off'
    }
    await placeTarget()
    // Cowork is asked in words, not in slash commands: there Claude can read the numbers itself.
    if (isCowork) {
      await $.tool
        .register({
          name: 'usage_report',
          description:
            "Usage Pilot: the person's Claude usage as text: rate limits and when they reset, the prompt cache, this chat's cost, today, the week and the month at API list prices, and what each of their devices used. Call it when they ask how much they have used or have left.",
          inputSchema: { type: 'object', properties: {} },
          isReadOnly: true,
        })
        .catch(() => undefined)
    }
    const version = await $.fs
      .read(`${$.plugin.root}/.claude-plugin/plugin.json`)
      .then(text => String((JSON.parse(text) as { version?: string }).version ?? VERSION))
      .catch(() => VERSION)

    type Found = { path: string; size: number; mtimeMs: number }
    /** Lists the transcripts under `dir`; false when a folder in it could not be listed. */
    const listJsonl = async (dir: string, depth: number, out: Found[]): Promise<boolean> => {
      let entries
      try {
        entries = await $.fs.list(dir)
      } catch {
        return false
      }
      let isWhole = true
      for (const entry of entries) {
        const path = `${dir}/${entry.name}`
        if (entry.kind === 'file' && entry.name.endsWith('.jsonl')) {
          out.push({ path, size: entry.size, mtimeMs: entry.mtimeMs })
        } else if (entry.kind === 'dir' && depth > 0 && entry.name !== 'memory') {
          isWhole = (await listJsonl(path, depth - 1, out)) && isWhole
        }
      }

      return isWhole
    }

    // ---------------------------------------------------------- devices

    const checkBudgets = (today: number, month: number, t: number, isEverywhere: boolean) => {
      const across = isEverywhere ? ' across your devices' : ''
      const day = dayKey(t)
      if (opt.dailyBudgetUsd > 0 && today >= opt.dailyBudgetUsd && budgetToastDay !== day) {
        budgetToastDay = day
        $.ui.toast(`Daily budget reached: ${usd(today)} of ${usd(opt.dailyBudgetUsd)} today${across} (API prices).`)
      }
      const thisMonth = monthKey(t)
      if (opt.monthlyBudgetUsd > 0 && month >= opt.monthlyBudgetUsd && budgetToastMonth !== thisMonth) {
        budgetToastMonth = thisMonth
        $.ui.toast(`Monthly budget reached: ${usd(month)} of ${usd(opt.monthlyBudgetUsd)} this month${across} (API prices).`)
      }
    }

    /** Draws the devices from what is known now: this one's fresh rows and the others' last files. */
    const showDevices = async (status?: Devices['status']): Promise<void> => {
      const t = await $.clock.now()
      const l = await read($, liveAtom)
      const list = devicesOf(docs, me, writer, localRows, t)
      const isEverywhere = list.length > 1
      const all = isEverywhere ? { ...summarize(devicesCache(list), t, l.rateLimits, 0), source: 'devices' } : null
      await update($, allHistoryAtom, () => all)
      await update($, devicesAtom, () => ({
        ...summarizeDevices(list, me.id, t, l.rateLimits),
        at: t,
        target: target.kind,
        where,
        status: status ?? (syncError ? 'error' : target.kind === 'off' ? 'off' : isSyncing ? 'syncing' : 'ok'),
        ...(syncError ? { error: syncError } : {}),
        syncedAt,
        isLinkedHere,
        isCowork,
      }))
      const spent = all ?? (await read($, historyAtom))
      if (spent) checkBudgets(spent.today.usd, spent.month.usd, t, isEverywhere)
    }

    const sync = async (): Promise<void> => {
      if (target.kind === 'off' || isSyncing || !hasScanned) return
      isSyncing = true
      lastSyncAt = await $.clock.now()
      try {
        await showDevices('syncing')
        docs = await syncOnce($, target, gist, me, writer, localRows, lastSyncAt, version)
        syncedAt = await $.clock.now()
        syncError = ''
      } catch (err) {
        syncError = err instanceof Error ? err.message : String(err)
      } finally {
        isSyncing = false
        await showDevices()
      }
    }

    const devices = async (args: string): Promise<string> => {
      const [verb = '', ...rest] = args.trim().split(/\s+/)
      const name = rest.join(' ').trim()
      if (verb === 'name') {
        const given = plainName(name)
        if (!given) return `This device is "${me.name}". Give it another with /devices name <name>.`
        await rename($, given, opt.deviceName)
        me.name = given
        await sync()
        await showDevices()

        return `This device is now "${me.name}".`
      }
      if (verb === 'forget') {
        const wanted = name.toLowerCase()
        const doc = docs.find(d => d.id !== me.id && !d.gone && (d.name.toLowerCase() === wanted || d.id === wanted))
        if (!doc) {
          const known = docs.filter(d => d.id !== me.id && !d.gone).map(d => d.name)

          return known.length ? `No other device is named "${name}". There ${known.length === 1 ? 'is' : 'are'}: ${known.join(', ')}.` : 'No other device is synced.'
        }
        const gone = tombstone(doc, await $.clock.now())
        await push($, target, gist, gone)
        docs = docs.map(d => (d.id === doc.id ? gone : d))
        await showDevices()

        return `Forgot "${doc.name}". A device that is still in use comes back at its next sync.`
      }
      if (verb === 'link') return link(name)
      if (verb === 'unlink') {
        await $.store.set(LINK_KEY, {})
        const was = target.kind
        await placeTarget()
        gist.id = undefined
        gist.etag = undefined
        gist.docs = []
        if (target.kind === 'off') docs = []
        await showDevices()

        return target.kind !== 'off'
          ? `Still synced through ${where}: that is set in the plugin settings.`
          : was === 'off'
            ? 'This device was not linked.'
            : 'Unlinked: this device no longer publishes or reads. What it published stays until another device runs /devices forget.'
      }
      if (verb === 'sync') {
        if (target.kind === 'off') return devicesLine(await read($, devicesAtom))
        await sync()
      } else if (verb) {
        return 'Usage: /devices, /devices sync, /devices link <GitHub token or folder>, /devices unlink, /devices name <name>, /devices forget <name>.'
      }
      later(async () => {
        await update($, tabAtom, () => 'devices')
        await $.ui.open({ id: STATS, title: 'Token stats' })
      })

      return devicesLine(await read($, devicesAtom))
    }

    /** Sets where this device meets the others, from the Devices tab's field or /devices link, and syncs at once. */
    const link = async (value: string): Promise<string> => {
      const given = value.trim().replace(/^["']|["']$/g, '')
      if (!given) {
        return 'Give a GitHub token with the Gists permission (the same one on every device), or a folder your cloud drive keeps in sync: /devices link <token or folder>.'
      }
      if (opt.syncFolder || opt.syncToken) {
        return `Device sync is set in the plugin settings (${opt.syncFolder ? 'a folder' : 'a token'}): change it there.`
      }
      const isFolder = /^(~|\/|[A-Za-z]:[\\/])/.test(given)
      if (!isFolder && !/^[A-Za-z0-9_]{20,255}$/.test(given)) {
        return 'That is neither a GitHub token nor a full folder path. A token starts with github_pat_ or ghp_; a folder with /, ~ or a drive letter.'
      }
      await $.store.set(LINK_KEY, isFolder ? { folder: given } : { token: given })
      await placeTarget()
      gist.id = undefined
      gist.etag = undefined
      gist.docs = []
      if (target.kind === 'off') {
        await showDevices()

        return `Not linked: ${syncError}.`
      }
      if (!hasScanned) await runScan()
      await sync()
      if (syncError) return `Saved, but the first sync failed: ${syncError}.`
      const others = docs.filter(d => d.id !== me.id && !d.gone).length

      return (
        `Linked through ${where}. ` +
        (others > 0
          ? `Found ${others} other device${others === 1 ? '' : 's'}.`
          : `No other device there yet: ${isFolder ? 'set the same folder' : 'paste the same token'} on each of them.`)
      )
    }

    /** The usage in words: what a command answers where no pane is drawn, and what Claude reads in Cowork. */
    const report = async (): Promise<string> => {
      const t = await $.clock.now()
      if (!hasScanned) await runScan().catch(() => undefined)

      return usageReport(await read($, liveAtom), await read($, historyAtom), await read($, devicesAtom), t)
    }

    const exportUsage = async (): Promise<string> => {
      const t = await $.clock.now()
      const list = devicesOf(docs, me, writer, localRows, t)
      const csv = exportCsv(list)
      const rows = csv.split('\n').length - 2
      if (rows <= 0) return 'Nothing to export yet.'
      const path = `${await claudeDir()}/usage-pilot/usage-${dayKey(t)}.csv`
      await $.fs.write(path, csv)

      return `Exported ${rows} rows (per day, device and model) to ${path}.`
    }

    // ---------------------------------------------------------- history

    const runScan = async (): Promise<void> => {
      if (isScanning) {
        isScanQueued = true
        return
      }
      isScanning = true
      try {
        await update($, scanningAtom, () => 'Scanning transcripts…')
        const old = asCache(await $.store.get(SCAN_KEY))
        const found: Found[] = []
        const root = `${await claudeDir()}/projects`
        // No projects folder at all is a whole (empty) listing: nothing was skipped.
        const isWalkWhole = (await listJsonl(root, 3, found)) || !(await $.fs.exists(root).catch(() => true))
        const isSame = (f: Found) => {
          const was = old.files[f.path]

          return was !== undefined && was.size === f.size && was.mtimeMs === f.mtimeMs
        }
        // A file folded into an archive to save room is read again only where it has grown since.
        const counted = (f: Found) => (old.files[f.path] ? undefined : countedUpTo(old, f.path))
        const fresh = found.filter(f => {
          const upTo = counted(f)

          return upTo === undefined || f.size > upTo
        })
        const changed = fresh.filter(f => !isSame(f)).length
        const cache: ScanCache = { v: 2, files: {} }
        let done = 0
        for (const f of fresh) {
          const upTo = counted(f)
          const was = old.files[f.path] ?? (upTo === undefined ? undefined : countedTo(upTo))
          if (was && isSame(f)) {
            cache.files[f.path] = was
            continue
          }
          try {
            const readAt = (offset: number, length: number) => $.fs.read(f.path, { offset, length })
            cache.files[f.path] = await readTranscript(readAt, f.size, f.mtimeMs, was)
          } catch {
            if (old.files[f.path]) cache.files[f.path] = old.files[f.path] as FileAgg
          }
          done += 1
          if (done % 3 === 0) await update($, scanningAtom, () => `Reading ${done} of ${changed} changed transcripts…`)
        }
        carryOver(old, cache, isWalkWhole, new Set(found.map(f => f.path)))
        const t = await $.clock.now()
        lastScanAt = t
        try {
          await $.store.set(SCAN_KEY, fitCache(cache, t))
          isStoreFull = false
        } catch {
          // The views below still hold; the next scan reads the changed files again.
          if (!isStoreFull) $.ui.toast('Usage Pilot could not save its history: its store is full. The stats still show, and are read again each session.')
          isStoreFull = true
        }
        const l = await read($, liveAtom)
        // Where Claude Code keeps no transcripts (Cowork), this mod's own log is the history.
        const isLedger = Object.keys(cache.files).length === 0
        // Another session may have added to the log since this one read it.
        if (isLedger && !isLedgerDirty) {
          const there = (await $.store.get(LEDGER_KEY)) as { models?: string[]; rows?: number[][] } | undefined
          if (there?.models && there.rows) ledger = { models: there.models, rows: there.rows }
        }
        const own: FileAgg = {
          size: 0,
          mtimeMs: 0,
          sessionId: 'usage-pilot-log',
          cwd: 'this app',
          last: t,
          models: ledger.models,
          rows: ledger.rows,
        }
        const view: ScanCache = isLedger ? { v: 2, files: { ledger: own } } : cache
        const hist = { ...summarize(view, t, l.rateLimits, changed), source: isLedger ? 'ledger' : 'transcripts' }
        localRows = foldAll(view)
        await update($, historyAtom, () => hist)
        await $.store.set('ttlShare', hist.ttl1hShare)
        if (hist.ttlRecent) await $.store.set('ttlRecent', hist.ttlRecent)
        await update($, liveAtom, x => ({ ...x, ...ttlFrom(hist.ttl1hShare, hist.ttlRecent) }))
        hasScanned = true
        await showDevices()
        // Publish what changed after a few minutes; look for the other devices' news every quarter hour.
        // A cloud session's machine may be gone by then: it publishes as soon as it has something new.
        const wait = changed === 0 ? 15 * MINUTE : isSharedKind(me.kind) ? 0 : 5 * MINUTE
        if (target.kind !== 'off' && t - lastSyncAt >= wait) later(sync)
      } finally {
        isScanning = false
        await update($, scanningAtom, () => '')
        if (isScanQueued) {
          isScanQueued = false
          later(runScan)
        }
      }
    }

    // ---------------------------------------------------------- keep-warm

    const keepWarm = async (t: number): Promise<void> => {
      const p = await read($, prefsAtom)
      if (!p.keepWarm || isPinging || isTurnActive) return
      const l = await read($, liveAtom)
      if (!l.lastRefreshAt || l.isTurnRunning) return
      const left = l.lastRefreshAt + l.ttlMs - t
      // Expired already: a ping would only pay to write it again.
      if (left <= 0) return
      const idleSince = Math.max(l.lastTurnEndAt, l.turnStartedAt)
      const stopped = 'stopped: idle past the keep-warm time'
      if (idleSince && t - idleSince > l.ttlMs + opt.keepWarmMinutes * 60_000) {
        if (l.warm.note !== stopped) await update($, liveAtom, x => ({ ...x, warm: { ...x.warm, note: stopped } }))
        return
      }
      const margin = l.ttlMs >= 30 * 60_000 ? 4 * 60_000 : 75_000
      if (left > margin || (l.contextTokens ?? 0) < 8_000) return

      isPinging = true
      forks += 1
      try {
        const started = await $.clock.now()
        const r = await $.model.fork({ prompt: KEEPALIVE_PROMPT })
        const usage = 'usage' in r ? r.usage : undefined
        const cost = usage ? costOf(usage, l.model, ttlOf(l)) : 0
        const isRead = usage ? usage.cache_read_input_tokens >= (l.contextTokens ?? 0) * 0.5 : false
        const note = r.isAnswered
          ? isRead
            ? undefined
            : 'the last ping found the cache gone'
          : `the last ping failed (${r.reason})`
        await update($, liveAtom, x => ({
          ...x,
          lastRefreshAt: isRead ? started : x.lastRefreshAt,
          ownUsd: x.ownUsd + cost,
          warm: { pings: x.warm.pings + 1, usd: x.warm.usd + cost, lastAt: started, note },
        }))
      } finally {
        forks -= 1
        isPinging = false
      }
    }

    // One heads-up per idle stretch, shortly before a big cache expires.
    const coolingCheck = async (t: number): Promise<void> => {
      if (!opt.coolingAlert) return
      const l = await read($, liveAtom)
      const p = await read($, prefsAtom)
      if (p?.keepWarm || l.isTurnRunning || isTurnActive || !l.lastRefreshAt) return
      if (coolingAlertedFor === l.lastRefreshAt) return
      const cache = cacheState(l, t)
      if (!cache.isWarm || !cache.isCooling) return
      coolingAlertedFor = l.lastRefreshAt
      const ctx = l.contextTokens ?? 0
      if (ctx < 20_000) return
      const { rates } = ratesFor(l.model)
      const write = ttlOf(l) === '1h' ? rates.write1h : rates.write5m
      $.ui.toast(
        `Prompt cache cools in ${shortDur(cache.leftMs)}: reply before then, or the next message ` +
          `re-writes ${tok(ctx)} tokens (≈ ${usd((ctx * (write - rates.read)) / 1e6)} extra). /keepwarm on keeps it hot.`,
      )
    }

    /** Writes this mod's own request log to the store where it has grown. */
    const saveLedger = async (): Promise<void> => {
      if (!isLedgerDirty) return
      isLedgerDirty = false
      const mine = unsaved
      unsaved = { models: [], rows: [] }
      const cutoff = Math.floor(((await $.clock.now()) - 400 * 24 * HOUR) / HOUR)
      try {
        // Other sessions write the same log (Cowork runs several at once): add to what is there now.
        const there = (await $.store.get(LEDGER_KEY)) as { models?: string[]; rows?: number[][] } | undefined
        const all = merger({ models: [...(there?.models ?? [])], rows: (there?.rows ?? []).map(r => [...r]) })
        all.add(mine)
        all.rows.rows = all.rows.rows.filter(r => (r[0] ?? 0) >= cutoff)
        await $.store.set(LEDGER_KEY, all.rows)
        // What came in while saving is added again at the next save: show it meanwhile.
        const shown = merger({ models: [...all.rows.models], rows: all.rows.rows.map(r => [...r]) })
        shown.add(unsaved)
        ledger = shown.rows
      } catch (err) {
        // Not saved: keep it for the next try.
        const back = merger(mine)
        back.add(unsaved)
        unsaved = back.rows
        isLedgerDirty = true
        throw err
      }
    }

    /** Reads the limits and the context again: a window that reset, or a context a compaction shrank, shows at once. */
    const refreshUsage = async (): Promise<void> => {
      const t = await $.clock.now()
      const before = await read($, liveAtom)
      const u = await $.session.usage().catch(() => undefined)
      const limits = u?.rateLimits ?? before.rateLimits
      for (const w of before.rateLimits) {
        const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN
        const now = limits.find(x => x.kind === w.kind)
        const isSameReading = !now || now.resetsAt === w.resetsAt
        if (Number.isFinite(resets) && resets <= t && isSameReading && w.percentUsed > 0) {
          $.ui.toast(`${windowName(w.kind)} has reset: the next request shows the new figure.`)
        }
      }
      await update($, liveAtom, l => withUsage(l, u?.context ?? { window: l.contextWindow }, limits, u?.cost?.usd, t))
    }

    const tick = async (): Promise<void> => {
      const t = await $.clock.now()
      await update($, nowAtom, () => t)
      await refreshUsage()
      await keepWarm(t)
      await coolingCheck(t)
      if (t - lastScanAt > 10 * 60_000) later(runScan)
      await saveLedger()
      if (surface === 'terminal') {
        const l = await read($, liveAtom)
        const cache = cacheState(l, t)
        const limits = l.rateLimits.map(w => `${windowShort(w.kind)} ${pct(w.percentUsed)}`).join(' · ')
        const warm = l.isTurnRunning
          ? 'hot'
          : cache.isWarm
            ? `${cache.isCooling ? 'cooling' : 'hot'} ${shortDur(cache.leftMs)}`
            : cache.hasCache
              ? `cold ${coldDur(-cache.leftMs)}`
              : '–'
        $.ui.status(`ctx ${pct(l.contextPercent)}${limits ? ' · ' + limits : ''} · cache ${warm} · ${usd(l.sessionUsd ?? l.ownUsd)}`)
      }
    }

    // After a turn: once things are quiet for a moment, pick up its usage.
    const scheduleScan = () => {
      if (isScanScheduled) return
      isScanScheduled = true
      $.clock.after(isSharedKind(me.kind) ? 5_000 : 20_000, () => {
        isScanScheduled = false
        runScan().catch(() => undefined)
      })
    }

    // ---------------------------------------------------------- preflight

    const analyze = async (id: number, text: string): Promise<void> => {
      const l = await read($, liveAtom)
      const cache = cacheState(l, await $.clock.now())
      let recent: SessionMessage[] = []
      try {
        recent = await $.session.messages()
      } catch {
        // a fresh chat
      }
      const r = await $.model.complete({
        model: opt.helperModel,
        system: PREFLIGHT_SYSTEM,
        prompt: preflightPrompt(text, recent, l, cache.hasCache && !cache.isWarm),
        maxTokens: 2_000,
        effort: 'low',
        timeoutMs: 60_000,
      })
      const helperUsd = costOf(r.usage, helperModelId)
      await update($, liveAtom, x => ({ ...x, ownUsd: x.ownUsd + helperUsd }))
      const a = r.isAnswered ? parseAnalysis(r.text) : undefined
      if (!a) {
        const error = r.isAnswered
          ? 'the helper model did not answer in the expected form'
          : `the helper model call ended: ${r.reason}`
        await update($, preflightAtom, p => (p && p.id === id ? { ...p, status: 'error' as const, error, helperUsd } : p))
        return
      }
      const base = {
        context: (l.contextTokens ?? 20_000) + Math.ceil(text.length / 4),
        steps: a.steps ?? 3,
        output: a.outputTokens ?? 1_500,
        isCold: !cache.isWarm,
        model: l.model || 'claude-opus-5-5',
      }
      await update($, preflightAtom, p =>
        p && p.id === id
          ? {
              ...p,
              status: 'ready' as const,
              complexity: a.complexity,
              effort: a.effort,
              effortReason: a.effortReason,
              plan: a.plan,
              improved: a.improved && a.improved !== text.trim() ? a.improved : undefined,
              questions: a.questions,
              savings: a.savings,
              base,
              helperUsd,
            }
          : p,
      )
    }

    const startPreflight = async (text: string, files?: readonly PromptSubmitAttachment[]): Promise<void> => {
      const id = ++preflightSeq
      if (files?.length) attachments.set(id, files)
      if (opt.confirmCalls) {
        // The helper reads the prompt and the end of the conversation, and answers in about a page.
        const askUsd = costOf(
          { input_tokens: Math.ceil(text.length / 4) + 4_000, output_tokens: 1_200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          helperModelId,
        )
        await update($, preflightAtom, () => ({ id, text, status: 'confirm' as const, askUsd, chosenEffort: 'keep' }))
        await $.ui.open({ id: PREFLIGHT, title: 'Preflight' })
        return
      }
      await update($, preflightAtom, () => ({ id, text, status: 'thinking' as const, chosenEffort: 'keep' }))
      await $.ui.open({ id: PREFLIGHT, title: 'Preflight' })
      await analyze(id, text)
    }

    const pick = async (which: 'mine' | 'improved') => {
      const p = await read($, preflightAtom)
      if (!p) return undefined
      await update($, preflightAtom, () => null)
      await $.ui.close({ id: PREFLIGHT })

      return { p, text: which === 'improved' && p.improved ? p.improved : p.text }
    }

    // ---------------------------------------------------------- handoff

    const saveHandoff = async (text: string, t: number): Promise<string | undefined> => {
      const root = await claudeDir()
      const cwd = await $.session.cwd()
      const slug = basename(cwd).replace(/[^\w.-]+/g, '-').slice(0, 40) || 'chat'
      const d = new Date(t)
      const p2 = (n: number) => String(n).padStart(2, '0')
      const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`
      await $.store.set(`handoff:${cwd}`, { text, at: t })
      await $.store.set('handoff:last', { text, at: t, cwd })
      for (const path of [`${root}/handoffs/${slug}-${stamp}.md`, `${root}/handoff-${slug}.md`]) {
        try {
          await $.fs.write(path, text)
          return path
        } catch {
          // the folder may not exist; try the next place
        }
      }

      return undefined
    }

    const startHandoff = async (focus = '', isConfirmed = !opt.confirmCalls): Promise<void> => {
      const t = await $.clock.now()
      if (!isConfirmed) {
        // The fork reads the whole context, at the cache price while it is hot, and writes about a page.
        const l = await read($, liveAtom)
        const { rates } = ratesFor(l.model)
        const ctx = contextCost(l.contextTokens ?? 0, l.model, ttlOf(l))
        const askUsd = (cacheState(l, t).isWarm ? ctx.warm : ctx.cold) + (2_500 * rates.output) / 1e6
        await update($, handoffAtom, () => ({ status: 'confirm' as const, askUsd, focus, at: t }))
        await $.ui.open({ id: HANDOFF, title: 'Handoff' })
        return
      }
      await update($, handoffAtom, () => ({ status: 'writing' as const, at: t }))
      await $.ui.open({ id: HANDOFF, title: 'Handoff' })
      const prompt = HANDOFF_PROMPT + (focus ? `\n\nFocus especially on: ${focus}` : '')
      forks += 1
      let r
      try {
        r = await $.model.fork({ prompt })
      } finally {
        forks -= 1
      }
      const l = await read($, liveAtom)
      let cost = 'usage' in r ? costOf(r.usage, l.model, ttlOf(l)) : 0
      let text = r.isAnswered ? r.text.trim() : ''
      if (!r.isAnswered && r.reason === 'nothing-to-fork') {
        await update($, handoffAtom, () => ({ status: 'error' as const, error: 'nothing to hand off yet: this chat has no reply', at: t }))
        return
      }
      if (!text) {
        // Fall back to the cheap model over the visible conversation.
        const rows = await $.session.messages()
        const transcript = rows
          .map(m => `${m.role === 'user' ? 'User' : 'Claude'}: ${m.text}`)
          .join('\n\n')
          .slice(-120_000)
        const c = await $.model.complete({
          model: opt.helperModel,
          system: HANDOFF_PROMPT,
          prompt: `The conversation so far:\n\n${transcript}`,
          maxTokens: 3_000,
          timeoutMs: 120_000,
        })
        cost += costOf(c.usage, helperModelId)
        text = c.isAnswered ? c.text.trim() : ''
        if (!text) {
          await update($, handoffAtom, () => ({ status: 'error' as const, error: c.isAnswered ? 'empty answer' : c.reason, at: t }))
          return
        }
      }
      await update($, liveAtom, x => ({ ...x, ownUsd: x.ownUsd + cost }))
      const path = await saveHandoff(text, t)
      await update($, handoffAtom, () => ({ status: 'ready' as const, text, path, usd: cost, at: t }))
    }

    // ---------------------------------------------------------- the rest

    const setPrefs = async (change: (p: Prefs) => Prefs): Promise<Prefs> => {
      const prefs = change(await read($, prefsAtom))
      await update($, prefsAtom, () => prefs)
      await $.store.set('prefs', { snap: prefsSnap, prefs })

      return prefs
    }

    act = {
      later,
      runScan,
      scheduleScan,
      finish: async () => {
        await saveLedger()
        if (!isSharedKind(me.kind) || target.kind === 'off') return
        await runScan()
        await sync()
      },
      ledgerAdd: (usage, t) => {
        // The lifetime of each cache write as the API named it, else the one this chat uses.
        const is1h = opt.cacheTtl === '1h' || (opt.cacheTtl === 'auto' && lastTtlMs >= HOUR)
        const named = withWrites(usage) as UsageRow & { write1h?: number }
        const write1h = named.write1h ?? (is1h ? usage.cache_creation_input_tokens : 0)
        const model = usage.model || 'unknown'
        const one: Rows = {
          models: [model],
          rows: [
            [
              Math.floor(t / HOUR),
              0,
              1,
              usage.input_tokens,
              usage.output_tokens,
              usage.cache_read_input_tokens,
              usage.cache_creation_input_tokens - write1h,
              write1h,
              Math.round(costOf(named, model, is1h ? '1h' : '5m') * 1e6),
            ],
          ],
        }
        merger(ledger).add(one)
        merger(unsaved).add(one)
        isLedgerDirty = true
      },
      saveLedger,
      measureContext: async () => {
        const rows = await $.session.messages()
        const bloat = measureContext(rows, await $.clock.now())
        await update($, bloatAtom, () => bloat)
      },
      tick,
      startPreflight,
      confirmPreflight: async () => {
        const p = await read($, preflightAtom)
        if (!p || p.status !== 'confirm') return
        await update($, preflightAtom, x => (x ? { ...x, status: 'thinking' as const } : x))
        await analyze(p.id, p.text)
      },
      confirmHandoff: async () => {
        const h = await read($, handoffAtom)
        await startHandoff(h?.focus ?? '', true)
      },
      refreshUsage,
      retryPreflight: async () => {
        const p = await read($, preflightAtom)
        if (!p) return
        await update($, preflightAtom, x => (x ? { ...x, status: 'thinking' as const, error: undefined } : x))
        await analyze(p.id, p.text)
      },
      preflightFromComposer: async () => {
        const box = await $.prompt.read()
        const text = box.text.trim()
        if (!text) {
          $.ui.toast('Type a prompt first, then press Preflight (or start it with ?? and press Enter).')
          return
        }
        await startPreflight(text)
      },
      sendPreflight: async which => {
        const got = await pick(which)
        if (!got) return
        const effort = got.p.chosenEffort !== 'keep' ? got.p.chosenEffort : undefined
        await update($, liveAtom, l => ({ ...l, pendingEffort: effort, pendingText: effort ? got.text : undefined }))
        const files = attachments.get(got.p.id)
        attachments.delete(got.p.id)
        bypassOnce = true
        await $.prompt.submit(files ? { text: got.text, attachments: files, asUser: true } : { text: got.text, asUser: true })
      },
      editPreflight: async which => {
        const got = await pick(which)
        if (!got) return
        bypassOnce = true
        await $.prompt.fill({ text: got.text, mode: 'replace' })
      },
      cancelPreflight: async () => {
        await update($, preflightAtom, () => null)
        await $.ui.close({ id: PREFLIGHT })
      },
      startHandoff,
      continueFresh: async surface => {
        const h = await read($, handoffAtom)
        if (!h?.text) return
        const body = CONTINUE + h.text
        await $.ui.close({ id: HANDOFF })
        try {
          await $.command.run({ command: 'clear' })
        } catch {
          await $.ui.copy({ text: body, surface })
          $.ui.toast('Could not clear this chat from here: the handoff is copied. Open a new chat and paste it.')
          return
        }
        bypassOnce = true
        await $.prompt.fill({ text: body, mode: 'replace' })
        $.ui.toast('Fresh context. The handoff is in the prompt: check it and press Enter.')
      },
      copyHandoff: async surface => {
        const h = await read($, handoffAtom)
        const r = await $.ui.copy({ text: h?.text ?? '', surface })
        $.ui.toast(r.isCopied ? 'Handoff copied.' : 'Could not copy here: use Put in prompt instead.')
      },
      insertHandoff: async () => {
        const h = await read($, handoffAtom)
        bypassOnce = true
        await $.prompt.fill({ text: CONTINUE + (h?.text ?? ''), mode: 'replace' })
      },
      closeHandoff: async () => {
        await $.ui.close({ id: HANDOFF })
      },
      loadHandoff: async () => {
        const cwd = await $.session.cwd()
        const mine = (await $.store.get(`handoff:${cwd}`)) as { text?: string } | undefined
        const last = (await $.store.get('handoff:last')) as { text?: string; cwd?: string } | undefined
        const text = mine?.text ?? last?.text
        if (!text) return 'No handoff saved yet. Run /handoff in the chat you want to continue.'
        bypassOnce = true
        await $.prompt.fill({ text: CONTINUE + text, mode: 'replace' })

        return mine?.text
          ? 'Put the latest handoff for this folder in the prompt.'
          : `Put the latest handoff (from ${basename(last?.cwd ?? '')}) in the prompt.`
      },
      setPrefs,
      openStats: async tab => {
        if (tab) await update($, tabAtom, () => tab)
        const opened = await $.ui.open({ id: STATS, title: 'Token stats' })
        if ((await $.clock.now()) - lastScanAt > 60_000) later(runScan)

        return opened.isPlaced
      },
      sync,
      devices,
      link,
      report,
      exportCsv: exportUsage,
    }

    // Toggles made in the panes win until the settings themselves change.
    const saved = (await $.store.get('prefs')) as { snap?: string; prefs?: Prefs } | undefined
    const fromSettings = { keepWarm: opt.keepWarm, preflight: opt.preflight, showBand: opt.showBand }
    const prefs: Prefs = {
      ...(saved?.snap === prefsSnap && saved.prefs ? saved.prefs : fromSettings),
      scope: saved?.prefs?.scope === 'device' ? 'device' : 'all',
    }
    await update($, prefsAtom, () => prefs)
    await $.store.set('prefs', { snap: prefsSnap, prefs })

    const share = (await $.store.get('ttlShare')) as number | undefined
    const storedRecent = (await $.store.get('ttlRecent')) as '1h' | '5m' | undefined
    const recent = storedRecent === '1h' || storedRecent === '5m' ? storedRecent : undefined
    const model = await $.session.model()
    const u = await $.session.usage()
    const t = await $.clock.now()
    await update($, liveAtom, l => ({ ...withUsage(l, u.context, u.rateLimits, u.cost?.usd, t), ...ttlFrom(share, recent), model: l.model || model }))
    await update($, nowAtom, () => t)

    // A resumed chat: start the cache clock at its last reply, so a hot cache shows hot.
    try {
      const { transcriptPath } = await $.session.info()
      if (transcriptPath && (await read($, liveAtom)).lastRefreshAt === 0) {
        const stat = await $.fs.stat(transcriptPath)
        const offset = Math.max(0, stat.size - TAIL)
        const end = await $.fs.read(transcriptPath, { offset, length: stat.size - offset })
        const agg = parseTranscript(end, stat.size, stat.mtimeMs)
        const own = latestTtl(agg)
        await update($, liveAtom, l => ({
          ...l,
          ...(own ? ttlFrom(share, own, 'from this chat') : {}),
          lastRefreshAt: l.lastRefreshAt || (agg.last > 0 && agg.last <= t ? agg.last : 0),
        }))
      }
    } catch {
      // a new chat has no transcript yet
    }

    // A new chat in a folder whose last chat left a handoff: say so, once.
    try {
      const cwd = await $.session.cwd()
      const left = (await $.store.get(`handoff:${cwd}`)) as { at?: number; told?: boolean } | undefined
      const isNewChat = (await read($, liveAtom)).lastRefreshAt === 0
      if (left?.at && !left.told && isNewChat && t - left.at < 14 * 24 * HOUR) {
        await $.store.set(`handoff:${cwd}`, { ...left, told: true })
        $.ui.toast(`The last chat here left a handoff (${dur(t - left.at)} ago): /handoff-load puts it in the prompt.`)
      }
    } catch {
      // no folder, or no store: nothing to say
    }

    $.clock.every(15_000, () => {
      tick().catch(() => undefined)
    })
    $.clock.after(3_000, () => {
      runScan().catch(() => undefined)
    })

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await act?.finish().catch(() => undefined)
    if (e.reason === 'clear') {
      hasSuggestedHandoff = false
      compacted = undefined
      await update($, liveAtom, l => ({
        ...EMPTY_LIVE,
        model: l.model,
        effort: l.effort,
        ttlMs: l.ttlMs,
        ttlLabel: l.ttlLabel,
        ttlSource: l.ttlSource,
        rateLimits: l.rateLimits,
        samples: l.samples,
      }))
    }

    return next(e)
  })

  // A compaction shrinks the context; the engine's own count follows only with the next request.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && !('skip' in result && result.skip)) {
      const after = 'tokensAfter' in result ? result.tokensAfter : undefined
      if (after !== undefined) compacted = { tokens: after }
      await act?.refreshUsage().catch(() => undefined)
    }

    return result
  })

  on('session.measure', async ($, e, next) => {
    const t = await $.clock.now()
    const before = await read($, liveAtom)
    for (const w of e.rateLimits) {
      const old = before.rateLimits.find(x => x.kind === w.kind)
      if (old?.resetsAt && w.resetsAt && old.resetsAt !== w.resetsAt && w.percentUsed + 5 < old.percentUsed) {
        $.ui.toast(`${windowName(w.kind)} has reset: ${w.percentUsed}% used now.`)
      }
    }
    await update($, liveAtom, l => withUsage(l, e.context, e.rateLimits, e.cost?.usd, t))

    for (const w of e.rateLimits) {
      for (const level of [75, 90]) {
        const key = `${w.kind}:${w.resetsAt ?? ''}:${level}`
        if (w.percentUsed < level || alerted.has(key)) continue
        alerted.add(key)
        const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN
        $.ui.toast(
          `${windowName(w.kind)} at ${w.percentUsed}%` +
            (Number.isFinite(resets) ? `, resets in ${dur(resets - t)}.` : '.') +
            (level >= 90 ? ' Lower the effort or save big tasks for later.' : ''),
        )
      }
    }
    const percent = e.context.percent ?? 0
    if (!hasSuggestedHandoff && opt.handoffAtPercent > 0 && percent >= opt.handoffAtPercent) {
      hasSuggestedHandoff = true
      $.ui.toast(
        `Context is ${percent}% full: every request re-reads ${tok(e.context.tokens)} tokens. ` +
          'Press Handoff (or /handoff) to continue in a fresh chat.',
      )
    }

    return next(e)
  })

  // ============================================================ turns

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      isTurnActive = true
      const t = await $.clock.now()
      turn = { usd: 0, steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, startedAt: t }
      await update($, liveAtom, l => {
        const isPicked =
          l.pendingEffort !== undefined &&
          l.pendingText !== undefined &&
          (e.text.trim() === l.pendingText.trim() || e.text.includes(l.pendingText.slice(0, 60)))

        return {
          ...l,
          isTurnRunning: true,
          turnStartedAt: t,
          turnEffort: isPicked ? l.pendingEffort : undefined,
          pendingEffort: isPicked ? undefined : l.pendingEffort,
          pendingText: isPicked ? undefined : l.pendingText,
        }
      })
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const isMain = e.agentId === undefined
    // A keep-warm ping or a handoff is counted where it is made.
    if (isMain && !isTurnActive && forks > 0) return yield* next(e)
    const started = await $.clock.now()
    const l = await read($, liveAtom)
    const level = EFFORTS.find(x => x === l.turnEffort)
    const input =
      isMain && level && typeof e.effort === 'string' && e.effort !== level ? { ...e, effort: level as Level } : e
    const result = yield* next(input)
    // A request went out: the engine counts the context anew from its answer.
    if (isMain) compacted = undefined
    if (!result.usage) return result
    const usage = withWrites(result.usage)
    act?.ledgerAdd(usage, started)
    if (isMain && opt.cacheTtl === 'auto') {
      const w1 = usage.ephemeral_1h_input_tokens ?? 0
      const w5 = usage.ephemeral_5m_input_tokens ?? 0
      const seen = w1 > 0 ? '1h' : w5 > 0 ? '5m' : undefined
      if (seen && seen !== seenTtl) {
        seenTtl = seen
        await $.store.set('ttlRecent', seen)
        await update($, liveAtom, x => ({ ...x, ...ttlFrom(undefined) }))
      }
    }
    lastTtlMs = (await read($, liveAtom)).ttlMs

    let miss: CacheMiss | undefined
    await update($, liveAtom, x => {
      const ttl = ttlOf(x)
      const cost = costOf(usage, usage.model, ttl)
      const counted: Live = {
        ...x,
        ownUsd: x.ownUsd + cost,
        steps: x.steps + 1,
        tokens: {
          input: x.tokens.input + usage.input_tokens,
          output: x.tokens.output + usage.output_tokens,
          cacheRead: x.tokens.cacheRead + usage.cache_read_input_tokens,
          cacheWrite: x.tokens.cacheWrite + usage.cache_creation_input_tokens,
        },
      }
      if (!isMain) return { ...counted, agentsUsd: x.agentsUsd + cost, agentSteps: x.agentSteps + 1 }
      const written = usage.cache_creation_input_tokens
      if (x.lastRefreshAt > 0 && written > 20_000 && usage.cache_read_input_tokens < written) {
        const { rates } = ratesFor(usage.model)
        const write = ttl === '1h' ? rates.write1h : rates.write5m
        miss = {
          at: started,
          tokens: written,
          extraUsd: (written * (write - rates.read)) / 1e6,
          idleMs: started - x.lastRefreshAt,
        }
      }

      return {
        ...counted,
        model: usage.model || x.model,
        effort: typeof e.effort === 'string' ? e.effort : x.effort,
        lastRefreshAt: started,
        lastMiss: miss ?? x.lastMiss,
        misses: miss
          ? { count: (x.misses?.count ?? 0) + 1, usd: (x.misses?.usd ?? 0) + miss.extraUsd }
          : x.misses,
      }
    })
    if (isMain) {
      turn.usd += costOf(usage, usage.model, ttlOf(l))
      turn.steps += 1
      turn.input += usage.input_tokens
      turn.output += usage.output_tokens
      turn.cacheRead += usage.cache_read_input_tokens
      turn.cacheWrite += usage.cache_creation_input_tokens
    }
    const m = miss as CacheMiss | undefined
    if (m && m.extraUsd >= 0.05) {
      $.ui.toast(
        `Cache was cold${m.idleMs > l.ttlMs ? ` after ${dur(m.idleMs)} idle` : ''}: ` +
          `re-wrote ${tok(m.tokens)} tokens (≈ ${usd(m.extraUsd)} extra).`,
      )
    }

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    isTurnActive = false
    const t = await $.clock.now()
    const done = { ...turn, ms: e.durationMs || t - turn.startedAt }
    const applied = (await read($, liveAtom)).turnEffort
    if (done.steps > 0) {
      const prompt = done.cacheRead + done.input + done.cacheWrite
      const hit = prompt > 0 ? done.cacheRead / prompt : 0
      const tag: TurnTag = { at: t, ms: done.ms, usd: done.usd, steps: done.steps, hit, effort: applied }
      await update($, turnCostsAtom, list => [...list, tag].slice(-300))
    }
    await update($, liveAtom, l => ({
      ...l,
      isTurnRunning: false,
      lastTurnEndAt: t,
      turnEffort: undefined,
      warm: { ...l.warm, note: undefined },
      lastTurn: done.steps > 0 ? done : l.lastTurn,
    }))
    if (opt.expensiveTurnUsd > 0 && done.usd >= opt.expensiveTurnUsd) {
      $.ui.toast(`That turn cost ≈ ${usd(done.usd)} at API prices (${done.steps} requests, ${dur(done.ms)}).`)
    }
    act?.scheduleScan()
    // A short session may end before the next tick: keep what this turn used now.
    await act?.saveLedger().catch(() => undefined)

    return result
  })

  // ============================================================ prompts

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || !PERSON.has(e.origin.kind)) return next(e)
    if (bypassOnce) {
      bypassOnce = false
      return next(e)
    }
    const prefs = await read($, prefsAtom)
    const text = e.text.trimStart()
    if (prefs.preflight === 'always' && text.startsWith('!!')) return next({ ...e, text: text.slice(2).trimStart() })
    const hasPrefix = text.startsWith('??')
    // An app's own event envelope (`<...>`) is no prompt a person typed.
    const isEnvelope = text.startsWith('<')
    const isWanted =
      prefs.preflight !== 'off' &&
      (hasPrefix || (prefs.preflight === 'always' && e.turnId === undefined && !isEnvelope))
    const prompt = hasPrefix ? text.slice(2).trim() : e.text.trim()
    if (prefs.preflight === 'auto' && !hasPrefix && e.turnId === undefined && !isEnvelope && prompt) {
      let level: string | undefined
      try {
        level = await Promise.race([
          $.model.classify(effortQuestion(prompt), AUTO_LEVELS, { model: opt.helperModel }),
          $.clock.sleep(5_000).then(() => undefined),
        ])
      } catch {
        level = undefined
      }
      const current = (await read($, liveAtom)).effort
      if (level && level !== current) {
        await update($, liveAtom, l => ({ ...l, pendingEffort: level, pendingText: e.text }))
        $.ui.toast(`Auto effort: ${level} for this prompt (session: ${current ?? 'default'}).`)
      }
      return next(e)
    }
    if (!isWanted || !prompt || !act) return next(e)
    const files = e.attachments
    act.later(() => act?.startPreflight(prompt, files) ?? Promise.resolve())

    return { drop: 'Preflight is checking this prompt: pick what to send in the Preflight pane.' }
  })

  // ============================================================ commands

  on('command.run', { command: 'tokens' }, async ($, e) => {
    if (e.args.trim().toLowerCase() === 'export') {
      return { text: act ? await act.exportCsv() : 'Usage Pilot is still starting.' }
    }
    if (!act) return { text: 'Usage Pilot is still starting.' }
    // Where no pane is drawn (not every app draws them), the numbers are the answer.
    const isOpen = await act.openStats().catch(() => false)

    return { text: isOpen ? 'Opened Token stats.' : await act.report() }
  })

  on('tool.run', { tool: REPORT_TOOL }, async () => {
    return { result: act ? await act.report() : 'Usage Pilot is still starting.' }
  })

  on('command.run', { command: 'devices' }, async ($, e) => {
    return { text: act ? await act.devices(e.args) : 'Usage Pilot is still starting.' }
  })

  on('command.run', { command: 'preflight' }, async ($, e) => {
    const text = e.args.trim()
    act?.later(() => (text ? act?.startPreflight(text) : act?.preflightFromComposer()) ?? Promise.resolve())
    return { text: 'Preflight opened.' }
  })

  on('command.run', { command: 'handoff' }, async ($, e) => {
    const focus = e.args.trim()
    act?.later(() => act?.startHandoff(focus) ?? Promise.resolve())
    return { text: 'Writing a handoff in the Handoff pane.' }
  })

  on('command.run', { command: 'handoff-load' }, async () => {
    return { text: act ? await act.loadHandoff() : 'Usage Pilot is still starting.' }
  })

  on('command.run', { command: 'cache' }, async $ => {
    return { text: cacheLine(await read($, liveAtom), await $.clock.now()) }
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const prefs = await act?.setPrefs(p => ({
      ...p,
      keepWarm: arg === 'on' ? true : arg === 'off' ? false : !p.keepWarm,
    }))
    return { text: `Keep-warm ${prefs?.keepWarm ? 'on' : 'off'}.` }
  })

  // ============================================================ drawing

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const prefs = await read($, prefsAtom)
    if (!prefs.showBand || e.props.hasSurvey) return next(e)
    const [l, hist, devices, t] = await Promise.all([
      read($, liveAtom),
      read($, historyAtom),
      read($, devicesAtom),
      read($, nowAtom),
    ])

    return bandView($.ui.resolve(e), l, hist, devices, t || Date.now(), e.props.bodyColumns, {
      preflight: () => act?.later(() => act?.preflightFromComposer() ?? Promise.resolve()),
      handoff: () => act?.later(() => act?.startHandoff() ?? Promise.resolve()),
      stats: () => act?.later(() => act?.openStats() ?? Promise.resolve()),
    })
  })

  on('ui.render', { component: 'Pane', requestId: STATS }, async ($, e) => {
    const [l, hist, tab, t, prefs, scanning] = await Promise.all([
      read($, liveAtom),
      read($, historyAtom),
      read($, tabAtom),
      read($, nowAtom),
      read($, prefsAtom),
      read($, scanningAtom),
    ])
    const [bloat, allHist, devices] = await Promise.all([read($, bloatAtom), read($, allHistoryAtom), read($, devicesAtom)])

    return statsView(
      $.ui.resolve(e),
      {
        live: l,
        hist,
        allHist,
        devices,
        tab,
        now: t || Date.now(),
        columns: e.props.bodyColumns,
        prefs,
        scanning,
        dailyBudget: opt.dailyBudgetUsd,
        monthlyBudget: opt.monthlyBudgetUsd,
        keepWarmMinutes: opt.keepWarmMinutes,
        bloat,
      },
      {
        setTab: key => {
          void update($, tabAtom, () => key)
          if (key === 'context') act?.later(() => act?.measureContext() ?? Promise.resolve())
        },
        measure: () => act?.later(() => act?.measureContext() ?? Promise.resolve()),
        rescan: () => act?.later(() => act?.runScan() ?? Promise.resolve()),
        toggleWarm: () => void act?.setPrefs(p => ({ ...p, keepWarm: !p.keepWarm })),
        cyclePreflight: () =>
          void act?.setPrefs(p => ({
            ...p,
            preflight: ({ prefix: 'always', always: 'auto', auto: 'off' } as Record<string, string>)[p.preflight] ?? 'prefix',
          })),
        handoff: () => act?.later(() => act?.startHandoff() ?? Promise.resolve()),
        sync: () => act?.later(() => act?.sync() ?? Promise.resolve()),
        link: value =>
          act?.later(async () => {
            const done = await act?.link(value)
            if (done) $.ui.toast(done)
          }),
        unlink: () =>
          act?.later(async () => {
            const done = await act?.devices('unlink')
            if (done) $.ui.toast(done)
          }),
        toggleScope: () => void act?.setPrefs(p => ({ ...p, scope: p.scope === 'all' ? 'device' : 'all' })),
        exportCsv: () =>
          act?.later(async () => {
            const done = await act?.exportCsv()
            if (done) $.ui.toast(done)
          }),
      },
    )
  })

  on('ui.render', { component: 'Pane', requestId: PREFLIGHT }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Text } = ui
    const [p, l, t] = await Promise.all([read($, preflightAtom), read($, liveAtom), read($, nowAtom)])
    if (!p) return <Text dimColor>No prompt to check. Type one and press Preflight, or start it with ?? and press Enter.</Text>

    return preflightView(ui, p, l, t || Date.now(), {
      send: which => act?.later(() => act?.sendPreflight(which) ?? Promise.resolve()),
      edit: which => act?.later(() => act?.editPreflight(which) ?? Promise.resolve()),
      setEffort: level => void update($, preflightAtom, x => (x ? { ...x, chosenEffort: level } : x)),
      confirm: () => act?.later(() => act?.confirmPreflight() ?? Promise.resolve()),
      cancel: () => act?.later(() => act?.cancelPreflight() ?? Promise.resolve()),
      retry: () => act?.later(() => act?.retryPreflight() ?? Promise.resolve()),
    })
  })

  on('ui.render', { component: 'Pane', requestId: HANDOFF }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Text } = ui
    const doc = await read($, handoffAtom)
    if (!doc) return <Text dimColor>No handoff yet. Press Handoff or run /handoff.</Text>
    const surface = e.surface

    return handoffView(ui, doc, {
      continueFresh: () => act?.later(() => act?.continueFresh(surface) ?? Promise.resolve()),
      copy: () => act?.later(() => act?.copyHandoff(surface) ?? Promise.resolve()),
      insert: () => act?.later(() => act?.insertHandoff() ?? Promise.resolve()),
      regenerate: () => act?.later(() => act?.confirmHandoff() ?? Promise.resolve()),
      confirm: () => act?.later(() => act?.confirmHandoff() ?? Promise.resolve()),
      close: () => act?.later(() => act?.closeHandoff() ?? Promise.resolve()),
    })
  })

  // A turn's cost beside its "Baked for 1m 4s" row, matched by the turn's duration.
  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    if (e.props.waitingFor) return next(e)
    const tags = await read($, turnCostsAtom)
    let best: TurnTag | undefined
    for (const tag of tags) {
      const gap = Math.abs(tag.ms - e.props.durationMs)
      if (gap <= 1_500 && (!best || gap < Math.abs(best.ms - e.props.durationMs))) best = tag
    }
    if (!best) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const row = await next(e)

    return (
      <Box flexDirection="row" columnGap={1}>
        {row}
        <Text dimColor>
          {`· ≈ ${usd(best.usd)} · ${best.steps} req · cache ${Math.round(best.hit * 100)}%` +
            (best.effort ? ` · ${best.effort}` : '')}
        </Text>
      </Box>
    )
  })
}
