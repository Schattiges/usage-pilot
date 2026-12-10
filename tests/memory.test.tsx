import { expect, test } from 'claude-code/testing'

import type { MemoryInfo } from '../types'
import { dayKey, tok, usd } from '../hooks/fmt'
import {
  aboutOf,
  blockDate,
  blockOf,
  emptyLearned,
  END,
  isSameBlock,
  mapProject,
  observe,
  parseIgnore,
  placeBlock,
  placeTools,
  prune,
  removeBlock,
  renderBlock,
  renderIndex,
  START,
  symbolsOf,
  tokensOf,
  toolsSection,
  topCommands,
  topFiles,
} from '../hooks/memory'
import type { HeadReader, Lister } from '../hooks/memory'
import { createMemory, folderName } from '../hooks/project'
import { DEFAULT_PREFS, EMPTY_LIVE } from '../hooks/state'
import { COMMAND, disk, HOME, NOW, ROOT, world } from './world'

const DAY = 24 * 3_600_000
const TODAY = Math.floor(NOW / DAY)

/** A small web project, with what a map must leave out beside what it must name. */
const SHOP: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'shop',
    scripts: { dev: 'vite', test: 'vitest run', build: 'tsc -p .' },
    dependencies: { react: '^19.0.0' },
    devDependencies: { typescript: '^5.6.0', vitest: '^2.0.0' },
  }),
  '.gitignore': 'secrets/\n*.log\n',
  'README.md': '# Shop\n\nA small shop.\n',
  'src/cart.ts':
    '// Cart totals and the discount rules.\n' +
    'export function totalOf(items: Item[]): number {\n  return 0\n}\n\nexport class Cart {}\n',
  'src/api/client.ts': '/** Talks to the shop API. */\nexport const fetchOrders = async () => []\n',
  'tests/cart.test.ts': "import { totalOf } from '../src/cart'\n",
  'node_modules/react/index.js': 'module.exports = {}\n',
  'secrets/key.txt': 'do not list me\n',
  'debug.log': 'noise\n',
  '.git/HEAD': 'ref: refs/heads/main\n',
}

/** Lists and reads a project held in memory, by paths relative to its root. */
function tree(files: Record<string, string>): { list: Lister; read: HeadReader } {
  return {
    list: async dir => {
      const prefix = dir ? `${dir}/` : ''
      const names = new Map<string, { kind: string; size: number }>()
      for (const [path, text] of Object.entries(files)) {
        if (!path.startsWith(prefix)) continue
        const [name = '', ...deeper] = path.slice(prefix.length).split('/')
        names.set(name, deeper.length ? { kind: 'dir', size: 0 } : { kind: 'file', size: text.length })
      }

      return [...names].map(([name, entry]) => ({ name, ...entry }))
    },
    read: async (path, length) => {
      const text = files[path]
      if (text === undefined) throw new Error('ENOENT')

      return text.slice(0, length)
    },
  }
}

const mapOf = (files: Record<string, string>) => {
  const { list, read } = tree(files)

  return mapProject(list, read, 'shop', 'memory', NOW)
}

// ------------------------------------------------------------ the rules

test('maps a project: its stack, its commands, and only the files worth naming', async () => {
  const map = await mapOf(SHOP)
  const paths = map.walked.files.map(f => f.path)

  expect(paths.includes('src/cart.ts')).toBe(true)
  expect(paths.includes('src/api/client.ts')).toBe(true)
  // Dependencies, what .gitignore names and git's own folder are no part of the map.
  expect(paths.some(p => p.startsWith('node_modules/'))).toBe(false)
  expect(paths.some(p => p.startsWith('secrets/'))).toBe(false)
  expect(paths.some(p => p.startsWith('.git/'))).toBe(false)
  expect(paths.includes('debug.log')).toBe(false)

  expect(map.stack.some(s => s.includes('TypeScript'))).toBe(true)
  expect(map.stack.some(s => s.includes('React'))).toBe(true)
  const runs = map.commands.map(c => c.run)
  expect(runs.includes('npm test')).toBe(true)
  expect(runs.includes('npm run dev')).toBe(true)
  expect(runs.includes('npm run build')).toBe(true)

  const cart = map.indexed.find(i => i.path === 'src/cart.ts')
  expect(cart?.about).toBe('Cart totals and the discount rules.')
  expect(cart?.symbols.includes('totalOf')).toBe(true)
  expect(cart?.symbols.includes('Cart')).toBe(true)
})

