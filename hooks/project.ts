// Project memory on a live session: reads and writes the project's CLAUDE.md
// and memory folder, and keeps what chats here used. `memory.ts` holds the
// rules; this file holds the engine.

import type { EngineInterface } from 'claude-code'

import type { DeviceInfo, MemoryInfo } from '../types'
import { basename, cleanPath, clock, dayKey, hash } from './fmt'
import {
  asLearned,
  blockDate,
  blockOf,
  emptyLearned,
  END,
  isSameBlock,
  locate,
  mapProject,
  NOTES,
  observe,
  placeBlock,
  placeTools,
  prune,
  removeBlock,
  renderBlock,
  renderIndex,
  tokensOf,
  toolsFor,
  toolsSection,
  topCommands,
  topFiles,
} from './memory'
import type { Call, HeadReader, Learned, Lister, Runner } from './memory'

type Engine = Pick<EngineInterface, 'fs' | 'process' | 'store' | 'session' | 'clock' | 'ui'>

const DAY = 24 * 3_600_000
const STORE_KEY = 'memory-v1'
/** A map older than this is written again where the plugin keeps it by itself. */
const STALE = 7 * DAY
/** What says a folder is a project, for the plugin to offer or write a map unasked. */
const MARKERS = ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'Makefile', '.claude-plugin', 'CLAUDE.md']

type Stored = Record<string, Learned & { hinted?: boolean }>

export type MemoryOptions = {
  /** `suggest`, `auto` or `off`. */
  mode: string
  /** The memory folder, relative to the project root. */
  folder: string
  home: string
  /** The folders that are no project: the home folder and Claude Code's own. */
  notProjects: readonly string[]
  me: DeviceInfo
  isWindows: boolean
  show(info: MemoryInfo): Promise<void>
}

export type Memory = {
  /** Reads what the project holds now; offers or writes the map where the setting says so. */
  load(): Promise<void>
  /** Writes the map: CLAUDE.md's block, the index, the tools and the notes. Answers in one line. */
  write(): Promise<string>
  /** Takes the block out of CLAUDE.md; the memory folder stays. */
  remove(): Promise<string>
  /** Counts one finished tool call. */
  observe(call: Call, isSearch: boolean): void
  /** Keeps what was counted and shows it. */
  flush(): Promise<void>
  /** A new chat in the same session: its counts start over. */
  reset(): Promise<void>
  /** Keeps the latest handoff in the memory folder, where the project has a map. */
  saveHandoff(text: string, at: number): Promise<string | undefined>
  /** The handoff in the memory folder, and when it says it was written. */
  readHandoff(): Promise<{ text: string; at: number } | undefined>
  info(): MemoryInfo
}