test('the block for CLAUDE.md is short and points at the rest', async () => {
  const map = await mapOf(SHOP)
  const block = renderBlock(map, { folder: 'memory', learned: emptyLearned(), hasTools: true, hasHandoff: false })

  expect(block.startsWith(START)).toBe(true)
  expect(block.endsWith(END)).toBe(true)
  expect(block.includes('written 2026-11-18')).toBe(true)
  expect(block.includes('`npm test`')).toBe(true)
  expect(block.includes('`src/`')).toBe(true)
  expect(block.includes('`memory/index.md`')).toBe(true)
  expect(block.includes('`memory/tools.md`')).toBe(true)
  expect(block.includes('handoff.md')).toBe(false)
  // What every request re-reads stays small: the detail is in the index.
  expect(tokensOf(block) < 500).toBe(true)

  const index = renderIndex(map)
  expect(index.includes('src/api/client.ts')).toBe(true)
  expect(index.includes('Talks to the shop API.')).toBe(true)
  expect(index.includes('fetchOrders')).toBe(true)
})

test('reads what a file is about and what it defines, by language', async () => {
  expect(aboutOf('"""Loads the orders from disk."""\nimport os\n', 'py')).toBe('Loads the orders from disk.')
  expect(aboutOf('# Deploy guide\n\nSteps.\n', 'md')).toBe('Deploy guide')
  expect(aboutOf('const x = 1\n', 'ts')).toBe('')

  const py = symbolsOf('class Order:\n    pass\n\ndef load_orders(path):\n    return []\n\nasync def sync():\n    pass\n', 'Python')
  expect(py.includes('Order')).toBe(true)
  expect(py.includes('load_orders')).toBe(true)
  expect(py.includes('sync')).toBe(true)

  const go = symbolsOf('package main\n\nfunc Serve(addr string) error { return nil }\n\ntype Config struct{}\n', 'Go')
  expect(go.includes('Serve')).toBe(true)
  expect(go.includes('Config')).toBe(true)

  const ignore = parseIgnore('# comment\nsecrets/\n*.log\n/dist\n!keep.log\n')
  expect(ignore.names.has('secrets')).toBe(true)
  expect(ignore.exts.has('log')).toBe(true)
})

test('the block goes into a CLAUDE.md without touching what is already there', async () => {
  const mine = '# Shop\n\nAlways run the tests before committing.\n'
  const block = `${START}\n## Project memory\n\nKept by the Usage Pilot plugin, written 2026-11-18; x\n${END}`

  // No file yet: a heading and the block.
  const fresh = placeBlock(undefined, block, 'shop')
  expect(fresh.startsWith('# shop')).toBe(true)
  expect(blockOf(fresh)).toBe(block)

  // A file of the person's own keeps every line, with the block after it.
  const placed = placeBlock(mine, block, 'shop')
  expect(placed.startsWith(mine.trimEnd())).toBe(true)
  expect(blockOf(placed)).toBe(block)

  // Writing again replaces the block, not the file, and leaves one block.
  const later = block.replace('2026-11-18', '2026-11-25')
  const again = placeBlock(placed, later, 'shop')
  expect(again.split(START).length).toBe(2)
  expect(blockOf(again)).toBe(later)
  expect(again.includes('Always run the tests before committing.')).toBe(true)

  // The same map on another day is the same map.
  expect(isSameBlock(block, later)).toBe(true)
  expect(isSameBlock(block, later.replace('x', 'y'))).toBe(false)
  expect(dayKey(blockDate(block) ?? 0)).toBe('2026-11-18')
  expect(blockDate('no date here')).toBe(undefined)

  // Taking it out gives the person's file back; a file that was only the map is gone.
  expect(removeBlock(again, 'shop').trim()).toBe(mine.trim())
  expect(removeBlock(fresh, 'shop')).toBe('')
})

test("the tools file keeps every machine's own section", async () => {
  const learned = emptyLearned()
  const desk = toolsSection('Desk', 'Windows', [{ name: 'node', path: 'C:/Program Files/nodejs/node.exe', version: 'v22.1.0' }], learned, '2026-11-18')
  const laptop = toolsSection('Laptop', 'macOS', [{ name: 'node', path: '/opt/homebrew/bin/node', version: 'v22.3.0' }], learned, '2026-11-18')

  const one = placeTools(undefined, 'Desk', desk)
  const both = placeTools(one, 'Laptop', laptop)
  expect(both.includes('C:/Program Files/nodejs/node.exe')).toBe(true)
  expect(both.includes('/opt/homebrew/bin/node')).toBe(true)

  // The desk writes again after an update: its section changes, the laptop's stays.
  const newer = toolsSection('Desk', 'Windows', [{ name: 'node', path: 'C:/Program Files/nodejs/node.exe', version: 'v24.0.0' }], learned, '2026-11-19')
  const updated = placeTools(both, 'Desk', newer)
  expect(updated.includes('v24.0.0')).toBe(true)
  expect(updated.includes('v22.1.0')).toBe(false)
  expect(updated.includes('/opt/homebrew/bin/node')).toBe(true)
  expect(updated.split('## Desk').length).toBe(2)
})

test('learns the files and commands a chat used, and forgets what is long unused', async () => {
  const l = emptyLearned()
  const see = (tool: string, more: { path?: string; command?: string; isError?: boolean }, day = TODAY) =>
    observe(l, { tool, isError: false, ...more }, ROOT, HOME, 'memory', day)

  // Edits weigh more than reads; one read is not yet "worked on".
  see('Read', { path: `${ROOT}/src/cart.ts` })
  see('Edit', { path: `${ROOT}/src/cart.ts` })
  see('Read', { path: `${ROOT}/README.md` })
  // Windows paths are the same file.
  see('Edit', { path: String.raw`\work\shop\src\api\client.ts` })
  expect(topFiles(l, 8)[0]).toBe('src/cart.ts')
  expect(topFiles(l, 8).includes('src/api/client.ts')).toBe(true)
  expect(topFiles(l, 8).includes('README.md')).toBe(false)

  // Nothing is learned from outside the project, from the map's own files, or from a failed call.
  expect(see('Read', { path: '/etc/hosts' })).toBe(false)
  expect(see('Edit', { path: `${ROOT}/memory/notes.md` })).toBe(false)
  expect(see('Edit', { path: `${ROOT}/CLAUDE.md` })).toBe(false)
  expect(see('Edit', { path: `${ROOT}/src/broken.ts`, isError: true })).toBe(false)

  // A command counts once it worked twice, without its `cd`, and never a pipeline.
  see('Bash', { command: 'cd /work/shop && npm test' })
  expect(topCommands(l, 6).length).toBe(0)
  see('Bash', { command: 'npm  test' })
  expect(topCommands(l, 6)[0]).toBe('npm test')
  expect(see('Bash', { command: 'npm test | tail -5' })).toBe(false)
  expect(see('Bash', { command: 'ls -la' })).toBe(false)

  // A tool called by its full path outside the project is where that tool lives.
  see('Bash', { command: `${HOME}/tools/flutter/bin/flutter build apk` })
  expect(Object.keys(l.tools)[0]).toBe('~/tools/flutter/bin/flutter')

  // Three months on, what was not touched again is gone.
  see('Edit', { path: `${ROOT}/src/new.ts` }, TODAY + 100)
  const kept = prune(l, TODAY + 100)
  expect(Object.keys(kept.files).includes('src/new.ts')).toBe(true)
  expect(Object.keys(kept.files).includes('src/cart.ts')).toBe(false)
  expect(Object.keys(kept.cmds).length).toBe(0)
})

test('the memory folder stays inside the project', async () => {
  expect(folderName('memory')).toBe('memory')
  expect(folderName('./docs/memory/')).toBe('docs/memory')
  expect(folderName(String.raw`docs\ai`)).toBe('docs/ai')
  expect(folderName('')).toBe('memory')
  expect(folderName('../outside')).toBe('memory')
  expect(folderName('/etc')).toBe('memory')
  expect(folderName('~/notes')).toBe('memory')
  expect(folderName('C:/notes')).toBe('memory')
})