/** A folder name as the setting gives it: inside the project, forward slashes, `memory` where it is not. */
export function folderName(setting: string): string {
  const plain = setting.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const isInside = plain !== '' && !/^(\/|~|[A-Za-z]:)/.test(plain) && !plain.split('/').includes('..') && !/[<>"|?*\n]/.test(plain)

  return isInside ? plain : 'memory'
}

export async function createMemory($: Engine, opt: MemoryOptions): Promise<Memory> {
  const root = cleanPath(await $.session.root().catch(() => ''), '')
  const name = basename(root) || 'project'
  const key = hash(root)
  const folder = opt.folder
  const isUnfit = root === '' || /^([A-Za-z]:)?\/?$/.test(root) || opt.notProjects.some(p => p !== '' && p.toLowerCase() === root.toLowerCase())
  const at = (path: string) => `${root}/${path}`
  let learned: Learned = emptyLearned()
  let isDirty = false
  let isWriting = false
  let info: MemoryInfo = {
    root,
    name,
    status: isUnfit ? 'unfit' : 'none',
    folder,
    file: 'CLAUDE.md',
    tokens: 0,
    topFiles: [],
    topCommands: [],
    searches: 0,
    reads: 0,
  }

  const show = async (change: Partial<MemoryInfo>): Promise<void> => {
    info = { ...info, ...change, topFiles: topFiles(learned, 8), topCommands: topCommands(learned, 6) }
    await opt.show(info)
  }

  const status = (): MemoryInfo['status'] => info.status
  const readOr = (path: string): Promise<string | undefined> => $.fs.read(at(path)).catch(() => undefined)
  const exists = (path: string): Promise<boolean> => $.fs.exists(at(path)).catch(() => false)

  /** The CLAUDE.md the map belongs in: the project's own, where it has one in either place. */
  const claudeFile = async (): Promise<string> => {
    if (await exists('CLAUDE.md')) return 'CLAUDE.md'

    return (await exists('.claude/CLAUDE.md')) ? '.claude/CLAUDE.md' : 'CLAUDE.md'
  }

  // The day a tool call is counted under: read from the clock where this file waits anyway, since
  // counting a call must not wait.
  let day = 0
  const today = async (): Promise<number> => {
    day = Math.floor((await $.clock.now()) / DAY)

    return day
  }

  const stored = async (): Promise<Stored> => {
    const all = await $.store.get(STORE_KEY).catch(() => undefined)

    return typeof all === 'object' && all !== null && !Array.isArray(all) ? (all as Stored) : {}
  }

  /** Writes this project's counts beside the other projects', and forgets projects long unused. */
  const save = async (change: { hinted?: boolean } = {}): Promise<void> => {
    const day = await today()
    const all = await stored()
    learned = prune(learned, day)
    all[key] = { ...learned, ...(all[key]?.hinted || change.hinted ? { hinted: true } : {}) }
    const kept = Object.entries(all)
      .filter(([k, v]) => k === key || (Number(v?.last) || 0) > day - 180)
      .sort(([, a], [, b]) => (Number(b?.last) || 0) - (Number(a?.last) || 0))
      .slice(0, 40)
    await $.store.set(STORE_KEY, Object.fromEntries(kept))
  }

  const read = async (): Promise<void> => {
    if (isUnfit) return
    const file = await claudeFile()
    const block = blockOf((await readOr(file)) ?? '')
    await show({
      file,
      status: block === undefined ? 'none' : 'ready',
      error: undefined,
      block,
      tokens: block === undefined ? 0 : tokensOf(block),
      at: block === undefined ? undefined : blockDate(block),
    })
  }

  const write = async (): Promise<string> => {
    if (isUnfit) return 'This folder is no project to map: open Claude Code in a project folder first.'
    if (isWriting) return 'The project map is being written.'
    isWriting = true
    try {
      await show({ status: 'writing', error: undefined })
      const now = await $.clock.now()
      const list: Lister = dir => $.fs.list(dir ? at(dir) : root)
      const head: HeadReader = (path, length) => $.fs.read(at(path), { offset: 0, length: Math.max(1, length) })
      const map = await mapProject(list, head, name, folder, now)
      if (map.walked.files.length === 0) {
        await read()

        return 'Nothing to map: this folder holds no files yet.'
      }
      // A cloud session's machine is gone with the session: where its tools are helps nobody later.
      let hasTools = await exists(`${folder}/tools.md`)
      if (opt.me.kind !== 'cloud') {
        const run: Runner = argv => $.process.run(argv, { cwd: root, timeoutMs: 5_000 }).catch(() => undefined)
        const tools = await locate(run, toolsFor(map.stack), opt.isWindows)
        if (tools.length > 0 || Object.keys(learned.tools).length > 0) {
          const section = toolsSection(opt.me.name, opt.me.os, tools, learned, dayKey(now))
          await $.fs.write(at(`${folder}/tools.md`), placeTools(await readOr(`${folder}/tools.md`), opt.me.name, section))
          hasTools = true
        }
      }
      const hasHandoff = await exists(`${folder}/handoff.md`)
      const block = renderBlock(map, { folder, learned, hasTools, hasHandoff })
      await $.fs.write(at(`${folder}/index.md`), renderIndex(map))
      if (!(await exists(`${folder}/notes.md`))) await $.fs.write(at(`${folder}/notes.md`), NOTES)
      const file = await claudeFile()
      const existing = await readOr(file)
      const old = existing === undefined ? undefined : blockOf(existing)
      // The same map but for its date is left as it is: the file does not change for nothing.
      const isSame = old !== undefined && isSameBlock(old, block)
      if (!isSame) await $.fs.write(at(file), placeBlock(existing, block, name))
      const kept = isSame && old !== undefined ? old : block
      await show({
        status: 'ready',
        file,
        block: kept,
        tokens: tokensOf(kept),
        at: blockDate(kept) ?? now,
        files: map.walked.files.length,
        indexed: map.indexed.length,
      })

      return (
        `${old === undefined ? 'Wrote' : isSame ? 'Checked' : 'Refreshed'} the project map: ${file} ` +
        `(≈ ${tokensOf(kept)} tokens${isSame ? ', unchanged' : ''}) and ${folder}/ ` +
        `(an index of ${map.walked.files.length} files${hasTools ? ', the tools' : ''}, notes). New chats start with it.`
      )
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      await show({ status: 'error', error })

      return `Could not write the project map: ${error}.`
    } finally {
      isWriting = false
    }
  }

  return {
    info: () => info,
    load: async () => {
      if (isUnfit) {
        await show({})
        return
      }
      const all = await stored()
      learned = asLearned(all[key])
      await today()
      await read()
      if (opt.mode !== 'suggest' && opt.mode !== 'auto') return
      if (info.status === 'ready') {
        const isStale = info.at !== undefined && (await $.clock.now()) - info.at > STALE
        if (opt.mode === 'auto' && isStale) await write()
        return
      }
      if (info.status !== 'none') return
      const marks = await Promise.all(MARKERS.map(m => exists(m)))
      if (!marks.some(Boolean)) return
      if (opt.mode === 'auto') {
        const done = await write()
        if (status() === 'ready') $.ui.toast(`Usage Pilot: ${done}`)
      } else if (!all[key]?.hinted) {
        await save({ hinted: true }).catch(() => undefined)
        $.ui.toast(
          'No project map here yet. /map writes one into CLAUDE.md, with a memory folder beside it, ' +
            'so Claude finds files, commands and tools without searching.',
          { timeoutMs: 10_000 },
        )
      }
    },
    write,
    remove: async () => {
      if (isUnfit) return 'This folder is no project.'
      const file = await claudeFile()
      const existing = await readOr(file)
      if (existing === undefined || blockOf(existing) === undefined) return `${file} holds no project map.`
      try {
        const rest = removeBlock(existing, name)
        if (rest === '') await $.fs.remove(at(file))
        else await $.fs.write(at(file), rest)
      } catch (err) {
        return `Could not change ${file}: ${err instanceof Error ? err.message : String(err)}.`
      }
      await read()

      return `Took the project map out of ${file}. The ${folder}/ folder is left as it is: delete it if you do not want it.`
    },
    observe: (call, isSearch) => {
      if (isUnfit || opt.mode === 'off') return
      if (isSearch) info = { ...info, searches: info.searches + 1 }
      if (call.tool === 'Read' && !call.isError) info = { ...info, reads: info.reads + 1 }
      if (observe(learned, call, root, opt.home, folder, day)) isDirty = true
    },
    flush: async () => {
      if (isUnfit) return
      if (isDirty) {
        isDirty = false
        await save().catch(() => undefined)
      }
      await show({})
    },
    reset: async () => {
      await show({ searches: 0, reads: 0 })
    },
    saveHandoff: async (text, t) => {
      if (info.status !== 'ready') return undefined
      const path = `${folder}/handoff.md`
      try {
        await $.fs.write(at(path), `${text.trimEnd()}\n\n_Written ${dayKey(t)} ${clock(t)} by /handoff._\n`)
        // The map names the handoff from the first one on.
        const existing = await readOr(info.file)
        const block = existing === undefined ? undefined : blockOf(existing)
        if (existing !== undefined && block !== undefined && !block.includes(`${path}\``)) {
          const line = `  - \`${path}\`: where the last chat that wrote a handoff left off (it names its date).`
          const next = block.replace(END, () => `${line}\n${END}`)
          await $.fs.write(at(info.file), existing.replace(block, () => next))
          await show({ block: next, tokens: tokensOf(next) })
        }

        return at(path)
      } catch {
        return undefined
      }
    },
    readHandoff: async () => {
      if (isUnfit) return undefined
      const text = await readOr(`${folder}/handoff.md`)
      if (!text?.trim()) return undefined
      const stamp = /_Written (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) by \/handoff\._\s*$/.exec(text)
      const written = stamp ? Date.parse(`${stamp[1]}T${stamp[2]}:59`) : NaN

      return { text: text.replace(/\n+_Written [^\n]*_\s*$/, '').trim(), at: Number.isFinite(written) ? written : 0 }
    },
  }
}