test('amounts never round up into the next unit', async () => {
  expect(tok(999)).toBe('999')
  expect(tok(999.6)).toBe('1.0k')
  expect(tok(9_949)).toBe('9.9k')
  expect(tok(999_499)).toBe('999k')
  expect(tok(999_600)).toBe('1.00M')
  expect(tok(12_300_000)).toBe('12.3M')
  expect(usd(9.994)).toBe('$9.99')
  expect(usd(9.996)).toBe('$10.0')
  expect(usd(999.96)).toBe('$1.0k')
})

// ------------------------------------------------------------ on a session

test('/map writes the block into CLAUDE.md and the memory folder beside it', async ($, on) => {
  const mine = '# Shop\n\nAlways run the tests before committing.\n'
  const files = disk({ ...SHOP, 'CLAUDE.md': mine })
  const { clock, toasts, ran } = world(on, files)

  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await clock.advance(1_600)
  // A project without a map is told about /map, and nothing is written unasked.
  expect(toasts.filter(t => t.includes('/map')).length).toBe(1)
  expect(files.has(`${ROOT}/memory/index.md`)).toBe(false)
  expect(files.get(`${ROOT}/CLAUDE.md`)).toBe(mine)

  const answer = await $.command.run({ ...COMMAND, command: 'map', args: '' })
  expect(answer.text?.startsWith('Wrote the project map: CLAUDE.md')).toBe(true)

  const claude = files.get(`${ROOT}/CLAUDE.md`) ?? ''
  expect(claude.startsWith(mine.trimEnd())).toBe(true)
  const block = blockOf(claude) ?? ''
  expect(block.includes('`npm test`')).toBe(true)
  expect(block.includes('`memory/index.md`')).toBe(true)
  expect(block.includes('`memory/tools.md`')).toBe(true)

  expect(files.get(`${ROOT}/memory/index.md`)?.includes('src/cart.ts')).toBe(true)
  expect(files.get(`${ROOT}/memory/notes.md`)?.startsWith('# Project notes')).toBe(true)
  // The tools are looked up on this machine, and named with where they are.
  const tools = files.get(`${ROOT}/memory/tools.md`) ?? ''
  expect(ran.includes('which node')).toBe(true)
  expect(tools.includes('/usr/bin/node')).toBe(true)
  expect(tools.includes('| node | `/usr/bin/node` | v22.1.0 |')).toBe(true)
  // A tool that is there but will not say its version is still named, with no error for a version.
  expect(tools.includes('| git | `/usr/bin/git` |  |')).toBe(true)
  // The map does not map itself.
  expect(files.get(`${ROOT}/memory/index.md`)?.includes('memory/notes.md')).toBe(false)

  // Notes a person or Claude wrote survive a refresh, and an unchanged project leaves CLAUDE.md alone.
  // (The map on disk is given an older date here: the same map on another day is the same map.)
  files.set(`${ROOT}/memory/notes.md`, '# Project notes\n\n- Orders are cached for an hour.\n')
  const older = claude.replace('written 2026-11-18', 'written 2026-11-15')
  files.set(`${ROOT}/CLAUDE.md`, older)
  const again = await $.command.run({ ...COMMAND, command: 'map', args: '' })
  expect(again.text?.startsWith('Checked the project map')).toBe(true)
  expect(files.get(`${ROOT}/CLAUDE.md`)).toBe(older)
  expect(files.get(`${ROOT}/memory/notes.md`)?.includes('Orders are cached for an hour.')).toBe(true)

  // A new source file changes the map, and the block with it.
  files.set(`${ROOT}/server/main.go`, 'package main\n\nfunc main() {}\n')
  const changed = await $.command.run({ ...COMMAND, command: 'map', args: '' })
  expect(changed.text?.startsWith('Refreshed the project map')).toBe(true)
  expect(blockOf(files.get(`${ROOT}/CLAUDE.md`) ?? '')?.includes('`server/`')).toBe(true)
  expect((files.get(`${ROOT}/CLAUDE.md`) ?? '').split(START).length).toBe(2)

  const shown = await $.command.run({ ...COMMAND, command: 'map', args: 'show' })
  expect(shown.text?.startsWith('Project map in CLAUDE.md')).toBe(true)

  // Taking it out gives the file back as it was; the folder stays.
  const gone = await $.command.run({ ...COMMAND, command: 'map', args: 'remove' })
  expect(gone.text?.startsWith('Took the project map out of CLAUDE.md')).toBe(true)
  expect((files.get(`${ROOT}/CLAUDE.md`) ?? '').trim()).toBe(mine.trim())
  expect(files.has(`${ROOT}/memory/index.md`)).toBe(true)

  expect((await $.command.run({ ...COMMAND, command: 'map', args: 'nonsense' })).text?.startsWith('Usage: /map')).toBe(true)
})

test('what a chat works on reaches the map, and the hint comes once per project', async ($, on) => {
  const files = disk(SHOP)
  const { clock, toasts } = world(on, files)

  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await clock.advance(1_600)
  expect(toasts.filter(t => t.includes('/map')).length).toBe(1)

  await $.tool.call({ tool: 'Grep', pattern: 'totalOf' })
  await $.tool.call({ tool: 'Read', file_path: `${ROOT}/src/cart.ts` })
  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/cart.ts`, old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'npx vitest run src/cart' })
  await $.tool.call({ tool: 'Bash', command: 'npx vitest run src/cart' })

  const answer = await $.command.run({ ...COMMAND, command: 'map', args: '' })
  expect(answer.text?.startsWith('Wrote the project map: CLAUDE.md')).toBe(true)
  const block = blockOf(files.get(`${ROOT}/CLAUDE.md`) ?? '') ?? ''
  expect(block.includes('**Worked on most:** `src/cart.ts`')).toBe(true)
  expect(block.includes('`npx vitest run src/cart` (worked before)')).toBe(true)
  // A project with no CLAUDE.md gets one that starts with its name.
  expect(files.get(`${ROOT}/CLAUDE.md`)?.startsWith('# shop')).toBe(true)

  const shown = await $.command.run({ ...COMMAND, command: 'map', args: 'show' })
  expect(shown.text?.includes('This chat: 1 searches, 1 file reads.')).toBe(true)

  // The next session in the same project is not told again.
  toasts.length = 0
  files.delete(`${ROOT}/CLAUDE.md`)
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await clock.advance(1_600)
  expect(toasts.filter(t => t.includes('/map')).length).toBe(0)
})

test('on auto the map is written by itself, and written again once it is a week old', { options: { projectMemory: 'auto' } }, async ($, on) => {
  const files = disk(SHOP)
  const { clock, toasts } = world(on, files)
  const start = async () => {
    await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
    await clock.advance(1_600)
  }

  await start()
  const first = files.get(`${ROOT}/CLAUDE.md`) ?? ''
  expect(blockOf(first)?.includes('written 2026-11-18')).toBe(true)
  expect(toasts.some(t => t.includes('Wrote the project map'))).toBe(true)

  // A young map is left alone, though the project changed.
  files.set(`${ROOT}/server/main.go`, 'package main\n\nfunc main() {}\n')
  await start()
  expect(files.get(`${ROOT}/CLAUDE.md`)).toBe(first)

  // One written more than a week ago is written again.
  files.set(`${ROOT}/CLAUDE.md`, first.replace('written 2026-11-18', 'written 2026-11-09'))
  await start()
  const block = blockOf(files.get(`${ROOT}/CLAUDE.md`) ?? '') ?? ''
  expect(block.includes('`server/`')).toBe(true)
  expect(block.includes('written 2026-11-18')).toBe(true)
})

test('off writes nothing and says nothing, and a home folder is never mapped', { options: { projectMemory: 'off' } }, async ($, on) => {
  const files = disk(SHOP)
  const { clock, toasts } = world(on, files)
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await clock.advance(1_600)
  expect(toasts.filter(t => t.includes('/map')).length).toBe(0)
  expect(files.has(`${ROOT}/CLAUDE.md`)).toBe(false)
  // Asked for, it is still written.
  expect((await $.command.run({ ...COMMAND, command: 'map', args: '' })).text?.startsWith('Wrote')).toBe(true)
})

test('a home folder is no project', async ($, on) => {
  const files = disk({ 'notes.txt': 'hello\n', '.git/HEAD': 'x\n' }, HOME)
  const { clock, toasts } = world(on, files, HOME)
  await $.session.start({ cwd: HOME, surface: 'desktop', isInteractive: true })
  await clock.advance(1_600)
  expect(toasts.filter(t => t.includes('/map')).length).toBe(0)
  const answer = await $.command.run({ ...COMMAND, command: 'map', args: '' })
  expect(answer.text?.startsWith('This folder is no project to map')).toBe(true)
  expect(files.has(`${HOME}/CLAUDE.md`)).toBe(false)
})

/** As much of an engine as project memory uses, over a disk in memory. */
function engine(files: Map<string, string>, root = ROOT) {
  const store = new Map<string, unknown>()
  const missing = () => Promise.reject(new Error('ENOENT'))

  return {
    fs: {
      read: (path: string, init?: { offset?: number; length?: number }) =>
        files.has(path) ? Promise.resolve((files.get(path) ?? '').slice(init?.offset ?? 0, (init?.offset ?? 0) + (init?.length ?? Infinity))) : missing(),
      write: async (path: string, text: string) => {
        files.set(path, text)
      },
      remove: async (path: string) => {
        files.delete(path)
      },
      exists: async (path: string) => [...files.keys()].some(p => p === path || p.startsWith(`${path}/`)),
      list: async (dir: string) => {
        const names = new Map<string, 'file' | 'dir'>()
        for (const path of files.keys()) {
          if (!path.startsWith(`${dir}/`)) continue
          const [name = '', ...deeper] = path.slice(dir.length + 1).split('/')
          names.set(name, deeper.length ? 'dir' : 'file')
        }

        return [...names].map(([name, kind]) => ({ name, kind, size: files.get(`${dir}/${name}`)?.length ?? 0, mtimeMs: NOW, isLink: false }))
      },
    },
    process: { run: async () => ({ exitCode: 1, stdout: '', stderr: '' }) },
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
    },
    session: { root: async () => root },
    clock: { now: async () => NOW },
    ui: { toast: () => undefined },
  } as unknown as Parameters<typeof createMemory>[0]
}

test('a handoff is kept in the memory folder and named by the map', async () => {
  const files = disk(SHOP)
  let info: MemoryInfo | undefined
  const memory = await createMemory(engine(files), {
    mode: 'off',
    folder: 'memory',
    home: HOME,
    notProjects: [HOME],
    me: { id: 'desk', name: 'Desk', kind: 'device', os: 'Linux' },
    isWindows: false,
    show: async next => {
      info = next
    },
  })
  await memory.load()
  // Without a map there is no memory folder to keep it in.
  expect(await memory.saveHandoff('# Handoff\nGoal: fix login.', NOW)).toBe(undefined)

  await memory.write()
  expect(info?.status).toBe('ready')
  expect(await memory.saveHandoff('# Handoff\nGoal: fix login.', NOW)).toBe(`${ROOT}/memory/handoff.md`)
  expect(blockOf(files.get(`${ROOT}/CLAUDE.md`) ?? '')?.includes('`memory/handoff.md`')).toBe(true)
  expect((files.get(`${ROOT}/CLAUDE.md`) ?? '').split(END).length).toBe(2)

  const back = await memory.readHandoff()
  expect(back?.text).toBe('# Handoff\nGoal: fix login.')
  expect(Math.abs((back?.at ?? 0) - NOW) < 2 * DAY).toBe(true)

  // A second handoff replaces the first and adds no second line to the map.
  await memory.saveHandoff('# Handoff\nGoal: ship.', NOW + 60_000)
  expect((await memory.readHandoff())?.text).toBe('# Handoff\nGoal: ship.')
  expect((files.get(`${ROOT}/CLAUDE.md`) ?? '').split('memory/handoff.md').length).toBe(2)
  // And a refresh keeps naming it.
  await memory.write()
  expect(blockOf(files.get(`${ROOT}/CLAUDE.md`) ?? '')?.includes('`memory/handoff.md`')).toBe(true)
})

test('a map on another machine keeps that machine out of the tools file in the cloud', async () => {
  const files = disk(SHOP)
  const memory = await createMemory(engine(files), {
    mode: 'off',
    folder: 'docs/ai',
    home: HOME,
    notProjects: [HOME],
    me: { id: 'cloud', name: 'Cloud sessions', kind: 'cloud', os: 'Linux' },
    isWindows: false,
    show: async () => undefined,
  })
  await memory.load()
  const answer = await memory.write()
  // The folder is the one the setting names, and a cloud machine's paths are not written down.
  expect(answer.includes('docs/ai/')).toBe(true)
  expect(files.has(`${ROOT}/docs/ai/index.md`)).toBe(true)
  expect(files.has(`${ROOT}/docs/ai/tools.md`)).toBe(false)
  expect(files.has(`${ROOT}/memory/index.md`)).toBe(false)
  expect(blockOf(files.get(`${ROOT}/CLAUDE.md`) ?? '')?.includes('tools.md')).toBe(false)
  // Its own index is no part of the next map.
  await memory.write()
  expect(files.get(`${ROOT}/docs/ai/index.md`)?.includes('docs/ai/notes.md')).toBe(false)
})

// ------------------------------------------------------------ drawing

const SHAPES: Record<string, string> = { live: 'live-1', prefs: 'prefs-2', memory: 'memory-1', history: 'history-2' }

function seed(values: Record<string, unknown>) {
  return (_: unknown, e: { key: string }) => {
    const shape = SHAPES[e.key]
    if (!(e.key in values)) return { value: { value: undefined, version: 0 } }
    const value = values[e.key]

    return { value: { value: shape ? { shape, value } : value, version: 1 } }
  }
}

const PANE = {
  plugin: 'usage-pilot',
  component: 'Pane',
  requestId: 'usage-pilot-stats',
  props: {
    title: 'Token stats',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const MEMORY: MemoryInfo = {
  root: ROOT,
  name: 'shop',
  status: 'ready',
  folder: 'memory',
  file: 'CLAUDE.md',
  at: NOW,
  block: `${START}\n## Project memory\n\n- **Stack:** TypeScript\n${END}`,
  tokens: 310,
  files: 42,
  indexed: 30,
  topFiles: ['src/cart.ts'],
  topCommands: ['npm test'],
  searches: 3,
  reads: 7,
}

test('the Memory tab shows the map and its actions, on every surface', async ($, on) => {
  const live = { ...EMPTY_LIVE, model: 'claude-opus-5-5' }
  on('state.get', seed({ live, prefs: DEFAULT_PREFS, now: NOW, tab: 'memory', scanning: '', history: null, memory: MEMORY }))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ key: 'tab-memory' }))?.type).toBe('Button')
    expect((await ui.find({ type: 'Text', text: /Project memory: shop/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /CLAUDE\.md holds the map, written 2026-11-18: ≈ 310 tokens/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /3 searches and 7 file reads/ })) !== undefined).toBe(true)
    expect((await ui.find({ key: 'mem-write' }))?.type).toBe('Button')
    expect((await ui.find({ key: 'mem-notes' }))?.type).toBe('Button')
    expect((await ui.find({ key: 'mem-remove' }))?.type).toBe('Button')
    await ui.unmount()
  }
})

test('the Memory tab offers a map where there is none, and none in a folder that is no project', async ($, on) => {
  const live = { ...EMPTY_LIVE, model: 'claude-opus-5-5' }
  const none: MemoryInfo = { ...MEMORY, status: 'none', block: undefined, at: undefined, tokens: 0, topFiles: [], topCommands: [] }
  on('state.get', seed({ live, prefs: DEFAULT_PREFS, now: NOW, tab: 'memory', scanning: '', history: null, memory: none }))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'mem-write' }))?.type).toBe('Button')
  expect(await ui.find({ key: 'mem-remove' })).toBe(undefined)
  await ui.unmount()
})
